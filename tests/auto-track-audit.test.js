import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.SQLITE_PATH = ':memory:';
process.env.JWT_SECRET = 'test-secret-key-for-auto-track-audit-tests-123456';
process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.CRYPTO_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const { query, queryOne, withTeam } = await import('../src/db/pool.js');
const { autoTrackChat, createLead, listLeadsNeedingName } = await import('../src/services/lead.service.js');
const { saveChatSyncSettings, setSetting } = await import('../src/services/settings.service.js');
const { saveProviderConfig, setActiveCrmProvider } = await import('../src/services/crm/providers-config.js');
const { syncLead } = await import('../src/services/crm/index.js');
const {
  FreshdeskAdapter,
  MondayAdapter,
  PipedriveAdapter,
  SalesforceAdapter
} = await import('../src/services/crm/adapters.js');
const { ZohoAdapter } = await import('../src/services/crm/zoho.adapter.js');
const {
  isTransientCrmError,
  sanitizeErrorMessage,
  withTransientRetry
} = await import('../src/utils/sync-logger.js');

async function seedTeam(name, email) {
  const org = await query('INSERT INTO organizations (name) VALUES (?)', [`${name} Org`]);
  const team = await query('INSERT INTO teams (organization_id, name) VALUES (?, ?)', [org.insertId, name]);
  const user = await query(
    "INSERT INTO users (team_id, name, email, password_hash, role) VALUES (?, 'Admin', ?, 'hash', 'admin')",
    [team.insertId, email]
  );
  return {
    teamId: team.insertId,
    actor: {
      id: user.insertId,
      team_id: team.insertId,
      role: 'admin',
      name: 'Admin',
      permissions: [
        'sales.work',
        'sales.assign',
        'leads.delete',
        'employees.manage',
        'employees.supervise',
        'integrations.manage'
      ]
    }
  };
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

test('sync-logger redacts secrets and detects transient CRM failures', async () => {
  const raw = 'Failed Bearer sk_live_secret_12345 and Zoho-oauthtoken abc.def.ghi on ?api_token=pipe_secret_999';
  const safe = sanitizeErrorMessage(raw);
  assert.ok(!safe.includes('sk_live_secret_12345'));
  assert.ok(!safe.includes('abc.def.ghi'));
  assert.ok(!safe.includes('pipe_secret_999'));
  assert.ok(safe.includes('[REDACTED]'));

  assert.equal(isTransientCrmError({ status: 429, message: 'Rate limited' }), true);
  assert.equal(isTransientCrmError({ status: 503, message: 'Service Unavailable' }), true);
  assert.equal(isTransientCrmError({ status: 400, message: 'Bad Request' }), false);

  let calls = 0;
  const { value, attempts } = await withTransientRetry(
    async () => {
      calls += 1;
      if (calls === 1) {
        const err = new Error('Temporary 503');
        err.status = 503;
        throw err;
      }
      return 'ok';
    },
    { maxAttempts: 2, baseDelayMs: 5 }
  );
  assert.equal(value, 'ok');
  assert.equal(attempts, 2);
});

test('adapters reject empty record IDs instead of returning false success', async () => {
  const emptyFetch = async () => jsonResponse(201, {});

  const fd = new FreshdeskAdapter({ domain: 'https://test.freshdesk.com', apiKey: 'k', fetchImpl: emptyFetch });
  await assert.rejects(() => fd.createLead({ name: 'A', phone: '+15550001111' }), /contact ID/i);

  const mon = new MondayAdapter({
    apiToken: 'k',
    boardId: '123',
    fetchImpl: async () => jsonResponse(200, { data: { create_item: {} } })
  });
  await assert.rejects(() => mon.createLead({ name: 'A' }), /item ID/i);

  const sf = new SalesforceAdapter({ instanceUrl: 'https://org.my.salesforce.com', apiToken: 'k', fetchImpl: emptyFetch });
  await assert.rejects(() => sf.createLead({ name: 'A' }), /lead ID/i);

  const pd = new PipedriveAdapter({
    apiToken: 'k',
    fetchImpl: async (url) => {
      if (String(url).includes('/persons')) return jsonResponse(201, { data: { id: 10 } });
      return jsonResponse(201, { data: {} });
    }
  });
  await assert.rejects(() => pd.createLead({ name: 'A' }), /lead ID/i);

  const zoho = new ZohoAdapter({
    accessToken: 'k',
    apiDomain: 'https://www.zohoapis.com',
    webDomain: 'https://crm.zoho.com',
    fetchImpl: async () => jsonResponse(201, { data: [{ code: 'SUCCESS', details: {} }] })
  });
  await assert.rejects(() => zoho.createLead({ Last_Name: 'A', Company: 'B' }), /valid record ID/i);
});

test('auto-track audit: new lead, existing contact, missing required fields, duplicate rules, transient retry, and team isolation', async () => {
  const teamA = await seedTeam('AuditAlpha', 'audit-alpha@example.org');
  const teamB = await seedTeam('AuditBeta', 'audit-beta@example.org');
  const origFetch = globalThis.fetch;

  try {
    let fetchMode = 'create_ok';
    let createAttempts = 0;

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = String(init.method || 'GET').toUpperCase();

      if (u.includes('/api/v2/contacts?')) {
        if (fetchMode === 'duplicate_found') {
          return jsonResponse(200, [{ id: 888, name: 'Existing CRM Lead' }]);
        }
        return jsonResponse(200, []);
      }

      if (u.endsWith('/api/v2/contacts') && method === 'POST') {
        createAttempts += 1;
        if (fetchMode === 'transient_once' && createAttempts === 1) {
          return jsonResponse(503, { message: 'Freshdesk temporarily unavailable' });
        }
        if (fetchMode === 'persistent_fail') {
          return jsonResponse(500, { message: 'Internal failure Bearer super_secret_token_xyz' });
        }
        return jsonResponse(201, { id: 500 + createAttempts, name: 'Created Contact' });
      }

      if (u.includes('/api/v2/contacts/') && method === 'PUT') {
        return jsonResponse(200, { id: 888, name: 'Updated Contact' });
      }

      if (u.includes('/api/v2/tickets')) {
        if (method === 'GET') return jsonResponse(200, []);
        return jsonResponse(201, { id: 901, subject: 'WhatsApp: Test' });
      }

      return jsonResponse(200, {});
    };

    await withTeam(teamA.teamId, async () => {
      await saveProviderConfig('freshdesk', { domain: 'audit.freshdesk.com', apiKey: 'test-fd-key' });
      await setActiveCrmProvider('freshdesk');
      await saveChatSyncSettings(teamA.actor.id, {
        autoTrackEnabled: true,
        autoCreateLeads: true,
        autoSyncToCrm: true,
        defaultRecordType: 'ticket',
        duplicateRule: 'update'
      });

      // 1) New lead auto-capture + defaultRecordType + CRM sync success
      const captured1 = await autoTrackChat(
        {
          isGroup: false,
          waName: 'Ravi Kumar',
          phoneNumber: '+91 98765 00001',
          defaultRecordType: 'ticket',
          autoCreateLeads: true,
          messages: [{ from: 'customer', text: 'Need pricing please' }]
        },
        teamA.actor
      );
      assert.equal(captured1.created, true);
      assert.equal(captured1.lead.leadType, 'ticket');

      const sync1 = await syncLead(captured1.lead.id, teamA.actor, 'freshdesk');
      assert.equal(sync1.synced, true);
      assert.ok(sync1.crmRecordId);
      const lead1Row = await queryOne('SELECT crm_sync_status, crm_record_id FROM team_leads WHERE id = ?', [captured1.lead.id]);
      assert.equal(lead1Row.crm_sync_status, 'synced');
      assert.equal(lead1Row.crm_record_id, sync1.crmRecordId);

      // 2) Existing contact WITHOUT a lead -> autoTrackChat creates missing lead
      await query(
        `INSERT INTO contacts (team_id, wa_name, phone_number, phone_normalized, first_interaction_at, last_interaction_at, assigned_user_id)
         VALUES (?, ?, ?, ?, NOW(), NOW(), ?)`,
        [teamA.teamId, 'Sita Devi', '+91 98765 00002', '919876500002', teamA.actor.id]
      );
      const orphanBefore = await listLeadsNeedingName();
      assert.equal(orphanBefore.length, 0);
      const captured2 = await autoTrackChat(
        {
          isGroup: false,
          waName: 'Sita Devi',
          phoneNumber: '+91 98765 00002',
          autoCreateLeads: true,
          messages: [{ from: 'customer', text: 'Follow up' }]
        },
        teamA.actor
      );
      assert.equal(captured2.created, true);
      assert.equal(captured2.lead.name, 'Sita Devi');

      // 3) Incomplete record (missing required CRM field) -> saved locally, NOT synced, returns exact missingFields
      await query(
        `INSERT INTO crm_field_mappings (team_id, provider, crm_module, local_field, crm_field, is_required)
         VALUES (?, 'freshdesk', 'Leads', 'email', 'email', 1)`,
        [teamA.teamId]
      );
      await assert.rejects(
        syncLead(captured2.lead.id, teamA.actor, 'freshdesk'),
        (err) =>
          err.code === 'CRM_REQUIRED_FIELDS_MISSING' &&
          Array.isArray(err.missingFields) &&
          err.missingFields.length === 1 &&
          err.missingFields[0].localField === 'email'
      );
      const lead2Row = await queryOne('SELECT crm_sync_status, crm_sync_error FROM team_leads WHERE id = ?', [captured2.lead.id]);
      assert.equal(lead2Row.crm_sync_status, 'failed');
      assert.match(lead2Row.crm_sync_error, /Missing required/i);

      // Remove required email rule so subsequent tests run cleanly
      await query("DELETE FROM crm_field_mappings WHERE provider = 'freshdesk' AND local_field = 'email'");

      // 4) Duplicate handling: skip, flag, update
      fetchMode = 'duplicate_found';
      await saveChatSyncSettings(teamA.actor.id, { duplicateRule: 'skip' });
      const skipRes = await syncLead(captured2.lead.id, teamA.actor, 'freshdesk');
      assert.equal(skipRes.synced, false);
      assert.equal(skipRes.skippedDuplicate, true);
      assert.equal(skipRes.action, 'skipped_duplicate');

      await saveChatSyncSettings(teamA.actor.id, { duplicateRule: 'flag' });
      await assert.rejects(
        syncLead(captured2.lead.id, teamA.actor, 'freshdesk'),
        (err) => err.code === 'CRM_DUPLICATE'
      );

      await saveChatSyncSettings(teamA.actor.id, { duplicateRule: 'update' });
      await setSetting('crm_auto_update_duplicates', 'true');
      const updateRes = await syncLead(captured2.lead.id, teamA.actor, 'freshdesk');
      assert.equal(updateRes.synced, true);
      assert.equal(updateRes.action, 'updated');
      assert.equal(updateRes.crmRecordId, '888');

      // 5) Temporary CRM API failure -> transient retry succeeds; persistent failure preserves local record & redacts secrets
      const lead3 = await createLead({ name: 'Retry Lead', phone: '+91 98765 00003' }, teamA.actor);
      fetchMode = 'transient_once';
      createAttempts = 0;
      const retryOk = await syncLead(lead3.id, teamA.actor, 'freshdesk');
      assert.equal(retryOk.synced, true);
      assert.equal(retryOk.attempts, 2);

      const lead4 = await createLead({ name: 'Fail Lead', phone: '+91 98765 00004' }, teamA.actor);
      fetchMode = 'persistent_fail';
      await assert.rejects(
        syncLead(lead4.id, teamA.actor, 'freshdesk'),
        (err) => err.code === 'CRM_SYNC_FAILED' && err.retryable === true && !err.message.includes('super_secret_token_xyz')
      );
      const lead4Row = await queryOne('SELECT crm_sync_status, crm_sync_error FROM team_leads WHERE id = ?', [lead4.id]);
      assert.equal(lead4Row.crm_sync_status, 'failed');
      assert.ok(!lead4Row.crm_sync_error.includes('super_secret_token_xyz'));
    });

    // 6) Team isolation: team B sees zero leads/contacts from team A
    await withTeam(teamB.teamId, async () => {
      assert.equal((await queryOne('SELECT COUNT(*) AS n FROM team_leads')).n, 0);
      assert.equal((await queryOne('SELECT COUNT(*) AS n FROM team_contacts')).n, 0);
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});
