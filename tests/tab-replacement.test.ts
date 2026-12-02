import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startBackground } from '../src/background/index';
import { ALIVE_KEY } from '../src/background/pins/pin-manager';
import {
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
});
afterEach(() => vi.useRealTimers());

async function reviewFixture({
  dormantUrl,
  dormantInOtherWindow = false,
}: {
  dormantUrl?: string;
  dormantInOtherWindow?: boolean;
} = {}) {
  const id = 'l0000000001';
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
        pinned: [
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
    key === LAYOUTS_KEY ? { [LAYOUTS_KEY]: initial } : {},
  );
  api.storage.session.get.mockImplementation(async (key) =>
    key === ALIVE_KEY ? { [ALIVE_KEY]: true } : {},
  );
  api.tabs.query.mockReset().mockResolvedValue(boot);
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
    sender: {},
    postMessage: vi.fn(),
    onMessage: { addListener: vi.fn() },
    onDisconnect: { addListener: vi.fn() },
  };
  emit(api.runtime.onConnect, panel);
  const send = (message: unknown) => emit(panel.onMessage, message);
  await send({ type: 'subscribe', windowId: 1 });
  const messages = () => panel.postMessage.mock.calls.map(([m]) => m);
  const layout = () => {
    const current = messages()
      .filter((m) => m.type === 'layout' && m.windowId === 1)
      .at(-1)?.layout;
    if (!current || current.id !== id) throw new Error('Original layout is not bound');
    return current as LayoutStore['layouts'][number];
  };
  const rows = () => flattenItems(layout()).map((i) => [i.id.replace(/^i0+/, 'i'), i.tabId]);
  const attach = (tabs: ReturnType<typeof tab>[]) => {
    const newTab = { ...tab(99, tabs.length), pinned: false, url: 'https://attached.test/' };
    api.tabs.query.mockResolvedValue([...tabs, newTab]);
    emit(api.tabs.onAttached, 99, { newWindowId: 1 });
  };
  const replace = (added: number, removed: number) => emit(api.tabs.onReplaced, added, removed);
  return { layout, rows, emit, send, attach, replace, messages };
}

const advance = (ms = 300) => vi.advanceTimersByTimeAsync(ms);

function savedLayout(): WindowLayout {
  const saved = api.storage.local.set.mock.calls
    .map(([value]) => value[LAYOUTS_KEY] as LayoutStore | undefined)
    .filter((value): value is LayoutStore => value !== undefined)
    .at(-1)?.layouts[0];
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

it.each(['expired', 'closed', 'ambiguous', 'wrong scope'])(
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
    result.resolve({ ...tab(20), incognito: kind === 'wrong scope' });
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
      if (kind === 'closed' || kind === 'wrong scope') expect(flattenItems(layout)).toHaveLength(3);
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
