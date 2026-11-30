import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CommandDeps } from '../src/background/commands';
import { runPinCommand } from '../src/background/pins/commands';
import { ALIVE_KEY, PinManager, type PinManagerDeps } from '../src/background/pins/pin-manager';
import { ChangeSet, TabStore } from '../src/background/tab-store';
import {
  findNode,
  flattenItems,
  LAYOUTS_KEY,
  type LayoutStore,
  MAX_ITEMS,
  MAX_SETUPS,
  type PinItem,
  parseLayoutStore,
  type WindowLayout,
} from '../src/shared/layout';
import type { PinMessage } from '../src/shared/protocol';
import type { TabInfo, WindowInfo } from '../src/shared/types';
import { tab } from './helpers';

const browserTabs = vi.hoisted(() => ({
  get: vi.fn(),
  query: vi.fn(),
  update: vi.fn(),
  remove: vi.fn(),
}));
vi.mock('wxt/browser', () => ({ browser: { tabs: browserTabs } }));

const platform = vi.hoisted(() => ({ firefox: true }));
vi.mock('../src/shared/browser-urls', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/shared/browser-urls')>()),
  get FIREFOX() {
    return platform.firefox;
  },
}));

const ID = (n: number) => `l${String(n).padStart(10, '0')}`;
const IT = (c: string) => `i${c.repeat(10)}`;
const FO = (c: string) => `f${c.repeat(10)}`;
const item = (id: string, url: string, tabId: number | null = null): PinItem => ({
  kind: 'item',
  id,
  homeUrl: url,
  lastUrl: url,
  title: id,
  tabId,
});
const layout = (n: number, o: Partial<WindowLayout> = {}): WindowLayout => ({
  id: ID(n),
  name: null,
  essentials: [],
  pinned: [],
  collapsed: [],
  incognito: false,
  lastUsed: n,
  ...o,
});
const pinned = (id: number, windowId: number, url: string, o: Partial<TabInfo> = {}) =>
  tab(id, { windowId, url, title: `T${id}`, pinned: true, ...o });

/**
 * A fake browser: Chrome calls change `tabs` immediately, but the TabStore only sees
 * them on `flush()`, as with the real event batcher.
 */
function sim(opts: {
  windows: Record<number, TabInfo[]>;
  windowList?: WindowInfo[];
  layouts?: WindowLayout[];
  bindings?: { windowId: number; layoutId: string }[];
  incognito?: number[];
  saved?: LayoutStore;
  alive?: boolean;
  failRead?: boolean;
}) {
  const tabs = new Map<number, TabInfo[]>(
    Object.entries(opts.windows).map(([k, v]) => [+k, v.map((t) => ({ ...t, windowId: +k }))]),
  );
  const calls: string[] = [];
  let nextId = 900;
  let windows: WindowInfo[] =
    opts.windowList ??
    [...tabs.keys()].map((id) => ({
      id,
      incognito: opts.incognito?.includes(id) ?? false,
      focused: false,
    }));
  const store = new TabStore();
  store.apply(new ChangeSet(), new Map(tabs));

  const find = (id: number) => {
    for (const [w, list] of tabs) {
      const i = list.findIndex((t) => t.id === id);
      if (i >= 0) return { w, list, i, t: list[i] as TabInfo };
    }
    throw new Error(`No tab with id: ${id}.`);
  };
  const pinnedEnd = (list: TabInfo[]) => list.filter((t) => t.pinned).length;
  const place = (w: number, t: TabInfo, index: number) => {
    const list = tabs.get(w) ?? [];
    tabs.set(w, list);
    const lo = t.pinned ? 0 : pinnedEnd(list);
    const hi = t.pinned ? pinnedEnd(list) : list.length;
    const at = index < 0 ? hi : Math.min(Math.max(index, lo), hi);
    list.splice(at, 0, { ...t, windowId: w });
  };

  const api: CommandDeps['chrome'] = {
    tabs: {
      async get(id) {
        return { ...find(id).t };
      },
      async query(q) {
        return (tabs.get(q.windowId) ?? []).map((t) => ({ ...t }));
      },
      async update(id, p) {
        calls.push(`update ${id} ${JSON.stringify(p)}`);
        const { w, list, i, t } = find(id);
        if (p.active) for (const x of list) x.active = x.id === id;
        if (p.url !== undefined) t.url = p.url;
        if (p.pinned !== undefined && p.pinned !== t.pinned) {
          list.splice(i, 1);
          // Chrome puts a newly pinned tab at the end of the pinned block and an unpinned
          // one at the start of the unpinned area.
          place(w, { ...t, pinned: p.pinned, groupId: -1 }, -1);
          if (!p.pinned) {
            const l = tabs.get(w) as TabInfo[];
            const j = l.findIndex((x) => x.id === id);
            const [moved] = l.splice(j, 1);
            l.splice(pinnedEnd(l), 0, moved as TabInfo);
          }
        }
        return {};
      },
      async move(id, p) {
        calls.push(`move ${id} ${p.windowId}`);
        const { list, i, t } = find(id);
        list.splice(i, 1);
        place(p.windowId, { ...t, groupId: -1 }, p.index);
        return {};
      },
      async discard(id) {
        calls.push(`discard ${id}`);
        find(id).t.discarded = true;
        return {};
      },
      async remove(ids) {
        const list = Array.isArray(ids) ? ids : [ids];
        calls.push(`remove ${list.join(',')}`);
        for (const id of list) {
          const f = find(id);
          f.list.splice(f.i, 1);
        }
      },
    },
    windows: {
      async create(p) {
        calls.push(`windows.create ${JSON.stringify(p)}`);
        const id = Math.max(...tabs.keys()) + 1;
        tabs.set(id, [tab(nextId++, { windowId: id, url: 'chrome://newtab/', active: true })]);
        windows = [...windows, { id, incognito: false, focused: true }];
        return { id };
      },
      async update(id, p) {
        calls.push(`windows.update ${id} ${JSON.stringify(p)}`);
        return {};
      },
    },
  };

  const local = new Map<string, unknown>();
  if (opts.layouts) {
    local.set(LAYOUTS_KEY, { v: 1, layouts: opts.layouts, bindings: opts.bindings ?? [] });
  }
  if (opts.saved) local.set(LAYOUTS_KEY, structuredClone(opts.saved));
  const area = (data: Map<string, unknown>) => ({
    async get(key: string) {
      return data.has(key) ? { [key]: structuredClone(data.get(key)) } : {};
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    },
  });
  const localArea = area(local);
  const writes = vi.spyOn(localArea, 'set');
  if (opts.failRead) vi.spyOn(localArea, 'get').mockRejectedValue(new Error('read failed'));
  let creates = 0;
  const pinDeps: PinManagerDeps = {
    store,
    ready: Promise.resolve(),
    tabsApi: {
      move: async (id, p) => {
        const { w } = find(id);
        await api.tabs.move(id, { windowId: w, index: p.index });
      },
      create: async (p) => {
        creates++;
        calls.push(`create ${p.url}`);
        const id = nextId++;
        const w = p.windowId as number;
        if (p.active) for (const x of tabs.get(w) ?? []) x.active = false;
        place(
          w,
          tab(id, { url: p.url, title: `New ${id}`, pinned: !!p.pinned, active: !!p.active }),
          -1,
        );
        return { id };
      },
      update: (id, p) => api.tabs.update(id, p as never),
      discard: (id) => api.tabs.discard(id),
      remove: (ids) => api.tabs.remove(ids),
    },
    storage: { local: localArea, session: area(new Map([[ALIVE_KEY, opts.alive ?? true]])) },
    windows: () => windows,
    broadcast: () => {},
    notice: () => {},
  };
  const pins = new PinManager(pinDeps);
  const deps: CommandDeps = {
    windows: (_scope, windowId) => [store.snapshot(windowId)],
    tab: (id) => store.get(id),
    restoreDiscarded: async () => false,
    newTabUrl: async () => '',
    chrome: api,
  };

  /** Delivers everything Chrome did since the last flush to the store and the manager. */
  const flush = async () => {
    const cs = new ChangeSet();
    for (const w of tabs.keys()) cs.resync.add(w);
    store.apply(cs, new Map([...tabs].map(([w, l]) => [w, l.map((t) => ({ ...t }))])));
    await pins.afterFlush([...tabs.keys()]);
    await vi.advanceTimersByTimeAsync(100);
  };
  const run = async (msg: PinMessage) => {
    const text = await runPinCommand(msg, pins, deps, false);
    await vi.advanceTimersByTimeAsync(10);
    return text;
  };
  const order = (w: number) => (tabs.get(w) ?? []).map((t) => t.id);
  return {
    pins,
    deps,
    store,
    tabs,
    calls,
    flush,
    setWindows: (next: WindowInfo[]) => {
      windows = next;
    },
    run,
    order,
    local,
    writes,
    creates: () => creates,
  };
}

/** The item with this id, if the layout has one. */
const itemIn = (l: WindowLayout, id: string) => findNode(l, id)?.node as PinItem | undefined;

/** Item ids and tab ids of a window's layout, flattened. */
const items = (l: WindowLayout) => flattenItems(l).map((i) => [i.id, i.tabId]);

describe('Firefox setup recovery', () => {
  const savedSetups = (count = MAX_SETUPS) =>
    Array.from({ length: count }, (_, n) => layout(100 + n, { name: `Setup ${n}` }));
  const source = (n: number, id: string) =>
    layout(n, {
      lastUsed: 10_000 + n,
      pinned: [item(id, `https://recovery.test/${n}`, n + 10)],
    });
  const storage = (s: ReturnType<typeof sim>) => parseLayoutStore(s.local.get(LAYOUTS_KEY));
  const recoveries = (s: ReturnType<typeof sim>) =>
    s.pins.setupMessage().recovery?.map((l) => l.id) ?? [];
  const close = (s: ReturnType<typeof sim>, n = 1, id = IT('a')) =>
    s.run({
      type: 'pinRemove',
      windowId: n,
      itemId: id,
      mode: 'close',
    });
  const restart = (saved: LayoutStore, alive: boolean, tabs = [tab(30)]) =>
    sim({
      saved,
      alive,
      windows: { 3: tabs },
    });
  const original = (count = MAX_SETUPS, second = false) => {
    const windows: Record<number, TabInfo[]> = {
      1: [pinned(11, 1, 'https://recovery.test/1')],
      3: [tab(30)],
    };
    if (second) windows[2] = [pinned(12, 2, 'https://recovery.test/2')];
    return sim({
      windows,
      layouts: [source(1, IT('a')), ...(second ? [source(2, IT('b'))] : []), ...savedSetups(count)],
      bindings: [
        { windowId: 1, layoutId: ID(1) },
        ...(second ? [{ windowId: 2, layoutId: ID(2) }] : []),
      ],
    });
  };

  async function holdRemove(s: ReturnType<typeof sim>) {
    await s.flush();
    const remove = s.deps.chrome.tabs.remove;
    return vi.spyOn(s.deps.chrome.tabs, 'remove').mockImplementation(async (ids) => {
      await remove(ids);
      const w = Number(Array.isArray(ids) ? ids[0] : ids) - 10;
      s.pins.onWindowClosing(w);
      s.pins.onWindowRemoved(w);
      await new Promise<void>(() => {});
    });
  }

  it.each([true, false])(
    'keeps all 50 and offers the interrupted setup after restart (ALIVE=%s)',
    async (alive) => {
      const s = original();
      const remove = await holdRemove(s);
      void close(s);
      await vi.advanceTimersByTimeAsync(300);
      expect(remove).toHaveBeenCalledOnce();
      const saved = storage(s);
      const next = restart(saved, alive);
      await next.flush();
      expect(next.pins.setups()).toHaveLength(MAX_SETUPS);
      expect(next.pins.setups().map((l) => l.id)).toContain(ID(100));
      expect(recoveries(next)).toEqual([ID(1)]);
      expect(saved.closeRecovery?.pending).toEqual([
        { windowId: 1, layoutId: ID(1), pins: [{ tabId: 11, itemId: IT('a') }] },
      ]);
      expect((await s.pins.backupLayouts()).map((l) => l.id)).not.toContain(ID(1));
      expect(s.pins.syncWorkspaces().map((l) => l.id)).not.toContain(ID(1));
      await vi.advanceTimersByTimeAsync(300);
      const settled = storage(next);
      expect(settled.closeRecovery?.pending).toEqual([]);
      expect(settled.closeRecovery?.layouts[0]?.pinned).toEqual([
        expect.objectContaining({ id: IT('a'), tabId: null }),
      ]);
      const wokeAgain = restart(settled, !alive);
      await wokeAgain.flush();
      expect(recoveries(wokeAgain)).toEqual([ID(1)]);
    },
  );

  it.each([true, false])(
    'admits the interrupted layout when room remains (ALIVE=%s)',
    async (alive) => {
      const s = original(MAX_SETUPS - 1);
      await holdRemove(s);
      void close(s);
      await vi.advanceTimersByTimeAsync(300);
      const next = restart(storage(s), alive);
      await next.flush();
      expect(next.pins.setups()).toHaveLength(MAX_SETUPS);
      expect(next.pins.setups().map((l) => l.id)).toContain(ID(1));
      expect(recoveries(next)).toEqual([]);
    },
  );

  it.each([true, false])(
    'makes an ordinary missed window close count toward the cap (ALIVE=%s)',
    async (alive) => {
      const s = original(MAX_SETUPS - 1, true);
      await holdRemove(s);
      void close(s);
      await vi.advanceTimersByTimeAsync(300);
      const next = restart(storage(s), alive);
      await next.flush();
      expect(next.pins.setups()).toHaveLength(MAX_SETUPS);
      expect(next.pins.setups().map((l) => l.id)).toContain(ID(2));
      expect(next.pins.setups().map((l) => l.id)).toContain(ID(100));
      expect(recoveries(next)).toEqual([ID(1)]);
      const ordinary = original();
      const missed = restart(storage(ordinary), alive);
      await missed.flush();
      expect(missed.pins.setups().map((l) => l.id)).toContain(ID(1));
      expect(missed.pins.setups().map((l) => l.id)).not.toContain(ID(100));
      expect(recoveries(missed)).toEqual([]);
    },
  );

  it('journals only the saved pin whose native request has actually started', async () => {
    const s = original(MAX_SETUPS, true);
    await s.flush();
    browserTabs.get.mockImplementation((id: number) => s.deps.chrome.tabs.get(id));
    browserTabs.query.mockImplementation(s.deps.chrome.tabs.query);
    browserTabs.update.mockImplementation(s.deps.chrome.tabs.update);
    browserTabs.remove.mockImplementation(() => new Promise<void>(() => {}));
    void s.run({ type: 'pinCloseSelection', tabIds: [11, 12] });
    await vi.advanceTimersByTimeAsync(300);
    expect(browserTabs.remove).toHaveBeenCalledWith(11);
    expect(storage(s).closeRecovery?.pending.map((p) => p.layoutId)).toEqual([ID(1)]);
    const next = restart(storage(s), true);
    await next.flush();
    expect(recoveries(next)).toEqual([ID(1)]);
    expect(next.pins.setups().map((l) => l.id)).toContain(ID(2));
    expect(next.pins.setups().map((l) => l.id)).not.toContain(ID(100));
    vi.clearAllMocks();
  });

  it('keeps the original pending close when restoring a backup fills the last slot', async () => {
    const s = original(MAX_SETUPS - 1);
    await s.flush();
    vi.spyOn(s.deps.chrome.tabs, 'remove').mockImplementation(() => new Promise<void>(() => {}));
    void close(s);
    await vi.advanceTimersByTimeAsync(300);
    await s.pins.restoreBackupLayouts([
      layout(500, {
        name: 'Restored',
        essentials: [item(IT('b'), 'https://recovery.test/1')],
      }),
    ]);
    expect(s.pins.layoutOf(1).id).toBe(ID(1));
    expect(storage(s).closeRecovery?.pending[0]?.layoutId).toBe(ID(1));
    const next = restart(storage(s), true);
    await next.flush();
    expect(recoveries(next)).toEqual([ID(1)]);
    expect(next.pins.setups()).toHaveLength(MAX_SETUPS);
    expect(next.pins.setups().map((l) => l.name)).toContain('Restored');
  });

  it('requires a free slot, keeps local entries on restore, and ignores stale or private actions', async () => {
    const s = original(MAX_SETUPS, true);
    await holdRemove(s);
    void close(s);
    void close(s, 2, IT('b'));
    await vi.advanceTimersByTimeAsync(300);
    const next = restart(storage(s), true);
    await next.flush();
    expect(recoveries(next)).toEqual([ID(2), ID(1)]);
    expect(next.pins.setupMessage(false).recovery).toBeUndefined();
    const recover = { type: 'setupRecover', setupId: ID(1) } as const;
    const discard = { type: 'setupDiscardRecovery', setupId: ID(2) } as const;
    await expect(next.run(recover)).rejects.toThrow('free a slot');
    await runPinCommand(discard, next.pins, next.deps, true);
    expect(recoveries(next)).toEqual([ID(2), ID(1)]);
    await next.run({ type: 'setupDelete', setupId: ID(100) });
    await next.run({ type: 'setupDelete', setupId: ID(101) });
    for (const msg of [recover, discard]) {
      next.writes.mockRejectedValueOnce(new Error('disk failed'));
      await expect(next.run(msg)).rejects.toThrow('Could not save the change');
      expect(recoveries(next)).toEqual([ID(2), ID(1)]);
    }
    await Promise.all([next.run(recover), next.run(recover)]);
    expect(next.pins.setups().filter((l) => l.id === ID(1))).toHaveLength(1);
    expect(recoveries(next)).toEqual([ID(2)]);
    expect((await next.pins.backupLayouts()).map((l) => l.id)).toContain(ID(1));
    expect((await next.pins.backupLayouts()).map((l) => l.id)).not.toContain(ID(2));
    expect(next.pins.syncWorkspaces().map((l) => l.id)).toContain(ID(1));
    expect(next.pins.syncWorkspaces().map((l) => l.id)).not.toContain(ID(2));
    await next.pins.restoreBackupLayouts([layout(500, { name: 'Restored' })]);
    const afterImport = restart(storage(next), true);
    await afterImport.flush();
    expect(recoveries(afterImport)).toEqual([ID(2)]);
    expect(afterImport.pins.setups().map((l) => l.name)).toContain('Restored');
    expect(afterImport.pins.setups().map((l) => l.id)).toContain(ID(1));
    await Promise.all([afterImport.run(discard), afterImport.run(discard)]);
    expect(recoveries(afterImport)).toEqual([]);
    expect(storage(afterImport).closeRecovery?.layouts ?? []).toEqual([]);
    expect(afterImport.pins.setups().map((l) => l.id)).toContain(ID(1));
  });

  it.each([false, true])(
    'refuses Recover while startup windows are missing and capacity is uncertain (ALIVE=%s)',
    async (alive) => {
      const regular = [
        layout(1, { name: 'Was open', lastUsed: 10_000 }),
        ...savedSetups(MAX_SETUPS - 1),
      ];
      const s = sim({
        alive,
        windows: { 3: [tab(30)] },
        windowList: [],
        saved: {
          v: 1,
          layouts: regular,
          bindings: [{ windowId: 1, layoutId: ID(1) }],
          closeRecovery: {
            v: 1,
            pending: [],
            layouts: [layout(2, { name: 'Recover me' }), layout(4, { name: 'Discard me' })],
          },
        },
      });
      await s.pins.loaded;
      expect(s.pins.setups()).toHaveLength(MAX_SETUPS - 1);
      await s.run({ type: 'setupRecover', setupId: ID(9) });
      expect(s.writes).not.toHaveBeenCalled();

      const recover = { type: 'setupRecover', setupId: ID(2) } as const;
      const [outcome] = await Promise.allSettled([s.run(recover)]);
      await s.run({ type: 'setupDiscardRecovery', setupId: ID(4) });
      s.setWindows([{ id: 3, incognito: false, focused: true }]);
      await s.flush();
      await vi.advanceTimersByTimeAsync(300);

      const originalIds = regular.map((l) => l.id);
      expect(s.pins.setups()).toHaveLength(MAX_SETUPS);
      expect(s.pins.setups().map((l) => l.id)).toEqual(expect.arrayContaining(originalIds));
      expect(storage(s).layouts.map((l) => l.id)).toEqual(expect.arrayContaining(originalIds));
      expect(recoveries(s)).toEqual([ID(2)]);
      expect(storage(s).closeRecovery?.layouts.map((l) => l.id)).toEqual([ID(2)]);
      expect(outcome).toMatchObject({
        status: 'rejected',
        reason: { message: expect.stringContaining('still loading') },
      });

      await s.run({ type: 'setupDelete', setupId: ID(100) });
      await s.run(recover);
      expect(s.pins.setups()).toHaveLength(MAX_SETUPS);
      expect(s.pins.setups().map((l) => l.id)).toContain(ID(2));
      expect(recoveries(s)).toEqual([]);
    },
  );

  it.each([true, false])(
    'reconciles a live source and rejects reused IDs on cold restart (ALIVE=%s)',
    async (alive) => {
      const s = original();
      await s.flush();
      vi.spyOn(s.deps.chrome.tabs, 'remove').mockImplementation(() => new Promise<void>(() => {}));
      void close(s);
      await vi.advanceTimersByTimeAsync(300);
      const saved = storage(s);
      const next = sim({
        saved,
        alive,
        windows: {
          [alive ? 1 : 8]: [pinned(alive ? 11 : 81, alive ? 1 : 8, 'https://recovery.test/1')],
          3: [tab(30)],
        },
      });
      await next.flush();
      expect(next.pins.layoutOf(alive ? 1 : 8).id).toBe(ID(1));
      expect(recoveries(next)).toEqual([]);
      expect(next.pins.setups().map((l) => l.id)).not.toContain(ID(1));
      await vi.advanceTimersByTimeAsync(300);
      const targetWindow = alive ? 1 : 8;
      const targetTab = alive ? 11 : 81;
      const woken = storage(next);
      expect(woken.closeRecovery?.pending).toEqual([
        { layoutId: ID(1), windowId: targetWindow, pins: [{ tabId: targetTab, itemId: IT('a') }] },
      ]);
      const again = sim({
        saved: woken,
        alive: true,
        windows: {
          [targetWindow]: [pinned(targetTab, targetWindow, 'https://recovery.test/1')],
          3: [tab(30)],
        },
      });
      await again.flush();
      expect(recoveries(again)).toEqual([]);
      again.pins.onWindowClosing(targetWindow);
      again.pins.onWindowRemoved(targetWindow);
      await again.flush();
      await vi.advanceTimersByTimeAsync(300);
      expect(again.pins.setups().map((l) => l.id)).toContain(ID(100));
      expect(recoveries(again)).toEqual([ID(1)]);
      expect(storage(again).closeRecovery?.pending).toEqual([]);
      if (!alive) {
        const reused = sim({
          saved,
          alive,
          windows: {
            1: [pinned(11, 1, 'https://recovery.test/unrelated')],
            3: [tab(30)],
          },
        });
        await reused.flush();
        expect(reused.pins.layoutOf(1).id).not.toBe(ID(1));
        expect(recoveries(reused)).toEqual([ID(1)]);
      }
    },
  );

  it('does not issue a normal Firefox close when the durable snapshot cannot be saved', async () => {
    const s = original();
    await s.flush();
    const remove = vi.spyOn(s.deps.chrome.tabs, 'remove');
    s.writes.mockRejectedValueOnce(new Error('disk failed'));
    await expect(close(s)).rejects.toThrow('Could not save Firefox close recovery');
    expect(remove).not.toHaveBeenCalled();
    expect(storage(s).closeRecovery).toBeUndefined();
    await close(s);
    expect(remove).toHaveBeenCalledOnce();
    expect(storage(s).closeRecovery).toBeUndefined();
    expect(storage(s).layouts.find((l) => l.id === ID(1))?.pinned ?? []).toEqual([]);
  });

  it('preserves the prior snapshot when reading it fails', async () => {
    const saved = storage(original());
    const s = sim({
      saved,
      failRead: true,
      windows: { 1: [pinned(11, 1, 'https://recovery.test/1')] },
    });
    await s.flush();
    const id = flattenItems(s.pins.layoutOf(1))[0]?.id as string;
    const remove = vi.spyOn(s.deps.chrome.tabs, 'remove');
    await expect(close(s, 1, id)).rejects.toThrow('Could not save Firefox close recovery');
    expect(remove).not.toHaveBeenCalled();
    expect(s.writes).not.toHaveBeenCalled();
    expect(storage(s)).toEqual(saved);
  });

  it('keeps private close intents and layouts off disk and out of portable data', async () => {
    const t = pinned(11, 1, 'https://private.test/', { incognito: true });
    const s = sim({ windows: { 1: [t], 3: [tab(30)] }, incognito: [1], layouts: savedSetups() });
    await s.flush();
    const id = flattenItems(s.pins.layoutOf(1))[0]?.id as string;
    const remove = vi
      .spyOn(s.deps.chrome.tabs, 'remove')
      .mockImplementation(() => new Promise<void>(() => {}));
    void close(s, 1, id);
    await vi.advanceTimersByTimeAsync(300);
    expect(remove).toHaveBeenCalledOnce();
    expect(storage(s).closeRecovery).toBeUndefined();
    expect(JSON.stringify(s.local.get(LAYOUTS_KEY))).not.toContain('private.test');
    expect(JSON.stringify(await s.pins.backupLayouts())).not.toContain('private.test');
    expect(JSON.stringify(s.pins.syncWorkspaces())).not.toContain('private.test');
    expect(recoveries(s)).toEqual([]);
  });
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('clearTabs', () => {
  it('closes unpinned tabs including grouped ones, keeping the active tab, pinned tabs and Essentials', async () => {
    const s = sim({
      windows: {
        1: [
          pinned(1, 1, 'https://ess.com/'),
          pinned(2, 1, 'https://pin.com/'),
          tab(3, { active: true }),
          tab(4, { groupId: 7 }),
          tab(5),
        ],
      },
      layouts: [
        layout(1, {
          essentials: [item(IT('a'), 'https://ess.com/', 1)],
          pinned: [item(IT('b'), 'https://pin.com/', 2)],
        }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();

    expect(await s.run({ type: 'clearTabs', windowId: 1 })).toBe(
      'Closed 2 tabs · restore them from Recently closed',
    );
    expect(s.order(1)).toEqual([1, 2, 3]);
    await s.flush();
    expect(items(s.pins.layoutOf(1))).toEqual([
      [IT('a'), 1],
      [IT('b'), 2],
    ]);
  });

  it('uses the singular for one tab and says when there is nothing to clear', async () => {
    const s = sim({ windows: { 1: [tab(3, { active: true }), tab(4)] } });
    await s.flush();
    expect(await s.run({ type: 'clearTabs', windowId: 1 })).toBe(
      'Closed 1 tab · restore it from Recently closed',
    );
    expect(await s.run({ type: 'clearTabs', windowId: 1 })).toBe('Nothing to clear');
  });
});

describe('pinOpen', () => {
  const dormant = () =>
    sim({
      windows: {
        1: [
          pinned(1, 1, 'https://a.com/'),
          pinned(2, 1, 'https://c.com/'),
          tab(3, { active: true }),
        ],
      },
      layouts: [
        layout(1, {
          essentials: [
            item(IT('a'), 'https://a.com/', 1),
            item(IT('b'), 'https://b.com/'),
            item(IT('c'), 'https://c.com/', 2),
          ],
        }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });

  it('creates exactly one tab when sent twice in a row for a dormant item (Review Focus 4)', async () => {
    const s = dormant();
    await s.flush();
    const msg = { type: 'pinOpen', windowId: 1, itemId: IT('b') } as const;
    await Promise.all([runPinCommand(msg, s.pins, s.deps), runPinCommand(msg, s.pins, s.deps)]);
    await vi.advanceTimersByTimeAsync(10);
    expect(s.creates()).toBe(1);

    await s.flush();
    await s.flush();
    const l = s.pins.layoutOf(1);
    expect(flattenItems(l).map((i) => i.id)).toEqual([IT('a'), IT('b'), IT('c')]);
    const b = itemIn(l, IT('b')) as PinItem;
    expect(b.tabId).toBe(900);
    // Moved into place in Chrome: between a and c.
    expect(s.order(1)).toEqual([1, 900, 2, 3]);
  });

  it('keeps the new tab bound while the store has not seen it yet', async () => {
    const s = dormant();
    await s.flush();
    await s.run({ type: 'pinOpen', windowId: 1, itemId: IT('b') });
    // A flush of events from before the create: the store has no tab 900 yet.
    await s.pins.afterFlush([1]);
    expect(itemIn(s.pins.layoutOf(1), IT('b'))?.tabId).toBe(900);
    await s.flush();
    await s.flush();
    expect(flattenItems(s.pins.layoutOf(1))).toHaveLength(3);
    expect(s.order(1)).toEqual([1, 900, 2, 3]);
  });

  it('activates a live item and focuses its window', async () => {
    const s = dormant();
    await s.flush();
    await s.run({ type: 'pinOpen', windowId: 1, itemId: IT('c') });
    expect(s.calls).toEqual(['update 2 {"active":true}', 'windows.update 1 {"focused":true}']);
    expect(s.creates()).toBe(0);
  });
});

describe('pinClose', () => {
  it('on the active essential, activates the next live tab first, then discards', async () => {
    const s = sim({
      windows: {
        1: [
          pinned(1, 1, 'https://a.com/', { active: true }),
          pinned(2, 1, 'https://b.com/'),
          tab(3),
        ],
      },
      layouts: [
        layout(1, {
          essentials: [item(IT('a'), 'https://a.com/', 1), item(IT('b'), 'https://b.com/', 2)],
        }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();
    await s.run({ type: 'pinClose', windowId: 1, itemIds: [IT('a')] });
    expect(s.calls).toEqual(['update 2 {"active":true}', 'discard 1']);
    await s.flush();
    // The tile stays, still bound to its (discarded) tab.
    expect(items(s.pins.layoutOf(1))).toEqual([
      [IT('a'), 1],
      [IT('b'), 2],
    ]);
  });

  it('discards a live non-active item and ignores dormant ones', async () => {
    const s = sim({
      windows: { 1: [pinned(1, 1, 'https://a.com/'), tab(3, { active: true })] },
      layouts: [
        layout(1, {
          pinned: [item(IT('a'), 'https://a.com/', 1), item(IT('b'), 'https://b.com/')],
        }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();
    await s.run({ type: 'pinClose', windowId: 1, itemIds: [IT('a'), IT('b')] });
    expect(s.calls).toEqual(['discard 1']);
  });
});

describe('pinCloseSelection', () => {
  it.each(['saved', 'ordinary'])(
    'keeps a pin closed independently after Stay while a later %s prompt is open',
    async (prompt) => {
      const s = sim({
        windows: {
          1: [
            pinned(2, 1, 'https://b.com/'),
            pinned(6, 1, 'https://f.com/'),
            tab(7),
            tab(8),
            tab(9, { active: true }),
          ],
        },
        layouts: [
          layout(1, {
            pinned: [item(IT('b'), 'https://b.com/', 2), item(IT('f'), 'https://f.com/', 6)],
          }),
        ],
        bindings: [{ windowId: 1, layoutId: ID(1) }],
      });
      await s.flush();
      browserTabs.get.mockReset().mockImplementation(s.deps.chrome.tabs.get);
      browserTabs.query.mockReset().mockImplementation(s.deps.chrome.tabs.query);
      const later = async () => {
        // Stay on tab 2, then close it independently during another tab's native prompt.
        await s.deps.chrome.tabs.remove([2]);
        await s.flush();
      };
      browserTabs.remove.mockReset().mockImplementation(async (ids: number | number[]) => {
        const list = Array.isArray(ids) ? ids : [ids];
        if (list.includes(prompt === 'saved' ? 6 : 7)) await later();
        await s.deps.chrome.tabs.remove(list.filter((id) => id !== 2));
      });

      await runPinCommand(
        { type: 'pinCloseSelection', tabIds: [2, 6, 7, 8] },
        s.pins,
        s.deps,
        false,
      );
      await s.flush();

      expect(items(s.pins.layoutOf(1))).toEqual([[IT('b'), null]]);
      expect(s.order(1)).toEqual([9]);
      expect(browserTabs.remove.mock.calls).toEqual([[2], [6], [[7, 8]]]);
    },
  );

  it('keeps bulk survivors and reconciles an ambiguous Chromium removal while native close is pending', async () => {
    const s = sim({
      windows: {
        1: [pinned(2, 1, 'https://b.com/'), pinned(6, 1, 'https://f.com/'), tab(7)],
        2: [tab(8, { active: true })],
      },
      layouts: [
        layout(1, {
          pinned: [item(IT('b'), 'https://b.com/home', 2), item(IT('f'), 'https://f.com/home', 6)],
        }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();
    browserTabs.get.mockReset().mockImplementation(async (id: number) => {
      const found = s.tabs.get(1)?.find((t) => t.id === id);
      if (!found) throw new Error(`No tab with id: ${id}.`);
      return { ...found };
    });
    browserTabs.query.mockImplementationOnce(async (q) => {
      await s.deps.chrome.tabs.move(2, { windowId: 2, index: -1 });
      await s.flush();
      return s.deps.chrome.tabs.query(q);
    });
    browserTabs.update.mockImplementation(s.deps.chrome.tabs.update);
    browserTabs.remove.mockReset().mockImplementation(() => new Promise(() => {}));
    platform.firefox = false;
    try {
      void runPinCommand({ type: 'pinCloseSelection', tabIds: [2, 6] }, s.pins, s.deps, false);
      await vi.advanceTimersByTimeAsync(200);
    } finally {
      platform.firefox = true;
    }
    expect(browserTabs.remove).toHaveBeenCalledWith([2, 6]);
    expect(itemIn(s.pins.layoutOf(2), IT('b'))?.tabId).toBe(2);

    void s.run({ type: 'renameWindow', windowId: 1, name: 'Still editable' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.pins.layoutOf(1).name).toBe('Still editable');
    await s.deps.chrome.tabs.remove([2]);
    await s.flush();
    expect(itemIn(s.pins.layoutOf(2), IT('b'))?.tabId).toBeNull();
    expect(s.pins.layoutOf(1).pinned).toEqual([
      { ...item(IT('f'), 'https://f.com/home', 6), lastUrl: 'https://f.com/', title: 'T6' },
    ]);
  });

  it.each(['first rejection', 'later rejection', 'missing first tab', 'Stay on first tab'])(
    'removes only confirmed selected rows with %s, preserving the MRU handoff',
    async (scenario) => {
      const s = sim({
        windows: {
          1: [
            pinned(2, 1, 'https://b.com/current', { active: true, lastAccessed: 100 }),
            pinned(6, 1, 'https://f.com/current', { lastAccessed: 90 }),
            tab(7, { lastAccessed: 80 }),
            tab(8, { lastAccessed: 20 }),
            tab(9, { lastAccessed: 30 }),
            tab(10, { lastAccessed: 50, discarded: true }),
          ],
          2: [pinned(11, 2, 'https://private.com/', { incognito: true })],
        },
        incognito: [2],
        layouts: [
          layout(1, {
            pinned: [
              {
                kind: 'folder',
                id: FO('x'),
                name: 'X',
                icon: 'folder',
                collapsed: false,
                children: [
                  item(IT('b'), 'https://b.com/home', 2),
                  item(IT('f'), 'https://f.com/home', 6),
                ],
              },
              item(IT('c'), 'https://c.com/'),
            ],
          }),
        ],
        bindings: [{ windowId: 1, layoutId: ID(1) }],
      });
      await s.flush();
      const privateLayout = s.pins.layoutOf(2);
      const before = s.pins.layoutOf(1).pinned;
      const folder = before[0];
      if (folder?.kind !== 'folder') throw new Error('Missing fixture folder');
      const err = new Error('Tabs cannot be edited right now');
      const missing = scenario === 'missing first tab';
      const stay = scenario === 'Stay on first tab';
      const resolved = missing || stay;
      browserTabs.get.mockReset().mockImplementation(async (id: number) => {
        const found = [...s.tabs.values()].flat().find((t) => t.id === id);
        if (!found) throw new Error(`No tab with id: ${id}.`);
        return { ...found };
      });
      browserTabs.query.mockImplementation(s.deps.chrome.tabs.query);
      browserTabs.update.mockReset().mockImplementation(s.deps.chrome.tabs.update);
      browserTabs.remove.mockReset().mockImplementation(async (ids: number | number[]) => {
        if ((ids === 2 && scenario === 'first rejection') || (ids === 6 && !resolved)) {
          throw err;
        }
        if (ids === 2 && stay) return;
        await s.deps.chrome.tabs.remove(Array.isArray(ids) ? ids : [ids]);
        if (ids === 2 && missing) throw new Error('Invalid tab ID: 2');
      });

      const run = runPinCommand(
        { type: 'pinCloseSelection', tabIds: [2, 6, 7] },
        s.pins,
        s.deps,
        false,
      );
      if (resolved) await expect(run).resolves.toBeNull();
      else await expect(run).rejects.toBe(err);
      await s.flush();

      expect(browserTabs.update.mock.calls).toEqual([[9, { active: true }]]);
      expect(browserTabs.update.mock.invocationCallOrder[0]).toBeLessThan(
        browserTabs.remove.mock.invocationCallOrder[0] ?? 0,
      );
      const first = folder.children[0] as PinItem;
      const live = s.order(1);
      expect(live.includes(2)).toBe(stay || scenario === 'first rejection');
      expect(live.includes(6)).toBe(!resolved);
      expect(live.includes(7)).toBe(!resolved);
      expect(s.pins.layoutOf(1).pinned).toEqual([
        {
          ...folder,
          children: [
            ...(missing ? [{ ...first, tabId: null }] : live.includes(2) ? [first] : []),
            ...(resolved ? [] : folder.children.slice(1)),
          ],
        },
        ...before.slice(1),
      ]);
      expect(s.pins.layoutOf(2)).toBe(privateLayout);
    },
  );
});

describe('pinRemove', () => {
  const two = () =>
    sim({
      windows: {
        1: [
          pinned(1, 1, 'https://a.com/'),
          pinned(2, 1, 'https://b.com/'),
          tab(3, { active: true }),
        ],
        2: [tab(4, { active: true })],
        3: [pinned(5, 3, 'https://private.com/', { incognito: true })],
      },
      incognito: [3],
      layouts: [
        layout(1, {
          essentials: [item(IT('a'), 'https://a.com/', 1)],
          pinned: [
            {
              kind: 'folder',
              id: FO('x'),
              name: 'X',
              icon: 'folder',
              collapsed: false,
              children: [item(IT('b'), 'https://b.com/home', 2)],
            },
            item(IT('c'), 'https://c.com/'),
          ],
        }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });

  it('unpin turns the tab into a normal tab at the start of the unpinned area', async () => {
    const s = two();
    await s.flush();
    await s.run({ type: 'pinRemove', windowId: 1, itemId: IT('a'), mode: 'unpin' });
    expect(s.calls).toContain('update 1 {"pinned":false}');
    await s.flush();
    expect(items(s.pins.layoutOf(1))).toEqual([
      [IT('b'), 2],
      [IT('c'), null],
    ]);
    expect(s.order(1)).toEqual([2, 1, 3]);
  });

  it('unpin on a dormant item just removes it', async () => {
    const s = two();
    await s.flush();
    await s.run({ type: 'pinRemove', windowId: 1, itemId: IT('c'), mode: 'unpin' });
    expect(s.calls).toEqual([]);
    expect(items(s.pins.layoutOf(1)).map(([id]) => id)).toEqual([IT('a'), IT('b')]);
  });

  it.each([true, false])(
    'ignores a stale close command on a now dormant row (Firefox %s)',
    async (firefox) => {
      platform.firefox = firefox;
      try {
        const s = two();
        await s.flush();
        await s.deps.chrome.tabs.remove([2]);
        await s.flush();
        const row = itemIn(s.pins.layoutOf(1), IT('b'));
        expect(row?.tabId).toBeNull();
        s.calls.length = 0;

        await s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' });

        expect(itemIn(s.pins.layoutOf(1), IT('b'))).toEqual(row);
        expect(s.calls).toEqual([]);
      } finally {
        platform.firefox = true;
      }
    },
  );

  it('close removes the item and closes its tab, leaving no dormant tile', async () => {
    const s = two();
    await s.flush();
    await s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' });
    expect(s.calls).toContain('remove 2');
    await s.flush();
    expect(items(s.pins.layoutOf(1))).toEqual([
      [IT('a'), 1],
      [IT('c'), null],
    ]);
  });

  it('removes the last closed pin from its saved setup when the window closes first', async () => {
    const s = sim({
      windows: { 1: [pinned(2, 1, 'https://b.com/')], 2: [tab(3, { active: true })] },
      layouts: [
        layout(1, {
          name: 'Work',
          pinned: [item(IT('b'), 'https://b.com/', 2), item(IT('c'), 'https://c.com/')],
        }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();
    const remove = s.deps.chrome.tabs.remove;
    vi.spyOn(s.deps.chrome.tabs, 'remove').mockImplementationOnce(async (ids) => {
      await remove(ids);
      s.pins.onWindowClosing(1);
      s.pins.onWindowRemoved(1);
    });

    await s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' });

    expect(s.pins.setups()).toMatchObject([{ id: ID(1), name: 'Work', itemCount: 1 }]);
    const saved = (await s.pins.backupLayouts()).find((l) => l.id === ID(1));
    expect(saved?.pinned).toEqual([item(IT('c'), 'https://c.com/')]);
  });

  it.each(['confirmed', 'missing', 'named', 'unrelated', 'Chromium'])(
    'applies setup eviction only when the closed layout is worth keeping (%s)',
    async (scenario) => {
      platform.firefox = scenario !== 'Chromium';
      try {
        const saved = Array.from({ length: MAX_SETUPS }, (_, n) =>
          layout(100 + n, { name: `S${n}` }),
        );
        const s = sim({
          windows: { 1: [pinned(2, 1, 'https://b.com/')], 2: [tab(3)], 3: [tab(4)] },
          layouts: [
            layout(1, {
              name: scenario === 'named' ? 'Named' : null,
              pinned: [item(IT('b'), 'https://b.com/', 2)],
              lastUsed: 10_000,
            }),
            layout(2, { name: 'Other', lastUsed: 10_001 }),
            ...saved,
          ],
          bindings: [
            { windowId: 1, layoutId: ID(1) },
            { windowId: 2, layoutId: ID(2) },
          ],
        });
        await s.flush();
        const remove = s.deps.chrome.tabs.remove;
        let finish!: () => void;
        const canFinish = new Promise<void>((resolve) => {
          finish = resolve;
        });
        vi.spyOn(s.deps.chrome.tabs, 'remove').mockImplementationOnce(async (ids) => {
          await remove(ids);
          s.pins.onWindowClosing(1);
          s.pins.onWindowRemoved(1);
          await canFinish;
          if (scenario === 'missing') throw new Error('No tab with id: 2.');
        });

        const close = s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' });
        await vi.advanceTimersByTimeAsync(300);
        const immediate = scenario === 'named' || scenario === 'Chromium';
        const pending = s.pins.setups();
        const persisted = parseLayoutStore(s.local.get(LAYOUTS_KEY));
        if (scenario === 'unrelated') {
          await remove([3]);
          s.pins.onWindowClosing(2);
          s.pins.onWindowRemoved(2);
          await vi.advanceTimersByTimeAsync(300);
        }
        const during = s.pins.setups();
        finish();
        await close;
        await vi.advanceTimersByTimeAsync(300);
        const final = s.pins.setups();

        expect(pending).toHaveLength(MAX_SETUPS);
        expect(pending.some((l) => l.id === ID(1))).toBe(immediate);
        expect(persisted.layouts.some((l) => l.id === ID(100))).toBe(!immediate);
        expect(persisted.layouts.some((l) => l.id === ID(1))).toBe(true);
        expect(persisted.bindings.some((b) => b.windowId === 1)).toBe(!immediate);
        if (scenario === 'unrelated') {
          expect(during.some((l) => l.id === ID(100))).toBe(false);
          expect(during.some((l) => l.id === ID(101))).toBe(true);
          expect(during.some((l) => l.id === ID(2))).toBe(true);
        }
        expect(final).toHaveLength(MAX_SETUPS);
        expect(final.some((l) => l.id === ID(100))).toBe(scenario === 'confirmed');
        expect(final.find((l) => l.id === ID(1))?.itemCount).toBe(
          scenario === 'named'
            ? 0
            : scenario === 'missing' || scenario === 'Chromium'
              ? 1
              : undefined,
        );
        const stored = parseLayoutStore(s.local.get(LAYOUTS_KEY));
        expect(stored.bindings.some((b) => b.windowId === 1)).toBe(false);
        expect(stored.layouts.some((l) => l.id === ID(100))).toBe(scenario === 'confirmed');
      } finally {
        platform.firefox = true;
      }
    },
  );

  it('waits for each pending pin before saving a provisional setup', async () => {
    const saved = Array.from({ length: MAX_SETUPS }, (_, n) => layout(100 + n, { name: `S${n}` }));
    const s = sim({
      windows: {
        1: [pinned(2, 1, 'https://b.com/'), pinned(6, 1, 'https://f.com/')],
        2: [tab(3, { active: true })],
      },
      layouts: [
        layout(1, {
          pinned: [item(IT('b'), 'https://b.com/', 2), item(IT('f'), 'https://f.com/', 6)],
          lastUsed: 10_000,
        }),
        ...saved,
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();
    const native = s.deps.chrome.tabs.remove;
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    vi.spyOn(s.deps.chrome.tabs, 'remove')
      .mockImplementationOnce(async (ids) => {
        await native(ids);
        await first.promise;
      })
      .mockImplementationOnce(async (ids) => {
        await native(ids);
        s.pins.onWindowClosing(1);
        s.pins.onWindowRemoved(1);
        await second.promise;
        throw new Error('Invalid tab ID: 6');
      });
    const a = s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' });
    const b = s.run({ type: 'pinRemove', windowId: 1, itemId: IT('f'), mode: 'close' });
    await vi.advanceTimersByTimeAsync(0);
    const initial = s.pins.setups();
    first.resolve();
    await a;
    const pending = s.pins.setups();
    second.resolve();
    await b;

    expect(pending).toEqual(initial);
    expect(pending.some((l) => l.id === ID(100))).toBe(true);
    expect(s.pins.setups()).toHaveLength(MAX_SETUPS);
    expect(s.pins.setups().some((l) => l.id === ID(100))).toBe(false);
    const stored = await s.pins.backupLayouts();
    expect(stored.find((l) => l.id === ID(1))?.pinned).toEqual([
      { ...item(IT('f'), 'https://f.com/'), title: 'T6' },
    ]);
  });

  it('keeps layout edits and reconcile live while native close never settles', async () => {
    const s = two();
    await s.flush();
    const original = s.pins.layoutOf(1).pinned;
    const remove = vi
      .spyOn(s.deps.chrome.tabs, 'remove')
      .mockImplementationOnce(() => new Promise(() => {}));
    void s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' });
    await vi.advanceTimersByTimeAsync(0);
    expect(remove).toHaveBeenCalledWith([2]);

    void s.run({ type: 'renameWindow', windowId: 1, name: 'Still editable' });
    void s.run({ type: 'renameWindow', windowId: 2, name: 'Other window' });
    s.tabs.get(1)?.push(pinned(6, 1, 'https://new-pin.com/'));
    void s.flush();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(s.pins.layoutOf(1).name).toBe('Still editable');
    expect(s.pins.layoutOf(2).name).toBe('Other window');
    expect(s.pins.layoutOf(1).pinned[0]).toEqual(original[0]);
    expect(items(s.pins.layoutOf(1)).map(([, id]) => id)).toContain(6);
  });

  it('keeps the folder row when native close resolves without closing the tab', async () => {
    const s = two();
    await s.flush();
    const original = s.pins.layoutOf(1).pinned;
    vi.spyOn(s.deps.chrome.tabs, 'remove').mockResolvedValueOnce(undefined);

    await s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' });
    await s.flush();

    expect(s.order(1)).toContain(2);
    expect(s.pins.layoutOf(1).pinned).toEqual(original);
  });

  it('confirms a later explicit close independently of an earlier attempt', async () => {
    const s = two();
    await s.flush();
    const msg = { type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' } as const;
    vi.spyOn(s.deps.chrome.tabs, 'remove').mockImplementationOnce(() => new Promise(() => {}));
    void s.run(msg);
    await vi.advanceTimersByTimeAsync(0);
    await s.run(msg);
    await s.flush();
    expect(itemIn(s.pins.layoutOf(1), IT('b'))).toBeUndefined();
  });

  describe('ambiguous Chromium removal', () => {
    beforeEach(() => {
      platform.firefox = false;
    });
    afterEach(() => {
      platform.firefox = true;
    });

    it.each([0, 30, 60_000])(
      'keeps a dormant row when another close settles the original request after %i ms',
      async (delay) => {
        const s = two();
        await s.flush();
        const row = itemIn(s.pins.layoutOf(1), IT('b'));
        const msg = { type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' } as const;
        let settle!: () => void;
        const remove = s.deps.chrome.tabs.remove;
        const native = vi.spyOn(s.deps.chrome.tabs, 'remove').mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              settle = resolve;
            }),
        );
        const closing = s.run(msg);
        await vi.advanceTimersByTimeAsync(0);
        expect(native).toHaveBeenCalledWith([2]);
        expect(itemIn(s.pins.layoutOf(1), IT('b'))).toEqual(row);
        await s.run({ type: 'renameWindow', windowId: 1, name: 'Still editable' });
        await vi.advanceTimersByTimeAsync(delay);

        await remove([2]);
        settle();
        await closing;
        await s.flush();

        expect(s.pins.layoutOf(1).name).toBe('Still editable');
        expect(itemIn(s.pins.layoutOf(1), IT('b'))).toEqual({ ...row, tabId: null });
      },
    );

    it('keeps the saved setup when a window close settles the original request', async () => {
      const s = two();
      await s.flush();
      await s.run({ type: 'renameWindow', windowId: 1, name: 'Work' });
      const row = itemIn(s.pins.layoutOf(1), IT('b'));
      let settle!: () => void;
      const remove = s.deps.chrome.tabs.remove;
      vi.spyOn(s.deps.chrome.tabs, 'remove').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            settle = resolve;
          }),
      );
      const closing = s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' });
      await vi.advanceTimersByTimeAsync(0);

      s.pins.onWindowClosing(1);
      await remove([1, 2, 3]);
      s.pins.onWindowRemoved(1);
      settle();
      await closing;

      const saved = (await s.pins.backupLayouts()).find((l) => l.id === ID(1));
      expect(saved?.name).toBe('Work');
      expect(saved && itemIn(saved, IT('b'))).toEqual({ ...row, tabId: null });
    });
  });

  it('keeps the original row when its tab is replaced before close confirmation', async () => {
    const s = two();
    await s.flush();
    const original = itemIn(s.pins.layoutOf(1), IT('b'));
    vi.spyOn(s.deps.chrome.tabs, 'remove').mockResolvedValueOnce(undefined);
    vi.spyOn(s.deps.chrome.tabs, 'get').mockImplementationOnce(async () => {
      s.tabs.get(1)?.splice(1, 1, pinned(20, 1, 'https://b.com/'));
      s.pins.onReplaced(20, 2);
      throw new Error('No tab with id: 2.');
    });
    await s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' });
    await s.flush();
    expect(itemIn(s.pins.layoutOf(1), IT('b'))).toMatchObject({
      id: original?.id,
      homeUrl: original?.homeUrl,
      tabId: 20,
    });

    await s.deps.chrome.tabs.remove([20]);
    await s.flush();
    expect(itemIn(s.pins.layoutOf(1), IT('b'))?.tabId).toBeNull();
  });

  it('removes only the original row when its tab moves windows and then closes', async () => {
    const s = two();
    await s.flush();
    const remove = s.deps.chrome.tabs.remove;
    vi.spyOn(s.deps.chrome.tabs, 'remove').mockImplementationOnce(async (ids) => {
      await s.deps.chrome.tabs.move(2, { windowId: 2, index: -1 });
      await s.flush();
      expect(itemIn(s.pins.layoutOf(2), IT('b'))?.tabId).toBe(2);
      await s.pins.mutate(2, (l) => ({ ...l, name: 'Destination' }));
      await remove(ids);
    });
    await s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' });
    await s.flush();
    expect(itemIn(s.pins.layoutOf(1), IT('b'))).toBeUndefined();
    expect(itemIn(s.pins.layoutOf(2), IT('b'))).toBeUndefined();
    expect(s.pins.layoutOf(2).name).toBe('Destination');
  });

  it('keeps the original folder row and home URL when native close rejects', async () => {
    const s = two();
    await s.flush();
    const original = s.pins.layoutOf(1).pinned;
    const privateLayout = s.pins.layoutOf(3);
    const err = new Error('Tabs cannot be edited right now (user may be dragging a tab).');
    let rename: Promise<void> | undefined;
    vi.spyOn(s.deps.chrome.tabs, 'remove').mockImplementationOnce(async () => {
      rename = s.pins.mutate(1, (l) => ({ ...l, name: 'Renamed during close' }));
      throw err;
    });

    await expect(
      s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' }),
    ).rejects.toBe(err);
    await rename;
    await s.flush();

    expect(s.order(1)).toEqual([1, 2, 3]);
    expect(s.pins.layoutOf(1).pinned).toEqual(original);
    expect(s.pins.layoutOf(1).name).toBe('Renamed during close');
    expect(s.pins.layoutOf(3)).toBe(privateLayout);
  });

  it.each(['No tab with id: 2.', 'Invalid tab ID: 2'])(
    'keeps a dormant row when a native close overtakes ours (%s)',
    async (message) => {
      const s = two();
      await s.flush();
      let flush: Promise<void> | undefined;
      vi.spyOn(s.deps.chrome.tabs, 'remove').mockImplementationOnce(async () => {
        s.tabs.get(1)?.splice(1, 1);
        flush = s.flush();
        throw new Error(message);
      });

      await s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' });
      await flush;

      expect(items(s.pins.layoutOf(1))).toEqual([
        [IT('a'), 1],
        [IT('b'), null],
        [IT('c'), null],
      ]);
    },
  );

  it('keeps the row identity when the tab moves windows during a refused close', async () => {
    const s = two();
    await s.flush();
    const original = itemIn(s.pins.layoutOf(1), IT('b'));
    const err = new Error('Tabs cannot be edited right now');
    let flush: Promise<void> | undefined;
    vi.spyOn(s.deps.chrome.tabs, 'remove').mockImplementationOnce(async () => {
      await s.deps.chrome.tabs.move(2, { windowId: 2, index: -1 });
      flush = s.flush();
      throw err;
    });

    await expect(
      s.run({ type: 'pinRemove', windowId: 1, itemId: IT('b'), mode: 'close' }),
    ).rejects.toBe(err);
    await flush;

    expect(itemIn(s.pins.layoutOf(1), IT('b'))).toBeUndefined();
    expect(flattenItems(s.pins.layoutOf(2))).toEqual([original]);
  });

  it('keeps an existing pending pin move intact when native close rejects', async () => {
    const s = two();
    await s.flush();
    expect(
      await s.pins.pinInto(
        2,
        { zone: 'pinned', folderId: null, index: 0 },
        [],
        [{ windowId: 1, itemId: IT('b') }],
      ),
    ).toEqual([2]);
    const original = itemIn(s.pins.layoutOf(2), IT('b'));
    const err = new Error('Tabs cannot be edited right now');
    vi.spyOn(s.deps.chrome.tabs, 'remove').mockRejectedValueOnce(err);

    await expect(
      s.run({ type: 'pinRemove', windowId: 2, itemId: IT('b'), mode: 'close' }),
    ).rejects.toBe(err);
    await s.flush();
    expect(flattenItems(s.pins.layoutOf(2))).toEqual([original]);
    expect(flattenItems(s.pins.layoutOf(1)).some((i) => i.tabId === 2)).toBe(false);

    await s.deps.chrome.tabs.move(2, { windowId: 2, index: -1 });
    await s.flush();
    expect(flattenItems(s.pins.layoutOf(2))).toEqual([original]);
  });
});

describe('pinHome / pinSetHome', () => {
  it('navigates back home, and sets home to the current URL', async () => {
    const s = sim({
      windows: { 1: [pinned(1, 1, 'https://a.com/elsewhere'), tab(3, { active: true })] },
      layouts: [
        layout(1, {
          pinned: [{ ...item(IT('a'), 'https://a.com/', 1), lastUrl: 'https://a.com/elsewhere' }],
        }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();
    await s.run({ type: 'pinHome', windowId: 1, itemId: IT('a') });
    expect(s.calls).toEqual(['update 1 {"url":"https://a.com/"}']);

    s.tabs.get(1)?.splice(0, 1, pinned(1, 1, 'https://a.com/new'));
    await s.flush();
    await s.run({ type: 'pinSetHome', windowId: 1, itemId: IT('a') });
    expect(itemIn(s.pins.layoutOf(1), IT('a'))?.homeUrl).toBe('https://a.com/new');
  });
});

describe('folders', () => {
  const withFolder = () =>
    sim({
      windows: {
        1: [
          pinned(1, 1, 'https://a.com/'),
          pinned(2, 1, 'https://b.com/'),
          pinned(4, 1, 'https://d.com/'),
          tab(3, { active: true }),
        ],
      },
      layouts: [
        layout(1, {
          pinned: [
            {
              kind: 'folder',
              id: FO('x'),
              name: 'X',
              icon: 'folder',
              collapsed: false,
              children: [
                item(IT('a'), 'https://a.com/', 1),
                item(IT('b'), 'https://b.com/', 2),
                item(IT('c'), 'https://c.com/'),
              ],
            },
            item(IT('d'), 'https://d.com/', 4),
          ],
        }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });

  it('folderDelete(keepTabs: false) closes the live tabs and removes every item', async () => {
    const s = withFolder();
    await s.flush();
    await s.run({ type: 'folderDelete', windowId: 1, folderId: FO('x'), keepTabs: false });
    expect(s.calls).toEqual(['remove 1,2']);
    await s.flush();
    expect(s.pins.layoutOf(1).pinned.map((n) => n.id)).toEqual([IT('d')]);
    expect(s.order(1)).toEqual([4, 3]);
  });

  it('folderDelete(keepTabs: true) keeps the tabs as plain pinned items', async () => {
    const s = withFolder();
    await s.flush();
    await s.run({ type: 'folderDelete', windowId: 1, folderId: FO('x'), keepTabs: true });
    expect(s.calls).toEqual([]);
    expect(s.pins.layoutOf(1).pinned.map((n) => n.id)).toEqual([
      IT('a'),
      IT('b'),
      IT('c'),
      IT('d'),
    ]);
  });

  it('folderSuspend discards the live, non-active tabs of the folder', async () => {
    const s = withFolder();
    s.tabs.get(1)?.forEach((t) => {
      t.active = t.id === 2;
    });
    await s.flush();
    await s.run({ type: 'folderSuspend', windowId: 1, folderId: FO('x') });
    expect(s.calls).toEqual(['discard 1']);
  });

  it('folderCreate and folderUpdate edit the tree', async () => {
    const s = withFolder();
    await s.flush();
    await s.run({
      type: 'folderCreate',
      windowId: 1,
      name: 'New',
      dest: { zone: 'pinned', folderId: null, index: 1 },
      itemIds: [IT('d')],
    });
    const l = s.pins.layoutOf(1);
    const created = l.pinned[1];
    expect(created).toMatchObject({ kind: 'folder', name: 'New', children: [{ id: IT('d') }] });
    await s.run({
      type: 'folderUpdate',
      windowId: 1,
      folderId: created?.id as string,
      icon: 'star',
      collapsed: true,
    });
    expect(s.pins.layoutOf(1).pinned[1]).toMatchObject({
      icon: 'star',
      collapsed: true,
      name: 'New',
    });
  });
});

describe('pinTabs and pinMove', () => {
  it('pins a normal tab from another window into Essentials', async () => {
    const s = sim({
      windows: {
        1: [pinned(1, 1, 'https://a.com/'), tab(3, { active: true })],
        2: [tab(5, { url: 'https://e.com/', groupId: 9 }), tab(6, { active: true })],
      },
      layouts: [layout(1, { pinned: [item(IT('a'), 'https://a.com/', 1)] })],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();
    await s.run({
      type: 'pinTabs',
      tabIds: [5],
      windowId: 1,
      dest: { zone: 'essentials', index: 0 },
    });
    expect(s.calls.slice(0, 2)).toEqual(['move 5 1', 'update 5 {"pinned":true}']);
    await s.flush();
    await s.flush();
    const l = s.pins.layoutOf(1);
    expect(l.essentials.map((i) => [i.homeUrl, i.tabId])).toEqual([['https://e.com/', 5]]);
    expect(flattenItems(l)).toHaveLength(2);
    expect(flattenItems(s.pins.layoutOf(2))).toHaveLength(0);
    expect(s.order(1)).toEqual([5, 1, 3]);
  });

  it('moves a tab that already has an item instead of duplicating it', async () => {
    const s = sim({
      windows: {
        1: [
          pinned(1, 1, 'https://a.com/'),
          pinned(2, 1, 'https://b.com/'),
          tab(3, { active: true }),
        ],
      },
      layouts: [
        layout(1, {
          pinned: [item(IT('a'), 'https://a.com/', 1), item(IT('b'), 'https://b.com/', 2)],
        }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();
    await s.run({
      type: 'pinTabs',
      tabIds: [2],
      windowId: 1,
      dest: { zone: 'essentials', index: 0 },
    });
    await s.flush();
    const l = s.pins.layoutOf(1);
    expect(l.essentials.map((i) => i.id)).toEqual([IT('b')]);
    expect(flattenItems(l).map((i) => i.id)).toEqual([IT('b'), IT('a')]);
    expect(s.order(1)).toEqual([2, 1, 3]);
  });

  it('refuses to move tabs between incognito and normal windows', async () => {
    const s = sim({
      windows: {
        1: [tab(3, { active: true })],
        2: [tab(5, { incognito: true }), tab(6, { incognito: true, active: true })],
      },
      incognito: [2],
    });
    await s.flush();
    expect(
      await s.run({
        type: 'pinTabs',
        tabIds: [5],
        windowId: 1,
        dest: { zone: 'essentials', index: 0 },
      }),
    ).toBe("Can't move tabs between incognito and normal windows");
    expect(s.calls).toEqual([]);
  });

  it('pinMove moves a dormant item between windows without touching Chrome', async () => {
    const s = sim({
      windows: { 1: [tab(3, { active: true })], 2: [tab(6, { active: true })] },
      layouts: [layout(1, { pinned: [item(IT('a'), 'https://a.com/')] })],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();
    await s.run({
      type: 'pinMove',
      windowId: 1,
      nodeId: IT('a'),
      toWindowId: 2,
      dest: { zone: 'essentials', index: 0 },
    });
    expect(s.calls).toEqual([]);
    expect(flattenItems(s.pins.layoutOf(1))).toHaveLength(0);
    expect(s.pins.layoutOf(2).essentials.map((i) => i.id)).toEqual([IT('a')]);
  });

  it('pinMove moves a live item and its tab to another window', async () => {
    const s = sim({
      windows: {
        1: [pinned(1, 1, 'https://a.com/'), tab(3, { active: true })],
        2: [pinned(7, 2, 'https://z.com/'), tab(6, { active: true })],
      },
      layouts: [
        layout(1, { pinned: [item(IT('a'), 'https://a.com/', 1)] }),
        layout(2, { pinned: [item(IT('z'), 'https://z.com/', 7)] }),
      ],
      bindings: [
        { windowId: 1, layoutId: ID(1) },
        { windowId: 2, layoutId: ID(2) },
      ],
    });
    await s.flush();
    await s.run({
      type: 'pinMove',
      windowId: 1,
      nodeId: IT('a'),
      toWindowId: 2,
      dest: { zone: 'essentials', index: 0 },
    });
    await s.flush();
    await s.flush();
    expect(flattenItems(s.pins.layoutOf(1))).toHaveLength(0);
    expect(items(s.pins.layoutOf(2))).toEqual([
      [IT('a'), 1],
      [IT('z'), 7],
    ]);
    expect(s.order(2)).toEqual([1, 7, 6]);
  });
});

describe('windows', () => {
  it('renames and collapses other windows by layout id', async () => {
    const s = sim({ windows: { 1: [tab(3, { active: true })], 2: [tab(6, { active: true })] } });
    await s.flush();
    await s.run({ type: 'renameWindow', windowId: 1, name: 'Work' });
    expect(s.pins.layoutOf(1).name).toBe('Work');
    await s.run({ type: 'setWindowCollapsed', windowId: 1, otherWindowId: 2, collapsed: true });
    expect(s.pins.layoutOf(1).collapsed).toEqual([s.pins.layoutOf(2).id]);
    await s.run({ type: 'setWindowCollapsed', windowId: 1, otherWindowId: 2, collapsed: true });
    expect(s.pins.layoutOf(1).collapsed).toHaveLength(1);
    await s.run({ type: 'setWindowCollapsed', windowId: 1, otherWindowId: 2, collapsed: false });
    expect(s.pins.layoutOf(1).collapsed).toEqual([]);
    await s.run({ type: 'renameWindow', windowId: 1, name: null });
    expect(s.pins.layoutOf(1).name).toBeNull();
  });
});

describe('setups', () => {
  const withSetup = () =>
    sim({
      windows: { 1: [pinned(1, 1, 'https://a.com/'), tab(3, { active: true })] },
      layouts: [
        layout(1, { pinned: [item(IT('a'), 'https://a.com/', 1)] }),
        layout(2, { name: 'Saved', essentials: [item(IT('s'), 'https://s.com/')], lastUsed: 5 }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });

  it('setupApply appends the setup to the window and empties the setup list', async () => {
    const s = withSetup();
    await s.flush();
    expect(s.pins.setups().map((x) => x.id)).toEqual([ID(2)]);
    await s.run({ type: 'setupApply', setupId: ID(2), windowId: 1 });
    expect(s.pins.setups()).toEqual([]);
    const l = s.pins.layoutOf(1);
    expect(l.id).toBe(ID(1));
    expect(l.essentials.map((i) => [i.homeUrl, i.tabId])).toEqual([['https://s.com/', null]]);
    expect(l.pinned.map((n) => n.id)).toEqual([IT('a')]);
  });

  it('setupOpen binds the setup to a new window with every item dormant', async () => {
    const s = withSetup();
    await s.flush();
    vi.setSystemTime(1_000_000);
    await s.run({ type: 'setupOpen', setupId: ID(2) });
    expect(s.calls).toEqual(['windows.create {"focused":true}']);
    await s.flush();
    expect(s.pins.setups()).toEqual([]);
    const l = s.pins.layoutOf(2);
    expect(l.id).toBe(ID(2));
    expect(l.lastUsed).toBe(1_000_000);
    expect(items(l)).toEqual([[IT('s'), null]]);
    // The new tab page stays a normal tab.
    expect(s.store.snapshot(2).tabs.map((t) => t.pinned)).toEqual([false]);
  });

  it('setupRename and setupDelete; unknown ids are no-ops', async () => {
    const s = withSetup();
    await s.flush();
    await s.run({ type: 'setupRename', setupId: ID(2), name: 'Morning' });
    expect(s.pins.setups().map((x) => x.name)).toEqual(['Morning']);
    await s.run({ type: 'setupDelete', setupId: ID(9) });
    await s.run({ type: 'setupApply', setupId: ID(9), windowId: 1 });
    await s.run({ type: 'setupOpen', setupId: ID(9) });
    expect(s.calls).toEqual([]);
    expect(s.pins.setups()).toHaveLength(1);
    // A bound layout is not a setup.
    await s.run({ type: 'setupDelete', setupId: ID(1) });
    expect(s.pins.layoutOf(1).id).toBe(ID(1));
    await s.run({ type: 'setupDelete', setupId: ID(2) });
    expect(s.pins.setups()).toEqual([]);
  });
});

describe('refusals that would lose items', () => {
  it('setupApply keeps the setup when the window has no room for all of it', async () => {
    const full = Array.from({ length: MAX_ITEMS }, (_, k) =>
      item(`i${String(k).padStart(10, '0')}`, `https://x.com/${k}`),
    );
    const s = sim({
      windows: { 1: [tab(3, { active: true })] },
      layouts: [
        layout(1, { pinned: full }),
        layout(2, { essentials: [item(IT('s'), 'https://s.com/')] }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();
    expect(await s.run({ type: 'setupApply', setupId: ID(2), windowId: 1 })).toBe(
      'A window holds at most 500 pinned tabs',
    );
    expect(s.pins.setups().map((x) => x.id)).toEqual([ID(2)]);
    expect(flattenItems(s.pins.layoutOf(1))).toHaveLength(MAX_ITEMS);
  });

  it('setupApply refuses an incognito window and keeps the setup', async () => {
    const s = sim({
      windows: {
        1: [pinned(1, 1, 'https://a.com/'), tab(3, { active: true })],
        5: [tab(50, { active: true, incognito: true })],
      },
      incognito: [5],
      layouts: [
        layout(1, { pinned: [item(IT('a'), 'https://a.com/', 1)] }),
        layout(2, { essentials: [item(IT('s'), 'https://s.com/')] }),
      ],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();
    expect(await s.run({ type: 'setupApply', setupId: ID(2), windowId: 5 })).toBe(
      "Saved setups can't be applied to incognito windows",
    );
    expect(s.pins.setups().map((x) => x.id)).toEqual([ID(2)]);
    expect(flattenItems(s.pins.layoutOf(5))).toEqual([]);
  });

  it('pinSetHome refuses a URL the stored layout would drop', async () => {
    const s = sim({
      windows: { 1: [pinned(1, 1, 'view-source:https://a.com/'), tab(3, { active: true })] },
      layouts: [layout(1, { pinned: [item(IT('a'), 'https://a.com/', 1)] })],
      bindings: [{ windowId: 1, layoutId: ID(1) }],
    });
    await s.flush();
    expect(await s.run({ type: 'pinSetHome', windowId: 1, itemId: IT('a') })).toBe(
      "This page can't be a pinned tab's home",
    );
    expect(itemIn(s.pins.layoutOf(1), IT('a'))?.homeUrl).toBe('https://a.com/');
  });
});
