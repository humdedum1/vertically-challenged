// Restore-from-server picker against a loopback S3 and WebDAV server, at 360 px (PR #47 round 12).

import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { check, extensionDir, finish, launch, sleep, waitUntil } from './harness.mjs';
import { s3PickerCases } from './s3-picker-fixtures.mjs';

const first = 'vc-backup-20260101-000000-device.vcb';
const second = 'vc-backup-20260102-000000-device.vcb';
// Listed only on S3 page two, so the overlap case proves that page was fetched.
const third = 'vc-backup-20260103-000000-device.vcb';
const many = Array.from(
  { length: 11 },
  (_, i) => `vc-backup-202601${String(i + 1).padStart(2, '0')}-000000-device.vcb`,
);
let mode = 'repeated';
let stalled;
const davCalls = [];
const s3Tokens = [];
const pickerAlert = '[aria-labelledby="vc-bk-now"] ~ p.error[role="alert"]';
const s3PickerAlert = '[aria-labelledby="vc-bk-now"] > p.error[role="alert"]';
const css = '.remote-fixture {}';
const payload = gzipSync(
  JSON.stringify({
    format: 'vc-full-backup',
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    appVersion: '1.3.0',
    sessions: [],
    customCss: css,
    backup: {
      format: 'vertically-challenged',
      kind: 'backup',
      version: 1,
      exportedAt: '2026-01-01T00:00:00.000Z',
      settings: { version: 1 },
      themes: [],
      layouts: [],
    },
  }),
);
const cors = (res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PROPFIND, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
};
const outside = http.createServer((req, res) => {
  cors(res);
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  davCalls.push(`foreign ${req.method} ${Boolean(req.headers.authorization)}`);
  res.writeHead(req.method === 'PROPFIND' ? 207 : 200);
  res.end(req.method === 'PROPFIND' ? davListing : payload);
});
const davListing =
  '<multistatus xmlns="DAV:"><response><href>/canonical/</href></response>' +
  `<response><href>/canonical/${first}</href></response></multistatus>`;
const tiny = Buffer.alloc(53);
tiny.write('VCBE');
tiny.writeUInt32BE(600_000, 4);
const prefixed =
  '<?xml version="1.0" encoding="UTF-16"?><?test ok?><!-- comment -->' +
  '<s:ListBucketResult xmlns:s="http://s3.amazonaws.com/doc/2006-03-01/">' +
  `<s:IsTruncated>false</s:IsTruncated><s:Contents><s:Key>files/${third}</s:Key></s:Contents>` +
  '</s:ListBucketResult>';
const row = (k) => `<Contents><Key>files/${k}</Key></Contents>`;
const xml = (keys, token) =>
  `<ListBucketResult><IsTruncated>${token ? 'true' : 'false'}</IsTruncated>` +
  (token ? `<NextContinuationToken>${token}</NextContinuationToken>` : '') +
  keys.map(row).join('') +
  '</ListBucketResult>';
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  cors(res);
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  const fixture = s3PickerCases.find(({ name }) => name === mode);
  if (fixture?.restore && u.pathname === `/s3/bucket/files/${fixture.rows[0]}`)
    return req.method === 'GET' ? res.end(payload) : res.writeHead(405).end();
  if (mode === 'more' && u.pathname === `/s3/bucket/files/${first}`)
    return req.method === 'GET' ? res.end(payload) : res.writeHead(405).end();
  const page2 = u.searchParams.has('continuation-token');
  if (u.pathname.startsWith('/s3/') && u.searchParams.get('list-type') === '2') {
    if (fixture) {
      s3Tokens.push(u.searchParams.get('continuation-token'));
      return req.method === 'GET' && fixture.pages[s3Tokens.length - 1]
        ? res.end(fixture.pages[s3Tokens.length - 1])
        : res.writeHead(503).end();
    }
    if (mode === 'empty-token')
      return res.end(
        xml([first]).replace('</ListBucketResult>', '<NextContinuationToken/></ListBucketResult>'),
      );
    if (mode === 'repeated') return res.end(xml([first], 'again'));
    if (mode === 'overlap')
      return res.end(page2 ? xml([second, third]) : xml([first, second], 'p2'));
    if (mode === 'complete') return res.end(xml([]));
    if (mode === 'more') return res.end(page2 ? xml([first]) : xml(many.slice(1), 'p2'));
    if (mode === 'failed') return res.writeHead(503).end();
    if (['utf16le', 'utf16be', 'bad-comment', 'bad-utf8'].includes(mode)) {
      if (!page2) return res.end(xml([first], 'p2'));
      if (mode === 'bad-comment')
        return res.end(
          xml([third]).replace('<IsTruncated>', '<!-- bad -- comment --><IsTruncated>'),
        );
      if (mode === 'bad-utf8') {
        const broken = Buffer.from(xml([third]));
        broken[broken.indexOf('files/')] = 0xff;
        return res.end(broken);
      }
      const utf16 = Buffer.from(`\uFEFF${prefixed}`, 'utf16le');
      return res
        .writeHead(200, { 'Content-Type': 'application/xml; charset=UTF-16' })
        .end(mode === 'utf16le' ? utf16 : utf16.swap16());
    }
    // Page 1 holds no backup and page 2 fails or is cut off: an empty but incomplete list.
    if (!page2) return res.end(xml(['notes.txt'], 'p2'));
    return mode === 'malformed' ? res.end('<ListBucketResult><IsTrunc') : res.writeHead(503).end();
  }
  if (mode.startsWith('dav:')) {
    davCalls.push(`${req.method} ${u.pathname}${u.search}`);
    const foreign = `http://127.0.0.1:${outside.address().port}/canonical/`;
    // Like a real server, the alias redirects whatever the method (so the extension's login-free
    // HEAD probe sees where an opaque redirect points, #102) and every resource asks for the login.
    const listing = req.method === 'PROPFIND' || req.method === 'HEAD';
    if (!req.headers.authorization && !(listing && u.pathname === '/alias')) {
      const redirects =
        (mode === 'dav:query-leaf' || mode === 'dav:foreign-file') &&
        u.pathname === `/canonical/${first}` &&
        !u.search;
      if (!redirects) return res.writeHead(401).end();
    }
    if (mode === 'dav:query-list' && listing) {
      if (u.pathname === '/alias')
        return res.writeHead(307, { Location: '/canonical?route=archive' }).end();
      return res
        .writeHead(207, { 'Content-Type': 'application/xml' })
        .end(davListing.replace(`/canonical/${first}`, first));
    }
    if (listing && u.pathname === '/alias')
      return res
        .writeHead(307, { Location: mode === 'dav:foreign-list' ? foreign : '/canonical/' })
        .end();
    if (req.method === 'PROPFIND')
      return res.writeHead(207, { 'Content-Type': 'application/xml' }).end(davListing);
    if (u.pathname === `/canonical/${first}`) {
      if (mode === 'dav:canonical' || mode === 'dav:query-list') return res.end(payload);
      if (mode === 'dav:query-leaf')
        return u.search
          ? res.end(payload)
          : res.writeHead(302, { Location: `${u.pathname}?route=archive` }).end();
      if (mode === 'dav:html') return res.end('<html>Sign in</html>');
      if (mode === 'dav:tiny') return res.end(tiny);
      if (mode === 'dav:partial') return res.writeHead(206).end(payload);
      if (mode === 'dav:foreign-file')
        return res.writeHead(302, { Location: foreign + first }).end();
      if (mode === 'dav:stalled') {
        stalled = res;
        return res.writeHead(200).write(payload.subarray(0, 8));
      }
    }
    if (
      u.pathname === `/alias/${first}` &&
      !['dav:canonical', 'dav:query-list', 'dav:query-leaf'].includes(mode)
    )
      return res.end(payload);
    return res.writeHead(404).end();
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
await new Promise((r) => outside.listen(0, '127.0.0.1', r));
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
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = (ms) => timeout(ms === 30_000 ? 300 : ms);
    });
    await page.goto(`chrome-extension://${extId}/sidepanel.html`);
    await page.evaluate(
      (c) => chrome.storage.local.set({ 'vc:backup:config': c, customCss: '' }),
      cfg,
    );
    await page.getByRole('tab', { name: 'Settings', exact: true }).click();
    await page.locator('summary').filter({ hasText: 'Data' }).click();
    const button = page.getByRole('button', { name: 'Restore from server…' });
    await sleep(300);
    await button.click();
    await page.waitForFunction(
      (alerts) =>
        document.querySelector('ul.remote li') ||
        document.body.textContent?.includes('No backups found') ||
        alerts.some((alert) => document.querySelector(alert)?.textContent?.trim()),
      [pickerAlert, s3PickerAlert],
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
      if (process.env.VC_BACKUP_SCREENSHOT)
        await page.screenshot({ path: process.env.VC_BACKUP_SCREENSHOT });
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

  for (const fixture of s3PickerCases) {
    mode = fixture.name;
    s3Tokens.length = 0;
    const { page, errors } = await list(s3);
    const rows = await page.locator('ul.remote li span').allTextContents();
    const notes = await page.getByRole('list', { name: 'Server listing notes' }).allTextContents();
    const alert = (await page.locator(`${s3PickerAlert}, ${pickerAlert}`).allTextContents())
      .join('')
      .trim();
    const empty = await page.getByText(/No backups found/).allTextContents();
    const detail = JSON.stringify({ rows, notes, alert, empty, errors, tokens: s3Tokens });
    const partial = fixture.state === 'partial';
    check(
      !errors.length &&
        JSON.stringify(rows) === JSON.stringify(fixture.rows) &&
        JSON.stringify(s3Tokens) === JSON.stringify(fixture.tokens) &&
        (partial
          ? notes.length === 1 &&
            !alert &&
            (rows.length > 0 || empty[0]?.includes('part of the list'))
          : notes.length === 0 &&
            empty.length === 0 &&
            /listing.*could not be read.*file browser.*Restore full backup/.test(alert)),
      `S3 ${fixture.name} shows the expected rows and ${fixture.state} state`,
      detail,
    );
    if (!partial && alert) {
      check(
        await inView(page, page.locator(s3PickerAlert)),
        `S3 ${fixture.name} shows recovery guidance beside the picker`,
      );
    }
    if (process.env.VC_S3_PICKER_SCREENSHOTS && fixture === s3PickerCases[0]) {
      await page.locator('ul.remote').scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${process.env.VC_S3_PICKER_SCREENSHOTS}/legacy-picker.png` });
    }
    if (process.env.VC_S3_PICKER_SCREENSHOTS && fixture === s3PickerCases[5]) {
      await page.screenshot({ path: `${process.env.VC_S3_PICKER_SCREENSHOTS}/listing-error.png` });
    }
    if (fixture.restore && rows.includes(fixture.rows[0])) {
      await page.locator('ul.remote li button').click();
      await page.locator('.confirm button', { hasText: 'Restore' }).click();
      await waitUntil(
        page,
        async (expected) => (await chrome.storage.local.get('customCss')).customCss === expected,
        css,
      );
      check(true, `S3 ${fixture.name} restores the legacy backup`);
    }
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

  for (const m of [
    'utf16le',
    'utf16be',
    'bad-comment',
    'bad-utf8',
    'complete',
    'empty-token',
    'failed',
  ]) {
    mode = m;
    const { page } = await list(s3);
    const rows = await page.locator('ul.remote li span').allTextContents();
    const notes = await page.getByRole('list', { name: 'Server listing notes' }).count();
    const expected = m.startsWith('utf16')
      ? [third, first]
      : m.startsWith('bad') || m === 'empty-token'
        ? [first]
        : [];
    check(
      JSON.stringify(rows) === JSON.stringify(expected),
      `S3 ${m} lists only usable rows`,
      JSON.stringify(rows),
    );
    check(notes === Number(m.startsWith('bad')), `S3 ${m} signals incomplete listings`);
    if (m === 'complete')
      check(
        (await page.getByText('No backups found on the server yet.').count()) === 1,
        'complete empty listing is identified',
      );
    if (m === 'failed')
      check(
        (await page.getByText('S3 listing failed (HTTP 503)').count()) === 1,
        'unreadable first page shows the request error',
      );
    await page.close();
  }

  mode = 'more';
  const { page: more } = await list(s3);
  await more.getByRole('button', { name: 'Show more backups' }).click();
  const oldest = more.locator('ul.remote li').filter({ hasText: first });
  await oldest.getByRole('button', { name: 'Restore', exact: true }).click();
  check(
    await more
      .locator('.confirm button', { hasText: 'Restore' })
      .waitFor({ timeout: 3_000 })
      .then(
        () => true,
        () => false,
      ),
    'S3 can open a retained page-two backup beyond the first ten displayed',
  );
  await more.close();

  for (const m of [
    'canonical',
    'query-list',
    'query-leaf',
    'html',
    'tiny',
    'partial',
    'foreign-file',
    'stalled',
    'foreign-list',
  ]) {
    mode = `dav:${m}`;
    davCalls.length = 0;
    const { page, button } = await list(alias);
    if (m === 'foreign-list') {
      check(
        (await page.locator('ul.remote li').count()) === 0,
        'redirected foreign PROPFIND cannot offer backups',
      );
      check(
        (await page
          .getByText(/redirected to .*not the configured server; the login was not sent/)
          .count()) > 0,
        'rejected foreign listing explains the error',
      );
    } else {
      const restore = page.getByRole('button', { name: 'Restore', exact: true });
      if (await restore.count()) await restore.click();
      const confirm = page.locator('.confirm button', { hasText: 'Restore' });
      const ready = await confirm.waitFor({ timeout: 3000 }).then(
        () => true,
        () => false,
      );
      check(ready, `WebDAV ${m} finds a usable backup`, davCalls.join(', '));
      if (ready) {
        await confirm.click();
        await page.waitForFunction(
          async (expected) => (await chrome.storage.local.get('customCss')).customCss === expected,
          css,
        );
        check(await button.isEnabled(), `WebDAV ${m} releases the picker`);
      }
      const paths = davCalls.filter((call) => call.startsWith('GET'));
      const expected = [
        `GET /canonical/${first}`,
        ...(m === 'query-leaf' ? [`GET /canonical/${first}?route=archive`] : []),
        ...(['canonical', 'query-list', 'query-leaf'].includes(m) ? [] : [`GET /alias/${first}`]),
      ];
      check(
        JSON.stringify(paths) === JSON.stringify(expected),
        `WebDAV ${m} reads the expected URLs`,
        davCalls.join(', '),
      );
      if (m === 'query-list')
        check(
          davCalls.includes('PROPFIND /canonical?route=archive'),
          'WebDAV follows the listing routing query',
        );
    }
    if (m.startsWith('foreign-')) {
      // Only the login-free probe may learn the foreign address; the login never goes there.
      const away = davCalls.filter((call) => call.startsWith('foreign '));
      check(
        away.length > 0 && away.every((call) => call.endsWith(' false')),
        'foreign redirect does not carry credentials',
        davCalls.join(', '),
      );
    }
    check(
      davCalls.every((call) => /^(?:GET|HEAD|PROPFIND|foreign )/.test(call)),
      'listing and restore issue no remote writes',
    );
    await page.close();
  }
} finally {
  stalled?.destroy();
  srv.close();
  outside.close();
  await close();
}
finish();
