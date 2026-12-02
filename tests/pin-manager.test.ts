import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALIVE_KEY,
  LATE_KEY,
  MOVING_KEY,
  PinManager,
  type PinManagerDeps,
} from '../src/background/pins/pin-manager';
import { ChangeSet, TabStore } from '../src/background/tab-store';
import {
  flattenItems,
  INCOGNITO_LAYOUTS_KEY,
  LAYOUTS_KEY,
  type LayoutStore,
  MAX_ITEMS,
  MAX_SETUPS,
  type PinItem,
  type WindowLayout,
} from '../src/shared/layout';
import type { WorkerMessage } from '../src/shared/protocol';
import type { TabInfo, WindowInfo } from '../src/shared/types';
import { tab } from './helpers';

/** In-memory chrome.storage area that records every write. */
function area(init: Record<string, unknown> = {}) {
  const data = new Map(Object.entries(structuredClone(init)));
  const sets: Record<string, unknown>[] = [];
  let gate: Promise<void> = Promise.resolve();
  return {
    data,
    sets,
    /** Holds every get until the returned function is called. */
    hold(): () => void {
      let release = () => {};
      gate = new Promise((r) => {
        release = r;
      });
      return release;
    },
    async get(key: string): Promise<Record<string, unknown>> {
      await gate;
      return data.has(key) ? { [key]: structuredClone(data.get(key)) } : {};
    },
    async set(items: Record<string, unknown>): Promise<void> {
      sets.push(structuredClone(items));
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    },
  };
}

const ID = (n: number) => `l${String(n).padStart(10, '0')}`;
const item = (id: string, url: string, tabId: number | null = null): PinItem => ({
  kind: 'item',
  id,
  homeUrl: url,
  lastUrl: url,
  title: id,
  tabId,
});
const layout = (n: number, items: PinItem[], o: Partial<WindowLayout> = {}): WindowLayout => ({
  id: ID(n),
  name: null,
  essentials: [],
  pinned: items,
  collapsed: [],
  incognito: false,
  lastUsed: n,
  ...o,
});
const stored = (layouts: WindowLayout[], bindings: LayoutStore['bindings'] = []): LayoutStore => ({
  v: 1,
  layouts,
  bindings,
});

const pinned = (id: number, windowId: number, url: string, o: Partial<TabInfo> = {}) =>
  tab(id, { windowId, url, title: `T${id}`, pinned: true, ...o });

function setup(opts: {
  windows: Record<number, TabInfo[]>;
  local?: Record<string, unknown>;
  session?: Record<string, unknown>;
  incognito?: number[];
  focused?: number;
  /** Overrides the window list derived from `windows` (e.g. [] for a failed query). */
  windowList?: WindowInfo[];
  /** Replaces the fake move, e.g. with one that always fails. */
  move?: (id: number, index: number) => Promise<void>;
}) {
  const store = new TabStore();
  store.apply(new ChangeSet(), new Map(Object.entries(opts.windows).map(([k, v]) => [+k, v])));
  const local = area(opts.local);
  const session = area(opts.session);
  const sent: { windowId: number | null; msg: WorkerMessage }[] = [];
  const notices: { windowId: number; text: string }[] = [];
  const moves: { id: number; index: number }[] = [];
  let windows: WindowInfo[] =
    opts.windowList ??
    Object.keys(opts.windows).map((k) => ({
      id: +k,
      incognito: opts.incognito?.includes(+k) ?? false,
      focused: +k === opts.focused,
    }));
  const deps: PinManagerDeps = {
    store,
    ready: Promise.resolve(),
    tabsApi: {
      // Applies the move to the store, as the flush following Chrome's onMoved would.
      move: async (id, p) => {
        moves.push({ id, index: p.index });
        if (opts.move) return opts.move(id, p.index);
        const t = store.get(id);
        if (!t) return;
        const tabs = store.snapshot(t.windowId).tabs.filter((x) => x.id !== id);
        tabs.splice(p.index, 0, t);
        resync(t.windowId, tabs);
      },
      create: async () => ({ id: 999 }),
      update: async () => {},
      discard: async () => {},
      remove: async () => {},
    },
    storage: { local, session },
    windows: () => windows,
    broadcast: (windowId, msg) => sent.push({ windowId, msg }),
    notice: (windowId, text) => notices.push({ windowId, text }),
  };
  /** Replaces a window's tabs in the store, as a flush would. */
  const resync = (windowId: number, tabs: TabInfo[]) => {
    const cs = new ChangeSet();
    cs.resync.add(windowId);
    return store.apply(cs, new Map([[windowId, tabs]]));
  };
  return {
    deps,
    store,
    local,
    session,
    sent,
    notices,
    moves,
    resync,
    setWindows: (w: WindowInfo[]) => {
      windows = w;
    },
  };
}

/** Lets queued work (load, flushes) and the 250 ms persist debounce run. */
const settle = () => vi.advanceTimersByTimeAsync(2000);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('PinManager loading', () => {
  it('syncs ordinary tabs in windows without pins and excludes incognito and extension pages', async () => {
    const t = setup({
      windows: {
        1: [
          tab(1, { windowId: 1, url: 'https://ordinary.test/' }),
          tab(2, { windowId: 1, url: 'chrome-extension://self/sidepanel.html' }),
        ],
        2: [tab(3, { windowId: 2, url: 'https://private.test/', incognito: true })],
      },
      incognito: [2],
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const workspaces = pins.syncWorkspaces();
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]?.window.tabs.map((t) => t.url)).toEqual(['https://ordinary.test/']);
    expect(JSON.stringify(workspaces)).not.toContain('private.test');
  });

  it('preserves window associations after an update clears session storage', async () => {
    // Identical URLs cannot distinguish these windows after their tab IDs are discarded.
    const a = layout(1, [], {
      name: 'Work',
      tabUrls: ['https://a.com/'],
      essentials: [item('ia', 'https://a.com/', 10)],
      pinned: [
        {
          kind: 'folder',
          id: 'fa',
          name: 'Work folder',
          icon: 'folder',
          collapsed: false,
          children: [],
        },
      ],
    });
    const b = layout(2, [item('ib', 'https://a.com/', 20)], {
      name: 'Home',
      tabUrls: ['https://a.com/'],
    });
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://a.com/', { title: 'ia' })],
        2: [pinned(20, 2, 'https://a.com/', { title: 'ib' })],
      },
      local: {
        [LAYOUTS_KEY]: stored(
          [a, b],
          [
            { windowId: 1, layoutId: a.id },
            { windowId: 2, layoutId: b.id },
          ],
        ),
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(pins.layoutOf(1)).toEqual(a);
    expect(pins.layoutOf(2)).toEqual(b);
    expect(pins.setups()).toEqual([]);
    expect(t.session.data.get(ALIVE_KEY)).toBe(true);
    expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).bindings).toEqual([
      { windowId: 1, layoutId: a.id },
      { windowId: 2, layoutId: b.id },
    ]);
  });

  it('does not trust reused IDs with different URLs after a browser restart', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/', 10)]);
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://unrelated.com/')],
        2: [pinned(20, 2, 'https://a.com/')],
      },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: saved.id }]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(pins.layoutOf(1).id).not.toBe(saved.id);
    expect(pins.layoutOf(2).id).toBe(saved.id);
    expect(flattenItems(pins.layoutOf(2))[0]?.tabId).toBe(20);
  });

  it('matches stored layouts to windows by URL after a browser restart', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')]);
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/'), tab(12)] },
      // Bindings from the previous session point at window ids that no longer mean anything.
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    const l = pins.layoutOf(7);
    expect(l.id).toBe(ID(1));
    expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 10],
      ['ib', 11],
    ]);
    expect(t.session.data.get(ALIVE_KEY)).toBe(true);
    const persisted = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(persisted.bindings).toEqual([{ windowId: 7, layoutId: ID(1) }]);
  });

  it('keeps stored bindings and skips matching when the worker merely woke up', async () => {
    const boundElsewhere = layout(1, [item('ix', 'https://x.com/', 10)]);
    const wouldMatch = layout(2, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')]);
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://x.com/')],
        2: [pinned(20, 2, 'https://a.com/'), pinned(21, 2, 'https://b.com/')],
      },
      local: {
        [LAYOUTS_KEY]: stored([boundElsewhere, wouldMatch], [{ windowId: 1, layoutId: ID(1) }]),
      },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(pins.layoutOf(1).id).toBe(ID(1));
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([10]);
    // No matching: window 2 gets a fresh layout and the stored one stays a setup.
    expect(pins.layoutOf(2).id).not.toBe(ID(2));
    expect(flattenItems(pins.layoutOf(2)).map((i) => i.tabId)).toEqual([20, 21]);
    expect(pins.setups().map((s) => s.id)).toEqual([ID(2)]);
  });

  it('does not adopt restored tabs as new items when a flush arrives before loading finishes', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')]);
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')] },
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    const release = t.local.hold();
    const pins = new PinManager(t.deps);
    const flushed = pins.afterFlush([7]);
    await vi.advanceTimersByTimeAsync(10);
    release();
    await flushed;
    await settle();

    const items = flattenItems(pins.layoutOf(7));
    expect(items.map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 10],
      ['ib', 11],
    ]);
  });
});

describe('PinManager window close', () => {
  it('deletes an empty layout', async () => {
    const t = setup({ windows: { 1: [tab(1)] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    const id = pins.layoutOf(1).id;
    pins.onWindowRemoved(1);
    await settle();

    expect(pins.setups()).toEqual([]);
    const persisted = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(persisted.layouts.map((l) => l.id)).not.toContain(id);
    expect(persisted.bindings).toEqual([]);
  });

  it('keeps a layout with items as a setup, all items dormant', async () => {
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/'), tab(11, { windowId: 1 })] },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const id = pins.layoutOf(1).id;
    t.sent.length = 0;
    pins.onWindowRemoved(1);
    await settle();

    const setups = pins.setups();
    expect(setups).toHaveLength(1);
    expect(setups[0]).toMatchObject({ id, itemCount: 1, folderCount: 0 });
    const persisted = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(flattenItems(persisted.layouts[0] as WindowLayout).map((i) => i.tabId)).toEqual([null]);
    expect(t.sent.some(({ msg }) => msg.type === 'setups')).toBe(true);
  });

  it('evicts the least recently used setup past the cap and says so', async () => {
    const setups = Array.from({ length: MAX_SETUPS }, (_, k) =>
      layout(k + 1, [item(`i${k}`, `https://s${k}.com/`)], { name: `Setup ${k + 1}` }),
    );
    const mine = layout(100, [item('mine', 'https://a.com/', 10)], { lastUsed: 1e12 });
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/')], 2: [tab(20, { windowId: 2 })] },
      focused: 2,
      local: { [LAYOUTS_KEY]: stored([...setups, mine], [{ windowId: 1, layoutId: ID(100) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(pins.setups()).toHaveLength(MAX_SETUPS);

    pins.onWindowRemoved(1);
    await settle();

    const ids = pins.setups().map((s) => s.id);
    expect(ids).toHaveLength(MAX_SETUPS);
    expect(ids).toContain(ID(100));
    expect(ids).not.toContain(ID(1));
    expect(t.notices).toEqual([{ windowId: 2, text: 'Removed the oldest saved setup “Setup 1”' }]);
  });
});

describe('PinManager persistence', () => {
  it('writes incognito layouts to session storage only', async () => {
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://a.com/')],
        3: [pinned(30, 3, 'https://secret.com/', { incognito: true })],
      },
      incognito: [3],
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    const secret = pins.layoutOf(3);
    expect(secret.incognito).toBe(true);
    const sess = t.session.data.get(INCOGNITO_LAYOUTS_KEY) as LayoutStore;
    expect(sess.layouts.map((l) => l.id)).toEqual([secret.id]);
    expect(sess.bindings).toEqual([{ windowId: 3, layoutId: secret.id }]);
    expect(t.local.sets.length).toBeGreaterThan(0);
    for (const write of t.local.sets) {
      const text = JSON.stringify(write);
      expect(text).not.toContain(secret.id);
      expect(text).not.toContain('secret.com');
    }

    // Closing an incognito window deletes its layout instead of keeping a setup.
    pins.onWindowRemoved(3);
    await settle();
    expect(pins.setups()).toEqual([]);
    expect((t.session.data.get(INCOGNITO_LAYOUTS_KEY) as LayoutStore).layouts).toEqual([]);
  });

  it('debounces writes: three mutations, one write', async () => {
    const t = setup({ windows: { 1: [tab(1)] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    pins.layoutOf(1);
    await settle();
    const before = t.local.sets.length;

    const rename = (name: string) => (l: WindowLayout) => ({ ...l, name });
    await Promise.all([
      pins.mutate(1, rename('a')),
      pins.mutate(1, rename('b')),
      pins.mutate(1, rename('c')),
    ]);
    await settle();

    expect(t.local.sets.length - before).toBe(1);
    expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts[0]?.name).toBe('c');
  });
});

describe('PinManager reconciling', () => {
  it('moves the item along when a pinned tab is dragged to another window', async () => {
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://a.com/'), pinned(11, 1, 'https://b.com/')],
        2: [pinned(20, 2, 'https://c.com/')],
      },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const moved = flattenItems(pins.layoutOf(1)).find((i) => i.tabId === 10) as PinItem;

    t.resync(1, [pinned(11, 1, 'https://b.com/')]);
    t.resync(2, [pinned(20, 2, 'https://c.com/'), pinned(10, 2, 'https://a.com/')]);
    await pins.afterFlush([2]);
    await settle();

    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([11]);
    const target = flattenItems(pins.layoutOf(2));
    expect(target.map((i) => i.tabId)).toEqual([20, 10]);
    expect(target[1]?.id).toBe(moved.id);
    expect(t.sent.some(({ msg }) => msg.type === 'layout' && msg.windowId === 2)).toBe(true);
  });

  it('applies a panel edit to Chrome instead of adopting the old Chrome order', async () => {
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/'), pinned(11, 1, 'https://b.com/')] },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await pins.mutate(1, (l) => ({ ...l, pinned: [...l.pinned].reverse() }));
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([11, 10]);
    await pins.afterFlush([1]);
    await settle();
    expect(t.moves).toEqual([{ id: 10, index: 1 }]);
    expect(t.store.order(1)).toEqual([11, 10]);
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([11, 10]);
  });
});

describe('PinManager fix round 1', () => {
  const order = (pins: PinManager, w: number) => flattenItems(pins.layoutOf(w)).map((i) => i.tabId);

  it('F1: failing moves are retried guarded, then dropped without adopting Chrome order', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const abc = () => [
      pinned(10, 1, 'https://a.com/'),
      pinned(11, 1, 'https://b.com/'),
      pinned(12, 1, 'https://c.com/'),
    ];
    const t = setup({
      windows: { 1: abc() },
      session: { [ALIVE_KEY]: true },
      move: async () => {
        throw new Error('Tabs cannot be edited right now');
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await pins.mutate(1, (l) => ({ ...l, pinned: [...l.pinned].reverse() }));
    await vi.advanceTimersByTimeAsync(10_000);
    // Two moves per batch: the first batch plus three retries, then the manager gives up.
    expect(t.moves).toHaveLength(8);
    expect(order(pins, 1)).toEqual([12, 11, 10]);

    // A later unrelated flush must not adopt Chrome's unchanged (old) order either.
    await pins.afterFlush([1]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(order(pins, 1)).toEqual([12, 11, 10]);
    expect(t.moves).toHaveLength(8);

    // A real reorder in Chrome's strip is still adopted.
    const [a, b, c] = abc() as [TabInfo, TabInfo, TabInfo];
    t.resync(1, [b, a, c]);
    await pins.afterFlush([1]);
    await settle();
    expect(order(pins, 1)).toEqual([11, 10, 12]);
  });

  it('F2: a wake with moves outstanding pushes the stored layout to Chrome', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/', 10), item('ib', 'https://b.com/', 11)]);
    const t = setup({
      // Half-moved: Chrome shows b before a, the layout says a before b.
      windows: { 1: [pinned(11, 1, 'https://b.com/'), pinned(10, 1, 'https://a.com/')] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true, [MOVING_KEY]: [1] },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(order(pins, 1)).toEqual([10, 11]);
    expect(t.moves.length).toBeGreaterThan(0);
    expect(t.store.order(1)).toEqual([10, 11]);
    // The marker is cleared once the moves are done.
    await pins.afterFlush([1]);
    await settle();
    expect(t.session.data.get(MOVING_KEY)).toEqual([]);
  });

  it('F3: a failed load never overwrites the saved layouts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/')] },
      session: { [ALIVE_KEY]: true },
    });
    t.local.get = async () => {
      throw new Error('storage unavailable');
    };
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    await pins.mutate(1, (l) => ({ ...l, name: 'x' }));
    pins.onWindowRemoved(1);
    await settle();

    expect(t.local.sets).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  it('F4: a window of unknown incognito status never reaches storage.local', async () => {
    const t = setup({ windows: { 1: [tab(1)] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    // Window 5 is not in windows() yet and has no tabs in the store.
    const l = pins.layoutOf(5);
    t.resync(5, [pinned(50, 5, 'https://secret.com/', { incognito: true })]);
    await pins.afterFlush([5]);
    await settle();

    expect(order(pins, 5)).toEqual([50]);
    for (const write of t.local.sets) {
      const text = JSON.stringify(write);
      expect(text).not.toContain(l.id);
      expect(text).not.toContain('secret.com');
    }
    expect(JSON.stringify(t.session.data.get(INCOGNITO_LAYOUTS_KEY))).toContain('secret.com');
  });

  it('F5: restart matching waits until the window list is known', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')]);
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')] },
      windowList: [],
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await pins.afterFlush([7]);
    await settle();
    expect(t.session.data.get(ALIVE_KEY)).toBeUndefined();

    t.setWindows([{ id: 7, incognito: false, focused: true }]);
    await pins.afterFlush([7]);
    await settle();
    const l = pins.layoutOf(7);
    expect(l.id).toBe(ID(1));
    expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 10],
      ['ib', 11],
    ]);
    expect(t.session.data.get(ALIVE_KEY)).toBe(true);
  });

  it('F6: a transfer into a full layout keeps the item (dormant) in its source', async () => {
    const full = layout(
      2,
      Array.from({ length: MAX_ITEMS }, (_, k) => item(`f${k}`, `https://f${k}.com/`)),
    );
    const src = layout(1, [item('ia', 'https://a.com/', 10)]);
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/')], 2: [tab(20, { windowId: 2 })] },
      local: {
        [LAYOUTS_KEY]: stored(
          [src, full],
          [
            { windowId: 1, layoutId: ID(1) },
            { windowId: 2, layoutId: ID(2) },
          ],
        ),
      },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    t.resync(1, []);
    t.resync(2, [pinned(10, 2, 'https://a.com/'), tab(20, { windowId: 2 })]);
    await pins.afterFlush([1, 2]);
    await settle();

    expect(flattenItems(pins.layoutOf(1)).map((i) => [i.id, i.tabId])).toEqual([['ia', null]]);
    expect(flattenItems(pins.layoutOf(2))).toHaveLength(MAX_ITEMS);
  });
});

describe('PinManager restoreLayout', () => {
  const rItem = (tabId: number, url: string) => ({
    kind: 'item' as const,
    tabId,
    url,
    title: `T${tabId}`,
  });

  it('binds restored tabs to fresh items, appended after the existing layout', async () => {
    const existing = layout(1, [item('ia', 'https://a.com/', 10)]);
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/')] },
      local: { [LAYOUTS_KEY]: stored([existing], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await pins.restoreLayout(async (report) => {
      // Chrome has the tabs by the time the flush below reaches the manager.
      t.resync(1, [
        pinned(10, 1, 'https://a.com/'),
        pinned(20, 1, 'https://e.com/'),
        pinned(21, 1, 'https://f.com/'),
        pinned(22, 1, 'https://g.com/'),
      ]);
      report({
        windowId: 1,
        essentials: [rItem(20, 'https://e.com/')],
        pinned: [
          {
            kind: 'folder',
            name: 'Work',
            icon: 'code',
            collapsed: true,
            children: [rItem(21, 'https://f.com/'), rItem(99, 'https://gone.com/')],
          },
          rItem(22, 'https://g.com/'),
        ],
      });
    });
    await pins.afterFlush([1]);
    await settle();

    const l = pins.layoutOf(1);
    expect(l.essentials.map((i) => [i.tabId, i.homeUrl])).toEqual([[20, 'https://e.com/']]);
    expect(l.pinned.map((n) => n.kind)).toEqual(['item', 'folder', 'item']);
    const f = l.pinned[1];
    expect(f?.kind === 'folder' && [f.name, f.icon, f.collapsed]).toEqual(['Work', 'code', true]);
    // Each restored tab has exactly one item: none was adopted as a plain extra.
    expect(
      flattenItems(l)
        .map((i) => i.tabId)
        .sort(),
    ).toEqual([10, 20, 21, 22, 99].sort());
  });

  it('stops creating items at MAX_ITEMS; the rest stay plain tabs', async () => {
    const full = layout(
      1,
      Array.from({ length: MAX_ITEMS - 1 }, (_, i) => item(`i${i}`, `https://x${i}.com/`)),
    );
    const t = setup({
      windows: { 1: [pinned(20, 1, 'https://e.com/'), pinned(21, 1, 'https://f.com/')] },
      local: { [LAYOUTS_KEY]: stored([full], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await pins.restoreLayout(async (report) => {
      report({
        windowId: 1,
        essentials: [rItem(20, 'https://e.com/')],
        pinned: [rItem(21, 'https://f.com/')],
      });
    });
    await settle();
    const items = flattenItems(pins.layoutOf(1));
    expect(items.length).toBeLessThanOrEqual(MAX_ITEMS);
    expect(items.some((i) => i.tabId === 20)).toBe(true);
    expect(items.some((i) => i.tabId === 21)).toBe(false);
  });

  it('binds the tabs created so far when the run throws, then rethrows', async () => {
    const t = setup({
      windows: { 1: [] },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await expect(
      pins.restoreLayout(async (report) => {
        t.resync(1, [pinned(20, 1, 'https://e.com/'), pinned(21, 1, 'https://f.com/')]);
        report({
          windowId: 1,
          essentials: [rItem(20, 'https://e.com/')],
          pinned: [rItem(21, 'https://f.com/')],
        });
        throw new Error('tabs.create failed');
      }),
    ).rejects.toThrow('tabs.create failed');
    await pins.afterFlush([1]);
    await settle();
    const l = pins.layoutOf(1);
    expect(l.essentials.map((i) => i.tabId)).toEqual([20]);
    expect(l.pinned.map((n) => n.kind === 'item' && n.tabId)).toEqual([21]);
  });

  it('does nothing when the run reports no layout or the window closed', async () => {
    const t = setup({ windows: { 1: [] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await pins.restoreLayout(async () => {});
    pins.onWindowRemoved(1);
    await pins.restoreLayout(async (report) => {
      report({ windowId: 1, essentials: [rItem(5, 'https://a.com/')], pinned: [] });
    });
    expect(flattenItems(pins.layoutOf(2))).toEqual([]);
  });
});

describe('PinManager worker wake (round trip through storage)', () => {
  it('keeps items whose tabs navigated to extension or unstorable URLs', async () => {
    const saved = layout(1, [item('ib', 'https://b.com/', 11)], {
      essentials: [item('ia', 'https://a.com/', 10)],
    });
    const dormant = item('ic', 'https://c.com/');
    saved.pinned.push(dormant);
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/'), pinned(11, 1, 'https://b.com/')] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    const suspended = 'chrome-extension://abcdef/suspended.html#uri=https://a.com/';
    t.resync(1, [
      pinned(10, 1, suspended, { title: 'Suspended' }),
      pinned(11, 1, 'view-source:https://b.com/', { title: 'Source' }),
    ]);
    await pins.afterFlush([1]);
    await settle();

    // A new worker over the same storage, as after a ~30 s idle suspension.
    const woken = new PinManager(t.deps);
    await woken.loaded;
    await settle();

    const l = woken.layoutOf(1);
    expect(l.id).toBe(ID(1));
    expect(l.essentials.map((i) => [i.id, i.tabId, i.homeUrl, i.lastUrl])).toEqual([
      ['ia', 10, 'https://a.com/', suspended],
    ]);
    expect(flattenItems(l).map((i) => [i.id, i.tabId, i.lastUrl, i.title])).toEqual([
      ['ia', 10, suspended, 'Suspended'],
      ['ib', 11, 'https://b.com/', 'Source'],
      ['ic', null, 'https://c.com/', 'ic'],
    ]);
  });

  it('pins a tab on an unstorable URL without giving it an item', async () => {
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/'), tab(12, { windowId: 1, url: 'blob:x' })] },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const src = t.store.get(12) as TabInfo;

    const todo = await pins.pinInto(1, { zone: 'essentials', index: 0 }, [src], []);
    expect(todo).toEqual([12]);
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([10]);
  });

  it('restores a session tab on an unstorable URL as a plain tab, without an item', async () => {
    const t = setup({ windows: { 1: [tab(1, { windowId: 1 })] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await pins.restoreLayout(async (report) => {
      t.resync(1, [pinned(20, 1, 'ftp://f.com/'), pinned(21, 1, 'https://g.com/')]);
      report({
        windowId: 1,
        essentials: [{ kind: 'item', tabId: 20, url: 'ftp://f.com/', title: 'F' }],
        pinned: [{ kind: 'item', tabId: 21, url: 'https://g.com/', title: 'G' }],
      });
    });
    await pins.afterFlush([1]);
    await settle();

    expect(flattenItems(pins.layoutOf(1)).map((i) => [i.tabId, i.homeUrl])).toEqual([
      [21, 'https://g.com/'],
    ]);
  });
});

describe('PinManager late-restored windows', () => {
  const work = () =>
    layout(1, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')], { lastUsed: 5 });
  const play = () =>
    layout(2, [item('id', 'https://d.com/')], {
      essentials: [item('ic', 'https://c.com/')],
      lastUsed: 4,
    });

  /** Cold start with window 7 restored first. */
  async function coldStart() {
    vi.setSystemTime(1_000_000);
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')] },
      local: { [LAYOUTS_KEY]: stored([work(), play()]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(pins.layoutOf(7).id).toBe(ID(1));
    expect(pins.setups().map((s) => s.id)).toEqual([ID(2)]);
    /** Chrome restores window 8 now. */
    const restore8 = async () => {
      t.setWindows([
        { id: 7, incognito: false, focused: false },
        { id: 8, incognito: false, focused: true },
      ]);
      t.resync(8, [pinned(20, 8, 'https://c.com/'), pinned(21, 8, 'https://d.com/'), tab(22)]);
      await pins.afterFlush([8]);
      await settle();
    };
    return { t, pins, restore8, advance: (ms: number) => vi.setSystemTime(Date.now() + ms) };
  }

  it('re-attaches the setup to a window restored within the grace period', async () => {
    const { pins, restore8, advance } = await coldStart();
    advance(30_000);
    await restore8();

    const l = pins.layoutOf(8);
    expect(l.id).toBe(ID(2));
    expect(l.essentials.map((i) => [i.id, i.tabId])).toEqual([['ic', 20]]);
    expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
      ['ic', 20],
      ['id', 21],
    ]);
    expect(pins.setups()).toEqual([]);
  });

  it('adopts a window restored after the grace period as plain pinned tabs', async () => {
    const { pins, restore8, advance } = await coldStart();
    advance(61_000);
    await restore8();

    const l = pins.layoutOf(8);
    expect(l.id).not.toBe(ID(2));
    expect(l.essentials).toEqual([]);
    expect(flattenItems(l).map((i) => i.tabId)).toEqual([20, 21]);
    expect(pins.setups().map((s) => s.id)).toEqual([ID(2)]);
  });

  it('waits for a late window’s pinned tabs to settle before matching it', async () => {
    // Both setups have the mail tab; the newer one would win on that tab alone.
    const mailWork = layout(
      1,
      [item('m1', 'https://mail.com/'), item('x', 'https://x.com/'), item('y', 'https://y.com/')],
      { lastUsed: 10 },
    );
    const mailHome = layout(
      2,
      [item('m2', 'https://mail.com/'), item('b', 'https://b.com/'), item('c', 'https://c.com/')],
      { lastUsed: 5 },
    );
    const t = setup({
      windows: { 7: [tab(1, { windowId: 7 })] },
      local: { [LAYOUTS_KEY]: stored([mailWork, mailHome]) },
    });
    vi.setSystemTime(1_000_000);
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    // Chrome restores window 8 one pinned tab at a time.
    t.setWindows([
      { id: 7, incognito: false, focused: false },
      { id: 8, incognito: false, focused: true },
    ]);
    t.resync(8, [pinned(20, 8, 'https://mail.com/')]);
    await pins.afterFlush([8]);
    await vi.advanceTimersByTimeAsync(500);
    t.resync(8, [
      pinned(20, 8, 'https://mail.com/'),
      pinned(21, 8, 'https://b.com/'),
      pinned(22, 8, 'https://c.com/'),
    ]);
    await pins.afterFlush([8]);
    await settle();

    const l = pins.layoutOf(8);
    expect(l.id).toBe(ID(2));
    expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
      ['m2', 20],
      ['b', 21],
      ['c', 22],
    ]);
    expect(pins.setups().map((x) => x.id)).toEqual([ID(1)]);
  });

  it('a window still waiting when the grace period ends is adopted, not left out', async () => {
    const { t, pins, advance } = await coldStart();
    advance(59_500);
    t.setWindows([
      { id: 7, incognito: false, focused: false },
      { id: 8, incognito: false, focused: true },
    ]);
    t.resync(8, [pinned(20, 8, 'https://zzz.com/')]);
    await pins.afterFlush([8]);
    advance(2_000);
    await settle();
    expect(flattenItems(pins.layoutOf(8)).map((i) => i.tabId)).toEqual([20]);
    expect(pins.setups().map((x) => x.id)).toEqual([ID(2)]);
  });

  it('keeps a user-named layout when a waiting late window finishes settling', async () => {
    const { t, pins, advance } = await coldStart();
    advance(30_000);
    t.setWindows([
      { id: 7, incognito: false, focused: false },
      { id: 8, incognito: false, focused: true },
    ]);
    t.resync(8, [pinned(20, 8, 'https://c.com/'), pinned(21, 8, 'https://d.com/')]);
    await pins.afterFlush([8]);
    const waiting = pins.layoutOf(8);
    expect(flattenItems(waiting)).toEqual([]);

    await pins.mutate(8, (l) => ({ ...l, name: 'Mine' }));
    advance(2_000);
    await settle();

    const named = pins.layoutOf(8);
    expect(named.name).toBe('Mine');
    expect(named.id).toBe(waiting.id);
    expect(named.essentials).toEqual([]);
    expect(flattenItems(named).map((i) => i.tabId)).toEqual([20, 21]);
    expect(pins.setups()).toMatchObject([{ id: ID(2), itemCount: 2 }]);
  });

  it('keeps the grace period across a worker restart', async () => {
    const { t, advance } = await coldStart();
    advance(20_000);
    // The worker is suspended and wakes again in the same browser session.
    const again = new PinManager(t.deps);
    await again.loaded;
    await settle();
    advance(10_000);
    t.setWindows([
      { id: 7, incognito: false, focused: false },
      { id: 8, incognito: false, focused: true },
    ]);
    t.resync(8, [pinned(20, 8, 'https://c.com/'), pinned(21, 8, 'https://d.com/')]);
    await again.afterFlush([8]);
    await settle();
    expect(again.layoutOf(8).id).toBe(ID(2));
    expect(again.setups()).toEqual([]);
  });

  it('a worker restart after the grace period does not revive it', async () => {
    const { t, advance } = await coldStart();
    advance(61_000);
    const again = new PinManager(t.deps);
    await again.loaded;
    await settle();
    t.setWindows([
      { id: 7, incognito: false, focused: false },
      { id: 8, incognito: false, focused: true },
    ]);
    t.resync(8, [pinned(20, 8, 'https://c.com/'), pinned(21, 8, 'https://d.com/')]);
    await again.afterFlush([8]);
    await settle();
    expect(again.layoutOf(8).id).not.toBe(ID(2));
    expect(again.setups().map((x) => x.id)).toEqual([ID(2)]);
  });

  it('binds a matched window’s dormant item to its tab arriving late', async () => {
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/')] },
      local: { [LAYOUTS_KEY]: stored([work()]) },
    });
    vi.setSystemTime(1_000_000);
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(flattenItems(pins.layoutOf(7)).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 10],
      ['ib', null],
    ]);

    await vi.advanceTimersByTimeAsync(10_000);
    // Same site, different page: paired by origin.
    t.resync(7, [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/later')]);
    await pins.afterFlush([7]);
    await settle();

    expect(flattenItems(pins.layoutOf(7)).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 10],
      ['ib', 11],
    ]);
  });

  it('publishes and saves a late pairing even when nothing else changed', async () => {
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/')] },
      local: { [LAYOUTS_KEY]: stored([work()]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.sent.length = 0;

    t.resync(7, [
      pinned(10, 7, 'https://a.com/'),
      pinned(11, 7, 'https://b.com/', { title: 'ib' }),
    ]);
    await pins.afterFlush([7]);
    await settle();

    const sent = t.sent.filter(({ msg }) => msg.type === 'layout');
    const last = sent.at(-1)?.msg;
    expect(last?.type === 'layout' && flattenItems(last.layout).map((i) => i.tabId)).toEqual([
      10, 11,
    ]);
    const saved = (t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts[0] as WindowLayout;
    expect(flattenItems(saved).map((i) => i.tabId)).toEqual([10, 11]);
  });
});

describe('PinManager after giving up on moves', () => {
  const order = (pins: PinManager, w: number) => flattenItems(pins.layoutOf(w)).map((i) => i.tabId);
  const abc = () => [
    pinned(10, 1, 'https://a.com/'),
    pinned(11, 1, 'https://b.com/'),
    pinned(12, 1, 'https://c.com/'),
  ];
  /** Chrome refuses every move; the layout is reversed, so the manager gives up. */
  async function gaveUp() {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const t = setup({
      windows: { 1: abc() },
      session: { [ALIVE_KEY]: true },
      move: async () => {
        throw new Error('Tabs cannot be edited right now');
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    await pins.mutate(1, (l) => ({ ...l, pinned: [...l.pinned].reverse() }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.moves).toHaveLength(8);
    return { t, pins };
  }

  it('pinning another tab keeps the layout order and tries the moves again', async () => {
    const { t, pins } = await gaveUp();
    // Chrome's old order is untouched; a newly pinned tab joins at the end.
    t.resync(1, [...abc(), pinned(13, 1, 'https://d.com/')]);
    await pins.afterFlush([1]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(order(pins, 1)).toEqual([12, 11, 10, 13]);
    // A fresh attempt at putting Chrome in layout order (still refused here).
    expect(t.moves.length).toBeGreaterThan(8);
  });

  it('unpinning a tab keeps the layout order of the rest', async () => {
    const { t, pins } = await gaveUp();
    const [a, , c] = abc() as [TabInfo, TabInfo, TabInfo];
    t.resync(1, [a, c, tab(11, { windowId: 1 })]);
    await pins.afterFlush([1]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(order(pins, 1)).toEqual([12, 10]);
  });

  it('a real reorder in Chrome together with a new pinned tab is still adopted', async () => {
    const { t, pins } = await gaveUp();
    const [a, b, c] = abc() as [TabInfo, TabInfo, TabInfo];
    t.resync(1, [b, a, c, pinned(13, 1, 'https://d.com/')]);
    await pins.afterFlush([1]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(order(pins, 1)).toEqual([11, 10, 12, 13]);
  });
});

describe('PinManager when Chrome replaces a tab id', () => {
  // Chrome can give a tab a new id when it discards it (tabs.onReplaced).
  it('keeps the Essential on the same item, with the new id', async () => {
    const saved = layout(1, [item('ib', 'https://b.com/', 11)], {
      essentials: [item('ia', 'https://a.com/', 10)],
    });
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/'), pinned(11, 1, 'https://b.com/'), tab(12)] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    pins.onReplaced(20, 10);
    t.resync(1, [
      pinned(20, 1, 'https://a.com/', { discarded: true }),
      pinned(11, 1, 'https://b.com/'),
      tab(12),
    ]);
    await pins.afterFlush([1]);
    await settle();

    const l = pins.layoutOf(1);
    expect(l.essentials.map((i) => [i.id, i.tabId])).toEqual([['ia', 20]]);
    expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 20],
      ['ib', 11],
    ]);
    expect(t.moves).toEqual([]);
  });
});

describe('PinManager final review fixes', () => {
  it('drops a second binding to a layout that is already bound to another window', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/', 10)]);
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/')], 2: [pinned(20, 2, 'https://b.com/')] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
      // Corrupt: the session area holds a normal copy of the layout (ignored there), and
      // its binding names that id for window 2.
      session: {
        [ALIVE_KEY]: true,
        [INCOGNITO_LAYOUTS_KEY]: stored([saved], [{ windowId: 2, layoutId: ID(1) }]),
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(pins.layoutOf(1).id).toBe(ID(1));
    expect(pins.layoutOf(2).id).not.toBe(ID(1));
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([10]);
    expect(flattenItems(pins.layoutOf(2)).map((i) => i.tabId)).toEqual([20]);
  });

  it('a give-up recorded while the window showed no pinned tabs ends when they return', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const abc = () => [
      pinned(10, 1, 'https://a.com/'),
      pinned(11, 1, 'https://b.com/'),
      pinned(12, 1, 'https://c.com/'),
    ];
    const t = setup({
      windows: { 1: abc() },
      session: { [ALIVE_KEY]: true },
      move: async () => {
        throw new Error('Tabs cannot be edited right now');
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await pins.mutate(1, (l) => ({ ...l, pinned: [...l.pinned].reverse() }));
    await vi.advanceTimersByTimeAsync(3500);
    // The store is briefly empty (no flush yet) when the last retry gives up.
    t.resync(1, []);
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.moves).toHaveLength(8);

    const [a, b, c] = abc() as [TabInfo, TabInfo, TabInfo];
    t.resync(1, [b, a, c]);
    await pins.afterFlush([1]);
    await settle();
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([11, 10, 12]);
  });
});

describe('named windows without pinned tabs', () => {
  it('saves a name and URL evidence, then recovers them with new window and tab ids', async () => {
    const t = setup({ windows: { 1: [tab(1, { url: 'https://work.test/' })] } });
    const first = new PinManager(t.deps);
    await first.loaded;
    await first.mutate(1, (l) => ({ ...l, name: 'Work' }));
    await settle();
    const saved = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(saved.layouts[0]?.tabUrls).toEqual(['https://work.test/']);
    const restored = setup({
      windows: { 7: [tab(70, { windowId: 7, url: 'https://work.test/' })] },
      local: { [LAYOUTS_KEY]: saved },
    });
    const second = new PinManager(restored.deps);
    await second.loaded;
    await settle();
    expect(second.layoutOf(7).name).toBe('Work');
    expect(second.layoutOf(7).id).toBe(first.layoutOf(1).id);
  });

  it('updates evidence after navigation and retains it while a closing window empties', async () => {
    const t = setup({ windows: { 1: [tab(1, { url: 'https://old.test/' })] } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await pins.mutate(1, (l) => ({ ...l, name: 'Work' }));
    t.resync(1, [tab(1, { url: 'https://new.test/' })]);
    await pins.afterFlush([1]);
    t.resync(1, []);
    await pins.afterFlush([1]);
    await settle();
    expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts[0]?.tabUrls).toEqual([
      'https://new.test/',
    ]);
  });

  it('retries a late window whose tab URLs arrive after the first match attempt', async () => {
    // Chrome restores a tab as about:blank and fills in its URL seconds later.
    const saved = layout(1, [], {
      name: 'Work',
      tabUrls: ['https://work.test/', 'https://docs.test/'],
    });
    const t = setup({
      windows: { 2: [tab(20, { windowId: 2, url: 'chrome://newtab/' })] },
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.setWindows([
      { id: 2, focused: false, incognito: false },
      { id: 7, focused: true, incognito: false },
    ]);
    t.resync(7, [
      tab(70, { windowId: 7, url: 'https://work.test/' }),
      tab(71, { windowId: 7, url: 'about:blank' }),
    ]);
    await pins.afterFlush([7]);
    await settle();
    expect(pins.layoutOf(7).name).toBeNull();
    t.resync(7, [
      tab(70, { windowId: 7, url: 'https://work.test/' }),
      tab(71, { windowId: 7, url: 'https://docs.test/' }),
    ]);
    await pins.afterFlush([7]);
    await settle();
    expect(pins.layoutOf(7).name).toBe('Work');
  });

  it('matches a late restored window without pinned tabs', async () => {
    const saved = layout(1, [], { name: 'Work', tabUrls: ['https://work.test/'] });
    const t = setup({
      windows: { 2: [tab(20, { windowId: 2, url: 'chrome://newtab/' })] },
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.setWindows([
      { id: 2, focused: false, incognito: false },
      { id: 7, focused: true, incognito: false },
    ]);
    t.resync(7, [tab(70, { windowId: 7, url: 'https://work.test/' })]);
    await pins.afterFlush([7]);
    await settle();
    expect(pins.layoutOf(7).name).toBe('Work');
  });

  it.each([
    ['settles', 0],
    ['never settles', 6000],
  ])('names a late window that %s by its own tabs when its pins were copied', async (_, waited) => {
    const pins17 = Array.from({ length: 17 }, (_, i) => `https://pin.example.test/${i}`);
    const own = ['https://home.example.test/a', 'https://home.example.test/b'];
    const named = (n: number, name: string, p: string[], urls: string[], lastUsed: number) =>
      layout(
        n,
        p.map((url, i) => item(`${name}${i}`, url)),
        { name, tabUrls: [...p, ...urls], lastUsed },
      );
    const other = ['https://work.example.test/a', 'https://work.example.test/b'];
    const copies = (windowId: number, urls: string[]) => [
      ...pins17.map((url, i) => pinned(windowId * 100 + i, windowId, url)),
      ...urls.map((url, i) => tab(windowId * 100 + 50 + i, { windowId, url })),
    ];
    const t = setup({
      windows: { 2: copies(2, other) },
      local: {
        [LAYOUTS_KEY]: stored([
          named(1, 'Work', pins17.slice(0, 11), other, 1),
          named(2, 'Home', pins17.slice(11), own, 1),
          named(3, 'Stale', pins17.slice(0, 9), ['https://old.example.test/'], 9),
        ]),
      },
    });
    vi.setSystemTime(1_000_000);
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(pins.layoutOf(2).name).toBe('Work');

    t.setWindows([
      { id: 2, focused: false, incognito: false },
      { id: 7, focused: true, incognito: false },
    ]);
    t.resync(7, copies(7, own));
    await pins.afterFlush([7]);
    if (waited) {
      vi.setSystemTime(Date.now() + waited);
      await pins.afterFlush([7]);
    }
    await settle();
    expect(pins.layoutOf(7).name).toBe('Home');
  });

  it.each([[7], [7, 8]].map((batch) => ({ batch })))(
    'keeps indistinguishable late windows unnamed when flushing $batch at timeout',
    async ({ batch }) => {
      const mail = 'https://mail.test/';
      const pinUrls = [mail, 'https://chat.test/', 'https://calendar.test/', 'https://files.test/'];
      const docs = ['https://docs.test/a', 'https://docs.test/b'];
      const saved = layout(1, [item('mail', mail)], {
        name: 'Work',
        tabUrls: [mail, ...docs],
      });
      const t = setup({
        windows: { 2: [tab(20, { windowId: 2, url: 'chrome://newtab/' })] },
        local: { [LAYOUTS_KEY]: stored([saved]) },
      });
      vi.setSystemTime(1_000_000);
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();

      t.setWindows([2, 7, 8].map((id) => ({ id, focused: false, incognito: false })));
      for (const id of [7, 8]) {
        t.resync(id, [
          ...pinUrls.map((url, i) => pinned(id * 100 + i, id, url)),
          ...docs.map((url, i) => tab(id * 100 + 10 + i, { windowId: id, url })),
        ]);
      }
      await pins.afterFlush([7, 8]);
      vi.setSystemTime(Date.now() + 6000);
      await pins.afterFlush(batch);
      expect(pins.layoutOf(7).name).toBeNull();
      expect(pins.layoutOf(8).name).toBeNull();
      expect(flattenItems(pins.layoutOf(7))).toHaveLength(pinUrls.length);
      expect(flattenItems(pins.layoutOf(8))).toHaveLength(batch.includes(8) ? pinUrls.length : 0);

      await vi.advanceTimersByTimeAsync(6000);
      expect(pins.layoutOf(7).name).toBeNull();
      expect(pins.layoutOf(8).name).toBeNull();
      expect(pins.setups().map((setup) => setup.id)).toContain(saved.id);
    },
  );
});

describe('late startup restore across worker wakes and settle retries', () => {
  const epoch = 1_000_000;
  const mail = 'https://fixture.test/mail';
  const chat = 'https://fixture.test/chat';
  const pinUrls = [mail, chat, 'https://fixture.test/calendar', 'https://fixture.test/files'];
  const docs = ['https://fixture.test/docs-a', 'https://fixture.test/docs-b'];
  const saved = layout(1, [], {
    name: 'Work',
    tabUrls: [mail, chat, ...docs],
    pinned: [
      {
        kind: 'folder',
        id: 'saved-folder',
        name: 'Saved folder',
        icon: 'folder',
        collapsed: false,
        children: [item('saved-mail', mail)],
      },
    ],
  });
  const windowInfo = (id: number) => ({ id, focused: false, incognito: false });
  // Fragment changes reset the quiet timer without changing the matcher's URL evidence.
  const evidence = (id: number, revision = 0, distinct = false) => [
    ...pinUrls.map((url, i) => pinned(id * 100 + i, id, url)),
    ...docs.map((url, i) =>
      tab(id * 100 + 10 + i, {
        windowId: id,
        url: `${url}${distinct ? '-distinct' : ''}#${revision}`,
      }),
    ),
  ];
  const adopted = (pins: PinManager, id: number) =>
    flattenItems(pins.layoutOf(id)).map(({ tabId }) => tabId);
  const published = (t: ReturnType<typeof setup>, id: number) =>
    t.sent.flatMap(({ msg }) => (msg.type === 'layout' && msg.windowId === id ? [msg.layout] : []));

  async function timedOutPeer() {
    vi.setSystemTime(epoch);
    const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([saved]) } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(500);
    t.setWindows([2, 7].map(windowInfo));
    t.resync(7, evidence(7));
    await pins.afterFlush([7]);
    for (let n = 1; n <= 5; n++) {
      await vi.advanceTimersByTimeAsync(1000);
      t.resync(7, evidence(7, n));
      await pins.afterFlush([7]);
    }
    await vi.advanceTimersByTimeAsync(200);
    t.setWindows([2, 7, 8].map(windowInfo));
    t.resync(8, evidence(8));
    await pins.afterFlush([8]);
    await vi.advanceTimersByTimeAsync(799);
    expect(published(t, 7)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await pins.afterFlush([7]);
    expect(adopted(pins, 7)).toEqual([700, 701, 702, 703]);
    expect(published(t, 8)).toEqual([]);
    expect(pins.setups()).toMatchObject([{ id: saved.id, name: 'Work' }]);
    return { t, pins };
  }

  it.each([
    { scenario: 'the same worker', matches: false },
    { scenario: 'a worker wake with identical windows', matches: false },
    { scenario: 'a worker wake with distinct windows', matches: true },
    { scenario: 'a confirmed window removal after wake', matches: true },
    { scenario: 'a partial list on wake', matches: false },
    { scenario: 'a listed window without a tab snapshot on wake', matches: false },
    { scenario: 'a legacy session payload', matches: false },
    { scenario: 'a wake during layout persistence', matches: false },
  ])('keeps attribution correct with $scenario', async ({ scenario, matches }) => {
    const { t, pins } = await timedOutPeer();
    const original = pins.layoutOf(7);
    let interruptedSession: Record<string, unknown> | undefined;
    if (scenario === 'a wake during layout persistence') {
      const writeLocal = t.local.set;
      vi.spyOn(t.local, 'set').mockImplementation(async (items) => {
        await writeLocal(items);
        interruptedSession = Object.fromEntries(t.session.data);
      });
    }
    await vi.advanceTimersByTimeAsync(250);

    let active = pins;
    let current = t;
    const partial = scenario === 'a partial list on wake';
    const missingTabs = scenario === 'a listed window without a tab snapshot on wake';
    const removed = scenario === 'a confirmed window removal after wake';
    if (scenario !== 'the same worker') {
      const wakeAt = Date.now();
      vi.clearAllTimers();
      vi.setSystemTime(wakeAt);
      current = setup({
        windows: partial
          ? { 2: [], 8: evidence(8) }
          : {
              2: [],
              7: missingTabs
                ? []
                : evidence(7, 5, scenario === 'a worker wake with distinct windows'),
              8: evidence(8),
            },
      });
      let { session } = t.deps.storage;
      if (scenario === 'a legacy session payload') {
        session = area({
          [ALIVE_KEY]: true,
          [LATE_KEY]: { until: epoch + 60_000, candidates: [saved.id], matched: [] },
        });
      }
      if (scenario === 'a wake during layout persistence') {
        expect(interruptedSession).toBeDefined();
        session = area(interruptedSession);
      }
      active = new PinManager({ ...current.deps, storage: { local: t.local, session } });
      await active.loaded;
      await active.afterFlush([]);
      if (removed) {
        current.resync(7, []);
        current.setWindows([2, 8].map(windowInfo));
        active.onWindowRemoved(7);
      }
    }

    await vi.advanceTimersByTimeAsync(1500);
    if (partial || missingTabs) {
      expect(published(current, 8)).toEqual([]);
      if (missingTabs) expect(active.layoutOf(7)).toEqual(original);
      current.resync(7, evidence(7, 5));
      current.setWindows([2, 7, 8].map(windowInfo));
      await active.afterFlush([7, 8]);
      await vi.advanceTimersByTimeAsync(1500);
    }
    if (!removed) expect(active.layoutOf(7)).toEqual(original);
    if (matches) {
      expect(active.layoutOf(8)).toMatchObject({
        id: saved.id,
        name: 'Work',
        pinned: [
          { kind: 'folder', id: 'saved-folder', children: [{ id: 'saved-mail', tabId: 800 }] },
          { kind: 'item' },
          { kind: 'item' },
          { kind: 'item' },
        ],
      });
      expect(active.setups().map(({ id }) => id)).not.toContain(saved.id);
    } else {
      expect(published(current, 8)).toEqual([]);
      expect(active.setups().map(({ id }) => id)).toContain(saved.id);
      expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts).toContainEqual(saved);
      if (scenario === 'the same worker') {
        await active.applySetup(saved.id, 8);
        expect(active.layoutOf(8).pinned).toContainEqual(
          expect.objectContaining({ kind: 'folder', name: 'Saved folder' }),
        );
        expect(active.setups().map(({ id }) => id)).not.toContain(saved.id);
        expect(active.layoutOf(7)).toEqual(original);
      }
    }
  });

  it.each([
    {
      scenario: 'known incompatible pages',
      peerUrls: ['data:text/plain,fixture', 'view-source:https://fixture.test/docs-a'],
      matches: true,
    },
    { scenario: 'an unknown page', peerUrls: [''], matches: false },
    {
      scenario: 'known and unknown pages',
      peerUrls: ['https://unrelated.test/home', ''],
      matches: false,
    },
  ])(
    'checks timeout peer URL evidence with $scenario after a worker wake',
    async ({ peerUrls, matches }) => {
      vi.setSystemTime(epoch);
      const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([saved]) } });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await vi.advanceTimersByTimeAsync(500);
      const peer = peerUrls.map((url, i) => tab(700 + i, { windowId: 7, url }));
      t.setWindows([2, 7].map(windowInfo));
      t.resync(7, peer);
      await pins.afterFlush([7]);
      await vi.advanceTimersByTimeAsync(6250);
      expect(pins.setups()).toMatchObject([{ id: saved.id, name: 'Work' }]);

      const wakeAt = Date.now();
      vi.clearAllTimers();
      vi.setSystemTime(wakeAt);
      const current = setup({ windows: { 2: [], 7: peer, 8: evidence(8) } });
      const active = new PinManager({ ...current.deps, storage: t.deps.storage });
      await active.loaded;
      await active.afterFlush([]);
      await vi.advanceTimersByTimeAsync(6000);

      const target = published(current, 8).at(-1);
      if (matches) {
        expect(target).toMatchObject({
          id: saved.id,
          name: 'Work',
          pinned: [
            { kind: 'folder', id: 'saved-folder', children: [{ id: 'saved-mail', tabId: 800 }] },
            { kind: 'item' },
            { kind: 'item' },
            { kind: 'item' },
          ],
        });
        expect(active.setups()).toEqual([]);
      } else {
        expect(target?.name).toBeNull();
        expect(adopted(active, 8)).toEqual([800, 801, 802, 803]);
        expect(active.setups()).toMatchObject([{ id: saved.id, name: 'Work' }]);
      }
      expect(published(current, 7)).toEqual([]);
    },
  );

  it.each(['the marker', 'every session write'])(
    'saves layouts in the grace period while %s fails',
    async (which) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { t, pins } = await timedOutPeer();
      const write = t.session.set;
      vi.spyOn(t.session, 'set').mockImplementation(async (items) => {
        if (which !== 'the marker' || 'vc:late-timeouts' in items) throw new Error('session');
        return write(items);
      });
      await pins.mutate(2, (l) => ({ ...l, name: 'My rename' }));
      await vi.advanceTimersByTimeAsync(300);
      const local = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
      expect(local.layouts.map(({ name }) => name)).toContain('My rename');
      expect(local.layouts.map(({ id }) => id)).toContain(pins.layoutOf(7).id);
      // Saved, a wake would see a plain window instead of a timed-out competitor.
      expect(local.bindings.map(({ windowId }) => windowId)).not.toContain(7);
      vi.mocked(t.session.set).mockRestore();
      await pins.mutate(2, (l) => ({ ...l, name: 'Second rename' }));
      await vi.advanceTimersByTimeAsync(300);
      expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).bindings).toContainEqual({
        windowId: 7,
        layoutId: pins.layoutOf(7).id,
      });
    },
  );

  it('saves normal and private layouts while the marker fails outside the grace period', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://normal.test/')],
        3: [pinned(30, 3, 'https://private.test/', { incognito: true })],
      },
      incognito: [3],
      session: { [ALIVE_KEY]: true },
    });
    const write = t.session.set;
    vi.spyOn(t.session, 'set').mockImplementation(async (items) => {
      if ('vc:late-timeouts' in items) throw new Error('session');
      return write(items);
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(JSON.stringify(t.local.data.get(LAYOUTS_KEY))).toContain('normal.test');
    expect(JSON.stringify(t.session.data.get(INCOGNITO_LAYOUTS_KEY))).toContain('private.test');
    expect(JSON.stringify(t.local.sets)).not.toContain('private.test');
  });

  it('keeps a late window eligible after a wake when the first marker write failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.setSystemTime(epoch);
    const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([saved]) } });
    const failure = vi.spyOn(t.session, 'set').mockRejectedValueOnce(new Error('session'));
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(300);
    expect(t.session.data.get(ALIVE_KEY)).toBe(true);
    const wakeAt = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(wakeAt);
    failure.mockRestore();
    const wake = setup({ windows: { 2: [], 7: evidence(7) } });
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    await active.afterFlush([7]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(active.layoutOf(7).id).toBe(saved.id);
  });

  it('adopts unresolved pins at their original six-second deadline across quiet retries', async () => {
    const { t, pins } = await timedOutPeer();
    // B has waited 800 ms. Let its first three quiet retries run.
    await vi.advanceTimersByTimeAsync(4700);
    t.setWindows([2, 7, 8, 9].map(windowInfo));
    t.resync(9, evidence(9));
    await pins.afterFlush([9]);
    await vi.advanceTimersByTimeAsync(499);
    expect(published(t, 8)).toEqual([]);
    expect(published(t, 9)).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(published(t, 8).at(-1)?.name).toBeNull();
    expect(adopted(pins, 8)).toEqual([800, 801, 802, 803]);
    expect(published(t, 9)).toEqual([]);

    await vi.advanceTimersByTimeAsync(5499);
    expect(published(t, 9)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(published(t, 9).at(-1)?.name).toBeNull();
    expect(adopted(pins, 9)).toEqual([900, 901, 902, 903]);
    expect(pins.setups()).toMatchObject([{ id: saved.id, name: 'Work' }]);
  });

  it.each([
    { scenario: 'nothing else changed', title: 'p-mail' },
    { scenario: 'a title changed', title: 'other' },
  ])('publishes a late-bound window when $scenario, once', async ({ title }) => {
    vi.setSystemTime(epoch);
    const exact = layout(1, [item('p-mail', mail)], { name: 'Work', tabUrls: [mail] });
    const plain = layout(3, [item('p-chat', chat, 200)]);
    const t = setup({
      windows: { 2: [pinned(200, 2, chat, { title: 'p-chat' })] },
      local: { [LAYOUTS_KEY]: stored([exact, plain], [{ windowId: 2, layoutId: plain.id }]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(500);
    t.sent.length = 0;
    t.setWindows([2, 7].map(windowInfo));
    t.resync(7, [pinned(700, 7, mail, { title })]);
    await pins.afterFlush([7]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(published(t, 7)).toHaveLength(1);
    expect(published(t, 7)[0]).toMatchObject({ id: exact.id, name: 'Work' });
    // The unchanged window is not republished.
    expect(published(t, 2)).toEqual([]);
  });

  it.each(
    [false, true].flatMap((restart) =>
      [false, true].flatMap((distinct) =>
        [
          [7, 8],
          [8, 7],
        ].map((order) => ({ order, distinct, restart })),
      ),
    ),
  )(
    'a deadline in the flush that first shows a peer ignores flush order ($order, distinct $distinct, restart $restart)',
    async ({ order, distinct, restart }) => {
      vi.setSystemTime(epoch);
      let t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([saved]) } });
      let pins = new PinManager(t.deps);
      await pins.loaded;
      await vi.advanceTimersByTimeAsync(500);
      t.setWindows([2, 7].map(windowInfo));
      t.resync(7, evidence(7));
      await pins.afterFlush([7]);
      if (restart) {
        const { storage } = t.deps;
        await vi.advanceTimersByTimeAsync(300);
        const wakeAt = Date.now();
        vi.clearAllTimers();
        vi.setSystemTime(wakeAt);
        t = setup({ windows: { 2: [], 7: evidence(7) } });
        pins = new PinManager({ ...t.deps, storage });
        await pins.loaded;
        await pins.afterFlush([]);
      }
      for (let n = 1; n <= 5; n++) {
        await vi.advanceTimersByTimeAsync(1000);
        t.resync(7, evidence(7, n));
        await pins.afterFlush([7]);
      }
      await vi.advanceTimersByTimeAsync(999);
      expect(published(t, 7)).toEqual([]);
      vi.setSystemTime(Date.now() + 1);
      t.setWindows([2, 7, 8].map(windowInfo));
      t.resync(7, evidence(7, 6));
      t.resync(8, evidence(8, 0, distinct));
      await pins.afterFlush(order);
      expect(published(t, 7)).not.toEqual([]);
      await vi.advanceTimersByTimeAsync(8000);
      expect([7, 8].map((w) => pins.layoutOf(w).name)).toEqual([distinct ? 'Work' : null, null]);
      if (!distinct) expect(pins.setups()).toMatchObject([{ id: saved.id, name: 'Work' }]);
    },
  );

  it.each([
    [7, 8],
    [8, 7],
  ])('two windows due in one flush are scored together (%i first)', async (...order) => {
    vi.setSystemTime(epoch);
    const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([saved]) } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(500);
    t.setWindows([2, 7, 8].map(windowInfo));
    // Window 7 can match; window 8 has an unreadable URL and cannot.
    const show = (n: number) => {
      t.resync(7, evidence(7, n));
      t.resync(8, [
        tab(800, { windowId: 8, url: '', title: `${n}` }),
        tab(801 + n, { windowId: 8 }),
      ]);
    };
    show(0);
    await pins.afterFlush(order);
    for (let n = 1; n <= 5; n++) {
      await vi.advanceTimersByTimeAsync(1000);
      show(n);
      await pins.afterFlush(order);
    }
    await vi.advanceTimersByTimeAsync(999);
    vi.setSystemTime(Date.now() + 1);
    show(6);
    await pins.afterFlush(order);
    expect(pins.layoutOf(7).name).toBe('Work');
  });

  it('a peer whose flush is still queued competes with a window that becomes due', async () => {
    vi.setSystemTime(epoch);
    const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([saved]) } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(500);
    t.setWindows([2, 7].map(windowInfo));
    t.resync(7, evidence(7));
    await pins.afterFlush([7]);
    // The store already shows window 8, but its afterFlush has not run yet.
    t.setWindows([2, 7, 8].map(windowInfo));
    t.resync(8, evidence(8));
    await vi.advanceTimersByTimeAsync(1500);
    await pins.afterFlush([8]);
    await vi.advanceTimersByTimeAsync(8000);
    expect([7, 8].map((w) => pins.layoutOf(w).name)).toEqual([null, null]);
    expect(pins.setups()).toMatchObject([{ id: saved.id, name: 'Work' }]);
  });
});

it('keeps a named window after close and keeps incognito evidence off disk', async () => {
  const t = setup({
    windows: {
      1: [tab(1, { url: 'https://work.test/' })],
      2: [tab(2, { windowId: 2, incognito: true, url: 'https://private.test/' })],
    },
    incognito: [2],
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await pins.mutate(1, (l) => ({ ...l, name: 'Work' }));
  await pins.mutate(2, (l) => ({ ...l, name: 'Private' }));
  await settle();
  expect(JSON.stringify([...t.local.data.values()])).not.toContain('private.test');
  expect(JSON.stringify([...t.session.data.values()])).toContain('private.test');
  pins.onWindowRemoved(1);
  await settle();
  expect(
    (t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts.some((l) => l.name === 'Work'),
  ).toBe(true);
});

it('keeps the full named-window fingerprint when shutdown removes tabs in separate flushes', async () => {
  const urls = ['https://work.test/a', 'https://work.test/b', 'https://work.test/c'];
  const t = setup({ windows: { 1: urls.map((url, i) => tab(i + 1, { url })) } });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await pins.mutate(1, (l) => ({ ...l, name: 'Work' }));
  await settle();
  pins.onWindowClosing(1);
  t.resync(1, [tab(3, { url: urls[2] })]);
  await pins.afterFlush([1]);
  pins.onWindowRemoved(1);
  await settle();
  const saved = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
  expect(saved.layouts[0]?.tabUrls).toEqual(urls);
  const restarted = setup({
    windows: { 7: urls.map((url, i) => tab(i + 10, { windowId: 7, url })) },
    local: { [LAYOUTS_KEY]: saved },
  });
  const recovered = new PinManager(restarted.deps);
  await recovered.loaded;
  await settle();
  expect(recovered.layoutOf(7).name).toBe('Work');
});

describe('layout backups', () => {
  it('exports normal layouts, imports fresh dormant setups and leaves live windows alone', async () => {
    const t = setup({ windows: { 1: [pinned(1, 1, 'https://mail.test/')] } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const live = structuredClone(pins.layoutOf(1)) as WindowLayout;
    const exported = await pins.backupLayouts();
    expect(exported).toHaveLength(1);
    expect(flattenItems(exported[0] as WindowLayout)[0]?.tabId).toBeNull();
    expect(await pins.restoreBackupLayouts(exported)).toBe(1);
    expect(pins.layoutOf(1)).toEqual(live);
    const saved = pins.setups();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.id).not.toBe(live?.id);
    await settle();
    const data = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    const restored = data.layouts.find((l) => l.id === saved[0]?.id) as WindowLayout;
    expect(flattenItems(restored)[0]?.tabId).toBeNull();
    expect(flattenItems(restored)[0]?.id).not.toBe(flattenItems(live)[0]?.id);
  });

  it('re-staples open pinned tabs that a restored layout had as Staples', async () => {
    // Fresh install: Chrome kept the pinned tabs, the extension adopted them as plain pins.
    const t = setup({
      windows: { 1: [pinned(1, 1, 'https://mail.test/'), pinned(2, 1, 'https://chat.test/')] },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(pins.layoutOf(1).essentials).toHaveLength(0);
    const backup = layout(9, [item('chat', 'https://chat.test/')], {
      essentials: [item('mail', 'https://mail.test/')],
    });
    expect(await pins.restoreBackupLayouts([backup])).toBe(1);
    await settle();
    const l = pins.layoutOf(1);
    expect(l.essentials.map((i) => i.tabId)).toEqual([1]);
    expect(
      flattenItems(l)
        .map((i) => i.tabId)
        .sort(),
    ).toEqual([1, 2]);
    expect(pins.setups()).toHaveLength(0);
  });

  it('renames an open window whose pinned tabs match a named restored layout', async () => {
    const t = setup({ windows: { 1: [pinned(1, 1, 'https://mail.test/')] } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const backup = layout(9, [item('mail', 'https://mail.test/')], { name: 'Work' });
    expect(await pins.restoreBackupLayouts([backup])).toBe(1);
    await settle();
    expect(pins.layoutOf(1).name).toBe('Work');
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([1]);
    expect(pins.setups()).toHaveLength(0);
  });

  it('never renames a window the user already named', async () => {
    const t = setup({ windows: { 1: [pinned(1, 1, 'https://mail.test/')] } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    await pins.mutate(1, (l) => ({ ...l, name: 'Mine' }));
    await settle();
    const backup = layout(9, [item('mail', 'https://mail.test/')], { name: 'Work' });
    expect(await pins.restoreBackupLayouts([backup])).toBe(1);
    await settle();
    expect(pins.layoutOf(1).name).toBe('Mine');
    expect(pins.setups()).toHaveLength(1);
  });

  it('refuses an import that would evict existing setups', async () => {
    const setups = Array.from({ length: MAX_SETUPS }, (_, i) =>
      layout(i + 1, [item(`i${i}`, 'https://saved.test/')]),
    );
    const t = setup({ windows: {}, local: { [LAYOUTS_KEY]: stored(setups) } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    const before = pins.setups();
    await expect(
      pins.restoreBackupLayouts([layout(99, [item('new', 'https://new.test/')])]),
    ).rejects.toThrow(/room|limit|50/i);
    expect(pins.setups()).toEqual(before);
  });
});

it('does not report a successful backup restore or add setups when storage fails', async () => {
  const t = setup({ windows: {} });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(t.deps.storage.local, 'set').mockRejectedValueOnce(new Error('Disk full'));
  await expect(
    pins.restoreBackupLayouts([layout(99, [item('new', 'https://new.test/')])]),
  ).rejects.toThrow('Disk full');
  expect(pins.setups()).toEqual([]);
});

it('excludes private windows from file backups', async () => {
  const t = setup({
    windows: {
      1: [pinned(1, 1, 'https://public.test/')],
      2: [pinned(2, 2, 'https://secret.test/', { incognito: true })],
    },
    incognito: [2],
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  const layouts = await pins.backupLayouts();
  expect(layouts).toHaveLength(1);
  expect(JSON.stringify(layouts)).not.toContain('secret.test');
});

describe('late restore while the window list lags and across wakes', () => {
  const note = 'https://notes.example.test/a';
  const docs = ['https://docs.example.test/a', 'https://docs.example.test/b'];
  const win = (...ids: number[]) => ids.map((id) => ({ id, focused: false, incognito: false }));
  const named = (id: number) => layout(id, [], { name: 'Work', tabUrls: docs });
  const disk = (t: ReturnType<typeof setup>) => t.local.data.get(LAYOUTS_KEY) as LayoutStore;
  const tabs = (id: number) => docs.map((url, i) => tab(id * 10 + i, { windowId: id, url }));
  const restart = () => vi.clearAllTimers();

  it.each([false, true])(
    'does not pair a manual setup on wake as a restart match (privacy unknown: %s)',
    async (unknown) => {
      const saved = layout(1, [item('original', note)], { name: 'Work' });
      const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([saved]) } });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await vi.advanceTimersByTimeAsync(500);
      t.setWindows(win(2, 7));
      await pins.bindSetup(saved.id, 7);
      await settle();
      expect(t.session.data.get(LATE_KEY)).toMatchObject({ matched: [] });
      expect(disk(t).bindings).toContainEqual({ windowId: 7, layoutId: saved.id });

      restart();
      const wake = setup({ windows: unknown ? {} : { 2: [], 7: [] } });
      const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
      await active.loaded;
      await active.afterFlush([]);
      const userPin = pinned(70, 7, 'https://notes.example.test/unrelated');
      wake.resync(7, [userPin]);
      // In the unknown case the pin is the first privacy signal after startup.
      await active.afterFlush([7]);
      const items = flattenItems(active.layoutOf(7));
      expect(items.find((i) => i.id === 'original')?.tabId).toBeNull();
      expect(items.some((i) => i.id !== 'original' && i.tabId === 70)).toBe(true);
    },
  );

  it('matches late tabs whose window metadata refresh was delayed', async () => {
    const saved = named(1);
    const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([saved]) } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(500);
    t.resync(7, tabs(7));
    await pins.afterFlush([7]);
    await vi.advanceTimersByTimeAsync(6500);
    t.setWindows(win(2, 7));
    await pins.afterFlush([7]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(pins.layoutOf(7).id).toBe(saved.id);
  });

  it('turns an absent plain binding into a saved setup again when grace expires', async () => {
    const absent = layout(1, [item('dormant', note, 70)]);
    const t = setup({
      windows: { 2: [] },
      local: { [LAYOUTS_KEY]: stored([absent], [{ windowId: 7, layoutId: absent.id }]) },
      session: {
        [ALIVE_KEY]: true,
        [LATE_KEY]: { until: Date.now() + 4000, candidates: [], matched: [] },
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(4500);
    await pins.afterFlush([2]);
    await settle();
    expect(pins.setups().map((s) => s.id)).toContain(absent.id);
  });

  it('counts a stronger known-normal tab snapshot even before its window list entry', async () => {
    const saved = layout(1, [], {
      name: 'Work',
      tabUrls: [...docs, 'https://docs.example.test/c'],
    });
    const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([saved]) } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(500);
    t.setWindows(win(2, 8));
    const strongest = [...tabs(7), tab(72, { windowId: 7, url: 'https://docs.example.test/c' })];
    t.resync(7, strongest);
    t.resync(8, tabs(8));
    await pins.afterFlush([7, 8]);
    await vi.advanceTimersByTimeAsync(2500);
    const early = pins.setups().some((s) => s.id === saved.id);
    t.setWindows(win(2, 7, 8));
    await pins.afterFlush([7, 8]);
    await settle();
    expect({
      seven: pins.layoutOf(7).id === saved.id,
      eight: pins.layoutOf(8).id === saved.id,
      keptWhileUnknown: early,
    }).toMatchObject({ seven: true, eight: false });
  });

  it('resumes settling after a panel saves its empty layout before a worker wake', async () => {
    const saved = named(1);
    const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([saved]) } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(500);
    t.setWindows(win(2, 7));
    t.resync(7, tabs(7));
    await pins.afterFlush([7]);
    const placeholder = pins.layoutOf(7).id;
    await vi.advanceTimersByTimeAsync(300);
    expect(disk(t).bindings).toContainEqual({ windowId: 7, layoutId: placeholder });
    restart();
    const wake = setup({ windows: { 2: [], 7: tabs(7) } });
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    await active.afterFlush([7]);
    await settle();
    expect(active.layoutOf(7).id).toBe(saved.id);
  });

  it.each([0, MAX_SETUPS])(
    'keeps a live Staples layout absent from the window list at expiry, with %i saved setups',
    async (count) => {
      const staple = item('original-staple', note, 70);
      const live = layout(1, [], { essentials: [staple], lastUsed: -1 });
      const saved = Array.from({ length: count }, (_, i) =>
        layout(i + 2, [], { name: `Saved ${i + 1}`, lastUsed: 10 }),
      );
      const liveTabs = [pinned(70, 7, note)];
      const t = setup({
        windows: { 2: [], 7: liveTabs },
        local: { [LAYOUTS_KEY]: stored([live, ...saved], [{ windowId: 7, layoutId: live.id }]) },
        session: {
          [ALIVE_KEY]: true,
          [LATE_KEY]: { until: Date.now() + 4000, candidates: [], matched: [] },
          'vc:late-timeouts': { until: Date.now() + 4000, windows: [] },
        },
      });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await pins.afterFlush([7]);
      expect(pins.layoutOf(7).id).toBe(live.id);
      t.setWindows(win(2));
      await vi.advanceTimersByTimeAsync(4500);
      await pins.afterFlush([7]);
      t.setWindows(win(2, 7));
      await settle();
      expect({
        layout: pins.layoutOf(7).id,
        essentials: pins.layoutOf(7).essentials.map(({ id }) => id),
        setups: pins.setups().map(({ id }) => id),
        onDisk: disk(t).layouts.some(({ id }) => id === live.id),
      }).toEqual({
        layout: live.id,
        essentials: [staple.id],
        setups: saved.map(({ id }) => id),
        onDisk: true,
      });
    },
  );

  it('restores a late window while an unrelated customized window has an unknown URL', async () => {
    const saved = named(1);
    const unrelated = layout(2, [], { density: 'compact' });
    const until = Date.now() + 60_000;
    const t = setup({
      windows: { 2: [tab(20, { windowId: 2, url: '' })], 7: tabs(7) },
      local: {
        [LAYOUTS_KEY]: stored([saved, unrelated], [{ windowId: 2, layoutId: unrelated.id }]),
      },
      session: {
        [ALIVE_KEY]: true,
        [LATE_KEY]: { until, candidates: [saved.id], matched: [] },
        'vc:late-timeouts': { until, windows: [] },
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await pins.afterFlush([7]);
    await vi.advanceTimersByTimeAsync(6500);
    expect(pins.layoutOf(7).id).toBe(saved.id);
  });

  it.each(['a listed window without tabs', 'a window whose tabs arrived after the wake'])(
    'keeps the Staples of %s when it lags at expiry, at the setup cap',
    async (mode) => {
      const listed = mode === 'a listed window without tabs';
      const saved = layout(1, [], { essentials: [item('staple', note, 70)] });
      const setups = Array.from({ length: MAX_SETUPS }, (_, i) =>
        layout(i + 2, [], { name: `Saved ${i}` }),
      );
      const live = [pinned(70, 7, note)];
      const t = setup({
        windows: listed ? { 2: [], 7: [] } : { 2: [] },
        local: { [LAYOUTS_KEY]: stored([saved, ...setups], [{ windowId: 7, layoutId: saved.id }]) },
        session: {
          [ALIVE_KEY]: true,
          [LATE_KEY]: { until: Date.now() + 60_000, candidates: [], matched: [] },
        },
      });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      if (!listed) t.resync(7, live);
      await pins.afterFlush([7]);
      expect(pins.layoutOf(7).id).toBe(saved.id);
      t.setWindows(win(2));
      t.resync(7, []);
      await vi.advanceTimersByTimeAsync(60_001);
      await pins.afterFlush([2]);
      t.setWindows(win(2, 7));
      t.resync(7, live);
      await pins.afterFlush([7]);
      await settle();
      expect({
        bound: pins.layoutOf(7).id,
        staples: disk(t)
          .layouts.find((l) => l.id === saved.id)
          ?.essentials.map(({ id }) => id),
      }).toEqual({ bound: saved.id, staples: ['staple'] });
    },
  );
});

describe('round 5 review cases', () => {
  const epoch = 1_000_000;
  const win = (...keys: number[]) => keys.map((id) => ({ id, focused: false, incognito: false }));
  const shared = 'https://shared.test/';
  const urls = ['a', 'b', 'c', 'd'].map((path) => `https://pages.test/${path}`);
  const tabs = (id: number, evidence: string[]) => [
    pinned(id * 10, id, shared),
    ...evidence.map((url, i) => tab(id * 10 + i + 1, { windowId: id, url })),
  ];
  const disk = (t: ReturnType<typeof setup>) => t.local.data.get(LAYOUTS_KEY) as LayoutStore;

  it.each([
    [1, 0],
    [2, 2],
  ])(
    'keeps identical ordinary evidence dormant at startup (%i matches and %i extras)',
    async (matches, extras) => {
      vi.setSystemTime(epoch);
      const docs = urls.slice(0, matches);
      const saved = layout(1, [], { name: 'Work', tabUrls: [shared, ...docs] });
      const witness = layout(2, [item('existing', shared, 90)], { name: 'Existing' });
      const evidence = [...docs, ...urls.slice(matches, matches + extras)];
      const t = setup({
        windows: {
          7: tabs(7, evidence),
          8: tabs(8, evidence).map((tab) => ({ ...tab, pinned: false })),
          9: [pinned(90, 9, shared)],
        },
        local: { [LAYOUTS_KEY]: stored([saved, witness], [{ windowId: 9, layoutId: witness.id }]) },
      });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await pins.afterFlush([7, 8, 9]);
      await settle();
      expect({
        names: [pins.layoutOf(7).name, pins.layoutOf(8).name, pins.layoutOf(9).name],
        storedWindow: disk(t).bindings.find(({ layoutId }) => layoutId === saved.id)?.windowId,
      }).toEqual({ names: [null, null, 'Existing'], storedWindow: undefined });
    },
  );

  it.each([0, 2])(
    'does not assign the same evidence after a rejected timeout update and a wake (%i extra copied pins)',
    async (count) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.setSystemTime(epoch);
      const saved = layout(1, [], { name: 'Work', tabUrls: urls.slice(0, 3) });
      const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([saved]) } });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await vi.advanceTimersByTimeAsync(500);
      const evidence = (id: number) => [
        ...tabs(id, urls.slice(0, 3)),
        ...Array.from({ length: count }, (_, i) =>
          pinned(id * 100 + i, id, `https://copied.test/${i}`),
        ),
      ];
      t.resync(7, evidence(7));
      t.resync(8, evidence(8));
      t.setWindows(win(2, 7, 8));
      await pins.afterFlush([7, 8]);
      const write = t.session.set;
      const marker = t.session.data.get('vc:late-timeouts') as { until: number; windows: number[] };
      expect(marker).toEqual({ until: expect.any(Number), windows: [] });
      let rejections = 0;
      vi.spyOn(t.session, 'set').mockImplementation(async (items) => {
        if ('vc:late-timeouts' in items && rejections === 0) {
          expect(items['vc:late-timeouts']).toEqual({ until: marker.until, windows: [7] });
          rejections += 1;
          throw new Error('marker update rejected');
        }
        return write(items);
      });
      vi.setSystemTime(Date.now() + 6000);
      await pins.afterFlush([7]);
      await vi.advanceTimersByTimeAsync(300);
      const before = disk(t).bindings;
      expect(rejections).toBe(1);
      expect(t.session.data.get('vc:late-timeouts')).toEqual(marker);
      expect(before.some(({ layoutId }) => layoutId === saved.id)).toBe(false);
      const at = Date.now();
      vi.clearAllTimers();
      vi.setSystemTime(at);
      const current = setup({ windows: { 2: [], 7: evidence(7), 8: evidence(8) } });
      const wake = new PinManager({ ...current.deps, storage: t.deps.storage });
      await wake.loaded;
      await wake.afterFlush([7, 8]);
      await vi.advanceTimersByTimeAsync(2000);
      expect({
        names: [wake.layoutOf(7).name, wake.layoutOf(8).name],
        dormant: wake.setups().some(({ id }) => id === saved.id),
        storedWindow: disk(t).bindings.find(({ layoutId }) => layoutId === saved.id)?.windowId,
      }).toEqual({ names: [null, null], dormant: true, storedWindow: undefined });
    },
  );

  it('returns a missed-close setup at grace expiry without another tab event', async () => {
    vi.setSystemTime(epoch);
    const old = layout(1, [item('kept', shared, 70)]);
    const t = setup({
      windows: { 2: [] },
      local: { [LAYOUTS_KEY]: stored([old], [{ windowId: 7, layoutId: old.id }]) },
      session: {
        [ALIVE_KEY]: true,
        [LATE_KEY]: { until: epoch + 4000, candidates: [], matched: [] },
        'vc:late-timeouts': { until: epoch + 4000, windows: [7] },
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(4500);
    expect(pins.setups().map(({ id }) => id)).toContain(old.id);
  });

  it('preserves an unrelated saved layout when only the timeout-key read rejects', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const saved = layout(1, [item('staple', shared, 70)], { name: 'Saved' });
    const t = setup({
      windows: { 7: tabs(7, []) },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 7, layoutId: saved.id }]) },
      session: { [ALIVE_KEY]: true },
    });
    const read = t.session.get;
    vi.spyOn(t.session, 'get').mockImplementation(async (key) => {
      if (key === 'vc:late-timeouts') throw new Error('timeout read');
      return read(key);
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(500);
    const loadedId = pins.layoutOf(7).id;
    await pins.mutate(7, (l) => ({ ...l, name: 'Saved rename' }));
    await vi.advanceTimersByTimeAsync(500);
    expect({
      loadedId,
      nameOnDisk: disk(t).layouts.find((l) => l.id === saved.id)?.name,
    }).toEqual({ loadedId: saved.id, nameOnDisk: 'Saved rename' });
  });
});

it.each([false, true])(
  'never hands a setup to a window that ties a timed-out window (distinctive pin %s)',
  async (pin) => {
    vi.setSystemTime(1_000_000);
    const shared = 'https://shared.test/';
    const distinct = 'https://distinct.test/';
    const docs = ['https://docs.test/a', 'https://docs.test/b'];
    const wanted = layout(1, [], { name: 'Wanted', tabUrls: docs });
    const other = layout(2, [item('distinct', distinct)]);
    const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([wanted, other]) } });
    const win = (...ids: number[]) => ids.map((id) => ({ id, focused: false, incognito: false }));
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(500);
    // Window 7 matches nothing at its deadline, so it times out.
    t.setWindows(win(2, 7));
    t.resync(7, [pinned(70, 7, shared), tab(71, { windowId: 7, url: docs[0] })]);
    await pins.afterFlush([7]);
    vi.setSystemTime(Date.now() + 6000);
    await pins.afterFlush([7]);
    await vi.advanceTimersByTimeAsync(300);
    expect(pins.layoutOf(7).name).toBe(null);
    // Then a distinctive pin arrives in 7, and window 8 shows the same ordinary evidence.
    t.resync(7, [
      pinned(70, 7, shared),
      ...(pin ? [pinned(72, 7, distinct)] : []),
      ...docs.map((url, i) => tab(73 + i, { windowId: 7, url })),
    ]);
    await pins.afterFlush([7]);
    t.setWindows(win(2, 7, 8));
    t.resync(8, [
      pinned(80, 8, shared),
      ...docs.map((url, i) => tab(81 + i, { windowId: 8, url })),
    ]);
    await pins.afterFlush([8]);
    await vi.advanceTimersByTimeAsync(8000);
    expect([7, 8].map((w) => pins.layoutOf(w).name)).toEqual([null, null]);
    expect(pins.setups().map(({ id }) => id)).toContain(wanted.id);
  },
);

it('still matches a pinless late window whose tabs load after the settle limit', async () => {
  vi.setSystemTime(1_000_000);
  const [a, b] = ['https://work.test/a', 'https://work.test/b'];
  const saved = layout(1, [], { name: 'Work', tabUrls: [a, b] });
  const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([saved]) } });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await vi.advanceTimersByTimeAsync(500);
  t.setWindows([
    { id: 2, focused: false, incognito: false },
    { id: 7, focused: true, incognito: false },
  ]);
  t.resync(7, [
    tab(70, { windowId: 7, url: 'about:blank' }),
    tab(71, { windowId: 7, url: 'about:blank' }),
  ]);
  await pins.afterFlush([7]);
  await vi.advanceTimersByTimeAsync(7000);
  expect(pins.layoutOf(7).name).toBeNull();
  t.resync(7, [tab(70, { windowId: 7, url: a }), tab(71, { windowId: 7, url: b })]);
  await pins.afterFlush([7]);
  await vi.advanceTimersByTimeAsync(2000);
  expect(pins.layoutOf(7).name).toBe('Work');
});

describe('PR 48 round 8 review cases', () => {
  const windowInfo = (...ids: number[]) =>
    ids.map((id) => ({ id, incognito: false, focused: id === 7 }));

  it('reattaches late Staples and keeps a full setup store intact on close', async () => {
    vi.setSystemTime(1_000_000);
    const staple = 'https://staple.test/';
    const [a, b] = ['https://work.test/a', 'https://work.test/b'];
    const work = layout(1, [], {
      name: 'Work',
      essentials: [item('original-staple', staple)],
      tabUrls: [staple, a, b],
    });
    const others = Array.from({ length: MAX_SETUPS - 1 }, (_, i) =>
      layout(i + 2, [item(`saved-${i}`, `https://other${i}.test/`)]),
    );
    const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([work, ...others]) } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(500);
    t.setWindows(windowInfo(2, 7));
    t.resync(7, [
      tab(70, { windowId: 7, url: 'about:blank' }),
      tab(71, { windowId: 7, url: 'about:blank' }),
    ]);
    await pins.afterFlush([7]);
    await vi.advanceTimersByTimeAsync(7000);
    t.resync(7, [
      tab(70, { windowId: 7, url: a }),
      tab(71, { windowId: 7, url: b }),
      pinned(72, 7, staple),
    ]);
    await pins.afterFlush([7]);
    await settle();
    const restored = pins.layoutOf(7);
    pins.onWindowFocused(7);
    await vi.advanceTimersByTimeAsync(500);
    t.setWindows(windowInfo(2));
    pins.onWindowRemoved(7);
    t.resync(7, []);
    await settle();
    const disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect({
      id: restored.id,
      name: restored.name,
      staple: restored.essentials[0]?.tabId,
      missing: [work, ...others].filter(({ id }) => !disk.layouts.some((l) => l.id === id)),
    }).toEqual({ id: work.id, name: 'Work', staple: 72, missing: [] });
  });

  it('does not free a timed-out peer’s tie for an assignment that was never bound', async () => {
    vi.setSystemTime(1_000_000);
    const [a, b, c, d] = [
      'https://docs.test/a',
      'https://docs.test/b',
      'https://docs.test/c',
      'https://docs.test/d',
    ];
    const wanted = layout(1, [], { name: 'Wanted', tabUrls: [a, b] });
    const other = layout(2, [], { name: 'Other', tabUrls: [a, b, c, d] });
    const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored([wanted, other]) } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(500);
    t.setWindows(windowInfo(2, 7));
    t.resync(7, [tab(70, { windowId: 7, url: 'about:blank' })]);
    await pins.afterFlush([7]);
    await vi.advanceTimersByTimeAsync(7000);
    t.setWindows(windowInfo(2, 7, 8));
    const tabs = (id: number, urls: string[]) =>
      urls.map((url, i) => tab(id * 10 + i, { windowId: id, url }));
    t.resync(8, tabs(8, ['about:blank']));
    await pins.afterFlush([8]);
    await vi.advanceTimersByTimeAsync(5650);
    // Window 7 has fresh evidence and starts settling again; window 8 is at its deadline.
    t.resync(7, tabs(7, [a, b, c]));
    t.resync(8, tabs(8, [a, b]));
    await pins.afterFlush([7, 8]);
    await vi.advanceTimersByTimeAsync(500);
    // Window 7's provisional Other evidence disappears before it settles.
    t.resync(7, tabs(7, [a, b]));
    await pins.afterFlush([7]);
    await settle();
    expect([pins.layoutOf(7).name, pins.layoutOf(8).name]).toEqual([null, null]);
  });
});

describe('PR 48 round 9 review cases', () => {
  const windowInfo = (...ids: number[]) =>
    ids.map((id) => ({ id, incognito: false, focused: id === 7 }));

  function fullStore(work: WindowLayout) {
    return [
      work,
      ...Array.from({ length: MAX_SETUPS - 1 }, (_, i) =>
        layout(i + 2, [item(`saved-${i}`, `https://other${i}.test/`)]),
      ),
    ];
  }

  async function closeAtCap(t: ReturnType<typeof setup>, pins: PinManager, windowId: number) {
    const current = pins.layoutOf(windowId);
    pins.onWindowFocused(windowId);
    await vi.advanceTimersByTimeAsync(500);
    t.setWindows(
      t.deps
        .windows()
        .map(({ id }) => id)
        .filter((id) => id !== windowId)
        .map((id) => ({ id, incognito: false, focused: id === 2 })),
    );
    pins.onWindowRemoved(windowId);
    t.resync(windowId, []);
    await settle();
    const disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    return { current, disk };
  }

  it('restores a pinless timeout across a clean worker wake without evicting the save', async () => {
    vi.setSystemTime(1_000_000);
    const staple = 'https://staple.test/';
    const a = 'https://work.test/a';
    const b = 'https://work.test/b';
    const work = layout(1, [], {
      name: 'Work',
      essentials: [item('original-staple', staple)],
      tabUrls: [staple, a, b],
    });
    const saves = fullStore(work);
    const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored(saves) } });
    const initial = new PinManager(t.deps);
    await initial.loaded;
    await vi.advanceTimersByTimeAsync(500);
    const pending = [
      tab(70, { windowId: 7, url: 'about:blank' }),
      tab(71, { windowId: 7, url: 'about:blank' }),
    ];
    t.setWindows(windowInfo(2, 7));
    t.resync(7, pending);
    await initial.afterFlush([7]);
    await vi.advanceTimersByTimeAsync(7000);
    const marker = t.session.data.get('vc:late-timeouts');
    const before = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(before.bindings.some((binding) => binding.windowId === 7)).toBe(false);
    expect(marker).toMatchObject({ windows: [7] });
    await vi.advanceTimersByTimeAsync(31_000);
    const wakeAt = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(wakeAt);
    const woke = setup({ windows: { 2: [], 7: pending } });
    const pins = new PinManager({ ...woke.deps, storage: t.deps.storage });
    await pins.loaded;
    woke.resync(7, [
      tab(70, { windowId: 7, url: a }),
      tab(71, { windowId: 7, url: b }),
      pinned(72, 7, staple),
    ]);
    await pins.afterFlush([7]);
    await settle();
    const restored = pins.layoutOf(7);
    pins.onWindowFocused(7);
    await vi.advanceTimersByTimeAsync(500);
    woke.setWindows(windowInfo(2));
    pins.onWindowRemoved(7);
    woke.resync(7, []);
    await settle();
    const disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect({
      id: restored.id === work.id ? work.id : 'new layout',
      name: restored.name,
      stapleTab: restored.essentials[0]?.tabId,
      missing: saves.filter(({ id }) => !disk.layouts.some((l) => l.id === id)).map(({ id }) => id),
    }).toEqual({ id: work.id, name: 'Work', stapleTab: 72, missing: [] });
  });

  it.each([{ unresolvedUrl: '' }, { unresolvedUrl: 'https://alien.test/known' }])(
    'restores an unrelated unnamed Staple with a timed-out peer URL $unresolvedUrl',
    async ({ unresolvedUrl }) => {
      vi.setSystemTime(1_000_000);
      const staple = 'https://staple.test/';
      const work = layout(1, [], { essentials: [item('original-staple', staple)] });
      const saves = fullStore(work);
      const t = setup({ windows: { 2: [] }, local: { [LAYOUTS_KEY]: stored(saves) } });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await vi.advanceTimersByTimeAsync(500);
      t.setWindows(windowInfo(2, 7));
      t.resync(7, [
        pinned(70, 7, 'https://alien.test/unrelated'),
        tab(71, { windowId: 7, url: unresolvedUrl }),
      ]);
      await pins.afterFlush([7]);
      await vi.advanceTimersByTimeAsync(7000);
      const marker = t.session.data.get('vc:late-timeouts');
      expect(marker).toMatchObject({ windows: [7] });
      expect(pins.layoutOf(7).pinned).toHaveLength(1);
      t.setWindows(windowInfo(2, 7, 8));
      t.resync(8, [pinned(80, 8, staple)]);
      await pins.afterFlush([8]);
      await vi.advanceTimersByTimeAsync(7000);
      const { current, disk } = await closeAtCap(t, pins, 8);
      expect({
        id: current.id === work.id ? work.id : 'new layout',
        stapleTab: current.essentials[0]?.tabId,
        missing: saves
          .filter(({ id }) => !disk.layouts.some((l) => l.id === id))
          .map(({ id }) => id),
      }).toEqual({ id: work.id, stapleTab: 80, missing: [] });
    },
  );

  it('keeps a window with a distinctive Staple from rewriting an older named setup', async () => {
    vi.setSystemTime(1_000_000);
    const p = 'https://shared-p.test/';
    const q = 'https://shared-q.test/';
    const d = 'https://staple.test/';
    const a = 'https://work.test/a';
    const b = 'https://work.test/b';
    const myStaples = layout(1, [item('my-shared', p)], {
      name: 'MyStaples',
      essentials: [item('my-staple', d)],
      tabUrls: [p, d],
    });
    const copies = layout(2, [item('copy-p', p), item('copy-q', q)]);
    const work = layout(3, [], { name: 'Work', tabUrls: [a, b] });
    const t = setup({
      windows: {
        1: [
          pinned(12, 1, d),
          pinned(10, 1, p),
          pinned(11, 1, q),
          tab(13, { windowId: 1, url: a }),
          tab(14, { windowId: 1, url: b }),
        ],
        2: [pinned(20, 2, p), pinned(21, 2, q)],
      },
      local: { [LAYOUTS_KEY]: stored([myStaples, copies, work]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const active = pins.layoutOf(1);
    const disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    const savedWork = disk.layouts.find(({ id }) => id === work.id);
    expect({
      active: active.name,
      activeStaple: active.essentials[0]?.tabId,
      peer: pins.layoutOf(2).id,
      savedWork,
    }).toEqual({
      active: 'MyStaples',
      activeStaple: 12,
      peer: copies.id,
      savedWork: work,
    });
  });
});
