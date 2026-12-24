import assert from 'node:assert/strict';

// The two storage engines expose different metadata names. Check the same
// parent keys and required delete actions against each catalog.
export function verifyForeignKeys(rows) {
  const targets = {
    teams: {organization_id:'organizations'},
    users: {team_id:'teams',manager_id:'users',role:'roles'},
    contacts: {team_id:'teams'},
    leads: {team_id:'teams',contact_id:'contacts',assigned_user_id:'users',created_by:'users'},
    crm_connections: {team_id:'teams'},
    crm_field_mappings: {team_id:'teams'},
    app_settings: {team_id:'teams'},
    employee_access_events: {team_id:'teams',actor_id:'users',employee_id:'users'},
    lead_crm_links: {lead_id:'leads'},
    lead_products: {lead_id:'leads'},
    conversations: {contact_id:'contacts',lead_id:'leads',captured_by:'users'},
    extractions: {contact_id:'contacts',lead_id:'leads',conversation_id:'conversations',created_by:'users'},
    notes: {lead_id:'leads',contact_id:'contacts',user_id:'users'},
    follow_ups: {lead_id:'leads',user_id:'users'},
    activities: {lead_id:'leads',contact_id:'contacts',user_id:'users'},
    refresh_tokens: {user_id:'users'},
    oauth_states: {user_id:'users'}
  };
  const cascade = new Set(['teams.organization_id','lead_crm_links.lead_id','lead_products.lead_id',
    'conversations.contact_id','refresh_tokens.user_id','oauth_states.user_id']);
  for (const [child, fields] of Object.entries(targets)) {
    for (const [column, parent] of Object.entries(fields)) {
      const key = child + '.' + column;
      const fk = rows.find(r => r.child === child && r.col === column && r.parent === parent);
      assert.ok(fk, 'Missing foreign key ' + key);
      assert.equal(fk.target, parent === 'roles' ? 'code' : 'id', key);
      if (cascade.has(key)) assert.equal(fk.action,'CASCADE',key);
      if ((column === 'team_id' && child !== 'employee_access_events') ||
          ['users.manager_id','conversations.lead_id','conversations.captured_by'].includes(key)) {
        assert.equal(fk.action,'SET NULL',key);
      }
    }
  }
}
