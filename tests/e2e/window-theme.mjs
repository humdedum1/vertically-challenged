// A window's own custom theme that goes missing (deleted here, or not synced yet): the panel
// shows the user's own theme, not the built-in default, and the window's look comes back
// with the theme. Saves a screenshot of the missing case to output/e2e/.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { extensionDir, launch, waitUntil } from './harness.mjs';

const SHOT = 'output/e2e/window-theme-missing.png';
const CUSTOM = '#123456';

const theme = JSON.parse(
  fs.readFileSync(new URL('../../src/themes/abyss.json', import.meta.url), 'utf8'),
);
theme.dark.mPrimary = CUSTOM;
theme.light.mPrimary = CUSTOM;
theme.name = 'Window test theme';

const { ctx, extId, close } = await launch(extensionDir(), { width: 300, height: 600 });
try {
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${extId}/sidepanel.html`);
  const current = () =>
    page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue('--mPrimary').trim(),
    );
  const primary = (want) =>
    page.waitForFunction(
      (w) => getComputedStyle(document.documentElement).getPropertyValue('--mPrimary').trim() === w,
      want,
    );
  const addTheme = () =>
    page.evaluate((t) => chrome.storage.sync.set({ 'theme:custom-windowtest': t }), theme);

  // The built-in default a missing theme must not fall back to, then the user's own
  // theme, picked in Settings.
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.locator('summary').filter({ hasText: 'Appearance' }).waitFor();
  const fallback = await current();
  await page.getByRole('button', { name: 'Use Velo', exact: true }).click();
  await waitUntil(
    page,
    async () => (await chrome.storage.sync.get('settings')).settings?.appearance.themeId === 'velo',
  );
  const own = await current();
  assert.ok(![fallback, CUSTOM].includes(own), 'the three themes are told apart');
  await addTheme();
  await page.getByRole('tab', { name: 'Tabs', exact: true }).click();

  // Give this window its own custom theme through the command palette.
  await page.locator('body').press('>');
  const search = page.getByRole('searchbox', { name: 'Search tabs' });
  await page.keyboard.type('Theme: Window test theme');
  const list = page.getByRole('list', { name: 'Commands' });
  // The registry may still be reading storage: wait for the command before asserting.
  await list.getByRole('button', { name: 'Theme: Window test theme', exact: true }).waitFor();
  assert.deepEqual(await list.getByRole('button').allTextContents(), ['Theme: Window test theme']);
  await search.press('Enter');
  await primary(CUSTOM);
  console.log('PASS the window shows its own custom theme');

  await page.evaluate(() => chrome.storage.sync.remove('theme:custom-windowtest'));
  await primary(own);
  fs.mkdirSync('output/e2e', { recursive: true });
  await page.screenshot({ path: SHOT });
  console.log(`PASS a missing window theme shows the user's own theme (${SHOT})`);

  // The window kept the theme's id: reopening the panel still shows the user's theme, and
  // the window's look comes back with the theme.
  await page.reload();
  await primary(own);
  await addTheme();
  await primary(CUSTOM);
  console.log('PASS the window keeps its theme id and its look returns with the theme');
} finally {
  await close();
}
