import test from 'node:test';
import assert from 'node:assert/strict';
import { ZohoAdapter, CrmApiError } from '../src/services/crm/zoho.adapter.js';

function response(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => (body === undefined ? '' : JSON.stringify(body))
  };
}

test('findDuplicate matches phone formats exactly', async () => {
  const calls = [];
  const adapter = new ZohoAdapter({
    accessToken: 'token',
    apiDomain: 'https://www.zohoapis.com',
    fetchImpl: async (url) => {
      calls.push(url);
      return response(200, {
        data: [
          { id: '111', Phone: '+1 (555) 010-1234', Email: 'other@example.com' },
          { id: '222', Phone: '+91 98765 00000', Email: 'someone@example.com' }
        ]
      });
    }
  });

  const duplicate = await adapter.findDuplicate('Leads', { phone: '+15550101234' });
  assert.equal(duplicate.id, '111');
  assert.match(calls[0], /search\?phone=/);
});

test('findDuplicate falls back to email when no phone match', async () => {
  const adapter = new ZohoAdapter({
    accessToken: 'token',
    apiDomain: 'https://www.zohoapis.com',
    fetchImpl: async () =>
      response(200, {
        data: [
          { id: '111', Phone: '+15550000000', Email: 'sales@acme.com' },
          { id: '222', Phone: '+15551111111', Email: 'buyer@acme.com' }
        ]
      })
  });

  const duplicate = await adapter.findDuplicate('Leads', { phone: '+19999999999', email: 'BUYER@acme.com' });
  assert.equal(duplicate.id, '222');
});

test('createLead returns id and url on success', async () => {
  const adapter = new ZohoAdapter({
    accessToken: 'token',
    apiDomain: 'https://www.zohoapis.com',
    fetchImpl: async () => response(200, { data: [{ code: 'SUCCESS', details: { id: '987654321' } }] })
  });
  const result = await adapter.createLead({ Last_Name: 'Ravi', Company: 'Acme' });
  assert.equal(result.id, '987654321');
  assert.match(result.url, /crm\/tab\/Leads\/987654321/);
});

test('createLead retries with core fields when Zoho rejects optional data', async () => {
  let attempt = 0;
  const bodies = [];
  const adapter = new ZohoAdapter({
    accessToken: 'token',
    apiDomain: 'https://www.zohoapis.com',
    fetchImpl: async (_url, init) => {
      attempt += 1;
      bodies.push(JSON.parse(init.body));
      if (attempt === 1) {
        return response(400, {
          data: [{ code: 'INVALID_DATA', message: 'invalid picklist for Lead_Status' }]
        });
      }
      return response(200, { data: [{ code: 'SUCCESS', details: { id: '42' } }] });
    }
  });

  const result = await adapter.createLead({
    Last_Name: 'Ravi',
    Company: 'Acme',
    Lead_Status: 'Nope',
    Phone: '+15550101234'
  });
  assert.equal(result.id, '42');
  assert.ok(Array.isArray(result.warnings));
  assert.equal(bodies[1].data[0].Lead_Status, undefined);
  assert.equal(bodies[1].data[0].Last_Name, 'Ravi');
});

test('adapter refreshes token once on 401', async () => {
  let calls = 0;
  let authHeader = null;
  const adapter = new ZohoAdapter({
    accessToken: 'expired',
    apiDomain: 'https://www.zohoapis.com',
    onTokenExpired: async () => {
      authHeader = 'refreshed';
      return 'refreshed';
    },
    fetchImpl: async (_url, init) => {
      calls += 1;
      if (calls === 1) return response(401, { code: 'INVALID_TOKEN', message: 'expired' });
      assert.equal(init.headers.Authorization, 'Zoho-oauthtoken refreshed');
      return response(200, { data: [{ id: '1', Last_Name: 'Test' }] });
    }
  });

  const results = await adapter.searchRecords('Leads', { word: 'test' });
  assert.equal(results.length, 1);
  assert.equal(authHeader, 'refreshed');
  assert.equal(calls, 2);
});

test('addNote posts a parent record reference', async () => {
  let body;
  const adapter = new ZohoAdapter({
    accessToken: 'token',
    apiDomain: 'https://www.zohoapis.com',
    fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body);
      return response(200, { data: [{ code: 'SUCCESS', details: { id: 'note-1' } }] });
    }
  });
  const result = await adapter.addNote('42', 'Synced', { module: 'Leads' });
  assert.equal(result.id, 'note-1');
  assert.equal(body.data[0].Parent_Id.id, '42');
  assert.equal(body.data[0].Parent_Id.module.api_name, 'Leads');
});

test('write failures surface as CrmApiError with the Zoho code', async () => {
  const adapter = new ZohoAdapter({
    accessToken: 'token',
    apiDomain: 'https://www.zohoapis.com',
    fetchImpl: async () => response(400, { data: [{ code: 'INVALID_DATA', message: 'bad data' }] })
  });
  await assert.rejects(
    adapter.updateRecord('Leads', '1', { Last_Name: 'X' }),
    (error) => error instanceof CrmApiError && error.zohoCode === 'INVALID_DATA'
  );
});

test('204 search responses are treated as empty', async () => {
  const adapter = new ZohoAdapter({
    accessToken: 'token',
    apiDomain: 'https://www.zohoapis.com',
    fetchImpl: async () => response(204)
  });
  const results = await adapter.searchRecords('Leads', { email: 'none@example.com' });
  assert.deepEqual(results, []);
});
