import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startBackground } from '../src/background/index';
import { ALIVE_KEY } from '../src/background/pins/pin-manager';
import { HELD_KEY, REPAIR_ALARM } from '../src/background/read-repair';
import type { WorkerMessage } from '../src/shared/protocol';

const api = vi.hoisted(() => {
  const event = () => ({ addListener: vi.fn() });
  const area = () => ({
    get: vi.fn(async (_key: unknown): Promise<Record<string, unknown>> => ({})),
    set: vi.fn(async (_values: Record<string, unknown>) => {}),
    remove: vi.fn(async (_key: unknown) => {}),
  });
  return {
    tabs: {
      create: vi.fn(),
      query: vi.fn(),
      update: vi.fn(async () => {}),
      move: vi.fn(async () => {}),
      onReplaced: event(),
      onAttached: event(),
      onCreated: event(),
      onUpdated: event(),
      onRemoved: event(),
      onActivated: event(),
      onMoved: event(),
      onDetached: event(),
    },
    windows: {
      get: vi.fn(),
      getAll: vi.fn(),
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

beforeEach(() => {
  vi.clearAllMocks();
  api.storage.session.get.mockResolvedValue({ [ALIVE_KEY]: true });
});

afterEach(() => {
  vi.useRealTimers();
});

it('reads normal windows at startup and ignores pinned tabs in popup and app windows', async () => {
  const windows = [
    { id: 1, type: 'normal', incognito: false, focused: true },
    { id: 2, type: 'popup', incognito: false, focused: false },
    { id: 3, type: 'app', incognito: false, focused: false },
  ];
  api.windows.getAll.mockImplementation(async ({ windowTypes }: { windowTypes: string[] }) =>
    windows.filter((window) => windowTypes.includes(window.type)),
  );
  api.tabs.query.mockImplementation(async ({ windowType }: { windowType?: string }) =>
    windows
      .filter((window) => !windowType || window.type === windowType)
      .map((window) => ({
        id: window.id * 10,
        windowId: window.id,
        url: 'https://site.test/',
        index: 0,
        active: true,
        pinned: true,
        incognito: false,
        discarded: false,
      })),
  );
  startBackground();

  const port = {
    name: 'vc-panel',
    sender: { id: 'fixture-extension' },
    postMessage: vi.fn<(message: WorkerMessage) => void>(),
    onMessage: { addListener: vi.fn() },
    onDisconnect: { addListener: vi.fn() },
  };
  api.runtime.onConnect.addListener.mock.calls[0]?.[0](port);
  const subscribe = port.onMessage.addListener.mock.calls[0]?.[0];
  for (const { id } of windows) await subscribe({ type: 'subscribe', windowId: id });

  expect(port.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'snapshot',
      windowId: 1,
      tabs: [expect.objectContaining({ id: 10 })],
    }),
  );
  for (const windowId of [2, 3]) {
    expect(port.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'snapshot', windowId, tabs: [] }),
    );
  }
});

it('repairs normal windows through the fallback and drops failed popup and app reads', async () => {
  vi.useFakeTimers();
  const normal = { id: 1, type: 'normal', incognito: false, focused: true };
  const popup = { id: 2, type: 'popup', incognito: false, focused: false };
  const app = { id: 3, type: 'app', incognito: false, focused: false };
  api.windows.getAll.mockResolvedValue([normal]);
  api.windows.get.mockImplementation(
    async (id: number, { windowTypes }: { windowTypes: string[] }) => {
      const match = [normal, popup, app].find((window) => window.id === id);
      if (!match || !windowTypes.includes(match.type)) throw new Error(`No window with id: ${id}.`);
      return match;
    },
  );
  const normalTab = {
    id: 10,
    windowId: normal.id,
    url: 'https://site.test/',
    index: 0,
    active: true,
    pinned: false,
    incognito: false,
    discarded: false,
  };
  let startup = true;
  api.tabs.query.mockImplementation(async ({ windowId }: { windowId?: number }) => {
    if (windowId !== undefined) throw new Error('Targeted read temporarily unavailable');
    if (!startup) return [normalTab];
    startup = false;
    return [];
  });

  startBackground();
  const moveTab = api.tabs.onMoved.addListener.mock.calls[0]?.[0];
  for (const { id } of [popup, app]) {
    moveTab(id * 10, { windowId: id, fromIndex: 0, toIndex: 1 });
  }
  await vi.advanceTimersByTimeAsync(5000);

  // A filtered-out window looks gone, which also clears its hold.
  for (const { id } of [popup, app]) {
    expect(api.windows.get).toHaveBeenCalledWith(id, {
      windowTypes: expect.arrayContaining(['normal', 'popup', 'app']),
    });
  }
  const queries = api.tabs.query.mock.calls.map(([query]) => query);
  expect(queries.filter((query) => query.windowId === undefined)).toEqual([
    { windowType: 'normal' },
    { windowType: 'normal' },
  ]);
  const savedHolds = api.storage.session.set.mock.calls
    .map(([values]) => values[HELD_KEY])
    .filter((value) => value !== undefined);
  expect(savedHolds.at(-1)).toEqual({
    [normal.id]: [expect.objectContaining({ id: normalTab.id })],
  });

  api.tabs.query.mockClear();
  api.alarms.onAlarm.addListener.mock.calls[0]?.[0]({ name: REPAIR_ALARM });
  await vi.advanceTimersByTimeAsync(100);
  expect(api.tabs.query.mock.calls.map(([query]) => query)).toEqual([
    { windowId: normal.id },
    { windowType: 'normal' },
  ]);
});

it('repairs a normal window that becomes visible between startup lookups', async () => {
  vi.useFakeTimers();
  const normal = { id: 4, type: 'normal', incognito: false, focused: true };
  api.tabs.query.mockResolvedValue([]);
  api.windows.getAll.mockResolvedValue([]);
  api.windows.get.mockRejectedValue(new Error('Window still opening'));

  startBackground();
  const moveTab = api.tabs.onMoved.addListener.mock.calls[0]?.[0];
  moveTab(40, { windowId: normal.id, fromIndex: 0, toIndex: 1 });
  await vi.advanceTimersByTimeAsync(49);
  expect(api.windows.get).toHaveBeenCalledTimes(1);
  expect(api.tabs.query).not.toHaveBeenCalledWith({ windowId: normal.id });

  api.windows.get.mockResolvedValue(normal);
  await vi.advanceTimersByTimeAsync(1);
  expect(api.windows.get).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(100);
  expect(api.tabs.query).toHaveBeenCalledWith({ windowId: normal.id });
});

it('starts repair without waiting when either lookup confirms a normal window', async () => {
  vi.useFakeTimers();
  api.tabs.query.mockResolvedValue([]);
  api.windows.getAll.mockResolvedValue([]);
  api.windows.get.mockImplementation(async (id: number) => {
    if (id === 5) throw new Error('Lookup temporarily unavailable');
    return { id, type: 'normal' };
  });

  startBackground();
  await vi.advanceTimersByTimeAsync(0);
  api.windows.getAll.mockResolvedValue([{ id: 5, type: 'normal' }]);
  const moveTab = api.tabs.onMoved.addListener.mock.calls[0]?.[0];
  for (const windowId of [4, 5]) {
    moveTab(windowId * 10, { windowId, fromIndex: 0, toIndex: 1 });
  }
  await vi.advanceTimersByTimeAsync(49);
  expect(api.tabs.query).toHaveBeenCalledWith({ windowId: 4 });
  expect(api.tabs.query).toHaveBeenCalledWith({ windowId: 5 });
});

it('releases the window after one 50 ms wait when both lookups fail', async () => {
  vi.useFakeTimers();
  api.tabs.query.mockResolvedValue([]);
  api.windows.getAll.mockResolvedValue([]);
  api.windows.get.mockRejectedValue(new Error('Window still opening'));

  startBackground();
  const moveTab = api.tabs.onMoved.addListener.mock.calls[0]?.[0];
  moveTab(40, { windowId: 4, fromIndex: 0, toIndex: 1 });
  await vi.advanceTimersByTimeAsync(49);
  expect(api.windows.get).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(api.windows.get).toHaveBeenCalledTimes(2);

  // A move for the same window is ignored while its previous check is pending.
  api.windows.get.mockResolvedValue({ id: 4, type: 'normal' });
  moveTab(40, { windowId: 4, fromIndex: 1, toIndex: 0 });
  await vi.advanceTimersByTimeAsync(0);
  expect(api.windows.get).toHaveBeenCalledTimes(3);
});

it('stops after two inconclusive lookups and skips retries for closed windows', async () => {
  vi.useFakeTimers();
  api.tabs.query.mockResolvedValue([]);
  api.windows.getAll.mockResolvedValue([]);
  api.windows.get.mockImplementation(async (id: number) => {
    if (id === 5) throw new Error('No window with id: 5.');
    throw new Error('Window still opening');
  });

  startBackground();
  const moveTab = api.tabs.onMoved.addListener.mock.calls[0]?.[0];
  for (const windowId of [4, 5]) {
    moveTab(windowId * 10, { windowId, fromIndex: 0, toIndex: 1 });
  }
  await vi.advanceTimersByTimeAsync(5000);
  const ids = api.windows.get.mock.calls.map(([id]) => id);
  expect(ids.filter((id) => id === 4)).toHaveLength(2);
  expect(ids.filter((id) => id === 5)).toHaveLength(1);
  expect(api.tabs.query).toHaveBeenCalledTimes(1);
});
