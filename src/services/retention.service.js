import { query, queryOne, withTransaction } from '../db/pool.js';
import { config } from '../config/env.js';
import { withSyncLock } from '../redis.js';
import { parseJson } from '../utils/json.js';

const BATCH_SIZE = 500;
const LAST_RUN_SETTING_KEY = 'retention_last_run_at';

function positiveInt(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 1 ? Math.floor(num) : fallback;
}

export function getRetentionPolicy(overrides = {}) {
  return {
    tokensDays: positiveInt(overrides.tokensDays ?? process.env.RETENTION_TOKENS_DAYS, 7),
    extractionsDays: positiveInt(overrides.extractionsDays ?? process.env.RETENTION_EXTRACTIONS_DAYS, 7),
    completedFollowUpsDays: positiveInt(
      overrides.completedFollowUpsDays ?? process.env.RETENTION_COMPLETED_FOLLOWUPS_DAYS,
      7
    ),
    syncedConversationsDays: positiveInt(
      overrides.syncedConversationsDays ?? process.env.RETENTION_SYNCED_CONVERSATIONS_DAYS,
      7
    ),
    activitiesDays: positiveInt(overrides.activitiesDays ?? process.env.RETENTION_ACTIVITIES_DAYS, 30),
    crmActivitiesDays: positiveInt(overrides.crmActivitiesDays ?? process.env.RETENTION_CRM_ACTIVITIES_DAYS, 180)
  };
}

function cutoffIso(days) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function yieldLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function deleteByIdsInBatches(table, ids) {
  let deleted = 0;
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const chunk = ids.slice(i, i + BATCH_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    await withTransaction(async (connection) => {
      const [res] = await connection.execute(`DELETE FROM ${table} WHERE id IN (${placeholders})`, chunk);
      deleted += Number(res?.affectedRows ?? 0);
    });
    if (i + BATCH_SIZE < ids.length) await yieldLoop();
  }
  return deleted;
}

/**
 * Checks whether a lead's latest CRM sync completed cleanly (no warnings).
 * Prevents deleting a local conversation if the remote CRM note/ticket had a partial failure.
 */
async function findCleanSyncedConversationIds(scopeTeam, cutoff) {
  const convRows = scopeTeam
    ? await query(
        `SELECT c.id, c.lead_id
         FROM conversations c
         JOIN leads l ON l.id = c.lead_id
         WHERE l.team_id = ?
           AND l.crm_sync_status = 'synced'
           AND c.captured_at < ?`,
        [scopeTeam, cutoff]
      )
    : await query(
        `SELECT c.id, c.lead_id
         FROM conversations c
         JOIN leads l ON l.id = c.lead_id
         WHERE l.crm_sync_status = 'synced'
           AND c.captured_at < ?`,
        [cutoff]
      );

  if (!convRows.length) return [];

  const leadIds = [...new Set(convRows.map((row) => row.lead_id).filter(Boolean))];
  if (!leadIds.length) return [];

  const placeholders = leadIds.map(() => '?').join(', ');
  const syncActivities = await query(
    `SELECT lead_id, metadata, created_at
     FROM activities
     WHERE lead_id IN (${placeholders})
       AND type IN ('crm_created', 'crm_updated')
     ORDER BY created_at DESC`,
    leadIds
  );

  // Inspect only the latest sync activity per lead
  const cleanByLead = new Map();
  for (const act of syncActivities) {
    if (cleanByLead.has(act.lead_id)) continue;
    const meta = parseJson(act.metadata, null);
    const warnings = Array.isArray(meta?.warnings) ? meta.warnings.filter(Boolean) : [];
    // If metadata explicitly recorded warnings, do NOT prune the local conversation
    cleanByLead.set(act.lead_id, warnings.length === 0);
  }

  return convRows
    .filter((row) => cleanByLead.get(row.lead_id) !== false)
    .map((row) => row.id);
}

async function selectCandidateIds(sql, params) {
  const rows = await query(sql, params);
  return rows.map((row) => row.id);
}

async function persistLastRunAt(isoTimestamp) {
  try {
    await withTransaction(async (connection) => {
      const [existing] = await connection.query(
        'SELECT setting_key FROM app_settings WHERE team_id IS NULL AND setting_key = ? LIMIT 1',
        [LAST_RUN_SETTING_KEY]
      );
      if (existing.length) {
        await connection.execute(
          'UPDATE app_settings SET setting_value = ?, updated_at = NOW() WHERE team_id IS NULL AND setting_key = ?',
          [isoTimestamp, LAST_RUN_SETTING_KEY]
        );
      } else {
        await connection.execute(
          'INSERT INTO app_settings (team_id, setting_key, setting_value) VALUES (NULL, ?, ?)',
          [LAST_RUN_SETTING_KEY, isoTimestamp]
        );
      }
    });
  } catch (error) {
    console.error('[retention] Could not persist last run timestamp:', error.message);
  }
}

async function getLastRunAt() {
  const row = await queryOne(
    'SELECT setting_value FROM app_settings WHERE team_id IS NULL AND setting_key = ? LIMIT 1',
    [LAST_RUN_SETTING_KEY]
  );
  return row?.setting_value || null;
}

/**
 * Safely prunes expired/low-value backend records WITHOUT touching any remote CRM.
 * Preserves: organizations, teams, users, crm_connections, crm_field_mappings, app_settings,
 * employee_access_events, contacts, leads, lead_crm_links, notes, pending follow-ups,
 * unsynced conversations, and conversations whose latest CRM sync had warnings.
 */
export async function runRetentionCleanup({ dryRun = false, teamId = null, overrides = {} } = {}) {
  const policy = getRetentionPolicy(overrides);
  const tokensCutoff = cutoffIso(policy.tokensDays);
  const extractionsCutoff = cutoffIso(policy.extractionsDays);
  const followUpsCutoff = cutoffIso(policy.completedFollowUpsDays);
  const conversationsCutoff = cutoffIso(policy.syncedConversationsDays);
  const activitiesCutoff = cutoffIso(policy.activitiesDays);
  const crmActivitiesCutoff = cutoffIso(policy.crmActivitiesDays);

  const scopeTeam = Number.isInteger(teamId) && teamId > 0 ? teamId : null;

  // Read-only candidate selection (never takes a write lock during dryRun!)
  const [tokenIds, oauthIds, extractionIds, followUpIds, conversationIds, routineActivityIds, crmActivityIds] =
    await Promise.all([
      scopeTeam
        ? selectCandidateIds(
            `SELECT id FROM refresh_tokens
             WHERE user_id IN (SELECT id FROM users WHERE team_id = ?)
               AND ((revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?)`,
            [scopeTeam, tokensCutoff, tokensCutoff]
          )
        : selectCandidateIds(
            `SELECT id FROM refresh_tokens
             WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?`,
            [tokensCutoff, tokensCutoff]
          ),
      scopeTeam
        ? selectCandidateIds(
            `SELECT id FROM oauth_states
             WHERE user_id IN (SELECT id FROM users WHERE team_id = ?)
               AND ((used_at IS NOT NULL AND used_at < ?) OR expires_at < ?)`,
            [scopeTeam, tokensCutoff, tokensCutoff]
          )
        : selectCandidateIds(
            `SELECT id FROM oauth_states
             WHERE (used_at IS NOT NULL AND used_at < ?) OR expires_at < ?`,
            [tokensCutoff, tokensCutoff]
          ),
      scopeTeam
        ? selectCandidateIds(
            `SELECT id FROM extractions
             WHERE created_by IN (SELECT id FROM users WHERE team_id = ?)
               AND status IN ('applied', 'discarded')
               AND updated_at < ?`,
            [scopeTeam, extractionsCutoff]
          )
        : selectCandidateIds(
            `SELECT id FROM extractions
             WHERE status IN ('applied', 'discarded')
               AND updated_at < ?`,
            [extractionsCutoff]
          ),
      scopeTeam
        ? selectCandidateIds(
            `SELECT id FROM follow_ups
             WHERE lead_id IN (SELECT id FROM leads WHERE team_id = ?)
               AND status IN ('done', 'cancelled')
               AND COALESCE(completed_at, updated_at) < ?`,
            [scopeTeam, followUpsCutoff]
          )
        : selectCandidateIds(
            `SELECT id FROM follow_ups
             WHERE status IN ('done', 'cancelled')
               AND COALESCE(completed_at, updated_at) < ?`,
            [followUpsCutoff]
          ),
      findCleanSyncedConversationIds(scopeTeam, conversationsCutoff),
      scopeTeam
        ? selectCandidateIds(
            `SELECT id FROM activities
             WHERE (
               lead_id IN (SELECT id FROM leads WHERE team_id = ?)
               OR contact_id IN (SELECT id FROM contacts WHERE team_id = ?)
               OR (lead_id IS NULL AND contact_id IS NULL AND user_id IN (SELECT id FROM users WHERE team_id = ?))
             )
             AND type NOT IN ('crm_created', 'crm_updated', 'retention_cleanup')
             AND created_at < ?`,
            [scopeTeam, scopeTeam, scopeTeam, activitiesCutoff]
          )
        : selectCandidateIds(
            `SELECT id FROM activities
             WHERE type NOT IN ('crm_created', 'crm_updated', 'retention_cleanup')
               AND created_at < ?`,
            [activitiesCutoff]
          ),
      scopeTeam
        ? selectCandidateIds(
            `SELECT id FROM activities
             WHERE (
               lead_id IN (SELECT id FROM leads WHERE team_id = ?)
               OR contact_id IN (SELECT id FROM contacts WHERE team_id = ?)
               OR (lead_id IS NULL AND contact_id IS NULL AND user_id IN (SELECT id FROM users WHERE team_id = ?))
             )
             AND type IN ('crm_created', 'crm_updated')
             AND created_at < ?`,
            [scopeTeam, scopeTeam, scopeTeam, crmActivitiesCutoff]
          )
        : selectCandidateIds(
            `SELECT id FROM activities
             WHERE type IN ('crm_created', 'crm_updated')
               AND created_at < ?`,
            [crmActivitiesCutoff]
          )
    ]);

  const removed = dryRun
    ? {
        refreshTokens: tokenIds.length,
        oauthStates: oauthIds.length,
        extractions: extractionIds.length,
        completedFollowUps: followUpIds.length,
        syncedConversations: conversationIds.length,
        routineActivities: routineActivityIds.length,
        crmActivities: crmActivityIds.length
      }
    : {
        refreshTokens: await deleteByIdsInBatches('refresh_tokens', tokenIds),
        oauthStates: await deleteByIdsInBatches('oauth_states', oauthIds),
        extractions: await deleteByIdsInBatches('extractions', extractionIds),
        completedFollowUps: await deleteByIdsInBatches('follow_ups', followUpIds),
        syncedConversations: await deleteByIdsInBatches('conversations', conversationIds),
        routineActivities: await deleteByIdsInBatches('activities', routineActivityIds),
        crmActivities: await deleteByIdsInBatches('activities', crmActivityIds)
      };

  const total = Object.values(removed).reduce((sum, n) => sum + n, 0);
  const ranAt = new Date().toISOString();

  if (!dryRun && !scopeTeam) {
    await persistLastRunAt(ranAt);
  }

  if (!dryRun && total > 0) {
    try {
      await query('PRAGMA optimize');
      if (process.env.RETENTION_VACUUM === 'true') {
        await query('VACUUM');
      }
    } catch {
      // Ignore optimizer errors on non-SQLite drivers
    }
  }

  return {
    dryRun,
    ranAt,
    teamId: scopeTeam,
    policyDays: policy,
    removed,
    total
  };
}

let retentionTimer = null;
let startupTimer = null;

export function startRetentionScheduler() {
  if (config.nodeEnv === 'test' || process.env.RETENTION_ENABLED === 'false') {
    return null;
  }
  stopRetentionScheduler();
  const intervalHours = positiveInt(process.env.RETENTION_INTERVAL_HOURS, 24);
  const intervalMs = intervalHours * 60 * 60 * 1000;

  const tick = async () => {
    try {
      await withSyncLock('retention', async () => {
        const report = await runRetentionCleanup({ dryRun: false });
        if (report.total > 0) {
          console.log(
            `[retention] Daily cleanup removed ${report.total} expired backend records:`,
            JSON.stringify(report.removed)
          );
        }
      });
    } catch (error) {
      if (error?.code !== 'SYNC_BUSY') {
        console.error('[retention] Daily cleanup failed:', error.message);
      }
    }
  };

  // Catch up shortly after restart if last run is missing or overdue
  startupTimer = setTimeout(async () => {
    try {
      const lastRun = await getLastRunAt();
      const overdue = !lastRun || Date.now() - new Date(lastRun).getTime() >= intervalMs;
      if (overdue) await tick();
    } catch (error) {
      console.error('[retention] Startup catch-up check failed:', error.message);
    }
  }, 10000);
  if (typeof startupTimer.unref === 'function') startupTimer.unref();

  retentionTimer = setInterval(tick, intervalMs);
  if (typeof retentionTimer.unref === 'function') retentionTimer.unref();
  console.log(`[retention] Daily backend cleanup scheduled every ${intervalHours}h (CRM records untouched)`);
  return retentionTimer;
}

export function stopRetentionScheduler() {
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  if (retentionTimer) {
    clearInterval(retentionTimer);
    retentionTimer = null;
  }
}

export async function getRetentionSummaryForTeam(teamId) {
  return runRetentionCleanup({ dryRun: true, teamId });
}
