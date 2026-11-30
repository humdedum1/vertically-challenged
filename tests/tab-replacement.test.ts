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

async function fixture() {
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
            kind: 'folder',
            id: 'fx',
            name: 'Duplicates',
            icon: 'folder',
            collapsed: false,
            children: [10, 11].map((tabId) => ({
              kind: 'item',
              id: `i${tabId}`,
              tabId,
              homeUrl: tabId === 10 ? home : url,
              lastUrl: url,
              title: url,
            })),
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
  api.tabs.query.mockResolvedValue([tab(10), tab(11, 1)]);
  startBackground();
  await vi.advanceTimersByTimeAsync(300);
  const replace = api.tabs.onReplaced.addListener.mock.calls[0]?.[0];
  if (!replace) throw new Error('Replacement listener not registered');
  const attach = api.tabs.onAttached.addListener.mock.calls[0]?.[0];
  if (!attach) throw new Error('Attachment listener not registered');
  const savedLayout = () => {
    const stored = api.storage.local.set.mock.calls
      .map(([write]) => write[LAYOUTS_KEY] as LayoutStore | undefined)
      .filter((write) => write !== undefined)
      .at(-1);
    const layout = stored?.layouts.find((layout) => layout.id === id);
    if (!layout) throw new Error('Original layout was not written');
    return layout;
  };
  return { replace, attach, savedLayout };
}

it.each([
  { result: 'rejects first', flushFirst: false },
  { result: 'rejects first', flushFirst: true },
  { result: 'rejects last', flushFirst: true },
  { result: 'resolves last', flushFirst: true },
])(
  'recovers the original folder row when the intermediate lookup $result (flush first: $flushFirst)',
  async ({ result, flushFirst }) => {
    const { replace, savedLayout } = await fixture();
    const intermediate = Promise.withResolvers<ReturnType<typeof tab>>();
    const final = Promise.withResolvers<ReturnType<typeof tab>>();
    api.tabs.get.mockReturnValueOnce(intermediate.promise).mockReturnValueOnce(final.promise);
    replace(20, 10);
    replace(30, 20);
    api.tabs.query.mockResolvedValue([tab(30), tab(11, 1)]);
    if (flushFirst) await vi.advanceTimersByTimeAsync(30);
    if (result === 'rejects first') intermediate.reject(new Error('No tab with id 20'));
    final.resolve(tab(30));
    await vi.advanceTimersByTimeAsync(300);
    if (result === 'rejects last') intermediate.reject(new Error('No tab with id 20'));
    if (result === 'resolves last') intermediate.resolve(tab(20));
    await vi.advanceTimersByTimeAsync(300);

    expect(savedLayout().pinned).toMatchObject([
      {
        id: 'fx',
        children: [
          { id: 'i10', tabId: 30 },
          { id: 'i11', tabId: 11 },
        ],
      },
    ]);
    expect(flattenItems(savedLayout())).toHaveLength(2);
  },
);

it.each([{ result: 'rejects first' }, { result: 'resolves last' }])(
  'keeps the original row when a resync sees the intermediate tab and its lookup $result',
  async ({ result }) => {
    const { replace, attach, savedLayout } = await fixture();
    const intermediate = Promise.withResolvers<ReturnType<typeof tab>>();
    const final = Promise.withResolvers<ReturnType<typeof tab>>();
    api.tabs.get.mockReturnValueOnce(intermediate.promise).mockReturnValueOnce(final.promise);
    replace(20, 10);
    api.tabs.query.mockResolvedValue([tab(11), tab(20, 1)]);
    attach(99, { newWindowId: 1 });
    await vi.advanceTimersByTimeAsync(300);
    expect(api.tabs.move).not.toHaveBeenCalled();

    replace(30, 20);
    api.tabs.query.mockResolvedValue([tab(30), tab(11, 1)]);
    if (result === 'rejects first') intermediate.reject(new Error('No tab with id 20'));
    final.resolve(tab(30));
    await vi.advanceTimersByTimeAsync(300);
    if (result === 'resolves last') intermediate.resolve(tab(20));
    await vi.advanceTimersByTimeAsync(6000);

    expect(savedLayout().pinned).toMatchObject([
      {
        id: 'fx',
        children: [
          { id: 'i10', tabId: 30, homeUrl: home, lastUrl: url },
          { id: 'i11', tabId: 11, homeUrl: url },
        ],
      },
    ]);
    expect(flattenItems(savedLayout())).toHaveLength(2);
  },
);

it('adopts a still-live replacement normally when its lookup never succeeds', async () => {
  const { replace, attach, savedLayout } = await fixture();
  api.tabs.get.mockRejectedValueOnce(new Error('Tab lookup failed'));
  replace(20, 10);
  api.tabs.query.mockResolvedValue([tab(20), tab(11, 1)]);
  attach(99, { newWindowId: 1 });
  await vi.advanceTimersByTimeAsync(6000);

  expect(flattenItems(savedLayout()).map(({ id, tabId }) => [id, tabId])).toEqual(
    expect.arrayContaining([
      ['i10', null],
      ['i11', 11],
      [expect.any(String), 20],
    ]),
  );
  expect(flattenItems(savedLayout())).toHaveLength(3);
});

it('ignores the first hop when its lookup is still pending past expiry', async () => {
  const { replace, savedLayout } = await fixture();
  const intermediate = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(intermediate.promise).mockResolvedValueOnce(tab(30));
  replace(20, 10);
  // The first edge expires just before the loss recorded by the removal flush.
  await vi.advanceTimersByTimeAsync(5001);
  api.tabs.query.mockResolvedValue([tab(30), tab(11, 1)]);
  replace(30, 20);
  intermediate.resolve(tab(20));
  await vi.advanceTimersByTimeAsync(300);

  expect(flattenItems(savedLayout())).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'i10', tabId: null }),
      expect.objectContaining({ id: 'i11', tabId: 11 }),
      expect.objectContaining({ tabId: 30 }),
    ]),
  );
});

it.each([
  [
    'fork',
    [
      [20, 10],
      [30, 10],
    ],
  ],
  [
    'join',
    [
      [20, 10],
      [20, 11],
      [30, 20],
    ],
  ],
] as const)('leaves a %s unresolved', async (_shape, events) => {
  const { replace, savedLayout } = await fixture();
  api.tabs.get.mockImplementation(async (id: number) => tab(id));
  api.tabs.query.mockResolvedValue([tab(30), tab(11, 1)]);
  for (const [added, removed] of events) replace(added, removed);
  await vi.advanceTimersByTimeAsync(300);

  expect(flattenItems(savedLayout())).toContainEqual(
    expect.objectContaining({ id: 'i10', tabId: null }),
  );
  expect(flattenItems(savedLayout()).find((item) => item.tabId === 30)?.id).not.toBe('i10');
});

it.each([{ incognito: true }, { windowId: 2 }])(
  'leaves a chain unresolved when an intermediate tab reported %j',
  async (scope) => {
    const { replace, savedLayout } = await fixture();
    api.tabs.get.mockResolvedValueOnce({ ...tab(20), ...scope }).mockResolvedValueOnce(tab(30));
    api.tabs.query.mockResolvedValue([tab(30), tab(11, 1)]);
    replace(20, 10);
    replace(30, 20);
    await vi.advanceTimersByTimeAsync(300);

    expect(flattenItems(savedLayout())).toContainEqual(
      expect.objectContaining({ id: 'i10', tabId: null }),
    );
    expect(flattenItems(savedLayout())).toContainEqual(
      expect.objectContaining({ id: 'i11', tabId: 11 }),
    );
  },
);

it('preserves both saved rows when a resync sees an independently saved intermediate pin', async () => {
  const { replace, attach, savedLayout } = await fixture();
  const intermediate = Promise.withResolvers<ReturnType<typeof tab>>();
  const final = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(intermediate.promise).mockReturnValueOnce(final.promise);
  replace(11, 10);
  api.tabs.query.mockResolvedValue([tab(11)]);
  attach(99, { newWindowId: 1 });
  await vi.advanceTimersByTimeAsync(300);

  replace(30, 11);
  api.tabs.query.mockResolvedValue([tab(30)]);
  attach(99, { newWindowId: 1 });
  await vi.advanceTimersByTimeAsync(300);
  intermediate.reject(new Error('No tab with id 11'));
  final.resolve(tab(30));
  await vi.advanceTimersByTimeAsync(300);

  expect(flattenItems(savedLayout())).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'i10', tabId: null }),
      expect.objectContaining({ id: 'i11', tabId: null }),
      expect.objectContaining({ tabId: 30 }),
    ]),
  );
});
