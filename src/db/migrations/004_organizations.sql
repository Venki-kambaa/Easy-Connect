-- MySQL 8 / MariaDB 10.6. Guard DDL so an interrupted upgrade can resume.
CREATE TABLE IF NOT EXISTS organizations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_organizations_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET @ddl = IF(EXISTS (SELECT 1 FROM information_schema.columns
  WHERE table_schema=DATABASE() AND table_name='teams' AND column_name='organization_id'),
  'SELECT 1', 'ALTER TABLE teams ADD COLUMN organization_id BIGINT UNSIGNED NULL');
PREPARE upgrade FROM @ddl;
EXECUTE upgrade;
DEALLOCATE PREPARE upgrade;

INSERT INTO organizations (name)
  SELECT DISTINCT name FROM teams WHERE organization_id IS NULL
  ON DUPLICATE KEY UPDATE name=organizations.name;
UPDATE teams t JOIN organizations o ON o.name=t.name
  SET t.organization_id=o.id, t.updated_at=t.updated_at WHERE t.organization_id IS NULL;

SET @ddl = IF(EXISTS (SELECT 1 FROM information_schema.table_constraints
  WHERE table_schema=DATABASE() AND table_name='teams' AND constraint_name='fk_teams_organization'),
  'SELECT 1', 'ALTER TABLE teams
    MODIFY organization_id BIGINT UNSIGNED NOT NULL,
    ADD INDEX idx_teams_organization (organization_id),
    ADD UNIQUE KEY uq_teams_organization_name (organization_id,name),
    ADD CONSTRAINT fk_teams_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE');
PREPARE upgrade FROM @ddl;
EXECUTE upgrade;
DEALLOCATE PREPARE upgrade;

CREATE TABLE IF NOT EXISTS roles (
  code VARCHAR(32) NOT NULL PRIMARY KEY,
  label VARCHAR(100) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
INSERT INTO roles (code,label) VALUES
  ('admin','Administrator'), ('manager','Manager'), ('sales_rep','Sales representative')
  ON DUPLICATE KEY UPDATE code=roles.code;

SET @ddl = IF(EXISTS (SELECT 1 FROM information_schema.table_constraints
  WHERE table_schema=DATABASE() AND table_name='users' AND constraint_name='fk_users_role'),
  'SELECT 1', 'ALTER TABLE users
    MODIFY role VARCHAR(32) NOT NULL DEFAULT ''sales_rep'',
    ADD COLUMN manager_id BIGINT UNSIGNED NULL,
    ADD CONSTRAINT fk_users_manager FOREIGN KEY (manager_id) REFERENCES users(id) ON DELETE SET NULL,
    ADD CONSTRAINT fk_users_role FOREIGN KEY (role) REFERENCES roles(code)');
PREPARE upgrade FROM @ddl;
EXECUTE upgrade;
DEALLOCATE PREPARE upgrade;

CREATE TABLE IF NOT EXISTS employee_access_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  team_id BIGINT UNSIGNED NOT NULL,
  actor_id BIGINT UNSIGNED NOT NULL,
  employee_id BIGINT UNSIGNED NOT NULL,
  action VARCHAR(80) NOT NULL,
  previous_role VARCHAR(32) NULL,
  current_role VARCHAR(32) NOT NULL,
  active BOOLEAN NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY idx_employee_events_team (team_id,id),
  FOREIGN KEY (team_id) REFERENCES teams(id),
  FOREIGN KEY (actor_id) REFERENCES users(id),
  FOREIGN KEY (employee_id) REFERENCES users(id),
  FOREIGN KEY (previous_role) REFERENCES roles(code),
  FOREIGN KEY (current_role) REFERENCES roles(code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS lead_crm_links (
  lead_id BIGINT UNSIGNED NOT NULL,
  provider VARCHAR(40) NOT NULL,
  record_id VARCHAR(255) NOT NULL,
  record_url TEXT NULL,
  PRIMARY KEY (lead_id,provider),
  FOREIGN KEY (lead_id) REFERENCES leads(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
INSERT INTO lead_crm_links (lead_id,provider,record_id,record_url)
  SELECT id,crm_provider,crm_record_id,crm_record_url FROM leads
  WHERE crm_sync_status='synced' AND crm_provider IS NOT NULL AND crm_record_id IS NOT NULL
  ON DUPLICATE KEY UPDATE record_id=lead_crm_links.record_id;

CREATE TABLE IF NOT EXISTS app_schema_migrations (name VARCHAR(190) PRIMARY KEY) ENGINE=InnoDB;
INSERT INTO app_schema_migrations(name) VALUES ('004_organizations')
  ON DUPLICATE KEY UPDATE name=app_schema_migrations.name;
