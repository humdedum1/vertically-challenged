import { beforeEach, expect, it, vi } from 'vitest';
import type { Browser } from 'wxt/browser';
import { type CommandDeps, runCommand } from '../src/background/commands';
import { runPinCommand } from '../src/background/pins/commands';
import { removeItem } from '../src/background/pins/ops';
import type { PinManager } from '../src/background/pins/pin-manager';
import { toTabInfo } from '../src/background/to-tab-info';
import { emptyLayout, flattenItems, type PinItem, type WindowLayout } from '../src/shared/layout';
import { isPinMessage, type PanelMessage, parsePanelMessage } from '../src/shared/protocol';
import { pinMenu } from '../src/sidepanel/model/menus';
import { tab } from './helpers';

const api = vi.hoisted(() => ({
  tabs: {
    query: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    get: vi.fn(),
    discard: vi.fn(),
  },
}));
vi.mock('wxt/browser', () => ({ browser: api }));
beforeEach(() => {
  vi.resetAllMocks();
  api.tabs.discard.mockResolvedValue(undefined);
});

it('appends a new tab at the bottom regardless of the active tab', async () => {
  api.tabs.query.mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3 }]);
  await runCommand({ type: 'newTab', windowId: 1, afterTabId: null }, {
    newTabUrl: async () => '',
  } as CommandDeps);
  expect(api.tabs.create).toHaveBeenCalledWith({ windowId: 1, index: 3 });
});

it('shows a lazily restored tab as suspended', () => {
  expect(
    toTabInfo({ ...tab(2), discarded: false, status: 'unloaded' } as unknown as Browser.tabs.Tab)
      ?.discarded,
  ).toBe(true);
});

it('selects the most recently used loaded survivor before closing the active tab', async () => {
  api.tabs.get.mockResolvedValue({ id: 3, windowId: 1 });
  api.tabs.query.mockResolvedValue([
    { id: 1, windowId: 1, lastAccessed: 20 },
    { id: 2, windowId: 1, lastAccessed: 30, discarded: true },
    { id: 3, windowId: 1, active: true, lastAccessed: 40 },
    { id: 4, windowId: 1, lastAccessed: 10 },
  ]);
  await runCommand({ type: 'close', tabIds: [3] }, {} as CommandDeps);
  expect(api.tabs.update).toHaveBeenCalledWith(1, { active: true });
  expect(api.tabs.update.mock.invocationCallOrder[0]).toBeLessThan(
    api.tabs.remove.mock.invocationCallOrder[0] ?? 0,
  );
});

it('does not switch tabs when closing only background tabs', async () => {
  api.tabs.get.mockResolvedValue({ id: 2, windowId: 1 });
  api.tabs.query.mockResolvedValue([{ id: 1, active: true }, { id: 2 }]);
  await runCommand({ type: 'close', tabIds: [2] }, {} as CommandDeps);
  expect(api.tabs.update).not.toHaveBeenCalled();
  expect(api.tabs.remove).toHaveBeenCalledWith([2]);
});

it('lets Chrome choose when every surviving tab is suspended', async () => {
  api.tabs.get.mockResolvedValue({ id: 3, windowId: 1 });
  api.tabs.query.mockResolvedValue([
    { id: 1, discarded: true },
    { id: 2, status: 'unloaded' },
    { id: 3, active: true },
  ]);
  await runCommand({ type: 'close', tabIds: [3] }, {} as CommandDeps);
  expect(api.tabs.update).not.toHaveBeenCalled();
  expect(api.tabs.remove).toHaveBeenCalledWith([3]);
});

it('closes the surviving selected tabs when one disappears before the batch', async () => {
  api.tabs.get.mockImplementation(async (id) => {
    if (id === 2) throw new Error('No tab with id: 2.');
    return { id, windowId: 1 };
  });
  api.tabs.query.mockResolvedValue([
    { id: 1, lastAccessed: 10 },
    { id: 3, active: true, lastAccessed: 40 },
  ]);
  await runCommand({ type: 'close', tabIds: [2, 3] }, {} as CommandDeps);
  expect(api.tabs.remove).toHaveBeenCalledWith([3]);
});

it('reports an unexpected lookup error before switching or closing any tab', async () => {
  const error = new Error('Tabs cannot be edited right now');
  api.tabs.get.mockImplementation(async (id) => {
    if (id === 2) throw error;
    return tab(id);
  });
  api.tabs.query.mockResolvedValue([tab(3, { active: true }), tab(4)]);
  await expect(runCommand({ type: 'close', tabIds: [2, 3] }, {} as CommandDeps)).rejects.toBe(
    error,
  );
  expect(api.tabs.update).not.toHaveBeenCalled();
  expect(api.tabs.remove).not.toHaveBeenCalled();
});

it.each([
  { selected: [2, 3], missing: 'No tab with id: 2.' },
  { selected: [4, 2, 3], missing: 'Invalid tab ID: 2' },
])('finishes closing $selected when a tab vanishes after lookup', async ({ selected, missing }) => {
  const live = new Map(
    [
      tab(1, { lastAccessed: 20 }),
      tab(2),
      tab(3, { active: true }),
      tab(4, { lastAccessed: 30 }),
      tab(5, { lastAccessed: 40, discarded: true }),
    ].map((t) => [t.id, t]),
  );
  let activeAtClose: number | undefined;
  api.tabs.get.mockImplementation(async (id: number) => {
    const snapshot = live.get(id);
    if (id === 2) live.delete(id);
    return snapshot;
  });
  api.tabs.query.mockImplementation(async () => [...live.values()]);
  api.tabs.update.mockImplementation(async (id: number) => {
    for (const t of live.values()) t.active = t.id === id;
  });
  api.tabs.remove.mockImplementation(async (ids: number | number[]) => {
    for (const id of Array.isArray(ids) ? ids : [ids]) {
      if (!live.has(id)) throw new Error(missing.replace('2', String(id)));
      if (id === 3) activeAtClose = [...live.values()].find((t) => t.active)?.id;
      live.delete(id);
    }
  });

  await runCommand({ type: 'close', tabIds: selected }, {} as CommandDeps);

  expect([...live.keys()]).toEqual(selected.includes(4) ? [1, 5] : [1, 4, 5]);
  expect(activeAtClose).toBe(selected.includes(4) ? 1 : 4);
});

it('does nothing when every requested tab has already closed', async () => {
  api.tabs.get
    .mockRejectedValueOnce(new Error('No tab with id: 2.'))
    .mockRejectedValueOnce(new Error('Invalid tab ID: 3'));
  await runCommand({ type: 'close', tabIds: [2, 3] }, {} as CommandDeps);
  expect(api.tabs.remove).not.toHaveBeenCalled();
});

it('hands off from an active selected pin to a loaded survivor before any selected close', async () => {
  const active = tab(7, { pinned: true, active: true, lastAccessed: 50, windowId: 2 });
  const selected = tab(8, { lastAccessed: 40, windowId: 2 });
  const survivor = tab(9, { lastAccessed: 30, windowId: 2 });
  const kept = tab(10, { pinned: true, lastAccessed: 20, windowId: 2 });
  const unloaded = tab(11, { discarded: true, lastAccessed: 45, windowId: 2 });
  const live = [active, selected, survivor, kept, unloaded];
  api.tabs.get.mockImplementation(async (id) => {
    const found = live.find((t) => t.id === id);
    if (!found) throw new Error(`No tab with id: ${id}.`);
    return found;
  });
  api.tabs.query.mockResolvedValue(live);
  api.tabs.remove.mockImplementation(async (ids: number | number[]) => {
    for (const id of Array.isArray(ids) ? ids : [ids])
      live.splice(
        live.findIndex((t) => t.id === id),
        1,
      );
  });
  const item = {
    kind: 'item' as const,
    id: 'iaaaaaaaaaa',
    homeUrl: 'https://example.com',
    lastUrl: 'https://example.com',
    title: 'Selected pin',
    tabId: active.id,
  };
  let layout: WindowLayout = {
    ...emptyLayout(false),
    pinned: [
      item,
      { ...item, id: 'ibbbbbbbbbb', tabId: kept.id },
      { ...item, id: 'icccccccccc', tabId: null },
    ],
  };
  const forget = vi.fn((_windowId: number, removed: PinItem) => {
    layout = removeItem(layout, removed.id);
  });
  const pins = {
    loaded: Promise.resolve(),
    selectedPins: (ids: ReadonlySet<number>) =>
      flattenItems(layout)
        .filter((i) => i.tabId !== null && ids.has(i.tabId))
        .map((item) => ({ windowId: 2, item })),
    removeAfterClose: async (
      ...[select, close, isGone]: Parameters<PinManager['removeAfterClose']>
    ) => {
      const rows = select();
      await close(
        rows.flatMap(({ item }) => (item.tabId === null ? [] : [item.tabId])),
        {
          prepare: async () => true,
          confirm: async (id, succeeded = true) => {
            for (const { windowId, item } of rows) {
              if (succeeded && item.tabId === id && (await isGone(id))) {
                forget(windowId, item);
              }
            }
          },
        },
      );
    },
  } as unknown as PinManager;
  const deps = { chrome: api } as unknown as CommandDeps;
  const messages: PanelMessage[] = [];
  const menu = pinMenu({
    item,
    tab: { ...active, windowId: 1 },
    tabs: [{ ...active, windowId: 1 }, selected],
    windowId: 1,
    parentId: null,
    index: 0,
    depth: 1,
    essentialsCount: 0,
    send: (msg) => messages.push(msg),
    onNewFolder: () => {},
    itemOfTab: (t) => (t.id === active.id ? { windowId: 2, itemId: item.id } : null),
  });
  const close = menu.find((m) => m.type === 'item' && m.label === 'Close tabs (2)');
  if (close?.type !== 'item') throw new Error('Missing selection close');
  close.onselect();
  await Promise.all(
    messages.map((raw) => {
      const msg = parsePanelMessage(raw);
      if (!msg || msg.type === 'subscribe') throw new Error('Invalid selection command');
      return isPinMessage(msg) ? runPinCommand(msg, pins, deps, false) : runCommand(msg, deps);
    }),
  );

  expect(api.tabs.update.mock.calls).toEqual([[survivor.id, { active: true }]]);
  expect(api.tabs.update.mock.invocationCallOrder[0]).toBeLessThan(
    api.tabs.remove.mock.invocationCallOrder[0] ?? 0,
  );
  expect(api.tabs.remove.mock.calls).toEqual([[active.id], [[selected.id]]]);
  expect(forget).toHaveBeenCalledExactlyOnceWith(2, item);
  expect(flattenItems(layout).map((i) => i.id)).toEqual(['ibbbbbbbbbb', 'icccccccccc']);
});

it.each([false, true])(
  'refuses a selection naming a live tab of the other window kind (%s)',
  async (incognito) => {
    api.tabs.get.mockImplementation(async (id) => tab(id, { incognito: id === 2 }));
    const pins = { loaded: Promise.resolve(), removeAfterClose: vi.fn() } as unknown as PinManager;
    await expect(
      runPinCommand(
        { type: 'pinCloseSelection', tabIds: [1, 2] },
        pins,
        {} as CommandDeps,
        incognito,
      ),
    ).rejects.toThrow('normal and incognito');
    expect(api.tabs.update).not.toHaveBeenCalled();
    expect(api.tabs.remove).not.toHaveBeenCalled();
    expect(pins.removeAfterClose).not.toHaveBeenCalled();
  },
);

it('still rejects when the close itself fails', async () => {
  api.tabs.get.mockImplementation(async (id) => ({ id, windowId: 1 }));
  api.tabs.query.mockResolvedValue([{ id: 1 }]);
  api.tabs.remove.mockRejectedValue(new Error('Cannot close'));
  await expect(runCommand({ type: 'close', tabIds: [2] }, {} as CommandDeps)).rejects.toThrow(
    'Cannot close',
  );
});

it('still reports a genuine browser error while recovering from a missing tab', async () => {
  const error = new Error('Tabs cannot be edited right now');
  api.tabs.get.mockImplementation(async (id) => ({ id, windowId: 1 }));
  api.tabs.query.mockResolvedValue([]);
  api.tabs.remove.mockImplementation(async (ids: number | number[]) => {
    if (ids === 3 || (Array.isArray(ids) && ids[0] === 3)) throw error;
    throw new Error('No tab with id: 2.');
  });

  await expect(runCommand({ type: 'close', tabIds: [2, 3] }, {} as CommandDeps)).rejects.toBe(
    error,
  );
});

it('excludes every tab in a bulk close when selecting a survivor', async () => {
  api.tabs.get.mockImplementation(async (id) => ({ id, windowId: 1 }));
  api.tabs.query.mockResolvedValue([
    { id: 1, lastAccessed: 10 },
    { id: 2, lastAccessed: 30 },
    { id: 3, active: true, lastAccessed: 40 },
  ]);
  await runCommand({ type: 'close', tabIds: [2, 3] }, {} as CommandDeps);
  expect(api.tabs.update).toHaveBeenCalledWith(1, { active: true });
  expect(api.tabs.remove).toHaveBeenCalledWith([2, 3]);
});

it('switches to the last selected tab before suspending the active tab', async () => {
  api.tabs.query.mockResolvedValue([
    { id: 1, lastAccessed: 20 },
    { id: 2, lastAccessed: 30 },
    { id: 3, active: true, lastAccessed: 40 },
  ]);
  const current = tab(3, { active: true });
  await runCommand({ type: 'discard', tabIds: [3] }, {
    tab: () => current,
  } as unknown as CommandDeps);
  expect(api.tabs.update).toHaveBeenCalledWith(2, { active: true });
  expect(api.tabs.discard).toHaveBeenCalledWith(3);
  expect(api.tabs.update.mock.invocationCallOrder[0]).toBeLessThan(
    api.tabs.discard.mock.invocationCallOrder[0] ?? 0,
  );
});

it('opens a new tab before suspending the only tab', async () => {
  api.tabs.query.mockResolvedValue([{ id: 3, active: true }]);
  await runCommand({ type: 'discard', tabIds: [3] }, {
    tab: () => tab(3, { active: true }),
  } as unknown as CommandDeps);
  expect(api.tabs.create).toHaveBeenCalledWith({ windowId: 1, active: true });
  expect(api.tabs.discard).toHaveBeenCalledWith(3);
});

it('keeps every selected tab out of the suspension fallback', async () => {
  api.tabs.query.mockResolvedValue([
    { id: 1, lastAccessed: 10 },
    { id: 2, lastAccessed: 30 },
    { id: 3, active: true, lastAccessed: 40 },
  ]);
  await runCommand({ type: 'discard', tabIds: [2, 3] }, {
    tab: (id: number) => tab(id, { active: id === 3 }),
  } as unknown as CommandDeps);
  expect(api.tabs.update).toHaveBeenCalledWith(1, { active: true });
  expect(api.tabs.discard.mock.calls).toEqual([[2], [3]]);
});

it('does not discard the current tab if switching away fails', async () => {
  api.tabs.query.mockResolvedValue([{ id: 1 }, { id: 3, active: true }]);
  api.tabs.update.mockRejectedValue(new Error('Tab closed'));
  await expect(
    runCommand({ type: 'discard', tabIds: [3] }, {
      tab: () => tab(3, { active: true }),
    } as unknown as CommandDeps),
  ).rejects.toThrow('Tab closed');
  expect(api.tabs.discard).not.toHaveBeenCalled();
});

it('opens the configured URL from the bottom new-tab button', async () => {
  api.tabs.query.mockResolvedValue([{ id: 1 }]);
  await runCommand({ type: 'newTab', windowId: 1, afterTabId: null }, {
    newTabUrl: async () => 'https://example.com/start',
  } as CommandDeps);
  expect(api.tabs.create).toHaveBeenCalledWith({
    windowId: 1,
    index: 1,
    url: 'https://example.com/start',
  });
});

it('uses the configured URL while preserving new-tab-below placement', async () => {
  api.tabs.get.mockResolvedValue({ windowId: 1, index: 2, groupId: -1 });
  api.tabs.create.mockResolvedValue({ id: 10 });
  await runCommand({ type: 'newTab', windowId: 1, afterTabId: 3 }, {
    newTabUrl: async () => 'https://example.com/start',
  } as CommandDeps);
  expect(api.tabs.create).toHaveBeenCalledWith({
    windowId: 1,
    index: 3,
    url: 'https://example.com/start',
  });
});
