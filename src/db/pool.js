import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config/env.js';
import { initSqliteSchema } from './sqlite-schema.js';

const dbPath = config.db.sqlitePath;
if (dbPath !== ':memory:') {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
}

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
initSqliteSchema(db);

// Only authenticated admins get an unrestricted organization context.
// Ordinary requests retain their home team even inside the organization view.
const organizationContext = new AsyncLocalStorage();
export function withOrganization(orgId, work, ownTeamId = null) {
  if (!Number.isSafeInteger(orgId) || orgId <= 0) throw new Error('Invalid organization');
  return organizationContext.run({ orgId, ownTeamId }, work);
}
db.function('current_organization', () => organizationContext.getStore()?.orgId ?? null);
db.function('organization_team_limit', () => organizationContext.getStore()?.ownTeamId ?? null);
db.exec(`CREATE TEMP VIEW org_teams AS SELECT * FROM teams
  WHERE organization_id IS current_organization()
  AND (organization_team_limit() IS NULL OR id=organization_team_limit())`);

const teamContext = new AsyncLocalStorage();
export function withTeam(teamId, work) {
  if (!Number.isSafeInteger(teamId) || teamId <= 0) throw new Error('Invalid team');
  return teamContext.run(teamId, work);
}
db.function('current_team', () => {
  const team = teamContext.getStore();
  if (!team && config.nodeEnv !== 'test') throw new Error('Missing authenticated team');
  return team ?? null;
});
for (const table of ['contacts','leads','app_settings','crm_connections','crm_field_mappings']) {
  db.exec(`CREATE TEMP VIEW team_${table} AS SELECT * FROM ${table} WHERE team_id IS current_team()`);
}
db.exec(`CREATE TEMP VIEW team_extractions AS SELECT * FROM extractions
    WHERE created_by IN (SELECT id FROM users WHERE team_id=current_team());
  CREATE TEMP VIEW team_follow_ups AS SELECT * FROM follow_ups WHERE lead_id IN (SELECT id FROM team_leads);
  CREATE TEMP VIEW team_lead_crm_links AS SELECT * FROM lead_crm_links WHERE lead_id IN (SELECT id FROM team_leads);
  CREATE TEMP VIEW team_activities AS SELECT * FROM activities WHERE
    (lead_id IN (SELECT id FROM team_leads) OR contact_id IN (SELECT id FROM team_contacts)
      OR (lead_id IS NULL AND contact_id IS NULL AND user_id IN (SELECT id FROM users WHERE team_id=current_team())));`);

const CONFLICT_KEYS = {
  app_settings: 'team_id, setting_key',
  crm_connections: 'team_id, provider',
  contacts: 'team_id, phone_normalized',
  users: 'email'
};

function translateSql(rawSql) {
  let sql = String(rawSql).trim();
  sql = sql.replace(/\bFOR\s+UPDATE\b/gi, '');
  sql = sql.replace(/\bNOW\(\)/gi, "datetime('now')");
  sql = sql.replace(/\bINSERT\s+IGNORE\s+INTO\b/gi, 'INSERT OR IGNORE INTO');

  const onDupIdx = sql.search(/\bON\s+DUPLICATE\s+KEY\s+UPDATE\b/i);
  if (onDupIdx !== -1) {
    const before = sql.slice(0, onDupIdx).trim();
    let after = sql.slice(onDupIdx).replace(/^ON\s+DUPLICATE\s+KEY\s+UPDATE\s*/i, '');
    after = after.replace(/\bid\s*=\s*LAST_INSERT_ID\s*\(\s*id\s*\)\s*,?/gi, '');
    after = after.replace(/\bVALUES\s*\(\s*([a-zA-Z0-9_]+)\s*\)/gi, 'excluded.$1');

    const tableMatch = before.match(/\bINTO\s+[`"]?([a-zA-Z0-9_]+)[`"]?/i);
    const tableName = tableMatch?.[1]?.toLowerCase() || '';
    const conflictKey = CONFLICT_KEYS[tableName] || 'id';
    sql = `${before} ON CONFLICT(${conflictKey}) DO UPDATE SET ${after.trim()}`;
  }

  return sql;
}

function normalizeParams(params = []) {
  return params.map((value) => {
    if (value === undefined || value === null) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value instanceof Date) return value.toISOString();
    return value;
  });
}

function isSelectLike(sql) {
  return /^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(sql.trim()) || /\bRETURNING\b/i.test(sql);
}

function executeSync(rawSql, params = []) {
  const sql = translateSql(rawSql);
  const bound = normalizeParams(params);
  const stmt = db.prepare(sql);
  if (isSelectLike(sql)) {
    const rows = stmt.all(...bound).map((row) => ({ ...row }));
    return [rows, []];
  }
  const info = stmt.run(...bound);
  return [{ insertId: Number(info.lastInsertRowid), affectedRows: Number(info.changes) }, []];
}

let txQueue = Promise.resolve();

function createConnection() {
  return {
    async execute(sql, params = []) {
      return executeSync(sql, params);
    },
    async query(sql, params = []) {
      return executeSync(sql, params);
    },
    async beginTransaction() {
      db.exec('BEGIN IMMEDIATE');
    },
    async commit() {
      db.exec('COMMIT');
    },
    async rollback() {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if no transaction is active.
      }
    },
    release() {}
  };
}

export const pool = {
  async execute(sql, params = []) {
    return executeSync(sql, params);
  },
  async query(sql, params = []) {
    return executeSync(sql, params);
  },
  async getConnection() {
    return createConnection();
  },
  async end() {
    try {
      db.close();
    } catch {
      // Ignore if already closed.
    }
  }
};

export async function query(sql, params = []) {
  const [rows] = executeSync(sql, params);
  return rows;
}

export async function queryOne(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] ?? null;
}

export async function withTransaction(work) {
  let releaseGate;
  const prev = txQueue;
  txQueue = new Promise((resolve) => {
    releaseGate = resolve;
  });
  await prev;

  const connection = createConnection();
  try {
    await connection.beginTransaction();
    const result = await work(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    releaseGate();
  }
}

export async function pingDatabase() {
  executeSync('SELECT 1');
  return true;
}
