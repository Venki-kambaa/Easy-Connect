-- 001_init.sql — initial schema for WhatsApp CRM Assistant
-- Targets MySQL 8 / MariaDB 10.6+

CREATE TABLE IF NOT EXISTS teams (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(120) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  team_id BIGINT UNSIGNED NULL,
  name VARCHAR(120) NOT NULL,
  email VARCHAR(190) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('admin', 'manager', 'sales_rep') NOT NULL DEFAULT 'sales_rep',
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_email (email),
  KEY idx_users_team (team_id),
  CONSTRAINT fk_users_team FOREIGN KEY (team_id) REFERENCES teams (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  token_hash CHAR(64) NOT NULL,
  expires_at DATETIME NOT NULL,
  revoked_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_refresh_tokens_hash (token_hash),
  KEY idx_refresh_tokens_user (user_id),
  CONSTRAINT fk_refresh_tokens_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS oauth_states (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  provider VARCHAR(40) NOT NULL,
  state_hash CHAR(64) NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_oauth_states_hash (state_hash),
  KEY idx_oauth_states_user (user_id),
  CONSTRAINT fk_oauth_states_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS contacts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  wa_name VARCHAR(190) NULL,
  phone_number VARCHAR(40) NOT NULL,
  phone_normalized VARCHAR(32) NOT NULL,
  profile_pic_url VARCHAR(1000) NULL,
  first_interaction_at DATETIME NULL,
  last_interaction_at DATETIME NULL,
  is_important TINYINT(1) NOT NULL DEFAULT 0,
  tags JSON NULL,
  assigned_user_id BIGINT UNSIGNED NULL,
  crm_provider VARCHAR(40) NULL,
  crm_record_id VARCHAR(80) NULL,
  crm_record_url VARCHAR(1000) NULL,
  crm_status VARCHAR(40) NOT NULL DEFAULT 'not_synced',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_contacts_phone (phone_normalized),
  KEY idx_contacts_name (wa_name),
  KEY idx_contacts_assigned (assigned_user_id),
  KEY idx_contacts_crm (crm_provider, crm_record_id),
  KEY idx_contacts_last_interaction (last_interaction_at),
  CONSTRAINT fk_contacts_user FOREIGN KEY (assigned_user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS leads (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  contact_id BIGINT UNSIGNED NULL,
  name VARCHAR(190) NOT NULL,
  phone VARCHAR(40) NULL,
  phone_normalized VARCHAR(32) NULL,
  email VARCHAR(190) NULL,
  company VARCHAR(190) NULL,
  location VARCHAR(190) NULL,
  city VARCHAR(120) NULL,
  country VARCHAR(120) NULL,
  product_service VARCHAR(255) NULL,
  category VARCHAR(120) NULL,
  quantity VARCHAR(120) NULL,
  budget VARCHAR(120) NULL,
  requirements TEXT NULL,
  delivery_date DATE NULL,
  timeline VARCHAR(120) NULL,
  status ENUM('new', 'contacted', 'qualified', 'proposal', 'negotiation', 'converted', 'lost') NOT NULL DEFAULT 'new',
  priority ENUM('low', 'medium', 'high', 'urgent') NOT NULL DEFAULT 'medium',
  score TINYINT UNSIGNED NULL,
  intent VARCHAR(120) NULL,
  source VARCHAR(120) NULL,
  lead_type VARCHAR(80) NULL,
  deal_value DECIMAL(12, 2) NULL,
  next_action TEXT NULL,
  follow_up_at DATETIME NULL,
  tags JSON NULL,
  assigned_user_id BIGINT UNSIGNED NULL,
  crm_provider VARCHAR(40) NULL,
  crm_record_id VARCHAR(80) NULL,
  crm_record_url VARCHAR(1000) NULL,
  crm_sync_status ENUM('not_synced', 'pending', 'synced', 'failed') NOT NULL DEFAULT 'not_synced',
  crm_sync_error TEXT NULL,
  last_synced_at DATETIME NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_leads_contact (contact_id),
  KEY idx_leads_status (status),
  KEY idx_leads_priority (priority),
  KEY idx_leads_assigned (assigned_user_id),
  KEY idx_leads_sync (crm_sync_status),
  KEY idx_leads_follow_up (follow_up_at),
  KEY idx_leads_created (created_at),
  KEY idx_leads_phone (phone_normalized),
  KEY idx_leads_email (email),
  FULLTEXT KEY ft_leads_search (name, company, product_service, requirements),
  CONSTRAINT fk_leads_contact FOREIGN KEY (contact_id) REFERENCES contacts (id) ON DELETE SET NULL,
  CONSTRAINT fk_leads_assigned FOREIGN KEY (assigned_user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_leads_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS lead_products (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  lead_id BIGINT UNSIGNED NOT NULL,
  product_name VARCHAR(255) NULL,
  service_name VARCHAR(255) NULL,
  category VARCHAR(120) NULL,
  quantity VARCHAR(120) NULL,
  budget VARCHAR(120) NULL,
  requirements TEXT NULL,
  delivery_date DATE NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_lead_products_lead (lead_id),
  CONSTRAINT fk_lead_products_lead FOREIGN KEY (lead_id) REFERENCES leads (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS notes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  lead_id BIGINT UNSIGNED NULL,
  contact_id BIGINT UNSIGNED NULL,
  user_id BIGINT UNSIGNED NULL,
  body TEXT NOT NULL,
  source ENUM('user', 'ai') NOT NULL DEFAULT 'user',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_notes_lead (lead_id, created_at),
  KEY idx_notes_contact (contact_id, created_at),
  CONSTRAINT fk_notes_lead FOREIGN KEY (lead_id) REFERENCES leads (id) ON DELETE CASCADE,
  CONSTRAINT fk_notes_contact FOREIGN KEY (contact_id) REFERENCES contacts (id) ON DELETE CASCADE,
  CONSTRAINT fk_notes_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS activities (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  lead_id BIGINT UNSIGNED NULL,
  contact_id BIGINT UNSIGNED NULL,
  user_id BIGINT UNSIGNED NULL,
  type VARCHAR(60) NOT NULL,
  description TEXT NOT NULL,
  metadata JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_activities_lead (lead_id, created_at),
  KEY idx_activities_contact (contact_id, created_at),
  KEY idx_activities_created (created_at),
  CONSTRAINT fk_activities_lead FOREIGN KEY (lead_id) REFERENCES leads (id) ON DELETE CASCADE,
  CONSTRAINT fk_activities_contact FOREIGN KEY (contact_id) REFERENCES contacts (id) ON DELETE CASCADE,
  CONSTRAINT fk_activities_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS follow_ups (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  lead_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NULL,
  title VARCHAR(190) NOT NULL,
  notes TEXT NULL,
  due_at DATETIME NOT NULL,
  status ENUM('pending', 'done', 'cancelled') NOT NULL DEFAULT 'pending',
  completed_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_follow_ups_lead (lead_id),
  KEY idx_follow_ups_status_due (status, due_at),
  CONSTRAINT fk_follow_ups_lead FOREIGN KEY (lead_id) REFERENCES leads (id) ON DELETE CASCADE,
  CONSTRAINT fk_follow_ups_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS conversations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  contact_id BIGINT UNSIGNED NOT NULL,
  lead_id BIGINT UNSIGNED NULL,
  captured_by BIGINT UNSIGNED NULL,
  messages LONGTEXT NOT NULL,
  summary TEXT NULL,
  sentiment VARCHAR(20) NULL,
  purchase_readiness VARCHAR(20) NULL,
  captured_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_conversations_contact (contact_id, captured_at),
  KEY idx_conversations_lead (lead_id),
  CONSTRAINT fk_conversations_contact FOREIGN KEY (contact_id) REFERENCES contacts (id) ON DELETE CASCADE,
  CONSTRAINT fk_conversations_lead FOREIGN KEY (lead_id) REFERENCES leads (id) ON DELETE SET NULL,
  CONSTRAINT fk_conversations_user FOREIGN KEY (captured_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS extractions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  contact_id BIGINT UNSIGNED NULL,
  lead_id BIGINT UNSIGNED NULL,
  conversation_id BIGINT UNSIGNED NULL,
  data JSON NOT NULL,
  model VARCHAR(80) NULL,
  status ENUM('draft', 'applied', 'discarded') NOT NULL DEFAULT 'draft',
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_extractions_contact (contact_id, created_at),
  KEY idx_extractions_lead (lead_id),
  KEY idx_extractions_status (status),
  CONSTRAINT fk_extractions_contact FOREIGN KEY (contact_id) REFERENCES contacts (id) ON DELETE CASCADE,
  CONSTRAINT fk_extractions_lead FOREIGN KEY (lead_id) REFERENCES leads (id) ON DELETE SET NULL,
  CONSTRAINT fk_extractions_conversation FOREIGN KEY (conversation_id) REFERENCES conversations (id) ON DELETE SET NULL,
  CONSTRAINT fk_extractions_user FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS crm_connections (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  provider VARCHAR(40) NOT NULL,
  access_token TEXT NOT NULL,
  refresh_token TEXT NULL,
  expires_at DATETIME NULL,
  scope TEXT NULL,
  api_domain VARCHAR(190) NULL,
  accounts_domain VARCHAR(190) NULL,
  org_id VARCHAR(80) NULL,
  metadata JSON NULL,
  connected_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_crm_connections_provider (provider),
  CONSTRAINT fk_crm_connections_user FOREIGN KEY (connected_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS crm_field_mappings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  provider VARCHAR(40) NOT NULL,
  crm_module VARCHAR(40) NOT NULL,
  local_field VARCHAR(80) NOT NULL,
  crm_field VARCHAR(120) NOT NULL,
  transform VARCHAR(40) NULL,
  is_required TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_crm_mapping (provider, crm_module, local_field),
  KEY idx_crm_mapping_provider (provider)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS app_settings (
  setting_key VARCHAR(80) NOT NULL,
  setting_value TEXT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (setting_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO crm_field_mappings (provider, crm_module, local_field, crm_field, transform, is_required)
VALUES
  ('zoho', 'Leads', 'name', 'Last_Name', NULL, 1),
  ('zoho', 'Leads', 'phone', 'Phone', NULL, 0),
  ('zoho', 'Leads', 'email', 'Email', NULL, 0),
  ('zoho', 'Leads', 'company', 'Company', 'company_or_default', 1),
  ('zoho', 'Leads', 'city', 'City', NULL, 0),
  ('zoho', 'Leads', 'country', 'Country', NULL, 0),
  ('zoho', 'Leads', 'requirements', 'Description', NULL, 0),
  ('zoho', 'Leads', 'source', 'Lead_Source', 'source_or_default', 0),
  ('zoho', 'Leads', 'status', 'Lead_Status', 'lead_status', 0),
  ('zoho', 'Contacts', 'name', 'Last_Name', NULL, 1),
  ('zoho', 'Contacts', 'phone', 'Phone', NULL, 0),
  ('zoho', 'Contacts', 'email', 'Email', NULL, 0),
  ('zoho', 'Contacts', 'company', 'Account_Name', NULL, 0)
ON DUPLICATE KEY UPDATE crm_field = VALUES(crm_field);

INSERT INTO app_settings (setting_key, setting_value)
VALUES
  ('ai_model', 'gemini-2.0-flash'),
  ('zoho_lead_status_map', '{"new":"Not Contacted","contacted":"Contacted","qualified":"Pre-Qualified","proposal":"Pre-Qualified","negotiation":"Contacted","converted":"Closed (Won)","lost":"Closed (Lost)"}'),
  ('crm_auto_update_duplicates', 'true'),
  ('workspace_name', 'WhatsApp CRM')
ON DUPLICATE KEY UPDATE setting_key = setting_key;
