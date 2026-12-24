-- Additive first stage. Existing customer rows remain unassigned pending an
-- approved ownership backfill. Keep the legacy phone uniqueness constraint
-- until existing readers and writers consistently scope contacts by workspace.

ALTER TABLE contacts
  ADD COLUMN workspace_id BIGINT UNSIGNED NULL,
  ADD UNIQUE KEY uq_contacts_workspace_phone (workspace_id, phone_normalized),
  ADD UNIQUE KEY uq_contacts_workspace_id (workspace_id, id),
  ADD CONSTRAINT fk_contacts_workspace FOREIGN KEY (workspace_id) REFERENCES teams (id);

ALTER TABLE leads
  ADD COLUMN workspace_id BIGINT UNSIGNED NULL,
  ADD KEY idx_leads_workspace_contact (workspace_id, contact_id),
  ADD UNIQUE KEY uq_leads_workspace_id (workspace_id, id),
  ADD CONSTRAINT fk_leads_workspace FOREIGN KEY (workspace_id) REFERENCES teams (id),
  ADD CONSTRAINT fk_leads_workspace_contact FOREIGN KEY (workspace_id, contact_id)
    REFERENCES contacts (workspace_id, id);

CREATE TABLE IF NOT EXISTS integration_connections (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  provider VARCHAR(40) NOT NULL,
  label VARCHAR(120) NOT NULL,
  status ENUM('disconnected', 'connected', 'error') NOT NULL DEFAULT 'disconnected',
  region VARCHAR(40) NULL,
  settings JSON NULL,
  account_metadata JSON NULL,
  connected_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_integration_workspace_id (workspace_id, id),
  UNIQUE KEY uq_integration_workspace_label (workspace_id, provider, label),
  CONSTRAINT fk_integration_workspace FOREIGN KEY (workspace_id) REFERENCES teams (id),
  CONSTRAINT fk_integration_actor FOREIGN KEY (connected_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS integration_credentials (
  connection_id BIGINT UNSIGNED NOT NULL,
  credential_name VARCHAR(64) NOT NULL,
  ciphertext TEXT NOT NULL,
  expires_at DATETIME NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (connection_id, credential_name),
  CONSTRAINT fk_credential_connection FOREIGN KEY (connection_id)
    REFERENCES integration_connections (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE oauth_states
  ADD COLUMN workspace_id BIGINT UNSIGNED NULL,
  ADD COLUMN connection_id BIGINT UNSIGNED NULL,
  ADD KEY idx_oauth_workspace_connection (workspace_id, connection_id),
  ADD CONSTRAINT chk_oauth_connection_scope CHECK ((workspace_id IS NULL) = (connection_id IS NULL)),
  ADD CONSTRAINT fk_oauth_workspace_connection FOREIGN KEY (workspace_id, connection_id)
    REFERENCES integration_connections (workspace_id, id);

CREATE TABLE IF NOT EXISTS integration_field_mappings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  connection_id BIGINT UNSIGNED NOT NULL,
  object_key VARCHAR(120) NOT NULL,
  source_field VARCHAR(80) NOT NULL,
  target_field VARCHAR(120) NOT NULL,
  options JSON NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_integration_mapping_target (connection_id, object_key, target_field),
  CONSTRAINT fk_mapping_connection FOREIGN KEY (connection_id)
    REFERENCES integration_connections (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS integration_workflows (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  connection_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(120) NOT NULL,
  trigger_key VARCHAR(80) NOT NULL,
  object_key VARCHAR(120) NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  requires_confirmation BOOLEAN NOT NULL DEFAULT TRUE,
  rules JSON NULL,
  PRIMARY KEY (id),
  KEY idx_workflow_trigger (workspace_id, trigger_key, enabled),
  CONSTRAINT fk_workflow_connection FOREIGN KEY (workspace_id, connection_id)
    REFERENCES integration_connections (workspace_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS external_record_links (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  connection_id BIGINT UNSIGNED NOT NULL,
  contact_id BIGINT UNSIGNED NULL,
  lead_id BIGINT UNSIGNED NULL,
  object_key VARCHAR(120) NOT NULL,
  external_id VARCHAR(190) NOT NULL,
  record_url VARCHAR(1000) NULL,
  last_synced_at DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_external_record (connection_id, object_key, external_id),
  KEY idx_external_contact (workspace_id, contact_id),
  KEY idx_external_lead (workspace_id, lead_id),
  CONSTRAINT chk_external_source CHECK ((contact_id IS NULL) <> (lead_id IS NULL)),
  CONSTRAINT fk_external_connection FOREIGN KEY (workspace_id, connection_id)
    REFERENCES integration_connections (workspace_id, id),
  CONSTRAINT fk_external_contact FOREIGN KEY (workspace_id, contact_id)
    REFERENCES contacts (workspace_id, id),
  CONSTRAINT fk_external_lead FOREIGN KEY (workspace_id, lead_id)
    REFERENCES leads (workspace_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS integration_sync_jobs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  workspace_id BIGINT UNSIGNED NOT NULL,
  connection_id BIGINT UNSIGNED NOT NULL,
  source_type ENUM('contact', 'lead', 'conversation') NOT NULL,
  source_id BIGINT UNSIGNED NOT NULL,
  object_key VARCHAR(120) NOT NULL,
  idempotency_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status ENUM('pending', 'running', 'succeeded', 'failed', 'cancelled') NOT NULL DEFAULT 'pending',
  next_attempt_at DATETIME NULL,
  lease_expires_at DATETIME NULL,
  external_id VARCHAR(190) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_sync_idempotency (connection_id, idempotency_key),
  KEY idx_sync_workspace_status (workspace_id, status, updated_at),
  KEY idx_sync_next_attempt (status, next_attempt_at),
  KEY idx_sync_expired_lease (status, lease_expires_at),
  CONSTRAINT fk_sync_connection FOREIGN KEY (workspace_id, connection_id)
    REFERENCES integration_connections (workspace_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS integration_sync_attempts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  job_id BIGINT UNSIGNED NOT NULL,
  attempt_number INT UNSIGNED NOT NULL,
  status ENUM('running', 'succeeded', 'failed') NOT NULL DEFAULT 'running',
  error_code VARCHAR(80) NULL,
  error_message VARCHAR(500) NULL,
  started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  finished_at DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_sync_attempt (job_id, attempt_number),
  CONSTRAINT fk_sync_attempt_job FOREIGN KEY (job_id)
    REFERENCES integration_sync_jobs (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ai_feature_settings (
  workspace_id BIGINT UNSIGNED NOT NULL,
  feature_key VARCHAR(80) NOT NULL,
  connection_id BIGINT UNSIGNED NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  settings JSON NULL,
  PRIMARY KEY (workspace_id, feature_key),
  CONSTRAINT fk_ai_setting_workspace FOREIGN KEY (workspace_id) REFERENCES teams (id),
  CONSTRAINT fk_ai_setting_connection FOREIGN KEY (workspace_id, connection_id)
    REFERENCES integration_connections (workspace_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ai_prompts (
  workspace_id BIGINT UNSIGNED NOT NULL,
  prompt_key VARCHAR(80) NOT NULL,
  instructions TEXT NOT NULL,
  updated_by BIGINT UNSIGNED NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, prompt_key),
  CONSTRAINT fk_ai_prompt_workspace FOREIGN KEY (workspace_id) REFERENCES teams (id),
  CONSTRAINT fk_ai_prompt_actor FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
