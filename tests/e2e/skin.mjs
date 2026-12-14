// Choosing a Style in Settings > Appearance sets html[data-skin].
import assert from 'node:assert/strict';
import { extensionDir, launch } from './harness.mjs';

const { ctx, extId, close } = await launch(extensionDir(), { width: 360, height: 1000 });
try {
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${extId}/sidepanel.html`);
  const skin = () => page.evaluate(() => document.documentElement.dataset.skin);
  assert.equal(await skin(), 'classic');
  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.getByRole('radio', { name: 'Glass', exact: true }).click();
  assert.equal(await skin(), 'glass');
  // A panel-in fade that stays filled after it ends keeps the panel a backdrop root, and
  // menus and the sticky Preview card then show sharp text through their glass.
  await page.getByRole('tab', { name: 'Tabs', exact: true }).click();
  await page.waitForTimeout(500);
  assert.deepEqual(
    await page.evaluate(() =>
      document
        .getAnimations()
        .filter((a) => a.effect?.target?.parentElement?.classList.contains('panel'))
        .map((a) => a.animationName),
    ),
    [],
    'the glass panel fade stays applied after it ends',
  );
  console.log('PASS the glass panel fade ends, so overlays blur what is behind them');

  // A background shorthand on a row state would erase all eight indent guides.
  const childId = await page.evaluate(async () => {
    const parent = await chrome.tabs.create({ url: 'about:blank#parent', active: false });
    const child = await chrome.tabs.create({
      url: 'about:blank#child',
      openerTabId: parent.id,
      active: false,
    });
    return child.id;
  });
  const row = page.locator(`#vc-row-t${childId}[aria-level="2"]`);
  const checkGuides = async (state, selector) => {
    const { matches, layers } = await row.evaluate(
      (el, selector) => ({
        matches: el.matches(selector),
        layers: getComputedStyle(el).backgroundImage.match(/linear-gradient\(/g)?.length ?? 0,
      }),
      selector,
    );
    assert.ok(matches, `Glass child row should match ${selector} when ${state}`);
    assert.equal(layers, 8, `Glass indent guides when ${state}`);
  };
  await page.mouse.move(0, 0);
  await checkGuides('at rest', ':not(:hover, .selected)');
  await row.hover();
  await checkGuides('hovered', ':hover:not(.selected)');
  await row.click({ modifiers: ['Control'] });
  await page.mouse.move(0, 0);
  await checkGuides('selected', '.selected:not(:hover)');
  await row.hover();
  await checkGuides('selected and hovered', '.selected:hover');
  await page.mouse.down();
  await checkGuides('pressed', ':active');
  await page.mouse.up();
  console.log('PASS Glass indent guides survive hover, selection and press');

  await page.getByRole('tab', { name: 'Settings', exact: true }).click();
  await page.getByRole('radio', { name: 'Dense', exact: true }).click();
  assert.equal(await skin(), 'dense');
  console.log('PASS style control switches html[data-skin]');
} finally {
  await close();
}
