import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startBackground } from '../src/background/index';
import { ALIVE_KEY, LATE_KEY } from '../src/background/pins/pin-manager';
import {
  findNode,
  flattenItems,
  LAYOUTS_KEY,
  type LayoutStore,
  type WindowLayout,
} from '../src/shared/layout';

const api = vi.hoisted(() => {
  const event = () => ({ addListener: vi.fn() });
  const area = () => ({
    get: vi.fn(async (_key: unknown): Promise<Record<string, unknown>> => ({})),
    set: vi.fn(async (_values: Record<string, unknown>) => {}),
  });
  return {
    tabs: {
      create: vi.fn(),
      get: vi.fn(),
      query: vi.fn(),
      update: vi.fn(async () => {}),
      move: vi.fn<(id: number, options: { index: number }) => Promise<void>>(async () => {}),
      onReplaced: {
        addListener: vi.fn<(listener: (added: number, removed: number) => void) => void>(),
      },
      onAttached: {
        addListener:
          vi.fn<(listener: (id: number, info: { newWindowId: number }) => void) => void>(),
      },
      onCreated: event(),
      onUpdated: event(),
      onRemoved: event(),
      onActivated: event(),
      onMoved: event(),
      onDetached: event(),
    },
    windows: {
      get: vi.fn(),
      getAll: vi.fn(async () => [{ id: 1, incognito: false, focused: true }]),
      update: vi.fn(async () => {}),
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
      id: 'fixture-extension',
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

const url = 'https://same.test/pin';
const home = 'https://same.test/home';
const itemId = (id: number) => `i${String(id).padStart(10, '0')}`;
const folderId = 'f0000000001';
const layoutId = 'l0000000001';
const tab = (id: number, index = 0) => ({
  id,
  index,
  windowId: 1,
  url,
  pinned: true,
  incognito: false,
  active: false,
  discarded: false,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  api.tabs.create.mockReset();
  api.tabs.get.mockReset();
  api.tabs.move.mockReset();
  api.tabs.update.mockReset();
  api.windows.get.mockReset().mockResolvedValue({ type: 'normal' });
  api.windows.getAll.mockReset().mockResolvedValue([{ id: 1, incognito: false, focused: true }]);
});
afterEach(() => vi.useRealTimers());

async function reviewFixture({
  dormantUrl,
  dormantInOtherWindow = false,
  grace = false,
  plain = false,
  peer,
  restoredStore,
  bootTabs,
}: {
  dormantUrl?: string;
  dormantInOtherWindow?: boolean;
  grace?: boolean;
  plain?: boolean;
  peer?: 'normal' | 'private' | 'unread';
  restoredStore?: LayoutStore;
  /** What the browser reports at startup, when it differs from the saved tabs. */
  bootTabs?: ReturnType<typeof tab>[];
} = {}) {
  const id = layoutId;
  const boot = [tab(10), tab(11, 1), tab(12, 2)];
  const row = (t: ReturnType<typeof tab>, homeUrl = t.url) => ({
    kind: 'item' as const,
    id: itemId(t.id),
    tabId: t.id,
    homeUrl,
    lastUrl: t.url,
    title: t.url,
  });
  const dormant = dormantUrl ? [{ ...row({ ...tab(90), url: dormantUrl }), tabId: null }] : [];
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
        pinned: plain
          ? boot.map((t) => row(t))
          : [
              {
                kind: 'folder',
                id: folderId,
                name: 'Saved',
                icon: 'folder',
                collapsed: false,
                children: boot.map((t) => row(t, t.id === 10 ? home : t.url)),
              },
              ...(dormantInOtherWindow ? [] : dormant),
            ],
      },
    ],
  };
  if (peer) {
    api.windows.getAll.mockResolvedValue([
      { id: 1, incognito: false, focused: true },
      { id: 2, incognito: peer === 'private', focused: false },
    ]);
    if (peer !== 'unread')
      boot.push(
        ...boot.map((t) => ({ ...t, id: t.id + 30, windowId: 2, incognito: peer === 'private' })),
      );
  }
  if (dormantInOtherWindow) {
    const otherId = 'l0000000002';
    const otherTab = { ...tab(40), windowId: 2 };
    api.windows.getAll.mockResolvedValueOnce([
      { id: 1, incognito: false, focused: true },
      { id: 2, incognito: false, focused: false },
    ]);
    initial.bindings.push({ layoutId: otherId, windowId: 2 });
    initial.layouts.push({
      id: otherId,
      name: null,
      incognito: false,
      lastUsed: 0,
      essentials: [],
      collapsed: [],
      pinned: [row(otherTab), ...dormant],
    });
    boot.push(otherTab);
  }
  api.storage.local.get.mockImplementation(async (key) =>
    key === LAYOUTS_KEY ? { [LAYOUTS_KEY]: restoredStore ?? initial } : {},
  );
  api.storage.session.get.mockImplementation(async (key) => {
    if (key === ALIVE_KEY) return { [ALIVE_KEY]: true };
    if (key === LATE_KEY && grace)
      return { [LATE_KEY]: { until: Date.now() + 60_000, candidates: [], matched: [1] } };
    return {};
  });
  api.tabs.query.mockReset().mockResolvedValue(bootTabs ?? boot);
  api.tabGroups.query.mockReset().mockResolvedValue([]);
  const emit = (event: { addListener: ReturnType<typeof vi.fn> }, ...args: unknown[]) => {
    const listener = event.addListener.mock.calls[0]?.[0];
    if (typeof listener !== 'function') throw new Error('Missing registered listener');
    return listener(...args);
  };
  startBackground();
  await vi.advanceTimersByTimeAsync(300);
  const panel = {
    name: 'vc-panel',
    sender: { id: 'fixture-extension' },
    postMessage: vi.fn(),
    onMessage: { addListener: vi.fn() },
    onDisconnect: { addListener: vi.fn() },
  };
  emit(api.runtime.onConnect, panel);
  const send = (message: unknown) => emit(panel.onMessage, message);
  await send({ type: 'subscribe', windowId: 1 });
  const messages = () => panel.postMessage.mock.calls.map(([m]) => m);
  const currentLayout = () => {
    const current = messages()
      .filter((m) => m.type === 'layout' && m.windowId === 1)
      .at(-1)?.layout;
    if (!current) throw new Error('No current panel layout');
    return current as LayoutStore['layouts'][number];
  };
  const layout = () => {
    const current = currentLayout();
    if (current.id !== id) throw new Error('Original layout is not bound');
    return current;
  };
  const rows = () => flattenItems(layout()).map((i) => [i.id.replace(/^i0+/, 'i'), i.tabId]);
  const attach = (tabs: ReturnType<typeof tab>[]) => {
    const newTab = { ...tab(99, tabs.length), pinned: false, url: 'https://attached.test/' };
    api.tabs.query.mockResolvedValue([...tabs, newTab]);
    emit(api.tabs.onAttached, 99, { newWindowId: 1 });
  };
  const replace = (added: number, removed: number) => emit(api.tabs.onReplaced, added, removed);
  return { layout, currentLayout, rows, emit, send, attach, replace, messages };
}

const advance = (ms = 300) => vi.advanceTimersByTimeAsync(ms);

it.each(['popup', 'app'])('skips resync reads for tab events in a %s window', async (type) => {
  const { emit, replace } = await reviewFixture();
  const other = { ...tab(80), windowId: 8 };
  api.windows.get.mockResolvedValue({ id: 8, type });
  api.tabs.query.mockClear();

  emit(api.tabs.onAttached, other.id, { newWindowId: 8, newPosition: 0 });
  await advance();
  emit(api.tabs.onUpdated, other.id, { pinned: true }, other);
  await advance();
  emit(api.tabs.onMoved, other.id, { windowId: 8, fromIndex: 1, toIndex: 0 });
  await advance();
  api.tabs.get.mockResolvedValueOnce(other);
  replace(other.id, 79);
  await advance();

  expect(api.tabs.query).not.toHaveBeenCalled();
});

it('does not queue an unlisted popup when the window lookup fails', async () => {
  const { emit } = await reviewFixture();
  api.windows.get
    .mockRejectedValueOnce(new Error('Window temporarily unavailable'))
    .mockResolvedValueOnce({ id: 8, type: 'popup' });
  api.tabs.query.mockClear();
  emit(api.tabs.onAttached, 80, { newWindowId: 8, newPosition: 0 });
  await advance();
  expect(api.tabs.query).not.toHaveBeenCalled();
});

it('resyncs an attached tab before a new normal window reaches the window list', async () => {
  const { emit } = await reviewFixture();
  api.tabs.query.mockClear().mockResolvedValue([{ ...tab(80), windowId: 8 }]);
  emit(api.tabs.onAttached, 80, { newWindowId: 8, newPosition: 0 });
  await advance();
  expect(api.tabs.query).toHaveBeenCalledWith({ windowId: 8 });
});

function savedLayout(): WindowLayout {
  const store = api.storage.local.set.mock.calls
    .map(([value]) => value[LAYOUTS_KEY] as LayoutStore | undefined)
    .filter((value): value is LayoutStore => value !== undefined)
    .at(-1);
  const saved = store?.layouts.find((layout) => layout.id === layoutId);
  if (!saved) throw new Error('Layout was never saved');
  return saved;
}

function moveTab(strip: ReturnType<typeof tab>[], id: number, index: number) {
  const fromIndex = strip.findIndex((t) => t.id === id);
  if (fromIndex < 0) throw new Error('Move targeted a missing tab');
  strip.splice(index, 0, ...strip.splice(fromIndex, 1));
  const next = strip.map((t, position) => ({ ...t, index: position }));
  api.tabs.query.mockResolvedValue(next);
  return { next, event: { windowId: 1, fromIndex, toIndex: index } };
}

function expectFolder(layout: WindowLayout, children: [number, number | null][]) {
  expect(layout.pinned[0]).toMatchObject({
    kind: 'folder',
    id: folderId,
    children: children.map(([id, tabId]) => ({
      id: itemId(id),
      tabId,
      homeUrl: id === 10 ? home : url,
    })),
  });
}

it('rebinds from a scoped read after the lookup fails without another tab event', async () => {
  const w = await reviewFixture();
  api.tabs.get.mockRejectedValueOnce(new Error('Lookup failed'));
  api.tabs.query.mockResolvedValue([tab(20), tab(11, 1), tab(12, 2)]);
  w.replace(20, 10);
  await advance(600);

  const expected: [number, number][] = [
    [10, 20],
    [11, 11],
    [12, 12],
  ];
  expectFolder(w.layout(), expected);
  expect(w.messages()).toContainEqual(
    expect.objectContaining({
      type: 'patch',
      patch: expect.objectContaining({ order: [20, 11, 12] }),
    }),
  );
  expectFolder(savedLayout(), expected);
  expect(flattenItems(savedLayout())).toHaveLength(3);
  expect(api.tabs.move).not.toHaveBeenCalled();
});

it('retries a failed window read during replacement without another tab event', async () => {
  const w = await reviewFixture();
  api.tabs.get.mockRejectedValueOnce(new Error('Lookup failed'));
  api.tabs.query
    .mockClear()
    .mockRejectedValueOnce(new Error('Window read failed'))
    .mockResolvedValue([tab(20), tab(11, 1), tab(12, 2)]);
  w.replace(20, 10);
  await advance(600);
  expect(api.tabs.query).toHaveBeenCalledExactlyOnceWith({ windowId: 1 });

  await advance(5500);
  expect(api.tabs.query.mock.calls).toEqual([[{ windowId: 1 }], [{ windowId: 1 }]]);
  expectFolder(w.layout(), [
    [10, 20],
    [11, 11],
    [12, 12],
  ]);
  expect(w.messages()).toContainEqual(
    expect.objectContaining({
      type: 'patch',
      patch: expect.objectContaining({ order: [20, 11, 12] }),
    }),
  );
});

it('rereads a replacement invalidated while another window holds the pin queue', async () => {
  const dormantUrl = 'https://saved.test/pin';
  const w = await reviewFixture({ dormantUrl, dormantInOtherWindow: true });
  const created = Promise.withResolvers<{ id: number }>();
  api.tabs.create.mockReturnValueOnce(created.promise);
  const opening = w.send({ type: 'pinOpen', windowId: 2, itemId: itemId(90) });
  await advance(10);
  expect(api.tabs.create).toHaveBeenCalledWith({
    windowId: 2,
    url: dormantUrl,
    pinned: true,
    active: true,
  });

  const tail = tab(20);
  let strip = [tail, tab(11, 1), tab(12, 2)];
  const otherStrip = [{ ...tab(40), windowId: 2 }];
  api.tabs.get.mockResolvedValueOnce(tail);
  api.tabs.query
    .mockClear()
    .mockImplementation(async ({ windowId }) => (windowId === 2 ? otherStrip : strip));
  w.replace(20, 10);
  await advance(400);
  expect(api.tabs.query).toHaveBeenCalledExactlyOnceWith({ windowId: 1 });

  const ordinaryTab = { ...tab(60, 3), pinned: false, url: 'https://new.test/' };
  strip = [...strip, ordinaryTab];
  // Child placement would make an unrelated window read on tab creation.
  api.storage.sync.get.mockResolvedValueOnce({ settings: { tabs: { childTabs: false } } });
  w.emit(api.tabs.onCreated, ordinaryTab);
  const opened = { ...tab(50, 1), windowId: 2, url: dormantUrl };
  otherStrip.push(opened);
  w.emit(api.tabs.onCreated, opened);
  created.resolve({ id: opened.id });
  await opening;
  await advance(6000);

  const expected: [number, number][] = [
    [10, 20],
    [11, 11],
    [12, 12],
  ];
  for (const layout of [w.layout(), savedLayout()]) {
    expectFolder(layout, expected);
    expect(flattenItems(layout)).toHaveLength(3);
  }
  expect(api.tabs.query.mock.calls.filter(([params]) => params.windowId === 1)).toHaveLength(2);
  expect(api.tabs.move).not.toHaveBeenCalled();
});

it.each([false, true])(
  'rebinds the original folder row after an early query-only hop and a rejected lookup (stale read lists unpinned tail: %s)',
  async (listed) => {
    const w = await reviewFixture();
    const tail = tab(30);
    const strip = [tail, tab(11, 1), tab(12, 2)];
    w.attach([tab(20), tab(11, 1), tab(12, 2)]);
    await advance();
    expect(w.rows()).toContainEqual(['i10', null]);
    const copy = w.rows().find(([, id]) => id === 20)?.[0];
    expect(copy).toEqual(expect.any(String));

    const intermediate = Promise.withResolvers<ReturnType<typeof tab>>();
    const final = Promise.withResolvers<ReturnType<typeof tab>>();
    const read = Promise.withResolvers<(typeof tail)[]>();
    api.tabs.get.mockReturnValueOnce(intermediate.promise).mockReturnValueOnce(final.promise);
    api.tabs.query.mockReturnValueOnce(read.promise);
    w.replace(20, 10);
    w.replace(30, 20);
    await advance(100);
    intermediate.reject(new Error('Intermediate disappeared'));
    final.reject(new Error('Lookup failed'));
    expect(flattenItems(w.layout())).toContainEqual(
      expect.objectContaining({ id: itemId(10), homeUrl: home }),
    );
    expect(w.rows().some(([id]) => id === copy)).toBe(true);
    api.tabs.query.mockResolvedValue(strip);
    w.emit(api.tabs.onUpdated, 30, { pinned: true }, tail);
    read.resolve(
      listed ? [...strip.slice(1), { ...tail, pinned: false, index: 2 }] : strip.slice(1),
    );
    await advance(5600);
    for (const layout of [w.layout(), savedLayout()]) {
      expectFolder(layout, [
        [10, 30],
        [11, 11],
        [12, 12],
      ]);
      expect(flattenItems(layout)).toHaveLength(3);
    }
    expect(api.tabs.move).not.toHaveBeenCalled();
  },
);

it.each(['native', 'panel'])('keeps an intermediate row with %s provenance', async (provenance) => {
  const w = await reviewFixture();
  const hop = tab(20, 3);
  if (provenance === 'native') {
    w.emit(api.tabs.onCreated, hop);
    await advance();
  }
  w.attach([hop, tab(11, 1), tab(12, 2)].map((t, index) => ({ ...t, index })));
  await advance();
  const row = flattenItems(w.layout()).find((item) => item.tabId === 20);
  if (!row) throw new Error('Intermediate was never adopted');
  if (provenance === 'panel') {
    await w.send({
      type: 'pinMove',
      windowId: 1,
      toWindowId: 1,
      nodeId: row.id,
      dest: { zone: 'essentials', index: 0 },
    });
  }
  api.tabs.get
    .mockRejectedValueOnce(new Error('Intermediate disappeared'))
    .mockResolvedValueOnce(tab(30));
  api.tabs.query.mockResolvedValue([tab(30), tab(11, 1), tab(12, 2)]);
  w.replace(20, 10);
  w.replace(30, 20);
  await advance(5600);
  for (const layout of [w.layout(), savedLayout()]) {
    expect(flattenItems(layout)).toContainEqual(
      expect.objectContaining({ id: row.id, homeUrl: row.homeUrl }),
    );
    expect(flattenItems(layout)).toContainEqual(
      expect.objectContaining({ id: itemId(10), tabId: null, homeUrl: home }),
    );
    expect(flattenItems(layout).filter((item) => item.tabId === 30)).toHaveLength(1);
    if (provenance === 'panel') expect(layout.essentials.map((item) => item.id)).toContain(row.id);
  }
});

const stablePins = () => [tab(11), tab(12, 1)];
const originalRow = (layout: WindowLayout) => findNode(layout, itemId(10))?.node;

it.each([
  { claim: 'pending', competitor: true },
  { claim: 'pending', competitor: false },
  { claim: 'none', competitor: true },
  { claim: 'expired', competitor: true },
])(
  '9697 pairs restart arrivals with a $claim claim (same URL arrival: $competitor)',
  async ({ claim, competitor }) => {
    const otherUrl = 'https://unrelated.test/pin';
    const w = await reviewFixture({ dormantUrl: otherUrl, grace: true });
    w.attach(stablePins());
    await advance();
    expect(w.rows()).toContainEqual(['i10', null]);
    const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
    if (claim !== 'none') {
      api.tabs.get.mockReturnValueOnce(lookup.promise);
      w.replace(20, 10);
      await advance(claim === 'expired' ? 5100 : 300);
    }

    const arrivals = [
      ...stablePins(),
      ...(competitor ? [tab(60, 2)] : []),
      { ...tab(70, competitor ? 3 : 2), url: otherUrl },
    ];
    w.attach(arrivals);
    await advance();
    expect(w.rows()).toContainEqual(['i90', 70]);
    if (claim === 'pending') {
      const tail = tab(20);
      api.tabs.query.mockResolvedValue([
        tail,
        ...arrivals.map((t) => ({ ...t, index: t.index + 1 })),
      ]);
      lookup.resolve(tail);
      await advance();
      expect(w.rows()).toContainEqual(['i10', 20]);
      expect(w.rows().filter(([, id]) => id === 20)).toEqual([['i10', 20]]);
      if (competitor) expect(w.rows().filter(([, id]) => id === 60)).toHaveLength(1);
    } else expect(w.rows()).toContainEqual(['i10', 60]);
    for (const layout of [w.layout(), savedLayout()]) {
      expect(originalRow(layout)).toMatchObject({
        id: itemId(10),
        homeUrl: home,
        tabId: claim === 'pending' ? 20 : 60,
      });
      expect(findNode(layout, itemId(90))?.node).toMatchObject({ tabId: 70 });
    }
  },
);

it.each([
  { timing: 'before loss expiry', wait: 900 },
  { timing: 'after loss expiry', wait: 1100 },
  { timing: 'after source deletion', wait: 1100 },
  { timing: 'after chain expiry', wait: 5100 },
])('9710 verifies the tail $timing', async ({ timing, wait }) => {
  const w = await reviewFixture();
  w.attach(stablePins());
  await advance(4000);
  expect(originalRow(w.layout())).toMatchObject({ tabId: null });
  const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(lookup.promise);
  w.replace(20, 10);
  await advance(wait);
  const deleted = timing === 'after source deletion';
  if (deleted) {
    await w.send({ type: 'pinRemove', windowId: 1, itemId: itemId(10), mode: 'unpin' });
    expect(originalRow(w.layout())).toBeUndefined();
  }
  const tail = tab(20);
  api.tabs.query.mockClear().mockResolvedValue([tail, tab(11, 1), tab(12, 2)]);
  lookup.resolve(tail);
  await advance();
  expect(api.tabs.query).toHaveBeenCalledWith({ windowId: 1 });
  for (const layout of [w.layout(), savedLayout()]) {
    const separate = deleted || timing === 'after chain expiry';
    if (deleted) expect(originalRow(layout)).toBeUndefined();
    else expect(originalRow(layout)).toMatchObject({ tabId: separate ? null : 20, homeUrl: home });
    const tailRows = flattenItems(layout).filter((row) => row.tabId === 20);
    expect(tailRows).toHaveLength(1);
    if (separate) expect(tailRows[0]?.id).not.toBe(itemId(10));
  }
});

it('does not reclaim a source row that the user reopened during verification', async () => {
  const w = await reviewFixture();
  w.attach(stablePins());
  await advance();
  const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(lookup.promise);
  w.replace(20, 10);
  await advance();

  const reopened = tab(50, 2);
  api.tabs.create.mockResolvedValueOnce(reopened);
  await w.send({ type: 'pinOpen', windowId: 1, itemId: itemId(10) });
  w.attach([...stablePins(), reopened]);
  await advance();
  expect(originalRow(w.layout())).toMatchObject({ tabId: 50 });
  w.attach(stablePins());
  await advance();
  expect(originalRow(w.layout())).toMatchObject({ tabId: null });

  const tail = tab(20);
  api.tabs.query.mockResolvedValue([tail, tab(11, 1), tab(12, 2)]);
  lookup.resolve(tail);
  await advance();
  for (const layout of [w.layout(), savedLayout()]) {
    expect(originalRow(layout)).toMatchObject({ tabId: null });
    const tailRows = flattenItems(layout).filter((row) => row.tabId === 20);
    expect(tailRows).toHaveLength(1);
    expect(tailRows[0]?.id).not.toBe(itemId(10));
  }
});

it.each([
  'untouched',
  'remove unrelated',
  'reorder candidate',
  'reparent candidate',
  'lift candidate',
  'set candidate home',
  'pin candidate in place',
  'native pin event',
])('9723 checks query-adoption evidence (%s)', async (edit) => {
  const w = await reviewFixture({ dormantUrl: 'https://unrelated.test/pin' });
  const tail = tab(20, 2);
  w.attach([...stablePins(), tail]);
  await advance();
  expect(originalRow(w.layout())).toMatchObject({ tabId: null });
  const copy = flattenItems(w.layout()).find((row) => row.tabId === 20);
  if (!copy) throw new Error('Missing query-adopted row');
  expect(w.layout().pinned.map((node) => node.id)).toEqual([folderId, itemId(90), copy.id]);

  const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(lookup.promise);
  w.replace(20, 10);
  await advance();
  const dest =
    edit === 'lift candidate'
      ? { zone: 'essentials', index: 0 }
      : { zone: 'pinned', folderId: edit === 'reparent candidate' ? folderId : null, index: 1 };
  const moved = edit.endsWith('candidate');
  const newHome = 'https://same.test/changed-home';
  if (edit === 'remove unrelated') {
    await w.send({ type: 'pinRemove', windowId: 1, itemId: itemId(90), mode: 'unpin' });
    expect(w.layout().pinned.map((node) => node.id)).toEqual([folderId, copy.id]);
  } else if (moved) {
    await w.send({ type: 'pinMove', windowId: 1, toWindowId: 1, nodeId: copy.id, dest });
  } else if (edit === 'set candidate home') {
    w.emit(api.tabs.onUpdated, 20, { url: newHome }, { ...tail, url: newHome });
    await advance();
    await w.send({ type: 'pinSetHome', windowId: 1, itemId: copy.id });
  } else if (edit === 'pin candidate in place') {
    await w.send({
      type: 'pinTabs',
      windowId: 1,
      tabIds: [20],
      dest: { zone: 'pinned', folderId: null, index: 2 },
    });
  } else if (edit === 'native pin event') {
    w.emit(api.tabs.onUpdated, 20, { pinned: true }, tail);
    await advance();
  }
  lookup.resolve(tail);
  await advance();
  const separate = edit !== 'untouched' && edit !== 'remove unrelated';
  for (const layout of [w.layout(), savedLayout()]) {
    expect(originalRow(layout)).toMatchObject({ tabId: separate ? null : 20, homeUrl: home });
    const hit = findNode(layout, copy.id);
    if (separate) {
      expect(hit?.node).toMatchObject({
        tabId: 20,
        homeUrl: edit === 'set candidate home' ? newHome : url,
      });
    } else expect(hit).toBeNull();
    if (moved) {
      expect(hit?.zone).toBe(dest.zone);
      expect(hit?.parent?.id ?? null).toBe('folderId' in dest ? dest.folderId : null);
      if (edit === 'reorder candidate') expect(layout.pinned[1]?.id).toBe(copy.id);
    }
  }
});

it.each([
  { edit: 'none', verify: 1100 },
  { edit: 'none', verify: 5100 },
  { edit: 'reorder candidate', verify: 1100 },
])(
  'keeps query-adoption evidence for an accepted chain (edit: $edit, verified +$verify ms)',
  async ({ edit, verify }) => {
    const w = await reviewFixture({ dormantUrl: 'https://unrelated.test/pin' });
    const tail = tab(20, 2);
    w.attach([...stablePins(), tail]);
    await advance();
    const copy = flattenItems(w.layout()).find((row) => row.tabId === 20);
    if (!copy) throw new Error('Missing query-adopted row');

    // The chain is accepted near the end of the adoption's own evidence window.
    await advance(4000);
    const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
    api.tabs.get.mockReturnValueOnce(lookup.promise);
    w.replace(20, 10);
    await advance(verify - 100);
    if (edit === 'reorder candidate') {
      const dest = { zone: 'pinned', folderId: null, index: 1 };
      await w.send({ type: 'pinMove', windowId: 1, toWindowId: 1, nodeId: copy.id, dest });
    }
    // Past the adoption's original deadline; inside the chain's own deadline unless +5100.
    await advance(100);
    api.tabs.query.mockResolvedValue([
      tail,
      ...stablePins().map((t) => ({ ...t, index: t.index + 1 })),
    ]);
    lookup.resolve(tail);
    await advance();
    const separate = edit !== 'none' || verify > 5000;
    for (const layout of [w.layout(), savedLayout()]) {
      expect(originalRow(layout)).toMatchObject({ tabId: separate ? null : 20, homeUrl: home });
      const hit = findNode(layout, copy.id);
      if (separate) expect(hit?.node).toMatchObject({ tabId: 20 });
      else expect(hit).toBeNull();
      expect(flattenItems(layout).filter((row) => row.tabId === 20)).toHaveLength(1);
    }
  },
);

it.each(['expired', 'closed', 'ambiguous'])(
  'cannot claim the original row with a %s tail',
  async (kind) => {
    const w = await reviewFixture();
    const result = Promise.withResolvers<ReturnType<typeof tab>>();
    api.tabs.get.mockReturnValue(result.promise);
    w.replace(20, 10);
    if (kind === 'ambiguous') w.replace(30, 10);
    api.tabs.query.mockResolvedValue([tab(11), tab(12, 1)]);
    await advance(kind === 'expired' ? 5100 : 100);
    if (kind === 'closed') {
      w.emit(api.tabs.onRemoved, 20, { windowId: 1, isWindowClosing: false });
      api.tabs.query.mockResolvedValueOnce([tab(20), tab(11, 1), tab(12, 2)]);
    }
    if (kind === 'expired' || kind === 'ambiguous') {
      api.tabs.query.mockResolvedValue([tab(20), tab(11, 1), tab(12, 2)]);
      w.emit(api.tabs.onAttached, 99, { newWindowId: 1 });
    }
    result.resolve(tab(20));
    await advance(5500);
    for (const layout of [w.layout(), savedLayout()]) {
      const folder = layout.pinned[0];
      expect(folder).toMatchObject({ kind: 'folder', id: folderId });
      if (folder?.kind !== 'folder') throw new Error('Missing saved folder');
      const originalIds = new Set([10, 11, 12].map(itemId));
      expect(folder.children.filter((row) => originalIds.has(row.id))).toMatchObject([
        { id: itemId(10), tabId: null, homeUrl: home },
        { id: itemId(11), tabId: 11 },
        { id: itemId(12), tabId: 12 },
      ]);
      if (kind === 'closed') expect(flattenItems(layout)).toHaveLength(3);
    }
  },
);

it.each([true, false])(
  'checks lookup scope against a viable fresh pinned read (conflict: %s)',
  async (conflict) => {
    const w = await reviewFixture();
    const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
    api.tabs.get.mockReturnValueOnce(lookup.promise);
    w.replace(20, 10);
    api.tabs.query.mockResolvedValue(stablePins());
    await advance(100);

    const tail = tab(20);
    const privateUrl = 'https://private.fixture.test/';
    api.tabs.query.mockClear().mockResolvedValue([tail, tab(11, 1), tab(12, 2)]);
    lookup.resolve(conflict ? { ...tail, url: privateUrl, incognito: true } : tail);
    await advance(5500);
    expect(api.tabs.query).toHaveBeenCalledWith({ windowId: 1 });
    expect(JSON.stringify(w.messages())).not.toContain(privateUrl);
    expect(JSON.stringify(savedLayout())).not.toContain(privateUrl);
    for (const layout of [w.layout(), savedLayout()]) {
      expect(originalRow(layout)).toMatchObject({ tabId: conflict ? null : 20, homeUrl: home });
      const tailRows = flattenItems(layout).filter((row) => row.tabId === 20);
      expect(tailRows).toHaveLength(1);
      if (conflict) expect(tailRows[0]?.id).not.toBe(itemId(10));
    }
  },
);

it('keeps the original row dormant when two window reads disagree on the tail location', async () => {
  const w = await reviewFixture();
  const otherWindow = Promise.withResolvers<ReturnType<typeof tab>[]>();
  const tail = tab(20);
  api.tabs.get.mockResolvedValueOnce(tail);
  api.tabs.query.mockImplementation(({ windowId }) =>
    windowId === 1 ? Promise.resolve([tail, tab(11, 1), tab(12, 2)]) : otherWindow.promise,
  );
  w.emit(api.tabs.onAttached, 99, { newWindowId: 2 });
  w.replace(20, 10);
  await advance(100);
  otherWindow.resolve([{ ...tail, windowId: 2 }]);
  await advance(5500);

  for (const layout of [w.layout(), savedLayout()]) {
    expect(flattenItems(layout)).toContainEqual(
      expect.objectContaining({
        id: itemId(10),
        tabId: null,
        homeUrl: home,
      }),
    );
  }
});

it.each([
  { timing: 'early', hold: true, dragBeforeResolve: false, reread: false },
  { timing: 'late', hold: true, dragBeforeResolve: false, reread: false },
  { timing: 'early-held', hold: true, dragBeforeResolve: false, reread: false },
  { timing: 'early-held', hold: true, dragBeforeResolve: true, reread: false },
  { timing: 'early-held', hold: true, dragBeforeResolve: false, reread: true },
  { timing: 'early', hold: false, dragBeforeResolve: false, reread: false },
])(
  'keeps the native drag after the $timing matching view (replacement: $hold, drag before move settles: $dragBeforeResolve, reread: $reread)',
  async ({ timing, hold, dragBeforeResolve, reread }) => {
    const w = await reviewFixture();
    let strip = [tab(10), tab(11, 1), tab(12, 2)];
    const move = Promise.withResolvers<void>();
    const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
    const drag = (id: number, index: number) => {
      const { next, event } = moveTab(strip, id, index);
      strip = next;
      w.emit(api.tabs.onMoved, id, event);
    };
    const swap = () => {
      api.tabs.get.mockReturnValueOnce(lookup.promise);
      w.replace(20, 10);
      strip = strip.map((t) => (t.id === 10 ? { ...t, id: 20 } : t));
      api.tabs.query.mockResolvedValue(strip);
      w.emit(api.tabs.onAttached, 99, { newWindowId: 1 });
    };
    api.tabs.move.mockImplementation(async (id, { index }) => {
      drag(id, index);
      if (strip.map((t) => t.id).join() === '10,12,11') await move.promise;
    });
    await w.send({
      type: 'pinMove',
      windowId: 1,
      toWindowId: 1,
      nodeId: itemId(12),
      dest: { zone: 'pinned', folderId, index: 1 },
    });
    await advance(0);
    expect(strip.map((t) => t.id)).toEqual([10, 12, 11]);
    const completed = api.tabs.move.mock.calls.length;
    if (timing === 'late') move.resolve();
    if (timing === 'early-held') swap();
    await advance(100);
    if (hold && timing !== 'early-held') swap();
    if (timing !== 'late' && !dragBeforeResolve) move.resolve();
    if (reread) w.emit(api.tabs.onAttached, 99, { newWindowId: 1 });
    if (!dragBeforeResolve) await advance(1200);
    drag(11, 1);
    await advance(100);
    if (dragBeforeResolve) {
      move.resolve();
      await advance(1200);
    }
    if (hold) lookup.resolve(tab(20));
    await advance(5500);

    expect.soft(api.tabs.move).toHaveBeenCalledTimes(completed);
    expect.soft(strip.map((t) => t.id)).toEqual([hold ? 20 : 10, 11, 12]);
    const expected: [number, number][] = [
      [10, hold ? 20 : 10],
      [11, 11],
      [12, 12],
    ];
    expectFolder(w.layout(), expected);
    expectFolder(savedLayout(), expected);
    expect(flattenItems(savedLayout())).toHaveLength(3);
  },
);

it.each(['fast lookup', 'pending lookup with another flush', 'overlapping native drag'])(
  'keeps a panel reorder made during an unverified replacement (%s)',
  async (scenario) => {
    const w = await reviewFixture();
    const tail = tab(20);
    let strip = [tail, tab(11, 1), tab(12, 2)];
    const lookup = Promise.withResolvers<typeof tail>();
    const drag = (id: number, index: number) => {
      const { next, event } = moveTab(strip, id, index);
      strip = next;
      w.emit(api.tabs.onMoved, id, event);
    };
    api.tabs.move.mockImplementation(async (id, { index }) => drag(id, index));
    api.tabs.query.mockResolvedValue(strip);
    api.tabs.get.mockReturnValueOnce(
      scenario === 'fast lookup' ? Promise.resolve(tail) : lookup.promise,
    );
    w.replace(20, 10);
    await advance(scenario === 'fast lookup' ? 1 : 300);

    await w.send({
      type: 'pinMove',
      windowId: 1,
      toWindowId: 1,
      nodeId: itemId(12),
      dest: { zone: 'pinned', folderId, index: 1 },
    });
    expectFolder(w.layout(), [
      [10, 10],
      [12, 12],
      [11, 11],
    ]);
    expect(api.tabs.move).not.toHaveBeenCalled();
    if (scenario === 'pending lookup with another flush') {
      strip.push({ ...tab(99, 3), pinned: false, url: 'https://attached.test/' });
      w.emit(api.tabs.onAttached, 99, { newWindowId: 1 });
      await advance();
      expect.soft(w.rows()).toEqual([
        ['i10', 10],
        ['i12', 12],
        ['i11', 11],
      ]);
    } else if (scenario === 'overlapping native drag') {
      drag(11, 0);
      await advance();
      expect.soft(w.rows()).toEqual([
        ['i10', 10],
        ['i12', 12],
        ['i11', 11],
      ]);
    }
    expect(api.tabs.move).not.toHaveBeenCalled();
    lookup.resolve(tail);
    await advance(6000);

    for (const [source, layout] of [
      ['panel', w.layout()],
      ['storage', savedLayout()],
    ] as const) {
      expect.soft(layout.pinned, source).toMatchObject([
        {
          kind: 'folder',
          id: folderId,
          children: [
            { id: itemId(10), tabId: 20, homeUrl: home },
            { id: itemId(12), tabId: 12, homeUrl: url },
            { id: itemId(11), tabId: 11, homeUrl: url },
          ],
        },
      ]);
    }
    expect.soft(strip.filter((t) => t.pinned).map((t) => t.id)).toEqual([20, 12, 11]);
    expect(api.tabs.move).toHaveBeenCalled();
  },
);

it('keeps a panel reorder over a native drag when only placement confirmation is pending', async () => {
  const extra = { ...tab(60, 3), pinned: false, url: 'https://new.test/pin' };
  const plain = { ...tab(61, 4), pinned: false, url: 'https://plain.test/' };
  let strip = [tab(10), tab(11, 1), tab(12, 2), extra, plain];
  const w = await reviewFixture({ bootTabs: strip });
  const order = (layout: WindowLayout) => flattenItems(layout).map((row) => row.tabId);
  const move = (id: number, index: number) => {
    const { next, event } = moveTab(strip, id, index);
    strip = next;
    w.emit(api.tabs.onMoved, id, event);
  };
  api.tabs.move.mockImplementation(async (id, { index }) => move(id, index));

  // An unrelated unpinned swap creates the hold needed to queue a placement.
  const swapped = { ...plain, id: 71 };
  const lookup = Promise.withResolvers<typeof swapped>();
  api.tabs.get.mockReturnValueOnce(lookup.promise);
  w.replace(71, 61);
  strip = [tab(10), tab(11, 1), tab(12, 2), extra, swapped];
  api.tabs.query.mockResolvedValue(strip);
  await advance();
  await w.send({
    type: 'pinTabs',
    windowId: 1,
    tabIds: [60],
    dest: { zone: 'pinned', folderId: null, index: 0 },
  });
  const pinned = { ...extra, pinned: true };
  strip = [tab(10), tab(11, 1), tab(12, 2), pinned, swapped];
  api.tabs.query.mockResolvedValue(strip);
  w.emit(api.tabs.onUpdated, 60, { pinned: true }, pinned);
  await advance();

  // Let the unpinned replacement expire before either reorder. Keep only the placement read open.
  const confirmation = Promise.withResolvers<typeof strip>();
  api.tabs.query.mockClear().mockResolvedValueOnce(strip).mockReturnValueOnce(confirmation.promise);
  lookup.resolve(swapped);
  await advance(6000);
  expect(api.tabs.query).toHaveBeenCalledTimes(2);
  expect(order(w.layout())).toEqual([60, 10, 11, 12]);

  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: itemId(12),
    dest: { zone: 'pinned', folderId, index: 0 },
  });
  const intended = [60, 12, 10, 11];
  expect(order(w.layout())).toEqual(intended);
  move(11, 0);
  await advance();
  expect(strip.map((t) => t.id)).toEqual([11, 10, 12, 60, 71]);
  expect(order(w.layout())).toEqual(intended);
  expect(api.tabs.move).not.toHaveBeenCalled();

  confirmation.resolve(strip);
  await advance(6000);
  expect(order(w.layout())).toEqual(intended);
  expect(order(savedLayout())).toEqual(intended);
  expect(strip.map((t) => t.id)).toEqual([...intended, 71]);
});

it.each(['first read', 'retry', 'exhaustion', 'later panel edit'] as const)(
  'keeps an accepted panel reorder while another pin waits for a placement read (%s)',
  async (scenario) => {
    const w = await reviewFixture();
    const extra = { ...tab(60, 3), pinned: false, url: 'https://new.test/pin' };
    let strip = [tab(10), tab(11, 1), tab(12, 2), extra];
    w.attach(strip);
    await advance();
    const tail = tab(20);
    const lookup = Promise.withResolvers<typeof tail>();
    api.tabs.get.mockReturnValueOnce(lookup.promise);
    const move = (id: number, index: number) => {
      const { next, event } = moveTab(strip, id, index);
      strip = next;
      api.tabs.query.mockResolvedValue(strip);
      w.emit(api.tabs.onMoved, id, event);
    };
    api.tabs.move.mockImplementation(async (id, { index }) => move(id, index));
    w.replace(20, 10);
    strip = [tail, ...strip.slice(1)];
    api.tabs.query.mockResolvedValue(strip);
    await advance();

    await w.send({
      type: 'pinMove',
      windowId: 1,
      toWindowId: 1,
      nodeId: itemId(12),
      dest: { zone: 'pinned', folderId, index: 1 },
    });
    const order = (layout: WindowLayout) => flattenItems(layout).map((row) => row.tabId);
    expect(order(w.layout())).toEqual([10, 12, 11]);

    await w.send({
      type: 'pinTabs',
      windowId: 1,
      tabIds: [60],
      dest: { zone: 'pinned', folderId: null, index: 0 },
    });
    expect(api.tabs.update).toHaveBeenCalledWith(60, { pinned: true });
    const pinned = { ...extra, pinned: true };
    strip = [tail, tab(11, 1), tab(12, 2), pinned];
    api.tabs.query.mockResolvedValue(strip);
    w.emit(api.tabs.onUpdated, 60, { pinned: true }, pinned);
    await advance();
    expect(order(w.layout())).toEqual([60, 10, 12, 11]);
    expect(api.tabs.move).not.toHaveBeenCalled();

    if (scenario === 'first read') lookup.resolve(tail);
    else {
      const firstRead = Promise.withResolvers<typeof strip>();
      const retryRead = Promise.withResolvers<typeof strip>();
      api.tabs.query
        .mockClear()
        .mockResolvedValueOnce(strip)
        .mockReturnValueOnce(firstRead.promise)
        .mockReturnValueOnce(retryRead.promise);
      lookup.resolve(tail);
      await advance();
      expect(api.tabs.query).toHaveBeenCalledTimes(2);

      const updateTitle = (title: string) => {
        const updated = { ...tail, title };
        strip = [updated, ...strip.slice(1)];
        api.tabs.query.mockResolvedValue(strip);
        w.emit(api.tabs.onUpdated, 20, { title }, updated);
      };
      const firstSnapshot = strip;
      updateTitle('Loading');
      firstRead.resolve(firstSnapshot);
      await advance();
      expect(api.tabs.query).toHaveBeenCalledTimes(3);
      expect(api.tabs.move).not.toHaveBeenCalled();

      const retrySnapshot = strip;
      if (scenario === 'exhaustion') updateTitle('Loaded');
      if (scenario === 'later panel edit') {
        await w.send({
          type: 'pinMove',
          windowId: 1,
          toWindowId: 1,
          nodeId: itemId(12),
          dest: { zone: 'pinned', folderId, index: 0 },
        });
        expect(order(w.layout())).toEqual([60, 12, 20, 11]);
        expect(api.tabs.move).not.toHaveBeenCalled();
      }
      retryRead.resolve(retrySnapshot);
    }
    await advance(6000);
    const intended = scenario === 'later panel edit' ? [60, 12, 20, 11] : [60, 20, 12, 11];
    const exhausted = scenario === 'exhaustion';
    expect.soft(order(w.layout()), 'panel').toEqual(intended);
    expect.soft(order(savedLayout()), 'storage').toEqual(intended);
    expect
      .soft(
        strip.map((t) => t.id),
        'browser',
      )
      .toEqual(exhausted ? [20, 12, 11, 60] : intended);
    if (exhausted) {
      expect(api.tabs.query).toHaveBeenCalledTimes(3);
      expect(api.tabs.move.mock.calls.every(([id]) => id !== 60)).toBe(true);
    }

    // Once the accepted edit is applied, a subsequent browser drag is authoritative.
    api.tabs.move.mockClear();
    move(11, exhausted ? 1 : 2);
    await advance(6000);
    const dragged = scenario === 'later panel edit' ? [60, 12, 11, 20] : [60, 20, 11, 12];
    expect.soft(order(w.layout()), 'panel after drag').toEqual(dragged);
    expect.soft(order(savedLayout()), 'storage after drag').toEqual(dragged);
    expect
      .soft(
        strip.map((t) => t.id),
        'browser after drag',
      )
      .toEqual(exhausted ? [20, 11, 12, 60] : dragged);
    expect(api.tabs.move).not.toHaveBeenCalled();
  },
);

it.each(['index gap', 'unreadable tab'] as const)(
  'keeps a pending panel destination through a placement read with an %s',
  async (gap) => {
    const w = await reviewFixture();
    const extra = { ...tab(60, 3), pinned: false, url: 'https://new.test/pin' };
    const plain = { ...tab(61, 4), pinned: false, url: 'https://plain.test/' };
    let strip = [tab(10), tab(11, 1), tab(12, 2), extra, plain];
    w.attach(strip);
    await advance();
    const tail = tab(20);
    const lookup = Promise.withResolvers<typeof tail>();
    api.tabs.get.mockReturnValueOnce(lookup.promise);
    api.tabs.move.mockImplementation(async (id, { index }) => {
      const { next, event } = moveTab(strip, id, index);
      strip = next;
      w.emit(api.tabs.onMoved, id, event);
    });
    w.replace(20, 10);
    strip = [tail, ...strip.slice(1)];
    api.tabs.query.mockResolvedValue(strip);
    await advance();

    await w.send({
      type: 'pinTabs',
      windowId: 1,
      tabIds: [60],
      dest: { zone: 'pinned', folderId, index: 2 },
    });
    expect(api.tabs.update).toHaveBeenCalledWith(60, { pinned: true });
    const pinned = { ...extra, pinned: true };
    strip = strip.map((t) => (t.id === 60 ? pinned : t));
    api.tabs.query.mockResolvedValue(strip);
    w.emit(api.tabs.onUpdated, 60, { pinned: true }, pinned);
    await advance();
    const order = (layout: WindowLayout) => flattenItems(layout).map((row) => row.tabId);
    expect(order(w.layout())).toEqual([10, 11, 60, 12]);
    const row = flattenItems(w.layout()).find((item) => item.tabId === 60);

    // A partial read taken mid-change shows the pin already in place, ahead of tab 12.
    const shown = strip.map((t) =>
      t.id === 60 ? { ...t, index: 2 } : t.id === 12 ? { ...t, index: 3 } : t,
    );
    const gapped = shown.map((t) =>
      t.id !== 61 ? t : gap === 'index gap' ? { ...t, index: 5 } : { ...t, id: undefined },
    );
    api.tabs.query.mockClear().mockResolvedValueOnce(strip).mockResolvedValueOnce(gapped);
    lookup.resolve(tail);
    await advance(6000);

    expect
      .soft(
        strip.map((t) => t.id),
        'browser',
      )
      .toEqual([20, 11, 60, 12, 61]);
    for (const layout of [w.layout(), savedLayout()]) {
      expect.soft(order(layout)).toEqual([20, 11, 60, 12]);
      const hit = findNode(layout, row?.id ?? '');
      expect.soft(hit?.parent?.id).toBe(folderId);
      expect.soft(hit?.parent?.children[2]?.id).toBe(row?.id);
    }
    // The incomplete read neither retired the placement nor moved from its order.
    expect(api.tabs.query).toHaveBeenCalledTimes(3);
    expect(api.tabs.move.mock.calls).toEqual([[60, { index: 2 }]]);
  },
);

it.each([
  'same row',
  'row edited during the hold',
  'native drag before verification',
  'panel reorder during confirmation',
] as const)(
  'keeps the latest pin order when the new pin itself is replaced during the hold (%s)',
  async (scenario) => {
    const w = await reviewFixture();
    const extra = { ...tab(60, 3), pinned: false, url: 'https://new.test/pin' };
    let strip = [tab(10), tab(11, 1), tab(12, 2), extra];
    w.attach(strip);
    await advance();
    const tail = tab(20);
    const lookup = Promise.withResolvers<typeof tail>();
    api.tabs.get.mockReturnValueOnce(lookup.promise);
    api.tabs.move.mockImplementation(async (id, { index }) => {
      const { next, event } = moveTab(strip, id, index);
      strip = next;
      w.emit(api.tabs.onMoved, id, event);
    });
    w.replace(20, 10);
    strip = [tail, ...strip.slice(1)];
    api.tabs.query.mockResolvedValue(strip);
    await advance();

    await w.send({
      type: 'pinTabs',
      windowId: 1,
      tabIds: [60],
      dest: { zone: 'pinned', folderId, index: 0 },
    });
    expect(api.tabs.update).toHaveBeenCalledWith(60, { pinned: true });
    const pinned = { ...extra, pinned: true };
    strip = strip.map((t) => (t.id === 60 ? pinned : t));
    api.tabs.query.mockResolvedValue(strip);
    w.emit(api.tabs.onUpdated, 60, { pinned: true }, pinned);
    await advance();
    const order = (layout: WindowLayout) => flattenItems(layout).map((row) => row.tabId);
    expect(order(w.layout())).toEqual([60, 10, 11, 12]);
    const row = flattenItems(w.layout()).find((item) => item.tabId === 60);

    // The browser swaps the new pin's id in place while the first replacement is held.
    const swapped = { ...pinned, id: 70 };
    const verification = Promise.withResolvers<typeof swapped>();
    api.tabs.get.mockReturnValueOnce(verification.promise);
    w.replace(70, 60);
    strip = strip.map((t) => (t.id === 60 ? swapped : t));
    api.tabs.query.mockResolvedValue(strip);
    if (scenario === 'native drag before verification') {
      await advance();
      expect(order(w.layout())).toEqual([60, 10, 11, 12]);
      const { next, event } = moveTab(strip, 70, 2);
      strip = next;
      api.tabs.query.mockResolvedValue(strip);
      w.emit(api.tabs.onMoved, 70, event);
    }
    verification.resolve(swapped);
    await advance();
    if (scenario === 'row edited during the hold')
      await w.send({
        type: 'pinMove',
        windowId: 1,
        toWindowId: 1,
        nodeId: row?.id,
        dest: { zone: 'pinned', folderId, index: 1 },
      });
    const confirmation = Promise.withResolvers<typeof strip>();
    if (scenario === 'panel reorder during confirmation')
      api.tabs.query
        .mockClear()
        .mockResolvedValueOnce(strip)
        .mockReturnValueOnce(confirmation.promise);
    lookup.resolve(tail);
    if (scenario === 'panel reorder during confirmation') {
      await advance();
      expect(api.tabs.query).toHaveBeenCalledTimes(2);
      expect(order(w.layout())).toEqual([70, 20, 11, 12]);
      await w.send({
        type: 'pinMove',
        windowId: 1,
        toWindowId: 1,
        nodeId: itemId(12),
        dest: { zone: 'pinned', folderId, index: 1 },
      });
      expect(api.tabs.move).not.toHaveBeenCalled();
      confirmation.resolve(strip);
    }
    await advance(6000);

    const intended = {
      'same row': [70, 20, 11, 12],
      'row edited during the hold': [20, 70, 11, 12],
      'native drag before verification': [20, 11, 70, 12],
      'panel reorder during confirmation': [70, 12, 20, 11],
    }[scenario];
    if (scenario === 'native drag before verification')
      expect(api.tabs.move).not.toHaveBeenCalled();
    expect
      .soft(
        strip.filter((t) => t.pinned).map((t) => t.id),
        'browser',
      )
      .toEqual(intended);
    for (const layout of [w.layout(), savedLayout()]) {
      expect.soft(order(layout)).toEqual(intended);
      const hit = findNode(layout, row?.id ?? '');
      expect.soft(hit?.node).toMatchObject({ tabId: 70 });
      expect.soft(hit?.parent?.id).toBe(folderId);
    }
    if (scenario === 'same row') expect(api.tabs.move.mock.calls).toEqual([[70, { index: 0 }]]);
  },
);

it.each(['panel reorder', 'folder rename only', 'dormant row move only'] as const)(
  'keeps a %s made while an unpinned replacement holds a new pin placement',
  async (scenario) => {
    const dormant = scenario === 'dormant row move only';
    const w = await reviewFixture({ dormantUrl: dormant ? 'https://dormant.test/' : undefined });
    const extra = { ...tab(60, 3), pinned: false, url: 'https://new.test/pin' };
    const plain = { ...tab(61, 4), pinned: false, url: 'https://plain.test/' };
    let strip = [tab(10), tab(11, 1), tab(12, 2), extra, plain];
    api.tabs.query.mockResolvedValue(strip);
    w.attach(strip);
    await advance();
    const move = (id: number, index: number) => {
      const { next, event } = moveTab(strip, id, index);
      strip = next;
      w.emit(api.tabs.onMoved, id, event);
    };
    api.tabs.move.mockImplementation(async (id, { index }) => move(id, index));
    // Only an ordinary tab is swapped; no pinned row is part of the replacement.
    const swapped = { ...plain, id: 71 };
    const lookup = Promise.withResolvers<typeof swapped>();
    api.tabs.get.mockReturnValueOnce(lookup.promise);
    w.replace(71, 61);
    strip = strip.map((t) => (t.id === 61 ? swapped : t));
    api.tabs.query.mockResolvedValue(strip);
    await advance();

    await w.send({
      type: 'pinTabs',
      windowId: 1,
      tabIds: [60],
      dest: { zone: 'pinned', folderId: null, index: 0 },
    });
    expect(api.tabs.update).toHaveBeenCalledWith(60, { pinned: true });
    const pinned = { ...extra, pinned: true };
    strip = strip.map((t) => (t.id === 60 ? pinned : t));
    api.tabs.query.mockResolvedValue(strip);
    w.emit(api.tabs.onUpdated, 60, { pinned: true }, pinned);
    await advance();
    // Live rows only: the dormant control keeps a row without a tab.
    const order = (layout: WindowLayout) =>
      flattenItems(layout)
        .map((row) => row.tabId)
        .filter((id) => id !== null);
    expect(order(w.layout())).toEqual([60, 10, 11, 12]);

    if (scenario === 'panel reorder')
      await w.send({
        type: 'pinMove',
        windowId: 1,
        toWindowId: 1,
        nodeId: itemId(12),
        dest: { zone: 'pinned', folderId, index: 0 },
      });
    else if (dormant)
      await w.send({
        type: 'pinMove',
        windowId: 1,
        toWindowId: 1,
        nodeId: itemId(90),
        dest: { zone: 'pinned', folderId: null, index: 0 },
      });
    else await w.send({ type: 'folderUpdate', windowId: 1, folderId, name: 'Renamed' });
    const intended = scenario === 'panel reorder' ? [60, 12, 10, 11] : [60, 10, 11, 12];
    expect(order(w.layout())).toEqual(intended);
    if (dormant) expect(w.layout().pinned[0]?.id).toBe(itemId(90));
    lookup.resolve(swapped);
    await advance(6000);

    expect
      .soft(
        strip.filter((t) => t.pinned).map((t) => t.id),
        'browser',
      )
      .toEqual(intended);
    expect.soft(order(w.layout()), 'panel').toEqual(intended);
    expect.soft(order(savedLayout()), 'storage').toEqual(intended);

    // Once the held edit is applied, a later browser drag is the user's order.
    api.tabs.move.mockClear();
    move(11, 1);
    await advance(6000);
    const dragged = [60, 11, ...intended.slice(1).filter((id) => id !== 11)];
    expect.soft(order(w.layout()), 'panel after drag').toEqual(dragged);
    expect.soft(order(savedLayout()), 'storage after drag').toEqual(dragged);
    expect(api.tabs.move).not.toHaveBeenCalled();
  },
);

it.each(['and back during the read', 'and stays'] as const)(
  'keeps an ordinary pin in its folder when it moves to another window %s',
  async (scenario) => {
    const w = await reviewFixture({ peer: 'normal' });
    const peer = [40, 41, 42].map((id, index) => ({ ...tab(id, index), windowId: 2 }));
    const home1 = [tab(10), tab(11, 1), tab(12, 2)];
    const away = { ...tab(11, 3), windowId: 2 };
    const peerRead = Promise.withResolvers<ReturnType<typeof tab>[]>();
    let window1 = [tab(10), tab(12, 1)];
    api.tabs.query.mockImplementation(async ({ windowId }: { windowId: number }) =>
      windowId === 2 ? peerRead.promise : window1,
    );
    w.emit(api.tabs.onDetached, 11, { oldWindowId: 1, oldPosition: 1 });
    w.emit(api.tabs.onAttached, 11, { newWindowId: 2, newPosition: 3 });
    await advance();
    expect(api.tabs.query).toHaveBeenCalledWith({ windowId: 2 });
    if (scenario === 'and back during the read') {
      // The tab returns while the peer read is outstanding; that read still shows it there.
      w.emit(api.tabs.onDetached, 11, { oldWindowId: 2, oldPosition: 3 });
      window1 = home1;
      w.emit(api.tabs.onAttached, 11, { newWindowId: 1, newPosition: 1 });
      api.tabs.query.mockImplementation(async ({ windowId }: { windowId: number }) =>
        windowId === 2 ? peer : window1,
      );
    } else {
      api.tabs.query.mockImplementation(async ({ windowId }: { windowId: number }) =>
        windowId === 2 ? [...peer, away] : window1,
      );
    }
    peerRead.resolve([...peer, away]);
    await advance(6000);
    for (const layout of [w.layout(), savedLayout()]) {
      if (scenario === 'and back during the read')
        expectFolder(layout, [
          [10, 10],
          [11, 11],
          [12, 12],
        ]);
      else expect(flattenItems(layout).map((row) => row.tabId)).toEqual([10, 12]);
    }
    expect(flattenItems(w.layout()).filter((row) => row.id === itemId(11))).toHaveLength(
      scenario === 'and stays' ? 0 : 1,
    );
    // Across every saved setup the row exists once, in the window that holds the tab.
    const saved = api.storage.local.set.mock.calls
      .map(([value]) => value[LAYOUTS_KEY] as LayoutStore | undefined)
      .filter((value): value is LayoutStore => value !== undefined)
      .at(-1);
    const holders = (saved?.layouts ?? []).flatMap((l) =>
      flattenItems(l)
        .filter((row) => row.tabId === 11)
        .map((row) => [saved?.bindings.find((b) => b.layoutId === l.id)?.windowId, row.id]),
    );
    expect(holders).toEqual([[scenario === 'and stays' ? 2 : 1, itemId(11)]]);
  },
);
it('keeps the latest panel edit when a hold is released while an earlier move is in flight', async () => {
  const w = await reviewFixture();
  let strip = [tab(10), tab(11, 1), tab(12, 2)];
  w.attach(strip);
  await advance();
  const order = (layout: WindowLayout) => flattenItems(layout).map((row) => row.tabId);
  const move = (id: number, index: number) => {
    const { next, event } = moveTab(strip, id, index);
    strip = next;
    w.emit(api.tabs.onMoved, id, event);
  };
  // The first browser move stays unresolved until the end of the hold.
  const firstMove = Promise.withResolvers<void>();
  let held: [number, number] | undefined;
  api.tabs.move.mockImplementationOnce(async (id, { index }) => {
    held = [id, index];
    await firstMove.promise;
    move(id, index);
  });
  api.tabs.move.mockImplementation(async (id, { index }) => move(id, index));
  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: itemId(12),
    dest: { zone: 'pinned', folderId, index: 0 },
  });
  await advance();
  expect(held).toBeDefined();
  expect(order(w.layout())).toEqual([12, 10, 11]);

  const tail = tab(20);
  const lookup = Promise.withResolvers<typeof tail>();
  api.tabs.get.mockReturnValueOnce(lookup.promise);
  w.replace(20, 10);
  strip = [tail, ...strip.slice(1)];
  api.tabs.query.mockResolvedValue(strip);
  await advance();
  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: itemId(11),
    dest: { zone: 'pinned', folderId, index: 0 },
  });
  expect(order(w.layout())).toEqual([11, 12, 10]);

  // Release the hold while Chrome still shows the order from before both edits.
  lookup.resolve(tail);
  await advance();
  expect.soft(order(w.layout()), 'panel at release').toEqual([11, 12, 20]);
  firstMove.resolve();
  await advance(6000);
  const intended = [11, 12, 20];
  expect.soft(order(w.layout()), 'panel').toEqual(intended);
  expect.soft(order(savedLayout()), 'storage').toEqual(intended);
  expect
    .soft(
      strip.map((t) => t.id),
      'browser',
    )
    .toEqual(intended);

  // Once the moves settle, a native drag is the user's order.
  api.tabs.move.mockClear();
  move(20, 0);
  await advance(6000);
  const dragged = [20, 11, 12];
  expect(order(w.layout()), 'panel after drag').toEqual(dragged);
  expect(order(savedLayout()), 'storage after drag').toEqual(dragged);
  expect(strip.map((t) => t.id)).toEqual(dragged);
  expect(api.tabs.move).not.toHaveBeenCalled();
});

it.each(['no edit', 'rename', 'dormant move', 'append'])(
  'accepts native order during a replacement with %s',
  async (edit) => {
    const dormantUrl = 'https://saved.test/pin';
    const w = await reviewFixture({ dormantUrl: edit === 'dormant move' ? dormantUrl : undefined });
    const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
    api.tabs.get.mockReturnValueOnce(lookup.promise);
    w.replace(20, 10);
    w.attach([tab(20), tab(11, 1), tab(12, 2)]);
    await advance();
    if (edit === 'rename') {
      await w.send({ type: 'renameWindow', windowId: 1, name: 'Work' });
    } else if (edit === 'dormant move') {
      await w.send({
        type: 'pinMove',
        windowId: 1,
        toWindowId: 1,
        nodeId: itemId(90),
        dest: { zone: 'pinned', folderId: null, index: 0 },
      });
    } else if (edit === 'append') {
      await w.send({
        type: 'pinTabs',
        tabIds: [99],
        windowId: 1,
        dest: { zone: 'pinned', folderId: null, index: 1 },
      });
    }
    const appended = { ...tab(99, 3), url: 'https://attached.test/' };
    const strip = [tab(20), tab(12, 1), tab(11, 2), { ...appended, pinned: edit === 'append' }];
    api.tabs.query.mockResolvedValue(strip);
    if (edit === 'append') w.emit(api.tabs.onUpdated, 99, { pinned: true }, appended);
    w.emit(api.tabs.onMoved, 12, { windowId: 1, fromIndex: 2, toIndex: 1 });
    await advance();
    lookup.resolve(tab(20));
    await advance(5500);

    expect(api.tabs.move).not.toHaveBeenCalled();
    for (const layout of [w.layout(), savedLayout()]) {
      const rows = flattenItems(layout);
      expect(rows.filter((item) => item.tabId !== null).map((item) => item.tabId)).toEqual(
        edit === 'append' ? [20, 12, 11, 99] : [20, 12, 11],
      );
      expect(rows.find((item) => item.tabId === 20)).toMatchObject({
        id: itemId(10),
        homeUrl: home,
      });
      if (edit === 'dormant move')
        expect(layout.pinned[0]).toMatchObject({ id: itemId(90), homeUrl: dormantUrl });
      if (edit === 'rename') expect(layout.name).toBe('Work');
    }
  },
);

function persisted(): LayoutStore {
  const saved = api.storage.local.set.mock.calls
    .map(([value]) => value[LAYOUTS_KEY] as LayoutStore | undefined)
    .filter((value): value is LayoutStore => value !== undefined)
    .at(-1);
  if (!saved) throw new Error('Expected durable layouts');
  return saved;
}

const requestRestore = (w: Awaited<ReturnType<typeof reviewFixture>>, ...layouts: WindowLayout[]) =>
  new Promise((resolve) => {
    expect(
      w.emit(
        api.runtime.onMessage,
        { type: 'restoreBackupLayouts', layouts },
        { id: 'fixture-extension', url: 'chrome-extension://fixture-extension/sidepanel.html' },
        resolve,
      ),
    ).toBe(true);
  });

it.each([
  'quiet',
  'release',
  'plain edit',
  'delete',
  'close',
  'restart',
  'binding changed',
  'invalidated read',
  'failed read',
  'held peer',
  'late tied peer',
  'failed peer read',
  'incomplete peer read',
  'departing peer',
  'complete peer read',
  'incomplete peer at import',
  'unread peer',
  'private peer',
] as const)('imports a layout through the public backup endpoint (%s)', async (scenario) => {
  const peer = [
    'held peer',
    'late tied peer',
    'failed peer read',
    'incomplete peer read',
    'departing peer',
    'complete peer read',
    'incomplete peer at import',
  ].includes(scenario)
    ? 'normal'
    : scenario === 'unread peer'
      ? 'unread'
      : scenario === 'private peer'
        ? 'private'
        : undefined;
  const w = await reviewFixture({ plain: true, peer });
  const existing = w.layout();
  const [first, ...rest] = flattenItems(existing);
  if (!first) throw new Error('Expected existing plain pins');
  const backup: WindowLayout = {
    ...existing,
    id: 'l0000000099',
    name: 'Imported',
    essentials: [{ ...first, tabId: null }],
    pinned: rest.map((item) => ({ ...item, tabId: null })),
  };
  const pins = [tab(10), tab(11, 1), tab(12, 2)];
  const matchingPeer = pins.map((t) => ({
    ...t,
    id: t.id + 30,
    windowId: 2,
    incognito: peer === 'private',
  }));
  const otherPins =
    peer === 'private'
      ? matchingPeer
      : matchingPeer.map((t, i) => (i === 0 ? t : { ...t, url: `https://peer.test/${i}` }));
  const source = { ...tab(50, 3), pinned: false, url: 'https://swap.test/' };
  const tail = { ...source, id: 51 };
  const peerSource = { ...source, windowId: 2, id: 70 };
  const peerTail = { ...peerSource, id: 71 };
  const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
  const windows = new Map([
    [1, [...pins, source]],
    [2, [...otherPins, peerSource]],
  ]);
  const read = async ({ windowId }: { windowId?: number } = {}) => windows.get(windowId ?? 1) ?? [];
  api.tabs.query.mockImplementation(read);
  // The peer ties with window 1, but the read before the import returns one of its pins
  // without an id, so the store holds only a partial match when the first attempt runs.
  if (scenario === 'incomplete peer at import')
    windows.set(2, [
      ...matchingPeer.map((t, i) =>
        i === 1 ? ({ ...t, id: undefined } as unknown as typeof t) : t,
      ),
      peerSource,
    ]);
  w.emit(api.tabs.onAttached, 50, { newWindowId: 1 });
  if (peer === 'normal') w.emit(api.tabs.onAttached, 70, { newWindowId: 2 });
  await advance();
  const hold = !['quiet', 'unread peer', 'private peer', 'incomplete peer at import'].includes(
    scenario,
  );
  if (hold) {
    api.tabs.get.mockReturnValueOnce(lookup.promise);
    windows.set(1, [...pins, tail]);
    w.replace(51, 50);
    await advance();
  }
  if (scenario === 'held peer') {
    api.tabs.get.mockReturnValueOnce(new Promise(() => {}));
    windows.set(2, [...otherPins, peerTail]);
    w.replace(71, 70);
    await advance();
  }
  expect(await requestRestore(w, backup)).toEqual({ ok: true, count: 1 });
  const saved = persisted().layouts.find((l) => l.name === backup.name);
  const essential = saved?.essentials[0];
  if (!saved || !essential) throw new Error('The import must be durable before it reports success');
  expect(saved.id).not.toBe(existing.id);
  expect(saved.id).not.toBe(backup.id);
  expect(essential.tabId).toBeNull();
  if (hold) {
    expect(w.layout().id).toBe(existing.id);
    expect(w.messages()).toContainEqual(
      expect.objectContaining({
        type: 'setups',
        setups: expect.arrayContaining([expect.objectContaining({ id: saved.id })]),
      }),
    );
  }
  if (scenario === 'restart') {
    const restoredStore = persisted();
    vi.clearAllTimers();
    vi.clearAllMocks();
    const resumed = await reviewFixture({ plain: true, restoredStore });
    await advance(5600);
    expect(resumed.layout().id).toBe(existing.id);
    expect(resumed.messages()).toContainEqual(
      expect.objectContaining({
        type: 'setups',
        setups: expect.arrayContaining([expect.objectContaining({ id: saved.id })]),
      }),
    );
    expect(restoredStore.layouts.find((l) => l.id === saved.id)?.essentials).toMatchObject([
      { id: essential.id, tabId: null },
    ]);
    return;
  }
  if (scenario === 'plain edit') {
    await w.send({ type: 'setWindowLook', windowId: 1, density: 'compact' });
    expect(w.layout()).toMatchObject({ name: null, density: 'compact', essentials: [] });
  }
  if (scenario === 'delete') await w.send({ type: 'setupDelete', setupId: saved.id });
  if (scenario === 'close')
    for (const [listener] of api.windows.onRemoved.addListener.mock.calls) listener(1);
  if (hold) {
    lookup.resolve(tail);
    await advance();
  }
  if (scenario === 'held peer' || scenario === 'late tied peer')
    windows.set(2, [...matchingPeer, scenario === 'held peer' ? peerTail : peerSource]);
  // The peer ties with window 1, but the browser returns one of its pins without an id, so
  // the read shows only a partial match.
  if (scenario === 'incomplete peer read')
    windows.set(2, [
      ...matchingPeer.map((t, i) =>
        i === 1 ? ({ ...t, id: undefined } as unknown as typeof t) : t,
      ),
      peerSource,
    ]);
  if (scenario === 'departing peer') {
    // Start a second replacement after import. Its removed tab still appears
    // in the browser's read when the first replacement expires.
    api.tabs.get.mockReturnValueOnce(new Promise(() => {}));
    w.replace(71, 70);
    await advance();
    api.tabs.query.mockClear();
    await advance(4250);
    w.emit(api.tabs.onAttached, 71, { newWindowId: 2 });
    await advance(100);
    expect(w.layout().id).toBe(existing.id);
    expect(api.tabs.query.mock.calls.filter(([q]) => q.windowId === 1)).toHaveLength(1);
    windows.set(2, [...otherPins, peerTail]);
  }
  let retryRead = false;
  if (
    ['binding changed', 'invalidated read', 'failed read', 'failed peer read'].includes(scenario)
  ) {
    api.tabs.query.mockImplementation(async (query) => {
      const target = scenario === 'failed peer read' ? 2 : 1;
      if (query.windowId !== target || retryRead) return read(query);
      retryRead = true;
      if (scenario === 'binding changed') {
        const second = await requestRestore(w, { ...backup, name: 'Newer import' });
        expect(second).toEqual({ ok: true, count: 1 });
      } else if (scenario === 'invalidated read') {
        w.emit(api.tabs.onAttached, 51, { newWindowId: 1 });
        // This superseded snapshot would rule out the match.
        return pins.map((t) => ({ ...t, url: 'https://stale.test/' }));
      } else {
        throw new Error('Window read failed');
      }
      return read(query);
    });
  }
  // The original replacement has expired, but the first repair timer has not fired.
  await advance(4900);
  if (['binding changed', 'invalidated read', 'failed read', 'failed peer read'].includes(scenario))
    expect(retryRead).toBe(true);
  if (['failed read', 'failed peer read', 'incomplete peer read'].includes(scenario)) {
    expect(w.layout().id).toBe(existing.id);
    if (scenario === 'incomplete peer read') windows.set(2, [...otherPins, peerSource]);
    await advance(1200);
    expect(w.currentLayout().id).toBe(saved.id);
  }
  w.emit(api.tabs.onAttached, 51, { newWindowId: 1 });
  await advance(500);
  const final = persisted();
  const binding = final.bindings.find((b) => b.windowId === 1)?.layoutId;
  const binds = w.messages().filter((m) => m.type === 'layout' && m.layout.id === saved.id);
  const imported = final.layouts.find((l) => l.id === saved.id);
  if (
    [
      'release',
      'quiet',
      'private peer',
      'complete peer read',
      'invalidated read',
      'failed read',
      'failed peer read',
      'incomplete peer read',
      'departing peer',
    ].includes(scenario)
  ) {
    expect(binding).toBe(saved.id);
    expect(binds).toHaveLength(1);
    for (const layout of [w.currentLayout(), imported])
      expect(layout?.essentials).toMatchObject([{ id: essential.id, tabId: 10 }]);
  } else {
    expect(binding).not.toBe(saved.id);
    expect(binds).toHaveLength(0);
    if (scenario === 'delete') {
      expect(imported).toBeUndefined();
    } else {
      expect(imported?.essentials).toMatchObject([{ id: essential.id, tabId: null }]);
      expect(final.bindings.some((b) => b.layoutId === saved.id)).toBe(false);
      if (scenario === 'binding changed') expect(w.currentLayout().name).toBe('Newer import');
    }
  }
});

it.each([
  'append before release',
  'coherent read invalidated once',
  'coherent read retry exhausted',
  'coherent read retry exhausted before native drag without pinned notification',
  'coherent read retry exhausted before unrelated reorder',
  'coherent read retry succeeded before unrelated reorder',
  'coherent read retry exhausted before new pin',
  'coherent read retry superseded by native move',
  'coherent read retry superseded by panel move',
  'coherent read retry interrupted by removal',
  'coherent read retry interrupted by detach',
  'pinned notification before automatic append',
  'creation before acknowledgement-first append',
  'creation before move-first append',
  'pinned creation before acknowledgement-first append',
  'pinned creation before move-first append',
  'creation then removal before acknowledgement-first append',
  'creation then removal before move-first append',
  'batched creation, move and removal before acknowledgement-first append',
  'detach before acknowledgement-first append',
  'detach before move-first append',
  'attach before acknowledgement-first append',
  'attach before move-first append',
  'removal with unavailable order before acknowledgement-first append',
  'removal with stale order before acknowledgement-first append',
  'creation in another window before acknowledgement-first append',
  'native drag of inserted pin after creation and ack-first append',
  'append after release',
  'panel append',
  'native drag of another pin',
  'native drag of inserted pin during hold',
  'native drag of inserted pin after ack-first append',
  'native drag after confirmation',
  'superseding panel move',
  'failed pin',
] as const)('settles a panel pin destination across replacement (%s)', async (scenario) => {
  const otherWindow = scenario === 'creation in another window before acknowledgement-first append';
  const removeAfterCreate = scenario.startsWith('creation then removal');
  const batched = scenario.startsWith('batched creation');
  const detachAhead = scenario.startsWith('detach before');
  const attachAhead = scenario.startsWith('attach before');
  const unavailable = scenario.startsWith('removal with unavailable order');
  const stale = scenario.startsWith('removal with stale order');
  const pinnedAhead = scenario.startsWith('pinned creation before');
  const createAhead =
    scenario.startsWith('creation before') ||
    pinnedAhead ||
    removeAfterCreate ||
    batched ||
    detachAhead ||
    scenario === 'native drag of inserted pin after creation and ack-first append';
  const w = await reviewFixture({ peer: otherWindow ? 'normal' : undefined });
  const extra = { ...tab(60, 4), pinned: false, url: 'https://new.test/pin' };
  const rest = { ...tab(61, 3), pinned: false, url: 'https://plain.test/' };
  let strip = [tab(10), tab(11, 1), tab(12, 2), rest, extra];
  w.attach(strip);
  await advance();
  const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
  const tail = tab(20);
  api.tabs.get.mockReturnValueOnce(lookup.promise);
  w.replace(20, 10);
  strip = [tail, ...strip.slice(1)];
  w.attach(strip);
  await advance();
  const move = (id: number, index: number) => {
    const moved = moveTab(strip, id, index);
    strip = moved.next;
    w.emit(api.tabs.onMoved, id, moved.event);
  };
  api.tabs.move.mockImplementation(async (id, { index }) => move(id, index));
  const pin = () => {
    const pinned = { ...extra, index: pinnedAhead ? 4 : 3, pinned: true };
    const ackFirst =
      scenario === 'pinned notification before automatic append' ||
      scenario.endsWith('acknowledgement-first append') ||
      scenario.endsWith('and ack-first append') ||
      scenario === 'native drag of inserted pin after ack-first append';
    if (createAhead || otherWindow || attachAhead) {
      const shifted = createAhead || attachAhead;
      expect(strip[shifted && !removeAfterCreate && !detachAhead && !batched ? 5 : 4]?.id).toBe(60);
    }
    if (ackFirst) w.emit(api.tabs.onUpdated, 60, { pinned: true }, pinned);
    move(60, pinned.index);
    strip = strip.map((t) => (t.id === 60 ? pinned : t));
    api.tabs.query.mockResolvedValue(strip);
    if (!ackFirst && !scenario.endsWith('without pinned notification'))
      w.emit(api.tabs.onUpdated, 60, { pinned: true }, pinned);
  };
  if (scenario === 'failed pin') api.tabs.update.mockRejectedValueOnce(new Error('Cannot pin'));
  const append = scenario === 'panel append';
  await w.send({
    type: 'pinTabs',
    windowId: 1,
    tabIds: [60],
    dest: { zone: 'pinned', folderId: null, index: append ? 1 : 0 },
  });
  expect(api.tabs.update).toHaveBeenCalledWith(60, { pinned: true });
  const row = flattenItems(w.layout()).find((item) => item.tabId === 60);
  if (scenario === 'failed pin') expect(row).toBeUndefined();
  else expect(w.layout().pinned.at(append ? -1 : 0)?.id).toBe(row?.id);
  const create = (id: number, index: number, windowId = 1, pinned = false) => {
    const created = { ...tab(id, index), windowId, pinned, url: 'https://created.test/' };
    if (windowId === 1) {
      strip.splice(index, 0, created);
      strip = strip.map((t, index) => ({ ...t, index }));
      api.tabs.query.mockResolvedValue(strip);
    }
    w.emit(api.tabs.onCreated, created);
    return created;
  };
  const remove = (id: number, detach = false) => {
    const index = strip.findIndex((t) => t.id === id);
    strip = strip.filter((t) => t.id !== id).map((t, index) => ({ ...t, index }));
    api.tabs.query.mockResolvedValue(strip);
    if (detach) w.emit(api.tabs.onDetached, id, { oldWindowId: 1, oldPosition: index });
    else w.emit(api.tabs.onRemoved, id, { windowId: 1, isWindowClosing: false });
  };
  if (createAhead || otherWindow) {
    const created = create(
      62,
      pinnedAhead ? 1 : otherWindow ? 3 : 4,
      otherWindow ? 2 : 1,
      pinnedAhead,
    );
    if (batched) {
      move(61, 5);
      remove(61);
      create(63, 4);
      remove(62);
    } else {
      await advance();
      expect(w.messages()).toContainEqual(
        expect.objectContaining({
          type: 'patch',
          patch: expect.objectContaining({
            windowId: created.windowId,
            order: createAhead ? [...strip.map((t) => t.id), 99] : [40, 41, 42, created.id],
          }),
        }),
      );
      expect(w.layout().pinned[0]?.id).toBe(row?.id);
      expect(api.tabs.move).not.toHaveBeenCalled();
      if (removeAfterCreate || detachAhead) {
        remove(61, detachAhead);
        await advance();
      }
    }
  }
  if (attachAhead || unavailable) {
    const arriving = { ...rest, id: 62, index: unavailable ? 5 : 4 };
    strip.splice(arriving.index, 0, arriving);
    strip = strip.map((t, index) => ({ ...t, index }));
    api.tabs.query.mockResolvedValue(strip);
    w.emit(api.tabs.onAttached, arriving.id, { newWindowId: 1, newPosition: arriving.index });
    if (unavailable) remove(arriving.id);
    else await advance();
  }
  if (stale) {
    // The store missed tab 98's arrival, so the source of 99's move cannot be replayed.
    strip.push({ ...rest, id: 98, index: 5 }, { ...rest, id: 99, index: 6 });
    move(99, 5);
    remove(99);
  }
  if (scenario !== 'append after release' && scenario !== 'failed pin') pin();
  await advance();
  if (scenario === 'native drag of another pin') {
    move(12, 1);
    await advance();
  }
  const dragInserted = scenario.startsWith('native drag of inserted pin');
  if (dragInserted) {
    move(60, 2);
    await advance();
  }
  const moveIntoFolder = () =>
    w.send({
      type: 'pinMove',
      windowId: 1,
      toWindowId: 1,
      nodeId: row?.id,
      dest: { zone: 'pinned', folderId, index: 3 },
    });
  if (scenario === 'superseding panel move') await moveIntoFolder();
  const pinnedOrder = () => strip.filter((t) => t.pinned).map((t) => t.id);
  const moveUnrelatedPin = async () => {
    await w.send({
      type: 'pinMove',
      windowId: 1,
      toWindowId: 1,
      nodeId: itemId(12),
      dest: { zone: 'pinned', folderId, index: 0 },
    });
    await advance(6000);
    const afterEdit = pinnedOrder();
    expect(flattenItems(w.layout()).map((i) => i.tabId)).toEqual([60, 12, 20, 11]);
    strip = strip.filter((t) => t.id !== 61).map((t, index) => ({ ...t, index }));
    w.emit(api.tabs.onRemoved, 61, { windowId: 1, isWindowClosing: false });
    await advance(6000);
    for (const layout of [w.layout(), savedLayout()]) {
      expect(layout.pinned.map((node) => node.id)).toEqual([row?.id, folderId]);
      expect(flattenItems(layout).map((i) => i.tabId)).toEqual([60, 12, 20, 11]);
    }
    expect(pinnedOrder()).toEqual(afterEdit);
    return afterEdit;
  };
  if (scenario.startsWith('coherent read')) {
    const firstRead = Promise.withResolvers<typeof strip>();
    const retryRead = Promise.withResolvers<typeof strip>();
    let reads = 0;
    api.tabs.query.mockClear().mockImplementation(async () => {
      reads++;
      if (reads === 2) return firstRead.promise;
      if (reads === 3) return retryRead.promise;
      return strip;
    });
    lookup.resolve(tail);
    await advance();
    expect(reads).toBe(2);

    const updateTitle = (title: string) => {
      const updated = { ...rest, index: 4, title };
      strip = strip.map((t) => (t.id === 61 ? updated : t));
      w.emit(api.tabs.onUpdated, 61, { title }, updated);
    };
    const firstSnapshot = strip;
    updateTitle('Loading');
    firstRead.resolve(firstSnapshot);
    await advance();
    expect(api.tabs.move).not.toHaveBeenCalled();
    expect(w.layout().pinned.map((node) => node.id)).toEqual([row?.id, folderId]);
    expect(reads).toBe(3);

    const retrySnapshot = strip;
    const removed = scenario === 'coherent read retry interrupted by removal';
    const detached = scenario === 'coherent read retry interrupted by detach';
    const exhausted = scenario.startsWith('coherent read retry exhausted');
    const clean =
      scenario === 'coherent read invalidated once' ||
      scenario === 'coherent read retry succeeded before unrelated reorder';
    const native = scenario === 'coherent read retry superseded by native move';
    if (exhausted) updateTitle('Finished loading');
    if (native) move(60, 2);
    if (scenario === 'coherent read retry superseded by panel move') await moveIntoFolder();
    if (removed || detached) {
      strip = strip.filter((t) => t.id !== 60).map((t, index) => ({ ...t, index }));
      if (removed) w.emit(api.tabs.onRemoved, 60, { windowId: 1, isWindowClosing: false });
      else w.emit(api.tabs.onDetached, 60, { oldWindowId: 1, oldPosition: 3 });
    }
    retryRead.resolve(retrySnapshot);
    if (!clean) {
      await advance(6000);
      if (exhausted) {
        updateTitle('Another update after exhaustion');
        await advance(6000);
      }
      // A move or detach during a query schedules the store's ordinary structural resync.
      expect(api.tabs.query).toHaveBeenCalledTimes(native || detached ? 4 : 3);
      expect(api.tabs.move).not.toHaveBeenCalled();
      for (const layout of [w.layout(), savedLayout()]) {
        const hit = findNode(layout, row?.id ?? '');
        if (removed || detached) expect(hit?.node).toMatchObject({ tabId: null });
        else if (exhausted)
          expect(layout.pinned.map((node) => node.id)).toEqual([row?.id, folderId]);
        else {
          expect(hit?.parent?.id).toBe(folderId);
          expect(flattenItems(layout).map((i) => i.tabId)).toEqual(
            native ? [20, 11, 60, 12] : [20, 11, 12, 60],
          );
        }
      }
      if (scenario.endsWith('without pinned notification')) {
        move(60, 2);
        await advance(6000);
        expect(pinnedOrder()).toEqual([20, 11, 60, 12]);
        for (const layout of [w.layout(), savedLayout()])
          expect(flattenItems(layout).map((i) => i.tabId)).toEqual(pinnedOrder());
        expect(api.tabs.move).not.toHaveBeenCalled();
      }
      if (scenario === 'coherent read retry exhausted before unrelated reorder') {
        expect(await moveUnrelatedPin()).toEqual([12, 20, 11, 60]);
        expect(api.tabs.move.mock.calls).toEqual([[12, { index: 0 }]]);
        expect(api.tabs.query).toHaveBeenCalledTimes(3);
      }
      if (scenario === 'coherent read retry exhausted before new pin') {
        const nextLookup = Promise.withResolvers<ReturnType<typeof tab>>();
        const nextTail = tab(30);
        api.tabs.get.mockReturnValueOnce(nextLookup.promise);
        w.replace(30, 20);
        strip = [nextTail, ...strip.slice(1)];
        w.attach(strip);
        await advance();
        await w.send({
          type: 'pinTabs',
          windowId: 1,
          tabIds: [61],
          dest: { zone: 'pinned', folderId: null, index: 1 },
        });
        expect(api.tabs.update).toHaveBeenCalledWith(61, { pinned: true });
        const nextPin = { ...rest, index: 4, pinned: true };
        strip = strip.map((t) => (t.id === 61 ? nextPin : t));
        api.tabs.query.mockResolvedValue(strip);
        w.emit(api.tabs.onUpdated, 61, { pinned: true }, nextPin);
        await advance();

        const nextRead = Promise.withResolvers<typeof strip>();
        const nextRetry = Promise.withResolvers<typeof strip>();
        api.tabs.query
          .mockClear()
          .mockResolvedValueOnce(strip)
          .mockReturnValueOnce(nextRead.promise)
          .mockReturnValueOnce(nextRetry.promise);
        nextLookup.resolve(nextTail);
        await advance();
        const nextSnapshot = strip;
        const changed = { ...tab(11, 1), title: 'Another title during the new pin read' };
        strip = strip.map((t) => (t.id === 11 ? changed : t));
        api.tabs.query.mockResolvedValue(strip);
        w.emit(api.tabs.onUpdated, 11, { title: changed.title }, changed);
        expect(api.tabs.move).not.toHaveBeenCalled();
        nextRead.resolve(nextSnapshot);
        await advance();
        expect(api.tabs.query).toHaveBeenCalledTimes(3);
        expect(api.tabs.move).not.toHaveBeenCalled();
        nextRetry.resolve(strip);
        await advance(6000);
        expect(api.tabs.query).toHaveBeenCalledTimes(3);
        expect(api.tabs.move.mock.calls).toEqual([[61, { index: 0 }]]);
        expect(pinnedOrder()).toEqual([61, 30, 11, 12, 60]);
        for (const layout of [w.layout(), savedLayout()]) {
          expect(flattenItems(layout).map((i) => i.tabId)).toEqual([60, 61, 30, 11, 12]);
          expect(layout.pinned[0]?.id).toBe(row?.id);
        }
      }
      return;
    }
  } else lookup.resolve(tail);
  await advance();
  if (scenario === 'append after release') pin();
  await advance(300);
  if (scenario === 'native drag after confirmation') {
    expect(strip.filter((t) => t.pinned).map((t) => t.id)).toEqual([60, 20, 11, 12]);
    move(60, 3);
    await advance();
  }
  await advance(5300);
  if (scenario === 'coherent read retry succeeded before unrelated reorder') {
    expect(pinnedOrder()).toEqual([60, 20, 11, 12]);
    expect(api.tabs.move.mock.calls).toEqual([[60, { index: 0 }]]);
    expect(await moveUnrelatedPin()).toEqual([60, 12, 20, 11]);
    return;
  }
  const first =
    !dragInserted &&
    !unavailable &&
    !stale &&
    ![
      'panel append',
      'failed pin',
      'superseding panel move',
      'native drag after confirmation',
    ].includes(scenario);
  const otherPins = scenario === 'native drag of another pin' ? [20, 12, 11] : [20, 11, 12];
  if (pinnedAhead) otherPins.splice(1, 0, 62);
  const expected = dragInserted
    ? [20, 11, 60, 12]
    : first
      ? [60, ...otherPins]
      : scenario === 'failed pin'
        ? otherPins
        : [...otherPins, 60];
  expect(strip.filter((t) => t.pinned).map((t) => t.id)).toEqual(expected);
  expect(api.tabs.move.mock.calls).toEqual(
    first || scenario === 'native drag after confirmation' ? [[60, { index: 0 }]] : [],
  );
  for (const layout of [w.layout(), savedLayout()]) {
    expect(flattenItems(layout).map((i) => i.tabId)).toEqual(expected);
    if (scenario === 'failed pin') continue;
    if (
      dragInserted ||
      unavailable ||
      stale ||
      ['superseding panel move', 'native drag after confirmation'].includes(scenario)
    ) {
      expect(findNode(layout, row?.id ?? '')?.parent?.id).toBe(folderId);
    } else {
      expect(layout.pinned.at(first ? 0 : -1)?.id).toBe(row?.id);
    }
    expect(flattenItems(layout).find((i) => i.tabId === 20)?.id).toBe(itemId(10));
  }
});

it('keeps the order of multiple panel insertions when the first append shifts the next tab', async () => {
  const w = await reviewFixture();
  const ordinary = (id: number, index: number) => ({
    ...tab(id, index),
    pinned: false,
    url: `https://ordinary.test/${id}`,
  });
  let strip = [tab(10), tab(11, 1), tab(12, 2), ordinary(61, 3), ordinary(60, 4), ordinary(62, 5)];
  w.attach(strip);
  await advance();
  const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
  const tail = tab(20);
  api.tabs.get.mockReturnValueOnce(lookup.promise);
  w.replace(20, 10);
  strip = [tail, ...strip.slice(1)];
  w.attach(strip);
  await advance();
  const move = (id: number, index: number) => {
    const moved = moveTab(strip, id, index);
    strip = moved.next;
    w.emit(api.tabs.onMoved, id, moved.event);
  };
  api.tabs.move.mockImplementation(async (id, { index }) => move(id, index));
  await w.send({
    type: 'pinTabs',
    windowId: 1,
    tabIds: [62, 60],
    dest: { zone: 'pinned', folderId: null, index: 0 },
  });
  for (const [id, index] of [
    [62, 3],
    [60, 4],
  ] as const) {
    const pinned = { ...ordinary(id, index), pinned: true };
    w.emit(api.tabs.onUpdated, id, { pinned: true }, pinned);
    move(id, index);
    strip = strip.map((t) => (t.id === id ? pinned : t));
  }
  api.tabs.query.mockResolvedValue(strip);
  await advance();
  lookup.resolve(tail);
  await advance(1000);
  expect(strip.filter((t) => t.pinned).map((t) => t.id)).toEqual([62, 60, 20, 11, 12]);
  expect(flattenItems(w.layout()).map((item) => item.tabId)).toEqual([62, 60, 20, 11, 12]);
  expect(api.tabs.move.mock.calls).toEqual([
    [60, { index: 0 }],
    [62, { index: 0 }],
  ]);
});

// Replacement tracking lives in worker memory. A restart inside the hold loses the chain:
// the saved row keeps its place and home but goes dormant, and the tail gets its own row.
// Nothing saved is lost. Pairing them would need the chain persisted to storage.session.
it.each(['during the hold', 'after the hold settled'] as const)(
  'restarts the background %s without losing the saved row',
  async (when) => {
    const w = await reviewFixture();
    const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
    api.tabs.get.mockReturnValueOnce(lookup.promise);
    w.replace(20, 10);
    const strip = [tab(20), tab(11, 1), tab(12, 2)];
    api.tabs.query.mockResolvedValue(strip);
    await advance();
    const settled = when === 'after the hold settled';
    if (settled) {
      lookup.resolve(tab(20));
      await advance();
    }
    expect(w.rows()).toEqual([
      ['i10', settled ? 20 : 10],
      ['i11', 11],
      ['i12', 12],
    ]);
    const restoredStore = api.storage.local.set.mock.calls.length ? persisted() : undefined;
    // The worker stops: timers and the pending lookup die with it.
    vi.clearAllTimers();
    vi.clearAllMocks();
    const resumed = await reviewFixture({ restoredStore, bootTabs: strip });
    await advance(6000);

    const layouts = [resumed.layout(), ...(settled ? [] : [savedLayout()])];
    for (const layout of layouts) {
      const folder = layout.pinned[0];
      if (folder?.kind !== 'folder') throw new Error('Missing saved folder');
      expect(folder.children[0]).toMatchObject({
        id: itemId(10),
        homeUrl: home,
        tabId: settled ? 20 : null,
      });
      const tailRows = flattenItems(layout).filter((row) => row.tabId === 20);
      expect(tailRows).toHaveLength(1);
      if (!settled) {
        // The gap: the tail is a second row next to the dormant original.
        expect(tailRows[0]?.id).not.toBe(itemId(10));
        expect(folder.children.map((row) => (row.kind === 'item' ? row.tabId : row.id))).toEqual([
          null,
          20,
          11,
          12,
        ]);
      } else expect(flattenItems(layout)).toHaveLength(3);
    }
    expect(api.tabs.move).not.toHaveBeenCalled();
  },
);
