import { withSyncLock } from '../../redis.js';
import { withTeam } from '../../db/pool.js';
import { query, queryOne, withTransaction } from '../../db/pool.js';
import { config } from '../../config/env.js';
import { decryptSecret, encryptSecret, randomToken, sha256 } from '../../utils/crypto.js';
import { badGateway, badRequest, conflict, forbidden, notFound, serviceUnavailable, AppError } from '../../utils/errors.js';
import { serializeByKey } from '../../utils/serialize.js';
import { normalizePhone } from '../../utils/phone.js';
import { getChatSyncSettings, getSetting } from '../settings.service.js';
import { ZohoAdapter, CrmApiError } from './zoho.adapter.js';
import {
  FreshdeskAdapter,
  HubspotAdapter,
  MondayAdapter,
  PipedriveAdapter,
  SalesforceAdapter
} from './adapters.js';
import { accountsDomains, getZohoConfig } from './zoho-config.js';
import {
  CRM_LABELS,
  getActiveCrmProvider,
  getProviderCredentials,
  getPublicProviderConfig,
  testProviderConnection
} from './providers-config.js';
import {
  buildLeadCrmPayload,
  buildLeadDescription,
  loadAllFieldMappings,
  normalizeCrmRecord,
  validateRequiredMappings,
  DEFAULT_MAPPINGS
} from './mapping.js';
import { captureContact } from '../contact.service.js';
import { createLead, getLeadDetail } from '../lead.service.js';
import {
  isTransientCrmError,
  logSyncStage,
  sanitizeErrorMessage,
  withTransientRetry
} from '../../utils/sync-logger.js';

const DEFAULT_PROVIDER = 'zoho';
const ZOHO_SCOPES = [
  'ZohoCRM.modules.ALL'
].join(',');

const ADAPTERS = {
  zoho: (ctx) => new ZohoAdapter(ctx),
  freshdesk: (ctx) => new FreshdeskAdapter(ctx),
  monday: (ctx) => new MondayAdapter(ctx),
  hubspot: (ctx) => new HubspotAdapter(ctx),
  salesforce: (ctx) => new SalesforceAdapter(ctx),
  pipedrive: (ctx) => new PipedriveAdapter(ctx)
};

function iso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function deriveApiDomain(accountsDomain) {
  if (!accountsDomain) return config.zoho.apiDomain;
  if (accountsDomain === 'https://accounts.zohocloud.ca') return 'https://www.zohoapis.ca';
  return accountsDomain.replace('://accounts.zoho', '://www.zohoapis');
}

function deriveWebDomain(accountsDomain) {
  if (!accountsDomain) return 'https://crm.zoho.com';
  return accountsDomain.replace('://accounts.zoho', '://crm.zoho');
}

async function requireZohoConfig() {
  const settings = await getZohoConfig({ withSecret: true });
  if (!settings.clientId || !settings.clientSecret) {
    throw serviceUnavailable(
      'Set up Zoho credentials in CRM Connections first.',
      'CRM_NOT_CONFIGURED'
    );
  }
  return settings;
}

function providerLabel(provider) {
  return CRM_LABELS[provider] || provider;
}

export async function getConnectionRow(provider = DEFAULT_PROVIDER) {
  return queryOne('SELECT * FROM team_crm_connections WHERE provider = ? LIMIT 1', [provider]);
}

export async function getCrmStatus(provider) {
  const target = provider || (await getActiveCrmProvider());
  if (target !== 'zoho') {
    const publicCfg = await getPublicProviderConfig(target);
    return {
      provider: target,
      label: providerLabel(target),
      configured: Boolean(publicCfg.configured),
      connected: Boolean(publicCfg.configured),
      connectedAt: null,
      expiresAt: null,
      apiDomain: publicCfg.domain || publicCfg.instanceUrl || null,
      accountsDomain: null,
      scope: null,
      detail: publicCfg
    };
  }

  const row = await getConnectionRow(target);
  const settings = await getZohoConfig();
  const configured =
    Boolean(settings?.clientId && settings.hasClientSecret);

  if (!row) {
    return {
      provider: target,
      label: providerLabel(target),
      configured,
      connected: false,
      connectedAt: null,
      expiresAt: null,
      accountsDomain: settings?.accountsDomain ?? null,
      apiDomain: null,
      scope: null
    };
  }

  return {
    provider,
    label: providerLabel(provider),
    configured,
    connected: true,
    connectedAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    expiresAt: iso(row.expires_at),
    accountsDomain: row.accounts_domain,
    apiDomain: row.api_domain,
    scope: row.scope
  };
}

async function exchangeZohoToken(settings, params, accountsDomainOverride = null) {
  const accountsDomain = accountsDomainOverride || settings.accountsDomain;
  const body = new URLSearchParams({
    client_id: settings.clientId,
    client_secret: settings.clientSecret,
    ...params
  });

  let response;
  try {
    response = await fetch(`${accountsDomain}/oauth/v2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
  } catch (error) {
    throw badGateway(`Could not reach Zoho OAuth: ${error.message}`, 'CRM_OAUTH_NETWORK');
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  if (!response.ok || payload?.error) {
    const zohoError = [payload?.error, payload?.error_description].filter(Boolean).join(': ');
    console.error('Zoho OAuth token exchange failed:', response.status, payload);
    throw badGateway(
      zohoError
        ? `Zoho rejected the OAuth request (${zohoError}). Verify the credentials and redirect URI, then reconnect.`
        : 'Zoho rejected the OAuth request. Verify the credentials and redirect URI, then reconnect.',
      'CRM_OAUTH_ERROR'
    );
  }
  return payload;
}

async function persistTokens(row, tokenPayload, { accountsDomain, connectedBy } = {}) {
  const accessToken = tokenPayload.access_token;
  if (!accessToken) throw badGateway('Zoho did not return an access token', 'CRM_OAUTH_ERROR');

  const expiresAt = tokenPayload.expires_in
    ? new Date(Date.now() + Number(tokenPayload.expires_in) * 1000)
    : null;
  const apiDomain = tokenPayload.api_domain || deriveApiDomain(accountsDomain || row?.accounts_domain);
  const refreshToken = tokenPayload.refresh_token || null;

  if (row?.id) {
    await withTransaction((connection) =>
      connection.execute(
        `UPDATE crm_connections SET access_token = ?, refresh_token = COALESCE(?, refresh_token),
         expires_at = ?, api_domain = ?, scope = ?, updated_at = NOW() WHERE team_id IS current_team() AND id = ?`,
        [
          encryptSecret(accessToken),
          refreshToken ? encryptSecret(refreshToken) : null,
          expiresAt,
          apiDomain,
          tokenPayload.scope ?? row.scope ?? null,
          row.id
        ]
      )
    );
    return apiDomain;
  }

  await withTransaction((connection) =>
    connection.execute(
      `INSERT INTO crm_connections
        (team_id, provider, access_token, refresh_token, expires_at, scope, api_domain, accounts_domain, connected_by)
       VALUES (current_team(), ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         access_token = VALUES(access_token),
         refresh_token = COALESCE(VALUES(refresh_token), refresh_token),
         expires_at = VALUES(expires_at),
         api_domain = VALUES(api_domain),
         scope = VALUES(scope),
         accounts_domain = VALUES(accounts_domain),
         updated_at = NOW()`,
      [
        DEFAULT_PROVIDER,
        encryptSecret(accessToken),
        refreshToken ? encryptSecret(refreshToken) : null,
        expiresAt,
        tokenPayload.scope ?? null,
        apiDomain,
        accountsDomain || config.zoho.accountsDomain,
        connectedBy ?? null
      ]
    )
  );
  return apiDomain;
}

async function refreshConnection(row) {
  const settings = await requireZohoConfig();
  if (!row?.refresh_token) {
    throw conflict('Zoho connection has no refresh token. Please reconnect Zoho CRM.', 'CRM_RECONNECT_REQUIRED');
  }
  let refreshToken;
  try {
    refreshToken = decryptSecret(row.refresh_token);
  } catch {
    throw conflict('Stored Zoho credentials cannot be decrypted. Please reconnect.', 'CRM_RECONNECT_REQUIRED');
  }

  let payload;
  try {
    payload = await exchangeZohoToken(settings, { grant_type: 'refresh_token', refresh_token: refreshToken });
  } catch (error) {
    if (error instanceof AppError && error.code === 'CRM_OAUTH_ERROR') {
      throw conflict('Zoho authorization expired. Please reconnect Zoho CRM.', 'CRM_RECONNECT_REQUIRED');
    }
    throw error;
  }

  await persistTokens(row, payload);
  return payload.access_token;
}

async function getValidAccessToken(row) {
  const expiresSoon =
    row.expires_at && new Date(row.expires_at).getTime() <= Date.now() + 2 * 60 * 1000;
  if (!expiresSoon && row.access_token) {
    return decryptSecret(row.access_token);
  }
  return refreshConnection(row);
}

export async function getAdapter(provider) {
  const target = provider || (await getActiveCrmProvider());
  if (!ADAPTERS[target]) throw badRequest(`Unsupported CRM provider: ${target}`, 'CRM_UNSUPPORTED');

  if (target !== 'zoho') {
    const creds = await getProviderCredentials(target);
    return ADAPTERS[target](creds);
  }

  const row = await getConnectionRow(target);
  if (!row) {
    throw conflict(
      `${providerLabel(target)} is not connected. Open CRM Connections to connect it.`,
      'CRM_NOT_CONNECTED'
    );
  }

  const accessToken = await getValidAccessToken(row);
  const accountsDomain = row.accounts_domain || config.zoho.accountsDomain;

  return ADAPTERS[target]({
    accessToken,
    apiDomain: row.api_domain || deriveApiDomain(accountsDomain),
    webDomain: deriveWebDomain(accountsDomain),
    onTokenExpired: async () => {
      const fresh = await getConnectionRow(target);
      return refreshConnection(fresh);
    }
  });
}

export async function createZohoAuthUrl(user) {
  const settings = await requireZohoConfig();
  const state = randomToken(32);
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  await withTransaction((connection) =>
    connection.execute(
      'INSERT INTO oauth_states (provider, state_hash, user_id, expires_at) VALUES (?, ?, ?, ?)',
      [DEFAULT_PROVIDER, sha256(state), user.id, expiresAt]
    )
  );

  const url = new URL(`${settings.accountsDomain}/oauth/v2/auth`);
  url.searchParams.set('scope', ZOHO_SCOPES);
  url.searchParams.set('client_id', settings.clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', settings.redirectUri);
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', state);
  return { url: url.toString() };
}

export async function handleZohoCallback({ code, state, error, accountsServer }) {
  if (error) throw badRequest('Zoho authorization was cancelled.', 'CRM_OAUTH_CANCELLED');
  if (!code || !state) throw badRequest('Missing Zoho OAuth code or state', 'CRM_OAUTH_BAD_REQUEST');
  const stateRow = await queryOne(
    'SELECT * FROM oauth_states WHERE state_hash = ? AND provider = ? LIMIT 1',
    [sha256(state), DEFAULT_PROVIDER]
  );
  if (!stateRow || stateRow.used_at || new Date(stateRow.expires_at).getTime() < Date.now()) {
    throw badRequest('OAuth state is invalid or expired. Start the connection again.', 'CRM_STATE_INVALID');
  }

  const user = await queryOne('SELECT team_id FROM users WHERE id=? AND is_active=1', [stateRow.user_id]);
  if (!user?.team_id) throw forbidden('Workspace access required');
  return withTeam(user.team_id, async () => {
    const settings = await requireZohoConfig();

    const normalizedAccountsServer = String(accountsServer || '').replace(/\/$/, '');
    const allowedAccountsDomains = new Set(Object.values(accountsDomains));
    const effectiveAccountsDomain = allowedAccountsDomains.has(normalizedAccountsServer)
      ? normalizedAccountsServer
      : settings.accountsDomain;

    const [claimed] = await withTransaction((connection) =>
      connection.execute('UPDATE oauth_states SET used_at = NOW() WHERE id = ? AND used_at IS NULL', [stateRow.id])
    );
    if (!claimed.affectedRows) throw badRequest('OAuth state is invalid or expired.', 'CRM_STATE_INVALID');

    const payload = await exchangeZohoToken(
      settings,
      {
        grant_type: 'authorization_code',
        code,
        redirect_uri: settings.redirectUri
      },
      effectiveAccountsDomain
    );

    await persistTokens(null, payload, {
      accountsDomain: effectiveAccountsDomain,
      connectedBy: stateRow.user_id
    });
    return { provider: DEFAULT_PROVIDER, connected: true };
  });
}

export async function disconnectCrm(provider = DEFAULT_PROVIDER) {
  await withTransaction((connection) =>
    connection.execute('DELETE FROM crm_connections WHERE team_id IS current_team() AND provider = ?', [provider])
  );
  return getCrmStatus(provider);
}

export async function testCrmConnection(provider) {
  const target = provider || (await getActiveCrmProvider());
  if (!ADAPTERS[target]) throw badRequest(`Unsupported CRM provider: ${target}`, 'CRM_UNSUPPORTED');
  if (target !== 'zoho') return testProviderConnection(target);

  let settings;
  try {
    settings = await getZohoConfig({ withSecret: true });
  } catch (error) {
    return {
      ok: false,
      configured: false,
      connected: false,
      message: `Saved Zoho credentials could not be decrypted: ${error.message}`
    };
  }

  if (!settings?.clientId || !settings?.clientSecret) {
    return {
      ok: false,
      configured: false,
      connected: false,
      message: 'Set up Zoho Client ID and Client Secret in CRM Connections first.'
    };
  }

  const row = await getConnectionRow(provider);
  if (!row) {
    const accountsDomain = settings.accountsDomain || config.zoho.accountsDomain;
    try {
      const response = await fetch(`${accountsDomain}/oauth/v2/auth`, { method: 'HEAD' });
      if (!response.ok && response.status >= 500) {
        return {
          ok: false,
          configured: true,
          connected: false,
          accountsDomain,
          message: `Zoho accounts server (${accountsDomain}) returned HTTP ${response.status}.`
        };
      }
      return {
        ok: true,
        configured: true,
        connected: false,
        accountsDomain,
        message: 'Zoho OAuth credentials are saved and Zoho server is reachable. Click Connect Zoho to authorize.'
      };
    } catch (error) {
      return {
        ok: false,
        configured: true,
        connected: false,
        accountsDomain,
        message: `Could not reach Zoho accounts server (${accountsDomain}): ${error.message}`
      };
    }
  }

  try {
    const adapter = await getAdapter(provider);
    await adapter.request('/Leads', { params: { per_page: 1, fields: 'id' } });
    return {
      ok: true,
      configured: true,
      connected: true,
      apiDomain: adapter.apiDomain,
      message: 'Connected to Zoho CRM and Leads API is reachable.'
    };
  } catch (error) {
    return {
      ok: false,
      configured: true,
      connected: true,
      message: error.message || 'Zoho CRM connection test failed.'
    };
  }
}

async function markLeadSyncFailed(leadId, contactId, actor, message, meta = {}) {
  const safeMessage = sanitizeErrorMessage(message, 2000);
  await withTransaction(async (connection) => {
    await connection.execute(
      `UPDATE leads SET crm_sync_status = 'failed', crm_sync_error = ? WHERE team_id IS current_team() AND id = ?`,
      [safeMessage, leadId]
    );
    await connection.execute(
      `INSERT INTO activities (lead_id, contact_id, user_id, type, description, metadata)
       VALUES (?, ?, ?, 'crm_sync_failed', ?, ?)`,
      [
        leadId,
        contactId ?? null,
        actor?.id ?? null,
        'CRM synchronization failed',
        JSON.stringify({
          message: safeMessage,
          ...(meta.code ? { code: meta.code } : {}),
          ...(meta.status ? { status: meta.status } : {}),
          ...(meta.provider ? { provider: meta.provider } : {}),
          ...(meta.retryable !== undefined ? { retryable: Boolean(meta.retryable) } : {}),
          ...(meta.attempts ? { attempts: meta.attempts } : {})
        })
      ]
    );
  });
}

const syncInOrder = serializeByKey();

async function hubspotLink(lead, contact) {
  const direct = await queryOne(
    "SELECT record_id AS id FROM team_lead_crm_links WHERE lead_id = ? AND provider = 'hubspot'", [lead.id]
  );
  if (direct) return direct;

  const phone = normalizePhone(lead.phone || contact?.phone_number)?.normalized;
  const email = lead.email?.trim().toLowerCase() || null;
  if (!phone && !email) {
    throw badRequest('Add a phone number or email before syncing. A display name alone cannot identify a HubSpot contact.', 'CRM_IDENTITY_REQUIRED');
  }
  const matches = await query(
    `SELECT DISTINCT link.record_id AS id
     FROM team_lead_crm_links link JOIN team_leads l ON l.id = link.lead_id
     LEFT JOIN team_contacts c ON c.id = l.contact_id
     WHERE link.provider = 'hubspot' AND (
       l.phone_normalized = ? OR c.phone_normalized = ? OR LOWER(TRIM(l.email)) = ?
     )
     UNION SELECT crm_record_id AS id FROM team_contacts
       WHERE crm_provider = 'hubspot' AND phone_normalized = ? AND crm_record_id IS NOT NULL`,
    [phone, phone, email, phone]
  );
  if (matches.length > 1) {
    throw conflict('Multiple HubSpot records match this contact. Review the duplicates before syncing.', 'CRM_AMBIGUOUS_CONTACT');
  }
  return matches[0] || null;
}

export async function syncLead(leadId, actor, provider) {
  const targetProvider = provider || (await getActiveCrmProvider());
  // HubSpot can match different leads to the same external contact.
  const scope = `${actor?.team_id}:${targetProvider}:${targetProvider === 'hubspot' ? 'all' : leadId}`;
  return syncInOrder(scope, () => withSyncLock(scope, () => syncLeadToProvider(leadId, actor, targetProvider)));
}

async function syncLeadToProvider(leadId, actor, targetProvider) {
  const lead = await queryOne('SELECT * FROM team_leads WHERE id = ? LIMIT 1', [leadId]);
  if (!lead) throw notFound('Lead not found', 'LEAD_NOT_FOUND');

  const contact = lead.contact_id
    ? await queryOne('SELECT * FROM team_contacts WHERE id = ?', [lead.contact_id])
    : null;

  let adapter;
  try {
    adapter = await getAdapter(targetProvider);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw error;
  }

  const chatSyncSettings = await getChatSyncSettings(actor.id);
  const messageLimit = chatSyncSettings.messageLimit || 20;
  const includeTimestamps = chatSyncSettings.includeTimestamps !== false;

  let conversationRow = await queryOne(
    'SELECT summary, messages FROM conversations WHERE lead_id = ? ORDER BY captured_at DESC LIMIT 1',
    [leadId]
  );
  if (!conversationRow && lead.contact_id) {
    conversationRow = await queryOne(
      'SELECT summary, messages FROM conversations WHERE contact_id = ? ORDER BY captured_at DESC LIMIT 1',
      [lead.contact_id]
    );
  }
  let chatLines = [];
  if (conversationRow?.messages) {
    try {
      const parsed = typeof conversationRow.messages === 'string'
        ? JSON.parse(conversationRow.messages)
        : conversationRow.messages;
      if (Array.isArray(parsed)) {
        chatLines = parsed
          .slice(-messageLimit)
          .filter((m) => String(m?.text || '').trim())
          .map((m) => {
            const sender = ['business', 'agent'].includes(String(m.from || '').toLowerCase()) ? 'Agent' : 'Client';
            const time = includeTimestamps && m.timestamp ? ` (${m.timestamp})` : '';
            return `${sender}${time}: ${String(m.text || '').trim()}`;
          });
      }
    } catch {
      chatLines = [];
    }
  }
  const chatMessagesText = chatLines.length
    ? `Agent & Client Messages (${chatLines.length}):\n${chatLines.join('\n')}`.slice(0, 30000)
    : null;

  const enrichedLead = {
    ...lead,
    phone: lead.phone || contact?.phone_number,
    name: lead.name || contact?.wa_name,
    chatMessages: chatMessagesText,
    conversationSummary: conversationRow?.summary ?? null,
    description: buildLeadDescription(lead, contact),
    productService: lead.product_service
  };

  const mappedFields = await buildLeadCrmPayload(enrichedLead, contact, { provider: targetProvider, crmModule: 'Leads' });
  const payload =
    targetProvider === 'zoho'
      ? mappedFields
      : { ...enrichedLead, _customProperties: mappedFields };
  const autoUpdateSetting = String(await getSetting('crm_auto_update_duplicates', 'true')) !== 'false';
  const duplicateRule = chatSyncSettings.duplicateRule || (autoUpdateSetting ? 'update' : 'flag');
  const effectiveAutoUpdate = duplicateRule === 'update' && autoUpdateSetting;

  try {
    await validateRequiredMappings(enrichedLead, { provider: targetProvider, crmModule: 'Leads' });
  } catch (validationError) {
    await markLeadSyncFailed(leadId, contact?.id, actor, validationError.message, {
      code: validationError.code || 'CRM_REQUIRED_FIELDS_MISSING',
      status: validationError.status || 400,
      provider: targetProvider,
      retryable: false
    });
    logSyncStage('validate_failed', {
      teamId: actor?.team_id ?? null,
      leadId,
      provider: targetProvider,
      code: validationError.code || 'CRM_REQUIRED_FIELDS_MISSING',
      missingCount: Array.isArray(validationError.missingFields) ? validationError.missingFields.length : 0
    }, 'warn');
    throw validationError;
  }

  await withTransaction((connection) =>
    connection.execute(`UPDATE leads SET crm_sync_status = 'pending', crm_sync_error = NULL WHERE team_id IS current_team() AND id = ?`, [
      leadId
    ])
  );

  logSyncStage('crm_sync_start', {
    teamId: actor?.team_id ?? null,
    leadId,
    contactId: contact?.id ?? null,
    provider: targetProvider,
    duplicateRule
  });

  let duplicate = null;
  try {
    const linked = targetProvider === 'hubspot'
      ? await hubspotLink(lead, contact)
      : null;
    duplicate = linked || await adapter.findDuplicate('Leads', {
      phone: lead.phone || contact?.phone_number,
      email: lead.email,
      name: enrichedLead.name
    });
    logSyncStage('crm_duplicate_check', {
      teamId: actor?.team_id ?? null,
      leadId,
      provider: targetProvider,
      found: Boolean(duplicate),
      linked: Boolean(linked),
      duplicateRule
    });

    if (duplicate && !linked && duplicateRule === 'skip') {
      const existingUrl = adapter.recordUrl('Leads', duplicate.id);
      await withTransaction(async (connection) => {
        await connection.execute(
          `UPDATE leads SET crm_sync_status = 'not_synced', crm_sync_error = ? WHERE team_id IS current_team() AND id = ?`,
          [`Skipped duplicate in ${providerLabel(targetProvider)} (record #${duplicate.id})`, leadId]
        );
        await connection.execute(
          `INSERT INTO activities (lead_id, contact_id, user_id, type, description, metadata)
           VALUES (?, ?, ?, 'crm_duplicate_skipped', ?, ?)`,
          [
            leadId,
            contact?.id ?? null,
            actor.id,
            `Skipped duplicate in ${providerLabel(targetProvider)}`,
            JSON.stringify({ provider: targetProvider, crmRecordId: duplicate.id, rule: 'skip' })
          ]
        );
      });
      logSyncStage('crm_sync_skipped_duplicate', {
        teamId: actor?.team_id ?? null,
        leadId,
        provider: targetProvider,
        crmRecordId: duplicate.id
      });
      return {
        provider: targetProvider,
        synced: false,
        skippedDuplicate: true,
        action: 'skipped_duplicate',
        crmRecordId: String(duplicate.id),
        crmRecordUrl: existingUrl,
        warnings: [`Duplicate already exists in ${providerLabel(targetProvider)}; skipped per duplicate rule.`]
      };
    }

    if (duplicate && !linked && !effectiveAutoUpdate) {
      throw conflict('A duplicate lead already exists in the CRM', 'CRM_DUPLICATE', {
        crmRecordId: duplicate.id,
        crmRecordUrl: adapter.recordUrl('Leads', duplicate.id)
      });
    }

    const { value: result, attempts } = await withTransientRetry(
      () => (duplicate ? adapter.updateLead(duplicate.id, payload) : adapter.createLead(payload)),
      {
        maxAttempts: 2,
        baseDelayMs: 300,
        onRetry: ({ attempt, nextAttempt, delayMs, error }) => {
          logSyncStage('crm_sync_retry', {
            teamId: actor?.team_id ?? null,
            leadId,
            provider: targetProvider,
            attempt,
            nextAttempt,
            delayMs,
            status: error?.status ?? null,
            error: sanitizeErrorMessage(error?.message)
          }, 'warn');
        }
      }
    );

    const verifiedRecordId = String(result?.id || '').trim();
    if (!verifiedRecordId || verifiedRecordId === 'undefined' || verifiedRecordId === 'null') {
      throw new CrmApiError(`${providerLabel(targetProvider)} did not return a valid record ID`, {
        status: 502,
        zohoCode: 'MISSING_RECORD_ID'
      });
    }

    const warnings = [...(result.warnings ?? [])];
    try {
      const noteBody = [
        'Synchronized from EasyConnect.',
        `Local lead #${lead.id}${lead.phone ? ` · WhatsApp ${lead.phone}` : ''}`,
        conversationRow?.summary ? `Conversation summary: ${conversationRow.summary}` : null,
        chatLines.length ? `\nWhatsApp Chat (${chatLines.length} messages):\n${chatLines.join('\n')}` : null
      ]
        .filter(Boolean)
        .join('\n');
      await adapter.addNote(verifiedRecordId, noteBody, { module: 'Leads', title: 'WhatsApp conversation sync' });
    } catch (noteError) {
      warnings.push(`Lead synced, but the CRM note could not be added: ${sanitizeErrorMessage(noteError.message)}`);
    }

    await withTransaction(async (connection) => {
      await connection.execute(
        `INSERT INTO lead_crm_links (lead_id, provider, record_id, record_url) VALUES (?, ?, ?, ?)
         ON CONFLICT(lead_id, provider) DO UPDATE SET record_id = excluded.record_id, record_url = excluded.record_url`,
        [leadId, targetProvider, verifiedRecordId, result.url]
      );
      await connection.execute(
        `UPDATE leads SET crm_provider = ?, crm_record_id = ?, crm_record_url = ?,
         crm_sync_status = 'synced', crm_sync_error = NULL, last_synced_at = NOW() WHERE team_id IS current_team() AND id = ?`,
        [targetProvider, verifiedRecordId, result.url, leadId]
      );
      if (contact) {
        await connection.execute(
          `UPDATE contacts SET crm_provider = ?, crm_record_id = ?, crm_record_url = ?, crm_status = 'synced' WHERE team_id IS current_team() AND id = ?`,
          [targetProvider, verifiedRecordId, result.url, contact.id]
        );
      }
      const ticketDetails = result.ticketId
        ? {
            ticketId: result.ticketId,
            ticketName:
              result.ticketSubject ||
              `WhatsApp: ${enrichedLead.name || enrichedLead.phone || `Lead #${lead.id}`}`,
            ticketUrl: result.ticketUrl || null,
            action: result.ticketAction || (duplicate ? 'updated' : 'created'),
            leadId: lead.id,
            leadName: enrichedLead.name || lead.name || null,
            crm: targetProvider,
            crmLabel: providerLabel(targetProvider),
            createdBy: actor?.id ?? null,
            createdByName: actor?.name || 'System',
            createdAt: result.ticketCreatedAt || new Date().toISOString(),
            status: lead.status || 'new',
            priority: lead.priority || 'medium'
          }
        : null;

      await connection.execute(
        `INSERT INTO activities (lead_id, contact_id, user_id, type, description, metadata)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          leadId,
          contact?.id ?? null,
          actor.id,
          duplicate ? 'crm_updated' : 'crm_created',
          duplicate
            ? `Lead updated in ${providerLabel(targetProvider)}`
            : `Lead created in ${providerLabel(targetProvider)}`,
          JSON.stringify({
            provider: targetProvider,
            crmRecordId: verifiedRecordId,
            attempts,
            ...(result.ticketId ? { ticketId: result.ticketId } : {}),
            ...(ticketDetails ? { ticket: ticketDetails } : {}),
            warnings
          })
        ]
      );
    });

    logSyncStage('crm_sync_success', {
      teamId: actor?.team_id ?? null,
      leadId,
      provider: targetProvider,
      action: duplicate ? 'updated' : 'created',
      crmRecordId: verifiedRecordId,
      ticketId: result.ticketId ?? null,
      attempts,
      warningCount: warnings.length
    });

    return {
      provider: targetProvider,
      synced: true,
      action: duplicate ? 'updated' : 'created',
      crmRecordId: verifiedRecordId,
      crmRecordUrl: result.url,
      attempts,
      ...(result.ticketId ? { ticketId: result.ticketId } : {}),
      ...(result.ticketUrl ? { ticketUrl: result.ticketUrl } : {}),
      warnings
    };
  } catch (error) {
    const retryable = error.retryable !== undefined ? Boolean(error.retryable) : isTransientCrmError(error);
    const safeErrorMsg = sanitizeErrorMessage(error.message);
    await markLeadSyncFailed(leadId, contact?.id, actor, safeErrorMsg, {
      code: error.code || error.zohoCode || 'CRM_SYNC_FAILED',
      status: error.status ?? null,
      provider: targetProvider,
      retryable,
      attempts: error.attempts ?? 1
    });
    logSyncStage('crm_sync_failed', {
      teamId: actor?.team_id ?? null,
      leadId,
      provider: targetProvider,
      code: error.code || error.zohoCode || 'CRM_SYNC_FAILED',
      status: error.status ?? null,
      retryable,
      attempts: error.attempts ?? 1,
      error: safeErrorMsg
    }, 'error');
    if (error instanceof AppError) {
      error.retryable = retryable;
      throw error;
    }
    if (error instanceof CrmApiError) {
      const wrapped = badGateway(`CRM sync failed: ${safeErrorMsg}`, 'CRM_SYNC_FAILED', {
        zohoCode: error.zohoCode,
        httpStatus: error.status,
        retryable
      });
      wrapped.retryable = retryable;
      throw wrapped;
    }
    const wrapped = badGateway(`CRM sync failed: ${safeErrorMsg}`, 'CRM_SYNC_FAILED', { retryable });
    wrapped.retryable = retryable;
    throw wrapped;
  }
}

export async function syncAllLeads(actor, provider) {
  const targetProvider = provider || (await getActiveCrmProvider());
  await getAdapter(targetProvider);

  // Step 1: Promote orphan contacts (captured chats with 0 leads) so no chat/contact is missed
  const orphanContacts = await query(
    `SELECT c.id, c.wa_name, c.phone_number, c.phone_normalized
     FROM team_contacts c
     WHERE NOT EXISTS (SELECT 1 FROM team_leads l WHERE l.contact_id = c.id)
       AND (c.phone_normalized IS NULL OR c.phone_normalized = ''
            OR NOT EXISTS (SELECT 1 FROM team_leads l WHERE l.phone_normalized = c.phone_normalized))
     ORDER BY c.id ASC
     LIMIT 100`
  );

  let promotedContacts = 0;
  for (const contact of orphanContacts) {
    try {
      const latestConv = await queryOne(
        'SELECT id, messages, summary FROM conversations WHERE contact_id = ? ORDER BY captured_at DESC, id DESC LIMIT 1',
        [contact.id]
      );
      let convMessages = [];
      if (latestConv?.messages) {
        try {
          const parsed = typeof latestConv.messages === 'string'
            ? JSON.parse(latestConv.messages)
            : latestConv.messages;
          if (Array.isArray(parsed)) convMessages = parsed;
        } catch {
          convMessages = [];
        }
      }
      const leadName = String(contact.wa_name || contact.phone_number || 'WhatsApp Contact').trim();
      const created = await createLead(
        {
          contactId: contact.id,
          name: leadName,
          phone: contact.phone_number || null,
          source: 'WhatsApp',
          status: 'new',
          priority: 'medium',
          ...(convMessages.length ? { conversation: { messages: convMessages, summary: latestConv?.summary || null } } : {})
        },
        actor
      );
      if (latestConv?.id && created?.id) {
        await withTransaction((conn) =>
          conn.execute('UPDATE conversations SET lead_id = ? WHERE id = ? AND lead_id IS NULL', [created.id, latestConv.id])
        ).catch(() => {});
      }
      promotedContacts += 1;
    } catch {
      // Skip contacts that cannot be promoted (e.g. race-condition duplicate)
    }
  }

  // Step 2: Sync every lead not yet synced/linked to the target CRM
  const rows = await query(
    `SELECT id, name FROM team_leads
     WHERE crm_sync_status IN ('not_synced', 'failed')
        OR crm_sync_status IS NULL
        OR crm_record_id IS NULL
        OR crm_record_id = ''
        OR (crm_sync_status = 'synced' AND COALESCE(crm_provider, '') <> ?
            AND NOT EXISTS (SELECT 1 FROM team_lead_crm_links WHERE lead_id = team_leads.id AND provider = ?))
     ORDER BY CASE
       WHEN crm_sync_status = 'not_synced' THEN 0
       WHEN crm_sync_status = 'synced' THEN 1
       ELSE 2
     END ASC, id ASC
     LIMIT 100`, [targetProvider, targetProvider]
  );

  const results = new Array(rows.length);
  let synced = 0;
  let skippedDuplicates = 0;
  let failed = 0;
  let cursor = 0;
  const concurrency = targetProvider === 'hubspot' ? 1 : Math.min(4, Math.max(1, rows.length));

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < rows.length) {
        const index = cursor;
        cursor += 1;
        const row = rows[index];
        try {
          if (index && targetProvider === 'hubspot') await new Promise(resolve => setTimeout(resolve, 250));
          const res = await syncLead(row.id, actor, targetProvider);
          if (res.skippedDuplicate) {
            skippedDuplicates += 1;
            results[index] = {
              leadId: row.id,
              name: row.name,
              ok: false,
              skippedDuplicate: true,
              action: 'skipped_duplicate',
              warnings: res.warnings,
              crmRecordId: res.crmRecordId
            };
          } else {
            synced += 1;
            results[index] = {
              leadId: row.id,
              name: row.name,
              ok: true,
              action: res.action,
              warnings: res.warnings,
              crmRecordId: res.crmRecordId
            };
          }
        } catch (error) {
          failed += 1;
          results[index] = { leadId: row.id, name: row.name, ok: false, error: sanitizeErrorMessage(error.message) };
        }
      }
    })
  );

  return {
    provider: targetProvider,
    promotedContacts,
    total: rows.length,
    synced,
    skippedDuplicates,
    failed,
    results
  };
}

export async function searchCrm({ q, type = 'both' }, _actor, provider) {
  const targetProvider = provider || (await getActiveCrmProvider());
  const adapter = await getAdapter(targetProvider);
  const phone = normalizePhone(q);
  const isEmail = q.includes('@');
  const options = phone ? { phone: phone.display, word: q } : isEmail ? { email: q, word: q } : { word: q };

  const modules =
    targetProvider !== 'zoho'
      ? ['Leads']
      : type === 'leads'
        ? ['Leads']
        : type === 'contacts'
          ? ['Contacts']
          : ['Leads', 'Contacts'];
  const results = { leads: [], contacts: [] };

  for (const module of modules) {
    const records = await adapter.searchRecords(module, options);
    const normalized = records
      .map((record) => ({
        ...normalizeCrmRecord(record, module),
        url: adapter.recordUrl(module, record.id)
      }))
      .filter(Boolean);
    if (module === 'Leads') results.leads = normalized;
    else results.contacts = normalized;
  }

  return { provider: targetProvider, query: q, results };
}

export async function importCrmRecord({ record }, actor, provider) {
  const targetProvider = provider || (await getActiveCrmProvider());
  const existing = await queryOne(
    `SELECT l.id, l.name
     FROM team_leads l
     LEFT JOIN team_lead_crm_links cl ON cl.lead_id = l.id AND cl.provider = ?
     WHERE (l.crm_provider = ? AND l.crm_record_id = ?) OR cl.record_id = ?
     LIMIT 1`,
    [targetProvider, targetProvider, record.id, record.id]
  );
  if (existing) {
    throw conflict(`This CRM record is already linked to lead "${existing.name}"`, 'CRM_ALREADY_IMPORTED', {
      leadId: existing.id
    });
  }

  let contact = null;
  if (record.phone) {
    contact = await captureContact(
      { waName: record.name, phoneNumber: record.phone, profilePicUrl: null },
      actor
    );
  }

  const lead = await createLead(
    {
      contactId: contact?.id ?? null,
      name: record.name,
      phone: record.phone,
      email: record.email,
      company: record.company,
      source: 'CRM Import',
      status: 'new',
      priority: 'medium'
    },
    actor
  );

  await withTransaction(async (connection) => {
    await connection.execute(
      `UPDATE leads SET crm_provider = ?, crm_record_id = ?, crm_record_url = ?,
       crm_sync_status = 'synced', last_synced_at = NOW() WHERE team_id IS current_team() AND id = ?`,
      [targetProvider, record.id, record.url ?? null, lead.id]
    );
    if (contact) {
      await connection.execute(
        `UPDATE contacts SET crm_provider = ?, crm_record_id = ?, crm_record_url = ?, crm_status = 'synced' WHERE team_id IS current_team() AND id = ?`,
        [targetProvider, record.id, record.url ?? null, contact.id]
      );
    }
    await connection.execute(
      `INSERT INTO activities (lead_id, contact_id, user_id, type, description, metadata)
       VALUES (?, ?, ?, 'crm_imported', ?, ?)`,
      [
        lead.id,
        contact?.id ?? null,
        actor.id,
        `Imported from ${providerLabel(targetProvider)}`,
        JSON.stringify({ provider: targetProvider, crmRecordId: record.id, module: record.module })
      ]
    );
  });

  return getLeadDetail(lead.id, actor);
}

export async function getFieldMappings(provider = DEFAULT_PROVIDER) {
  const rows = await loadAllFieldMappings(provider);
  return rows.map((row) => ({
    crmModule: row.crm_module,
    localField: row.local_field,
    crmField: row.crm_field,
    transform: row.transform,
    isRequired: Boolean(row.is_required)
  }));
}

export async function saveFieldMappings(mappings, actor, provider = DEFAULT_PROVIDER) {
  if (!actor.permissions.includes('integrations.manage')) {
    throw forbidden('Only administrators and managers can edit CRM field mappings', 'ROLE_FORBIDDEN');
  }
  const validModules = new Set(['Leads', 'Contacts']);
  const seen = new Set();
  for (const mapping of mappings) {
    if (!validModules.has(mapping.crmModule)) {
      throw badRequest(`Unknown CRM module: ${mapping.crmModule}`, 'INVALID_MAPPING');
    }
    const key = `${mapping.crmModule}:${mapping.localField}`;
    if (seen.has(key)) {
      throw badRequest(`Duplicate mapping for ${mapping.crmModule}.${mapping.localField}`, 'INVALID_MAPPING');
    }
    seen.add(key);
  }

  await withTransaction(async (connection) => {
    await connection.execute('DELETE FROM crm_field_mappings WHERE team_id IS current_team() AND provider = ?', [provider]);
    for (const mapping of mappings) {
      await connection.execute(
        `INSERT INTO crm_field_mappings (team_id, provider, crm_module, local_field, crm_field, transform, is_required)
         VALUES (current_team(), ?, ?, ?, ?, ?, ?)`,
        [
          provider,
          mapping.crmModule,
          mapping.localField,
          mapping.crmField,
          mapping.transform ?? null,
          mapping.isRequired ? 1 : 0
        ]
      );
    }
  });

  return getFieldMappings(provider);
}

export { DEFAULT_MAPPINGS, ZOHO_SCOPES };
