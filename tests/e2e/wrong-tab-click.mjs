// Real-Chrome check that a click in a long list of suspended tabs activates the row clicked,
// after the user has scrolled up away from the active tab and the panel is getting focus back.
// When a window (the side panel, the popup's frame) regains focus, Chrome fires `focus` on the
// window and then again on the element that kept focus, the tree, before the pointer events
// of the click that caused it. That focus used to scroll the list back to the active tab, so
// the click landed on a row far below the one under the pointer.
// Headless Chrome reports every page as focused and never sends that focus, so the test
// dispatches the same two events Chrome does just before the press.
//   node tests/e2e/wrong-tab-click.mjs [extension dir]
import { check, extensionDir, finish, launch, sleep, waitUntil } from './harness.mjs';

const N = 120;
const { ctx, extId, close } = await launch(extensionDir(), { width: 400, height: 1000 });
ctx.setDefaultTimeout(15_000);
try {
  const boot = await ctx.newPage();
  await boot.goto(`chrome-extension://${extId}/sidepanel.html`);
  const win = await boot.evaluate(async (n) => {
    const w = await chrome.windows.create({ url: 'about:blank#0', focused: false });
    for (let i = 1; i < n; i++)
      await chrome.tabs.create({ windowId: w.id, url: `about:blank#${i}`, active: false });
    await chrome.tabs.update((await chrome.tabs.query({ windowId: w.id }))[n - 1].id, {
      active: true,
    });
    for (const t of await chrome.tabs.query({ windowId: w.id }))
      if (!t.active) await chrome.tabs.discard(t.id).catch(() => {});
    return w.id;
  }, N);

  // The panel listing that window, as the side panel of that window would.
  const page = await ctx.newPage();
  page.on('pageerror', (e) => check(false, 'no page errors', e.message));
  await page.goto(`chrome-extension://${extId}/sidepanel.html?surface=window&windowId=${win}`);
  await page.waitForSelector('[role=treeitem]');
  const tabs = () => page.evaluate(async (w) => chrome.tabs.query({ windowId: w }), win);
  const scrollTop = () => page.evaluate(() => document.querySelector('[role=tree]').scrollTop);
  await waitUntil(page, () => document.querySelector('[role=tree]').scrollTop > 0);
  check((await tabs()).filter((t) => t.discarded).length > N / 2, 'most tabs are suspended');

  // Focus the tree as a keyboard user would, so it keeps focus across the panel's blur.
  await page.focus('[role=tree]');
  const box = await page.locator('[role=tree]').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);

  /** Scrolls to the top with the wheel; returns the centre of tab #index's row. */
  const scrollUpTo = async (index) => {
    for (let k = 0; k < 40 && (await scrollTop()) > 0; k++) await page.mouse.wheel(0, -600);
    await waitUntil(page, () => document.querySelector('[role=tree]').scrollTop === 0);
    const t = (await tabs())[index];
    const r = await page.locator(`#vc-row-t${t.id}`).boundingBox();
    return { id: t.id, x: r.x + 60, y: r.y + r.height / 2 };
  };
  const twoFrames = () =>
    page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );

  // --- 1. Panel regains focus, then the click: the row under the pointer is activated.
  for (const target of [3, 8]) {
    const at = await scrollUpTo(target);
    await page.evaluate(() => {
      window.dispatchEvent(new FocusEvent('focus'));
      document.querySelector('[role=tree]').dispatchEvent(new FocusEvent('focus'));
    });
    await twoFrames();
    check((await scrollTop()) === 0, `regaining focus keeps the list where it was (#${target})`);
    await page.mouse.click(at.x, at.y);
    await sleep(300);
    const active = (await tabs()).find((t) => t.active);
    check(
      active.id === at.id,
      `clicking suspended tab #${target} activates it`,
      `got tab #${active.index}`,
    );
    // Back to a tab low in the list for the next round.
    await page.evaluate(async (w) => {
      const all = await chrome.tabs.query({ windowId: w });
      await chrome.tabs.update(all[all.length - 2].id, { active: true });
    }, win);
    await waitUntil(page, () => document.querySelector('[role=tree]').scrollTop > 0);
  }

  // --- 1b. Tabbing in from outside: the same two focus events, no press after them. The
  // focused row is revealed on entry, not only on the next arrow key.
  await scrollUpTo(0);
  await page.evaluate(() => {
    window.dispatchEvent(new FocusEvent('focus'));
    document.querySelector('[role=tree]').dispatchEvent(new FocusEvent('focus'));
  });
  await waitUntil(page, () => document.querySelector('[role=tree]').scrollTop > 0);
  check((await scrollTop()) > 0, 'tabbing into the panel reveals the focused row on entry');

  // --- 1c. A press held past the reveal delay cancels the reveal. While the button is down the
  // virtual list holds back any scroll by itself, so a reveal that wasn't cancelled would show
  // as a jump on release.
  const held = await scrollUpTo(5);
  await page.evaluate(() => {
    window.dispatchEvent(new FocusEvent('focus'));
    document.querySelector('[role=tree]').dispatchEvent(new FocusEvent('focus'));
  });
  await page.mouse.move(held.x, held.y);
  await page.mouse.down();
  await sleep(250);
  check((await scrollTop()) === 0, 'a held press keeps the list where it was');
  await page.mouse.up();
  await sleep(300);
  check((await scrollTop()) === 0, 'releasing a held press does not jump to the old row');
  const pressed = (await tabs()).find((t) => t.active);
  check(pressed.id === held.id, 'a held press activates its row', `got tab #${pressed.index}`);
  await page.evaluate(async (w) => {
    const all = await chrome.tabs.query({ windowId: w });
    await chrome.tabs.update(all[all.length - 2].id, { active: true });
  }, win);
  await waitUntil(page, () => document.querySelector('[role=tree]').scrollTop > 0);

  // --- 1d. Focus leaves the tree before the reveal delay is up: nothing scrolls afterwards.
  await scrollUpTo(0);
  await page.evaluate(() => {
    const tree = document.querySelector('[role=tree]');
    window.dispatchEvent(new FocusEvent('focus'));
    tree.dispatchEvent(new FocusEvent('focus'));
    tree.blur();
  });
  await sleep(250);
  check((await scrollTop()) === 0, 'leaving the tree cancels the pending reveal');

  // --- 2. Focus moving to the tree inside the panel (keyboard) still reveals the focused row.
  await scrollUpTo(0);
  await page.evaluate(() => {
    const tree = document.querySelector('[role=tree]');
    tree.blur();
    tree.focus();
  });
  await twoFrames();
  check((await scrollTop()) > 0, 'keyboard focus on the tree still reveals the focused row');
} finally {
  await close();
}
finish();
