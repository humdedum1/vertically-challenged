// Restore-from-server picker against a loopback S3 and WebDAV server, at 360 px (PR #47 round 12).

import http from 'node:http';
import { check, extensionDir, finish, launch, sleep } from './harness.mjs';

const first = 'vc-backup-20260101-000000-device.vcb';
const second = 'vc-backup-20260102-000000-device.vcb';
// Listed only on S3 page two, so the overlap case proves that page was fetched.
const third = 'vc-backup-20260103-000000-device.vcb';
let mode = 'repeated';
const xml = (keys, token) =>
  `<ListBucketResult><IsTruncated>${token ? 'true' : 'false'}</IsTruncated>` +
  (token ? `<NextContinuationToken>${token}</NextContinuationToken>` : '') +
  keys.map((k) => `<Contents><Key>files/${k}</Key></Contents>`).join('') +
  '</ListBucketResult>';
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PROPFIND, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  const page2 = u.searchParams.has('continuation-token');
  if (u.pathname.startsWith('/s3/') && u.searchParams.get('list-type') === '2') {
    if (mode === 'repeated') return res.end(xml([first], 'again'));
    if (mode === 'overlap')
      return res.end(page2 ? xml([second, third]) : xml([first, second], 'p2'));
    // Page 1 holds no backup and page 2 fails or is cut off: an empty but incomplete list.
    if (!page2) return res.end(xml(['notes.txt'], 'p2'));
    return mode === 'malformed' ? res.end('<ListBucketResult><IsTrunc') : res.writeHead(503).end();
  }
  if (u.pathname === '/alias' && req.method === 'PROPFIND') {
    const r = (href, type, status = 200) =>
      `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype>${type}</d:resourcetype></d:prop><d:status>HTTP/1.1 ${status} Result</d:status></d:propstat></d:response>`;
    // 'untyped': the server withholds the canonical folder's type (a 404 propstat).
    const self = mode === 'untyped' ? r('/canonical', '', 404) : r('/canonical', '<d:collection/>');
    return res
      .writeHead(207, { 'content-type': 'application/xml' })
      .end(`<d:multistatus xmlns:d="DAV:">${self}${r(`/canonical/${first}`, '')}</d:multistatus>`);
  }
  res.writeHead(404).end();
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${srv.address().port}`;
const base = { version: 1, interval: 'daily', passphrase: '', keep: 7 };
const s3 = {
  ...base,
  target: 's3',
  s3: {
    endpoint: `${ORIGIN}/s3`,
    region: 'us-east-1',
    bucket: 'bucket',
    prefix: 'files',
    accessKey: 'a',
    secretKey: 's',
  },
};
const alias = {
  ...base,
  target: 'webdav',
  webdav: { url: `${ORIGIN}/alias`, user: 'u', password: 'p' },
};

const { ctx, extId, close } = await launch(extensionDir(), { width: 360, height: 800 });
try {
  async function list(cfg) {
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    // The origin grant needs a real prompt; this test is about the listing, not the grant.
    await page.addInitScript(() => {
      chrome.permissions.contains = async () => true;
      chrome.permissions.request = async () => true;
    });
    await page.goto(`chrome-extension://${extId}/sidepanel.html`);
    await page.evaluate((c) => chrome.storage.local.set({ 'vc:backup:config': c }), cfg);
    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    await page.locator('summary').filter({ hasText: 'Data' }).click();
    const button = page.getByRole('button', { name: 'Restore from server…' });
    await sleep(300);
    await button.click();
    await page.waitForFunction(
      () =>
        document.querySelector('ul.remote li') ||
        document.body.textContent?.includes('No backups found') ||
        [...document.querySelectorAll('[role="alert"]')].some((a) => a.textContent?.trim()),
      undefined,
      { timeout: 30_000 },
    );
    await sleep(200);
    return { page, errors, button };
  }
  const inView = async (page, locator) => {
    const box = await locator.boundingBox({ timeout: 5000 }).catch(() => null);
    const vh = page.viewportSize()?.height ?? 0;
    return !!box && box.y >= 0 && box.y + box.height <= vh;
  };

  for (const m of ['repeated', 'overlap']) {
    mode = m;
    const { page, errors } = await list(s3);
    const rows = await page.locator('ul.remote li span').allTextContents();
    check(errors.length === 0, `S3 ${m} listing renders without errors`, errors.join('; '));
    check(
      JSON.stringify(rows) === JSON.stringify(m === 'repeated' ? [first] : [third, second, first]),
      `S3 ${m} listing shows each backup once`,
      JSON.stringify(rows),
    );
    if (m === 'repeated') {
      const note = page.getByRole('list', { name: 'Server listing notes' });
      const noteBox = await note.boundingBox({ timeout: 5000 }).catch(() => null);
      const listBox = await page
        .locator('ul.remote')
        .boundingBox({ timeout: 5000 })
        .catch(() => null);
      check(
        !!noteBox && !!listBox && noteBox.y < listBox.y,
        'incomplete-list warning sits above the results',
      );
      await page
        .locator('ul.remote')
        .scrollIntoViewIfNeeded({ timeout: 5000 })
        .catch(() => {});
      check(await inView(page, note), 'incomplete-list warning is on screen with the results');
    }
    await page.close();
  }

  for (const m of ['empty', 'malformed']) {
    mode = m;
    const { page, errors } = await list(s3);
    const note = page.getByRole('list', { name: 'Server listing notes' });
    const empty = page.getByText('No backups found in the part of the list the server returned.');
    check(
      errors.length === 0,
      `empty incomplete S3 listing (${m}) renders without errors`,
      errors.join('; '),
    );
    const noteBox = await note.boundingBox({ timeout: 5000 }).catch(() => null);
    const emptyBox = await empty.boundingBox({ timeout: 5000 }).catch(() => null);
    check(
      !!noteBox && !!emptyBox && noteBox.y < emptyBox.y,
      `incomplete-list warning (${m}) sits above the empty state`,
    );
    await empty.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
    check(
      await inView(page, note),
      `incomplete-list warning (${m}) is on screen with the empty state`,
    );
    await page.close();
  }

  for (const m of ['typed', 'untyped']) {
    mode = m;
    const { page, errors } = await list(alias);
    const rows = await page.locator('ul.remote li span').allTextContents();
    const alert = (await page.locator('[role="alert"]').allTextContents()).join('').trim();
    check(errors.length === 0, 'WebDAV alias listing renders without errors', errors.join('; '));
    check(
      JSON.stringify(rows) === JSON.stringify([first]),
      `WebDAV alias with a slashless ${m} canonical collection href lists its backup`,
      `${JSON.stringify(rows)} ${alert}`,
    );
    await page.close();
  }
} finally {
  srv.close();
  await close();
}
finish();
