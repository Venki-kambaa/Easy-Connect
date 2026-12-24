import test from 'node:test';
import assert from 'node:assert/strict';
process.env.REDIS_URL = '';
process.env.SQLITE_PATH = ':memory:';
const { withTeam, query, pool } = await import('../src/db/pool.js');
const { getSetting, setSetting } = await import('../src/services/settings.service.js');
const { getConnectionRow, disconnectCrm } = await import('../src/services/crm/index.js');

test('concurrent teams can reuse phone numbers, providers and keys', async () => {
  await query("INSERT INTO organizations(name) VALUES ('Organization')");
  await query("INSERT INTO teams(organization_id,name) VALUES (1,'A'),(1,'B')");
  await Promise.all([1,2].map(id => withTeam(id, async () => {
    await setSetting('workspace_name', String(id));
    await query("INSERT INTO contacts(team_id,phone_number,phone_normalized) VALUES (current_team(),'12345678','12345678')");
    await query("INSERT INTO leads(team_id,name) VALUES (current_team(),'Unassigned')");
    await query("INSERT INTO crm_connections(team_id,provider,access_token) VALUES (current_team(),'zoho',?)",[String(id)]);
  })));
  for (const id of [1,2]) await withTeam(id, async () => {
    assert.equal(await getSetting('workspace_name'),String(id));
    assert.equal((await getConnectionRow('zoho')).access_token,String(id));
    for (const table of ['team_contacts','team_leads']) {
      assert.deepEqual(await query(`SELECT team_id FROM ${table}`), [{team_id:id}]);
    }
    await disconnectCrm('zoho');
    assert.equal(await getConnectionRow('zoho'),null);
  });
  await pool.end();
});

test('legacy SQLite ownership is backfilled once, preserving links and orphaning deleted teams', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { initSqliteSchema } = await import('../src/db/sqlite-schema.js');
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT);
    INSERT INTO app_settings VALUES ('workspace_name','Legacy');
    CREATE TABLE teams(id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO teams VALUES (1,'A');
    CREATE TABLE contacts(id INTEGER PRIMARY KEY, phone_normalized TEXT NOT NULL UNIQUE,
      workspace_id INTEGER, assigned_user_id INTEGER);
    INSERT INTO contacts VALUES (1,'12345678',NULL,NULL);
    CREATE TABLE leads(id INTEGER PRIMARY KEY, contact_id INTEGER REFERENCES contacts(id),
      workspace_id INTEGER, assigned_user_id INTEGER, created_by INTEGER, phone_normalized TEXT,
      crm_sync_status TEXT, crm_provider TEXT, crm_record_id TEXT, crm_record_url TEXT, status TEXT, created_at TEXT);
    INSERT INTO leads(id,contact_id,workspace_id) VALUES (1,1,1);`);
  initSqliteSchema(db);
  assert.equal(db.prepare('SELECT team_id FROM contacts').get().team_id,1);
  assert.equal(db.prepare('SELECT team_id FROM app_settings').get().team_id,1);
  db.exec("INSERT INTO teams(id,organization_id,name) VALUES (2,1,'B'); INSERT INTO contacts(id,team_id,phone_normalized) VALUES (2,2,'12345678')");
  db.exec('DELETE FROM teams WHERE id=1');
  initSqliteSchema(db);
  assert.equal(db.prepare('SELECT team_id FROM app_settings').get().team_id,null);
  assert.equal(db.prepare('SELECT contact_id FROM leads').get().contact_id,1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  db.close();
});
