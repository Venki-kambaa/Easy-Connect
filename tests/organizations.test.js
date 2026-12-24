import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initSqliteSchema } from '../src/db/sqlite-schema.js';
import { verifyForeignKeys } from './foreign-keys.js';

test('organization upgrade keeps team identities, enforces ownership and isolates reusable keys', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE teams(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
    INSERT INTO teams(id,name) VALUES (7,'North'),(20,'South')`);
  initSqliteSchema(db);
  db.exec("INSERT INTO teams(organization_id,name) SELECT organization_id,'South' FROM teams WHERE id=7");
  initSqliteSchema(db);
  const scalar = sql => Object.values(db.prepare(sql).get())[0];
  assert.equal(scalar('PRAGMA foreign_keys'),1);
  assert.equal(scalar("SELECT COUNT(*) FROM app_schema_migrations WHERE name='004_organizations'"),1);
  assert.equal(scalar('SELECT COUNT(*) FROM organizations'),2);
  assert.equal(scalar('SELECT COUNT(*) FROM teams WHERE organization_id IS NULL'),0);
  assert.equal(scalar('SELECT COUNT(*) FROM teams JOIN organizations o ON o.id=teams.organization_id WHERE teams.id IN (7,20) AND teams.name=o.name'),2);
  assert.throws(() => db.exec("INSERT INTO organizations(name) VALUES ('NORTH')"), /UNIQUE/);
  assert.throws(() => db.exec("INSERT INTO teams(name) VALUES ('Missing')"), /NOT NULL/);
  assert.throws(() => db.exec("INSERT INTO teams(name,organization_id) VALUES ('Missing',999)"), /FOREIGN KEY/);
  assert.throws(() => db.exec("INSERT INTO teams(name,organization_id) SELECT 'south',organization_id FROM teams WHERE id=7"), /UNIQUE/);
  assert.throws(() => db.exec("INSERT INTO leads(team_id,name) VALUES (999,'Bad')"), /FOREIGN KEY/);
  assert.throws(() => db.exec("INSERT INTO users(name,email,password_hash,role) VALUES ('X','x','x','unknown')"), /FOREIGN KEY/);
  for (const sql of [
    "INSERT INTO contacts(team_id,phone_number,phone_normalized) VALUES (?,'12345678','12345678')",
    "INSERT INTO crm_connections(team_id,provider,access_token) VALUES (?,'zoho','fixture')",
    "INSERT INTO crm_field_mappings(team_id,provider,crm_module,local_field,crm_field) VALUES (?,'zoho','Leads','name','Name')",
    "INSERT INTO app_settings(team_id,setting_key) VALUES (?,'workspace_name')"
  ]) {
    const insert = db.prepare(sql);
    insert.run(7);
    insert.run(21);
    assert.throws(() => insert.run(7), /UNIQUE/);
  }
  verifyForeignKeys(db.prepare(`SELECT m.name AS child, fk."from" AS col, fk."table" AS parent,
    fk."to" AS target, fk.on_delete AS action FROM sqlite_master m, pragma_foreign_key_list(m.name) fk
    WHERE m.type='table'`).all());
  db.exec("DELETE FROM organizations WHERE name='North'");
  assert.equal(scalar('SELECT COUNT(*) FROM teams'),1);
  assert.equal(scalar('SELECT COUNT(*) FROM contacts WHERE team_id IS NULL'),2);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});
