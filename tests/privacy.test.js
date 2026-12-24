import test from 'node:test';
import assert from 'node:assert/strict';
process.env.NODE_ENV = 'test';
process.env.SQLITE_PATH = ':memory:';
const { getChatSyncSettings, saveChatSyncSettings, setJsonSetting } = await import('../src/services/settings.service.js');

test('workspace settings cannot opt users in or override another account', async () => {
  await setJsonSetting('chat_sync_settings', { autoTrackEnabled: true, autoSyncToCrm: true });
  const defaults = await getChatSyncSettings(1);
  assert.equal(defaults.autoTrackEnabled, false);
  assert.equal(defaults.autoSyncToCrm, false);
  assert.equal(defaults.skipGroups, true);
  await saveChatSyncSettings(1, { autoTrackEnabled: true, autoSyncToCrm: true });
  assert.equal((await getChatSyncSettings(1)).autoTrackEnabled, true);
  assert.deepEqual(await getChatSyncSettings(2), defaults);
});

test('auto-track rejects disabled accounts and excluded groups before saving', async t => {
  const { createApp } = await import('../src/app.js');
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port + '/api';
  const headers = { 'Content-Type': 'application/json' };
  const post = (path, body, method = 'POST') => fetch(base + path, { method, headers, body: JSON.stringify(body) });
  const registration = await post('/auth/register', { name: 'Privacy Test', email: 'test@example.org', password: 'TestAccount987!', teamName: 'Privacy Org' });
  assert.equal(registration.status, 201);
  const session = await registration.json();
  headers.Authorization = 'Bearer ' + session.accessToken;
  const patch = body => post('/settings/chat-sync', body, 'PATCH');
  assert.equal((await patch({ autoTrackEnabled: false })).status, 200);
  const capture = isGroup => post('/leads/auto-track', { waName: 'Example', isGroup, autoSyncToCrm: true, messages: [{ from: 'customer', text: 'Sample' }] });
  const disabled = await capture(false);
  assert.equal(disabled.status, 403);
  assert.equal(disabled.headers.get('cache-control'), 'no-store');
  assert.equal((await patch({ autoTrackEnabled: true, skipGroups: true })).status, 200);
  assert.equal((await capture(true)).status, 403);
});
