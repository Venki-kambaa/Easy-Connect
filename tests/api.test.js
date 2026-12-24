import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.SQLITE_PATH = ':memory:';

const { createApp } = await import('../src/app.js');
const { pool } = await import('../src/db/pool.js');

test.after(async () => {
  await pool.end();
});

async function withServer(fn) {
  const app = createApp();
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('meta info endpoint is public', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/meta/info`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.crmProviders, ['zoho', 'freshdesk', 'monday', 'hubspot', 'salesforce', 'pipedrive']);
  });
});

test('health endpoint reports database status without leaking secrets', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/meta/health`);
    const body = await response.json();
    assert.ok([200, 503].includes(response.status));
    assert.equal(body.service, 'whatsapp-crm-backend');
    assert.equal(body.aiConfigured, false);
    assert.equal(body.secrets, undefined);
  });
});

test('protected routes reject missing bearer tokens', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/leads`);
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.error.code, 'UNAUTHORIZED');
  });
});

test('Zoho credential settings require an authenticated session', async () => {
  await withServer(async (base) => {
    for (const method of ['GET', 'PUT']) {
      const response = await fetch(`${base}/api/crm/zoho/config`, { method });
      assert.equal(response.status, 401);
    }
  });
});

test('validation errors are returned before touching the database', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'not-an-email', password: '' })
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.code, 'VALIDATION_ERROR');
    assert.ok(Array.isArray(body.error.details));
  });
});

test('CORS allows chrome extension origins', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/meta/info`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' }
    });
    assert.equal(response.headers.get('access-control-allow-origin'), 'chrome-extension://abcdefghijklmnop');
  });
});

test('unknown routes return structured 404', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/does-not-exist`);
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.equal(body.error.code, 'NOT_FOUND');
  });
});
