import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startBackground } from '../src/background/index';
import { ALIVE_KEY } from '../src/background/pins/pin-manager';
import { flattenItems, LAYOUTS_KEY, type LayoutStore } from '../src/shared/layout';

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
  api.tabs.get.mockReset();
  api.tabs.move.mockReset();
});
afterEach(() => vi.useRealTimers());

async function reviewFixture({
  boot = [tab(10), tab(11, 1), tab(12, 2)],
  saved = boot,
  dormantUrl,
  restart = false,
  startupClose,
}: {
  boot?: ReturnType<typeof tab>[];
  saved?: ReturnType<typeof tab>[];
  dormantUrl?: string;
  restart?: boolean;
  startupClose?: number;
} = {}) {
  const id = 'l0000000001';
  const row = (t: ReturnType<typeof tab>, homeUrl = t.url) => ({
    kind: 'item' as const,
    id: itemId(t.id),
    tabId: t.id,
    homeUrl,
    lastUrl: t.url,
    title: t.url,
  });
  const initial: LayoutStore = {
    v: 1,
    bindings: [{ layoutId: id, windowId: restart ? 77 : 1 }],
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
            children: saved.map((t) => row(t, t.id === 10 ? home : t.url)),
          },
          ...(dormantUrl ? [{ ...row({ ...tab(90), url: dormantUrl }), tabId: null }] : []),
        ],
      },
    ],
  };
  api.storage.local.get.mockImplementation(async (key) =>
    key === LAYOUTS_KEY ? { [LAYOUTS_KEY]: initial } : {},
  );
  api.storage.session.get.mockImplementation(async (key) =>
    key === ALIVE_KEY && !restart ? { [ALIVE_KEY]: true } : {},
  );
  api.tabs.query.mockReset().mockResolvedValue(boot);
  api.tabGroups.query.mockReset().mockResolvedValue([]);
  const emit = (event: { addListener: ReturnType<typeof vi.fn> }, ...args: unknown[]) => {
    const listener = event.addListener.mock.calls[0]?.[0];
    if (typeof listener !== 'function') throw new Error('Missing registered listener');
    return listener(...args);
  };
  const groups = Promise.withResolvers<[]>();
  if (startupClose !== undefined) api.tabGroups.query.mockReturnValueOnce(groups.promise);
  startBackground();
  if (startupClose !== undefined) {
    await vi.advanceTimersByTimeAsync(0);
    expect(api.tabGroups.query).toHaveBeenCalledWith({});
    emit(api.tabs.onRemoved, startupClose, { windowId: 1, isWindowClosing: false });
    groups.resolve([]);
  }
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
  if (startupClose === undefined)
    expect(rows().map((entry) => entry[0])).toEqual([
      ...saved.map((t) => `i${t.id}`),
      ...(dormantUrl ? ['i90'] : []),
    ]);
  return { layout, rows, emit, send, attach, replace, messages };
}

const advance = (ms = 300) => vi.advanceTimersByTimeAsync(ms);

function savedItems() {
  const saved = api.storage.local.set.mock.calls
    .map(([value]) => value[LAYOUTS_KEY] as LayoutStore | undefined)
    .filter((value): value is LayoutStore => value !== undefined)
    .at(-1)?.layouts[0];
  if (!saved) throw new Error('Layout was never saved');
  return flattenItems(saved);
}

function moveTab(strip: ReturnType<typeof tab>[], id: number, index: number) {
  const fromIndex = strip.findIndex((t) => t.id === id);
  if (fromIndex < 0) throw new Error('Move targeted a missing tab');
  strip.splice(index, 0, ...strip.splice(fromIndex, 1));
  const next = strip.map((t, position) => ({ ...t, index: position }));
  api.tabs.query.mockResolvedValue(next);
  return { next, event: { windowId: 1, fromIndex, toIndex: index } };
}

it.each([
  { attach: false, node: 12, index: 1, intended: [10, 12, 11] },
  { attach: true, node: 12, index: 1, intended: [10, 12, 11] },
  { attach: true, node: 10, index: 2, intended: [11, 12, 10] },
])(
  'preserves a failed panel move interrupted by replacement (moved pin: $node, concurrent attach: $attach)',
  async ({ attach, node, index, intended }) => {
    const w = await reviewFixture();
    let strip = [tab(10), tab(11, 1), tab(12, 2)];
    let blocked = true;
    const move = api.tabs.move;
    move.mockImplementation(async (id, { index }) => {
      if (blocked) throw new Error('Tabs cannot be edited right now');
      const { next, event } = moveTab(strip, id, index);
      strip = next;
      w.emit(api.tabs.onMoved, id, event);
    });
    await w.send({
      type: 'pinMove',
      windowId: 1,
      toWindowId: 1,
      nodeId: itemId(node),
      dest: { zone: 'pinned', folderId, index },
    });
    await advance(0);
    expect(w.rows()).toEqual(intended.map((id) => [`i${id}`, id]));
    expect(move).toHaveBeenCalled();
    expect(strip.map((t) => t.id)).toEqual([10, 11, 12]);
    blocked = false;

    const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
    api.tabs.get.mockReturnValueOnce(lookup.promise);
    w.replace(20, 10);
    strip = [tab(20), tab(11, 1), tab(12, 2)];
    if (attach) w.attach(strip);
    else api.tabs.query.mockResolvedValue(strip);
    await advance();
    lookup.resolve(tab(20));
    await advance(1000);

    const replacement = (id: number) => (id === 10 ? 20 : id);
    expect.soft(w.rows()).toEqual(intended.map((id) => [`i${id}`, replacement(id)]));
    expect.soft(savedItems().map((row) => row.id)).toEqual(intended.map(itemId));
    expect.soft(strip.map((t) => t.id)).toEqual(intended.map(replacement));
  },
);

it('preserves a panel order when the move retry fires while a replacement is held', async () => {
  const w = await reviewFixture();
  let strip = [tab(10), tab(11, 1), tab(12, 2)];
  const move = api.tabs.move;
  let blocked = true;
  move.mockImplementation(async (id, { index }) => {
    if (blocked) throw new Error('Tabs cannot be edited right now');
    const { next, event } = moveTab(strip, id, index);
    strip = next;
    w.emit(api.tabs.onMoved, id, event);
  });
  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: itemId(12),
    dest: { zone: 'pinned', folderId, index: 1 },
  });
  await advance(950);
  expect(w.rows()).toEqual([
    ['i10', 10],
    ['i12', 12],
    ['i11', 11],
  ]);
  const attempted = move.mock.calls.length;
  expect(attempted).toBeGreaterThan(0);
  expect(strip.map((t) => t.id)).toEqual([10, 11, 12]);
  blocked = false;

  const read = Promise.withResolvers<ReturnType<typeof tab>[]>();
  const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
  const attached = { ...tab(99, 3), pinned: false };
  api.tabs.query.mockReturnValueOnce(read.promise);
  w.emit(api.tabs.onAttached, 99, { newWindowId: 1 });
  await advance(25); // the flush waits on the window read, before the 1,000 ms move retry
  expect(api.tabs.query).toHaveBeenLastCalledWith({ windowId: 1 });
  api.tabs.get.mockReturnValueOnce(lookup.promise);
  w.replace(20, 10);
  strip = [tab(20), tab(11, 1), tab(12, 2), attached];
  api.tabs.query.mockResolvedValue(strip);
  await advance(50); // retry runs with the old tab snapshot and a known replacement hold
  read.resolve(strip);
  await advance(100);
  lookup.resolve(tab(20));
  await advance(1200);

  expect.soft(w.rows()).toEqual([
    ['i10', 20],
    ['i12', 12],
    ['i11', 11],
  ]);
  expect.soft(savedItems().map((row) => row.id)).toEqual([itemId(10), itemId(12), itemId(11)]);
  expect.soft(strip.map((t) => t.id)).toEqual([20, 12, 11, 99]);
});

it('accepts a later native drag after a fresh read confirms the panel reorder during a replacement hold', async () => {
  const w = await reviewFixture();
  let strip = [tab(10), tab(11, 1), tab(12, 2)];
  const move = api.tabs.move;
  const drag = (id: number, index: number) => {
    const { next, event } = moveTab(strip, id, index);
    strip = next;
    w.emit(api.tabs.onMoved, id, event);
  };
  move.mockImplementation(async (id, { index }) => drag(id, index));
  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: itemId(12),
    dest: { zone: 'pinned', folderId, index: 1 },
  });
  await advance(0);
  expect(w.rows()).toEqual([
    ['i10', 10],
    ['i12', 12],
    ['i11', 11],
  ]);
  expect(strip.map((t) => t.id)).toEqual([10, 12, 11]);

  const lookup = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(lookup.promise);
  w.replace(20, 10);
  strip = [tab(20), tab(12, 1), tab(11, 2), { ...tab(99, 3), pinned: false }];
  api.tabs.query.mockResolvedValue(strip);
  w.emit(api.tabs.onAttached, 99, { newWindowId: 1 });
  await advance(100);
  expect(api.tabs.query).toHaveBeenLastCalledWith({ windowId: 1 });
  expect(
    w
      .messages()
      .some((msg) => msg.type === 'patch' && JSON.stringify(msg.patch.order) === '[20,12,11,99]'),
  ).toBe(true);
  const completed = move.mock.calls.length;
  drag(11, 1);
  await advance(100);
  expect(strip.map((t) => t.id)).toEqual([20, 11, 12, 99]);
  lookup.resolve(tab(20));
  await advance(1200);

  expect.soft(w.rows()).toEqual([
    ['i10', 20],
    ['i11', 11],
    ['i12', 12],
  ]);
  expect.soft(savedItems().map((row) => row.id)).toEqual([itemId(10), itemId(11), itemId(12)]);
  expect.soft(strip.map((t) => t.id)).toEqual([20, 11, 12, 99]);
  expect.soft(move).toHaveBeenCalledTimes(completed);
});

it.each([false, true])(
  'keeps a rejected replacement check until a newer pin event is read (stale read includes unpinned tail: %s)',
  async (listed) => {
    const w = await reviewFixture();
    const tail = tab(20);
    const final = [tail, tab(11, 1), tab(12, 2)];
    const read = Promise.withResolvers<(typeof tail)[]>();
    api.tabs.get.mockRejectedValueOnce(new Error('Replacement lookup failed'));
    api.tabs.query.mockReturnValueOnce(read.promise).mockResolvedValue(final);
    w.replace(20, 10);
    await advance(100);
    expect(api.tabs.query).toHaveBeenLastCalledWith({ windowId: 1 });
    w.emit(api.tabs.onUpdated, 20, { pinned: true }, tail);
    read.resolve(
      listed ? [tab(11, 0), tab(12, 1), { ...tail, pinned: false, index: 2 }] : final.slice(1),
    );
    await advance(5600);
    expect.soft(w.rows()).toEqual([
      ['i10', 20],
      ['i11', 11],
      ['i12', 12],
    ]);
    expect.soft(savedItems().map((row) => [row.id, row.tabId])).toEqual([
      [itemId(10), 20],
      [itemId(11), 11],
      [itemId(12), 12],
    ]);
  },
);
