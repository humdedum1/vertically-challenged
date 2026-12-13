// File-backup import/export and applying a restored layout in real Chromium.

import fs from 'node:fs/promises';
import http from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { check, extensionDir, finish, launch, waitUntil } from './harness.mjs';

const srv = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>named</title>');
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${srv.address().port}`;

const { ctx, extId, close } = await launch(extensionDir(), { width: 440, height: 1400 });
try {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => check(false, 'no page errors', e.message));
  await page.goto(`chrome-extension://${extId}/sidepanel.html`);
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.locator('summary').filter({ hasText: 'Data' }).click();
  const item = (id, host) => ({
    kind: 'item',
    id,
    homeUrl: `https://${host}/`,
    lastUrl: `https://${host}/page`,
    title: host,
    tabId: 999999,
  });
  const source = {
    id: 'laaaaaaaaaa',
    name: 'Backup work',
    incognito: false,
    lastUsed: 1,
    collapsed: [],
    essentials: [item('mail', 'mail.test')],
    pinned: [
      {
        kind: 'folder',
        id: 'work',
        name: 'Work',
        icon: 'work',
        collapsed: true,
        children: [
          item('docs', 'docs.test'),
          {
            kind: 'folder',
            id: 'nested',
            name: 'Nested',
            icon: 'code',
            collapsed: false,
            children: [item('code', 'code.test')],
          },
        ],
      },
    ],
  };
  const backup = {
    format: 'vertically-challenged',
    kind: 'backup',
    version: 1,
    themes: [],
    layouts: [source],
  };
  await page.getByLabel('Backup file', { exact: true }).setInputFiles({
    name: 'backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await page
    .getByRole('group', { name: 'Restore backup', exact: true })
    .getByRole('button', { name: 'Apply', exact: true })
    .click();
  await page
    .getByText('Restored settings, 0 themes and 1 pinned layout in Window setups.', {
      exact: true,
    })
    .waitFor();
  const restored = await page.evaluate(async () =>
    (await chrome.storage.local.get('layouts')).layouts.layouts.find(
      (l) => l.name === 'Backup work',
    ),
  );
  check(
    restored?.essentials[0]?.homeUrl === 'https://mail.test/',
    'import restores Staples home URLs',
  );
  check(restored?.essentials[0]?.tabId === null, 'imported Staples are dormant');
  check(restored?.id !== source.id, 'import assigns fresh layout ids');
  check(
    restored?.pinned[0]?.children[1]?.children[0]?.lastUrl === 'https://code.test/page',
    'nested folders and last URLs survive',
  );
  check(restored?.pinned[0]?.collapsed === true, 'folder collapse state survives');

  await page.evaluate(async (setupId) => {
    const win = await chrome.windows.getCurrent();
    const port = chrome.runtime.connect({ name: 'vc-panel' });
    port.postMessage({ type: 'subscribe', windowId: win.id });
    port.postMessage({ type: 'setupApply', setupId, windowId: win.id });
    globalThis.__backupPort = port;
  }, restored.id);
  await waitUntil(page, async () => {
    const data = (await chrome.storage.local.get('layouts')).layouts;
    return data.layouts.some(
      (l) => l.essentials.length === 1 && l.pinned[0]?.children.length === 2,
    );
  });
  await waitUntil(
    page,
    async (id) =>
      !(await chrome.storage.local.get('layouts')).layouts.layouts.some((l) => l.id === id),
    restored.id,
  );
  check(true, 'restored setup can be applied to the current window');

  // Applying a setup consumes it, so import another copy to check both export paths.
  await page.getByLabel('Backup file', { exact: true }).setInputFiles({
    name: 'backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(backup)),
  });
  await page
    .getByRole('group', { name: 'Restore backup', exact: true })
    .getByRole('button', { name: 'Apply', exact: true })
    .click();
  await page
    .getByRole('group', { name: 'Restore backup', exact: true })
    .waitFor({ state: 'detached' });

  const waiting = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save full backup', exact: true }).click();
  const download = await waiting;
  // A full backup is gzipped JSON (no passphrase here); its settings/themes/layouts sit under `backup`.
  const full = JSON.parse(gunzipSync(await fs.readFile(await download.path())).toString('utf8'));
  check(full.format === 'vc-full-backup' && full.version === 2, 'full backup file uses version 2');
  const exported = full.backup;
  check(
    exported.layouts.length === 2,
    'export includes both current layout and saved setup',
    JSON.stringify(exported.layouts),
  );
  check(
    exported.layouts.every((l) => l.essentials[0]?.tabId === null),
    'export removes live tab bindings',
  );
  check(
    exported.layouts.every(
      (l) => l.pinned[0]?.children[1]?.children[0]?.homeUrl === 'https://code.test/',
    ),
    'export preserves nested pinned folders',
  );

  await page.getByLabel('Backup file', { exact: true }).setInputFiles({
    name: 'old.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ format: 'vertically-challenged', themes: [] })),
  });
  await page
    .getByRole('group', { name: 'Restore backup', exact: true })
    .getByRole('button', { name: 'Apply', exact: true })
    .click();
  await page
    .getByText('Restored settings, 0 themes and 0 pinned layouts in Window setups.', {
      exact: true,
    })
    .waitFor();
  const after = await page.evaluate(
    async () => (await chrome.storage.local.get('layouts')).layouts.layouts.length,
  );
  check(after === 2, 'old settings-only backups keep existing layouts');

  // A named layout whose pinned tab is open in an unnamed window renames that window.
  const named = `${SITE}/named`;
  const tabId = await page.evaluate(async (url) => {
    const win = await chrome.windows.create({ url, focused: false });
    const [tab] = await chrome.tabs.query({ windowId: win.id });
    await chrome.tabs.update(tab.id, { pinned: true });
    return tab.id;
  }, named);
  await waitUntil(
    page,
    async (id) =>
      (await chrome.storage.local.get('layouts')).layouts.layouts.some((l) =>
        l.pinned.some((n) => n.tabId === id),
      ),
    tabId,
  );
  const namedBackup = {
    ...backup,
    layouts: [
      {
        ...source,
        id: 'lnamedaaaaa',
        name: 'Named window',
        essentials: [],
        pinned: [{ ...item('named', '127.0.0.1'), homeUrl: named, lastUrl: named }],
      },
    ],
  };
  await page.getByLabel('Backup file', { exact: true }).setInputFiles({
    name: 'named.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(namedBackup)),
  });
  await page
    .getByRole('group', { name: 'Restore backup', exact: true })
    .getByRole('button', { name: 'Apply', exact: true })
    .click();
  await waitUntil(
    page,
    async (id) =>
      (await chrome.storage.local.get('layouts')).layouts.layouts.some(
        (l) => l.name === 'Named window' && l.pinned[0]?.tabId === id,
      ),
    tabId,
  );
  check(true, 'backup restore renames the open window its named layout matches');

  const saved = {
    id: 'backup-session',
    name: 'From full backup',
    createdAt: 1,
    windows: [
      {
        tabs: [{ url: `${SITE}/saved`, title: 'Saved', pinned: false, group: 0 }],
        groups: [{ title: 'Read later', color: 'blue', collapsed: false }],
        look: {
          name: 'Reading',
          themeId: 'nord',
          icon: 'book',
          density: 'compact',
          accent: 'pink',
        },
      },
    ],
  };
  await page.getByLabel('Full backup file').setInputFiles({
    name: 'current.vcb',
    mimeType: 'application/octet-stream',
    buffer: gzipSync(JSON.stringify({ ...full, sessions: [saved] })),
  });
  await page
    .getByRole('group', { name: 'Restore full backup', exact: true })
    .getByRole('button', { name: 'Restore', exact: true })
    .click();
  await page.getByText(/1 new sessions.*Existing sessions and setups were kept/).waitFor();
  const found = await page.evaluate(async (id) => {
    const { sessions } = await chrome.storage.local.get('sessions');
    return sessions.find((entry) => entry.id === id);
  }, saved.id);
  check(
    isDeepStrictEqual(found, saved),
    'full restore keeps session appearance and group data',
    JSON.stringify(found),
  );

  const setups = Array.from({ length: 50 }, (_, i) => ({
    ...source,
    id: `l${String(i + 1).padStart(10, '0')}`,
    name: `Setup ${i + 1}`,
    lastUsed: i + 1,
    pinned: [],
  }));
  const recoveredSetup = { ...setups[0], id: 'l0000000051', name: 'Waiting', lastUsed: 0 };
  await page.evaluate(
    async ({ setups, recoveredSetup }) => {
      await chrome.storage.session.remove('layouts:incognito');
      await chrome.storage.local.set({
        layouts: { v: 1, layouts: setups, bindings: [] },
        'layouts:recovery': { v: 1, layouts: [recoveredSetup], bindings: [] },
      });
    },
    { setups, recoveredSetup },
  );

  const cdp = await ctx.newCDPSession(page);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await page.evaluate(() => chrome.runtime.sendMessage({ type: 'backupLayouts' }));
  const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  await worker.evaluate(() => {
    const local = chrome.storage.local;
    const set = local.set;
    let reportFailure;
    globalThis.failedRecoveryWrite = new Promise((resolve) => {
      reportFailure = resolve;
    });
    // Fail only the pending Recovery update. All other writes go to Chromium storage.
    local.set = async function (items) {
      if (items['layouts:recovery']?.layouts.length === 0) {
        local.set = set;
        reportFailure(true);
        throw new Error('Injected Recovery write failure');
      }
      return set.call(this, items);
    };
  });
  await page.evaluate(
    async (setupIds) => {
      const win = await chrome.windows.getCurrent();
      const port = chrome.runtime.connect({ name: 'vc-panel' });
      globalThis.__retryPort = port;
      port.postMessage({ type: 'subscribe', windowId: win.id });
      for (const setupId of setupIds) port.postMessage({ type: 'setupDelete', setupId });
    },
    setups.slice(-2).map(({ id }) => id),
  );
  const failed = await worker.evaluate(() =>
    Promise.race([
      globalThis.failedRecoveryWrite,
      new Promise((resolve) => setTimeout(() => resolve(false), 5_000)),
    ]),
  );
  if (!failed) throw new Error('Recovery write did not reach the failure seam');
  const readLayouts = () =>
    page.evaluate(() => chrome.storage.local.get(['layouts', 'layouts:recovery']));
  const beforeRetry = await readLayouts();
  check(
    beforeRetry['layouts:recovery'].layouts.some(({ id }) => id === recoveredSetup.id),
    'failed persist leaves the Recovery entry in Chromium storage',
  );
  const result = await page.evaluate(
    (layout) =>
      chrome.runtime.sendMessage({
        type: 'restoreBackupLayouts',
        layouts: [layout],
      }),
    { ...source, name: 'Restored during retry' },
  );
  const afterRestore = await readLayouts();
  check(
    isDeepStrictEqual(result, { ok: true, count: 1 }),
    'restore completes during pending retry',
  );
  check(
    afterRestore['layouts:recovery'].layouts.length === 0 &&
      afterRestore.layouts.layouts.some(({ id }) => id === recoveredSetup.id) &&
      afterRestore.layouts.layouts.some(({ name }) => name === 'Restored during retry'),
    'restore immediately moves Recovery into the saved layouts and persists the import',
  );
} finally {
  srv.close();
  await close();
}
finish();
