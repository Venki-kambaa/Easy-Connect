import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.SQLITE_PATH = ':memory:';
process.env.JWT_SECRET = 'test-secret-key-for-retention-tests-123456';

const { query, queryOne } = await import('../src/db/pool.js');
const { runRetentionCleanup } = await import('../src/services/retention.service.js');

test('daily retention cleanup deletes only stale low-value backend records and preserves CRM-critical data', async () => {
  const org = await query("INSERT INTO organizations (name) VALUES ('Retention Org')");
  const team = await query("INSERT INTO teams (organization_id, name) VALUES (?, 'Retention Team')", [org.insertId]);
  const teamId = team.insertId;
  const user = await query(
    "INSERT INTO users (team_id, name, email, password_hash, role) VALUES (?, 'Admin', 'ret@example.org', 'hash', 'admin')",
    [teamId]
  );
  const userId = user.insertId;

  const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  const veryOldDate = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
  const recentDate = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

  // Expired refresh token vs active refresh token
  await query(
    'INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
    [userId, 'a'.repeat(64), oldDate]
  );
  await query(
    'INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
    [userId, 'b'.repeat(64), new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()]
  );

  // Contact + clean synced lead + warning synced lead + unsynced lead
  const contact = await query(
    "INSERT INTO contacts (team_id, wa_name, phone_number, phone_normalized) VALUES (?, 'Client', '+15550001111', '15550001111')",
    [teamId]
  );
  const syncedLead = await query(
    "INSERT INTO leads (team_id, contact_id, name, crm_sync_status, created_by) VALUES (?, ?, 'Synced Lead', 'synced', ?)",
    [teamId, contact.insertId, userId]
  );
  const warnLead = await query(
    "INSERT INTO leads (team_id, contact_id, name, crm_sync_status, created_by) VALUES (?, ?, 'Warn Lead', 'synced', ?)",
    [teamId, contact.insertId, userId]
  );
  const unsyncedLead = await query(
    "INSERT INTO leads (team_id, contact_id, name, crm_sync_status, created_by) VALUES (?, ?, 'Unsynced Lead', 'not_synced', ?)",
    [teamId, contact.insertId, userId]
  );

  // Note (must ALWAYS survive)
  await query(
    "INSERT INTO notes (lead_id, contact_id, user_id, body) VALUES (?, ?, ?, 'Important permanent note')",
    [syncedLead.insertId, contact.insertId, userId]
  );

  // Old done follow-up (delete) vs old pending follow-up (preserve)
  await query(
    "INSERT INTO follow_ups (lead_id, user_id, title, due_at, status, completed_at) VALUES (?, ?, 'Done task', ?, 'done', ?)",
    [syncedLead.insertId, userId, oldDate, oldDate]
  );
  await query(
    "INSERT INTO follow_ups (lead_id, user_id, title, due_at, status) VALUES (?, ?, 'Pending task', ?, 'pending')",
    [syncedLead.insertId, userId, oldDate]
  );

  // Old conversation on clean synced lead (delete) vs warning synced lead (preserve!) vs unsynced lead (preserve)
  await query(
    "INSERT INTO conversations (contact_id, lead_id, captured_by, messages, captured_at) VALUES (?, ?, ?, '[]', ?)",
    [contact.insertId, syncedLead.insertId, userId, oldDate]
  );
  await query(
    "INSERT INTO conversations (contact_id, lead_id, captured_by, messages, captured_at) VALUES (?, ?, ?, '[]', ?)",
    [contact.insertId, warnLead.insertId, userId, oldDate]
  );
  await query(
    "INSERT INTO conversations (contact_id, lead_id, captured_by, messages, captured_at) VALUES (?, ?, ?, '[]', ?)",
    [contact.insertId, unsyncedLead.insertId, userId, oldDate]
  );

  // Old routine activity (delete) vs 40d crm_created (preserve) vs 200d crm_created (delete!) vs warning crm_created (preserve) vs recent routine (preserve) vs retention_cleanup audit (preserve)
  await query(
    "INSERT INTO activities (lead_id, contact_id, user_id, type, description, created_at) VALUES (?, ?, ?, 'note_added', 'Old routine', ?)",
    [syncedLead.insertId, contact.insertId, userId, oldDate]
  );
  await query(
    "INSERT INTO activities (lead_id, contact_id, user_id, type, description, metadata, created_at) VALUES (?, ?, ?, 'crm_created', 'Ticket created clean', ?, ?)",
    [syncedLead.insertId, contact.insertId, userId, JSON.stringify({ warnings: [] }), oldDate]
  );
  await query(
    "INSERT INTO activities (lead_id, contact_id, user_id, type, description, metadata, created_at) VALUES (?, ?, ?, 'crm_created', 'Ticket created with warning', ?, ?)",
    [warnLead.insertId, contact.insertId, userId, JSON.stringify({ warnings: ['Note failed'] }), oldDate]
  );
  await query(
    "INSERT INTO activities (lead_id, contact_id, user_id, type, description, metadata, created_at) VALUES (?, ?, ?, 'crm_created', 'Very old ticket', ?, ?)",
    [syncedLead.insertId, contact.insertId, userId, JSON.stringify({ warnings: [] }), veryOldDate]
  );
  await query(
    "INSERT INTO activities (lead_id, contact_id, user_id, type, description, created_at) VALUES (?, ?, ?, 'note_added', 'Recent routine', ?)",
    [syncedLead.insertId, contact.insertId, userId, recentDate]
  );
  await query(
    "INSERT INTO activities (user_id, type, description, created_at) VALUES (?, 'retention_cleanup', 'Audit entry', ?)",
    [userId, oldDate]
  );

  // Old applied extraction (delete) vs old draft extraction (preserve)
  await query(
    "INSERT INTO extractions (contact_id, lead_id, data, status, created_by, updated_at) VALUES (?, ?, '{}', 'applied', ?, ?)",
    [contact.insertId, syncedLead.insertId, userId, oldDate]
  );
  await query(
    "INSERT INTO extractions (contact_id, lead_id, data, status, created_by, updated_at) VALUES (?, ?, '{}', 'draft', ?, ?)",
    [contact.insertId, unsyncedLead.insertId, userId, oldDate]
  );

  // Dry run reports without deleting
  const preview = await runRetentionCleanup({ dryRun: true, teamId });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.removed.refreshTokens, 1);
  assert.equal(preview.removed.completedFollowUps, 1);
  assert.equal(preview.removed.syncedConversations, 1);
  assert.equal(preview.removed.routineActivities, 1);
  assert.equal(preview.removed.crmActivities, 1);
  assert.equal(preview.removed.extractions, 1);
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM refresh_tokens')).n, 2);

  // Real cleanup deletes exact stale subset
  const report = await runRetentionCleanup({ dryRun: false, teamId });
  assert.equal(report.total, 6);

  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM refresh_tokens')).n, 1);
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM follow_ups')).n, 1);
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM conversations')).n, 2); // warnLead + unsyncedLead kept
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM activities')).n, 4); // clean 40d crm + warn 40d crm + recent + retention_cleanup
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM extractions')).n, 1);

  // Critical permanent records remain untouched
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM teams')).n, 1);
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM users')).n, 1);
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM contacts')).n, 1);
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM leads')).n, 3);
  assert.equal((await queryOne('SELECT COUNT(*) AS n FROM notes')).n, 1);
});
