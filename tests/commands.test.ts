import { expect, it, vi } from 'vitest';
import { browser } from 'wxt/browser';
import { closeTabs } from '../src/background/commands';
import type { MenuItem } from '../src/sidepanel/components/menu-types';
import { matchCommands, menuCommands } from '../src/sidepanel/model/commands';

vi.mock('wxt/browser', () => ({ browser: { tabs: { get: vi.fn() } } }));

it.each(['rejects', 'resolves without closing'] as const)(
  'continues the selection and reports the failure when Firefox %s',
  async (refusal) => {
    const open = new Set([1, 2, 3]);
    vi.mocked(browser.tabs.get).mockImplementation(async (id) => {
      if (!open.has(id)) throw new Error(`Invalid tab ID: ${id}`);
      return { id, active: false, incognito: false, windowId: 1, index: id, pinned: false };
    });

    const result = await closeTabs([1, 2, 3], {
      incognito: false,
      async remove(tab) {
        if (tab.id === 2) {
          if (refusal === 'rejects') throw new Error('Firefox refused the close');
          return;
        }
        if (tab.id !== undefined) open.delete(tab.id);
      },
    });

    expect([...open]).toEqual([2]);
    expect(result).toMatch(/some tabs could not be closed/i);
  },
);

const run = vi.fn();
const menu: MenuItem[] = [
  { type: 'item', label: 'Close duplicate tabs', onselect: run },
  { type: 'item', label: 'Switch to window', disabled: true, onselect: run },
  { type: 'separator' },
  { type: 'submenu', label: 'Theme', items: [{ type: 'item', label: 'Abyss', onselect: run }] },
  {
    type: 'submenu',
    label: 'Close window…',
    items: [{ type: 'item', label: 'Confirm: close 3 tabs', danger: true, onselect: run }],
  },
  { type: 'colors', label: 'Colour', value: 'blue', onpick: run },
];

it('flattens menus into commands, skipping disabled items and pickers', () => {
  expect(menuCommands(menu).map((c) => [c.label, c.danger])).toEqual([
    ['Close duplicate tabs', false],
    ['Theme: Abyss', false],
    ['Close window', true],
  ]);
});

it('matches every word in any order', () => {
  const cmds = menuCommands(menu);
  expect(matchCommands(cmds, 'abyss THEME').map((c) => c.label)).toEqual(['Theme: Abyss']);
  expect(matchCommands(cmds, 'close').length).toBe(2);
  expect(matchCommands(cmds, '').length).toBe(3);
  expect(matchCommands(cmds, 'nothing')).toEqual([]);
});

it('keeps the group out of the label but matches on it', () => {
  const cmds = menuCommands(menu, 'Window');
  expect(cmds.map((c) => [c.group, c.label])[1]).toEqual(['Window', 'Theme: Abyss']);
  expect(matchCommands(cmds, 'window abyss').map((c) => c.label)).toEqual(['Theme: Abyss']);
  expect(matchCommands(cmds, 'tab abyss')).toEqual([]);
});
