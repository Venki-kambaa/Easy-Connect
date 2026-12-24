import { verifyForeignKeys } from '../tests/foreign-keys.js';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';

const env = process.env;
assert.equal(env.DB_NAME, 'easyconnect_ci', 'Use a dedicated CI database');
const db = await mysql.createConnection({
  host: env.DB_HOST, port: Number(env.DB_PORT || 3306), database: env.DB_NAME,
  user: env.DB_USER, password: env.DB_PASSWORD
});
try {
  const [keys] = await db.query(`SELECT k.TABLE_NAME AS child, k.COLUMN_NAME AS col,
    k.REFERENCED_TABLE_NAME AS parent, k.REFERENCED_COLUMN_NAME AS target, r.DELETE_RULE AS action
    FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r
      ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME AND r.TABLE_NAME=k.TABLE_NAME
    WHERE k.TABLE_SCHEMA=DATABASE()`);
  verifyForeignKeys(keys);
  await db.beginTransaction();
  const [org] = await db.query("INSERT INTO organizations(name) VALUES ('Acme CI')");
  await assert.rejects(db.query("INSERT INTO organizations(name) VALUES ('ACME CI')"), {code:'ER_DUP_ENTRY'});
  const add = name => db.execute('INSERT INTO teams(organization_id,name) VALUES (?,?)',[org.insertId,name]);
  const [a] = await add('A');
  const [b] = await add('B');
  await assert.rejects(add('a'), {code:'ER_DUP_ENTRY'});
  await assert.rejects(db.query("INSERT INTO teams(organization_id,name) VALUES (0,'Bad')"), {code:'ER_NO_REFERENCED_ROW_2'});
  for (const sql of [
    "INSERT INTO contacts(team_id,phone_number,phone_normalized) VALUES (?, '12345678','12345678')",
    "INSERT INTO crm_connections(team_id,provider,access_token) VALUES (?, 'zoho','fixture')",
    "INSERT INTO app_settings(team_id,setting_key,setting_value) VALUES (?, 'workspace_name','fixture')"
  ]) {
    for (const team of [a,b]) await db.execute(sql,[team.insertId]);
    await assert.rejects(db.execute(sql,[a.insertId]), {code:'ER_DUP_ENTRY'});
  }
  await db.execute("INSERT INTO leads(team_id,name) VALUES (?, 'Test')",[a.insertId]);
  await db.execute('DELETE FROM teams WHERE id=?',[a.insertId]);
  for (const table of ['contacts','leads','crm_connections','app_settings']) {
    const [[row]] = await db.execute(`SELECT COUNT(*) AS n FROM ${table} WHERE team_id=?`,[a.insertId]);
    assert.equal(row.n, 0);
  }
  await db.execute('DELETE FROM organizations WHERE id=?',[org.insertId]);
  const [remaining] = await db.execute('SELECT id FROM teams WHERE id=?',[b.insertId]);
  assert.equal(remaining.length,0);
  console.log('MySQL team constraints passed');
} finally {
  await db.rollback();
  await db.end();
}
