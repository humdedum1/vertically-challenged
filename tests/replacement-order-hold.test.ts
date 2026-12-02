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
      move: vi.fn(async () => {}),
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

it.each([false, true])(
  'preserves an explicit order when a replacement interrupts retrying a failed native move (concurrent attach: %s)',
  async (attach) => {
    const w = await reviewFixture();
    let strip = [tab(10), tab(11, 1), tab(12, 2)];
    let blocked = true;
    const move = api.tabs.move as ReturnType<
      typeof vi.fn<(id: number, options: { index: number }) => Promise<void>>
    >;
    move.mockImplementation(async (id, { index }) => {
      if (blocked) throw new Error('Tabs cannot be edited right now');
      const oldIndex = strip.findIndex((t) => t.id === id);
      if (oldIndex < 0) throw new Error('Move targeted a missing tab');
      strip.splice(index, 0, ...strip.splice(oldIndex, 1));
      strip = strip.map((t, position) => ({ ...t, index: position }));
      api.tabs.query.mockResolvedValue(strip);
      w.emit(api.tabs.onMoved, id, { windowId: 1, fromIndex: oldIndex, toIndex: index });
    });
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

    const disk = api.storage.local.set.mock.calls
      .map(([value]) => value[LAYOUTS_KEY] as LayoutStore | undefined)
      .filter((value): value is LayoutStore => value !== undefined)
      .at(-1);
    const saved = disk?.layouts[0];
    if (!saved) throw new Error('Layout was never saved');
    expect.soft(w.rows()).toEqual([
      ['i10', 20],
      ['i12', 12],
      ['i11', 11],
    ]);
    expect
      .soft(flattenItems(saved).map((row) => row.id))
      .toEqual([itemId(10), itemId(12), itemId(11)]);
    expect.soft(strip.map((t) => t.id)).toEqual([20, 12, 11]);
  },
);
