import { test, expect, chromium } from '@playwright/test';
import path from 'node:path';
import { cp, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

test('extension signs in and retains the staging session across reload', async ({request}, info) => {
  let { STAGING_URL: base, STAGING_EMAIL: email, STAGING_PASSWORD: password } = process.env;
  let server;
  if (process.env.LOCAL_E2E === '1') {
    process.env.SQLITE_PATH = ':memory:';
    process.env.NODE_ENV = 'test';
    process.env.REDIS_URL = '';
    const { createApp } = await import('../src/app.js');
    server = createApp().listen(0,'127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
    email = 'qa@example.org';
    password = 'Qa1!' + randomUUID();
  } else {
    if (!base || !email || !password) throw new Error('Set STAGING_URL, STAGING_EMAIL and STAGING_PASSWORD');
    const url = new URL(base);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Use HTTPS staging');
    base = url.origin;
  }
  let context;
  try {
    if (server) expect((await request.post(base+'/api/auth/register', {data:{name:'QA User',teamName:'QA Organization',email,password}})).status()).toBe(201);
    expect((await request.get(base+'/api/meta/health')).ok()).toBeTruthy();
    const extension = info.outputPath('extension');
    await cp(path.resolve('../extension/dist'), extension, {recursive:true});
    const file = path.join(extension,'manifest.json');
    const manifest = JSON.parse(await readFile(file,'utf8'));
    manifest.host_permissions.push(new URL(base).origin+'/*');
    await writeFile(file, JSON.stringify(manifest));
    context = await chromium.launchPersistentContext('', {
      channel:'chromium', headless:true,
      args:[`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await worker.evaluate(apiBaseUrl => chrome.storage.local.set({apiBaseUrl}),base);
    const page = await context.newPage();
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/sidepanel.html`);
    await page.locator('input[type=email]').fill(email);
    await page.locator('input[type=password]').fill(password);
    const login = page.waitForResponse(r => r.url() === base+'/api/auth/login' && r.request().method()==='POST');
    await page.locator('button[type=submit]').click();
    expect((await login).status()).toBe(200);
    await expect(page.locator('input[type=email]')).toHaveCount(0);
    await page.reload();
    await expect.poll(() => page.evaluate(async () => (await chrome.storage.local.get('auth')).auth?.user?.email)).toBe(email);
    expect(await page.evaluate(async url => {
      const { auth } = await chrome.storage.local.get('auth');
      return (await fetch(url+'/api/auth/me',{headers:{Authorization:'Bearer '+auth.accessToken}})).status;
    },base)).toBe(200);
  } finally {
    await context?.close();
    server?.close();
  }
});
