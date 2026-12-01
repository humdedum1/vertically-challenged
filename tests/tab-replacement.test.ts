import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { startBackground } from '../src/background/index';
import { ALIVE_KEY, REPLACEMENT_TIMEOUT_MS } from '../src/background/pins/pin-manager';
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

it('rebinds a still-live replacement from the window read when its lookup never succeeds', async () => {
  const { replace, attach, savedLayout } = await fixture();
  api.tabs.get.mockRejectedValueOnce(new Error('Tab lookup failed'));
  replace(20, 10);
  api.tabs.query.mockResolvedValue([tab(20), tab(11, 1)]);
  attach(99, { newWindowId: 1 });
  await vi.advanceTimersByTimeAsync(6000);

  expect(flattenItems(savedLayout()).map(({ id, tabId }) => [id, tabId])).toEqual([
    ['i10', 20],
    ['i11', 11],
  ]);
});

it('leaves the row unbound when the read after a rejected lookup omits the replacement', async () => {
  const { replace, savedLayout } = await fixture();
  api.tabs.get.mockRejectedValueOnce(new Error('Tab lookup failed'));
  api.tabs.query.mockResolvedValue([tab(11, 1)]);
  replace(20, 10);
  await vi.advanceTimersByTimeAsync(6000);

  expect(flattenItems(savedLayout()).map(({ id, tabId }) => [id, tabId])).toEqual([
    ['i10', null],
    ['i11', 11],
  ]);
});

it('every hold in a replacement chain ends at the chain deadline', async () => {
  const { replace } = await fixture();
  api.tabs.get.mockReturnValue(new Promise(() => {}));
  const start = Date.now();
  replace(20, 10);
  await vi.advanceTimersByTimeAsync(4000);
  replace(30, 20);
  await vi.advanceTimersByTimeAsync(10);

  const held = api.storage.session.set.mock.calls
    .map(([write]) => write['vc:held'] as { replacements: { tabId: number; until: number }[] })
    .filter((write) => write !== undefined)
    .at(-1);
  expect(held?.replacements.find((r) => r.tabId === 30)?.until).toBe(
    start + REPLACEMENT_TIMEOUT_MS,
  );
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

it('a replacement event during startup must not bind a weakly matching setup', async () => {
  const savedId = 'l0000000001';
  const shared = { ...tab(11, 1), url: 'https://shared.test/' };
  const unrelated = { ...tab(12, 2), url: 'https://unrelated.test/' };
  const replacement = { ...tab(20), url: 'https://replacement.test/' };
  const saved: LayoutStore = {
    v: 1,
    bindings: [],
    layouts: [
      {
        id: savedId,
        incognito: false,
        lastUsed: 0,
        name: 'Independent setup',
        essentials: [],
        collapsed: [],
        pinned: [
          {
            kind: 'item',
            id: itemId(11),
            tabId: null,
            homeUrl: shared.url,
            lastUrl: shared.url,
            title: 'Shared',
          },
        ],
      },
    ],
  };
  api.storage.local.get.mockImplementation(async (key) =>
    key === LAYOUTS_KEY ? { [LAYOUTS_KEY]: saved } : {},
  );
  api.storage.session.get.mockResolvedValue({});
  const startup = Promise.withResolvers<ReturnType<typeof tab>[]>();
  const live = [replacement, shared, unrelated];
  api.tabs.query.mockReset().mockReturnValueOnce(startup.promise).mockResolvedValue(live);
  api.tabGroups.query.mockReset().mockResolvedValue([]);
  api.tabs.get.mockResolvedValueOnce(replacement);
  startBackground();
  await advance(0);
  expect(api.tabs.query).toHaveBeenCalledWith({});
  const replaced = api.tabs.onReplaced.addListener.mock.calls[0]?.[0];
  if (!replaced) throw new Error('Replacement listener not registered');
  replaced(20, 10);
  await advance(0);
  startup.resolve(live);
  await advance(7000);
  const disk = api.storage.local.set.mock.calls
    .map(([value]) => value[LAYOUTS_KEY])
    .filter(Boolean)
    .at(-1) as LayoutStore;
  expect(disk).toBeDefined();
  const original = disk.layouts.find((l) => l.id === savedId);
  expect.soft(disk.bindings).not.toContainEqual({ layoutId: savedId, windowId: 1 });
  expect.soft(original?.name).toBe('Independent setup');
  expect
    .soft(original && flattenItems(original))
    .toEqual([expect.objectContaining({ id: itemId(11), tabId: null, homeUrl: shared.url })]);
});

it('queries the known window after a rejected replacement lookup without a rescue event', async () => {
  const w = await reviewFixture();
  api.tabs.query.mockClear().mockResolvedValue([tab(20), tab(11, 1), tab(12, 2)]);
  api.tabs.get.mockRejectedValueOnce(new Error('Tab lookup failed'));
  w.replace(20, 10);
  await advance(REPLACEMENT_TIMEOUT_MS + 300);

  expect.soft(w.rows()).toContainEqual(['i10', 20]);
  expect.soft(w.rows().filter(([, tabId]) => tabId === 20)).toHaveLength(1);
  expect(api.tabs.query).toHaveBeenCalledWith({ windowId: 1 });
});

it.each(['panel', 'native', 'neither'])(
  'honors %s order intent across a live replacement hold',
  async (source) => {
    const w = await reviewFixture();
    const final = Promise.withResolvers<ReturnType<typeof tab>>();
    api.tabs.get.mockReturnValueOnce(final.promise);
    w.replace(20, 10);
    w.attach([tab(20), tab(11, 1), tab(12, 2)]);
    await advance();
    expect(w.rows()).toEqual([
      ['i10', null],
      ['i11', 11],
      ['i12', 12],
    ]);
    expect(
      w
        .messages()
        .some(
          (m) => m.type === 'patch' && m.patch.upserts?.some((t: { id: number }) => t.id === 20),
        ),
    ).toBe(true);

    if (source === 'panel') {
      await w.send({
        type: 'pinMove',
        windowId: 1,
        toWindowId: 1,
        nodeId: itemId(12),
        dest: { zone: 'pinned', folderId, index: 1 },
      });
      expect(w.rows()).toEqual([
        ['i10', null],
        ['i12', 12],
        ['i11', 11],
      ]);
    } else if (source === 'native') {
      api.tabs.query.mockResolvedValue([
        tab(20),
        tab(12, 1),
        tab(11, 2),
        { ...tab(99, 3), pinned: false },
      ]);
      w.emit(api.tabs.onMoved, 12, { windowId: 1, fromIndex: 2, toIndex: 1 });
      await advance();
      expect(w.rows()).toEqual([
        ['i10', null],
        ['i11', 11],
        ['i12', 12],
      ]);
    }
    expect(api.tabs.move).not.toHaveBeenCalled();
    final.resolve(tab(20));
    await advance();

    expect.soft(w.rows()).toEqual(
      source === 'neither'
        ? [
            ['i10', 20],
            ['i11', 11],
            ['i12', 12],
          ]
        : [
            ['i10', 20],
            ['i12', 12],
            ['i11', 11],
          ],
    );
    if (source === 'panel') expect(api.tabs.move).toHaveBeenCalled();
    else expect(api.tabs.move).not.toHaveBeenCalled();
  },
);

it.each(['bound', 'loss'])(
  'removes the provisional row when its intermediate is %s',
  async (state) => {
    const w = await reviewFixture();
    // This query sees the first swap before the worker receives its onReplaced callback.
    w.attach([tab(20), tab(11, 1), tab(12, 2)]);
    await advance();
    expect(w.rows()).toContainEqual(['i10', null]);
    const provisional = w.rows().find((r) => r[1] === 20)?.[0];
    expect(provisional).toEqual(expect.any(String));
    expect(provisional).not.toBe('i10');

    const final = Promise.withResolvers<ReturnType<typeof tab>>();
    api.tabs.get
      .mockRejectedValueOnce(new Error('No tab with id 20'))
      .mockReturnValueOnce(final.promise);
    w.replace(20, 10);
    w.replace(30, 20);
    api.tabs.query.mockResolvedValue([
      tab(30),
      tab(11, 1),
      tab(12, 2),
      { ...tab(99, 3), pinned: false },
    ]);
    if (state === 'loss') {
      await advance();
      expect(w.rows()).toContainEqual([provisional, null]);
    } else {
      expect(w.rows()).toContainEqual([provisional, 20]);
    }
    final.resolve(tab(30));
    await advance();

    expect.soft(w.rows()).toContainEqual(['i10', 30]);
    expect(w.rows().some((r) => r[0] === provisional)).toBe(false);
  },
);

it('preserves an independently saved row bound to an intermediate', async () => {
  const unrelated = 'https://unrelated.test/pinned';
  const w = await reviewFixture({
    boot: [{ ...tab(10), url: 'https://original.test/pinned' }],
    restart: true,
    dormantUrl: unrelated,
  });
  w.attach([{ ...tab(20), url: unrelated }]);
  await advance();
  expect(w.rows()).toEqual([
    ['i10', null],
    ['i90', 20],
  ]);
  api.tabs.query.mockResolvedValue([
    { ...tab(30), url: unrelated },
    { ...tab(99, 1), pinned: false },
  ]);
  api.tabs.get
    .mockRejectedValueOnce(new Error('No tab with id 20'))
    .mockResolvedValueOnce({ ...tab(30), url: unrelated });
  w.replace(20, 10);
  w.replace(30, 20);
  await advance();

  expect(w.rows()).toContainEqual(['i10', null]);
  expect(flattenItems(w.layout())).toContainEqual(
    expect.objectContaining({ id: itemId(90), homeUrl: unrelated }),
  );
});

it('preserves a browser-adopted intermediate once the panel makes it a Staple', async () => {
  const w = await reviewFixture();
  w.attach([tab(20), tab(11, 1), tab(12, 2)]);
  await advance();
  const adopted = flattenItems(w.layout()).find((i) => i.tabId === 20)?.id;
  expect(adopted).toEqual(expect.any(String));
  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: adopted,
    dest: { zone: 'essentials', index: 0 },
  });
  expect(w.layout().essentials.map((i) => i.id)).toEqual([adopted]);

  api.tabs.query.mockResolvedValue([
    tab(30),
    tab(11, 1),
    tab(12, 2),
    { ...tab(99, 3), pinned: false },
  ]);
  api.tabs.get.mockRejectedValueOnce(new Error('No tab with id 20')).mockResolvedValueOnce(tab(30));
  w.replace(20, 10);
  w.replace(30, 20);
  await advance();
  expect(w.rows()).toContainEqual(['i10', null]);
  expect(w.layout().essentials.map((i) => [i.id, i.tabId])).toEqual([[adopted, null]]);
});

it.each(['exact URL', 'same origin'])(
  'does not consume an unrelated dormant row via %s during restart grace',
  async (match) => {
    const unrelated = 'https://unrelated.test/saved';
    const w = await reviewFixture({
      boot: [{ ...tab(10), url: 'https://original.test/pinned' }],
      restart: true,
      dormantUrl: unrelated,
    });
    const replacement = {
      ...tab(20),
      url: match === 'exact URL' ? unrelated : 'https://unrelated.test/other',
    };
    const final = Promise.withResolvers<ReturnType<typeof tab>>();
    api.tabs.get.mockReturnValueOnce(final.promise);
    w.replace(20, 10);
    w.attach([replacement]);
    await advance();
    expect.soft(w.rows()).toEqual([
      ['i10', null],
      ['i90', null],
    ]);
    final.resolve(replacement);
    await advance();

    expect(w.rows()).toEqual([
      ['i10', 20],
      ['i90', null],
    ]);
  },
);

it.each([
  ['exact URL during the hold', 'https://unrelated.test/saved', true],
  ['same origin after expiry', 'https://unrelated.test/other', false],
] as const)(
  'keeps saved rows when the replacement arrives by %s',
  async (_case, url, arrivesEarly) => {
    const w = await reviewFixture({
      boot: [{ ...tab(10), url: 'https://original.test/pinned' }],
      restart: true,
      dormantUrl: 'https://unrelated.test/saved',
    });
    api.tabs.get.mockReturnValueOnce(new Promise(() => {}));
    w.replace(20, 10);
    if (arrivesEarly) w.attach([{ ...tab(20), url }]);
    else api.tabs.query.mockResolvedValue([]);
    await advance(REPLACEMENT_TIMEOUT_MS + 300);
    if (!arrivesEarly) {
      w.attach([{ ...tab(20), url }]);
      await advance();
    }

    expect(w.rows()).toEqual(
      expect.arrayContaining([
        ['i10', null],
        ['i90', null],
        [expect.any(String), 20],
      ]),
    );
    expect(w.rows()).toHaveLength(3);
  },
);

it('follows Chrome order after a panel edit that only moves a dormant saved row', async () => {
  const w = await reviewFixture({ dormantUrl: 'https://saved.test/pin' });
  const final = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(final.promise);
  w.replace(20, 10);
  w.attach([tab(20), tab(12, 1), tab(11, 2)]);
  await advance();
  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: itemId(90),
    dest: { zone: 'pinned', folderId, index: 0 },
  });
  final.resolve(tab(20));
  await advance();

  expect(w.rows().filter(([, tabId]) => tabId !== null)).toEqual([
    ['i10', 20],
    ['i12', 12],
    ['i11', 11],
  ]);
  expect(w.rows()).toContainEqual(['i90', null]);
  expect(api.tabs.move).not.toHaveBeenCalled();
});

it('preserves panel order when the panel moves the temporarily dormant replacement row', async () => {
  const w = await reviewFixture();
  const final = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(final.promise);
  w.replace(20, 10);
  w.attach([tab(20), tab(11, 1), tab(12, 2)]);
  await advance();
  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: itemId(10),
    dest: { zone: 'pinned', folderId, index: 2 },
  });
  final.resolve(tab(20));
  await advance();

  expect(w.rows()).toEqual([
    ['i11', 11],
    ['i12', 12],
    ['i10', 20],
  ]);
  expect(api.tabs.move).toHaveBeenCalled();
});

it('a tab closed during an active resync never gets a new dormant row', async () => {
  const w = await reviewFixture();
  const groups = Promise.withResolvers<[]>();
  const fresh = { ...tab(44, 3), url: 'https://fresh.test/pinned' };
  api.tabGroups.query.mockReturnValueOnce(groups.promise);
  // A pin update initiates the window resync. A group event independently holds the batch
  // open after the window query has captured its snapshot.
  w.emit(api.tabs.onCreated, { ...fresh, pinned: false });
  await advance();
  api.tabs.query.mockClear().mockResolvedValueOnce([tab(10), tab(11, 1), tab(12, 2), fresh]);
  w.emit(api.tabs.onUpdated, 44, { pinned: true }, fresh);
  w.emit(api.tabGroups.onUpdated, { windowId: 1 });
  await advance(30);
  expect(api.tabs.query).toHaveBeenCalledWith({ windowId: 1 });
  expect(api.tabGroups.query).toHaveBeenLastCalledWith({ windowId: 1 });
  expect(w.rows()).toHaveLength(3);
  w.emit(api.tabs.onRemoved, 44, { windowId: 1, isWindowClosing: false });
  groups.resolve([]);
  await advance();

  expect
    .soft(
      w
        .messages()
        .filter((m) => m.type === 'patch')
        .flatMap((m) => m.patch.upserts ?? [])
        .some((t) => t.id === 44 && t.pinned),
    )
    .toBe(false);
  expect(flattenItems(w.layout()).map((i) => [i.homeUrl, i.tabId])).not.toContainEqual([
    fresh.url,
    null,
  ]);
});

it('closing a previously saved pin during a query keeps its dormant row', async () => {
  const w = await reviewFixture();
  const groups = Promise.withResolvers<[]>();
  api.tabGroups.query.mockReturnValueOnce(groups.promise);
  w.attach([tab(10), tab(11, 1), tab(12, 2)]);
  w.emit(api.tabGroups.onUpdated, { windowId: 1 });
  await advance(30);
  expect(api.tabGroups.query).toHaveBeenCalledWith({ windowId: 1 });
  w.emit(api.tabs.onRemoved, 10, { windowId: 1, isWindowClosing: false });
  groups.resolve([]);
  await advance();

  expect(w.rows()).toEqual([
    ['i10', null],
    ['i11', 11],
    ['i12', 12],
  ]);
  expect(flattenItems(w.layout())[0]?.homeUrl).toBe(home);
});

it('omits a tab ordinarily closed after the full startup query captured it', async () => {
  const saved = [tab(10), tab(11, 1), tab(12, 2)];
  const closed = { ...tab(44, 3), url: 'https://closed.test/' };
  const w = await reviewFixture({ boot: [...saved, closed], saved, startupClose: 44 });
  expect(w.rows()).toEqual([
    ['i10', 10],
    ['i11', 11],
    ['i12', 12],
  ]);
});

it('never rebinds a closed replacement from a delayed successful lookup', async () => {
  const w = await reviewFixture();
  const final = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(final.promise);
  w.replace(20, 10);
  w.attach([tab(20), tab(11, 1), tab(12, 2)]);
  await advance();
  w.emit(api.tabs.onRemoved, 20, { windowId: 1, isWindowClosing: false });
  w.attach([tab(11), tab(12, 1)]);
  await advance();
  const before = w.messages().length;
  final.resolve(tab(20));
  await advance();
  const rebound = w
    .messages()
    .slice(before)
    .some((m) => m.type === 'layout' && flattenItems(m.layout).some((item) => item.tabId === 20));
  expect(rebound).toBe(false);
  expect(w.rows()).toEqual([
    ['i10', null],
    ['i11', 11],
    ['i12', 12],
  ]);
});

it('retains a panel-promoted final row when its replacement callback arrives late', async () => {
  const w = await reviewFixture();
  w.attach([tab(20), tab(11, 1), tab(12, 2)]);
  await advance();
  const adopted = flattenItems(w.layout()).find((i) => i.tabId === 20)?.id;
  expect(adopted).toEqual(expect.any(String));
  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: adopted,
    dest: { zone: 'essentials', index: 0 },
  });
  api.tabs.get.mockResolvedValueOnce(tab(20));
  w.replace(20, 10);
  await advance();

  expect(w.rows()).toContainEqual(['i10', null]);
  expect(w.layout().essentials.map((i) => [i.id, i.tabId])).toEqual([[adopted, 20]]);
});

it('keeps the latest panel move through native reorder and the move acknowledgment', async () => {
  const w = await reviewFixture({ boot: [tab(10), tab(11, 1), tab(12, 2), tab(13, 3)] });
  const final = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(final.promise);
  w.replace(20, 10);
  await advance();
  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: itemId(13),
    dest: { zone: 'pinned', folderId, index: 1 },
  });
  w.attach([tab(20), tab(11, 1), tab(13, 2), tab(12, 3)]);
  await advance();
  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: itemId(12),
    dest: { zone: 'pinned', folderId, index: 1 },
  });
  expect(w.rows()).toEqual([
    ['i10', null],
    ['i12', 12],
    ['i13', 13],
    ['i11', 11],
  ]);
  expect(api.tabs.move).not.toHaveBeenCalled();

  final.resolve(tab(20));
  await advance();
  expect(api.tabs.move).toHaveBeenCalled();
  w.attach([tab(20), tab(12, 1), tab(13, 2), tab(11, 3)]);
  await advance();
  expect(w.rows()).toEqual([
    ['i10', 20],
    ['i12', 12],
    ['i13', 13],
    ['i11', 11],
  ]);
});

it('preserves an independently browser-pinned intermediate seen by a pinned update', async () => {
  const w = await reviewFixture();
  const intermediate = { ...tab(20), url: 'https://independent.test/' };
  w.emit(api.tabs.onCreated, { ...intermediate, pinned: false, index: 3 });
  await advance();
  w.attach([intermediate, tab(11, 1), tab(12, 2)]);
  w.emit(api.tabs.onUpdated, 20, { pinned: true }, intermediate);
  await advance();
  const independent = flattenItems(w.layout()).find((i) => i.tabId === 20)?.id;
  expect(independent).toEqual(expect.any(String));
  api.tabs.get.mockRejectedValueOnce(new Error('No tab with id 20')).mockResolvedValueOnce(tab(30));
  w.replace(20, 10);
  w.replace(30, 20);
  w.attach([tab(30), tab(11, 1), tab(12, 2)]);
  await advance();
  expect(flattenItems(w.layout())).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: itemId(10), tabId: null }),
      expect.objectContaining({ id: independent, tabId: null, homeUrl: intermediate.url }),
      expect.objectContaining({ tabId: 30 }),
    ]),
  );
});

it('keeps processing pin order while an unrelated unpinned tab is replaced', async () => {
  const ordinary = { ...tab(40, 3), pinned: false };
  const saved = [tab(10), tab(11, 1), tab(12, 2)];
  const w = await reviewFixture({ boot: [...saved, ordinary], saved });
  api.tabs.get.mockReturnValueOnce(new Promise(() => {}));
  w.replace(41, 40);
  w.attach([tab(10), tab(11, 1), tab(12, 2), { ...ordinary, id: 41 }]);
  await advance();
  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: itemId(12),
    dest: { zone: 'pinned', folderId, index: 1 },
  });

  await advance(1);
  expect(api.tabs.move).toHaveBeenCalled();
});

const threeRows = [
  ['i10', 10],
  ['i11', 11],
  ['i12', 12],
];

it('keeps saved rows when a window query fails without any replacement', async () => {
  const w = await reviewFixture();
  w.attach([tab(10), tab(11, 1), tab(12, 2)]);
  api.tabs.query.mockRejectedValueOnce(new Error('query failed'));
  await advance(30);
  expect.soft(w.rows()).toEqual(threeRows);
  await advance(REPLACEMENT_TIMEOUT_MS);
  expect(w.rows()).toEqual(threeRows);
  // The retry, not another event, delivered the attached tab.
  expect(
    w
      .messages()
      .some((m) => m.type === 'patch' && m.patch.upserts?.some((t: { id: number }) => t.id === 99)),
  ).toBe(true);
});

it('retries a failed window query until the pending replacement check can run', async () => {
  const w = await reviewFixture();
  api.tabs.get.mockResolvedValueOnce(tab(20));
  api.tabs.query
    .mockResolvedValue([tab(20), tab(11, 1), tab(12, 2)])
    .mockRejectedValueOnce(new Error('query failed'))
    .mockRejectedValueOnce(new Error('query failed'));
  w.replace(20, 10);
  await advance(REPLACEMENT_TIMEOUT_MS + 300);
  expect(w.rows()).toEqual([
    ['i10', 20],
    ['i11', 11],
    ['i12', 12],
  ]);
});

it('keeps the replacement check when the retry still reads the pre-replacement window', async () => {
  const w = await reviewFixture();
  api.tabs.get.mockResolvedValueOnce(tab(20));
  // Then every read lists the replaced id until the attach below.
  api.tabs.query.mockRejectedValueOnce(new Error('query failed'));
  w.replace(20, 10);
  await advance();
  w.attach([tab(20), tab(11, 1), tab(12, 2)]);
  await advance(REPLACEMENT_TIMEOUT_MS + 300);
  expect(w.rows()).toEqual([
    ['i10', 20],
    ['i11', 11],
    ['i12', 12],
  ]);
});

it('bounds query retries and reads the window again on the next event', async () => {
  const w = await reviewFixture();
  const good = [tab(10), tab(11, 1), tab(12, 2)];
  w.attach(good);
  api.tabs.query.mockClear().mockRejectedValue(new Error('query failed'));
  await advance(60_000);
  expect(api.tabs.query.mock.calls.length).toBeGreaterThan(1);
  expect(api.tabs.query.mock.calls.length).toBeLessThanOrEqual(6);
  expect(w.rows()).toEqual(threeRows);

  api.tabs.query.mockResolvedValue([tab(11), tab(10, 1), tab(12, 2)]);
  w.emit(api.tabGroups.onUpdated, { windowId: 1 });
  await advance();
  expect(w.rows()).toEqual([
    ['i11', 11],
    ['i10', 10],
    ['i12', 12],
  ]);
});

it('does not let an event burst use up the timed query retries', async () => {
  const w = await reviewFixture();
  w.attach([tab(10), tab(11, 1), tab(12, 2)]);
  api.tabs.query.mockClear();
  for (let i = 0; i < 8; i++) api.tabs.query.mockRejectedValueOnce(new Error('query failed'));
  for (let i = 0; i < 8; i++) {
    w.emit(api.tabGroups.onUpdated, { windowId: 1 });
    await advance(20);
  }
  expect(api.tabs.query).toHaveBeenCalledTimes(8);
  await advance(1000);
  expect(api.tabs.query.mock.calls.length).toBeGreaterThan(8);
  expect(w.rows()).toEqual(threeRows);
});

it('still treats a successful empty query as an empty window', async () => {
  const w = await reviewFixture();
  api.tabs.query.mockClear().mockResolvedValue([]);
  w.emit(api.tabs.onAttached, 99, { newWindowId: 1 });
  await advance(REPLACEMENT_TIMEOUT_MS);
  expect(w.rows()).toEqual(threeRows.map(([id]) => [id, null]));
  expect(api.tabs.query).toHaveBeenCalledTimes(1);
});

it('treats a failed query as empty once its window is known to be closed', async () => {
  const w = await reviewFixture();
  api.tabs.query.mockClear().mockRejectedValue(new Error('No window with id 1'));
  for (const [listener] of api.windows.onRemoved.addListener.mock.calls) listener(1);
  w.emit(api.tabs.onAttached, 99, { newWindowId: 1 });
  await advance(60_000);
  expect(api.tabs.query).toHaveBeenCalledTimes(1);
});

it('keeps a native arrival’s provenance across a failed query', async () => {
  const w = await reviewFixture();
  // The query is the first to show 20 pinned, but Chrome attached it natively.
  api.tabs.query
    .mockResolvedValue([tab(20), tab(11, 1), tab(12, 2)])
    .mockRejectedValueOnce(new Error('query failed'));
  w.emit(api.tabs.onAttached, 20, { newWindowId: 1 });
  await advance();
  await advance();
  const native = w.rows().find((r) => r[1] === 20)?.[0];
  expect(native).toEqual(expect.any(String));
  api.tabs.get.mockResolvedValueOnce(tab(20));
  w.replace(20, 10);
  await advance();
  expect(w.rows()).toContainEqual(['i10', null]);
  expect(w.rows()).toContainEqual([native, 20]);
});

const pin99 = { ...tab(99, 3), url: 'https://attached.test/' };

it.each(['during the hold', 'after release'])(
  'keeps a tab pinned into position during a hold when Chrome pins it %s',
  async (arrival) => {
    Object.assign(api.tabs, { update: vi.fn(async () => {}) });
    const w = await reviewFixture();
    const final = Promise.withResolvers<ReturnType<typeof tab>>();
    api.tabs.get.mockReturnValueOnce(final.promise);
    w.replace(20, 10);
    w.attach([tab(20), tab(11, 1), tab(12, 2)]);
    await advance();
    await w.send({
      type: 'pinTabs',
      tabIds: [99],
      windowId: 1,
      dest: { zone: 'pinned', folderId, index: 0 },
    });
    const arrive = async () => {
      api.tabs.query.mockResolvedValue([tab(20), tab(11, 1), tab(12, 2), pin99]);
      w.emit(api.tabs.onUpdated, 99, { pinned: true }, pin99);
      await advance();
    };
    if (arrival === 'during the hold') await arrive();
    expect(api.tabs.move).not.toHaveBeenCalled();
    final.resolve(tab(20));
    await advance();
    if (arrival === 'after release') await arrive();
    expect(w.rows()).toEqual([
      [expect.any(String), 99],
      ['i10', 20],
      ['i11', 11],
      ['i12', 12],
    ]);
    const strip = [20, 11, 12, 99];
    for (const [id, { index }] of api.tabs.move.mock.calls as unknown as [
      number,
      { index: number },
    ][]) {
      strip.splice(strip.indexOf(id), 1);
      strip.splice(index, 0, id);
    }
    expect(strip).toEqual([99, 20, 11, 12]);
  },
);

it('keeps a saved row’s position when it is reopened during a hold', async () => {
  Object.assign(api.tabs, { create: vi.fn(async () => ({ id: 99 })) });
  const w = await reviewFixture({ dormantUrl: pin99.url });
  await w.send({
    type: 'pinMove',
    windowId: 1,
    toWindowId: 1,
    nodeId: itemId(90),
    dest: { zone: 'pinned', folderId, index: 1 },
  });
  const final = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(final.promise);
  w.replace(20, 10);
  w.attach([tab(20), tab(11, 1), tab(12, 2)]);
  await advance();
  await w.send({ type: 'pinOpen', windowId: 1, itemId: itemId(90) });
  w.emit(api.tabs.onCreated, pin99);
  api.tabs.query.mockResolvedValue([tab(20), tab(11, 1), tab(12, 2), pin99]);
  w.emit(api.tabs.onAttached, 98, { newWindowId: 1 });
  await advance();
  final.resolve(tab(20));
  await advance();
  expect(w.rows()).toEqual([
    ['i10', 20],
    ['i90', 99],
    ['i11', 11],
    ['i12', 12],
  ]);
});

it('follows Chrome order after a panel pin that only appends during a hold', async () => {
  Object.assign(api.tabs, { update: vi.fn(async () => {}) });
  const w = await reviewFixture();
  const final = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(final.promise);
  w.replace(20, 10);
  w.attach([tab(20), tab(12, 1), tab(11, 2)]);
  await advance();
  await w.send({
    type: 'pinTabs',
    tabIds: [99],
    windowId: 1,
    dest: { zone: 'pinned', folderId: null, index: 1 },
  });
  api.tabs.query.mockResolvedValue([tab(20), tab(12, 1), tab(11, 2), pin99]);
  w.emit(api.tabs.onUpdated, 99, { pinned: true }, pin99);
  await advance();
  final.resolve(tab(20));
  await advance();
  expect(w.rows()).toEqual([
    ['i10', 20],
    ['i12', 12],
    ['i11', 11],
    [expect.any(String), 99],
  ]);
  expect(api.tabs.move).not.toHaveBeenCalled();
});

it('accepts a native reorder after a pin placed during a hold arrives where it belongs', async () => {
  Object.assign(api.tabs, { update: vi.fn(async () => {}) });
  const w = await reviewFixture();
  const final = Promise.withResolvers<ReturnType<typeof tab>>();
  api.tabs.get.mockReturnValueOnce(final.promise);
  w.replace(20, 10);
  w.attach([tab(20), tab(11, 1), tab(12, 2)]);
  await advance();
  await w.send({
    type: 'pinTabs',
    tabIds: [99],
    windowId: 1,
    dest: { zone: 'pinned', folderId, index: 0 },
  });
  final.resolve(tab(20));
  await advance();
  const arrived = [{ ...pin99, index: 0 }, tab(20, 1), tab(11, 2), tab(12, 3)];
  api.tabs.query.mockResolvedValue(arrived);
  w.emit(api.tabs.onUpdated, 99, { pinned: true }, arrived[0]);
  await advance();
  api.tabs.query.mockResolvedValue([arrived[0], tab(20, 1), tab(12, 2), tab(11, 3)]);
  w.emit(api.tabs.onMoved, 12, { windowId: 1, fromIndex: 3, toIndex: 2 });
  await advance();
  expect(w.rows()).toEqual([
    [expect.any(String), 99],
    ['i10', 20],
    ['i12', 12],
    ['i11', 11],
  ]);
});

it('R1: a failed source and destination query does not delete a pin during a cross-window move', async () => {
  api.windows.getAll.mockResolvedValue([
    { id: 1, incognito: false, focused: true },
    { id: 2, incognito: false, focused: false },
  ]);
  const w = await reviewFixture();
  const dest = { ...tab(10), windowId: 2 };
  api.tabs.query.mockImplementation(async ({ windowId }: { windowId?: number }) =>
    windowId === 2 ? [dest] : [tab(11), tab(12, 1)],
  );
  const source = Promise.withResolvers<ReturnType<typeof tab>[]>();
  const target = Promise.withResolvers<ReturnType<typeof tab>[]>();
  api.tabs.query.mockReturnValueOnce(source.promise).mockReturnValueOnce(target.promise);
  // An API tab move can emit the unpin against the old window before detach.
  w.emit(api.tabs.onUpdated, 10, { pinned: false }, { ...tab(10), pinned: false });
  w.emit(api.tabs.onDetached, 10, { oldWindowId: 1, oldPosition: 0 });
  w.emit(api.tabs.onAttached, 10, { newWindowId: 2 });
  await advance(20);
  // A new pinned update is queued behind the queries' older snapshot.
  w.emit(api.tabs.onUpdated, 10, { pinned: true }, dest);
  source.reject(new Error('source query failed'));
  target.reject(new Error('destination query failed'));
  await advance(400);
  // Parent has no timer, so force the same eventual fresh reads on both versions.
  w.emit(api.tabs.onAttached, 10, { newWindowId: 2 });
  w.emit(api.tabs.onAttached, 99, { newWindowId: 1 });
  await advance(400);

  const disk = api.storage.local.set.mock.calls
    .map(([values]) => values[LAYOUTS_KEY])
    .filter(Boolean)
    .at(-1) as LayoutStore;
  expect(disk.layouts.flatMap(flattenItems)).toContainEqual(
    expect.objectContaining({ id: itemId(10), homeUrl: home }),
  );
});

it('R2: a slow pre-move query does not delete saved pin metadata when the final tab remains pinned', async () => {
  const w = await reviewFixture();
  const stale = Promise.withResolvers<ReturnType<typeof tab>[]>();
  w.attach([tab(10), tab(11, 1), tab(12, 2)]);
  api.tabs.query.mockReturnValueOnce(stale.promise);
  await advance(20);
  w.emit(api.tabs.onUpdated, 10, { pinned: false }, { ...tab(10), pinned: false });
  w.emit(api.tabs.onUpdated, 10, { pinned: true }, tab(10));
  stale.resolve([{ ...tab(10, 2), pinned: false }, tab(11), tab(12, 1)]);
  await advance(400);

  const disk = api.storage.local.set.mock.calls
    .map(([values]) => values[LAYOUTS_KEY])
    .filter(Boolean)
    .at(-1) as LayoutStore;
  expect(disk.layouts.flatMap(flattenItems)).toContainEqual(
    expect.objectContaining({ id: itemId(10), homeUrl: home, tabId: 10 }),
  );
});

it('R3: keeps native provenance if a successful query omits the arrival', async () => {
  const w = await reviewFixture();
  api.tabs.query.mockResolvedValueOnce([tab(10), tab(11, 1), tab(12, 2)]);
  w.emit(api.tabs.onAttached, 20, { newWindowId: 1 });
  await advance();
  w.attach([tab(20), tab(11, 1), tab(12, 2)]);
  await advance();
  const native = w.rows().find((r) => r[1] === 20)?.[0];
  expect(native).toEqual(expect.any(String));

  api.tabs.get.mockResolvedValueOnce(tab(20));
  w.replace(20, 10);
  await advance();
  expect(w.rows()).toContainEqual(['i10', null]);
  expect(w.rows()).toContainEqual([native, 20]);
});

it('R4: later wake re-reads after the retry budget and preserves the saved row', async () => {
  const w = await reviewFixture();
  w.attach([tab(10), tab(11, 1), tab(12, 2)]);
  api.tabs.query.mockRejectedValue(new Error('scope query unavailable'));
  w.emit(api.tabs.onRemoved, 10, { windowId: 1, isWindowClosing: false });
  await advance(60_000);
  expect(w.rows()).toContainEqual(['i10', null]);
  const disk = api.storage.local.set.mock.calls
    .map(([values]) => values[LAYOUTS_KEY])
    .filter(Boolean)
    .at(-1) as LayoutStore;
  vi.clearAllTimers();
  api.runtime.onConnect.addListener.mockClear();
  api.tabs.onMoved.addListener.mockClear();
  api.storage.local.get.mockImplementation(async (key) =>
    key === LAYOUTS_KEY ? { [LAYOUTS_KEY]: disk } : {},
  );
  api.tabs.query.mockResolvedValue([tab(11), tab(12, 1)]);
  startBackground();
  await advance();
  const panel = {
    name: 'vc-panel',
    sender: {},
    postMessage: vi.fn(),
    onMessage: { addListener: vi.fn() },
    onDisconnect: { addListener: vi.fn() },
  };
  api.runtime.onConnect.addListener.mock.calls[0]?.[0](panel);
  await panel.onMessage.addListener.mock.calls[0]?.[0]({ type: 'subscribe', windowId: 1 });
  const layout = panel.postMessage.mock.calls
    .map(([m]) => m)
    .filter((m) => m.type === 'layout' && m.windowId === 1)
    .at(-1)?.layout;
  expect(flattenItems(layout)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: itemId(10), homeUrl: home, tabId: null }),
    ]),
  );
});

it('R7: expires provisional adoption and keeps the independently adopted row', async () => {
  const w = await reviewFixture();
  w.attach([tab(20), tab(11, 1), tab(12, 2)]);
  await advance();
  const provisional = w.rows().find((r) => r[1] === 20)?.[0];
  expect(provisional).toEqual(expect.any(String));
  await advance(5001);
  api.tabs.get.mockResolvedValueOnce(tab(20));
  w.replace(20, 10);
  await advance();
  expect(w.rows()).toContainEqual(['i10', null]);
  expect(w.rows()).toContainEqual([provisional, 20]);
});

it('R8: a later native arrival clears old provenance for a reused tab id', async () => {
  const w = await reviewFixture();
  w.attach([tab(20), tab(11, 1), tab(12, 2)]);
  await advance();
  const provisional = w.rows().find((r) => r[1] === 20)?.[0];
  expect(provisional).toEqual(expect.any(String));
  w.emit(api.tabs.onRemoved, 20, { windowId: 1, isWindowClosing: false });
  await advance();
  w.emit(api.tabs.onCreated, tab(20));
  api.tabs.query.mockResolvedValue([tab(20), tab(11, 1), tab(12, 2)]);
  await advance();
  const native = w.rows().find((r) => r[1] === 20)?.[0];
  expect(native).toEqual(expect.any(String));
  expect(native).not.toEqual(provisional);
  api.tabs.get.mockResolvedValueOnce(tab(20));
  w.replace(20, 10);
  await advance();
  expect(w.rows()).toContainEqual([native, 20]);
});

it('R11: a wake after both query retry budgets expire still has the original saved pin', async () => {
  const windows = [
    { id: 1, incognito: false, focused: true },
    { id: 2, incognito: false, focused: false },
  ];
  api.windows.getAll.mockResolvedValue(windows);
  const w = await reviewFixture();
  const dest = { ...tab(10), windowId: 2 };
  api.tabs.query.mockClear().mockRejectedValue(new Error('scope query unavailable'));
  w.emit(api.tabs.onUpdated, 10, { pinned: false }, { ...tab(10), pinned: false });
  w.emit(api.tabs.onDetached, 10, { oldWindowId: 1, oldPosition: 0 });
  w.emit(api.tabs.onAttached, 10, { newWindowId: 2 });
  await advance(20);
  w.emit(api.tabs.onUpdated, 10, { pinned: true }, dest);
  await advance(60_000);
  const beforeWake = api.tabs.query.mock.calls.length;
  expect(beforeWake).toBeGreaterThanOrEqual(2);
  await advance(60_000);
  expect(api.tabs.query.mock.calls.length).toBe(beforeWake);
  const disk = api.storage.local.set.mock.calls
    .map(([values]) => values[LAYOUTS_KEY])
    .filter(Boolean)
    .at(-1) as LayoutStore;
  vi.clearAllTimers();
  api.runtime.onConnect.addListener.mockClear();
  api.tabs.onMoved.addListener.mockClear();
  api.storage.local.get.mockImplementation(async (key) =>
    key === LAYOUTS_KEY ? { [LAYOUTS_KEY]: disk } : {},
  );
  api.tabs.query.mockResolvedValue([tab(11), tab(12, 1), dest]);
  startBackground();
  await advance();
  const writes = api.storage.local.set.mock.calls
    .map(([values]) => values[LAYOUTS_KEY])
    .filter(Boolean) as LayoutStore[];
  expect(writes.at(-1)?.layouts.flatMap(flattenItems)).toContainEqual(
    expect.objectContaining({ id: itemId(10), homeUrl: home }),
  );
});

it('N2: pending tab reread protects a saved row during a panel rename', async () => {
  const w = await reviewFixture();
  const old = Promise.withResolvers<ReturnType<typeof tab>[]>();
  const fresh = Promise.withResolvers<ReturnType<typeof tab>[]>();
  const other = [tab(11, 1), tab(12, 2)];
  w.attach([tab(10), ...other]);
  api.tabs.query.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  await advance(20);
  const unpinned = { ...tab(10), pinned: false };
  w.emit(api.tabs.onUpdated, 10, { pinned: false }, unpinned);
  w.emit(api.tabs.onUpdated, 10, { pinned: true }, tab(10));
  old.resolve([unpinned, ...other]);
  await advance(20);
  await w.send({ type: 'renameWindow', windowId: 1, name: 'Renamed' });
  fresh.resolve([tab(10), ...other]);
  await advance(400);
  const disk = api.storage.local.set.mock.calls
    .map(([values]) => values[LAYOUTS_KEY])
    .filter(Boolean)
    .at(-1) as LayoutStore;
  expect(w.layout().name).toBe('Renamed');
  expect(disk.layouts.flatMap(flattenItems)).toContainEqual(
    expect.objectContaining({ id: itemId(10), homeUrl: home, tabId: 10 }),
  );
});

it('N3: a successful reread reconciles a skipped unpin without a second tab patch', async () => {
  const w = await reviewFixture();
  const first = Promise.withResolvers<ReturnType<typeof tab>[]>();
  const unpinned = { ...tab(10), pinned: false };
  const final = [unpinned, tab(11, 1), tab(12, 2)];
  w.attach(final);
  api.tabs.query.mockClear().mockReturnValueOnce(first.promise).mockResolvedValue(final);
  await advance(20);
  w.emit(api.tabs.onUpdated, 10, { pinned: false }, unpinned);
  first.resolve(final);
  await advance(400);
  expect(api.tabs.query.mock.calls.filter(([q]) => q.windowId === 1).length).toBeGreaterThanOrEqual(
    2,
  );
  expect(w.rows().find(([id]) => id === 'i10')).toBeUndefined();
});
