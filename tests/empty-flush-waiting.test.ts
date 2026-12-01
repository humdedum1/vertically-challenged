import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startBackground } from '../src/background/index';
import {
  ALIVE_KEY,
  PinManager,
  type PinManagerDeps,
  REPLACEMENT_TIMEOUT_MS,
} from '../src/background/pins/pin-manager';
import { ChangeSet, TabStore } from '../src/background/tab-store';
import {
  flattenItems,
  LAYOUTS_KEY,
  type LayoutStore,
  type PinItem,
  type PinNode,
  type WindowLayout,
} from '../src/shared/layout';
import type { TabInfo, WindowInfo } from '../src/shared/types';

const api = vi.hoisted(() => {
  const event = () => ({ addListener: vi.fn() });
  const area = () => ({
    get: vi.fn(async (_key: unknown): Promise<Record<string, unknown>> => ({})),
    set: vi.fn(async (_values: Record<string, unknown>) => {}),
  });
  return {
    tabs: {
      get: vi.fn(),
      query: vi.fn(),
      move: vi.fn(async () => {}),
      onReplaced: { addListener: vi.fn<(l: (a: number, r: number) => void) => void>() },
      onAttached: {
        addListener: vi.fn<(l: (id: number, info: { newWindowId: number }) => void) => void>(),
      },
      onCreated: event(),
      onUpdated: event(),
      onRemoved: event(),
      onActivated: event(),
      onMoved: event(),
      onDetached: event(),
    },
    windows: {
      getAll: vi.fn(async () => [
        { id: 1, incognito: false, focused: true },
        { id: 2, incognito: false, focused: false },
      ]),
      onCreated: event(),
      onRemoved: event(),
      onFocusChanged: event(),
    },
    tabGroups: {
      query: vi.fn(async () => []),
      onCreated: event(),
      onUpdated: event(),
      onRemoved: event(),
      onMoved: event(),
    },
    runtime: {
      getManifest: () => ({ version: '1.0.0' }),
      onStartup: event(),
      onInstalled: event(),
      onMessage: event(),
      onConnect: event(),
    },
    alarms: {
      get: vi.fn(async () => undefined),
      clear: vi.fn(async () => {}),
      create: vi.fn(async () => {}),
      onAlarm: event(),
    },
    storage: { local: area(), session: area(), sync: area(), onChanged: event() },
    action: { onClicked: event(), setBadgeText: vi.fn(async () => {}) },
    sidePanel: { setPanelBehavior: vi.fn(async () => {}) },
    contextMenus: { onClicked: event() },
    commands: { onCommand: event() },
  };
});
vi.mock('wxt/browser', () => ({ browser: api }));

const must = <T>(value: T | undefined): T => {
  if (value === undefined) throw new Error('missing test value');
  return value;
};

const mkTab = (id: number, windowId = 1, url = `https://t${id}.test/`): TabInfo => ({
  id,
  windowId,
  title: `T${id}`,
  url,
  pinned: true,
  active: false,
  audible: false,
  muted: false,
  discarded: false,
  loading: false,
  groupId: -1,
  incognito: false,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  api.tabs.get.mockReset();
});
afterEach(() => vi.useRealTimers());

it('REPRO-1a: stale retryQuery timer empties pendingReplacementChecks and duplicates saved pin row', async () => {
  const id = 'l0000000001';
  const initial: LayoutStore = {
    v: 1,
    bindings: [{ layoutId: id, windowId: 1 }],
    layouts: [
      {
        id,
        name: null,
        incognito: false,
        lastUsed: 0,
        essentials: [],
        collapsed: [],
        pinned: [
          {
            kind: 'item',
            id: 'i10',
            tabId: 10,
            homeUrl: 'https://t10.test/',
            lastUrl: 'https://t10.test/',
            title: 'T10',
          },
          {
            kind: 'item',
            id: 'i11',
            tabId: 11,
            homeUrl: 'https://t11.test/',
            lastUrl: 'https://t11.test/',
            title: 'T11',
          },
        ],
      },
    ],
  };
  api.storage.local.get.mockImplementation(async (key) =>
    key === LAYOUTS_KEY ? { [LAYOUTS_KEY]: initial } : {},
  );
  api.storage.session.get.mockImplementation(async (key) => ({
    [key as string]: key === ALIVE_KEY,
  }));
  let w2FailOnce = true;
  let w1Tabs = [
    {
      id: 10,
      index: 0,
      windowId: 1,
      url: 'https://t10.test/',
      pinned: true,
      incognito: false,
      active: false,
      discarded: false,
    },
    {
      id: 11,
      index: 1,
      windowId: 1,
      url: 'https://t11.test/',
      pinned: true,
      incognito: false,
      active: false,
      discarded: false,
    },
  ];
  const w2Tabs = [
    {
      id: 200,
      index: 0,
      windowId: 2,
      url: 'https://t200.test/',
      pinned: false,
      incognito: false,
      active: true,
      discarded: false,
    },
  ];
  api.tabs.query.mockImplementation(async (q: { windowId?: number }) => {
    if (q.windowId === undefined) return [...w1Tabs, ...w2Tabs];
    if (q.windowId === 2) {
      if (w2FailOnce) {
        w2FailOnce = false;
        throw new Error('transient window 2 query failure');
      }
      return w2Tabs;
    }
    return w1Tabs;
  });

  startBackground();
  await vi.advanceTimersByTimeAsync(300);

  const replace = must(api.tabs.onReplaced.addListener.mock.calls[0]?.[0]);
  const attach = must(api.tabs.onAttached.addListener.mock.calls[0]?.[0]);

  // 1. Trigger a failed query on window 2 -> schedules 250ms retryQuery timer for window 2.
  attach(201, { newWindowId: 2 });
  await vi.advanceTimersByTimeAsync(30); // Flush 1 runs at +16ms; w2 fails, schedules timer at +250ms.

  // 2. At +50ms: 10->20 replacement in window 1; tabs.get(20) resolves (or rejects),
  //    but window 1's query doesn't list 20 yet -> re-queues pendingReplacementChecks!
  w1Tabs = [
    {
      id: 11,
      index: 0,
      windowId: 1,
      url: 'https://t11.test/',
      pinned: true,
      incognito: false,
      active: false,
      discarded: false,
    },
  ];
  api.tabs.get.mockResolvedValueOnce({
    id: 20,
    index: 0,
    windowId: 1,
    url: 'https://t10.test/',
    pinned: true,
    incognito: false,
    active: false,
    discarded: false,
  });
  replace(20, 10);
  await vi.advanceTimersByTimeAsync(50); // Flush 2 runs: w2 succeeds (retry timer still armed!), w1 lacks 20 -> re-queued in pendingReplacementChecks.

  // 3. Advance past w2's uncancelled 250ms retryQuery timer -> empty flush runs and WIPES pendingReplacementChecks!
  await vi.advanceTimersByTimeAsync(300);

  // 4. Now window 1's next resync lists tab 20 as pinned in window 1.
  w1Tabs = [
    {
      id: 20,
      index: 0,
      windowId: 1,
      url: 'https://t10.test/',
      pinned: true,
      incognito: false,
      active: false,
      discarded: false,
    },
    {
      id: 11,
      index: 1,
      windowId: 1,
      url: 'https://t11.test/',
      pinned: true,
      incognito: false,
      active: false,
      discarded: false,
    },
  ];
  attach(99, { newWindowId: 1 });
  await vi.advanceTimersByTimeAsync(REPLACEMENT_TIMEOUT_MS + 500);

  const stored = must(
    api.storage.local.set.mock.calls
      .map(([write]) => write[LAYOUTS_KEY] as LayoutStore | undefined)
      .filter((write) => write !== undefined)
      .at(-1),
  );
  const layout = must(stored.layouts.find((l) => l.id === id));
  const rows = flattenItems(layout).map((i) => [i.id, i.tabId]);
  // Expected: i10 rebound to 20, 2 rows total.
  // Bug: i10 stays dormant (null) and 20 is adopted as a duplicate 3rd row!
  expect(rows).toEqual([
    ['i10', 20],
    ['i11', 11],
  ]);
});

it('REPRO-2a: panel reorder on readable window skipped via waiting is rolled back after unread partner refreshes', async () => {
  const a = mkTab(10, 1, 'https://a.test/');
  const b = mkTab(11, 1, 'https://b.test/');
  const c = mkTab(12, 1, 'https://c.test/');
  const d = mkTab(20, 2, 'https://d.test/');

  const ID = (n: number) => `l${String(n).padStart(10, '0')}`;
  const item = (id: string, url: string, tabId: number | null): PinItem => ({
    kind: 'item',
    id,
    homeUrl: url,
    lastUrl: url,
    title: id,
    tabId,
  });
  const box: PinNode = {
    kind: 'folder',
    id: 'f',
    name: 'F',
    icon: 'folder',
    collapsed: false,
    children: [item('ia', a.url, 10)],
  };
  const w1Layout: WindowLayout = {
    id: ID(1),
    name: null,
    essentials: [],
    collapsed: [],
    incognito: false,
    lastUsed: 1,
    pinned: [box, item('ib', b.url, 11), item('ic', c.url, 12)],
  };
  const w2Layout: WindowLayout = {
    id: ID(2),
    name: null,
    essentials: [],
    collapsed: [],
    incognito: false,
    lastUsed: 2,
    pinned: [item('id', d.url, 20)],
  };

  const store = new TabStore();
  store.apply(
    new ChangeSet(),
    new Map([
      [1, [a, b, c]],
      [2, [d]],
    ]),
  );
  const localData = new Map<string, unknown>([
    [
      LAYOUTS_KEY,
      {
        v: 1,
        layouts: [w1Layout, w2Layout],
        bindings: [
          { layoutId: ID(1), windowId: 1 },
          { layoutId: ID(2), windowId: 2 },
        ],
      },
    ],
  ]);
  const sessionData = new Map<string, unknown>([[ALIVE_KEY, true]]);
  const makeArea = (m: Map<string, unknown>) => ({
    async get(k: string) {
      return m.has(k) ? { [k]: structuredClone(m.get(k)) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) m.set(k, structuredClone(v));
    },
  });
  const unread = new Set<number>();
  const resync = (w: number, tabs: TabInfo[]) => {
    const cs = new ChangeSet();
    cs.resync.add(w);
    store.apply(cs, new Map([[w, tabs]]));
  };
  const deps: PinManagerDeps = {
    store,
    ready: Promise.resolve(),
    tabsApi: {
      move: async (id, p) => {
        const t = must(store.get(id));
        const list = store.snapshot(t.windowId).tabs.filter((x) => x.id !== id);
        list.splice(p.index, 0, t);
        resync(t.windowId, list);
      },
      create: async () => ({ id: 999 }),
      update: async () => {},
      discard: async () => {},
      remove: async () => {},
    },
    storage: { local: makeArea(localData), session: makeArea(sessionData) },
    windows: (): WindowInfo[] => [
      { id: 1, incognito: false, focused: true },
      { id: 2, incognito: false, focused: false },
    ],
    unread: () => unread,
    broadcast: () => {},
    notice: () => {},
  };

  const pins = new PinManager(deps);
  await pins.loaded;
  await vi.advanceTimersByTimeAsync(1500);

  // Window 2 is unread; stale read shows tab 10 in window 2. Window 1 is READABLE.
  unread.add(2);
  resync(1, [b, c]);
  resync(2, [d, { ...a, windowId: 2 }]);
  await pins.afterFlush([1, 2]);

  // User reorders ib and ic in readable window 1 via panel: [F(ia), ic, ib].
  await pins.mutate(1, (l) => ({
    ...l,
    pinned: [must(l.pinned[0]), must(l.pinned[2]), must(l.pinned[1])],
  }));
  expect(flattenItems(pins.layoutOf(1)).map((i) => i.id)).toEqual(['ia', 'ic', 'ib']);

  // Window 2's fresh read completes; tab 10 is back in window 1, Chrome still has [a, b, c].
  unread.clear();
  resync(1, [a, b, c]);
  resync(2, [d]);
  await pins.afterFlush([1, 2]);
  await vi.advanceTimersByTimeAsync(1500);

  // Expected: user's panel reorder [ia, ic, ib] survives and moves Chrome to [10, 12, 11].
  // Bug: panel reorder is rolled back to [ia, ib, ic]!
  expect(flattenItems(pins.layoutOf(1)).map((i) => i.id)).toEqual(['ia', 'ic', 'ib']);
  expect(store.order(1)).toEqual([10, 12, 11]);
});

it('REPRO-2b: timed-out panel move retry on readable window skipped via waiting is rolled back', async () => {
  const a = mkTab(10, 1, 'https://a.test/');
  const b = mkTab(11, 1, 'https://b.test/');
  const c = mkTab(12, 1, 'https://c.test/');
  const d = mkTab(20, 2, 'https://d.test/');

  const ID = (n: number) => `l${String(n).padStart(10, '0')}`;
  const item = (id: string, url: string, tabId: number | null): PinItem => ({
    kind: 'item',
    id,
    homeUrl: url,
    lastUrl: url,
    title: id,
    tabId,
  });
  const w1Layout: WindowLayout = {
    id: ID(1),
    name: null,
    essentials: [],
    collapsed: [],
    incognito: false,
    lastUsed: 1,
    pinned: [item('ia', a.url, 10), item('ib', b.url, 11), item('ic', c.url, 12)],
  };
  const w2Layout: WindowLayout = {
    id: ID(2),
    name: null,
    essentials: [],
    collapsed: [],
    incognito: false,
    lastUsed: 2,
    pinned: [item('id', d.url, 20)],
  };

  const store = new TabStore();
  store.apply(
    new ChangeSet(),
    new Map([
      [1, [a, b, c]],
      [2, [d]],
    ]),
  );
  const localData = new Map<string, unknown>([
    [
      LAYOUTS_KEY,
      {
        v: 1,
        layouts: [w1Layout, w2Layout],
        bindings: [
          { layoutId: ID(1), windowId: 1 },
          { layoutId: ID(2), windowId: 2 },
        ],
      },
    ],
  ]);
  const sessionData = new Map<string, unknown>([[ALIVE_KEY, true]]);
  const makeArea = (m: Map<string, unknown>) => ({
    async get(k: string) {
      return m.has(k) ? { [k]: structuredClone(m.get(k)) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) m.set(k, structuredClone(v));
    },
  });
  const unread = new Set<number>();
  const resync = (w: number, tabs: TabInfo[]) => {
    const cs = new ChangeSet();
    cs.resync.add(w);
    store.apply(cs, new Map([[w, tabs]]));
  };
  let dropMove = true;
  const deps: PinManagerDeps = {
    store,
    ready: Promise.resolve(),
    tabsApi: {
      move: async (id, p) => {
        if (dropMove) return; // move produces no event -> triggers retry() after 1000ms
        const t = must(store.get(id));
        const list = store.snapshot(t.windowId).tabs.filter((x) => x.id !== id);
        list.splice(p.index, 0, t);
        resync(t.windowId, list);
      },
      create: async () => ({ id: 999 }),
      update: async () => {},
      discard: async () => {},
      remove: async () => {},
    },
    storage: { local: makeArea(localData), session: makeArea(sessionData) },
    windows: (): WindowInfo[] => [
      { id: 1, incognito: false, focused: true },
      { id: 2, incognito: false, focused: false },
    ],
    unread: () => unread,
    broadcast: () => {},
    notice: () => {},
  };

  const pins = new PinManager(deps);
  await pins.loaded;
  await vi.advanceTimersByTimeAsync(1500);

  // User reorders ib and ic in window 1 while both windows are readable; move drops -> retry timer armed.
  await pins.mutate(1, (l) => ({
    ...l,
    pinned: [must(l.pinned[0]), must(l.pinned[2]), must(l.pinned[1])],
  }));

  // Before the 1000ms retry timer fires, window 2 becomes unread and stale read shows tab 10 in window 2.
  unread.add(2);
  resync(1, [b, c]);
  resync(2, [d, { ...a, windowId: 2 }]);
  await pins.afterFlush([1, 2]);

  // Retry timer fires while window 1 is readable but in `waiting`!
  await vi.advanceTimersByTimeAsync(1100);

  // Now window 2's fresh read completes; moves work again.
  dropMove = false;
  unread.clear();
  resync(1, [a, b, c]);
  resync(2, [d]);
  await pins.afterFlush([1, 2]);
  await vi.advanceTimersByTimeAsync(1500);

  // Expected: panel reorder [ia, ic, ib] survives!
  // Bug: panel reorder is rolled back to [ia, ib, ic]!
  expect(flattenItems(pins.layoutOf(1)).map((i) => i.id)).toEqual(['ia', 'ic', 'ib']);
  expect(store.order(1)).toEqual([10, 12, 11]);
});

it('REPRO-1b: stale retryQuery timer empties pending.arrivals and lets a later replacement delete a native pin', async () => {
  const id = 'l0000000001';
  const initial: LayoutStore = {
    v: 1,
    bindings: [{ layoutId: id, windowId: 1 }],
    layouts: [
      {
        id,
        name: null,
        incognito: false,
        lastUsed: 0,
        essentials: [],
        collapsed: [],
        pinned: [
          {
            kind: 'item',
            id: 'i10',
            tabId: 10,
            homeUrl: 'https://t10.test/',
            lastUrl: 'https://t10.test/',
            title: 'T10',
          },
          {
            kind: 'item',
            id: 'i11',
            tabId: 11,
            homeUrl: 'https://t11.test/',
            lastUrl: 'https://t11.test/',
            title: 'T11',
          },
        ],
      },
    ],
  };
  api.storage.local.get.mockImplementation(async (key) =>
    key === LAYOUTS_KEY ? { [LAYOUTS_KEY]: initial } : {},
  );
  api.storage.session.get.mockImplementation(async (key) => ({
    [key as string]: key === ALIVE_KEY,
  }));
  let w2FailOnce = true;
  let w1Tabs = [
    {
      id: 10,
      index: 0,
      windowId: 1,
      url: 'https://t10.test/',
      pinned: true,
      incognito: false,
      active: false,
      discarded: false,
    },
    {
      id: 11,
      index: 1,
      windowId: 1,
      url: 'https://t11.test/',
      pinned: true,
      incognito: false,
      active: false,
      discarded: false,
    },
  ];
  const w2Tabs = [
    {
      id: 200,
      index: 0,
      windowId: 2,
      url: 'https://t200.test/',
      pinned: false,
      incognito: false,
      active: true,
      discarded: false,
    },
  ];
  api.tabs.query.mockImplementation(async (q: { windowId?: number }) => {
    if (q.windowId === undefined) return [...w1Tabs, ...w2Tabs];
    if (q.windowId === 2) {
      if (w2FailOnce) {
        w2FailOnce = false;
        throw new Error('transient window 2 query failure');
      }
      return w2Tabs;
    }
    return w1Tabs;
  });

  startBackground();
  await vi.advanceTimersByTimeAsync(300);

  const replace = must(api.tabs.onReplaced.addListener.mock.calls[0]?.[0]);
  const attach = must(api.tabs.onAttached.addListener.mock.calls[0]?.[0]);

  // 1. Trigger a failed query on window 2 -> arms 250ms retryQuery timer for window 2.
  attach(201, { newWindowId: 2 });
  await vi.advanceTimersByTimeAsync(30);

  // 2. Native tab 20 attaches to window 1, but window 1's query lags and omits 20 for now ->
  //    line 355 preserves 20 in pending.arrivals; w2's retry succeeds on this flush.
  attach(20, { newWindowId: 1 });
  await vi.advanceTimersByTimeAsync(50);

  // 3. Stale 250ms retryQuery timer for w2 fires an empty flush -> swaps pending and DROPS pending.arrivals={20}!
  await vi.advanceTimersByTimeAsync(300);

  // 4. Next resync of window 1 lists native tab 20 -> wrongly treated as queryOnly (entered into queryAdoptions)!
  w1Tabs = [
    {
      id: 11,
      index: 0,
      windowId: 1,
      url: 'https://t11.test/',
      pinned: true,
      incognito: false,
      active: false,
      discarded: false,
    },
    {
      id: 20,
      index: 1,
      windowId: 1,
      url: 'https://native20.test/',
      pinned: true,
      incognito: false,
      active: false,
      discarded: false,
    },
  ];
  attach(99, { newWindowId: 1 });
  await vi.advanceTimersByTimeAsync(50);

  // 5. Replacement 10 -> 20 arrives; because 20 lost native provenance, its native row is deleted as a copy!
  api.tabs.get.mockResolvedValueOnce({
    id: 20,
    index: 1,
    windowId: 1,
    url: 'https://native20.test/',
    pinned: true,
    incognito: false,
    active: false,
    discarded: false,
  });
  replace(20, 10);
  await vi.advanceTimersByTimeAsync(500);

  const stored = must(
    api.storage.local.set.mock.calls
      .map(([write]) => write[LAYOUTS_KEY] as LayoutStore | undefined)
      .filter((write) => write !== undefined)
      .at(-1),
  );
  const layout = must(stored.layouts.find((l) => l.id === id));
  const rows = flattenItems(layout);
  // Native arrival 20 must keep its own adopted row (not be deleted as a query-only replacement copy).
  expect(rows.some((i) => i.homeUrl === 'https://native20.test/')).toBe(true);
});
