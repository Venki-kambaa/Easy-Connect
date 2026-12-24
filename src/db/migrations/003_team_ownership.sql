ALTER TABLE contacts
  ADD COLUMN team_id BIGINT UNSIGNED NULL,
  ADD KEY idx_contacts_team (team_id),
  ADD CONSTRAINT fk_contacts_team FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE SET NULL,
  DROP INDEX uq_contacts_phone,
  ADD UNIQUE KEY uq_contacts_team_key (team_id, phone_normalized);

ALTER TABLE leads
  ADD COLUMN team_id BIGINT UNSIGNED NULL,
  ADD KEY idx_leads_team (team_id),
  ADD CONSTRAINT fk_leads_team FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE SET NULL;

ALTER TABLE crm_connections
  ADD COLUMN team_id BIGINT UNSIGNED NULL,
  ADD KEY idx_crm_connections_team (team_id),
  ADD CONSTRAINT fk_crm_connections_team FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE SET NULL,
  DROP INDEX uq_crm_connections_provider,
  ADD UNIQUE KEY uq_crm_connections_team_key (team_id, provider);

ALTER TABLE app_settings
  ADD COLUMN team_id BIGINT UNSIGNED NULL,
  ADD KEY idx_app_settings_team (team_id),
  ADD CONSTRAINT fk_app_settings_team FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE SET NULL,
  DROP PRIMARY KEY, ADD COLUMN id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ADD UNIQUE KEY uq_app_settings_team_key (team_id, setting_key);

ALTER TABLE crm_field_mappings
  ADD COLUMN team_id BIGINT UNSIGNED NULL,
  ADD KEY idx_crm_field_mappings_team (team_id),
  ADD CONSTRAINT fk_crm_field_mappings_team FOREIGN KEY (team_id) REFERENCES teams(id) ON DELETE SET NULL,
  DROP INDEX uq_crm_mapping,
  ADD UNIQUE KEY uq_crm_field_mappings_team_key (team_id, provider, crm_module, local_field);

UPDATE contacts c LEFT JOIN users u ON u.id=c.assigned_user_id SET c.team_id=COALESCE(c.workspace_id,u.team_id);
UPDATE leads l LEFT JOIN users u ON u.id=l.assigned_user_id LEFT JOIN users creator ON creator.id=l.created_by
  SET l.team_id=COALESCE(l.workspace_id,u.team_id,creator.team_id);
UPDATE crm_connections c JOIN users u ON u.id=c.connected_by SET c.team_id=u.team_id;
UPDATE crm_field_mappings SET team_id=(SELECT MIN(id) FROM teams HAVING COUNT(*)=1);
UPDATE app_settings s LEFT JOIN users u ON CAST(u.id AS CHAR)=SUBSTRING_INDEX(s.setting_key, ':', -1)
  SET s.team_id=CASE WHEN SUBSTRING_INDEX(s.setting_key, ':', 1) IN ('user_profile','chat_sync_settings','password_reset_otp')
  THEN u.team_id ELSE (SELECT MIN(id) FROM teams HAVING COUNT(*)=1) END;
UPDATE contacts c JOIN (
  SELECT contact_id, MIN(team_id) AS owner_team FROM leads GROUP BY contact_id
  HAVING COUNT(DISTINCT team_id)=1 AND COUNT(*)=COUNT(team_id)
) owners ON owners.contact_id=c.id SET c.team_id=owners.owner_team WHERE c.team_id IS NULL;
