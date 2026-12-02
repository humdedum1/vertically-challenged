import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALIVE_KEY,
  HELD_KEY,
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
  type PinNode,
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

it.each([
  ['cold start', 'pinned tabs'],
  ['late restore', 'pinned tabs'],
  ['cold start', 'saved URLs'],
  ['late restore', 'saved URLs'],
])(
  'a held replacement does not lower the restart match threshold during %s using %s',
  async (when, evidence) => {
    const pinnedEvidence = evidence === 'pinned tabs';
    const a = pinned(11, 1, 'https://shared.test/', { pinned: pinnedEvidence });
    const b = pinned(12, 1, 'https://unrelated.test/', { pinned: pinnedEvidence });
    const c = pinned(13, 1, 'https://also-shared.test/', { pinned: false });
    const replacement = pinned(20, 1, 'https://replacement.test/', { pinned: pinnedEvidence });
    const saved = layout(1, [item('s', a.url)], {
      name: 'Independent setup',
      ...(pinnedEvidence ? {} : { tabUrls: [a.url, c.url] }),
    });
    const tabs = pinnedEvidence ? [a, b, replacement] : [a, b, c, replacement];
    const late = when === 'late restore';
    const until = Date.now() + 25_000;
    const t = setup({
      windows: { 1: late ? [] : tabs },
      local: { [LAYOUTS_KEY]: stored([saved]) },
      session: {
        ...(late
          ? { [ALIVE_KEY]: true, [LATE_KEY]: { until, candidates: [saved.id], matched: [] } }
          : {}),
        'vc:held': {
          order: [],
          replacements: [
            {
              tabId: replacement.id,
              windowId: 1,
              incognito: false,
              sourceTabId: 10,
              until,
            },
          ],
        },
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    if (late) {
      t.resync(1, tabs);
      await pins.afterFlush([1]);
    }
    await settle();
    const disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(disk.bindings).not.toContainEqual({ layoutId: saved.id, windowId: 1 });
    expect(pins.setups().map((s) => s.id)).toContain(saved.id);
    expect(pins.layoutOf(1).name).toBeNull();
  },
);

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

  /** Cold start with window 7 restored first; `clock` drives the grace period. */
  async function coldStart() {
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')] },
      local: { [LAYOUTS_KEY]: stored([work(), play()]) },
    });
    let clock = 1_000_000;
    t.deps.now = () => clock;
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
    return { t, pins, restore8, advance: (ms: number) => (clock += ms) };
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
    let clock = 1_000_000;
    t.deps.now = () => clock;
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
    clock += 500;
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
    let clock = 1_000_000;
    t.deps.now = () => clock;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(flattenItems(pins.layoutOf(7)).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 10],
      ['ib', null],
    ]);

    clock += 10_000;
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

    pins.onReplaced(pinned(20, 1, 'https://a.com/'), 10);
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

  /** A folder holding the tab Chrome replaces (10 → 20), and a pin after it. */
  async function folderWindow() {
    const saved = layout(1, [], {
      pinned: [
        {
          kind: 'folder',
          id: 'fx',
          name: 'X',
          icon: 'folder',
          collapsed: false,
          children: [item('ia', 'https://a.com/', 10)],
        },
        item('ib', 'https://b.com/', 11),
      ],
    });
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/'), pinned(11, 1, 'https://b.com/'), tab(12)] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    return { t, pins };
  }
  const replacement = pinned(20, 1, 'https://a.com/', { discarded: true });
  const swapped = [replacement, pinned(11, 1, 'https://b.com/'), tab(12)];

  it('keeps one item in place when a flush shows the new id before onReplaced', async () => {
    const { t, pins } = await folderWindow();
    t.resync(1, swapped);
    await pins.afterFlush([1], (id) => id === 20);
    pins.onReplaced(replacement, 10);
    await settle();

    const l = pins.layoutOf(1);
    expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 20],
      ['ib', 11],
    ]);
    expect(l.pinned.map((n) => n.id)).toEqual(['fx', 'ib']);
  });

  it('keeps one item when a flush after onReplaced does not show the new id yet', async () => {
    const { t, pins } = await folderWindow();
    pins.onReplaced(replacement, 10);
    t.resync(1, [pinned(11, 1, 'https://b.com/'), tab(12)]);
    await pins.afterFlush([1]);
    t.resync(1, swapped);
    await pins.afterFlush([1]);
    await settle();

    expect(flattenItems(pins.layoutOf(1)).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 20],
      ['ib', 11],
    ]);
  });

  it('keeps one item when a flush shows both ids before onReplaced', async () => {
    const { t, pins } = await folderWindow();
    t.resync(1, [pinned(10, 1, 'https://a.com/'), ...swapped]);
    await pins.afterFlush([1], (id) => id === 20);
    pins.onReplaced(replacement, 10);
    t.resync(1, swapped);
    await pins.afterFlush([1]);
    await settle();

    expect(flattenItems(pins.layoutOf(1)).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 20],
      ['ib', 11],
    ]);
  });

  it('does not create a row from an old query that resolves after the replacement event', async () => {
    const { t, pins } = await folderWindow();
    pins.onReplaced(replacement, 10);
    const changes = new ChangeSet();
    changes.resync.add(1);
    changes.removed.add(10);
    const stale = t.store.snapshot(1).tabs;
    const patches = t.store.apply(changes, new Map([[1, stale]]));
    await pins.afterFlush(patches.map((patch) => patch.windowId));
    t.resync(1, swapped);
    await pins.afterFlush([1]);
    await settle();
    const saved = (t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts[0];
    expect(saved && rows(saved)).toEqual([
      ['ia', 20],
      ['ib', 11],
    ]);
  });

  const duplicateUrl = 'https://same.test/pin';
  const duplicateTab = (id: number, windowId = 1) => pinned(id, windowId, duplicateUrl);
  const rows = (l: WindowLayout) => flattenItems(l).map((i) => [i.id, i.tabId]);

  async function duplicateFolder(count: number, otherCount = 0) {
    const originals = Array.from({ length: count }, (_, i) => duplicateTab(10 + i));
    const other = Array.from({ length: otherCount }, (_, i) => duplicateTab(2000 + i, 2));
    const saved = layout(1, [], {
      pinned: [
        {
          kind: 'folder',
          id: 'fx',
          name: 'Duplicates',
          icon: 'folder',
          collapsed: false,
          children: originals.map((t) => item(`i${t.id}`, duplicateUrl, t.id)),
        },
      ],
    });
    const t = setup({
      windows: otherCount ? { 1: originals, 2: other } : { 1: originals },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    return { t, pins, originals, other };
  }

  it('keeps the same-URL sibling in the folder when a replacement appears first', async () => {
    const { t, pins } = await duplicateFolder(2);
    t.resync(1, [duplicateTab(20), duplicateTab(11)]);
    await pins.afterFlush([1], (id) => id === 20);
    pins.onReplaced(duplicateTab(20), 10);
    await settle();
    const saved = (t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts[0];
    expect(saved?.pinned).toMatchObject([
      {
        id: 'fx',
        children: [
          { id: 'i10', tabId: 20 },
          { id: 'i11', tabId: 11 },
        ],
      },
    ]);
    expect(t.moves).toEqual([]);
  });

  it('recovers every item in a full burst despite ordinary closes in a different window', async () => {
    const { t, pins, originals, other } = await duplicateFolder(MAX_ITEMS, MAX_ITEMS);
    t.resync(
      1,
      originals.map((old) => duplicateTab(old.id + 1000)),
    );
    const queried = new Set(originals.map((old) => old.id + 1000));
    await pins.afterFlush([1], (id) => queried.has(id));
    t.resync(2, []);
    await pins.afterFlush([2]);
    for (const old of originals) pins.onReplaced(duplicateTab(old.id + 1000), old.id);
    await settle();
    expect(rows(pins.layoutOf(1))).toEqual(originals.map((old) => [`i${old.id}`, old.id + 1000]));
    expect(rows(pins.layoutOf(2)).map(([, id]) => id)).toEqual(other.map(() => null));
  });

  it('expires a lost binding independently of a newer loss in the same window', async () => {
    const { t, pins } = await duplicateFolder(2);
    t.resync(1, [duplicateTab(11), duplicateTab(20)]);
    await pins.afterFlush([1], (id) => id === 20);
    await vi.advanceTimersByTimeAsync(4000);
    t.resync(1, [duplicateTab(20), duplicateTab(21)]);
    await pins.afterFlush([1], (id) => id === 21);
    await vi.advanceTimersByTimeAsync(1500);
    pins.onReplaced(duplicateTab(20), 10);
    pins.onReplaced(duplicateTab(21), 11);
    await settle();
    expect(rows(pins.layoutOf(1))).toEqual([
      ['i10', null],
      ['i11', 21],
      [expect.any(String), 20],
    ]);
  });

  it('forgets the old id when a dormant item is reopened and closed again', async () => {
    const { t, pins } = await duplicateFolder(1);
    t.resync(1, []);
    await pins.afterFlush([1]);
    expect(await pins.openItem(1, 'i10')).toBe(true);
    t.resync(1, [duplicateTab(999)]);
    await pins.afterFlush([1]);
    t.resync(1, []);
    await pins.afterFlush([1]);
    pins.onReplaced(duplicateTab(20), 10);
    await pins.afterFlush([1]);
    expect(rows(pins.layoutOf(1))).toEqual([['i10', null]]);

    t.resync(1, [duplicateTab(21)]);
    await pins.afterFlush([1], (id) => id === 21);
    pins.onReplaced(duplicateTab(21), 999);
    await pins.afterFlush([1]);
    expect(rows(pins.layoutOf(1))).toEqual([['i10', 21]]);
  });

  it('drops a closed window’s recovery timers immediately', async () => {
    const { t, pins } = await duplicateFolder(1);
    t.resync(1, []);
    await pins.afterFlush([1]);
    await settle();
    const timers = vi.getTimerCount();
    expect(timers).toBeGreaterThan(0);
    pins.onWindowRemoved(1);
    await settle();
    expect(vi.getTimerCount()).toBe(timers - 1);
  });

  it.each([false, true])(
    'scopes a late replacement to its owner when incognito is %s',
    async (incognito) => {
      const normal = layout(1, [item('shared', 'https://first.test/pin')]);
      const saved = layout(2, [item('shared', duplicateUrl, 10)], { incognito });
      const first = { windowId: 1, layoutId: ID(1) };
      const second = { windowId: 2, layoutId: ID(2) };
      const t = setup({
        windows: { 1: [tab(50)], 2: [pinned(10, 2, duplicateUrl, { incognito })] },
        incognito: incognito ? [2] : [],
        local: {
          [LAYOUTS_KEY]: incognito
            ? stored([normal], [first])
            : stored([normal, saved], [first, second]),
        },
        session: {
          [ALIVE_KEY]: true,
          [INCOGNITO_LAYOUTS_KEY]: incognito ? stored([saved], [second]) : undefined,
        },
      });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      t.resync(2, [pinned(20, 2, duplicateUrl, { incognito })]);
      await pins.afterFlush([2], (id) => id === 20);
      pins.onReplaced(pinned(20, 2, duplicateUrl, { incognito }), 10);
      await settle();
      expect(rows(pins.layoutOf(1))).toEqual([['shared', null]]);
      expect(rows(pins.layoutOf(2))).toEqual([['shared', 20]]);
      const local = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
      const normalLayout = local.layouts.find((l) => l.id === ID(1));
      expect(normalLayout && rows(normalLayout)).toEqual([['shared', null]]);
      if (incognito) {
        expect(JSON.stringify(t.local.sets)).not.toContain(duplicateUrl);
        expect(JSON.stringify(pins.syncWorkspaces())).not.toContain(duplicateUrl);
        expect(t.session.data.get(INCOGNITO_LAYOUTS_KEY)).toMatchObject({
          layouts: [{ pinned: [{ id: 'shared', tabId: 20 }] }],
        });
      }
    },
  );

  it('leaves a late replacement in a different window as a regular new pin', async () => {
    const { t, pins } = await duplicateFolder(1, 1);
    t.resync(1, []);
    t.resync(2, [duplicateTab(20, 2)]);
    await pins.afterFlush([1, 2]);
    const targetRows = rows(pins.layoutOf(2));
    pins.onReplaced(duplicateTab(20, 2), 10);
    await settle();
    expect(rows(pins.layoutOf(1))).toEqual([['i10', null]]);
    expect(rows(pins.layoutOf(2))).toEqual(targetRows);
    expect(targetRows).toContainEqual([expect.any(String), 20]);
  });

  it.each(['nothing', 'edit', 'same-window openItem', 'other-window openItem', 'native arrival'])(
    'keeps query provenance when the pass queued before its flush is %s',
    async (earlier) => {
      const saved = layout(1, [
        item('i10', duplicateUrl, 10),
        item('i11', duplicateUrl, 11),
        item('idorm', 'https://c.com/'),
      ]);
      const other = layout(2, [item('ix', 'https://x.com/', 30), item('iy', 'https://y.com/')]);
      const t = setup({
        windows: {
          1: [duplicateTab(10), duplicateTab(11)],
          2: [pinned(30, 2, 'https://x.com/')],
        },
        local: {
          [LAYOUTS_KEY]: stored(
            [saved, other],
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
      const gate = Promise.withResolvers<{ id: number }>();
      t.deps.tabsApi.create = () => gate.promise;
      const same = earlier === 'same-window openItem';
      const opening = pins.openItem(same ? 1 : 2, same ? 'idorm' : 'iy');
      await vi.advanceTimersByTimeAsync(0);
      const edits: Promise<void>[] = [];
      const edit = () => edits.push(pins.mutate(1, (l) => ({ ...l, name: 'Renamed' })));
      if (earlier === 'edit' || earlier === 'native arrival') edit();
      t.resync(1, [duplicateTab(20), duplicateTab(11)]);
      const flushed = pins.afterFlush([1], (id) => id === 20);
      if (earlier === 'native arrival') pins.keepAdoptedPin(20);
      gate.resolve({ id: 999 });
      await Promise.all([opening, flushed, ...edits]);
      pins.onReplaced(duplicateTab(20), 10);
      await vi.advanceTimersByTimeAsync(0);

      const result = rows(pins.layoutOf(1));
      if (earlier === 'native arrival') {
        // The user's own pin keeps its row; the unverified original stays dormant.
        expect(result).toContainEqual(['i10', null]);
        expect(result).toContainEqual([expect.any(String), 20]);
      } else {
        expect(result.slice(0, 2)).toEqual([
          ['i10', 20],
          ['i11', 11],
        ]);
      }
      expect(result.filter(([, id]) => id === 20)).toHaveLength(1);
    },
  );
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

it('R5: a query pin expires even when an earlier pass waits behind a user command', async () => {
  const url = 'https://same.test/pin';
  const saved = layout(1, [item('i10', url, 10)]);
  const t = setup({
    windows: { 1: [pinned(10, 1, url)] },
    local: { [LAYOUTS_KEY]: stored([saved], [{ layoutId: ID(1), windowId: 1 }]) },
    session: { [ALIVE_KEY]: true },
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  const t20 = pinned(20, 1, url);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const blocking = pins.restoreLayout(async () => {
    started.resolve();
    await gate.promise;
  });
  await started.promise;
  const edit = pins.mutate(1, (l) => ({ ...l, name: 'Renamed' }));
  t.resync(1, [t20]);
  const flush = pins.afterFlush([1], (id) => id === 20);
  await vi.advanceTimersByTimeAsync(5001);
  gate.resolve();
  await Promise.all([blocking, edit, flush]);

  // A prior query-only candidate cannot authorize removal after its first 5-second deadline.
  const provisional = flattenItems(pins.layoutOf(1))
    .map((i) => [i.id, i.tabId])
    .find(([, id]) => id === 20)?.[0];
  expect(provisional).toEqual(expect.any(String));
  pins.onReplaced(t20, 10);
  await vi.advanceTimersByTimeAsync(0);
  expect(flattenItems(pins.layoutOf(1)).map((i) => [i.id, i.tabId])).toContainEqual([
    provisional,
    20,
  ]);
});

it('R6: a wake while a replacement is held preserves the last saved panel order', async () => {
  const a = pinned(10, 1, 'https://a.test/');
  const b = pinned(11, 1, 'https://b.test/');
  const c = pinned(12, 1, 'https://c.test/');
  const saved = layout(1, [item('a', a.url, 10), item('b', b.url, 11), item('c', c.url, 12)]);
  const t = setup({
    windows: { 1: [a, b, c] },
    local: { [LAYOUTS_KEY]: stored([saved], [{ layoutId: ID(1), windowId: 1 }]) },
    session: { [ALIVE_KEY]: true },
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  pins.deferReplacementAdoption(
    20,
    () => a,
    () => true,
    () => 10,
  );
  t.resync(1, [pinned(20, 1, a.url), b, c]);
  await pins.afterFlush([1]);
  await pins.mutate(1, (l) => ({ ...l, pinned: [0, 2, 1].map((i) => l.pinned[i] as PinNode) }));
  await settle();
  const disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
  expect(disk.layouts.flatMap(flattenItems).map((i) => i.id)).toEqual(['a', 'c', 'b']);
  const wake = setup({
    windows: { 1: [pinned(20, 1, a.url), b, c] },
    local: Object.fromEntries(t.local.data),
    session: Object.fromEntries(t.session.data),
  });
  const reopened = new PinManager(wake.deps);
  await reopened.loaded;
  await reopened.afterFlush([1]);
  await settle();
  expect(
    flattenItems(reopened.layoutOf(1))
      .map((i) => i.id)
      .filter((id) => ['a', 'b', 'c'].includes(id)),
  ).toEqual(['a', 'c', 'b']);
});

it('R9: an unverified replacement cannot bind an unrelated dormant row after worker wake', async () => {
  const original = 'https://original.test/pin';
  const unrelated = 'https://unrelated.test/saved';
  const a = pinned(10, 1, original);
  const replacement = pinned(20, 1, unrelated);
  const saved = layout(1, [item('original', original, 10), item('unrelated', unrelated)]);
  const t = setup({
    windows: { 1: [a] },
    local: { [LAYOUTS_KEY]: stored([saved], [{ layoutId: ID(1), windowId: 77 }]) },
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  pins.deferReplacementAdoption(
    20,
    () => a,
    () => true,
    () => 10,
  );
  t.resync(1, [replacement]);
  await pins.afterFlush([1]);
  await vi.advanceTimersByTimeAsync(300);
  const ids = (layout: WindowLayout) => flattenItems(layout).map((i) => [i.id, i.tabId]);
  expect(ids(pins.layoutOf(1))).toEqual([
    ['original', null],
    ['unrelated', null],
  ]);
  const wake = setup({
    windows: { 1: [replacement] },
    local: Object.fromEntries(t.local.data),
    session: Object.fromEntries(t.session.data),
  });
  const reopened = new PinManager(wake.deps);
  await reopened.loaded;
  await reopened.afterFlush([1]);
  await settle();
  expect(ids(reopened.layoutOf(1))).toContainEqual(['unrelated', null]);
});

it('R10: backup matching does not use an unverified replacement or erase a dormant original', async () => {
  const a = pinned(10, 1, 'https://original.test/pin');
  const replacement = pinned(20, 1, 'https://unrelated.test/held');
  const saved = layout(1, [item('original', a.url, 10)]);
  const t = setup({
    windows: { 1: [a] },
    local: { [LAYOUTS_KEY]: stored([saved], [{ layoutId: ID(1), windowId: 1 }]) },
    session: { [ALIVE_KEY]: true },
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  pins.deferReplacementAdoption(
    20,
    () => a,
    () => true,
    () => 10,
  );
  t.resync(1, [replacement]);
  await pins.afterFlush([1]);
  expect(flattenItems(pins.layoutOf(1)).map((i) => [i.id, i.tabId])).toEqual([['original', null]]);
  const backup = layout(9, [item('backup', replacement.url)], { name: 'Imported backup' });
  expect(await pins.restoreBackupLayouts([backup])).toBe(1);
  await settle();
  const disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
  expect(disk.layouts.flatMap(flattenItems)).toContainEqual(
    expect.objectContaining({ id: 'original', homeUrl: a.url, tabId: null }),
  );
  expect(pins.layoutOf(1).id).toBe(ID(1));
});

it('backup import keeps dormant rows of the plain layout it replaces', async () => {
  const live = pinned(10, 1, 'https://live.test/');
  const saved = layout(1, [item('live', live.url, 10), item('dormant', 'https://gone.test/')]);
  const t = setup({
    windows: { 1: [live] },
    local: { [LAYOUTS_KEY]: stored([saved], [{ layoutId: ID(1), windowId: 1 }]) },
    session: { [ALIVE_KEY]: true },
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  const backup = layout(9, [item('backup', live.url)], { name: 'Imported backup' });
  expect(await pins.restoreBackupLayouts([backup])).toBe(1);
  await settle();
  expect(pins.layoutOf(1).name).toBe('Imported backup');
  const disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
  expect(disk.layouts.flatMap(flattenItems)).toContainEqual(
    expect.objectContaining({ id: 'dormant', homeUrl: 'https://gone.test/', tabId: null }),
  );
});

describe('held state from the previous worker', () => {
  const b = pinned(11, 1, 'https://b.test/');
  const c = pinned(12, 1, 'https://c.test/');
  const replacement = pinned(20, 1, 'https://a.test/');
  const saved = layout(1, [
    item('a', 'https://a.test/'),
    item('c', c.url, 12),
    item('b', b.url, 11),
  ]);
  const wake = (held: unknown, session: Record<string, unknown> = {}) =>
    setup({
      windows: { 1: [replacement, b, c] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ layoutId: ID(1), windowId: 1 }]) },
      session: { [ALIVE_KEY]: true, [HELD_KEY]: held, ...session },
    });
  const entry = (until: number, sourceTabId: number | null = 10) => ({
    tabId: 20,
    windowId: 1,
    incognito: false,
    sourceTabId,
    until,
  });
  const order = [{ windowId: 1, layoutId: ID(1), incognito: false }];
  const ids = (p: PinManager) => flattenItems(p.layoutOf(1)).map((i) => i.id);
  const tabIds = (p: PinManager) => flattenItems(p.layoutOf(1)).map((i) => i.tabId);

  it('loads the stored shape, and lets go and clears it at the deadline', async () => {
    const t = wake({ order, replacements: [entry(Date.now() + 3000)] });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(2000);
    expect(ids(pins)).toEqual(['a', 'c', 'b']);
    expect(tabIds(pins)).not.toContain(20);
    expect(t.moves).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(tabIds(pins)).toEqual([null, 12, 11, 20]);
    await settle();
    expect(t.store.order(1)).toEqual([12, 11, 20]);
    expect(t.session.data.get(HELD_KEY)).toEqual({ order: [], replacements: [] });
  });

  it('keeps stored entries when a replacement arrives before load has read them', async () => {
    const stale = entry(Date.now() + 3000);
    const t = wake({ order, replacements: [stale, { ...stale, tabId: 21 }] });
    const pins = new PinManager(t.deps);
    pins.deferReplacementAdoption(
      20,
      () => replacement,
      () => true,
      () => 15,
    );
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(0);
    expect(t.session.data.get(HELD_KEY)).toEqual({
      order,
      replacements: [
        { ...stale, sourceTabId: 15, until: Date.now() + 5000 },
        { ...stale, tabId: 21 },
      ],
    });
  });

  it('drops an expired replacement on load', async () => {
    const t = wake({ order: [], replacements: [entry(Date.now())] });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(tabIds(pins)).toContain(20);
    expect(t.session.data.get(HELD_KEY)).toEqual({ order: [], replacements: [] });
  });

  it('keeps restart matching off a released replacement', async () => {
    const until = Date.now() + 30_000;
    const t = wake(
      { order: [], replacements: [entry(until, null)] },
      { [LATE_KEY]: { until, candidates: [], matched: [1] } },
    );
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    // Adopted as a new row; the dormant row with the same URL stays dormant.
    expect(flattenItems(pins.layoutOf(1)).find((i) => i.id === 'a')?.tabId).toBeNull();
    expect(tabIds(pins)).toContain(20);
  });

  it.each([
    null,
    'x',
    7,
    [],
    { order: 1, replacements: 'x' },
    { order: [null, 1, {}], replacements: [null, 1, {}, { ...entry(1e15), windowId: 'x' }] },
    { order: [{ ...order[0], layoutId: ID(9) }], replacements: [{ ...entry(1e15), incognito: 1 }] },
  ])('treats a malformed value as empty: %j', async (held) => {
    const t = wake(held);
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(tabIds(pins)).toContain(20);
    expect(pins.layoutOf(1).id).toBe(ID(1));
  });

  it('writes ids and a flag only, to session storage, for an incognito window', async () => {
    const tabs = [10, 11, 12].map((id) =>
      pinned(id, 1, `https://secret${id}.test/`, { incognito: true }),
    );
    const t = setup({ windows: { 1: tabs }, incognito: [1], session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    let scope: TabInfo | undefined;
    const until = Date.now() + 5000;
    const release = pins.deferReplacementAdoption(
      20,
      () => scope,
      () => true,
      () => 10,
    );
    // The window is only known once a flush has read the new tab.
    scope = pinned(20, 1, 'https://secret20.test/', { incognito: true });
    t.resync(1, [scope, ...tabs.slice(1)]);
    await pins.afterFlush([1]);
    await pins.mutate(1, (l) => ({ ...l, pinned: [0, 2, 1].map((i) => l.pinned[i] as PinNode) }));
    await settle();
    expect(t.session.data.get(HELD_KEY)).toEqual({
      order: [{ windowId: 1, layoutId: pins.layoutOf(1).id, incognito: true }],
      replacements: [{ tabId: 20, windowId: 1, incognito: true, sourceTabId: 10, until }],
    });
    expect(t.local.data.has(HELD_KEY)).toBe(false);
    expect(JSON.stringify(Object.fromEntries(t.local.data))).not.toContain('secret');
    release();
    await settle();
    expect(t.session.data.get(HELD_KEY)).toEqual({ order: [], replacements: [] });
  });
});

it('N1: expired persisted active hold still keeps replacement out of cold pairing', async () => {
  const original = 'https://original.test/pin';
  const unrelated = 'https://unrelated.test/saved';
  const a = pinned(10, 1, original);
  const replacement = pinned(20, 1, unrelated);
  const saved = layout(1, [item('original', original, 10), item('unrelated', unrelated)]);
  const t = setup({
    windows: { 1: [a] },
    local: { [LAYOUTS_KEY]: stored([saved], [{ layoutId: ID(1), windowId: 77 }]) },
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  const until = Date.now() + 5000;
  pins.deferReplacementAdoption?.(
    20,
    () => a,
    () => true,
    () => 10,
    until,
  );
  t.resync(1, [replacement]);
  await pins.afterFlush([1]);
  await vi.advanceTimersByTimeAsync(300);
  const persisted = Object.fromEntries(t.session.data);
  if (typeof pins.deferReplacementAdoption === 'function' && 'vc:held' in persisted) {
    expect(persisted['vc:held']).toMatchObject({
      replacements: [{ tabId: 20, windowId: 1, incognito: false, sourceTabId: 10, until }],
    });
  }
  vi.clearAllTimers();
  vi.setSystemTime(until + 1);
  const wake = setup({
    windows: { 1: [replacement] },
    local: Object.fromEntries(t.local.data),
    session: persisted,
  });
  const reopened = new PinManager(wake.deps);
  await reopened.loaded;
  await reopened.afterFlush([1]);
  await settle();
  expect(flattenItems(reopened.layoutOf(1))).toContainEqual(
    expect.objectContaining({ id: 'unrelated', homeUrl: unrelated, tabId: null }),
  );
});

it('N4: a held replacement still counts toward the size of a backup matching window', async () => {
  const original = pinned(10, 1, 'https://original.test/start');
  const replacement = pinned(20, 1, 'https://replacement.test/now');
  const matched = pinned(11, 1, 'https://matched.test/');
  const unmatched = pinned(12, 1, 'https://unmatched.test/now');
  const home = 'https://unmatched.test/original-home';
  const saved = layout(1, [
    item('original', original.url, 10),
    item('matched', matched.url, 11),
    { ...item('unmatched', home, 12), lastUrl: unmatched.url },
  ]);
  const t = setup({
    windows: { 1: [original, matched, unmatched] },
    local: { [LAYOUTS_KEY]: stored([saved], [{ layoutId: ID(1), windowId: 1 }]) },
    session: { [ALIVE_KEY]: true },
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  pins.deferReplacementAdoption?.(
    20,
    () => original,
    () => true,
    () => 10,
  );
  t.resync(1, [replacement, matched, unmatched]);
  await pins.afterFlush([1]);
  expect(flattenItems(pins.layoutOf(1))).toContainEqual(
    expect.objectContaining({ id: 'unmatched', homeUrl: home, tabId: 12 }),
  );
  const backup = layout(9, [item('backup', matched.url)], { name: 'Imported backup' });
  expect(await pins.restoreBackupLayouts([backup])).toBe(1);
  await settle();
  const disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
  expect(disk.layouts.flatMap(flattenItems)).toContainEqual(
    expect.objectContaining({ id: 'unmatched', homeUrl: home, tabId: 12 }),
  );
  expect(disk.bindings).toEqual([{ layoutId: ID(1), windowId: 1 }]);
  const imported = disk.layouts.find((l) => l.name === 'Imported backup');
  expect(imported?.id).not.toBe(ID(1));
  expect(imported && flattenItems(imported)).toEqual([
    expect.objectContaining({ homeUrl: matched.url, tabId: null }),
  ]);
});

it('backup import carries unmatched live rows into the layout it restores', async () => {
  const extra = pinned(12, 1, 'https://extra.test/now');
  const a = pinned(10, 1, 'https://a.test/');
  const home = 'https://extra.test/home';
  const saved = layout(1, [
    { ...item('extra', home, 12), lastUrl: extra.url },
    item('a', a.url, 10),
  ]);
  const t = setup({
    windows: { 1: [extra, a] },
    local: { [LAYOUTS_KEY]: stored([saved], [{ layoutId: ID(1), windowId: 1 }]) },
    session: { [ALIVE_KEY]: true },
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  const backup = layout(9, [], {
    pinned: [
      {
        kind: 'folder',
        id: 'f',
        name: 'F',
        icon: 'folder',
        collapsed: false,
        children: [item('a2', a.url)],
      },
    ],
  });
  expect(await pins.restoreBackupLayouts([backup])).toBe(1);
  await settle();
  const l = pins.layoutOf(1);
  expect(flattenItems(l)).toContainEqual(
    expect.objectContaining({ id: 'extra', homeUrl: home, tabId: 12 }),
  );
  const f = l.pinned.find((n) => n.kind === 'folder');
  // The carried row, not the restored one, gives way to Chrome's order, like a new pin.
  expect(f?.kind === 'folder' && f.children.map((n) => n.kind === 'item' && n.tabId)).toEqual([
    12, 10,
  ]);
  expect(t.moves).toEqual([]);
  expect(pins.setups()).toHaveLength(0);
});

it('backup import keeps an unmatched live row as a setup when the restored layout is full', async () => {
  const a = pinned(10, 1, 'https://a.test/');
  const extra = pinned(12, 1, 'https://extra.test/now');
  const saved = layout(1, [item('a', a.url, 10), item('extra', 'https://extra.test/home', 12)]);
  const t = setup({
    windows: { 1: [a, extra] },
    local: { [LAYOUTS_KEY]: stored([saved], [{ layoutId: ID(1), windowId: 1 }]) },
    session: { [ALIVE_KEY]: true },
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  const full = Array.from({ length: MAX_ITEMS - 1 }, (_, i) =>
    item(`x${i}`, `https://x${i}.test/`),
  );
  const backup = layout(9, [item('a2', a.url), ...full], { name: 'Full' });
  expect(await pins.restoreBackupLayouts([backup])).toBe(1);
  await settle();
  expect(pins.layoutOf(1).name).toBe('Full');
  const disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
  expect(disk.layouts.flatMap(flattenItems)).toContainEqual(
    expect.objectContaining({ id: 'extra', homeUrl: 'https://extra.test/home', tabId: null }),
  );
});

it('an expired hold loaded during restart grace still allows ordinary adoption', async () => {
  const until = Date.now() + 30_000;
  const b = pinned(20, 1, 'https://a.test/');
  const t = setup({
    windows: { 1: [b] },
    local: {
      [LAYOUTS_KEY]: stored([layout(1, [item('a', b.url)])], [{ layoutId: ID(1), windowId: 1 }]),
    },
    session: {
      [ALIVE_KEY]: true,
      [LATE_KEY]: { until, candidates: [], matched: [1] },
      [HELD_KEY]: {
        order: [],
        replacements: [
          { tabId: 20, windowId: 1, incognito: false, sourceTabId: 10, until: Date.now() - 1 },
        ],
      },
    },
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  const items = flattenItems(pins.layoutOf(1));
  expect(items.map((i) => i.tabId)).toEqual([null, 20]);
  expect(items[0]?.id).toBe('a');
  expect(t.session.data.get(HELD_KEY)).toMatchObject({
    replacements: [{ tabId: 20, sourceTabId: null, until }],
  });
});

describe('unread windows', () => {
  const tabs = [10, 11, 12].map((id) => pinned(id, 1, `https://t${id}.test/`));
  const saved = layout(
    1,
    tabs.map((t) => item(`i${t.id}`, t.url, t.id)),
  );
  const start = (move?: () => Promise<void>) => {
    const unread = new Set<number>();
    const t = setup({
      windows: { 1: tabs },
      local: { [LAYOUTS_KEY]: stored([saved], [{ layoutId: ID(1), windowId: 1 }]) },
      session: { [ALIVE_KEY]: true },
      move,
    });
    t.deps.unread = () => unread;
    return { ...t, unread, pins: new PinManager(t.deps) };
  };
  const ids = (pins: PinManager) => flattenItems(pins.layoutOf(1)).map((i) => i.id);
  const toEnd = (l: WindowLayout) => ({
    ...l,
    pinned: [...l.pinned.slice(1), ...l.pinned.slice(0, 1)],
  });

  it('applies a panel reorder to Chrome once the window has been read', async () => {
    const t = start();
    await t.pins.loaded;
    await settle();
    t.unread.add(1);
    await t.pins.mutate(1, toEnd);
    await settle();
    expect(t.moves).toEqual([]);
    t.unread.clear();
    await t.pins.afterFlush([]);
    await settle();
    expect(ids(t.pins)).toEqual(['i11', 'i12', 'i10']);
    expect(t.store.order(1)).toEqual([11, 12, 10]);
  });

  it('keeps a panel reorder whose moves time out while the window is unread', async () => {
    const t = start(async () => {});
    await t.pins.loaded;
    await settle();
    await t.pins.mutate(1, toEnd);
    t.unread.add(1);
    await settle();
    t.unread.clear();
    await t.pins.afterFlush([]);
    await settle();
    expect(ids(t.pins)).toEqual(['i11', 'i12', 'i10']);
  });

  it('a held panel reorder whose moves all fail does not undo a later native drag', async () => {
    const t = start(async () => {
      throw new Error('Tabs cannot be edited right now');
    });
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    await t.pins.loaded;
    await settle();
    t.unread.add(1);
    await t.pins.mutate(1, toEnd);
    t.unread.clear();
    await t.pins.afterFlush([]);
    await vi.advanceTimersByTimeAsync(10_000);
    const attempted = t.moves.length;
    expect(attempted).toBeGreaterThan(0);
    expect(ids(t.pins)).toEqual(['i11', 'i12', 'i10']);
    t.resync(1, [tabs[1], tabs[0], tabs[2]] as TabInfo[]);
    await t.pins.afterFlush([1]);
    await settle();
    expect(ids(t.pins)).toEqual(['i11', 'i10', 'i12']);
    expect(t.moves).toHaveLength(attempted);
  });

  it.each([1, 2])(
    'a cross-window move seen while window %i is unread keeps the row in its folder',
    async (stale) => {
      const a = pinned(10, 1, 'https://a.test/');
      const b = pinned(11, 1, 'https://b.test/');
      const c = pinned(20, 2, 'https://c.test/');
      const box: PinNode = {
        kind: 'folder',
        id: 'f',
        name: 'F',
        icon: 'folder',
        collapsed: false,
        children: [item('ia', a.url, 10)],
      };
      const src = { ...layout(1, [item('ib', b.url, 11)]), pinned: [box, item('ib', b.url, 11)] };
      const dst = layout(2, [item('ic', c.url, 20)]);
      const t = setup({
        windows: { 1: [a, b], 2: [c] },
        local: {
          [LAYOUTS_KEY]: stored(
            [src, dst],
            [
              { layoutId: ID(1), windowId: 1 },
              { layoutId: ID(2), windowId: 2 },
            ],
          ),
        },
        session: { [ALIVE_KEY]: true },
      });
      const unread = new Set<number>();
      t.deps.unread = () => unread;
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      // An outdated read shows the tab in window 2; its return to window 1 is still unread.
      unread.add(stale);
      t.resync(1, [b]);
      t.resync(2, [c, { ...a, windowId: 2 }]);
      await pins.afterFlush([1, 2]);
      unread.clear();
      t.resync(1, [a, b]);
      t.resync(2, [c]);
      await pins.afterFlush([1, 2]);
      await settle();
      expect(pins.layoutOf(1).pinned).toMatchObject([
        { id: 'f', children: [{ id: 'ia', tabId: 10 }] },
        { id: 'ib', tabId: 11 },
      ]);
      expect(flattenItems(pins.layoutOf(2)).map((i) => i.id)).toEqual(['ic']);
    },
  );

  it('a rename does not hold the order against a later native drag', async () => {
    const t = start();
    await t.pins.loaded;
    await settle();
    t.unread.add(1);
    await t.pins.mutate(1, (l) => ({ ...l, name: 'Renamed' }));
    t.unread.clear();
    t.resync(1, [tabs[1], tabs[0], tabs[2]] as TabInfo[]);
    await t.pins.afterFlush([1]);
    await settle();
    expect(ids(t.pins)).toEqual(['i11', 'i10', 'i12']);
    expect(t.moves).toEqual([]);
  });
});

it.each([false, true])(
  'Q3: accepts a native drag once a fresh read confirms the latest panel order (wake: %s)',
  async (wake) => {
    const [a, b, c] = [10, 11, 12].map((id) => pinned(id, 1, `https://t${id}.test/`)) as [
      TabInfo,
      TabInfo,
      TabInfo,
    ];
    const tabs = [a, b, c];
    const saved = layout(
      1,
      tabs.map((t) => item(`i${t.id}`, t.url, t.id)),
    );
    let chromeBusy = true;
    const t = setup({
      windows: { 1: tabs },
      local: { [LAYOUTS_KEY]: stored([saved], [{ layoutId: ID(1), windowId: 1 }]) },
      session: { [ALIVE_KEY]: true },
      move: async (id, index) => {
        if (chromeBusy) throw new Error('Tabs cannot be edited right now');
        const native = t.store.snapshot(1).tabs.filter((tab) => tab.id !== id);
        native.splice(index, 0, t.store.get(id) as TabInfo);
        t.resync(1, native);
      },
    });
    const unread = new Set<number>();
    t.deps.unread = () => unread;
    let pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const swap = (l: WindowLayout) => {
      const [x, y, ...rest] = l.pinned;
      return x && y ? { ...l, pinned: [y, x, ...rest] } : l;
    };
    await pins.mutate(1, swap);
    await vi.advanceTimersByTimeAsync(10);
    const attempted = t.moves.length;
    expect(attempted).toBeGreaterThan(0);
    unread.add(1);
    await pins.mutate(1, swap);
    unread.clear();
    await pins.afterFlush([1]);
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([10, 11, 12]);
    expect(t.store.order(1)).toEqual([10, 11, 12]);
    const afterDrag = [a, c, b];
    if (wake) {
      await vi.advanceTimersByTimeAsync(300);
      vi.clearAllTimers();
      const revived = setup({
        windows: { 1: afterDrag },
        local: Object.fromEntries(t.local.data),
        session: Object.fromEntries(t.session.data),
      });
      pins = new PinManager(revived.deps);
      await pins.loaded;
      await vi.advanceTimersByTimeAsync(10);
      expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([10, 12, 11]);
      expect(revived.store.order(1)).toEqual([10, 12, 11]);
      expect(revived.moves).toEqual([]);
      return;
    }
    chromeBusy = false;
    t.resync(1, afterDrag);
    await pins.afterFlush([1]);
    await vi.advanceTimersByTimeAsync(10);
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([10, 12, 11]);
    expect(t.store.order(1)).toEqual([10, 12, 11]);
    expect(t.moves).toHaveLength(attempted);
  },
);

it('K1: publishes the moving marker before clearing a saved held order', async () => {
  const a = pinned(10, 1, 'https://a.test/');
  const b = pinned(11, 1, 'https://b.test/');
  const c = pinned(12, 1, 'https://c.test/');
  const replacement = pinned(20, 1, a.url);
  const heldKey = 'vc:held';
  const order = [{ windowId: 1, layoutId: ID(1), incognito: false }];
  const held = {
    order,
    replacements: [
      { tabId: 20, windowId: 1, incognito: false, sourceTabId: 10, until: Date.now() + 1000 },
    ],
  };
  const t = setup({
    windows: { 1: [replacement, b, c] },
    local: {
      [LAYOUTS_KEY]: stored(
        [layout(1, [item('a', a.url), item('c', c.url, 12), item('b', b.url, 11)])],
        [{ layoutId: ID(1), windowId: 1 }],
      ),
    },
    session: { [ALIVE_KEY]: true, [heldKey]: held },
  });
  const allowMoving = Promise.withResolvers<void>();
  const set = t.session.set;
  const commits: string[] = [];
  t.session.set = async (write) => {
    if (JSON.stringify(write[MOVING_KEY]) === '[1]') {
      await allowMoving.promise;
      commits.push('moving');
    }
    if (JSON.stringify(write[heldKey]) === '{"order":[],"replacements":[]}')
      commits.push('held-clear');
    await set(write);
  };
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await vi.advanceTimersByTimeAsync(1000);
  expect(t.session.data.get(heldKey)).toEqual(held);
  expect(t.moves).toEqual([]);
  allowMoving.resolve();
  await settle();
  expect(commits).toEqual(['moving', 'held-clear']);
  expect(t.store.order(1)).toEqual([12, 11, 20]);
});

it.each([false, true])(
  'keeps a saved panel order across a wake at the moving-to-held handoff (held write committed: %s)',
  async (committed) => {
    const a = pinned(10, 1, 'https://a.test/');
    const b = pinned(11, 1, 'https://b.test/');
    const c = pinned(12, 1, 'https://c.test/');
    const next = pinned(20, 1, a.url);
    const original = layout(1, [item('a', a.url, 10), item('b', b.url, 11), item('c', c.url, 12)]);
    const t = setup({
      windows: { 1: [a, b, c] },
      local: { [LAYOUTS_KEY]: stored([original], [{ windowId: 1, layoutId: original.id }]) },
      session: { [ALIVE_KEY]: true },
      move: async () => {
        throw new Error('Tabs cannot be edited right now');
      },
    });
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(0);
    await pins.mutate(1, (l) => {
      const [first, second, third] = l.pinned;
      if (!first || !second || !third) throw new Error('Missing saved pins');
      return { ...l, pinned: [first, third, second] };
    });
    await vi.advanceTimersByTimeAsync(300);
    const remainingOrder = (layout: WindowLayout) =>
      flattenItems(layout)
        .map((i) => i.id)
        .filter((id) => id === 'b' || id === 'c');
    expect(t.moves.length).toBeGreaterThan(0);
    expect(t.session.data.get(MOVING_KEY)).toEqual([1]);
    const saved = (t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts[0];
    if (!saved) throw new Error('Layout was never saved');
    expect(flattenItems(saved).map((i) => i.id)).toEqual(['a', 'c', 'b']);

    pins.deferReplacementAdoption(
      20,
      () => ({ windowId: 1, incognito: false }),
      () => true,
      () => 10,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(t.session.data.get(HELD_KEY)).toMatchObject({
      order: [],
      replacements: [{ tabId: 20 }],
    });
    const gate = Promise.withResolvers<void>();
    let pendingHeldOrder = false;
    const set = t.session.set;
    t.session.set = async (write) => {
      if ((write[HELD_KEY] as { order: unknown[] } | undefined)?.order.length) {
        pendingHeldOrder = true;
        await gate.promise;
      }
      await set(write);
    };
    t.resync(1, [next, b, c]);
    await pins.afterFlush([1]);
    await vi.advanceTimersByTimeAsync(0);
    expect(pendingHeldOrder).toBe(true);
    if (committed) {
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
    }
    const disk = Object.fromEntries(t.session.data);
    if (!committed) expect.soft(disk[MOVING_KEY]).toEqual([1]);
    vi.clearAllTimers();
    const wake = setup({
      windows: { 1: [next, b, c] },
      local: Object.fromEntries(t.local.data),
      session: disk,
    });
    const revived = new PinManager(wake.deps);
    await revived.loaded;
    await vi.advanceTimersByTimeAsync(6000);
    expect.soft(remainingOrder(revived.layoutOf(1))).toEqual(['c', 'b']);
    const persisted = (wake.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts[0];
    if (!persisted) throw new Error('Layout was never saved after wake');
    expect.soft(remainingOrder(persisted)).toEqual(['c', 'b']);
  },
);

it('retries a held replacement whose session write failed', async () => {
  const t = setup({
    windows: { 1: [pinned(10, 1, 'https://a.test/')] },
    session: { [ALIVE_KEY]: true },
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  const set = t.session.set;
  let fail = true;
  t.session.set = async (items) => {
    if (fail && HELD_KEY in items) {
      fail = false;
      throw new Error('session write failed');
    }
    return set(items);
  };
  pins.deferReplacementAdoption(
    20,
    () => ({ windowId: 1, incognito: false }),
    () => true,
    () => 10,
  );
  await vi.advanceTimersByTimeAsync(10);
  expect(fail).toBe(false);
  await pins.afterFlush([1]);
  await vi.advanceTimersByTimeAsync(10);
  expect(t.session.data.get(HELD_KEY)).toMatchObject({
    replacements: [{ tabId: 20, sourceTabId: 10 }],
  });
});
