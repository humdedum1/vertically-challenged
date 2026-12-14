import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startBackground } from '../src/background/index';
import { ALIVE_KEY, PinManager } from '../src/background/pins/pin-manager';
import { fallbackRepairs, HELD_KEY, REPAIR_ALARM, windowGone } from '../src/background/read-repair';
import { createSyncPublisher } from '../src/background/sync/publisher';
import { TabStore } from '../src/background/tab-store';
import { LAYOUTS_KEY, type LayoutStore } from '../src/shared/layout';
import type { PanelMessage, WorkerMessage } from '../src/shared/protocol';
import type { GroupInfo, TabInfo } from '../src/shared/types';
import { TabState } from '../src/sidepanel/tab-state.svelte';
import { group } from './helpers';

// Issue #61, case 2: a failed or partial read is not evidence that tabs or a window are gone.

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
      get: vi.fn(),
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
      query: vi.fn(async (_query: { windowId?: number }): Promise<GroupInfo[]> => []),
      onCreated: event(),
      onUpdated: event(),
      onRemoved: event(),
      onMoved: event(),
    },
    runtime: {
      connect: vi.fn(),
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
vi.mock('../src/background/sync/publisher', { spy: true });

type Raw = TabInfo & { index: number };
const tab = (id: number, windowId: number, index: number): Raw => ({
  id,
  index,
  windowId,
  url: `https://site.test/${id}`,
  title: `Tab ${id}`,
  pinned: false,
  incognito: false,
  active: index === 0,
  audible: false,
  muted: false,
  discarded: false,
  loading: false,
  groupId: -1,
});
const W1 = [tab(101, 1, 0), tab(102, 1, 1)];
const W3 = [tab(301, 3, 0)];

/** Per-window reads; `undefined` throws, a function is called for the result. */
let reads: Record<number, Raw[] | undefined | (() => Promise<Raw[]>)>;
let all: Raw[];
let session: Record<string, unknown>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  api.tabGroups.query.mockReset();
  api.storage.local.get.mockReset();
  reads = { 1: W1, 3: W3 };
  all = [...W1, ...W3];
  session = { [ALIVE_KEY]: true };
  api.tabs.query.mockReset().mockImplementation(async (q: { windowId?: number }) => {
    if (q.windowId === undefined) return all;
    const r = reads[q.windowId];
    if (r === undefined) throw new Error('Tabs cannot be read right now');
    return typeof r === 'function' ? r() : r;
  });
  api.windows.getAll.mockReset().mockResolvedValue([
    { id: 1, incognito: false, focused: true },
    { id: 3, incognito: false, focused: false },
  ]);
  api.windows.get.mockReset().mockResolvedValue({ id: 3, incognito: false });
  api.storage.session.get.mockImplementation(async (key) =>
    typeof key === 'string' && key in session ? { [key]: session[key] } : {},
  );
  api.storage.session.set.mockImplementation(async (values) => {
    Object.assign(session, values);
  });
});
afterEach(() => vi.useRealTimers());

const advance = (ms = 300) => vi.advanceTimersByTimeAsync(ms);
/** Both the startup read and fallback retries query across windows. */
const allTabReads = () =>
  api.tabs.query.mock.calls.filter(([query]) => !('windowId' in query)).length;
/** Calls every listener registered on the event; returns the last one's result. */
const emit = (event: { addListener: ReturnType<typeof vi.fn> }, ...args: unknown[]) => {
  const listeners = event.addListener.mock.calls.map(([fn]) => fn as (...a: unknown[]) => unknown);
  if (listeners.length === 0) throw new Error('Missing registered listener');
  return listeners.map((fn) => fn(...args)).at(-1);
};

async function boot() {
  startBackground();
  await advance();
  const panel = {
    name: 'vc-panel',
    sender: { id: 'fixture-extension' },
    postMessage: vi.fn(),
    onMessage: { addListener: vi.fn() },
    onDisconnect: { addListener: vi.fn() },
  };
  emit(api.runtime.onConnect, panel);
  const messages = () => panel.postMessage.mock.calls.map(([m]) => m);
  /** The store's tab ids for a window, from a fresh subscription snapshot. */
  const ids = async (windowId: number) => {
    await emit(panel.onMessage, { type: 'subscribe', windowId: 1 });
    const snap = messages()
      .filter((m) => m.type === 'snapshot' && m.windowId === windowId)
      .at(-1);
    return (snap?.tabs as TabInfo[] | undefined)?.map((t) => t.id) ?? [];
  };
  /** Makes the worker re-read W3, as a tab arriving there does. */
  const touchW3 = () => emit(api.tabs.onAttached, 301, { newWindowId: 3, newPosition: 0 });
  return { ids, messages, touchW3, panel };
}

describe('tab resync for an unlisted window (#358)', () => {
  beforeEach(async () => {
    await boot();
    reads[4] = [tab(401, 4, 0)];
    api.windows.get.mockClear().mockRejectedValueOnce(new Error('Window lookup failed'));
    api.windows.getAll.mockClear();
  });

  const attach = async () => {
    emit(api.tabs.onAttached, 401, { newWindowId: 4, newPosition: 0 });
    await advance(1000);
  };

  it.each(['rejects', 'omits the window'])('resyncs on retry when getAll %s', async (failure) => {
    if (failure === 'rejects') api.windows.getAll.mockRejectedValueOnce(new Error('List failed'));
    api.windows.get.mockResolvedValueOnce({ id: 4, type: 'normal' });
    await attach();
    expect(api.tabs.query).toHaveBeenCalledWith({ windowId: 4 });
    expect(api.windows.get).toHaveBeenCalledTimes(2);
  });

  it.each(['gone', 'popup'])('stops when the retry reports %s', async (result) => {
    if (result === 'gone') api.windows.get.mockRejectedValueOnce(new Error('Invalid window ID: 4'));
    else api.windows.get.mockResolvedValueOnce({ id: 4, type: 'popup' });
    await attach();
    expect(api.windows.get).toHaveBeenCalledTimes(2);
    expect(api.windows.getAll).toHaveBeenCalledTimes(1);
    expect(api.tabs.query).not.toHaveBeenCalledWith({ windowId: 4 });
  });

  it('stops after one inconclusive retry', async () => {
    api.windows.get.mockRejectedValue(new Error('Still unavailable'));
    await attach();
    expect(api.windows.get).toHaveBeenCalledTimes(2);
    expect(api.windows.getAll).toHaveBeenCalledTimes(2);
    expect(api.tabs.query).not.toHaveBeenCalledWith({ windowId: 4 });
  });
});

it('keeps cached group headers when the group read rejects on a flush retry (#185)', async () => {
  const cached = group(10, { title: 'Work', color: 'blue' });
  reads[1] = W1.map((tab) => ({ ...tab, groupId: cached.id }));
  all = [...reads[1], ...W3];
  api.tabGroups.query.mockResolvedValueOnce([cached]);
  const w = await boot();
  const latestGroups = async () => {
    await w.ids(1);
    return w
      .messages()
      .filter((m) => m.type === 'snapshot' && m.windowId === 1)
      .at(-1)?.groups;
  };
  expect(await latestGroups()).toEqual([cached]);

  const updated = { ...cached, title: 'Updated', color: 'red' as const };
  api.tabGroups.query.mockResolvedValueOnce([updated]).mockRejectedValue(new Error('Query failed'));
  const failure = vi.spyOn(TabStore.prototype, 'apply').mockImplementationOnce(() => {
    throw new Error('Apply failed');
  });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    emit(api.tabGroups.onUpdated, updated);
    await advance(5_000);
    expect(api.tabGroups.query.mock.calls).toEqual([
      [{}],
      [{ windowId: 1 }],
      [{ windowId: 1 }],
      [{ windowId: 1 }],
    ]);
    expect(await latestGroups()).toEqual([cached]);
  } finally {
    failure.mockRestore();
    logged.mockRestore();
  }
});

it('refreshes edited group headers after one rejected query without another event', async () => {
  const cached = group(10, { title: 'Work', color: 'blue' });
  reads[1] = W1.map((tab) => ({ ...tab, groupId: cached.id }));
  all = [...reads[1], ...W3];
  api.tabGroups.query.mockResolvedValueOnce([cached]);
  const w = await boot();
  await w.ids(1);

  const updated = group(10, { title: 'Updated', color: 'red' });
  api.tabGroups.query
    .mockRejectedValueOnce(new Error('Query failed'))
    .mockResolvedValueOnce([updated]);
  emit(api.tabGroups.onUpdated, updated);
  await advance(16);
  expect(w.messages().filter((m) => m.type === 'patch' && m.patch.groups !== undefined)).toEqual(
    [],
  );
  await w.ids(1);
  expect(
    w
      .messages()
      .filter((m) => m.type === 'snapshot' && m.windowId === 1)
      .at(-1)?.groups,
  ).toEqual([cached]);

  await advance();
  expect(api.tabGroups.query.mock.calls).toEqual([[{}], [{ windowId: 1 }], [{ windowId: 1 }]]);
  expect(
    w.messages().find((m) => m.type === 'patch' && m.patch.groups !== undefined)?.patch.groups,
  ).toEqual([updated]);
});

describe('group query retries', () => {
  const updated = group(10, { windowId: 1 });
  const query = api.tabGroups.query;

  beforeEach(async () => {
    await boot();
    query.mockClear().mockRejectedValue(new Error('Query failed'));
  });

  it('grants one more retry when a new group event follows two failures', async () => {
    emit(api.tabGroups.onUpdated, updated);
    await advance();
    expect(query).toHaveBeenCalledTimes(2);

    emit(api.tabGroups.onUpdated, updated);
    await advance();
    expect(query).toHaveBeenCalledTimes(4);
  });

  it('restores the retry after a successful read even without a new group event', async () => {
    emit(api.tabGroups.onUpdated, updated);
    await advance(16);
    expect(query).toHaveBeenCalledTimes(1);

    // The retry succeeds, but a failed apply requeues the same change without a group event.
    query.mockResolvedValueOnce([updated]);
    const failure = vi.spyOn(TabStore.prototype, 'apply').mockImplementationOnce(() => {
      throw new Error('Apply failed');
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await advance();
      // Original failure, successful retry, requeued read and its own retry.
      expect(query).toHaveBeenCalledTimes(4);
    } finally {
      failure.mockRestore();
      logged.mockRestore();
    }
  });

  it('skips the retry for a closing window', async () => {
    emit(api.tabs.onRemoved, 101, { windowId: 1, isWindowClosing: true });
    emit(api.tabGroups.onUpdated, updated);
    await advance();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('preserves the retry for a group event arriving during a rejected read', async () => {
    query.mockImplementationOnce(async () => {
      emit(api.tabGroups.onUpdated, updated);
      throw new Error('Query failed');
    });
    emit(api.tabGroups.onUpdated, updated);
    await advance();
    // The pending event gets its own read and retry.
    expect(query).toHaveBeenCalledTimes(3);
  });
});

it('keeps a window whose targeted read fails, and repairs only that window from a fallback', async () => {
  const w = await boot();
  // boot() already read every tab once; only reads after it count as retries.
  const startupReads = allTabReads();
  expect(startupReads).toBeGreaterThan(0);
  expect(await w.ids(1)).toEqual([101, 102]);

  reads[3] = undefined;
  // The fallback misses one of W1's tabs and omits W3.
  all = [W1[0] as Raw];
  w.touchW3();
  await advance(20_000);

  expect(await w.ids(1)).toEqual([101, 102]);
  expect(await w.ids(3)).toEqual([301]);
  expect(allTabReads()).toBeGreaterThan(startupReads);
  expect(api.alarms.create).toHaveBeenCalledWith(REPAIR_ALARM, expect.anything());

  // A fallback that has W3 repairs it, and still leaves W1 alone.
  all = [W1[0] as Raw, tab(301, 3, 0), tab(302, 3, 1)];
  emit(api.alarms.onAlarm, { name: REPAIR_ALARM });
  await advance();
  expect(await w.ids(3)).toEqual([301, 302]);
  expect(await w.ids(1)).toEqual([101, 102]);

  // A targeted read settles W3 and stops the retries.
  reads[3] = [tab(302, 3, 0)];
  emit(api.alarms.onAlarm, { name: REPAIR_ALARM });
  await advance();
  expect(await w.ids(3)).toEqual([302]);
  expect(api.alarms.clear).toHaveBeenCalledWith(REPAIR_ALARM);
  expect(session[HELD_KEY]).toEqual({});
});

it.each([
  ['unreadable row', { ...tab(301, 3, 1), id: undefined }, tab(302, 3, 0)],
  ['index gap', tab(302, 3, 1)],
] as const)('keeps a held window through a targeted read with an %s', async (_, ...partial) => {
  const w = await boot();
  reads[3] = undefined;
  w.touchW3();
  await advance();
  expect(session[HELD_KEY]).toHaveProperty('3');

  reads[3] = [...partial] as Raw[];
  await advance(1200);
  expect(await w.ids(3)).toEqual([301]);
  expect(session[HELD_KEY]).toHaveProperty('3');

  reads[3] = [tab(301, 3, 0), tab(302, 3, 1)];
  await advance(3100);
  expect(await w.ids(3)).toEqual([301, 302]);
  expect(session[HELD_KEY]).toEqual({});
});

it('settles a window only once the browser confirms it is gone', async () => {
  const w = await boot();
  reads[3] = undefined;
  api.windows.get.mockRejectedValue(new Error('Invalid window ID: 3'));
  w.touchW3();
  await advance();
  expect(await w.ids(3)).toEqual([]);
  expect(api.alarms.create).not.toHaveBeenCalledWith(REPAIR_ALARM, expect.anything());
});

it('unbinds a pinned layout when read repair confirms its window is gone', async () => {
  const pinned = { ...tab(301, 3, 0), pinned: true };
  reads[3] = [pinned];
  all = [...W1, pinned];
  const bindings = () =>
    api.storage.local.set.mock.calls
      .map(([values]) => values[LAYOUTS_KEY] as LayoutStore | undefined)
      .filter((value) => value !== undefined)
      .at(-1)?.bindings;
  const w = await boot();
  expect(bindings()).toContainEqual({ windowId: 3, layoutId: expect.any(String) });

  reads[3] = undefined;
  api.windows.get.mockRejectedValue(new Error('Window temporarily unavailable'));
  w.touchW3();
  await advance();
  expect(bindings()).toContainEqual({ windowId: 3, layoutId: expect.any(String) });

  api.windows.get.mockRejectedValue(new Error('Invalid window ID: 3'));
  emit(api.alarms.onAlarm, { name: REPAIR_ALARM });
  await advance(2000);
  expect(bindings()).toEqual([]);
});

it('does not let a delayed read undo a newer tab event', async () => {
  const w = await boot();
  expect(await w.ids(3)).toEqual([301]);
  const late = Promise.withResolvers<Raw[]>();
  reads[3] = () => late.promise;
  w.touchW3();
  await advance();
  emit(api.tabs.onRemoved, 301, { windowId: 3, isWindowClosing: false });
  reads[3] = [tab(302, 3, 0)];
  late.resolve([tab(301, 3, 0), tab(302, 3, 1)]);
  await advance();

  const resurrected = w
    .messages()
    .some(
      (m) =>
        m.type === 'patch' &&
        m.patch.windowId === 3 &&
        (m.patch.order as number[] | undefined)?.includes(301),
    );
  expect(resurrected).toBe(false);
  expect(await w.ids(3)).toEqual([302]);
});

it('keeps the hold and its retry across a worker restart', async () => {
  const w = await boot();
  reads[3] = undefined;
  w.touchW3();
  await advance();
  expect(session[HELD_KEY]).toEqual({ 3: [expect.objectContaining({ id: 301 })] });

  // A new worker: the startup read omits W3 although the browser still lists it.
  vi.clearAllMocks();
  all = [...W1];
  const next = await boot();
  expect(await next.ids(3)).toEqual([301]);
  expect(await next.ids(1)).toEqual([101, 102]);
  expect(api.tabs.query).toHaveBeenCalledWith({ windowId: 3 });
  expect(api.alarms.create).toHaveBeenCalledWith(REPAIR_ALARM, expect.anything());
});

it('does not restore a tab closed while its window was held', async () => {
  const remaining = tab(302, 3, 1);
  reads[3] = [...W3, remaining];
  all = [...W1, ...W3, remaining];
  const w = await boot();
  reads[3] = undefined;
  all = [...W1];
  w.touchW3();
  await advance();
  expect(session[HELD_KEY]).toEqual({
    3: [expect.objectContaining({ id: 301 }), expect.objectContaining({ id: 302 })],
  });

  emit(api.tabs.onRemoved, 301, { windowId: 3, isWindowClosing: false });
  await advance();
  expect(await w.ids(3)).toEqual([302]);

  vi.clearAllMocks();
  const next = await boot();
  expect(await next.ids(3)).toEqual([302]);
});

it('keeps an alarm and saves the hold on retry after a failed session write', async () => {
  const w = await boot();
  const save = api.storage.session.set.getMockImplementation();
  api.storage.session.set.mockImplementationOnce(async (values) => {
    if (HELD_KEY in values) throw new Error('Session storage unavailable');
    await save?.(values);
  });
  reads[3] = undefined;
  all = [...W1];
  w.touchW3();
  await advance();
  expect(session[HELD_KEY]).toBeUndefined();
  expect(api.alarms.create).toHaveBeenCalledWith(REPAIR_ALARM, { periodInMinutes: 1 });

  emit(api.alarms.onAlarm, { name: REPAIR_ALARM });
  await advance();
  expect(session[HELD_KEY]).toEqual({ 3: [expect.objectContaining({ id: 301 })] });
});

it('keeps the tabs a partial startup read found and adds the held ones it missed', async () => {
  const w = await boot();
  all = [...W1, tab(302, 3, 1)];
  reads[3] = [tab(301, 3, 0), tab(302, 3, 1)];
  w.touchW3();
  await advance();
  reads[3] = undefined;
  w.touchW3();
  await advance();
  expect(session[HELD_KEY]).toEqual({
    3: [expect.objectContaining({ id: 301 }), expect.objectContaining({ id: 302 })],
  });

  // A new worker: the startup read sees a new tab and one held tab, then W3's read fails.
  vi.clearAllMocks();
  all = [...W1, tab(303, 3, 0), tab(302, 3, 1)];
  const next = await boot();
  await advance();
  expect(api.tabs.query).toHaveBeenCalledWith({ windowId: 3 });
  expect(await next.ids(3)).toEqual([303, 302, 301]);
  expect(await next.ids(1)).toEqual([101, 102]);
});

it('holds a listed window that the startup read omits instead of treating it as empty', async () => {
  all = [...W1];
  reads[3] = undefined;
  const w = await boot();
  await advance();
  expect(session[HELD_KEY]).toEqual({ 3: [] });
  reads[3] = W3;
  emit(api.alarms.onAlarm, { name: REPAIR_ALARM });
  await advance();
  expect(await w.ids(3)).toEqual([301]);
  expect(session[HELD_KEY]).toEqual({});
});

it('keeps incognito tabs out of the stored hold', async () => {
  const secret = { ...tab(301, 3, 0), incognito: true };
  reads[3] = [secret];
  all = [...W1, secret];
  api.windows.getAll.mockResolvedValue([
    { id: 1, incognito: false, focused: true },
    { id: 3, incognito: true, focused: false },
  ]);
  const w = await boot();
  reads[3] = undefined;
  w.touchW3();
  await advance();
  expect(session[HELD_KEY]).toEqual({ 3: null });
  expect(JSON.stringify(session)).not.toContain('site.test/301');
});

it('repairs a held window from a fallback only when no known tab is missing', () => {
  const held = new Map([[3, [tab(301, 3, 0)]]]);
  expect(fallbackRepairs(held, [...W1, tab(302, 3, 0)])).toEqual(new Map());
  const repaired = fallbackRepairs(held, [tab(302, 3, 1), ...W1, tab(301, 3, 0)]);
  expect([...repaired.keys()]).toEqual([3]);
  expect(repaired.get(3)?.map((t) => t.id)).toEqual([301, 302]);
});

it('counts only a missing-window error as confirmed absence', () => {
  expect(windowGone(new Error('Invalid window ID: 3'), 3)).toBe(true);
  expect(windowGone(new Error('No window with id: 3.'), 3)).toBe(true);
  expect(windowGone(new Error('Invalid window ID: 31'), 3)).toBe(false);
  expect(windowGone(new Error('Tabs cannot be edited right now'), 3)).toBe(false);
});

describe('restart matching sees every window the startup read found (#110)', () => {
  const pin = (id: number, windowId: number, index: number, url: string): Raw => ({
    ...tab(id, windowId, index),
    url,
    pinned: true,
  });
  const work: LayoutStore = {
    v: 1,
    layouts: [
      {
        id: 'l0000000001',
        name: 'Work',
        essentials: [],
        pinned: ['a', 'b'].map((k) => ({
          kind: 'item' as const,
          id: `i${k}`,
          homeUrl: `https://${k}.test/`,
          lastUrl: `https://${k}.test/`,
          title: k,
          tabId: null,
        })),
        collapsed: [],
        incognito: false,
        lastUsed: 1,
      },
    ],
    bindings: [],
  };
  /** Cold start with Work saved; returns the bindings stored after matching. */
  async function coldStart() {
    session = {};
    api.storage.local.get.mockImplementation(async (key) =>
      key === LAYOUTS_KEY ? { [LAYOUTS_KEY]: structuredClone(work) } : {},
    );
    await boot();
    await advance(2000);
    const writes = api.storage.local.set.mock.calls
      .map(([v]) => v[LAYOUTS_KEY] as LayoutStore | undefined)
      .filter((v) => v !== undefined);
    return writes.at(-1)?.bindings ?? [];
  }

  it('counts a window the read found but the window list missed', async () => {
    const w1 = [pin(101, 1, 0, 'https://a.test/'), pin(102, 1, 1, 'https://b.test/')];
    const w2 = [pin(201, 2, 0, 'https://a.test/'), pin(202, 2, 1, 'https://b.test/')];
    all = [...w1, ...w2];
    reads = { 1: w1, 2: w2 };
    api.windows.getAll.mockResolvedValue([{ id: 1, incognito: false, focused: true }]);
    const bindings = await coldStart();
    expect(bindings.some((b) => b.layoutId === 'l0000000001')).toBe(false);
  });

  it('counts a listed window whose tabs have not reached the store as unread', async () => {
    const w1 = [pin(101, 1, 0, 'https://a.test/'), pin(102, 1, 1, 'https://b.test/')];
    all = w1;
    reads = { 1: w1, 2: [] };
    // The window list sees window 2 first; the startup read is taken before it has tabs.
    api.windows.getAll
      .mockResolvedValueOnce([
        { id: 1, incognito: false, focused: true },
        { id: 2, incognito: false, focused: false },
      ])
      .mockResolvedValue([{ id: 1, incognito: false, focused: true }]);
    const bindings = await coldStart();
    expect(bindings.some((b) => b.layoutId === 'l0000000001')).toBe(false);
  });

  it('still binds the unique match when every window is known', async () => {
    const w1 = [pin(101, 1, 0, 'https://a.test/'), pin(102, 1, 1, 'https://b.test/')];
    all = w1;
    reads = { 1: w1 };
    api.windows.getAll.mockResolvedValue([{ id: 1, incognito: false, focused: true }]);
    const bindings = await coldStart();
    expect(bindings).toContainEqual({ windowId: 1, layoutId: 'l0000000001' });
  });

  it('reports a listed window with a held empty snapshot to the sync publisher', async () => {
    const layoutId = 'l0000000001';
    all = [...W1];
    reads[3] = undefined;
    api.storage.local.get.mockImplementation(async (key) =>
      key === LAYOUTS_KEY
        ? { [LAYOUTS_KEY]: { ...structuredClone(work), bindings: [{ windowId: 3, layoutId }] } }
        : {},
    );

    const w = await boot();
    expect(await w.ids(3)).toEqual([]);
    const held = vi.mocked(createSyncPublisher).mock.lastCall?.[0].held;
    expect(await held?.()).toEqual(new Set([layoutId]));

    reads[3] = W3;
    emit(api.alarms.onAlarm, { name: REPAIR_ALARM });
    await advance();
    expect(await w.ids(3)).toEqual([301]);
    expect(await held?.()).toEqual(new Set());
  });
});

describe('Match this window announcements (#310)', () => {
  const tie = { windowId: 1, token: 'original' };
  const setup = {
    id: 'work',
    name: 'Work',
    essentials: [],
    itemCount: 1,
    folderCount: 0,
    lastUsed: 1,
    restore: [tie],
  };

  async function panel() {
    // Vitest runs without the Svelte compiler. Only the state values matter here.
    const identity = (value: unknown) => value;
    vi.stubGlobal('$state', Object.assign(identity, { raw: identity }));
    const state = new TabState({ surface: 'window', windowId: tie.windowId });
    const send = vi.fn<(message: PanelMessage) => void>();
    const onMessage = { addListener: vi.fn() };
    api.runtime.connect.mockReturnValueOnce({
      postMessage: send,
      onMessage,
      onDisconnect: { addListener: vi.fn() },
    });
    api.windows.get.mockResolvedValueOnce({ id: tie.windowId, incognito: false });
    await state.start();
    const receive = (message: WorkerMessage) => emit(onMessage, message);
    const match = () => {
      const status = state.matchSetup(setup, tie);
      const request = send.mock.lastCall?.[0];
      if (request?.type !== 'setupAssociate' || request.requestId === undefined) {
        throw new Error('Expected a numbered match request');
      }
      return { status, requestId: request.requestId };
    };
    return { match, receive };
  }

  afterEach(() => vi.unstubAllGlobals());

  it('ignores the older pending reply both before and after the current reply', async () => {
    const { match, receive } = await panel();
    const older = match();
    const { status, requestId } = match();
    const stale = { type: 'setupMatchPending', requestId: older.requestId, text: 'Old' } as const;
    receive(stale);
    expect(status.text).toBe('Matching “Work” to this window…');
    receive({ type: 'setupMatchPending', requestId, text: 'Current' });
    receive(stale);
    expect(status.text).toBe('Current');
  });

  it('announces only the current pending reply after a tie token changes', async () => {
    const { match, receive } = await panel();
    const older = match();
    const { status, requestId } = match();
    receive({ type: 'setups', setups: [{ ...setup, restore: [{ ...tie, token: 'new' }] }] });
    receive({ type: 'setupMatchPending', requestId: older.requestId, text: 'Old' });
    expect(status.text).not.toBe('Old');
    const text = 'No setup was matched to this window. Try again when the tabs stop changing.';
    receive({ type: 'setupMatchPending', requestId, text });
    expect(status.text).toBe(text);
  });

  it.each<[string, WorkerMessage]>([
    ['success', { type: 'setups', setups: [] }],
    [
      'removed window restore',
      { type: 'setups', setups: [{ ...setup, restore: [{ ...tie, windowId: 2 }] }] },
    ],
    ['full', { type: 'notice', level: 'info', text: 'A window holds at most 500 pinned tabs' }],
    [
      'changed setup',
      {
        type: 'notice',
        level: 'info',
        text: 'The window or setup changed. Choose a setup again in Window setups.',
      },
    ],
  ])(
    'clears only the matching announcement on %s and rejects a late reply',
    async (_, terminal) => {
      const { match, receive } = await panel();
      const { status, requestId } = match();
      receive({ type: 'setups', setups: [setup] });
      receive({ type: 'notice', level: 'info', text: 'Unrelated' });
      expect(status.text).toBe('Matching “Work” to this window…');
      receive(terminal);
      expect(status.text).toBe('');
      receive({ type: 'setupMatchPending', requestId, text: 'Late' });
      expect(status.text).toBe('');
    },
  );
});

describe('Match this window flushes queued tab events in the real wiring (#132, #145)', () => {
  const pin = (id: number, windowId: number, index: number, url: string): Raw => ({
    ...tab(id, windowId, index),
    url,
    pinned: true,
  });
  const SETUP = 'l0000000001';
  const work: LayoutStore = {
    v: 1,
    layouts: [
      {
        id: SETUP,
        name: 'Work',
        essentials: [],
        pinned: ['a', 'b'].map((k) => ({
          kind: 'item' as const,
          id: `i${k}`,
          homeUrl: `https://${k}.test/`,
          lastUrl: `https://${k}.test/`,
          title: k,
          tabId: null,
        })),
        collapsed: [],
        incognito: false,
        lastUsed: 1,
      },
    ],
    bindings: [],
  };
  const changed = 'The window or setup changed. Choose a setup again in Window setups.';

  /** Cold start with Work saved and windows 1 and 2 both showing its pins, so it stays tied. */
  async function tiedStart() {
    session = {};
    const w1 = [
      pin(101, 1, 0, 'https://a.test/'),
      pin(102, 1, 1, 'https://b.test/'),
      tab(103, 1, 2),
      tab(104, 1, 3),
    ];
    const w2 = [pin(201, 2, 0, 'https://a.test/'), pin(202, 2, 1, 'https://b.test/')];
    all = [...w1, ...w2];
    reads = { 1: w1, 2: w2 };
    api.windows.getAll.mockResolvedValue([
      { id: 1, incognito: false, focused: true },
      { id: 2, incognito: false, focused: false },
    ]);
    api.storage.local.get.mockImplementation(async (key) =>
      key === LAYOUTS_KEY ? { [LAYOUTS_KEY]: structuredClone(work) } : {},
    );
    const w = await boot();
    await advance(2000);
    await w.ids(1);
    const token = (windowId: number) => {
      const setups = w
        .messages()
        .filter((m) => m.type === 'setups')
        .at(-1)?.setups as
        | { id: string; restore?: { windowId: number; token: string }[] }[]
        | undefined;
      return setups?.find((s) => s.id === SETUP)?.restore?.find((r) => r.windowId === windowId)
        ?.token;
    };
    const notices = () =>
      w
        .messages()
        .filter((m) => m.type === 'notice')
        .map((m) => m.text);
    /** The last layouts stored. */
    const saved = () =>
      api.storage.local.set.mock.calls
        .map(([v]) => v[LAYOUTS_KEY] as LayoutStore | undefined)
        .filter((v) => v !== undefined)
        .at(-1);
    return { ...w, w1, token, notices, saved };
  }

  /** Sends Match this window for window 1 with `token`, before the 16 ms flush runs. */
  async function associate(w: Awaited<ReturnType<typeof tiedStart>>, token: string | undefined) {
    const done = emit(w.panel.onMessage, {
      type: 'setupAssociate',
      setupId: SETUP,
      windowId: 1,
      token,
    });
    await advance(2000);
    await done;
  }

  it('reports a pending match to the requesting panel without a toast or automatic retry', async () => {
    const w = await tiedStart();
    const match = vi.spyOn(PinManager.prototype, 'associateSetup').mockResolvedValue('pending');
    try {
      const done = emit(w.panel.onMessage, {
        type: 'setupAssociate',
        setupId: SETUP,
        windowId: 1,
        token: w.token(1),
        requestId: 42,
      });
      await advance(2000);
      await done;
      expect(match).toHaveBeenCalledTimes(1);
      expect(w.messages()).toContainEqual({
        type: 'setupMatchPending',
        requestId: 42,
        text: 'No setup was matched to this window. Try again when the tabs stop changing.',
      });
      expect(w.notices()).toEqual([]);
    } finally {
      match.mockRestore();
    }
  });

  it('flushes a native unpin still queued before it binds the setup', async () => {
    const w = await tiedStart();
    const shown = w.token(1);
    expect(shown).toBeDefined();
    // Tab 102 is unpinned natively; Match this window arrives before the 16 ms flush.
    const [a, b, c, d] = w.w1 as [Raw, Raw, Raw, Raw];
    const unpinned = { ...b, pinned: false };
    reads[1] = [a, unpinned, c, d];
    all = [...reads[1], ...(reads[2] as Raw[])];
    emit(api.tabs.onUpdated, 102, { pinned: false }, unpinned);
    await associate(w, shown);

    expect(w.notices()).toContain(changed);
    // Work keeps both items and binds no window yet: window 1 no longer matches it.
    const store = w.saved() ?? work;
    const kept = store?.layouts.find((l) => l.id === SETUP);
    expect(kept?.pinned.map((i) => i.id)).toEqual(['ia', 'ib']);
    expect(store?.bindings.some((b) => b.layoutId === SETUP && b.windowId === 1)).toBe(false);
  });

  it('binds once the queued events for the window are flushed and the tie still stands', async () => {
    const w = await tiedStart();
    const shown = w.token(1);
    expect(shown).toBeDefined();
    // An unpinned tab moves: queued for window 1, yet the pins and the token stay the same.
    const [a, b, c, d] = w.w1 as [Raw, Raw, Raw, Raw];
    reads[1] = [a, b, { ...d, index: 2 }, { ...c, index: 3 }];
    all = [...reads[1], ...(reads[2] as Raw[])];
    emit(api.tabs.onMoved, 104, { windowId: 1, fromIndex: 3, toIndex: 2 });
    await associate(w, shown);

    expect(w.notices()).not.toContain(changed);
    expect(w.saved()?.bindings).toContainEqual({ layoutId: SETUP, windowId: 1 });
  });

  it('does not keep refusing the window after a flush throws', async () => {
    const w = await tiedStart();
    const shown = w.token(1);
    expect(shown).toBeDefined();
    const [a, b, c, d] = w.w1 as [Raw, Raw, Raw, Raw];
    reads[1] = [a, b, { ...d, index: 2 }, { ...c, index: 3 }];
    all = [...reads[1], ...(reads[2] as Raw[])];
    // The flush that applies this move throws part-way.
    const failure = vi.spyOn(TabStore.prototype, 'apply').mockImplementationOnce(() => {
      throw new Error('apply failed');
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    emit(api.tabs.onMoved, 104, { windowId: 1, fromIndex: 3, toIndex: 2 });
    await advance(100);
    expect(failure).toHaveBeenCalled();
    failure.mockRestore();
    logged.mockRestore();

    await associate(w, shown);
    expect(w.notices()).not.toContain(changed);
    expect(w.saved()?.bindings).toContainEqual({ layoutId: SETUP, windowId: 1 });
  });
  it('re-reads the windows of a dropped flush, so a native unpin is not missed (#147)', async () => {
    const w = await tiedStart();
    const shown = w.token(1);
    expect(shown).toBeDefined();
    const [a, b, c, d] = w.w1 as [Raw, Raw, Raw, Raw];
    const unpinned = { ...b, pinned: false };
    reads[1] = [a, unpinned, c, d];
    all = [...reads[1], ...(reads[2] as Raw[])];
    // The flush holding the unpin throws in unreplayable, so its change set is dropped.
    const failure = vi.spyOn(TabStore.prototype, 'unreplayable').mockImplementationOnce(() => {
      throw new Error('unreplayable failed');
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    emit(api.tabs.onUpdated, 102, { pinned: false }, unpinned);
    await advance(100);
    expect(failure).toHaveBeenCalled();
    failure.mockRestore();
    logged.mockRestore();

    await associate(w, shown);
    expect(w.notices()).toContain(changed);
    expect(w.saved()?.bindings.some((x) => x.layoutId === SETUP && x.windowId === 1)).not.toBe(
      true,
    );
  });

  it('stops re-reading after repeated flush failures', async () => {
    const w = await tiedStart();
    const [a, b, c, d] = w.w1 as [Raw, Raw, Raw, Raw];
    reads[1] = [a, b, { ...d, index: 2 }, { ...c, index: 3 }];
    all = [...reads[1], ...(reads[2] as Raw[])];
    const failure = vi.spyOn(TabStore.prototype, 'unreplayable').mockImplementation(() => {
      throw new Error('always');
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    emit(api.tabs.onMoved, 104, { windowId: 1, fromIndex: 3, toIndex: 2 });
    await advance(2000);
    // The first flush plus three retries, then it gives up.
    expect(failure).toHaveBeenCalledTimes(4);
    failure.mockRestore();
    logged.mockRestore();
  });
});
