export function initSqliteSchema(db) {
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS organizations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL COLLATE NOCASE UNIQUE,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS teams (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS roles (
      code TEXT PRIMARY KEY,
      label TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS permissions (
      code TEXT PRIMARY KEY,
      label TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS role_permissions (
      role TEXT NOT NULL REFERENCES roles(code) ON DELETE CASCADE,
      permission TEXT NOT NULL REFERENCES permissions(code) ON DELETE CASCADE,
      PRIMARY KEY (role, permission)
    );
    INSERT OR IGNORE INTO roles VALUES
      ('admin','Administrator'), ('manager','Manager'), ('sales_rep','Sales representative');
    INSERT OR IGNORE INTO permissions VALUES
      ('sales.work','Work with shared leads, contacts and follow-ups'),
      ('leads.delete','Delete leads'),
      ('sales.assign','Assign work to employees'),
      ('crm.bulk','Sync leads in bulk'),
      ('employees.supervise','Manage sales representatives and view access history'),
      ('employees.manage','Add employees, change roles and rename the team'),
      ('integrations.manage','Manage CRM connections, mappings and AI settings');
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'sales_rep' REFERENCES roles(code),
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS refresh_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      revoked_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key TEXT NOT NULL,
      setting_value TEXT DEFAULT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS crm_connections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      access_token TEXT NOT NULL,
      refresh_token TEXT DEFAULT NULL,
      expires_at TEXT DEFAULT NULL,
      scope TEXT DEFAULT NULL,
      api_domain TEXT DEFAULT NULL,
      accounts_domain TEXT DEFAULT NULL,
      org_id TEXT DEFAULT NULL,
      metadata TEXT DEFAULT NULL,
      connected_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS crm_field_mappings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      crm_module TEXT NOT NULL,
      local_field TEXT NOT NULL,
      crm_field TEXT NOT NULL,
      transform TEXT DEFAULT NULL,
      is_required INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS oauth_states (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      provider TEXT NOT NULL,
      state_hash TEXT NOT NULL UNIQUE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      used_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      workspace_id INTEGER DEFAULT NULL,
      connection_id INTEGER DEFAULT NULL
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wa_name TEXT DEFAULT NULL,
      phone_number TEXT NOT NULL,
      phone_normalized TEXT NOT NULL,
      profile_pic_url TEXT DEFAULT NULL,
      first_interaction_at TEXT DEFAULT NULL,
      last_interaction_at TEXT DEFAULT NULL,
      is_important INTEGER NOT NULL DEFAULT 0,
      tags TEXT DEFAULT NULL,
      assigned_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      crm_provider TEXT DEFAULT NULL,
      crm_record_id TEXT DEFAULT NULL,
      crm_record_url TEXT DEFAULT NULL,
      crm_status TEXT NOT NULL DEFAULT 'not_synced',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      workspace_id INTEGER DEFAULT NULL,
      team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
      name TEXT NOT NULL,
      phone TEXT DEFAULT NULL,
      phone_normalized TEXT DEFAULT NULL,
      email TEXT DEFAULT NULL,
      company TEXT DEFAULT NULL,
      location TEXT DEFAULT NULL,
      city TEXT DEFAULT NULL,
      country TEXT DEFAULT NULL,
      product_service TEXT DEFAULT NULL,
      category TEXT DEFAULT NULL,
      quantity TEXT DEFAULT NULL,
      budget TEXT DEFAULT NULL,
      requirements TEXT DEFAULT NULL,
      delivery_date TEXT DEFAULT NULL,
      timeline TEXT DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      priority TEXT NOT NULL DEFAULT 'medium',
      score INTEGER DEFAULT NULL,
      intent TEXT DEFAULT NULL,
      source TEXT DEFAULT NULL,
      lead_type TEXT DEFAULT NULL,
      deal_value REAL DEFAULT NULL,
      next_action TEXT DEFAULT NULL,
      follow_up_at TEXT DEFAULT NULL,
      tags TEXT DEFAULT NULL,
      assigned_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      crm_provider TEXT DEFAULT NULL,
      crm_record_id TEXT DEFAULT NULL,
      crm_record_url TEXT DEFAULT NULL,
      crm_sync_status TEXT NOT NULL DEFAULT 'not_synced',
      crm_sync_error TEXT DEFAULT NULL,
      last_synced_at TEXT DEFAULT NULL,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      workspace_id INTEGER DEFAULT NULL,
      team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS lead_crm_links (
      lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      record_id TEXT NOT NULL,
      record_url TEXT,
      PRIMARY KEY (lead_id, provider)
    );
    INSERT OR IGNORE INTO lead_crm_links (lead_id, provider, record_id, record_url)
      SELECT id, crm_provider, crm_record_id, crm_record_url FROM leads
      WHERE crm_sync_status = 'synced' AND crm_provider IS NOT NULL AND crm_record_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS lead_products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      product_name TEXT DEFAULT NULL,
      service_name TEXT DEFAULT NULL,
      category TEXT DEFAULT NULL,
      quantity TEXT DEFAULT NULL,
      budget TEXT DEFAULT NULL,
      requirements text DEFAULT NULL,
      delivery_date TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
      lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
      captured_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      messages TEXT NOT NULL,
      summary TEXT DEFAULT NULL,
      sentiment TEXT DEFAULT NULL,
      purchase_readiness TEXT DEFAULT NULL,
      captured_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS extractions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
      lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
      conversation_id INTEGER REFERENCES conversations(id) ON DELETE SET NULL,
      data TEXT NOT NULL,
      model TEXT DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE,
      contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      body TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS follow_ups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      title TEXT NOT NULL,
      notes TEXT DEFAULT NULL,
      due_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      completed_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS activities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE,
      contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      type TEXT NOT NULL,
      description TEXT NOT NULL,
      metadata TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS employee_access_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      team_id INTEGER NOT NULL REFERENCES teams(id),
      actor_id INTEGER NOT NULL REFERENCES users(id),
      employee_id INTEGER NOT NULL REFERENCES users(id),
      action TEXT NOT NULL,
      previous_role TEXT REFERENCES roles(code),
      current_role TEXT NOT NULL REFERENCES roles(code),
      active INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_employee_events_team ON employee_access_events(team_id, id);
    CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);
    CREATE INDEX IF NOT EXISTS idx_leads_phone_norm ON leads(phone_normalized);
    CREATE INDEX IF NOT EXISTS idx_leads_crm ON leads(crm_provider, crm_record_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_lead ON conversations(lead_id);
    CREATE INDEX IF NOT EXISTS idx_followups_status ON follow_ups(status, due_at);
    CREATE INDEX IF NOT EXISTS idx_activities_created ON activities(created_at);
  `);

  migrateTeams(db);

  // A generated foreign key also validates the original role column on existing installations.
  const columns = db.prepare('PRAGMA table_xinfo(users)').all();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!columns.some(column => column.name === 'role_ref')) {
      db.exec(`ALTER TABLE users ADD COLUMN role_ref TEXT GENERATED ALWAYS AS (role) VIRTUAL REFERENCES roles(code);
        INSERT OR IGNORE INTO role_permissions SELECT 'admin', code FROM permissions;
        INSERT OR IGNORE INTO role_permissions SELECT 'manager', code FROM permissions
          WHERE code IN ('sales.work','sales.assign','leads.delete','crm.bulk','employees.supervise');
        INSERT OR IGNORE INTO role_permissions VALUES ('sales_rep','sales.work');`);
    }
    if (!columns.some(column => column.name === 'session_version')) {
      db.exec('ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0');
    }
    if (!columns.some(column => column.name === 'manager_id')) {
      db.exec('ALTER TABLE users ADD COLUMN manager_id INTEGER REFERENCES users(id) ON DELETE SET NULL');
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_users_manager ON users(team_id,manager_id);
      CREATE INDEX IF NOT EXISTS idx_activity_employee ON activities(user_id,created_at);
      CREATE INDEX IF NOT EXISTS idx_lead_creator ON leads(created_by,created_at);
      CREATE INDEX IF NOT EXISTS idx_lead_owner ON leads(assigned_user_id,created_at);`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  migrateOrganizations(db);
}

// Rebuild tables to remove inline UNIQUE constraints while preserving child references.
function migrateTeams(db) {
  db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
  try {
    const singleTeam = '(SELECT MIN(id) FROM teams HAVING COUNT(*)=1)';
    const owners = {
      contacts: 'COALESCE(workspace_id,(SELECT team_id FROM users WHERE id=assigned_user_id))',
      leads: 'COALESCE(workspace_id,(SELECT team_id FROM users WHERE id=assigned_user_id),(SELECT team_id FROM users WHERE id=created_by))',
      crm_connections: '(SELECT team_id FROM users WHERE id=connected_by)',
      crm_field_mappings: singleTeam,
      app_settings: `CASE WHEN setting_key GLOB 'user_profile:*' OR setting_key GLOB 'chat_sync_settings:*'
        OR setting_key GLOB 'password_reset_otp:*'
        THEN (SELECT team_id FROM users WHERE id=substr(setting_key,instr(setting_key,':')+1))
        ELSE ${singleTeam} END`
    };
    db.exec('CREATE TABLE IF NOT EXISTS app_schema_migrations (name TEXT PRIMARY KEY)');
    const upgrading = !db.prepare("SELECT 1 FROM app_schema_migrations WHERE name='team_ownership'").get();
    for (const [table, owner] of Object.entries(owners)) {
      if (db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === 'team_id')) {
        db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_team ON ${table}(team_id)`);
        continue;
      }
      const objects = db.prepare('SELECT type,sql FROM sqlite_master WHERE tbl_name=? AND sql IS NOT NULL').all(table);
      const schema = objects.find(o => o.type === 'table').sql
        .replace(table, table + '_next')
        .replace('setting_key TEXT PRIMARY KEY', 'setting_key TEXT NOT NULL')
        .replace('phone_normalized TEXT NOT NULL UNIQUE', 'phone_normalized TEXT NOT NULL')
        .replace('provider TEXT NOT NULL UNIQUE', 'provider TEXT NOT NULL')
        .replace(/\)\s*$/, ', team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL)');
      db.exec(`${schema};
        INSERT INTO ${table}_next SELECT *, ${owner} FROM ${table};
        DROP TABLE ${table};
        ALTER TABLE ${table}_next RENAME TO ${table};
        CREATE INDEX idx_${table}_team ON ${table}(team_id);`);
      for (const obj of objects) if (obj.type !== 'table') db.exec(obj.sql);
    }
    if (upgrading) db.exec(`UPDATE contacts SET team_id=(
      SELECT MIN(team_id) FROM leads WHERE contact_id=contacts.id
      HAVING COUNT(DISTINCT team_id)=1 AND COUNT(*)=COUNT(team_id)
    ) WHERE team_id IS NULL;
    INSERT INTO app_schema_migrations VALUES ('team_ownership');`);
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_contacts_team_phone ON contacts(team_id, phone_normalized);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_team_provider ON crm_connections(team_id, provider);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_team_setting ON app_settings(team_id, setting_key);`);
    if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Team migration failed foreign key check');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys=ON');
  }
}


// SQLite needs a table rebuild to enforce NOT NULL on an existing referenced column.
// Keep primary keys, AUTOINCREMENT high-water marks, custom indexes and triggers.
function migrateOrganizations(db) {
  const migration = '004_organizations';
  db.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
  try {
    if (!db.prepare('SELECT 1 FROM app_schema_migrations WHERE name=?').get(migration)) {
      const columns = db.prepare('PRAGMA table_info(teams)').all();
      const org = columns.find(c => c.name === 'organization_id');
      if (!org?.notnull) {
        const missing = org ? 'organization_id IS NULL' : '1';
        db.exec(`INSERT INTO organizations(name)
          SELECT DISTINCT name COLLATE NOCASE FROM teams WHERE ${missing}
          ON CONFLICT(name) DO NOTHING`);
        const timestamp = name => columns.some(c => c.name === name) ? name : "datetime('now')";
        const match = '(SELECT o.id FROM organizations o WHERE o.name=t.name)';
        rebuild(db, 'teams', `CREATE TABLE teams_next (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`, `SELECT id, ${org ? 'COALESCE(organization_id,' + match + ')' : match}, name,
          ${timestamp('created_at')}, ${timestamp('updated_at')} FROM teams t`);
      }
      // Older installations validated the generated role_ref column only.
      if (!db.prepare('PRAGMA foreign_key_list(users)').all().some(fk => fk.from === 'role' && fk.table === 'roles')) {
        const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name='users'").get().sql;
        const next = schema.replace(/^CREATE TABLE ["`]?users["`]?/i, 'CREATE TABLE users_next')
          .replace(/\)\s*$/, ', FOREIGN KEY(role) REFERENCES roles(code))');
        const names = db.prepare('PRAGMA table_info(users)').all().map(c => `"${c.name}"`).join(',');
        rebuild(db, 'users', next, `SELECT ${names} FROM users`);
      }
      db.exec(`CREATE INDEX IF NOT EXISTS idx_teams_organization ON teams(organization_id);
        CREATE UNIQUE INDEX IF NOT EXISTS uq_teams_organization_name ON teams(organization_id,name COLLATE NOCASE);
        CREATE UNIQUE INDEX IF NOT EXISTS uq_crm_mapping_team ON crm_field_mappings(team_id,provider,crm_module,local_field);`);
      db.prepare('INSERT INTO app_schema_migrations(name) VALUES (?)').run(migration);
    }
    const violation = db.prepare('PRAGMA foreign_key_check').get();
    if (violation) throw new Error(`Invalid foreign key in ${violation.table}, row ${violation.rowid}`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys=ON');
  }
}

function rebuild(db, table, schema, select) {
  const objects = db.prepare(`SELECT sql FROM sqlite_master WHERE tbl_name=?
    AND type IN ('index','trigger') AND sql IS NOT NULL`).all(table);
  const sequence = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(table);
  db.exec(`${schema};
    INSERT INTO ${table}_next ${select};
    DROP TABLE ${table};
    ALTER TABLE ${table}_next RENAME TO ${table};`);
  if (sequence) db.prepare('UPDATE sqlite_sequence SET seq=max(seq,?) WHERE name=?').run(sequence.seq, table);
  for (const object of objects) db.exec(object.sql);
}
