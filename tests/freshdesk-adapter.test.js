import test from 'node:test';
import assert from 'node:assert/strict';
import { FreshdeskAdapter } from '../src/services/crm/adapters.js';

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

test('FreshdeskAdapter creates contact with unique_external_id fallback and creates ticket', async () => {
  const calls = [];
  const adapter = new FreshdeskAdapter({
    domain: 'https://demo.freshdesk.com',
    apiKey: 'test-key',
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith('/api/v2/contacts') && init.method === 'POST') {
        return jsonRes({ id: 101 }, 201);
      }
      if (url.includes('/api/v2/tickets?requester_id=101')) {
        return jsonRes([]);
      }
      if (url.endsWith('/api/v2/tickets') && init.method === 'POST') {
        return jsonRes({ id: 5001, status: 2, priority: 2 }, 201);
      }
      if (url.endsWith('/api/v2/tickets/5001/notes') && init.method === 'POST') {
        return jsonRes({ id: 9001 }, 201);
      }
      throw new Error(`Unexpected call: ${init.method} ${url}`);
    }
  });

  const result = await adapter.createLead({
    id: 11,
    name: 'Arun Kumar',
    status: 'new',
    priority: 'high',
    chatMessages: 'Customer: Hi\nAgent: Hello'
  });

  assert.equal(result.id, '101');
  assert.equal(result.warnings.length, 0);
  assert.equal(calls[0].body.unique_external_id, 'easyconnect-lead-11');
  assert.equal(calls[2].body.status, 2);
  assert.equal(calls[2].body.priority, 3);

  await adapter.addNote('101', 'Customer: Hi\nAgent: Hello');
  assert.equal(calls[3].url, 'https://demo.freshdesk.com/api/v2/tickets/5001/notes');
  assert.equal(calls[3].body.private, true);
});

test('FreshdeskAdapter updates existing ticket status and appends conversation note on updateLead', async () => {
  const calls = [];
  const adapter = new FreshdeskAdapter({
    domain: 'https://demo.freshdesk.com',
    apiKey: 'test-key',
    fetchImpl: async (url, init = {}) => {
      calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith('/api/v2/contacts/101') && init.method === 'PUT') {
        return jsonRes({ id: 101 });
      }
      if (url.includes('/api/v2/tickets?requester_id=101')) {
        return jsonRes([{ id: 5001, status: 2, priority: 2 }]);
      }
      if (url.endsWith('/api/v2/tickets/5001') && init.method === 'PUT') {
        return jsonRes({ id: 5001, status: 5, priority: 2 });
      }
      if (url.endsWith('/api/v2/tickets/5001/notes') && init.method === 'POST') {
        return jsonRes({ id: 9002 }, 201);
      }
      throw new Error(`Unexpected call: ${init.method} ${url}`);
    }
  });

  const result = await adapter.updateLead('101', {
    id: 11,
    name: 'Arun Kumar',
    phone: '+919876543210',
    status: 'won',
    priority: 'medium'
  });

  assert.equal(result.id, '101');
  assert.equal(calls[2].url, 'https://demo.freshdesk.com/api/v2/tickets/5001');
  assert.equal(calls[2].body.status, 5);

  await adapter.addNote('101', 'Deal closed');
  assert.equal(calls[3].url, 'https://demo.freshdesk.com/api/v2/tickets/5001/notes');
});
