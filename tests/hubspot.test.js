import test from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV = 'test';
process.env.SQLITE_PATH = ':memory:';
process.env.CRYPTO_KEY = 'a'.repeat(64);
const { query, queryOne } = await import('../src/db/pool.js');
const { saveProviderConfig, setActiveCrmProvider } = await import('../src/services/crm/providers-config.js');
const { syncAllLeads } = await import('../src/services/crm/index.js');
const { HubspotAdapter } = await import('../src/services/crm/adapters.js');

test('HubSpot bulk sync includes other destinations, associates tickets and notes, and skips repeats', async t => {
  await saveProviderConfig('hubspot', { apiToken: 'mock-token' });
  await setActiveCrmProvider('hubspot');
  await query("INSERT INTO leads(name,phone,product_service,crm_sync_status,crm_provider,crm_record_id) VALUES ('Example','+14155550123','Test','synced','zoho','7')");
  await query("INSERT INTO leads(name,crm_sync_status,crm_provider,crm_record_id) VALUES ('Existing','synced','hubspot','88')");
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    assert.equal(init.headers.Authorization, 'Bearer mock-token');
    const path = new URL(url).pathname;
    calls.push({ path, method: init.method || 'GET', body: init.body && JSON.parse(init.body) });
    if (path.endsWith('/search')) return Response.json({ results: [] });
    if (path.endsWith('/associations/tickets')) return Response.json({ results: [] });
    if (path.includes('/pipelines/tickets')) return Response.json({ results: [{ id: '0', stages: [
      { id: 'closed', metadata: { isClosed: 'true' }, displayOrder: 2 }, { id: 'open', metadata: { isClosed: 'false' }, displayOrder: 0 }
    ] }] });
    return Response.json({ id: '99', url: 'https://app.hubspot.com/contacts/123/record/0-1/99' });
  });
  const actor = { id: null, name: 'Test' };
  const batch = await syncAllLeads(actor);
  assert.equal(batch.synced, 1, JSON.stringify(batch));
  assert.deepEqual(batch.results[0].warnings, []);
  assert.equal(calls.find(c => c.path.endsWith('/contacts')).body.properties.lifecyclestage, 'lead');
  const ticket = calls.find(c => c.path.endsWith('/objects/tickets')).body;
  assert.equal(ticket.properties.hs_pipeline, '0');
  assert.equal(ticket.properties.hs_pipeline_stage, 'open');
  assert.equal(ticket.associations[0].to.id, '99');
  const note = calls.find(c => c.path.endsWith('/notes')).body;
  assert.equal(note.associations[0].to.id, '99');
  assert.equal(note.associations[1].to.id, '99');
  assert.match((await queryOne('SELECT crm_record_url FROM leads WHERE id = 1')).crm_record_url, /contacts\/123\//);
  assert.equal((await queryOne('SELECT crm_provider FROM leads WHERE id = 1')).crm_provider, 'hubspot');
  const linkRow = await queryOne("SELECT provider, record_id FROM lead_crm_links WHERE lead_id = 1 AND provider = 'hubspot'");
  assert.equal(linkRow.record_id, '99');
  assert.equal((await syncAllLeads(actor)).total, 0);
  await query("UPDATE leads SET crm_provider='freshdesk' WHERE id=1");
  assert.equal((await syncAllLeads(actor)).total, 0);
});

test('HubSpot search failures are reported instead of treated as new contacts', async () => {
  const adapter = new HubspotAdapter({ apiToken: 'mock', fetchImpl: async () => Response.json({ message: 'Missing scope' }, {status: 403}) });
  await assert.rejects(adapter.findDuplicate('Leads', { email: 'example@example.org' }), /Missing scope/);
  await assert.rejects(adapter.searchRecords('Leads', { word: 'example' }), /Missing scope/);
});

test('two simultaneous chats with the same number create one HubSpot contact and attach both notes', async t => {
  const { syncLead } = await import('../src/services/crm/index.js');
  await saveProviderConfig('hubspot', { apiToken: 'mock-token' });
  const first = await query('INSERT INTO leads(name,phone,phone_normalized) VALUES (?,?,?)', ['Customer', '+1 555 010 1313', '15550101313']);
  const second = await query('INSERT INTO leads(name,phone,phone_normalized) VALUES (?,?,?)', ['Renamed', '15550101313', '15550101313']);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, method: init.method || 'GET', body });
    if (path.endsWith('/search')) return Response.json({ results: [] });
    if (path.endsWith('/associations/tickets')) return Response.json({ results: [] });
    if (path.includes('/pipelines/tickets')) return Response.json({ results: [{ id: '0', stages: [{ id: 'open', metadata: { isClosed: 'false' }, displayOrder: 0 }] }] });
    return Response.json({ id: '471' });
  });
  const results = await Promise.all([first, second].map(row => syncLead(row.insertId, { id: null, name: 'Tester' }, 'hubspot')));
  assert.deepEqual(results.map(r => r.action), ['created', 'updated']);
  assert.equal(calls.filter(c => c.path.endsWith('/contacts')).length, 1);
  assert.equal(calls.filter(c => c.path.endsWith('/contacts/471') && c.method === 'PATCH').length, 1);
  assert.deepEqual(calls.filter(c => c.path.endsWith('/notes')).map(c => c.body.associations[0].to.id), ['471', '471']);
  assert.ok(calls[0].body.filterGroups.some(g => g.filters[0].propertyName === 'mobilephone'));
});

test('re-syncing a lead to HubSpot updates its existing ticket instead of creating a duplicate', async t => {
  const { syncLead } = await import('../src/services/crm/index.js');
  const { getLeadDetail } = await import('../src/services/lead.service.js');
  await saveProviderConfig('hubspot', { apiToken: 'mock-token' });
  const contactRes = await query("INSERT INTO contacts(wa_name,phone_number,phone_normalized) VALUES ('TicketOwner','+1 555 010 9999','15550109999')");
  const leadRes = await query('INSERT INTO leads(contact_id,name,phone,phone_normalized) VALUES (?,?,?,?)', [contactRes.insertId, 'TicketOwner', '+1 555 010 9999', '15550109999']);
  const leadId = leadRes.insertId;
  await query('INSERT INTO conversations(contact_id,lead_id,summary,messages) VALUES (?,?,?,?)', [
    contactRes.insertId,
    leadId,
    'Client asked about pricing',
    JSON.stringify([
      { id: 'm1', from: 'customer', text: 'Hi, what is the price?', timestamp: '10:00' },
      { id: 'm2', from: 'business', text: 'It is $50 per unit.', timestamp: '10:01' }
    ])
  ]);
  await query("INSERT INTO lead_crm_links(lead_id,provider,record_id,record_url) VALUES (?,'zoho','z-1','https://crm.zoho.com/1')", [leadId]);
  await query("INSERT INTO lead_crm_links(lead_id,provider,record_id,record_url) VALUES (?,'hubspot','500','https://app.hubspot.com/contacts/0/record/0-1/500')", [leadId]);

  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, method: init.method || 'GET', body });
    if (path.endsWith('/associations/tickets')) return Response.json({ results: [{ id: '701' }] });
    if (path.endsWith('/tickets/batch/read')) {
      return Response.json({
        results: [{ id: '701', properties: { subject: 'Old', content: `[EasyConnect Lead #${leadId}]` } }]
      });
    }
    if (path.includes('/pipelines/tickets')) {
      return Response.json({ results: [{ id: '0', stages: [{ id: 'open', metadata: { isClosed: 'false' }, displayOrder: 0 }] }] });
    }
    return Response.json({ id: '500', url: 'https://app.hubspot.com/contacts/0/record/0-1/500' });
  });

  const userRes = await query("INSERT INTO users(name,email,password_hash) VALUES ('Tester','tester-ticket@example.org','test')");
  const testerActor = { id: userRes.insertId, name: 'Tester' };
  const res = await syncLead(leadId, testerActor, 'hubspot');
  assert.equal(res.action, 'updated');
  assert.equal(res.ticketId, '701');
  assert.equal(calls.filter(c => c.path.endsWith('/objects/tickets') && c.method === 'POST').length, 0);
  const ticketPatch = calls.find(c => c.path.endsWith('/objects/tickets/701') && c.method === 'PATCH');
  assert.ok(ticketPatch);
  assert.match(ticketPatch.body.properties.content, /Client \(10:00\): Hi, what is the price\?/);
  assert.match(ticketPatch.body.properties.content, /Agent \(10:01\): It is \$50 per unit\./);

  const detail = await getLeadDetail(leadId, testerActor);
  assert.deepEqual(detail.crmLinks.map(l => l.provider), ['hubspot', 'zoho']);

  const { getDashboardStats } = await import('../src/services/dashboard.service.js');
  const stats = await getDashboardStats({ range: 'all' }, testerActor);
  assert.ok(stats.ticketStats.totalTickets >= 1);
  assert.ok(stats.crmBreakdown.some(item => item.provider === 'hubspot' && item.count >= 1));
  const ticketEntry = stats.recentTickets.find(item => item.ticketId === '701');
  assert.equal(ticketEntry.leadName, 'TicketOwner');
  assert.equal(ticketEntry.crm, 'hubspot');
  assert.equal(ticketEntry.createdByName, 'Tester');
  assert.ok(ticketEntry.createdAt);
});

test('name-only and ambiguous matches cannot create HubSpot contacts', async t => {
  const { syncLead } = await import('../src/services/crm/index.js');
  await saveProviderConfig('hubspot', { apiToken: 'mock-token' });
  const noNumber = await query("INSERT INTO leads(name) VALUES ('Alex')");
  const ambiguous = await query("INSERT INTO leads(name,email) VALUES ('Alex','alex@example.org')");
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(new URL(url).pathname);
    return Response.json({ results: [{id:'1'}, {id:'2'}] });
  });
  await assert.rejects(syncLead(noNumber.insertId, {id:null}, 'hubspot'), /phone number or email/);
  await assert.rejects(syncLead(ambiguous.insertId, {id:null}, 'hubspot'), /Several HubSpot contacts/);
  assert.deepEqual(requests, ['/crm/v3/objects/contacts/search']);
});

test('automatic capture reuses a local lead even when events overlap', async () => {
  const { autoTrackChat } = await import('../src/services/lead.service.js');
  const user = await query("INSERT INTO users(name,email,password_hash) VALUES ('Test','tester@example.org','test')");
  const actor = {id:user.insertId};
  const input = { waName:'Alex', messages:[{from:'customer',text:'Test'}] };
  await assert.rejects(autoTrackChat(input,actor), /individual WhatsApp number/);
  const results = await Promise.all(['+44 7700 900111','00447700900111'].map(phoneNumber => autoTrackChat({...input,phoneNumber},actor)));
  assert.equal(results[0].lead.id, results[1].lead.id);
  assert.equal(results.filter(r=>r.created).length,1);
});
