// Hold a real background backup while a click saves B and a later edit saves C.
import { createDecipheriv, pbkdf2Sync } from 'node:crypto';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { check, extensionDir, finish, launch, waitUntil } from './harness.mjs';

const { promise: reached, resolve: arrive } = Promise.withResolvers();
const { promise: blocked, resolve: unblock } = Promise.withResolvers();
const trace = [];
const files = new Map();
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  const folder = pathname.split('/')[1];
  trace.push([req.method, folder, req.headers.authorization]);
  if (req.method === 'PUT') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    files.set(pathname, Buffer.concat(chunks));
    if (folder === 'a') {
      arrive();
      await blocked;
    }
    return res.writeHead(201).end();
  }
  if (req.method === 'GET' && files.has(pathname)) return res.end(files.get(pathname));
  return res.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const { ctx, extId, close } = await launch(extensionDir(), { width: 360, height: 800 });
try {
  const page = await ctx.newPage();
  await page.addInitScript(() => {
    chrome.permissions.request = async () => true;
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message, ...rest) => {
      if (message.type === 'runBackup')
        globalThis.backupClicks = (globalThis.backupClicks ?? 0) + 1;
      return send(message, ...rest);
    };
  });
  await page.goto(`chrome-extension://${extId}/sidepanel.html`);
  await page.evaluate(async (url) => {
    await chrome.storage.local.set({
      'vc:backup:config': {
        interval: 'daily',
        target: 'webdav',
        webdav: { url, user: 'u', password: 'p-a' },
      },
    });
  }, `${origin}/a`);
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.locator('summary').filter({ hasText: 'Data' }).click();
  const url = page.locator('#vc-wd-url');
  const login = page.locator('#vc-wd-pass');
  const phrase = page.locator('#vc-bk-pass');
  await url.waitFor();
  await page.evaluate(() => {
    globalThis.firstBackup = chrome.runtime.sendMessage({ type: 'runBackup' });
  });
  await reached;
  await url.fill(`${origin}/b`);
  await login.fill('p-b');
  await phrase.fill('phrase-b');
  const click = page.getByRole('button', { name: 'Back up now', exact: true });
  await click.click();
  await waitUntil(page, () => globalThis.backupClicks === 2);
  await url.fill(`${origin}/c`);
  await login.fill('p-c');
  await phrase.fill('phrase-c');
  await page.getByRole('button', { name: 'Save schedule', exact: true }).click();
  await waitUntil(
    page,
    async (expected) => {
      const { 'vc:backup:config': config } = await chrome.storage.local.get('vc:backup:config');
      return config?.webdav.url === expected && config.passphrase === 'phrase-c';
    },
    `${origin}/c`,
  );
  check(trace.length === 1, 'the queued click waits behind the active upload');
  unblock();
  check(!(await page.evaluate(() => globalThis.firstBackup)).error, 'the first backup succeeds');
  await click.waitFor();
  const auth = (password) => `Basic ${Buffer.from(`u:${password}`).toString('base64')}`;
  check(
    JSON.stringify(trace) ===
      JSON.stringify([
        ['PUT', 'a', auth('p-a')],
        ['GET', 'a', auth('p-a')],
        ['PUT', 'b', auth('p-b')],
        ['GET', 'b', auth('p-b')],
      ]),
    'the queued click writes and verifies only the click-time destination and credentials',
    JSON.stringify(trace.map(([method, folder]) => [method, folder])),
  );
  const bytes = [...files].find(([name]) => name.startsWith('/b/'))?.[1];
  let full;
  if (bytes?.subarray(0, 4).toString() === 'VCBE') {
    const key = pbkdf2Sync('phrase-b', bytes.subarray(8, 24), bytes.readUInt32BE(4), 32, 'sha256');
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(24, 36));
    cipher.setAuthTag(bytes.subarray(-16));
    full = JSON.parse(
      gunzipSync(Buffer.concat([cipher.update(bytes.subarray(36, -16)), cipher.final()])),
    );
  }
  check(full?.format === 'vc-full-backup', 'the queued backup uses the click-time passphrase');
  const status = await page.evaluate(
    async () => (await chrome.storage.local.get('vc:backup:status'))['vc:backup:status'],
  );
  check(status.to === `enc:webdav:${origin}/b`, 'the successful status identifies B');
} finally {
  unblock();
  await close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
finish();
