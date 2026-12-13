import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startBackground } from '../src/background/index';
import { ALIVE_KEY } from '../src/background/pins/pin-manager';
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

it('queries only normal windows when startup retries fall back to a global tab read', async () => {
  vi.useFakeTimers();
  const window = { id: 1, type: 'normal', incognito: false, focused: true };
  api.windows.getAll.mockResolvedValue([window]);
  api.windows.get.mockResolvedValue(window);
  api.tabs.query.mockImplementation(async ({ windowId }: { windowId?: number }) => {
    if (windowId === window.id) throw new Error('Targeted read temporarily unavailable');
    return [];
  });

  startBackground();
  await vi.advanceTimersByTimeAsync(5000);

  expect(api.tabs.query.mock.calls.map(([query]) => query)).toEqual([
    { windowType: 'normal' },
    { windowId: window.id },
    { windowId: window.id },
    { windowType: 'normal' },
  ]);
});
