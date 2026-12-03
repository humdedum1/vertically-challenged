// Exercise the real Chromium side panel with window-kind detection held during startup.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { extensionDir, launch, rawCDP, sleep, startMirror, waitUntil } from './harness.mjs';

async function until(label, read) {
  for (let i = 0; i < 150; i++) {
    const value = await read();
    if (value) return value;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function holdWindowKind() {
  let release;
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  const getCurrent = chrome.windows.getCurrent.bind(chrome.windows);
  chrome.windows.getCurrent = async (...args) => {
    const win = await getCurrent(...args);
    await waiting;
    return win;
  };
  const calls = [];
  globalThis.restoreProbe = { release, calls };
  const restore = chrome.sessions.restore.bind(chrome.sessions);
  chrome.sessions.restore = (id) => {
    calls.push(['native', id]);
    return restore(id);
  };
  const sendMessage = chrome.runtime.sendMessage.bind(chrome.runtime);
  chrome.runtime.sendMessage = (msg, ...rest) => {
    if (msg.type === 'reopenClosedWindow') calls.push(['worker', msg.sessionId]);
    return sendMessage(msg, ...rest);
  };
}

const ext = extensionDir();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vc-recently-closed-'));
const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(`<!doctype html><title>Restore fixture ${req.url}</title>`);
});
let run;
let cdp;
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  run = await launch(ext, {
    profile,
    headed: process.env.VC_HEADED === '1',
    width: 350,
    height: 950,
    args: ['--remote-debugging-port=0'],
  });
  cdp = await rawCDP(profile);
  const { ctx, extId } = run;
  const [worker] = ctx.serviceWorkers();
  const control = ctx.pages()[0];
  const panelUrl = `chrome-extension://${extId}/sidepanel.html`;
  await control.goto(panelUrl);
  const hostId = await control.evaluate(async () => (await chrome.windows.getCurrent()).id);
  const tabs = [`${url}/pin`, `${url}/ordinary`];
  const source = await worker.evaluate((tabs) => chrome.windows.create({ url: tabs }), tabs);
  const [pin] = source.tabs;
  await control.evaluate(startMirror, source.id);
  await waitUntil(
    control,
    ({ id, tabs }) =>
      tabs.every((url) =>
        Object.values(globalThis.__mirror.tabs[id] ?? {}).some((t) => t.url === url),
      ),
    { id: source.id, tabs },
  );
  await control.evaluate(
    ({ id, pinId }) => {
      const port = chrome.runtime.connect({ name: 'vc-panel' });
      globalThis.restoreControlPort = port;
      port.postMessage({ type: 'subscribe', windowId: id });
      port.postMessage({
        type: 'pinTabs',
        windowId: id,
        tabIds: [pinId],
        dest: { zone: 'essentials', index: 0 },
      });
      port.postMessage({
        type: 'renameWindow',
        windowId: id,
        name: 'Restore fixture',
      });
    },
    { id: source.id, pinId: pin.id },
  );
  const evidence = () =>
    worker.evaluate(
      async () => (await chrome.storage.session.get('vc:closed-windows'))['vc:closed-windows'],
    );
  const { layoutId } = await until('ordered close evidence', async () =>
    (await evidence())?.contents.find(
      (c) =>
        c.windowId === source.id &&
        c.contents ===
          JSON.stringify([
            [tabs[0], true],
            [tabs[1], false],
          ]),
    ),
  );
  await worker.evaluate((id) => chrome.windows.remove(id), source.id);
  const { sessionId: windowSession } = await until('exact window attribution', async () =>
    (await evidence())?.candidates.find((c) => c.layoutId === layoutId),
  );
  const tabUrl = `${url}/tab`;
  const tab = await ctx.newPage();
  await tab.goto(tabUrl);
  await tab.close();
  const recent = () => worker.evaluate(() => chrome.sessions.getRecentlyClosed());
  const {
    tab: { sessionId: tabSession },
  } = await until('closed tab', async () => (await recent()).find((s) => s.tab?.url === tabUrl));

  const host = await until('panel control target', async () =>
    (await cdp.targets()).find((t) => t.url === panelUrl),
  );
  const hostSession = await cdp.attach(host.targetId);
  await cdp.eval(hostSession, `chrome.windows.update(${hostId}, {focused:true})`);
  await cdp.eval(hostSession, `chrome.sidePanel.open({windowId: ${hostId}})`, {
    userGesture: true,
  });
  const panel = await until('native side panel', async () =>
    (await cdp.targets()).find((t) => t.url === panelUrl && t.targetId !== host.targetId),
  );
  const session = await cdp.attach(panel.targetId);
  const evaluate = (js) => cdp.eval(session, js);
  await cdp.send('Page.enable', {}, session);
  await cdp.send(
    'Page.addScriptToEvaluateOnNewDocument',
    { source: `(${holdWindowKind})()` },
    session,
  );
  await cdp.send('Page.navigate', { url: `${panelUrl}?restore-probe` }, session);
  const windowRow = 'document.querySelector("#vc-recently-closed .win .item")';
  await until('closed window row', () =>
    evaluate(`Boolean(innerWidth && globalThis.restoreProbe && ${windowRow}?.offsetHeight)`),
  );
  const browser = await cdp.send('Browser.getVersion');
  const width = await evaluate('innerWidth');

  await evaluate('document.querySelector("#vc-recently-closed li > button.item").click()');
  await until('tab restored while kind is held', () =>
    worker.evaluate(async (url) => (await chrome.tabs.query({ url })).length === 1, tabUrl),
  );
  assert.deepEqual(await evaluate('restoreProbe.calls'), [['native', tabSession]]);

  const disabled = await evaluate(`${windowRow}.disabled`);
  await evaluate(`${windowRow}.click()`);
  const earlyCalls = await evaluate('restoreProbe.calls.slice(1)');
  const listed = (await recent()).some((s) => s.window?.sessionId === windowSession);
  console.log(
    `${browser.product} ${width}px: tab restored natively, window disabled=${disabled}, early route=${earlyCalls[0]?.[0] ?? 'none'}, session listed=${listed}`,
  );
  assert.equal(disabled, true, 'window restore must wait for the panel to know its own kind');
  assert.deepEqual(earlyCalls, [], 'early click must not attempt a restore');
  assert.equal(listed, true, 'the exact browser session must still be available');

  await evaluate('restoreProbe.release()');
  await until('window restoration enabled', () => evaluate(`${windowRow}?.disabled === false`));
  await evaluate(`${windowRow}.click()`);
  assert.deepEqual(await evaluate('restoreProbe.calls'), [
    ['native', tabSession],
    ['worker', windowSession],
  ]);
  const reopened = await until('restored pinned tab', () =>
    worker.evaluate(
      async (url) => (await chrome.tabs.query({ url })).find((t) => t.pinned),
      tabs[0],
    ),
  );
  await until('original layout rebound', () =>
    worker.evaluate(
      async ({ windowId, layoutId }) => {
        const { layouts } = await chrome.storage.local.get('layouts');
        return layouts?.bindings.some((b) => b.windowId === windowId && b.layoutId === layoutId);
      },
      { windowId: reopened.windowId, layoutId },
    ),
  );
  console.log('PASS Window restored through the worker with its original layout.');
} finally {
  cdp?.close();
  await run?.close();
  server.close();
  fs.rmSync(profile, { recursive: true });
}
