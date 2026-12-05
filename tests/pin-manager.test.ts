import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALIVE_KEY,
  MOVING_KEY,
  PinManager,
  type PinManagerDeps,
} from '../src/background/pins/pin-manager';
import { runSyncCommand, type SyncCommandDeps } from '../src/background/sync/commands';
import { createSyncPublisher } from '../src/background/sync/publisher';
import { ChangeSet, TabStore } from '../src/background/tab-store';
import {
  flattenItems,
  INCOGNITO_LAYOUTS_KEY,
  LAYOUTS_KEY,
  type LayoutStore,
  MAX_ITEMS,
  MAX_SETUPS,
  type PinItem,
  type WindowLayout,
} from '../src/shared/layout';
import type { WorkerMessage } from '../src/shared/protocol';
import type { SavedWindow } from '../src/shared/sessions';
import { chunk, encodeDoc, SYNC_VERSION, type SyncDoc, savedFromLayout } from '../src/shared/sync';
import { chunkPrefix, publishItems } from '../src/shared/sync-store';
import type { TabInfo, WindowInfo } from '../src/shared/types';
import { tab } from './helpers';

/** In-memory chrome.storage area that records every write. */
function area(init: Record<string, unknown> = {}) {
  const data = new Map(Object.entries(structuredClone(init)));
  const sets: Record<string, unknown>[] = [];
  let gate: Promise<void> = Promise.resolve();
  return {
    data,
    sets,
    /** Holds every get until the returned function is called. */
    hold(): () => void {
      let release = () => {};
      gate = new Promise((r) => {
        release = r;
      });
      return release;
    },
    async get(key: string): Promise<Record<string, unknown>> {
      await gate;
      return data.has(key) ? { [key]: structuredClone(data.get(key)) } : {};
    },
    async set(items: Record<string, unknown>): Promise<void> {
      sets.push(structuredClone(items));
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    },
  };
}

const ID = (n: number) => `l${String(n).padStart(10, '0')}`;
const item = (id: string, url: string, tabId: number | null = null): PinItem => ({
  kind: 'item',
  id,
  homeUrl: url,
  lastUrl: url,
  title: id,
  tabId,
});
const layout = (n: number, items: PinItem[], o: Partial<WindowLayout> = {}): WindowLayout => ({
  id: ID(n),
  name: null,
  essentials: [],
  pinned: items,
  collapsed: [],
  incognito: false,
  lastUsed: n,
  ...o,
});
const stored = (layouts: WindowLayout[], bindings: LayoutStore['bindings'] = []): LayoutStore => ({
  v: 1,
  layouts,
  bindings,
});

const pinned = (id: number, windowId: number, url: string, o: Partial<TabInfo> = {}) =>
  tab(id, { windowId, url, title: `T${id}`, pinned: true, ...o });

function setup(opts: {
  windows: Record<number, TabInfo[]>;
  local?: Record<string, unknown>;
  session?: Record<string, unknown>;
  incognito?: number[];
  focused?: number;
  /** Overrides the window list derived from `windows` (e.g. [] for a failed query). */
  windowList?: WindowInfo[];
  /** Replaces the fake move, e.g. with one that always fails. */
  move?: (id: number, index: number) => Promise<void>;
}) {
  const store = new TabStore();
  store.apply(new ChangeSet(), new Map(Object.entries(opts.windows).map(([k, v]) => [+k, v])));
  const local = area(opts.local);
  const session = area(opts.session);
  const sent: { windowId: number | null; msg: WorkerMessage }[] = [];
  const notices: { windowId: number; text: string }[] = [];
  const moves: { id: number; index: number }[] = [];
  let windows: WindowInfo[] =
    opts.windowList ??
    Object.keys(opts.windows).map((k) => ({
      id: +k,
      incognito: opts.incognito?.includes(+k) ?? false,
      focused: +k === opts.focused,
    }));
  const deps: PinManagerDeps = {
    store,
    ready: Promise.resolve(),
    tabsApi: {
      // Applies the move to the store, as the flush following Chrome's onMoved would.
      move: async (id, p) => {
        moves.push({ id, index: p.index });
        if (opts.move) return opts.move(id, p.index);
        const t = store.get(id);
        if (!t) return;
        const tabs = store.snapshot(t.windowId).tabs.filter((x) => x.id !== id);
        tabs.splice(p.index, 0, t);
        resync(t.windowId, tabs);
      },
      create: async () => ({ id: 999 }),
      update: async () => {},
      discard: async () => {},
      remove: async () => {},
    },
    storage: { local, session },
    windows: () => windows,
    queryWindow: async (id) => store.snapshot(id).tabs,
    broadcast: (windowId, msg) => sent.push({ windowId, msg }),
    notice: (windowId, text) => {
      notices.push({ windowId, text });
      return true;
    },
  };
  /** Replaces a window's tabs in the store, as a flush would. */
  const resync = (windowId: number, tabs: TabInfo[]) => {
    const cs = new ChangeSet();
    cs.resync.add(windowId);
    return store.apply(cs, new Map([[windowId, tabs]]));
  };
  return {
    deps,
    store,
    local,
    session,
    sent,
    notices,
    moves,
    resync,
    setWindows: (w: WindowInfo[]) => {
      windows = w;
    },
  };
}

/** Lets queued work (load, flushes) and the 250 ms persist debounce run. */
const settle = () => vi.advanceTimersByTimeAsync(2000);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('synced workspace commands', () => {
  const plain: SavedWindow = {
    tabs: [{ url: 'https://ordinary.test/', title: 'Ordinary', pinned: false, group: 0 }],
    groups: [{ title: 'Project', color: 'blue', collapsed: true }],
    layout: { essentials: [], pinned: [] },
    look: {},
  };
  const privateRefusal = "Workspaces can't be added to an incognito window";

  async function synced(window: SavedWindow = plain, version: 1 | 2 = 2) {
    const t = setup({ windows: { 1: [], 2: [], 3: [] }, incognito: [3] });
    const pins = new PinManager(t.deps);
    const device = { id: 'remote0000', name: 'Synthetic device', os: 'linux' };
    const workspace = {
      id: 'lremote0000',
      name: 'Display name',
      kind: 'window',
      lastUsed: 1,
    } as const;
    const doc: SyncDoc = {
      v: SYNC_VERSION,
      device,
      updatedAt: 1,
      workspaces: [{ ...workspace, window }],
      sessions: [],
      omitted: { workspaces: 0, sessions: 0 },
    };
    const encoded =
      version === 1
        ? deflateRawSync(JSON.stringify({ ...doc, v: 1 })).toString('base64')
        : await encodeDoc(doc);
    const deps = {
      pins,
      publisher: {
        device: async () => ({ ...device, id: 'local00000' }),
        auto: vi.fn(),
        forget: vi.fn(),
        now: vi.fn(),
        rename: vi.fn(),
        schedule: vi.fn(),
        settled: vi.fn(),
      },
      syncArea: {
        get: async () => ({
          [`dev:${device.id}`]: { n: 1, updatedAt: 1, name: device.name },
          [`dev:${device.id}:0`]: encoded,
        }),
      },
      createWindow: vi.fn(async () => ({ id: 2 })),
      restoreSession: vi.fn(async () => 'Restored 1 tab'),
      keepSession: vi.fn(async () => {}),
      restoreDiscarded: async () => false,
    } satisfies SyncCommandDeps;
    const act = (action: 'open' | 'apply' | 'keep', windowId = 1) =>
      runSyncCommand(
        { type: 'syncWorkspace', deviceId: device.id, workspaceId: workspace.id, action, windowId },
        deps,
      );
    return { ...deps, act };
  }

  it.each([
    ['open', 2, null],
    ['apply', 1, 'Added “Display name” to this window'],
  ] as const)(
    '%s restores ordinary tabs and groups without a setup',
    async (action, windowId, notice) => {
      const t = await synced();
      expect(await t.act(action)).toBe(notice);
      expect(t.createWindow).toHaveBeenCalledTimes(action === 'open' ? 1 : 0);
      expect(t.restoreSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ windows: [{ tabs: plain.tabs, groups: plain.groups }] }),
        'currentWindow',
        windowId,
        false,
        t.pins,
      );
      expect(t.pins.layoutOf(windowId).name).toBeNull();
      expect(t.pins.setups()).toEqual([]);
    },
  );

  it('keeps an ordinary-only workspace as a session with its unnamed look', async () => {
    const t = await synced();
    expect(await t.act('keep')).toBe('Kept “Display name” in Saved sessions');
    expect(t.keepSession).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: 'Display name',
        windows: [{ tabs: plain.tabs, groups: plain.groups, look: {} }],
      }),
    );
    expect(t.pins.setups()).toEqual([]);
  });

  it('refuses an incognito or unknown destination with or without a setup', async () => {
    for (const look of [{}, { name: 'Styled' }]) {
      const t = await synced({ ...plain, look });
      const importSetup = vi.spyOn(t.pins, 'importSetup');
      expect(await t.act('apply', 3)).toBe(privateRefusal);
      expect(await t.act('apply', 999)).toBe(privateRefusal);
      expect(importSetup).not.toHaveBeenCalled();
      expect(t.pins.layoutOf(3).name).toBeNull();
      expect(t.pins.setups()).toEqual([]);
      expect(t.restoreSession).not.toHaveBeenCalled();
      expect(t.keepSession).not.toHaveBeenCalled();
    }
  });

  it('leaves no layout bound to an unknown destination it refused (#56)', async () => {
    const t = await synced({ ...plain, look: { name: 'Styled' } });
    expect(await t.act('apply', 999)).toBe(privateRefusal);
    // No public read can ask without creating the binding this test looks for.
    const { bindings } = t.pins as unknown as { bindings: Map<number, string> };
    expect(bindings.has(999)).toBe(false);
  });

  it('applies a styled workspace without replacing the look the window already has (#56)', async () => {
    const t = await synced({
      ...plain,
      look: { name: 'Research', themeId: 'nord', accent: 'blue' },
      tabs: [{ url: 'https://pinned.test/', title: 'Pinned', pinned: true, group: null }],
      layout: { essentials: [0], pinned: [] },
    });
    await t.pins.loaded;
    await t.pins.mutate(1, (l) => ({ ...l, themeId: 'dracula', density: 'compact' }));
    expect(await t.act('apply')).toBe('Added “Display name” to this window');
    expect(t.pins.layoutOf(1)).toMatchObject({
      name: 'Research',
      themeId: 'dracula',
      density: 'compact',
      accent: 'blue',
      essentials: [{ homeUrl: 'https://pinned.test/' }],
    });
  });

  it('opens a legacy workspace using its v1 display name as the window name', async () => {
    const t = await synced({ tabs: plain.tabs, groups: plain.groups }, 1);
    expect(await t.act('open')).toBeNull();
    expect(t.pins.layoutOf(2).name).toBe('Display name');
    expect(t.restoreSession).toHaveBeenCalledOnce();
  });

  it('opens, applies and keeps a styled workspace with pins and ordinary tabs', async () => {
    const look = {
      name: 'Research',
      themeId: 'nord',
      icon: 'code',
      density: 'compact',
      accent: 'blue',
    } as const;
    const t = await synced({
      ...plain,
      look,
      tabs: [
        { url: 'https://pinned.test/', title: 'Pinned', pinned: true, group: null },
        ...plain.tabs,
      ],
      layout: { essentials: [0], pinned: [] },
    });
    expect(await t.act('open')).toBeNull();
    expect(t.pins.layoutOf(2)).toMatchObject({
      ...look,
      essentials: [{ homeUrl: 'https://pinned.test/' }],
    });
    expect(await t.act('apply')).toBe('Added “Display name” to this window');
    expect(t.pins.layoutOf(1)).toMatchObject({
      ...look,
      essentials: [{ homeUrl: 'https://pinned.test/' }],
    });
    expect(t.restoreSession).toHaveBeenCalledTimes(2);
    expect(await t.act('keep')).toBe('Kept “Display name” in Window setups and Saved sessions');
    expect(t.pins.setups()).toEqual([expect.objectContaining({ name: 'Research', itemCount: 1 })]);
    expect(t.keepSession).toHaveBeenCalledOnce();
  });

  it('refuses an empty workspace or one with no importable pins and no ordinary tabs', async () => {
    const empty = await synced({ ...plain, tabs: [] });
    const noImportablePins = await synced({
      ...plain,
      tabs: [{ url: 'https://pinned.test/', title: 'Pinned', pinned: true, group: null }],
    });
    for (const action of ['open', 'apply', 'keep'] as const) {
      expect(await empty.act(action)).toBe('That device no longer shares it');
      expect(await noImportablePins.act(action)).toBe(
        '“Display name” has nothing that can be opened here',
      );
    }
    for (const t of [empty, noImportablePins]) {
      expect(t.createWindow).not.toHaveBeenCalled();
      expect(t.keepSession).not.toHaveBeenCalled();
      expect(t.restoreSession).not.toHaveBeenCalled();
      expect(t.pins.setups()).toEqual([]);
    }
  });
});

describe('restore and synced workspace regressions', () => {
  const savedSetups = Array.from({ length: MAX_SETUPS }, (_, k) =>
    layout(k + 1, [item(`i${k}`, `https://setup${k}.test/`)], { name: `Setup ${k + 1}` }),
  );
  const urls = ['https://a.test/', 'https://b.test/'];
  const restoreTabs = (windowId: number) =>
    urls.map((url, k) => pinned(windowId * 10 + k, windowId, url));

  const shared = 'https://shared.test/';
  const twins = (a = 1, b = 2) => ({
    [a]: [pinned(a * 10, a, shared)],
    [b]: [pinned(b * 10, b, shared)],
  });

  async function coldBoot(windows: Record<number, TabInfo[]>, disk: unknown, alive = false) {
    const t = setup({
      windows,
      local: { [LAYOUTS_KEY]: disk },
      session: alive ? { [ALIVE_KEY]: true } : {},
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await vi.advanceTimersByTimeAsync(65_000);
    return { t, pins, disk: t.local.data.get(LAYOUTS_KEY) as LayoutStore };
  }

  it.each([0, MAX_SETUPS])(
    'keeps both copied-pin layouts with %i ordinary setups after marker loss and another restart',
    async (count) => {
      const first = await coldBoot(twins(), stored(savedSetups.slice(0, count)), true);
      const original = first.disk.layouts.map((l) => {
        const copy = structuredClone(l);
        for (const pin of flattenItems(copy)) pin.tabId = null;
        return copy;
      });
      const update = await coldBoot(twins(), first.disk);
      const restarted = await coldBoot(twins(7, 9), update.disk);
      for (const result of [update, restarted]) {
        expect(result.disk.layouts).toEqual(original);
        expect(result.disk.bindings).toEqual([]);
        expect(result.disk.recovered).toHaveLength(count === MAX_SETUPS ? 2 : 0);
        expect(result.t.notices).toEqual([]);
      }
    },
  );

  it('uses evidence on the second cold restart when window and tab IDs are recycled', async () => {
    const windows = (a: number, b: number) => ({
      [a]: [pinned(a * 10, a, shared), pinned(a * 10 + 1, a, urls[0] as string)],
      [b]: [pinned(b * 10, b, shared), pinned(b * 10 + 1, b, urls[1] as string)],
    });
    const first = await coldBoot(windows(1, 2), stored([]), true);
    const restarted = await coldBoot(windows(7, 9), first.disk);
    const swapped = await coldBoot(windows(9, 7), restarted.disk);
    for (const [before, after] of [
      [1, 9],
      [2, 7],
    ] as const) {
      const old = first.pins.layoutOf(before);
      const live = swapped.pins.layoutOf(after);
      expect(live.id).toBe(old.id);
      expect(flattenItems(live).map((i) => [i.id, i.homeUrl])).toEqual(
        flattenItems(old).map((i) => [i.id, i.homeUrl]),
      );
    }
  });

  it('offers an explicit choice after grace and binds the exact selected setup', async () => {
    const first = await coldBoot(twins(), stored(savedSetups), true);
    const updated = await coldBoot(twins(), first.disk);
    const original = first.pins.layoutOf(2);
    const option = updated.pins
      .setups()
      .find((s) => s.id === original.id)
      ?.restore?.find((r) => r.windowId === 1);
    expect(option).toBeDefined();
    expect(await updated.pins.associateSetup(original.id, 1, option?.token ?? '')).toBe(true);
    expect(updated.pins.layoutOf(1)).toEqual({
      ...original,
      pinned: flattenItems(original).map((i) => ({ ...i, tabId: 10, title: 'T10' })),
    });
    await settle();
    const disk = updated.t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(disk.bindings).toEqual([{ windowId: 1, layoutId: original.id }]);
    expect(disk.layouts.filter((l) => l.id !== original.id)).toHaveLength(MAX_SETUPS + 1);
  });

  it('retains ambiguous windows on wake while a new window can adopt even a copied pin', async () => {
    const first = await coldBoot(twins(), stored(savedSetups), true);
    const updated = await coldBoot(twins(), first.disk);
    const wake = new PinManager(updated.t.deps);
    await wake.loaded;
    await settle();
    const original = first.pins.layoutOf(1).id;
    const row = () => wake.setups().find((s) => s.id === original);
    expect(row()?.restore?.map((r) => r.windowId)).toEqual([1, 2]);
    updated.t.setWindows([1, 2, 3].map((id) => ({ id, incognito: false, focused: false })));
    updated.t.resync(3, [pinned(30, 3, shared)]);
    await wake.afterFlush([3]);
    await settle();
    expect(flattenItems(wake.layoutOf(3)).map((i) => i.tabId)).toEqual([30]);
    expect(row()?.restore?.map((r) => r.windowId)).toEqual([1, 2]);
    expect(flattenItems(wake.layoutOf(1))).toEqual([]);
    expect(flattenItems(wake.layoutOf(2))).toEqual([]);
  });

  it('refuses a stale choice after a failed read, a live change, a rename or a target edit', async () => {
    const first = await coldBoot(twins(), stored([]), true);
    const updated = await coldBoot(twins(), first.disk);
    const { pins, t } = updated;
    const original = first.pins.layoutOf(1).id;
    const choice = () =>
      pins
        .setups()
        .find((s) => s.id === original)
        ?.restore?.find((r) => r.windowId === 1)?.token ?? '';
    const token = choice();
    expect(token).not.toBe('');
    const query = vi.spyOn(t.deps, 'queryWindow');
    query.mockResolvedValueOnce(null);
    expect(await pins.associateSetup(original, 1, token)).toBe(false);
    query.mockResolvedValueOnce([pinned(10, 1, 'https://edited.test/')]);
    expect(await pins.associateSetup(original, 1, token)).toBe(false);
    query.mockResolvedValueOnce([pinned(10, 1, shared, { incognito: true })]);
    expect(await pins.associateSetup(original, 1, token)).toBe(false);
    await pins.renameSetup(original, 'Renamed');
    expect(await pins.associateSetup(original, 1, token)).toBe(false);
    expect(choice()).not.toBe(token);
    const renamed = choice();
    await pins.mutate(1, (l) => ({ ...l, name: 'My window' }));
    expect(await pins.associateSetup(original, 1, renamed)).toBe(false);
    expect(pins.layoutOf(1).name).toBe('My window');
    expect(pins.setups().find((s) => s.id === original)?.name).toBe('Renamed');
  });

  it('keeps the original choice unbound when a replacement starts during its fresh read', async () => {
    const first = await coldBoot(twins(), stored(savedSetups), true);
    const { pins, t } = await coldBoot(twins(), first.disk);
    const original = first.pins.layoutOf(1);
    const choice = () =>
      pins
        .setups()
        .find((s) => s.id === original.id)
        ?.restore?.find((r) => r.windowId === 1);
    const initial = choice();
    if (!initial) throw new Error('Expected a choice for the tied window');
    const query = vi.spyOn(t.deps, 'queryWindow').mockImplementationOnce(async () => {
      pins.onReplaced(11, 10);
      return twins()[1] ?? [];
    });

    expect(await pins.associateSetup(original.id, 1, initial.token)).toBe(false);
    expect(flattenItems(pins.layoutOf(1))).toEqual([]);

    t.resync(1, [pinned(11, 1, shared)]);
    await vi.advanceTimersByTimeAsync(6000);
    await pins.afterFlush([1]);
    const updated = choice();
    if (!updated) throw new Error('Expected a fresh choice after the hold');
    expect(updated.token).not.toBe(initial.token);
    query.mockResolvedValueOnce([pinned(11, 1, shared)]);
    expect(await pins.associateSetup(original.id, 1, updated.token)).toBe(true);
    expect(flattenItems(pins.layoutOf(1))).toMatchObject([
      { id: flattenItems(original)[0]?.id, tabId: 11 },
    ]);
  });

  it('offers manual recovery when an unresolved pinned URL arrives after auto-match grace', async () => {
    const first = await coldBoot(twins(), stored([]), true);
    const updated = await coldBoot(
      { 1: twins()[1] ?? [], 2: [pinned(20, 2, 'about:blank', { loading: true })] },
      first.disk,
    );
    const original = first.pins.layoutOf(2).id;
    const row = () => updated.pins.setups().find((s) => s.id === original);
    expect(row()?.restore?.some((r) => r.windowId === 2)).toBeFalsy();
    updated.t.resync(2, [pinned(20, 2, shared)]);
    await updated.pins.afterFlush([2]);
    await settle();
    expect(row()?.restore?.map((r) => r.windowId)).toEqual([1, 2]);
    expect(flattenItems(updated.pins.layoutOf(2))).toEqual([]);
  });

  it.each([0, MAX_SETUPS])(
    'preserves auto-adopted pin identities across three cold restarts with %i saved setups',
    async (count) => {
      const setups = savedSetups.slice(0, count);
      let disk = stored(setups);
      const first = setup({
        windows: { 1: restoreTabs(1) },
        local: { [LAYOUTS_KEY]: disk },
        session: { [ALIVE_KEY]: true },
      });
      const firstPins = new PinManager(first.deps);
      await firstPins.loaded;
      await settle();
      const original = firstPins.layoutOf(1);
      disk = first.local.data.get(LAYOUTS_KEY) as LayoutStore;
      expect(disk.automatic).toEqual([original.id]);
      const itemIds = flattenItems(original).map((i) => i.id);
      expect(itemIds).toHaveLength(2);

      for (const w of [7, 9, 11]) {
        const tabs = restoreTabs(w);
        const t = setup({ windows: { [w]: tabs }, local: { [LAYOUTS_KEY]: disk } });
        const pins = new PinManager(t.deps);
        await pins.loaded;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(pins.layoutOf(w).id).toBe(original.id);
        expect(flattenItems(pins.layoutOf(w)).map((i) => [i.id, i.tabId])).toEqual(
          itemIds.map((id, k) => [id, tabs[k]?.id]),
        );
        disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
        expect(disk.capacityNotice).toBeUndefined();
        expect(disk.layouts.filter((l) => l.id !== original.id)).toEqual(setups);
        expect(disk.bindings).toEqual([{ windowId: w, layoutId: original.id }]);
        expect(t.notices).toEqual([]);

        if (w === 11 && count === MAX_SETUPS) {
          pins.onWindowRemoved(w);
          await settle();
          expect(pins.setups().find((s) => s.id === original.id)?.recovered).toBe(true);
          expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).capacityNotice).toBeUndefined();
        }
      }
    },
  );

  it.each([false, true])(
    'recovers a displaced auto-adopted record with equal evidence (reused browser IDs: %s)',
    async (reused) => {
      const first = setup({
        windows: { 1: restoreTabs(1) },
        local: { [LAYOUTS_KEY]: stored(savedSetups) },
        session: { [ALIVE_KEY]: true },
      });
      const firstPins = new PinManager(first.deps);
      await firstPins.loaded;
      await settle();
      const original = structuredClone(firstPins.layoutOf(1));
      for (const pin of flattenItems(original)) pin.tabId = null;
      const firstWindow = reused ? 1 : 7;
      const t = setup({
        windows: { [firstWindow]: restoreTabs(firstWindow), 9: restoreTabs(9) },
        local: Object.fromEntries(first.local.data),
      });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      const disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
      expect(disk.layouts).toEqual([...savedSetups, original]);
      expect(disk.bindings).toEqual([]);
      expect(disk.recovered).toEqual([original.id]);
      expect(disk.capacityNotice).toBeUndefined();
      expect(pins.setups().find((s) => s.id === original.id)?.recovered).toBe(true);
      const second = setup({
        windows: { 11: [tab(110, { windowId: 11 })] },
        local: { [LAYOUTS_KEY]: disk },
      });
      const reloaded = new PinManager(second.deps);
      await reloaded.loaded;
      await settle();
      expect(second.local.data.get(LAYOUTS_KEY)).toEqual(disk);
      expect(reloaded.setups().find((s) => s.id === original.id)?.recovered).toBe(true);
    },
  );

  it.each([true, false])(
    'adopts and publishes native pins beside a discarded ordinary blank (blank at startup: %s)',
    async (atStartup) => {
      const a = pinned(10, 1, urls[0] as string);
      const b = pinned(11, 1, urls[1] as string);
      const blank = tab(12, { windowId: 1, url: 'about:blank', discarded: true });
      const t = setup({
        windows: { 1: [a, { ...b, pinned: false }, ...(atStartup ? [blank] : [])] },
        session: atStartup ? {} : { [ALIVE_KEY]: true },
      });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([10]);
      const previous = pins.syncWorkspaces();
      expect(previous[0]?.window.tabs.filter((t) => t.pinned).map((t) => t.url)).toEqual([a.url]);

      t.resync(1, [a, b, blank]);
      await pins.afterFlush([1]);
      await settle();
      expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([10, 11]);
      expect(
        pins
          .syncWorkspaces(previous)[0]
          ?.window.tabs.filter((t) => t.pinned)
          .map((t) => t.url),
      ).toEqual(urls);
    },
  );

  async function syncedWorkspace(setups = savedSetups) {
    const source = layout(100, [item('remote', 'https://remote.test/')], { name: 'Peer work' });
    const ordinary = tab(30, { url: 'https://ordinary.test/' });
    const doc: SyncDoc = {
      v: SYNC_VERSION,
      device: { id: 'peer000000', name: 'Peer', os: 'linux' },
      updatedAt: Date.now(),
      workspaces: [
        {
          id: source.id,
          name: 'Peer work',
          kind: 'window',
          lastUsed: 1,
          window: savedFromLayout(source, [ordinary]),
        },
      ],
      sessions: [],
      omitted: { workspaces: 0, sessions: 0 },
    };
    const synced = publishItems(
      {},
      doc,
      chunk(await encodeDoc(doc), chunkPrefix(doc.device.id)),
    ).set;
    const full = layout(
      200,
      Array.from({ length: MAX_ITEMS }, (_, k) => item(`full${k}`, `https://full${k}.test/`)),
    );
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://local.test/')],
        3: [tab(31, { windowId: 3, incognito: true, url: 'https://private.test/' })],
        4: [tab(40, { windowId: 4 })],
      },
      incognito: [3],
      local: { [LAYOUTS_KEY]: stored([...setups, full], [{ windowId: 4, layoutId: full.id }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const syncArea = { ...area(), get: async () => synced, remove: async () => {} };
    const publisher = createSyncPublisher({
      sync: syncArea,
      local: { ...area(), get: async () => ({}), remove: async () => {} },
      workspaces: async () => [],
      sessions: async () => [],
      settings: async () => ({ workspaces: false, sessions: false, intervalMinutes: 15 }),
      platform: async () => 'linux',
    });
    const createWindow = vi.fn<SyncCommandDeps['createWindow']>(async () => {
      t.resync(2, [tab(20, { windowId: 2 })]);
      return { id: 2 };
    });
    const restoreSession = vi.fn<SyncCommandDeps['restoreSession']>(async () => '');
    const keepSession = vi.fn<SyncCommandDeps['keepSession']>(async () => {});
    const run = (action: 'open' | 'apply' | 'keep', windowId = 1) =>
      runSyncCommand(
        {
          type: 'syncWorkspace',
          action,
          windowId,
          deviceId: doc.device.id,
          workspaceId: source.id,
        },
        {
          pins,
          publisher,
          syncArea,
          createWindow,
          restoreSession,
          keepSession,
          restoreDiscarded: async () => false,
        },
      );
    const expectOriginalSetups = () => {
      expect(pins.setups().map((s) => s.id)).toEqual(setups.map((s) => s.id).reverse());
      for (const write of t.local.sets) {
        const disk = write[LAYOUTS_KEY] as LayoutStore;
        expect(disk.layouts.filter((l) => setups.some((s) => s.id === l.id))).toEqual(setups);
        expect(
          disk.layouts
            .filter((l) => l.name === source.name)
            .every((l) => disk.bindings.some((b) => b.layoutId === l.id)),
        ).toBe(true);
        expect(JSON.stringify(disk)).not.toContain('private.test');
      }
    };
    return { ...t, pins, run, createWindow, restoreSession, keepSession, expectOriginalSetups };
  }

  it.each(['open', 'apply'] as const)(
    'can %s a synced workspace with all 50 dormant setups intact',
    async (action) => {
      const t = await syncedWorkspace();
      const target = action === 'open' ? 2 : 1;
      const original = t.pins.layoutOf(1);
      expect(await t.run(action)).toBe(
        action === 'open' ? null : 'Added “Peer work” to this window',
      );
      await settle();
      t.expectOriginalSetups();
      const result = t.pins.layoutOf(target);
      expect(flattenItems(result).map((i) => i.homeUrl)).toEqual(
        action === 'open'
          ? ['https://remote.test/']
          : ['https://local.test/', 'https://remote.test/'],
      );
      if (action === 'apply') {
        expect(result.id).toBe(original.id);
        expect(flattenItems(result)[0]).toEqual(flattenItems(original)[0]);
      }
      expect(t.restoreSession.mock.calls[0]?.[0].windows[0]?.tabs.map((tab) => tab.url)).toEqual([
        'https://ordinary.test/',
      ]);
      expect(t.restoreSession.mock.calls[0]?.slice(1, 4)).toEqual(['currentWindow', target, false]);
    },
  );

  it('keeps a synced workspace only when a dormant slot is available', async () => {
    const t = await syncedWorkspace();
    expect(await t.run('keep')).toContain('Free a slot');
    await settle();
    t.expectOriginalSetups();
    expect(t.keepSession).not.toHaveBeenCalled();
    await t.pins.deleteSetup(savedSetups[MAX_SETUPS - 1]?.id as string);
    expect(await t.run('keep')).toBe('Kept “Peer work” in Window setups and Saved sessions');
    await settle();
    expect(t.pins.setups()).toHaveLength(MAX_SETUPS);
    expect(t.pins.setups()[0]?.name).toBe('Peer work');
    expect(t.keepSession).toHaveBeenCalledOnce();
  });

  it('does not persist a temporary import during an interrupted or failed window open', async () => {
    const t = await syncedWorkspace(savedSetups.slice(0, -1));
    let started = () => {};
    const opening = new Promise<void>((resolve) => {
      started = resolve;
    });
    let fail = (_reason: Error) => {};
    t.createWindow.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
          started();
        }),
    );
    const result = t.run('open');
    const failure = expect(result).rejects.toThrow('Browser closed');
    await opening;
    await settle();
    t.expectOriginalSetups();
    expect(t.pins.syncWorkspaces().some((w) => w.name === 'Peer work')).toBe(false);
    const wake = setup({
      windows: { 1: [tab(10, { windowId: 1 })], 4: [tab(40, { windowId: 4 })] },
      local: Object.fromEntries(t.local.data),
      session: { [ALIVE_KEY]: true },
    });
    const reloaded = new PinManager(wake.deps);
    await reloaded.loaded;
    expect(reloaded.setups().some((s) => s.name === 'Peer work')).toBe(false);
    fail(new Error('Browser closed'));
    await failure;
    t.createWindow.mockResolvedValueOnce({});
    expect(await t.run('open')).toContain('could not be opened');
    await settle();
    t.expectOriginalSetups();
    expect(t.restoreSession).not.toHaveBeenCalled();
  });

  it('leaves no dormant copy after a synced Add is refused', async () => {
    const t = await syncedWorkspace(savedSetups.slice(0, -1));
    expect(await t.run('apply', 3)).toContain('incognito');
    expect(await t.run('apply', 4)).toContain('has no room');
    await settle();
    t.expectOriginalSetups();
    expect(t.restoreSession).not.toHaveBeenCalled();
    expect(t.session.data.get(INCOGNITO_LAYOUTS_KEY)).toBeUndefined();
  });
});

describe('PinManager loading', () => {
  it('holds a prior window publication while an unread peer could claim its layout', async () => {
    const saved = layout(1, [], {
      name: 'Work',
      tabUrls: ['https://a.test/', 'https://b.test/'],
    });
    const t = setup({
      windows: {
        2: [
          tab(20, { windowId: 2, url: 'https://a.test/' }),
          tab(21, { windowId: 2, url: 'https://b.test/' }),
        ],
        3: [],
      },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: saved.id }]) },
    });
    const previous = {
      id: saved.id,
      name: 'Work',
      kind: 'window' as const,
      lastUsed: saved.lastUsed,
      window: {
        tabs: [{ url: 'https://a.test/', title: 'A', pinned: false, group: null }],
        groups: [],
      },
    };
    const pins = new PinManager({ ...t.deps, windowUnread: (w) => w === 3 });
    await pins.loaded;
    await settle();
    expect(pins.layoutOf(2).id).not.toBe(saved.id);
    expect(pins.syncWorkspaces([previous])).toEqual([previous]);
    const store = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(store.layouts.find((l) => l.id === saved.id)).toEqual(saved);

    pins.onWindowRemoved(3);
    await settle();
    expect(pins.layoutOf(2).id).toBe(saved.id);
  });

  it('retains a matched window fingerprint while its remaining tabs are still arriving', async () => {
    const url = 'https://work.test/staple';
    const ordinary = 'https://work.test/ordinary';
    const saved = layout(1, [], {
      name: 'Work',
      tabUrls: [url, ordinary],
      essentials: [item('staple', url)],
    });
    const t = setup({
      windows: { 2: [pinned(20, 2, url)] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: saved.id }]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(pins.layoutOf(2).id).toBe(saved.id);
    expect(pins.layoutOf(2).tabUrls).toEqual([url, ordinary]);
    const wake = setup({
      windows: { 2: [pinned(20, 2, url)] },
      local: Object.fromEntries(t.local.data),
      session: Object.fromEntries(t.session.data),
    });
    const resumed = new PinManager(wake.deps);
    await resumed.loaded;
    await settle();
    expect(resumed.layoutOf(2).tabUrls).toEqual([url, ordinary]);
    const newUrl = 'https://work.test/restored';
    wake.resync(2, [pinned(20, 2, url), tab(21, { windowId: 2, url: newUrl })]);
    await resumed.afterFlush([2]);
    expect(resumed.layoutOf(2).tabUrls).toEqual([url, newUrl]);
  });

  it('syncs ordinary tabs in windows without pins and excludes incognito and extension pages', async () => {
    const t = setup({
      windows: {
        1: [
          tab(1, { windowId: 1, url: 'https://ordinary.test/' }),
          tab(2, { windowId: 1, url: 'chrome-extension://self/sidepanel.html' }),
        ],
        2: [tab(3, { windowId: 2, url: 'https://private.test/', incognito: true })],
      },
      incognito: [2],
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const workspaces = pins.syncWorkspaces();
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]?.window.tabs.map((t) => t.url)).toEqual(['https://ordinary.test/']);
    expect(JSON.stringify(workspaces)).not.toContain('private.test');
  });

  it('preserves structured layouts for explicit association after an update clears session storage', async () => {
    // Identical URLs cannot distinguish these windows after their tab IDs are discarded.
    const a = layout(1, [], {
      name: 'Work',
      tabUrls: ['https://a.com/'],
      essentials: [item('ia', 'https://a.com/', 10)],
      pinned: [
        {
          kind: 'folder',
          id: 'fa',
          name: 'Work folder',
          icon: 'folder',
          collapsed: false,
          children: [],
        },
      ],
    });
    const b = layout(2, [item('ib', 'https://a.com/', 20)], {
      name: 'Home',
      tabUrls: ['https://a.com/'],
    });
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://a.com/', { title: 'ia' })],
        2: [pinned(20, 2, 'https://a.com/', { title: 'ib' })],
      },
      local: {
        [LAYOUTS_KEY]: stored(
          [a, b],
          [
            { windowId: 1, layoutId: a.id },
            { windowId: 2, layoutId: b.id },
          ],
        ),
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(flattenItems(pins.layoutOf(1))).toEqual([]);
    expect(flattenItems(pins.layoutOf(2))).toEqual([]);
    expect(t.session.data.get(ALIVE_KEY)).toBe(true);
    const disk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    const dormant = (l: WindowLayout) => {
      const copy = structuredClone(l);
      for (const pin of flattenItems(copy)) pin.tabId = null;
      return copy;
    };
    expect(disk.layouts).toEqual([dormant(a), dormant(b)]);
    expect(disk.bindings).toEqual([]);
    const choice = pins
      .setups()
      .find((s) => s.id === a.id)
      ?.restore?.find((r) => r.windowId === 1);
    expect(choice).toBeDefined();
    expect(await pins.associateSetup(a.id, 1, choice?.token ?? '')).toBe(true);
    expect(pins.layoutOf(1)).toEqual(a);
  });

  it('does not trust reused IDs with different URLs after a browser restart', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/', 10)]);
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://unrelated.com/')],
        2: [pinned(20, 2, 'https://a.com/')],
      },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: saved.id }]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(pins.layoutOf(1).id).not.toBe(saved.id);
    expect(pins.layoutOf(2).id).toBe(saved.id);
    expect(flattenItems(pins.layoutOf(2))[0]?.tabId).toBe(20);
  });

  it('matches stored layouts to windows by URL after a browser restart', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')]);
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/'), tab(12)] },
      // Bindings from the previous session point at window ids that no longer mean anything.
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    const l = pins.layoutOf(7);
    expect(l.id).toBe(ID(1));
    expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 10],
      ['ib', 11],
    ]);
    expect(t.session.data.get(ALIVE_KEY)).toBe(true);
    const persisted = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(persisted.bindings).toEqual([{ windowId: 7, layoutId: ID(1) }]);
  });

  it('keeps stored bindings and skips matching when the worker merely woke up', async () => {
    const boundElsewhere = layout(1, [item('ix', 'https://x.com/', 10)]);
    const wouldMatch = layout(2, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')]);
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://x.com/')],
        2: [pinned(20, 2, 'https://a.com/'), pinned(21, 2, 'https://b.com/')],
      },
      local: {
        [LAYOUTS_KEY]: stored([boundElsewhere, wouldMatch], [{ windowId: 1, layoutId: ID(1) }]),
      },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(pins.layoutOf(1).id).toBe(ID(1));
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([10]);
    // No matching: window 2 gets a fresh layout and the stored one stays a setup.
    expect(pins.layoutOf(2).id).not.toBe(ID(2));
    expect(flattenItems(pins.layoutOf(2)).map((i) => i.tabId)).toEqual([20, 21]);
    expect(pins.setups().map((s) => s.id)).toEqual([ID(2)]);
  });

  it('does not adopt restored tabs as new items when a flush arrives before loading finishes', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')]);
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')] },
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    const release = t.local.hold();
    const pins = new PinManager(t.deps);
    const flushed = pins.afterFlush([7]);
    await vi.advanceTimersByTimeAsync(10);
    release();
    await flushed;
    await settle();

    const items = flattenItems(pins.layoutOf(7));
    expect(items.map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 10],
      ['ib', 11],
    ]);
  });
});

describe('PinManager window close', () => {
  it('deletes an empty layout', async () => {
    const t = setup({ windows: { 1: [tab(1)] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    const id = pins.layoutOf(1).id;
    pins.onWindowRemoved(1);
    await settle();

    expect(pins.setups()).toEqual([]);
    const persisted = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(persisted.layouts.map((l) => l.id)).not.toContain(id);
    expect(persisted.bindings).toEqual([]);
  });

  it('keeps a layout with items as a setup, all items dormant', async () => {
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/'), tab(11, { windowId: 1 })] },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const id = pins.layoutOf(1).id;
    t.sent.length = 0;
    pins.onWindowRemoved(1);
    await settle();

    const setups = pins.setups();
    expect(setups).toHaveLength(1);
    expect(setups[0]).toMatchObject({ id, itemCount: 1, folderCount: 0 });
    const persisted = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(flattenItems(persisted.layouts[0] as WindowLayout).map((i) => i.tabId)).toEqual([null]);
    expect(t.sent.some(({ msg }) => msg.type === 'setups')).toBe(true);
  });

  it('rejects automatically adopted pins at capacity without changing any saved setup', async () => {
    const setups = Array.from({ length: MAX_SETUPS }, (_, k) =>
      layout(k + 1, [item(`i${k}`, `https://s${k}.com/`)], { name: `Setup ${k + 1}` }),
    );
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/')], 2: [tab(20, { windowId: 2 })] },
      focused: 2,
      local: { [LAYOUTS_KEY]: stored(setups) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const automatic = pins.layoutOf(1).id;
    expect(pins.setups()).toHaveLength(MAX_SETUPS);

    pins.onWindowRemoved(1);
    await settle();

    const ids = pins.setups().map((s) => s.id);
    expect(ids).toHaveLength(MAX_SETUPS);
    expect(ids).not.toContain(automatic);
    expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts).toEqual(setups);
    expect(t.notices).toEqual([
      { windowId: 2, text: 'Window setups is full. This window was not saved.' },
    ]);
  });

  it('shows an undelivered close rejection in the next normal panel after restart', async () => {
    const setups = Array.from({ length: MAX_SETUPS }, (_, k) =>
      layout(k + 1, [item(`i${k}`, `https://s${k}.com/`)]),
    );
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://another.test/')] },
      local: { [LAYOUTS_KEY]: stored(setups) },
      session: { [ALIVE_KEY]: true },
    });
    const first = new PinManager(t.deps);
    await first.loaded;
    await first.afterFlush([1]);
    first.onWindowRemoved(1);
    await settle();
    expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).capacityNotice).toBe(true);

    const restarted = setup({
      windows: {
        2: [pinned(20, 2, 'https://private.test/', { incognito: true })],
        3: [tab(30, { windowId: 3 })],
      },
      incognito: [2],
      local: Object.fromEntries(t.local.data),
    });
    const second = new PinManager(restarted.deps);
    await second.loaded;
    second.showCapacityNotice(2);
    expect(restarted.notices).toEqual([]);
    second.showCapacityNotice(3);
    second.showCapacityNotice(3);
    expect(restarted.notices).toEqual([
      { windowId: 3, text: 'Window setups is full. This window was not saved.' },
    ]);
    await settle();
    const saved = restarted.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(saved.capacityNotice).toBeUndefined();
    expect(saved.layouts).toEqual(setups);
  });

  it.each([true, false])(
    'recovers an unnamed committed layout at capacity across two restarts (wake: %s)',
    async (wake) => {
      const setups = Array.from({ length: MAX_SETUPS }, (_, k) =>
        layout(k + 1, [item(`i${k}`, `https://s${k}.com/`)], { name: `Setup ${k + 1}` }),
      );
      const home = 'https://work.test/last';
      const source = layout(100, [], {
        tabUrls: [home, 'https://work.test/ordinary'],
        essentials: [item('staple', home)],
        pinned: [
          {
            kind: 'folder',
            id: 'work-folder',
            name: 'Work',
            icon: 'folder',
            collapsed: true,
            children: [
              item('closed-pin', home, 10),
              item('dormant-pin', 'https://work.test/dormant'),
            ],
          },
        ],
      });
      const t = setup({
        windows: { 2: [tab(20, { windowId: 2, url: 'https://remaining.test/' })] },
        local: {
          [LAYOUTS_KEY]: stored([...setups, source], [{ windowId: 1, layoutId: source.id }]),
        },
        session: wake ? { [ALIVE_KEY]: true } : {},
      });
      const first = new PinManager(t.deps);
      await first.loaded;
      await settle();
      const firstDisk = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
      expect(firstDisk.recovered).toEqual([source.id]);
      const recovered = structuredClone(source);
      for (const i of flattenItems(recovered)) i.tabId = null;
      expect(firstDisk.layouts).toEqual([...setups, recovered]);
      expect(firstDisk.bindings).toEqual([]);

      const cold = setup({
        windows: { 2: [tab(20, { windowId: 2 })] },
        local: { [LAYOUTS_KEY]: firstDisk },
      });
      const second = new PinManager(cold.deps);
      await second.loaded;
      await settle();
      expect(cold.local.data.get(LAYOUTS_KEY)).toEqual(firstDisk);
      expect(second.setups().find((s) => s.id === source.id)).toMatchObject({
        recovered: true,
        folderCount: 1,
      });
      expect(second.syncWorkspaces().some((w) => w.id === source.id)).toBe(false);
      await second.bindSetup(source.id, 2);
      expect(second.layoutOf(2).id).toBe(source.id);
      expect(flattenItems(second.layoutOf(2)).map((i) => i.id)).toEqual([
        'staple',
        'closed-pin',
        'dormant-pin',
      ]);
      second.onWindowRemoved(2);
      await settle();
      expect(second.setups().find((s) => s.id === source.id)?.recovered).toBe(true);
      await second.deleteSetup(source.id);
      await settle();
      expect((cold.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts).toEqual(setups);
    },
  );

  it('asks for room while a new explicit save is still open and reserves the freed slot', async () => {
    const setups = Array.from({ length: MAX_SETUPS }, (_, k) =>
      layout(k + 1, [item(`i${k}`, `https://s${k}.com/`)]),
    );
    const t = setup({
      windows: {
        1: [tab(10, { windowId: 1, url: 'https://first.test/' })],
        2: [tab(20, { windowId: 2, url: 'https://second.test/' })],
      },
      local: { [LAYOUTS_KEY]: stored(setups) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    const save = (w: number) => pins.mutate(w, (l) => ({ ...l, name: 'My workspace' }), true);
    await save(1);
    expect(pins.layoutOf(1).name).toBeNull();
    expect(t.notices.at(-1)?.text).toContain('Free a slot');
    await pins.deleteSetup(ID(50));
    await Promise.all([save(1), save(2)]);
    expect(pins.layoutOf(1).name).toBe('My workspace');
    expect(pins.layoutOf(2).name).toBeNull();
    const savedId = pins.layoutOf(1).id;
    pins.onWindowRemoved(1);
    await settle();
    expect(pins.setups()).toHaveLength(MAX_SETUPS);
    expect(pins.setups().find((s) => s.id === savedId)?.recovered).toBeUndefined();
  });
});

describe('PinManager persistence', () => {
  it('writes incognito layouts to session storage only', async () => {
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://a.com/')],
        3: [pinned(30, 3, 'https://secret.com/', { incognito: true })],
      },
      incognito: [3],
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    const secret = pins.layoutOf(3);
    expect(secret.incognito).toBe(true);
    const sess = t.session.data.get(INCOGNITO_LAYOUTS_KEY) as LayoutStore;
    expect(sess.layouts.map((l) => l.id)).toEqual([secret.id]);
    expect(sess.bindings).toEqual([{ windowId: 3, layoutId: secret.id }]);
    expect(t.local.sets.length).toBeGreaterThan(0);
    for (const write of t.local.sets) {
      const text = JSON.stringify(write);
      expect(text).not.toContain(secret.id);
      expect(text).not.toContain('secret.com');
    }

    // Closing an incognito window deletes its layout instead of keeping a setup.
    pins.onWindowRemoved(3);
    await settle();
    expect(pins.setups()).toEqual([]);
    expect((t.session.data.get(INCOGNITO_LAYOUTS_KEY) as LayoutStore).layouts).toEqual([]);
  });

  it('debounces writes: three mutations, one write', async () => {
    const t = setup({ windows: { 1: [tab(1)] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    pins.layoutOf(1);
    await settle();
    const before = t.local.sets.length;

    const rename = (name: string) => (l: WindowLayout) => ({ ...l, name });
    await Promise.all([
      pins.mutate(1, rename('a')),
      pins.mutate(1, rename('b')),
      pins.mutate(1, rename('c')),
    ]);
    await settle();

    expect(t.local.sets.length - before).toBe(1);
    expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts[0]?.name).toBe('c');
  });
});

describe('PinManager reconciling', () => {
  it('moves the item along when a pinned tab is dragged to another window', async () => {
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://a.com/'), pinned(11, 1, 'https://b.com/')],
        2: [pinned(20, 2, 'https://c.com/')],
      },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const moved = flattenItems(pins.layoutOf(1)).find((i) => i.tabId === 10) as PinItem;

    t.resync(1, [pinned(11, 1, 'https://b.com/')]);
    t.resync(2, [pinned(20, 2, 'https://c.com/'), pinned(10, 2, 'https://a.com/')]);
    await pins.afterFlush([2]);
    await settle();

    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([11]);
    const target = flattenItems(pins.layoutOf(2));
    expect(target.map((i) => i.tabId)).toEqual([20, 10]);
    expect(target[1]?.id).toBe(moved.id);
    expect(t.sent.some(({ msg }) => msg.type === 'layout' && msg.windowId === 2)).toBe(true);
  });

  it('applies a panel edit to Chrome instead of adopting the old Chrome order', async () => {
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/'), pinned(11, 1, 'https://b.com/')] },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await pins.mutate(1, (l) => ({ ...l, pinned: [...l.pinned].reverse() }));
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([11, 10]);
    await pins.afterFlush([1]);
    await settle();
    expect(t.moves).toEqual([{ id: 10, index: 1 }]);
    expect(t.store.order(1)).toEqual([11, 10]);
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([11, 10]);
  });
});

describe('PinManager fix round 1', () => {
  const order = (pins: PinManager, w: number) => flattenItems(pins.layoutOf(w)).map((i) => i.tabId);

  it('F1: failing moves are retried guarded, then dropped without adopting Chrome order', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const abc = () => [
      pinned(10, 1, 'https://a.com/'),
      pinned(11, 1, 'https://b.com/'),
      pinned(12, 1, 'https://c.com/'),
    ];
    const t = setup({
      windows: { 1: abc() },
      session: { [ALIVE_KEY]: true },
      move: async () => {
        throw new Error('Tabs cannot be edited right now');
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await pins.mutate(1, (l) => ({ ...l, pinned: [...l.pinned].reverse() }));
    await vi.advanceTimersByTimeAsync(10_000);
    // Two moves per batch: the first batch plus three retries, then the manager gives up.
    expect(t.moves).toHaveLength(8);
    expect(order(pins, 1)).toEqual([12, 11, 10]);

    // A later unrelated flush must not adopt Chrome's unchanged (old) order either.
    await pins.afterFlush([1]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(order(pins, 1)).toEqual([12, 11, 10]);
    expect(t.moves).toHaveLength(8);

    // A real reorder in Chrome's strip is still adopted.
    const [a, b, c] = abc() as [TabInfo, TabInfo, TabInfo];
    t.resync(1, [b, a, c]);
    await pins.afterFlush([1]);
    await settle();
    expect(order(pins, 1)).toEqual([11, 10, 12]);
  });

  it('F2: a wake with moves outstanding pushes the stored layout to Chrome', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/', 10), item('ib', 'https://b.com/', 11)]);
    const t = setup({
      // Half-moved: Chrome shows b before a, the layout says a before b.
      windows: { 1: [pinned(11, 1, 'https://b.com/'), pinned(10, 1, 'https://a.com/')] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true, [MOVING_KEY]: [1] },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(order(pins, 1)).toEqual([10, 11]);
    expect(t.moves.length).toBeGreaterThan(0);
    expect(t.store.order(1)).toEqual([10, 11]);
    // The marker is cleared once the moves are done.
    await pins.afterFlush([1]);
    await settle();
    expect(t.session.data.get(MOVING_KEY)).toEqual([]);
  });

  it('F3: a failed load never overwrites the saved layouts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/')] },
      session: { [ALIVE_KEY]: true },
    });
    t.local.get = async () => {
      throw new Error('storage unavailable');
    };
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    await pins.mutate(1, (l) => ({ ...l, name: 'x' }));
    pins.onWindowRemoved(1);
    await settle();

    expect(t.local.sets).toEqual([]);
    expect(warn).toHaveBeenCalled();
  });

  it('F4: a window of unknown incognito status never reaches storage.local', async () => {
    const t = setup({ windows: { 1: [tab(1)] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    // Window 5 is not in windows() yet and has no tabs in the store.
    const l = pins.layoutOf(5);
    t.resync(5, [pinned(50, 5, 'https://secret.com/', { incognito: true })]);
    await pins.afterFlush([5]);
    await settle();

    expect(order(pins, 5)).toEqual([50]);
    for (const write of t.local.sets) {
      const text = JSON.stringify(write);
      expect(text).not.toContain(l.id);
      expect(text).not.toContain('secret.com');
    }
    expect(JSON.stringify(t.session.data.get(INCOGNITO_LAYOUTS_KEY))).toContain('secret.com');
  });

  it('F5: restart matching waits until the window list is known', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')]);
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')] },
      windowList: [],
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await pins.afterFlush([7]);
    await settle();
    expect(t.session.data.get(ALIVE_KEY)).toBeUndefined();

    t.setWindows([{ id: 7, incognito: false, focused: true }]);
    await pins.afterFlush([7]);
    await settle();
    const l = pins.layoutOf(7);
    expect(l.id).toBe(ID(1));
    expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 10],
      ['ib', 11],
    ]);
    expect(t.session.data.get(ALIVE_KEY)).toBe(true);
  });

  it('F6: a transfer into a full layout keeps the item (dormant) in its source', async () => {
    const full = layout(
      2,
      Array.from({ length: MAX_ITEMS }, (_, k) => item(`f${k}`, `https://f${k}.com/`)),
    );
    const src = layout(1, [item('ia', 'https://a.com/', 10)]);
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/')], 2: [tab(20, { windowId: 2 })] },
      local: {
        [LAYOUTS_KEY]: stored(
          [src, full],
          [
            { windowId: 1, layoutId: ID(1) },
            { windowId: 2, layoutId: ID(2) },
          ],
        ),
      },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    t.resync(1, []);
    t.resync(2, [pinned(10, 2, 'https://a.com/'), tab(20, { windowId: 2 })]);
    await pins.afterFlush([1, 2]);
    await settle();

    expect(flattenItems(pins.layoutOf(1)).map((i) => [i.id, i.tabId])).toEqual([['ia', null]]);
    expect(flattenItems(pins.layoutOf(2))).toHaveLength(MAX_ITEMS);
  });
});

describe('PinManager restoreLayout', () => {
  const rItem = (tabId: number, url: string) => ({
    kind: 'item' as const,
    tabId,
    url,
    title: `T${tabId}`,
  });

  it('binds restored tabs to fresh items, appended after the existing layout', async () => {
    const existing = layout(1, [item('ia', 'https://a.com/', 10)]);
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/')] },
      local: { [LAYOUTS_KEY]: stored([existing], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await pins.restoreLayout(async (report) => {
      // Chrome has the tabs by the time the flush below reaches the manager.
      t.resync(1, [
        pinned(10, 1, 'https://a.com/'),
        pinned(20, 1, 'https://e.com/'),
        pinned(21, 1, 'https://f.com/'),
        pinned(22, 1, 'https://g.com/'),
      ]);
      report({
        windowId: 1,
        essentials: [rItem(20, 'https://e.com/')],
        pinned: [
          {
            kind: 'folder',
            name: 'Work',
            icon: 'code',
            collapsed: true,
            children: [rItem(21, 'https://f.com/'), rItem(99, 'https://gone.com/')],
          },
          rItem(22, 'https://g.com/'),
        ],
      });
    });
    await pins.afterFlush([1]);
    await settle();

    const l = pins.layoutOf(1);
    expect(l.essentials.map((i) => [i.tabId, i.homeUrl])).toEqual([[20, 'https://e.com/']]);
    expect(l.pinned.map((n) => n.kind)).toEqual(['item', 'folder', 'item']);
    const f = l.pinned[1];
    expect(f?.kind === 'folder' && [f.name, f.icon, f.collapsed]).toEqual(['Work', 'code', true]);
    // Each restored tab has exactly one item: none was adopted as a plain extra.
    expect(
      flattenItems(l)
        .map((i) => i.tabId)
        .sort(),
    ).toEqual([10, 20, 21, 22, 99].sort());
  });

  it('names an unnamed window from the restored look, never renames a named one', async () => {
    const t = setup({
      windows: { 1: [tab(10, { windowId: 1 })], 2: [tab(20, { windowId: 2 })] },
      local: {
        [LAYOUTS_KEY]: stored(
          [layout(2, [], { name: 'Mine' })],
          [{ windowId: 2, layoutId: ID(2) }],
        ),
      },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    const look = { name: 'Research', accent: 'green' as const };
    for (const windowId of [1, 2])
      await pins.restoreLayout(async (report) =>
        report({ windowId, essentials: [], pinned: [], look }),
      );
    await settle();

    expect(pins.layoutOf(1)).toMatchObject({ name: 'Research', accent: 'green' });
    expect(pins.layoutOf(2)).toMatchObject({ name: 'Mine', accent: 'green' });
  });

  it('binds nothing for a restored window with neither pinned tabs nor a look (#56)', async () => {
    const t = setup({
      windows: { 1: [tab(10, { windowId: 1 })] },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const before = structuredClone(t.local.data.get(LAYOUTS_KEY) ?? null);

    // A synced window always carries a look, empty for an unnamed one (`savedFromLayout`).
    await pins.restoreLayout(async (report) =>
      report({ windowId: 1, essentials: [], pinned: [], look: {} }),
    );
    await settle();

    expect(t.local.data.get(LAYOUTS_KEY) ?? null).toEqual(before);
    expect(t.session.data.get(INCOGNITO_LAYOUTS_KEY)).toBeUndefined();
  });

  it('stops creating items at MAX_ITEMS; the rest stay plain tabs', async () => {
    const full = layout(
      1,
      Array.from({ length: MAX_ITEMS - 1 }, (_, i) => item(`i${i}`, `https://x${i}.com/`)),
    );
    const t = setup({
      windows: { 1: [pinned(20, 1, 'https://e.com/'), pinned(21, 1, 'https://f.com/')] },
      local: { [LAYOUTS_KEY]: stored([full], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await pins.restoreLayout(async (report) => {
      report({
        windowId: 1,
        essentials: [rItem(20, 'https://e.com/')],
        pinned: [rItem(21, 'https://f.com/')],
      });
    });
    await settle();
    const items = flattenItems(pins.layoutOf(1));
    expect(items.length).toBeLessThanOrEqual(MAX_ITEMS);
    expect(items.some((i) => i.tabId === 20)).toBe(true);
    expect(items.some((i) => i.tabId === 21)).toBe(false);
  });

  it('binds the tabs created so far when the run throws, then rethrows', async () => {
    const t = setup({
      windows: { 1: [] },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await expect(
      pins.restoreLayout(async (report) => {
        t.resync(1, [pinned(20, 1, 'https://e.com/'), pinned(21, 1, 'https://f.com/')]);
        report({
          windowId: 1,
          essentials: [rItem(20, 'https://e.com/')],
          pinned: [rItem(21, 'https://f.com/')],
        });
        throw new Error('tabs.create failed');
      }),
    ).rejects.toThrow('tabs.create failed');
    await pins.afterFlush([1]);
    await settle();
    const l = pins.layoutOf(1);
    expect(l.essentials.map((i) => i.tabId)).toEqual([20]);
    expect(l.pinned.map((n) => n.kind === 'item' && n.tabId)).toEqual([21]);
  });

  it('does nothing when the run reports no layout or the window closed', async () => {
    const t = setup({ windows: { 1: [] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await pins.restoreLayout(async () => {});
    pins.onWindowRemoved(1);
    await pins.restoreLayout(async (report) => {
      report({ windowId: 1, essentials: [rItem(5, 'https://a.com/')], pinned: [] });
    });
    expect(flattenItems(pins.layoutOf(2))).toEqual([]);
  });
});

describe('PinManager worker wake (round trip through storage)', () => {
  it('keeps items whose tabs navigated to extension or unstorable URLs', async () => {
    const saved = layout(1, [item('ib', 'https://b.com/', 11)], {
      essentials: [item('ia', 'https://a.com/', 10)],
    });
    const dormant = item('ic', 'https://c.com/');
    saved.pinned.push(dormant);
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/'), pinned(11, 1, 'https://b.com/')] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    const suspended = 'chrome-extension://abcdef/suspended.html#uri=https://a.com/';
    t.resync(1, [
      pinned(10, 1, suspended, { title: 'Suspended' }),
      pinned(11, 1, 'view-source:https://b.com/', { title: 'Source' }),
    ]);
    await pins.afterFlush([1]);
    await settle();

    // A new worker over the same storage, as after a ~30 s idle suspension.
    const woken = new PinManager(t.deps);
    await woken.loaded;
    await settle();

    const l = woken.layoutOf(1);
    expect(l.id).toBe(ID(1));
    expect(l.essentials.map((i) => [i.id, i.tabId, i.homeUrl, i.lastUrl])).toEqual([
      ['ia', 10, 'https://a.com/', suspended],
    ]);
    expect(flattenItems(l).map((i) => [i.id, i.tabId, i.lastUrl, i.title])).toEqual([
      ['ia', 10, suspended, 'Suspended'],
      ['ib', 11, 'https://b.com/', 'Source'],
      ['ic', null, 'https://c.com/', 'ic'],
    ]);
  });

  it('pins a tab on an unstorable URL without giving it an item', async () => {
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/'), tab(12, { windowId: 1, url: 'blob:x' })] },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const src = t.store.get(12) as TabInfo;

    const todo = await pins.pinInto(1, { zone: 'essentials', index: 0 }, [src], []);
    expect(todo).toEqual([12]);
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([10]);
  });

  it('restores a session tab on an unstorable URL as a plain tab, without an item', async () => {
    const t = setup({ windows: { 1: [tab(1, { windowId: 1 })] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await pins.restoreLayout(async (report) => {
      t.resync(1, [pinned(20, 1, 'ftp://f.com/'), pinned(21, 1, 'https://g.com/')]);
      report({
        windowId: 1,
        essentials: [{ kind: 'item', tabId: 20, url: 'ftp://f.com/', title: 'F' }],
        pinned: [{ kind: 'item', tabId: 21, url: 'https://g.com/', title: 'G' }],
      });
    });
    await pins.afterFlush([1]);
    await settle();

    expect(flattenItems(pins.layoutOf(1)).map((i) => [i.tabId, i.homeUrl])).toEqual([
      [21, 'https://g.com/'],
    ]);
  });
});

describe('PinManager late-restored windows', () => {
  const work = () =>
    layout(1, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')], { lastUsed: 5 });
  const play = () =>
    layout(2, [item('id', 'https://d.com/')], {
      essentials: [item('ic', 'https://c.com/')],
      lastUsed: 4,
    });

  /** Cold start with window 7 restored first; `clock` drives the grace period. */
  async function coldStart() {
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')] },
      local: { [LAYOUTS_KEY]: stored([work(), play()]) },
    });
    let clock = 1_000_000;
    t.deps.now = () => clock;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(pins.layoutOf(7).id).toBe(ID(1));
    expect(pins.setups().map((s) => s.id)).toEqual([ID(2)]);
    /** Chrome restores window 8 now. */
    const restore8 = async () => {
      t.setWindows([
        { id: 7, incognito: false, focused: false },
        { id: 8, incognito: false, focused: true },
      ]);
      t.resync(8, [pinned(20, 8, 'https://c.com/'), pinned(21, 8, 'https://d.com/'), tab(22)]);
      await pins.afterFlush([8]);
      await settle();
    };
    return { t, pins, restore8, advance: (ms: number) => (clock += ms) };
  }

  it('re-attaches the setup to a window restored within the grace period', async () => {
    const { pins, restore8, advance } = await coldStart();
    advance(30_000);
    await restore8();

    const l = pins.layoutOf(8);
    expect(l.id).toBe(ID(2));
    expect(l.essentials.map((i) => [i.id, i.tabId])).toEqual([['ic', 20]]);
    expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
      ['ic', 20],
      ['id', 21],
    ]);
    expect(pins.setups()).toEqual([]);
  });

  it('adopts a window restored after the grace period as plain pinned tabs', async () => {
    const { pins, restore8, advance } = await coldStart();
    advance(61_000);
    await restore8();

    const l = pins.layoutOf(8);
    expect(l.id).not.toBe(ID(2));
    expect(l.essentials).toEqual([]);
    expect(flattenItems(l).map((i) => i.tabId)).toEqual([20, 21]);
    expect(pins.setups().map((s) => s.id)).toEqual([ID(2)]);
  });

  it('waits for a late window’s pinned tabs to settle before matching it', async () => {
    // Both setups have the mail tab; the newer one would win on that tab alone.
    const mailWork = layout(
      1,
      [item('m1', 'https://mail.com/'), item('x', 'https://x.com/'), item('y', 'https://y.com/')],
      { lastUsed: 10 },
    );
    const mailHome = layout(
      2,
      [item('m2', 'https://mail.com/'), item('b', 'https://b.com/'), item('c', 'https://c.com/')],
      { lastUsed: 5 },
    );
    const t = setup({
      windows: { 7: [tab(1, { windowId: 7 })] },
      local: { [LAYOUTS_KEY]: stored([mailWork, mailHome]) },
    });
    let clock = 1_000_000;
    t.deps.now = () => clock;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    // Chrome restores window 8 one pinned tab at a time.
    t.setWindows([
      { id: 7, incognito: false, focused: false },
      { id: 8, incognito: false, focused: true },
    ]);
    t.resync(8, [pinned(20, 8, 'https://mail.com/')]);
    await pins.afterFlush([8]);
    await vi.advanceTimersByTimeAsync(500);
    clock += 500;
    t.resync(8, [
      pinned(20, 8, 'https://mail.com/'),
      pinned(21, 8, 'https://b.com/'),
      pinned(22, 8, 'https://c.com/'),
    ]);
    await pins.afterFlush([8]);
    await settle();

    const l = pins.layoutOf(8);
    expect(l.id).toBe(ID(2));
    expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
      ['m2', 20],
      ['b', 21],
      ['c', 22],
    ]);
    expect(pins.setups().map((x) => x.id)).toEqual([ID(1)]);
  });

  it('a window still waiting when the grace period ends is adopted, not left out', async () => {
    const { t, pins, advance } = await coldStart();
    advance(59_500);
    t.setWindows([
      { id: 7, incognito: false, focused: false },
      { id: 8, incognito: false, focused: true },
    ]);
    t.resync(8, [pinned(20, 8, 'https://zzz.com/')]);
    await pins.afterFlush([8]);
    advance(2_000);
    await settle();
    expect(flattenItems(pins.layoutOf(8)).map((i) => i.tabId)).toEqual([20]);
    expect(pins.setups().map((x) => x.id)).toEqual([ID(2)]);
  });

  it('keeps the grace period across a worker restart', async () => {
    const { t, advance } = await coldStart();
    advance(20_000);
    // The worker is suspended and wakes again in the same browser session.
    const again = new PinManager(t.deps);
    await again.loaded;
    await settle();
    advance(10_000);
    t.setWindows([
      { id: 7, incognito: false, focused: false },
      { id: 8, incognito: false, focused: true },
    ]);
    t.resync(8, [pinned(20, 8, 'https://c.com/'), pinned(21, 8, 'https://d.com/')]);
    await again.afterFlush([8]);
    await settle();
    expect(again.layoutOf(8).id).toBe(ID(2));
    expect(again.setups()).toEqual([]);
  });

  it('a worker restart after the grace period does not revive it', async () => {
    const { t, advance } = await coldStart();
    advance(61_000);
    const again = new PinManager(t.deps);
    await again.loaded;
    await settle();
    t.setWindows([
      { id: 7, incognito: false, focused: false },
      { id: 8, incognito: false, focused: true },
    ]);
    t.resync(8, [pinned(20, 8, 'https://c.com/'), pinned(21, 8, 'https://d.com/')]);
    await again.afterFlush([8]);
    await settle();
    expect(again.layoutOf(8).id).not.toBe(ID(2));
    expect(again.setups().map((x) => x.id)).toEqual([ID(2)]);
  });

  it('binds a matched window’s dormant item to its tab arriving late', async () => {
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/')] },
      local: { [LAYOUTS_KEY]: stored([work()]) },
    });
    let clock = 1_000_000;
    t.deps.now = () => clock;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(flattenItems(pins.layoutOf(7)).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 10],
      ['ib', null],
    ]);

    clock += 10_000;
    // Same site, different page: paired by origin.
    t.resync(7, [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/later')]);
    await pins.afterFlush([7]);
    await settle();

    expect(flattenItems(pins.layoutOf(7)).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 10],
      ['ib', 11],
    ]);
  });

  it('publishes and saves a late pairing even when nothing else changed', async () => {
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/')] },
      local: { [LAYOUTS_KEY]: stored([work()]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.sent.length = 0;

    t.resync(7, [
      pinned(10, 7, 'https://a.com/'),
      pinned(11, 7, 'https://b.com/', { title: 'ib' }),
    ]);
    await pins.afterFlush([7]);
    await settle();

    const sent = t.sent.filter(({ msg }) => msg.type === 'layout');
    const last = sent.at(-1)?.msg;
    expect(last?.type === 'layout' && flattenItems(last.layout).map((i) => i.tabId)).toEqual([
      10, 11,
    ]);
    const saved = (t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts[0] as WindowLayout;
    expect(flattenItems(saved).map((i) => i.tabId)).toEqual([10, 11]);
  });
});

describe('PinManager after giving up on moves', () => {
  const order = (pins: PinManager, w: number) => flattenItems(pins.layoutOf(w)).map((i) => i.tabId);
  const abc = () => [
    pinned(10, 1, 'https://a.com/'),
    pinned(11, 1, 'https://b.com/'),
    pinned(12, 1, 'https://c.com/'),
  ];
  /** Chrome refuses every move; the layout is reversed, so the manager gives up. */
  async function gaveUp() {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const t = setup({
      windows: { 1: abc() },
      session: { [ALIVE_KEY]: true },
      move: async () => {
        throw new Error('Tabs cannot be edited right now');
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    await pins.mutate(1, (l) => ({ ...l, pinned: [...l.pinned].reverse() }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.moves).toHaveLength(8);
    return { t, pins };
  }

  it('pinning another tab keeps the layout order and tries the moves again', async () => {
    const { t, pins } = await gaveUp();
    // Chrome's old order is untouched; a newly pinned tab joins at the end.
    t.resync(1, [...abc(), pinned(13, 1, 'https://d.com/')]);
    await pins.afterFlush([1]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(order(pins, 1)).toEqual([12, 11, 10, 13]);
    // A fresh attempt at putting Chrome in layout order (still refused here).
    expect(t.moves.length).toBeGreaterThan(8);
  });

  it('unpinning a tab keeps the layout order of the rest', async () => {
    const { t, pins } = await gaveUp();
    const [a, , c] = abc() as [TabInfo, TabInfo, TabInfo];
    t.resync(1, [a, c, tab(11, { windowId: 1 })]);
    await pins.afterFlush([1]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(order(pins, 1)).toEqual([12, 10]);
  });

  it('a real reorder in Chrome together with a new pinned tab is still adopted', async () => {
    const { t, pins } = await gaveUp();
    const [a, b, c] = abc() as [TabInfo, TabInfo, TabInfo];
    t.resync(1, [b, a, c, pinned(13, 1, 'https://d.com/')]);
    await pins.afterFlush([1]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(order(pins, 1)).toEqual([11, 10, 12, 13]);
  });
});

describe('PinManager when Chrome replaces a tab id', () => {
  // Chrome can give a tab a new id when it discards it (tabs.onReplaced).
  it('keeps the Essential on the same item, with the new id', async () => {
    const saved = layout(1, [item('ib', 'https://b.com/', 11)], {
      essentials: [item('ia', 'https://a.com/', 10)],
    });
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/'), pinned(11, 1, 'https://b.com/'), tab(12)] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    const swap = pins.onReplaced(20, 10);
    t.resync(1, [
      pinned(20, 1, 'https://a.com/', { discarded: true }),
      pinned(11, 1, 'https://b.com/'),
      tab(12),
    ]);
    swap.lookup(t.store.get(20));
    await pins.afterFlush([1], new Map([[1, t.store.snapshot(1).tabs]]));
    await settle();

    const l = pins.layoutOf(1);
    expect(l.essentials.map((i) => [i.id, i.tabId])).toEqual([['ia', 20]]);
    expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 20],
      ['ib', 11],
    ]);
    expect(t.moves).toEqual([]);
  });
});

describe('PinManager final review fixes', () => {
  it('drops a second binding to a layout that is already bound to another window', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/', 10)]);
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/')], 2: [pinned(20, 2, 'https://b.com/')] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
      // Corrupt: the session area holds a normal copy of the layout (ignored there), and
      // its binding names that id for window 2.
      session: {
        [ALIVE_KEY]: true,
        [INCOGNITO_LAYOUTS_KEY]: stored([saved], [{ windowId: 2, layoutId: ID(1) }]),
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(pins.layoutOf(1).id).toBe(ID(1));
    expect(pins.layoutOf(2).id).not.toBe(ID(1));
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([10]);
    expect(flattenItems(pins.layoutOf(2)).map((i) => i.tabId)).toEqual([20]);
  });

  it('a give-up recorded while the window showed no pinned tabs ends when they return', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    const abc = () => [
      pinned(10, 1, 'https://a.com/'),
      pinned(11, 1, 'https://b.com/'),
      pinned(12, 1, 'https://c.com/'),
    ];
    const t = setup({
      windows: { 1: abc() },
      session: { [ALIVE_KEY]: true },
      move: async () => {
        throw new Error('Tabs cannot be edited right now');
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    await pins.mutate(1, (l) => ({ ...l, pinned: [...l.pinned].reverse() }));
    await vi.advanceTimersByTimeAsync(3500);
    // The store is briefly empty (no flush yet) when the last retry gives up.
    t.resync(1, []);
    await vi.advanceTimersByTimeAsync(5000);
    expect(t.moves).toHaveLength(8);

    const [a, b, c] = abc() as [TabInfo, TabInfo, TabInfo];
    t.resync(1, [b, a, c]);
    await pins.afterFlush([1]);
    await settle();
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([11, 10, 12]);
  });
});

describe('named windows without pinned tabs', () => {
  it('saves a name and URL evidence, then recovers them with new window and tab ids', async () => {
    const t = setup({ windows: { 1: [tab(1, { url: 'https://work.test/' })] } });
    const first = new PinManager(t.deps);
    await first.loaded;
    await first.mutate(1, (l) => ({ ...l, name: 'Work' }));
    await settle();
    const saved = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(saved.layouts[0]?.tabUrls).toEqual(['https://work.test/']);
    const restored = setup({
      windows: { 7: [tab(70, { windowId: 7, url: 'https://work.test/' })] },
      local: { [LAYOUTS_KEY]: saved },
    });
    const second = new PinManager(restored.deps);
    await second.loaded;
    await settle();
    expect(second.layoutOf(7).name).toBe('Work');
    expect(second.layoutOf(7).id).toBe(first.layoutOf(1).id);
  });

  it('updates evidence after navigation and retains it while a closing window empties', async () => {
    const t = setup({ windows: { 1: [tab(1, { url: 'https://old.test/' })] } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await pins.mutate(1, (l) => ({ ...l, name: 'Work' }));
    t.resync(1, [tab(1, { url: 'https://new.test/' })]);
    await pins.afterFlush([1]);
    t.resync(1, []);
    await pins.afterFlush([1]);
    await settle();
    expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts[0]?.tabUrls).toEqual([
      'https://new.test/',
    ]);
  });

  it('retries a late window whose tab URLs arrive after the first match attempt', async () => {
    // Chrome restores a tab as about:blank and fills in its URL seconds later.
    const saved = layout(1, [], {
      name: 'Work',
      tabUrls: ['https://work.test/', 'https://docs.test/'],
    });
    const t = setup({
      windows: { 2: [tab(20, { windowId: 2, url: 'chrome://newtab/' })] },
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.setWindows([
      { id: 2, focused: false, incognito: false },
      { id: 7, focused: true, incognito: false },
    ]);
    t.resync(7, [
      tab(70, { windowId: 7, url: 'https://work.test/' }),
      tab(71, { windowId: 7, url: 'about:blank' }),
    ]);
    await pins.afterFlush([7]);
    await settle();
    expect(pins.layoutOf(7).name).toBeNull();
    t.resync(7, [
      tab(70, { windowId: 7, url: 'https://work.test/' }),
      tab(71, { windowId: 7, url: 'https://docs.test/' }),
    ]);
    await pins.afterFlush([7]);
    await settle();
    expect(pins.layoutOf(7).name).toBe('Work');
  });

  it('matches a late restored window without pinned tabs', async () => {
    const saved = layout(1, [], { name: 'Work', tabUrls: ['https://work.test/'] });
    const t = setup({
      windows: { 2: [tab(20, { windowId: 2, url: 'chrome://newtab/' })] },
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.setWindows([
      { id: 2, focused: false, incognito: false },
      { id: 7, focused: true, incognito: false },
    ]);
    t.resync(7, [tab(70, { windowId: 7, url: 'https://work.test/' })]);
    await pins.afterFlush([7]);
    await settle();
    expect(pins.layoutOf(7).name).toBe('Work');
  });
});

it('keeps a named window after close and keeps incognito evidence off disk', async () => {
  const t = setup({
    windows: {
      1: [tab(1, { url: 'https://work.test/' })],
      2: [tab(2, { windowId: 2, incognito: true, url: 'https://private.test/' })],
    },
    incognito: [2],
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await pins.mutate(1, (l) => ({ ...l, name: 'Work' }));
  await pins.mutate(2, (l) => ({ ...l, name: 'Private' }));
  await settle();
  expect(JSON.stringify([...t.local.data.values()])).not.toContain('private.test');
  expect(JSON.stringify([...t.session.data.values()])).toContain('private.test');
  pins.onWindowRemoved(1);
  await settle();
  expect(
    (t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts.some((l) => l.name === 'Work'),
  ).toBe(true);
});

it('keeps the full named-window fingerprint when shutdown removes tabs in separate flushes', async () => {
  const urls = ['https://work.test/a', 'https://work.test/b', 'https://work.test/c'];
  const t = setup({ windows: { 1: urls.map((url, i) => tab(i + 1, { url })) } });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await pins.mutate(1, (l) => ({ ...l, name: 'Work' }));
  await settle();
  pins.onWindowClosing(1);
  t.resync(1, [tab(3, { url: urls[2] })]);
  await pins.afterFlush([1]);
  pins.onWindowRemoved(1);
  await settle();
  const saved = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
  expect(saved.layouts[0]?.tabUrls).toEqual(urls);
  const restarted = setup({
    windows: { 7: urls.map((url, i) => tab(i + 10, { windowId: 7, url })) },
    local: { [LAYOUTS_KEY]: saved },
  });
  const recovered = new PinManager(restarted.deps);
  await recovered.loaded;
  await settle();
  expect(recovered.layoutOf(7).name).toBe('Work');
});

describe('layout backups', () => {
  it('binds an independent import while a relevant peer import waits for replacement', async () => {
    const source = pinned(10, 1, 'https://held.test/');
    const peer = pinned(20, 2, 'https://independent.test/');
    const t = setup({ windows: { 1: [source], 2: [peer] } });
    const batch = {};
    const requestResync = vi.fn(() => batch);
    const pins = new PinManager({ ...t.deps, requestResync });
    await pins.loaded;
    await settle();
    const first = pins.layoutOf(1).id;
    const replacement = pins.onReplaced(11, 10);
    const held = layout(9, [], { name: 'Held import', essentials: [item('held', source.url)] });
    const independent = layout(8, [], {
      name: 'Independent import',
      essentials: [item('peer', peer.url)],
    });

    expect(await pins.restoreBackupLayouts([held, independent])).toBe(2);
    expect(pins.layoutOf(1).id).toBe(first);
    expect(pins.layoutOf(2)).toMatchObject({ name: independent.name, essentials: [{ tabId: 20 }] });
    expect(pins.setups().map((s) => s.name)).toEqual([held.name]);
    expect(requestResync).not.toHaveBeenCalled();

    const tail = pinned(11, 1, source.url);
    replacement.lookup(tail);
    t.resync(1, [tail]);
    await pins.afterFlush([1], new Map([[1, [tail]]]));
    expect(pins.isReplacing(1)).toBe(false);
    expect(requestResync).toHaveBeenCalledWith(1, true);
    await pins.afterFlush([1], new Map([[1, [tail]]]), new Set(), () => true, batch);
    await settle();
    expect(pins.layoutOf(1)).toMatchObject({ name: held.name, essentials: [{ tabId: 11 }] });
    expect(pins.setups()).toHaveLength(0);
    const saved = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(saved.bindings).toEqual(
      expect.arrayContaining([1, 2].map((w) => ({ windowId: w, layoutId: pins.layoutOf(w).id }))),
    );
  });

  it.each(['distinct after release', 'tied after release'])(
    'includes a held rival even while its source pin is absent (%s)',
    async (scenario) => {
      const url = 'https://shared.test/';
      const source = pinned(10, 1, url);
      const peer = pinned(20, 2, url);
      const ordinary = tab(12, { windowId: 1, url: 'https://ordinary.test/' });
      const t = setup({ windows: { 1: [source, ordinary], 2: [peer] } });
      const batch = {};
      const requestResync = vi.fn(() => batch);
      const pins = new PinManager({ ...t.deps, requestResync });
      await pins.loaded;
      await settle();
      const first = pins.layoutOf(1).id;
      const second = pins.layoutOf(2).id;
      const replacement = pins.onReplaced(11, 10);
      t.resync(1, [ordinary]);
      await pins.afterFlush([1]);
      const backup = layout(9, [], { name: 'Imported', essentials: [item('shared', url)] });

      expect(await pins.restoreBackupLayouts([backup])).toBe(1);
      expect(pins.layoutOf(1).id).toBe(first);
      expect(pins.layoutOf(2).id).toBe(second);
      const [saved] = pins.setups();
      if (!saved) throw new Error('Expected a manual setup while the rival is held');
      expect(requestResync).not.toHaveBeenCalled();

      const distinct = scenario === 'distinct after release';
      const tail = pinned(11, 1, distinct ? 'https://distinct.test/' : url);
      replacement.lookup(tail);
      t.resync(1, [tail, ordinary]);
      await pins.afterFlush([1], new Map([[1, [tail, ordinary]]]));
      expect(pins.isReplacing(1)).toBe(false);
      expect(requestResync.mock.calls).toEqual([
        [1, true],
        [2, true],
      ]);
      const reads = new Map([
        [1, [tail, ordinary]],
        [2, [peer]],
      ]);
      await pins.afterFlush([1, 2], reads, new Set(), () => true, batch);

      expect(pins.layoutOf(1).id).toBe(first);
      if (distinct) {
        expect(pins.layoutOf(2)).toMatchObject({ id: saved.id, essentials: [{ tabId: 20 }] });
        expect(pins.setups()).toHaveLength(0);
      } else {
        expect(pins.layoutOf(2).id).toBe(second);
        expect(pins.setups()).toEqual([saved]);
        expect(await pins.applySetup(saved.id, 2)).toBeNull();
        expect(pins.layoutOf(2).essentials).toMatchObject([{ homeUrl: url, tabId: null }]);
      }
    },
  );

  it('exports normal layouts, imports fresh dormant setups and leaves live windows alone', async () => {
    const t = setup({ windows: { 1: [pinned(1, 1, 'https://mail.test/')] } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const live = structuredClone(pins.layoutOf(1)) as WindowLayout;
    const exported = await pins.backupLayouts();
    expect(exported).toHaveLength(1);
    expect(flattenItems(exported[0] as WindowLayout)[0]?.tabId).toBeNull();
    expect(await pins.restoreBackupLayouts(exported)).toBe(1);
    expect(pins.layoutOf(1)).toEqual(live);
    const saved = pins.setups();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.id).not.toBe(live?.id);
    await settle();
    const data = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    const restored = data.layouts.find((l) => l.id === saved[0]?.id) as WindowLayout;
    expect(flattenItems(restored)[0]?.tabId).toBeNull();
    expect(flattenItems(restored)[0]?.id).not.toBe(flattenItems(live)[0]?.id);
  });

  it('re-staples open pinned tabs that a restored layout had as Staples', async () => {
    // Fresh install: Chrome kept the pinned tabs, the extension adopted them as plain pins.
    const t = setup({
      windows: { 1: [pinned(1, 1, 'https://mail.test/'), pinned(2, 1, 'https://chat.test/')] },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(pins.layoutOf(1).essentials).toHaveLength(0);
    const backup = layout(9, [item('chat', 'https://chat.test/')], {
      essentials: [item('mail', 'https://mail.test/')],
    });
    expect(await pins.restoreBackupLayouts([backup])).toBe(1);
    await settle();
    const l = pins.layoutOf(1);
    expect(l.essentials.map((i) => i.tabId)).toEqual([1]);
    expect(
      flattenItems(l)
        .map((i) => i.tabId)
        .sort(),
    ).toEqual([1, 2]);
    expect(pins.setups()).toHaveLength(0);
  });

  it('renames an open window whose pinned tabs match a named restored layout', async () => {
    const t = setup({ windows: { 1: [pinned(1, 1, 'https://mail.test/')] } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const backup = layout(9, [item('mail', 'https://mail.test/')], { name: 'Work' });
    expect(await pins.restoreBackupLayouts([backup])).toBe(1);
    await settle();
    expect(pins.layoutOf(1).name).toBe('Work');
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([1]);
    expect(pins.setups()).toHaveLength(0);
  });

  it('never renames a window the user already named', async () => {
    const t = setup({ windows: { 1: [pinned(1, 1, 'https://mail.test/')] } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    await pins.mutate(1, (l) => ({ ...l, name: 'Mine' }));
    await settle();
    const backup = layout(9, [item('mail', 'https://mail.test/')], { name: 'Work' });
    expect(await pins.restoreBackupLayouts([backup])).toBe(1);
    await settle();
    expect(pins.layoutOf(1).name).toBe('Mine');
    expect(pins.setups()).toHaveLength(1);
  });

  it('refuses an import that would evict existing setups', async () => {
    const setups = Array.from({ length: MAX_SETUPS }, (_, i) =>
      layout(i + 1, [item(`i${i}`, 'https://saved.test/')]),
    );
    const t = setup({ windows: {}, local: { [LAYOUTS_KEY]: stored(setups) } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    const before = pins.setups();
    await expect(
      pins.restoreBackupLayouts([layout(99, [item('new', 'https://new.test/')])]),
    ).rejects.toThrow(/room|limit|50/i);
    expect(pins.setups()).toEqual(before);
  });
});

it('does not report a successful backup restore or add setups when storage fails', async () => {
  const t = setup({ windows: {} });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(t.deps.storage.local, 'set').mockRejectedValueOnce(new Error('Disk full'));
  await expect(
    pins.restoreBackupLayouts([layout(99, [item('new', 'https://new.test/')])]),
  ).rejects.toThrow('Disk full');
  expect(pins.setups()).toEqual([]);
});

it('excludes private windows from file backups', async () => {
  const t = setup({
    windows: {
      1: [pinned(1, 1, 'https://public.test/')],
      2: [pinned(2, 2, 'https://secret.test/', { incognito: true })],
    },
    incognito: [2],
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  const layouts = await pins.backupLayouts();
  expect(layouts).toHaveLength(1);
  expect(JSON.stringify(layouts)).not.toContain('secret.test');
});
