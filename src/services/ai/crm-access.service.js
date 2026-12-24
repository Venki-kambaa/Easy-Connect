import { query } from '../../db/pool.js';
import { normalizePhone } from '../../utils/phone.js';
import { sanitizeErrorMessage } from '../../utils/sync-logger.js';
import { getAdapter, getCrmStatus } from '../crm/index.js';
import { CRM_LABELS, CRM_PROVIDERS } from '../crm/providers-config.js';

const CACHE_TTL_MS = 30 * 1000;
const LIVE_RECORD_SAMPLE_LIMIT = 25;
const crmCache = new Map();

function roleScopeKey(actor) {
  if (actor?.permissions?.includes('employees.manage')) return 'admin';
  if (actor?.permissions?.includes('employees.supervise')) return 'supervisor';
  return 'rep';
}

function cacheKey(actor, provider, queryTerm = '') {
  return `${actor?.team_id || 'global'}:${actor?.id || 'anon'}:${roleScopeKey(actor)}:${provider}:${queryTerm}`;
}

function getCached(key) {
  const entry = crmCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    crmCache.delete(key);
    return null;
  }
  return entry.value;
}

function setCached(key, value) {
  crmCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  if (crmCache.size > 200) {
    const oldest = crmCache.keys().next().value;
    if (oldest) crmCache.delete(oldest);
  }
}

export function clearCrmAccessCache() {
  crmCache.clear();
}

/**
 * Returns a parameterized SQL WHERE fragment (for alias `l`) enforcing
 * team, manager/direct-report, and rep-level RBAC.
 */
async function buildLeadRbacClause(actor) {
  if (actor?.permissions?.includes('employees.manage')) {
    return { sql: '1 = 1', params: [] };
  }
  if (actor?.permissions?.includes('employees.supervise')) {
    const teamUsers = await query(
      'SELECT id FROM users WHERE team_id = ? AND (id = ? OR manager_id = ?)',
      [actor.team_id, actor.id, actor.id]
    );
    const ids = teamUsers.map((u) => u.id);
    if (!ids.length) return { sql: '1 = 0', params: [] };
    const ph = ids.map(() => '?').join(', ');
    return {
      sql: `(l.assigned_user_id IN (${ph}) OR l.created_by IN (${ph}))`,
      params: [...ids, ...ids]
    };
  }
  return {
    sql: '(l.assigned_user_id = ? OR l.created_by = ?)',
    params: [actor.id, actor.id]
  };
}

export function detectMentionedProviders(prompt) {
  const text = String(prompt || '').toLowerCase();
  const matched = [];
  if (/\bzoho\b/.test(text)) matched.push('zoho');
  if (/\bfreshdesk\b|\bfreshworks\b|\bticket/.test(text)) matched.push('freshdesk');
  if (/\bhubspot\b/.test(text)) matched.push('hubspot');
  if (/\bsalesforce\b|\bsfdc\b/.test(text)) matched.push('salesforce');
  if (/\bmonday\b/.test(text)) matched.push('monday');
  if (/\bpipedrive\b/.test(text)) matched.push('pipedrive');
  return [...new Set(matched)];
}

export async function getConnectedCrms() {
  const statuses = await Promise.all(
    CRM_PROVIDERS.map(async (provider) => {
      try {
        const s = await getCrmStatus(provider);
        return {
          provider,
          label: CRM_LABELS[provider] || provider,
          configured: Boolean(s?.configured),
          connected: Boolean(s?.connected)
        };
      } catch (err) {
        return {
          provider,
          label: CRM_LABELS[provider] || provider,
          configured: false,
          connected: false,
          error: sanitizeErrorMessage(err.message)
        };
      }
    })
  );
  return statuses;
}

function normalizeExternalRecord(provider, raw, recordType = 'lead') {
  if (!raw || !raw.id) return null;
  const name =
    raw.Full_Name ||
    [raw.First_Name, raw.Last_Name].filter(Boolean).join(' ') ||
    raw.name ||
    raw.Company ||
    raw.Email ||
    raw.Phone ||
    `Record #${raw.id}`;
  return {
    source: provider,
    providerLabel: CRM_LABELS[provider] || provider,
    recordType,
    id: String(raw.id),
    name: String(name).trim(),
    phone: raw.Phone || raw.Mobile || raw.phone || null,
    email: raw.Email || raw.email || null,
    company: raw.Company || raw.company || null,
    status: raw.status || raw.Lead_Status || null,
    url: raw.url || null
  };
}

/**
 * Fetches live records from a specific connected CRM provider using existing
 * authenticated adapters, with safe error handling, proper timer cleanup,
 * RBAC-scoped local queries, and user-scoped TTL caching.
 */
export async function fetchProviderSnapshot(actor, provider, { searchTerm = '' } = {}) {
  const label = CRM_LABELS[provider] || provider;
  const key = cacheKey(actor, provider, searchTerm);
  const cached = getCached(key);
  if (cached) return { ...cached, cached: true };

  let statusInfo;
  try {
    statusInfo = await getCrmStatus(provider);
  } catch (err) {
    return {
      provider,
      label,
      status: 'error',
      records: [],
      linkedCount: 0,
      unlinkedLocalCount: 0,
      liveRecordCount: 0,
      liveRecords: [],
      error: sanitizeErrorMessage(err.message),
      partial: true,
      sampled: false
    };
  }

  if (!statusInfo?.connected) {
    return {
      provider,
      label,
      status: 'not_connected',
      records: [],
      linkedCount: 0,
      unlinkedLocalCount: 0,
      liveRecordCount: 0,
      liveRecords: [],
      error: `${label} is not connected.`,
      partial: false,
      sampled: false
    };
  }

  const rbac = await buildLeadRbacClause(actor);
  // Selects l.crm_provider explicitly so legacy synced leads are counted accurately.
  const localLinkedRows = await query(
    `SELECT l.id, l.name, l.phone, l.phone_normalized AS phoneNormalized, l.email, l.company,
            l.status, l.priority, l.crm_provider AS crmProvider,
            l.crm_sync_status AS crmSyncStatus, l.crm_sync_error AS crmSyncError,
            l.crm_record_id AS crmRecordId,
            cl.record_id AS linkRecordId, cl.record_url AS linkRecordUrl
     FROM team_leads l
     LEFT JOIN team_lead_crm_links cl ON cl.lead_id = l.id AND cl.provider = ?
     WHERE ${rbac.sql}
     ORDER BY l.id DESC
     LIMIT 300`,
    [provider, ...rbac.params]
  );

  const syncedToProvider = localLinkedRows.filter(
    (r) => r.linkRecordId || (r.crmSyncStatus === 'synced' && String(r.crmProvider || '').toLowerCase() === provider)
  );
  const notSyncedToProvider = localLinkedRows.filter(
    (r) => !r.linkRecordId && !(r.crmSyncStatus === 'synced' && String(r.crmProvider || '').toLowerCase() === provider)
  );

  let liveRecords = [];
  let liveError = null;
  let timer = null;
  try {
    const adapter = await getAdapter(provider);
    if (typeof adapter.searchRecords === 'function') {
      const effectiveTerm = String(searchTerm || '').trim() || (provider === 'zoho' ? 'gmail' : 'e');
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} API timed out`)), 8000);
      });
      const raw = await Promise.race([
        adapter.searchRecords('Leads', { word: effectiveTerm }),
        timeoutPromise
      ]);
      if (Array.isArray(raw)) {
        liveRecords = raw
          .map((item) => normalizeExternalRecord(provider, item, provider === 'freshdesk' ? 'contact_or_ticket' : 'lead'))
          .filter(Boolean);
      }
    }
  } catch (err) {
    liveError = sanitizeErrorMessage(err.message);
  } finally {
    if (timer) clearTimeout(timer);
  }

  const sampled = liveRecords.length >= LIVE_RECORD_SAMPLE_LIMIT;
  const snapshot = {
    provider,
    label,
    status: liveError ? 'partial_error' : 'ok',
    linkedCount: syncedToProvider.length,
    unlinkedLocalCount: notSyncedToProvider.length,
    liveRecordCount: liveRecords.length,
    liveRecords: liveRecords.slice(0, LIVE_RECORD_SAMPLE_LIMIT),
    syncedLeads: syncedToProvider.slice(0, 25),
    unlinkedLeads: notSyncedToProvider.slice(0, 25),
    error: liveError,
    partial: Boolean(liveError),
    sampled,
    fetchedAt: new Date().toISOString()
  };

  if (!liveError) setCached(key, snapshot);
  return snapshot;
}

/**
 * Cross-source correlation between RBAC-scoped local leads and a CRM provider's
 * linked & live records. Never merges ambiguous matches automatically.
 */
export async function correlateLocalWithCrm(actor, provider, { maxUnmatched = 15 } = {}) {
  const snapshot = await fetchProviderSnapshot(actor, provider);
  const rbac = await buildLeadRbacClause(actor);
  const localLeads = await query(
    `SELECT l.id, l.name, l.phone, l.phone_normalized AS phoneNormalized, l.email, l.company,
            l.status, l.priority, l.crm_provider AS crmProvider,
            l.crm_sync_status AS crmSyncStatus, l.crm_record_id AS crmRecordId,
            cl.record_id AS linkRecordId, cl.record_url AS linkRecordUrl
     FROM team_leads l
     LEFT JOIN team_lead_crm_links cl ON cl.lead_id = l.id AND cl.provider = ?
     WHERE ${rbac.sql}
     ORDER BY l.updated_at DESC, l.id DESC
     LIMIT 300`,
    [provider, ...rbac.params]
  );

  const liveByPhone = new Map();
  const liveByEmail = new Map();
  const liveById = new Map();
  for (const rec of snapshot.liveRecords || []) {
    liveById.set(rec.id, rec);
    const normPhone = normalizePhone(rec.phone)?.normalized;
    if (normPhone) {
      const list = liveByPhone.get(normPhone) || [];
      list.push(rec);
      liveByPhone.set(normPhone, list);
    }
    const cleanEmail = rec.email ? String(rec.email).trim().toLowerCase() : '';
    if (cleanEmail) {
      const list = liveByEmail.get(cleanEmail) || [];
      list.push(rec);
      liveByEmail.set(cleanEmail, list);
    }
  }

  const exactMatches = [];
  const possibleMatches = [];
  const unmatchedLocal = [];
  const conflicts = [];

  for (const lead of localLeads) {
    const knownRecordId =
      lead.linkRecordId ||
      (lead.crmSyncStatus === 'synced' && String(lead.crmProvider || '').toLowerCase() === provider && lead.crmRecordId
        ? lead.crmRecordId
        : null);

    if (knownRecordId) {
      const liveRec = liveById.get(String(knownRecordId));
      if (liveRec && liveRec.name && lead.name && liveRec.name.toLowerCase() !== lead.name.toLowerCase()) {
        conflicts.push({
          leadId: lead.id,
          localName: lead.name,
          crmName: liveRec.name,
          crmRecordId: String(knownRecordId),
          provider,
          reason: 'Name differs between EasyConnect and CRM'
        });
      }
      exactMatches.push({
        leadId: lead.id,
        name: lead.name,
        phone: lead.phone,
        crmRecordId: String(knownRecordId),
        matchedBy: 'provider_record_id',
        provider
      });
      continue;
    }

    const phoneCandidates = lead.phoneNormalized ? (liveByPhone.get(lead.phoneNormalized) || []) : [];
    const emailCandidates = lead.email ? (liveByEmail.get(String(lead.email).trim().toLowerCase()) || []) : [];
    const allCandidates = [...new Map([...phoneCandidates, ...emailCandidates].map((c) => [c.id, c])).values()];

    if (allCandidates.length === 1) {
      possibleMatches.push({
        leadId: lead.id,
        localName: lead.name,
        crmName: allCandidates[0].name,
        crmRecordId: allCandidates[0].id,
        matchedBy: phoneCandidates.length ? 'phone' : 'email',
        provider
      });
    } else if (allCandidates.length > 1) {
      conflicts.push({
        leadId: lead.id,
        localName: lead.name,
        crmRecordId: allCandidates.map((c) => c.id).join(', '),
        provider,
        reason: `Ambiguous: ${allCandidates.length} CRM records share this phone/email`
      });
    } else {
      unmatchedLocal.push({
        leadId: lead.id,
        name: lead.name,
        phone: lead.phone,
        email: lead.email,
        status: lead.status,
        crmSyncStatus: lead.crmSyncStatus || 'not_synced'
      });
    }
  }

  return {
    provider,
    label: CRM_LABELS[provider] || provider,
    status: snapshot.status,
    error: snapshot.error || null,
    partial: Boolean(snapshot.partial || snapshot.sampled),
    sampled: Boolean(snapshot.sampled),
    totalLocalLeads: localLeads.length,
    exactMatchCount: exactMatches.length,
    possibleMatchCount: possibleMatches.length,
    unmatchedCount: unmatchedLocal.length,
    conflictCount: conflicts.length,
    exactMatches: exactMatches.slice(0, 15),
    possibleMatches: possibleMatches.slice(0, 15),
    unmatchedLocal: unmatchedLocal.slice(0, maxUnmatched),
    conflicts: conflicts.slice(0, 10)
  };
}

/**
 * Finds customers/contacts who have enquired multiple times but haven't converted yet.
 * Strictly respects RBAC reporting scope.
 */
export async function findRepeatUnconvertedCustomers(actor) {
  const rbac = await buildLeadRbacClause(actor);
  const rows = await query(
    `SELECT l.phone_normalized AS phoneNormalized,
            MAX(l.name) AS name,
            MAX(l.phone) AS phone,
            COUNT(*) AS enquiries,
            SUM(CASE WHEN l.status = 'converted' THEN 1 ELSE 0 END) AS convertedCount,
            MAX(l.updated_at) AS lastInteraction
     FROM team_leads l
     WHERE l.phone_normalized IS NOT NULL AND l.phone_normalized != '' AND ${rbac.sql}
     GROUP BY l.phone_normalized
     HAVING COUNT(*) > 1 AND SUM(CASE WHEN l.status = 'converted' THEN 1 ELSE 0 END) = 0
     ORDER BY COUNT(*) DESC, MAX(l.updated_at) DESC
     LIMIT 15`,
    rbac.params
  );
  return rows.map((r) => ({
    name: r.name,
    phone: r.phone,
    enquiries: Number(r.enquiries || 0),
    lastInteraction: r.lastInteraction
  }));
}

/**
 * Cross-CRM comparison summary using verified team_lead_crm_links, leads.crm_provider,
 * and live connection statuses.
 */
export async function getCrossCrmSummary(actor, providers = null) {
  const allStatuses = await getConnectedCrms();
  const targets = providers?.length
    ? allStatuses.filter((s) => providers.includes(s.provider))
    : allStatuses.filter((s) => s.connected);

  if (!targets.length) {
    return {
      connectedCount: 0,
      allStatuses,
      comparisons: [],
      partial: false
    };
  }

  const comparisons = await Promise.all(
    targets.map(async (t) => {
      const snap = await fetchProviderSnapshot(actor, t.provider);
      return {
        provider: t.provider,
        label: t.label,
        status: snap.status,
        linkedLeads: snap.linkedCount ?? 0,
        unlinkedLocalLeads: snap.unlinkedLocalCount ?? 0,
        liveRecordsReturned: snap.liveRecordCount ?? 0,
        sampled: Boolean(snap.sampled),
        error: snap.error || null,
        partial: Boolean(snap.partial)
      };
    })
  );

  return {
    connectedCount: targets.length,
    allStatuses,
    comparisons,
    partial: comparisons.some((c) => c.partial)
  };
}
