import { z } from 'zod';
import { withTransaction } from '../../db/pool.js';
import { decryptSecret, encryptSecret } from '../../utils/crypto.js';
import { badRequest, conflict, serviceUnavailable } from '../../utils/errors.js';
import { getJsonSetting, getSetting, setSetting } from '../settings.service.js';

export const CRM_PROVIDERS = ['zoho', 'freshdesk', 'monday', 'hubspot', 'salesforce', 'pipedrive'];

export const CRM_LABELS = {
  zoho: 'Zoho CRM',
  freshdesk: 'Freshdesk',
  monday: 'monday.com',
  hubspot: 'HubSpot',
  salesforce: 'Salesforce',
  pipedrive: 'Pipedrive'
};

export const ACTIVE_CRM_SETTING_KEY = 'active_crm_provider';

export async function getActiveCrmProvider() {
  const value = String(await getSetting(ACTIVE_CRM_SETTING_KEY, 'zoho') || 'zoho').trim().toLowerCase();
  return CRM_PROVIDERS.includes(value) ? value : 'zoho';
}

export async function setActiveCrmProvider(provider) {
  const normalized = String(provider || '').trim().toLowerCase();
  if (!CRM_PROVIDERS.includes(normalized)) {
    throw badRequest(`Unsupported CRM provider: ${provider}`, 'CRM_UNSUPPORTED');
  }
  await setSetting(ACTIVE_CRM_SETTING_KEY, normalized);
  return normalized;
}

const SETTING_KEYS = {
  freshdesk: 'freshdesk_crm_config',
  monday: 'monday_crm_config',
  hubspot: 'hubspot_crm_config',
  pipedrive: 'pipedrive_crm_config',
  salesforce: 'salesforce_crm_config'
};

function normalizeOrigin(raw) {
  const value = String(raw || '').trim().replace(/\/+$/, '');
  if (!value) return '';
  if (value.startsWith('http://') || value.startsWith('https://')) {
    return new URL(value).origin;
  }
  return `https://${value}`;
}

export const freshdeskConfigSchema = z.object({
  domain: z
    .string()
    .trim()
    .min(3)
    .max(255)
    .refine((val) => {
      try {
        const origin = normalizeOrigin(val);
        const url = new URL(origin);
        const host = url.hostname.toLowerCase();
        return (
          url.protocol === 'https:' &&
          !url.username &&
          !url.password &&
          (host.endsWith('.freshdesk.com') || host.endsWith('.freshworks.com')) &&
          host.split('.').length >= 3
        );
      } catch {
        return false;
      }
    }, 'Enter a valid Freshdesk domain (e.g. yourcompany.freshdesk.com)'),
  apiKey: z.string().trim().min(1).max(1000).optional()
});

export const mondayConfigSchema = z.object({
  boardId: z
    .string()
    .trim()
    .max(64)
    .regex(/^\d*$/, 'Board ID must contain only digits')
    .optional()
    .default(''),
  apiToken: z.string().trim().min(1).max(2000).optional()
});

export const tokenOnlyConfigSchema = z.object({
  apiToken: z.string().trim().min(1).max(2000).optional()
});

export const salesforceConfigSchema = z.object({
  instanceUrl: z
    .string()
    .trim()
    .min(3)
    .max(255)
    .refine((val) => {
      try {
        const origin = normalizeOrigin(val);
        const url = new URL(origin);
        const host = url.hostname.toLowerCase();
        return (
          url.protocol === 'https:' &&
          !url.username &&
          !url.password &&
          (host.endsWith('.salesforce.com') || host.endsWith('.force.com')) &&
          host.split('.').length >= 3
        );
      } catch {
        return false;
      }
    }, 'Enter a valid Salesforce instance URL (e.g. yourorg.my.salesforce.com)'),
  apiToken: z.string().trim().min(1).max(2000).optional()
});

function assertProvider(provider) {
  if (!SETTING_KEYS[provider]) {
    throw badRequest(`Unsupported CRM provider: ${provider}`, 'CRM_UNSUPPORTED');
  }
}

export async function getPublicProviderConfig(provider) {
  assertProvider(provider);
  const stored = await getJsonSetting(SETTING_KEYS[provider]);
  if (provider === 'freshdesk') {
    return {
      provider,
      domain: stored?.domain ?? '',
      hasSecret: Boolean(stored?.encryptedApiKey),
      configured: Boolean(stored?.domain && stored?.encryptedApiKey)
    };
  }
  if (provider === 'monday') {
    return {
      provider,
      boardId: stored?.boardId ?? '',
      hasSecret: Boolean(stored?.encryptedApiToken),
      configured: Boolean(stored?.encryptedApiToken)
    };
  }
  if (provider === 'salesforce') {
    return {
      provider,
      instanceUrl: stored?.instanceUrl ?? '',
      hasSecret: Boolean(stored?.encryptedApiToken),
      configured: Boolean(stored?.instanceUrl && stored?.encryptedApiToken)
    };
  }
  return {
    provider,
    hasSecret: Boolean(stored?.encryptedApiToken),
    configured: Boolean(stored?.encryptedApiToken)
  };
}

export async function getProviderCredentials(provider) {
  assertProvider(provider);
  const label = CRM_LABELS[provider] || provider;
  const stored = await getJsonSetting(SETTING_KEYS[provider]);

  if (provider === 'freshdesk') {
    if (!stored?.domain || !stored?.encryptedApiKey) {
      throw conflict(`${label} is not configured. Save your Freshdesk domain and API key in CRM Connections.`, 'CRM_NOT_CONNECTED');
    }
    try {
      return { domain: stored.domain, apiKey: decryptSecret(stored.encryptedApiKey) };
    } catch (error) {
      throw conflict(`${label} API key could not be decrypted: ${error.message}`, 'CRM_RECONNECT_REQUIRED');
    }
  }

  if (!stored?.encryptedApiToken) {
    throw conflict(`${label} is not configured. Save your ${label} credentials in CRM Connections.`, 'CRM_NOT_CONNECTED');
  }
  let apiToken;
  try {
    apiToken = decryptSecret(stored.encryptedApiToken);
  } catch (error) {
    throw conflict(`${label} token could not be decrypted: ${error.message}`, 'CRM_RECONNECT_REQUIRED');
  }

  if (provider === 'monday') {
    return { boardId: stored.boardId || '', apiToken };
  }
  if (provider === 'salesforce') {
    if (!stored?.instanceUrl) {
      throw conflict(`${label} instance URL is missing. Save your Salesforce settings in CRM Connections.`, 'CRM_NOT_CONNECTED');
    }
    return { instanceUrl: stored.instanceUrl, apiToken };
  }
  return { apiToken };
}

async function upsertEncryptedConfig(settingKey, buildNext) {
  await withTransaction(async (connection) => {
    const [rows] = await connection.execute(
      'SELECT setting_value FROM team_app_settings WHERE setting_key = ? FOR UPDATE',
      [settingKey]
    );
    const previous = rows.length ? JSON.parse(rows[0].setting_value) : null;
    const nextValue = buildNext(previous);
    await connection.execute(
      `INSERT INTO app_settings (team_id, setting_key, setting_value) VALUES (current_team(), ?, ?)
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
      [settingKey, JSON.stringify(nextValue)]
    );
  });
}

export async function saveProviderConfig(provider, input) {
  assertProvider(provider);
  if (!process.env.CRYPTO_KEY?.trim()) {
    throw serviceUnavailable('Set a server encryption key before saving CRM credentials.', 'CRM_ENCRYPTION_NOT_CONFIGURED');
  }

  if (provider === 'freshdesk') {
    const parsed = freshdeskConfigSchema.parse(input);
    const domain = normalizeOrigin(parsed.domain);
    await upsertEncryptedConfig(SETTING_KEYS.freshdesk, (previous) => {
      const encryptedApiKey = parsed.apiKey ? encryptSecret(parsed.apiKey) : previous?.encryptedApiKey;
      if (!encryptedApiKey) throw badRequest('Enter your Freshdesk API key.');
      return { domain, encryptedApiKey };
    });
    return getPublicProviderConfig('freshdesk');
  }

  if (provider === 'monday') {
    const parsed = mondayConfigSchema.parse(input);
    await upsertEncryptedConfig(SETTING_KEYS.monday, (previous) => {
      const encryptedApiToken = parsed.apiToken ? encryptSecret(parsed.apiToken) : previous?.encryptedApiToken;
      if (!encryptedApiToken) throw badRequest('Enter your monday.com API token.');
      return { boardId: parsed.boardId || '', encryptedApiToken };
    });
    return getPublicProviderConfig('monday');
  }

  if (provider === 'salesforce') {
    const parsed = salesforceConfigSchema.parse(input);
    const instanceUrl = normalizeOrigin(parsed.instanceUrl);
    await upsertEncryptedConfig(SETTING_KEYS.salesforce, (previous) => {
      const encryptedApiToken = parsed.apiToken ? encryptSecret(parsed.apiToken) : previous?.encryptedApiToken;
      if (!encryptedApiToken) throw badRequest('Enter your Salesforce access token.');
      return { instanceUrl, encryptedApiToken };
    });
    return getPublicProviderConfig('salesforce');
  }

  const parsed = tokenOnlyConfigSchema.parse(input);
  await upsertEncryptedConfig(SETTING_KEYS[provider], (previous) => {
    const encryptedApiToken = parsed.apiToken ? encryptSecret(parsed.apiToken) : previous?.encryptedApiToken;
    if (!encryptedApiToken) throw badRequest(`Enter your ${provider} API token.`);
    return { encryptedApiToken };
  });
  return getPublicProviderConfig(provider);
}

export async function testProviderConnection(provider) {
  assertProvider(provider);
  const stored = await getJsonSetting(SETTING_KEYS[provider]);

  if (provider === 'freshdesk') {
    if (!stored?.domain || !stored?.encryptedApiKey) {
      return { ok: false, configured: false, message: 'Save your Freshdesk domain and API key first.' };
    }
    let apiKey;
    try {
      apiKey = decryptSecret(stored.encryptedApiKey);
    } catch (error) {
      return { ok: false, configured: false, message: `Saved Freshdesk API key could not be decrypted: ${error.message}` };
    }
    try {
      const auth = Buffer.from(`${apiKey}:X`).toString('base64');
      const response = await fetch(`${stored.domain}/api/v2/agents/me`, {
        headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' }
      });
      if (!response.ok) {
        return { ok: false, configured: true, message: `Freshdesk returned HTTP ${response.status}. Verify your domain and API key.` };
      }
      const agent = await response.json().catch(() => null);
      const name = agent?.contact?.name || agent?.contact?.email || stored.domain;
      return { ok: true, configured: true, message: `Connected to Freshdesk as ${name}.` };
    } catch (error) {
      return { ok: false, configured: true, message: `Could not reach Freshdesk: ${error.message}` };
    }
  }

  const secretCipher = stored?.encryptedApiToken;
  if (!secretCipher) {
    return { ok: false, configured: false, message: `Save your ${provider} credentials first.` };
  }
  let token;
  try {
    token = decryptSecret(secretCipher);
  } catch (error) {
    return { ok: false, configured: false, message: `Saved ${provider} token could not be decrypted: ${error.message}` };
  }

  try {
    if (provider === 'monday') {
      const response = await fetch('https://api.monday.com/v2', {
        method: 'POST',
        headers: { Authorization: token, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ query: '{ me { id name email } }' })
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || payload?.errors?.length || !payload?.data?.me) {
        return { ok: false, configured: true, message: payload?.errors?.[0]?.message || `monday.com returned HTTP ${response.status}` };
      }
      return { ok: true, configured: true, message: `Connected to monday.com as ${payload.data.me.name || payload.data.me.email}.` };
    }

    if (provider === 'hubspot') {
      const response = await fetch('https://api.hubapi.com/crm/v3/objects/contacts?limit=1', {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
      });
      if (!response.ok) {
        return { ok: false, configured: true, message: `HubSpot returned HTTP ${response.status}. Verify your Private App token.` };
      }
      return { ok: true, configured: true, message: 'HubSpot contact read access verified. Writing contacts, deals and notes requires separate permissions.' };
    }

    if (provider === 'pipedrive') {
      const response = await fetch(`https://api.pipedrive.com/v1/users/me?api_token=${encodeURIComponent(token)}`, {
        headers: { Accept: 'application/json' }
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.success) {
        return { ok: false, configured: true, message: payload?.error || `Pipedrive returned HTTP ${response.status}.` };
      }
      return { ok: true, configured: true, message: `Connected to Pipedrive as ${payload.data?.name || payload.data?.email}.` };
    }

    if (provider === 'salesforce') {
      if (!stored?.instanceUrl) {
        return { ok: false, configured: false, message: 'Save your Salesforce instance URL first.' };
      }
      const response = await fetch(`${stored.instanceUrl}/services/data/v59.0/sobjects/`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
      });
      if (!response.ok) {
        return { ok: false, configured: true, message: `Salesforce returned HTTP ${response.status}. Verify instance URL and token.` };
      }
      return { ok: true, configured: true, message: `Connected to Salesforce (${stored.instanceUrl}).` };
    }
  } catch (error) {
    return { ok: false, configured: true, message: `Could not reach ${provider}: ${error.message}` };
  }

  return { ok: false, configured: false, message: 'Unsupported CRM provider.' };
}
