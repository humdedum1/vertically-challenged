import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBatcher } from '../src/background/batcher';
import type { CommandDeps } from '../src/background/commands';
import { startBackground } from '../src/background/index';
import { runPinCommand } from '../src/background/pins/commands';
import {
  ALIVE_KEY,
  LATE_KEY,
  LATE_RESTORE_MS,
  MOVING_KEY,
  PinManager,
  type PinManagerDeps,
} from '../src/background/pins/pin-manager';
import { runSyncCommand, type SyncCommandDeps } from '../src/background/sync/commands';
import { holdPrior } from '../src/background/sync/publisher';
import { ChangeSet, TabStore } from '../src/background/tab-store';
import {
  flattenItems,
  INCOGNITO_LAYOUTS_KEY,
  LAYOUTS_KEY,
  type LayoutStore,
  MAX_ITEMS,
  MAX_SETUPS,
  type PinItem,
  parseLayoutStore,
  RECOVERY_KEY,
  type WindowLayout,
} from '../src/shared/layout';
import type { PanelMessage, WorkerMessage } from '../src/shared/protocol';
import type { SavedWindow } from '../src/shared/sessions';
import { encodeDoc, parseSyncDoc, SYNC_VERSION, type SyncDoc } from '../src/shared/sync';
import type { TabInfo, WindowInfo } from '../src/shared/types';
import { TabState } from '../src/sidepanel/tab-state.svelte';
import { tab } from './helpers';

const closeBrowser = vi.hoisted(() => {
  const event = () => ({ addListener: vi.fn() });
  const storage = () => ({
    get: vi.fn(async (_key: unknown): Promise<Record<string, unknown>> => ({})),
    set: vi.fn(async (_items: Record<string, unknown>) => {}),
  });
  return {
    tabs: {
      query: vi.fn(),
      move: vi.fn(async () => {}),
      onCreated: event(),
      onUpdated: event(),
      onRemoved: event(),
      onActivated: event(),
      onMoved: event(),
      onDetached: event(),
      onAttached: event(),
      onReplaced: event(),
    },
    windows: {
      getAll: vi.fn(),
      get: vi.fn(),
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
      connect: vi.fn(),
      getManifest: () => ({ version: '1.0.0' }),
      onStartup: event(),
      onInstalled: event(),
      onMessage: event(),
      onConnect: event(),
    },
    alarms: {
      get: vi.fn(async () => undefined),
      create: vi.fn(async () => {}),
      clear: vi.fn(async () => {}),
      onAlarm: event(),
    },
    storage: { local: storage(), session: storage(), sync: storage(), onChanged: event() },
    sessions: { getRecentlyClosed: vi.fn() },
    action: { onClicked: event(), setBadgeText: vi.fn(async () => {}) },
    sidePanel: { setPanelBehavior: vi.fn(async () => {}) },
    contextMenus: { onClicked: event() },
    commands: { onCommand: event() },
  };
});
vi.mock('wxt/browser', () => ({ browser: closeBrowser }));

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
const CLOSED_KEY = 'vc:closed-windows';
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
    broadcast: (windowId, msg) => sent.push({ windowId, msg }),
    notice: (windowId, text) => notices.push({ windowId, text }),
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

  async function synced(
    window: SavedWindow = plain,
    version: 1 | 2 = 2,
    local: Record<string, unknown> = {},
  ) {
    const t = setup({ windows: { 1: [], 2: [], 3: [] }, incognito: [3], local });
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
    return { ...deps, act, local: t.local };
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

  it.each(['open', 'apply'] as const)(
    '%s at the setup limit keeps every saved setup',
    async (action) => {
      const saved = Array.from({ length: MAX_SETUPS }, (_, i) =>
        layout(i + 1, [item(`s${i}`, `https://saved${i}.test/`)], { lastUsed: i + 1 }),
      );
      const t = await synced(
        {
          ...plain,
          look: { name: 'Research', themeId: 'nord' },
          tabs: [{ url: 'https://pinned.test/', title: 'Pinned', pinned: true, group: null }],
          layout: { essentials: [0], pinned: [] },
        },
        2,
        { [LAYOUTS_KEY]: stored(saved) },
      );
      await t.pins.loaded;
      const before = t.pins.setups().map((s) => s.id);
      expect(before).toHaveLength(MAX_SETUPS);
      expect(await t.act(action)).toBe(
        action === 'open' ? null : 'Added “Display name” to this window',
      );
      await settle();
      expect(t.pins.layoutOf(action === 'open' ? 2 : 1)).toMatchObject({
        name: 'Research',
        themeId: 'nord',
        essentials: [{ homeUrl: 'https://pinned.test/' }],
      });
      expect(t.pins.setups().map((s) => s.id)).toEqual(before);
      const persisted = (t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts.map((l) => l.id);
      for (const id of before) expect(persisted).toContain(id);
    },
  );

  it('keep at the setup limit says Window setups is full and keeps every saved setup', async () => {
    const saved = Array.from({ length: MAX_SETUPS }, (_, i) =>
      layout(i + 1, [item(`s${i}`, `https://saved${i}.test/`)], { lastUsed: i + 1 }),
    );
    const t = await synced(
      {
        ...plain,
        tabs: [{ url: 'https://pinned.test/', title: 'Pinned', pinned: true, group: null }],
        layout: { essentials: [0], pinned: [] },
      },
      2,
      { [LAYOUTS_KEY]: stored(saved) },
    );
    await t.pins.loaded;
    const before = t.pins.setups().map((s) => s.id);
    expect(await t.act('keep')).toBe(
      'Window setups is full. Delete a saved setup before keeping “Display name”.',
    );
    await settle();
    expect(t.pins.setups().map((s) => s.id)).toEqual(before);
    expect(t.keepSession).not.toHaveBeenCalled();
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

const disk = (t: ReturnType<typeof setup>) => t.local.data.get(LAYOUTS_KEY) as LayoutStore;

describe('PinManager loading', () => {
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

  it('publishes only setups another device can read back', async () => {
    const emptyFolder = {
      kind: 'folder' as const,
      id: 'fe',
      name: 'Empty',
      icon: 'folder' as const,
      collapsed: false,
      children: [],
    };
    const t = setup({
      windows: {},
      local: {
        [LAYOUTS_KEY]: stored([
          layout(1, [], { name: 'Named only' }),
          layout(2, [], { themeId: 'custom-abc' }),
          layout(3, [], { pinned: [emptyFolder] }),
        ]),
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const published = pins.syncWorkspaces();
    expect(published.map((w) => w.id).sort()).toEqual([ID(1), ID(2)]);
    const doc: SyncDoc = {
      v: SYNC_VERSION,
      device: { id: 'local00000', name: 'Here', os: 'linux' },
      updatedAt: 1,
      workspaces: published,
      sessions: [],
      omitted: { workspaces: 0, sessions: 0 },
    };
    const read = parseSyncDoc(JSON.parse(JSON.stringify(doc)));
    expect(read?.workspaces.map((w) => w.id)).toEqual(published.map((w) => w.id));
  });

  it('preserves window associations after an update clears session storage', async () => {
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

    expect(pins.layoutOf(1)).toEqual(a);
    expect(pins.layoutOf(2)).toEqual(b);
    expect(pins.setups()).toEqual([]);
    expect(t.session.data.get(ALIVE_KEY)).toBe(true);
    expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).bindings).toEqual([
      { windowId: 1, layoutId: a.id },
      { windowId: 2, layoutId: b.id },
    ]);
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

  it('drops an empty unnamed layout after a browser restart (#79)', async () => {
    const empty = layout(1, []);
    const named = layout(2, [], { name: 'Work' });
    const styled = layout(3, [], { accent: 'red' });
    const withPins = layout(4, [item('ia', 'https://a.com/')]);
    const t = setup({
      windows: { 7: [tab(12, { windowId: 7, url: 'chrome://newtab/' })] },
      local: {
        [LAYOUTS_KEY]: stored(
          [empty, named, styled, withPins],
          [{ windowId: 1, layoutId: empty.id }],
        ),
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(pins.setups().map((s) => s.id)).toEqual([ID(4), ID(3), ID(2)]);
    const persisted = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(persisted.layouts.map((l) => l.id)).not.toContain(ID(1));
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
  it('rebinds a stamped Firefox setup after an explicit last-tab close settles', async () => {
    const saved = layout(1, [
      item('closing', 'https://a.com/', 10),
      item('dormant', 'https://b.com/'),
    ]);
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/')] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true },
    });
    let stamp: string | undefined;
    t.deps.windowIdentity = {
      get: async () => stamp,
      set: async (id, value) => {
        if (id === 1) stamp = value;
      },
    };
    const removal = Promise.withResolvers<void>();
    t.deps.tabsApi.remove = () => removal.promise;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(stamp).toBeDefined();

    const close = pins.closePin(10, 1, false, 'closing');
    await vi.advanceTimersByTimeAsync(0);
    pins.onTabRemoved(10, 1);
    pins.onWindowRemoved(1);
    await vi.advanceTimersByTimeAsync(0);
    removal.resolve();
    await close;

    t.setWindows([{ id: 2, incognito: false, focused: true }]);
    t.resync(2, [tab(20, { windowId: 2, url: 'https://a.com/' })]);
    await pins.afterFlush([2]);
    expect(pins.layoutOf(2).id).toBe(ID(1));
    expect(flattenItems(pins.layoutOf(2)).map((row) => [row.id, row.tabId])).toEqual([
      ['dormant', null],
    ]);
  });

  it.each([false, true])(
    'keeps a stamped Firefox reopen from giving a folder pin to a dormant Staple (wake: %s)',
    async (wake) => {
      const closed = layout(1, [], {
        essentials: [item('ess', 'https://a.com/')],
        pinned: [
          {
            kind: 'folder',
            id: 'f1',
            name: 'Work',
            icon: 'work',
            collapsed: false,
            children: [item('inner', 'https://a.com/', 11)],
          },
        ],
      });
      const t = setup({
        windows: { 1: [pinned(11, 1, 'https://a.com/')] },
        local: { [LAYOUTS_KEY]: stored([closed], [{ windowId: 1, layoutId: ID(1) }]) },
        session: { [ALIVE_KEY]: true },
      });
      const values = new Map<number, unknown>();
      t.deps.windowIdentity = {
        get: async (id) => values.get(id),
        set: async (id, value) => void values.set(id, value),
      };
      let pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      pins.onWindowRemoved(1);
      await settle();
      t.setWindows([]);
      if (wake) {
        pins = new PinManager(t.deps);
        await pins.loaded;
      }

      values.set(2, values.get(1));
      t.setWindows([{ id: 2, incognito: false, focused: true }]);
      t.resync(2, [pinned(20, 2, 'https://a.com/')]);
      await pins.afterFlush([2]);
      await settle();
      expect(pins.layoutOf(2).id).toBe(ID(1));
      expect(flattenItems(pins.layoutOf(2)).map((i) => [i.id, i.tabId])).toEqual([
        ['ess', null],
        ['inner', 20],
      ]);
    },
  );

  it('refreshes Firefox close evidence after the window was stamped', async () => {
    const saved = layout(1, [], {
      essentials: [item('ess', 'https://a.com/', 10)],
      pinned: [
        {
          kind: 'folder',
          id: 'f1',
          name: 'Work',
          icon: 'work',
          collapsed: false,
          children: [item('inner', 'https://b.com/', 11)],
        },
      ],
    });
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://a.com/'), pinned(11, 1, 'about:blank')] },
      local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const values = new Map<number, unknown>();
    t.deps.windowIdentity = {
      get: async (id) => values.get(id),
      set: async (id, value) => void values.set(id, value),
    };
    let pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(values.get(1)).toBeDefined();
    // After the stamp: the blank pin navigates and a new pin is added.
    t.resync(1, [
      pinned(10, 1, 'https://a.com/'),
      pinned(11, 1, 'https://b.com/'),
      pinned(12, 1, 'https://c.com/'),
    ]);
    await pins.afterFlush([1]);
    await settle();
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([10, 11, 12]);
    // Closed without a frozen snapshot, as after an event-page wake.
    pins.onWindowRemoved(1);
    await settle();
    t.setWindows([]);
    pins = new PinManager(t.deps);
    await pins.loaded;

    values.set(2, values.get(1));
    t.setWindows([{ id: 2, incognito: false, focused: true }]);
    t.resync(2, [
      pinned(20, 2, 'https://a.com/'),
      pinned(21, 2, 'https://b.com/'),
      pinned(22, 2, 'https://c.com/'),
    ]);
    await pins.afterFlush([2]);
    await settle();
    const items = flattenItems(pins.layoutOf(2));
    expect(pins.layoutOf(2).id).toBe(ID(1));
    expect(items.map((i) => i.tabId)).toEqual([20, 21, 22]);
    expect(items.slice(0, 2).map((i) => i.id)).toEqual(['ess', 'inner']);
  });

  it('ignores malformed stored close evidence for a stamped Firefox reopen', async () => {
    const saved = layout(1, [item('only', 'https://a.com/')]);
    const t = setup({
      windows: {},
      windowList: [],
      local: { [LAYOUTS_KEY]: stored([saved], []) },
      session: {
        [ALIVE_KEY]: true,
        [CLOSED_KEY]: {
          v: 3,
          candidates: [{ windowId: 1, layoutId: ID(1), evidence: { contents: '{}', owners: [] } }],
        },
      },
    });
    const values = new Map<number, unknown>([[2, `1:${ID(1)}`]]);
    t.deps.windowIdentity = {
      get: async (id) => values.get(id),
      set: async (id, value) => void values.set(id, value),
    };
    const pins = new PinManager(t.deps);
    await pins.loaded;
    t.setWindows([{ id: 2, incognito: false, focused: true }]);
    t.resync(2, [pinned(20, 2, 'https://a.com/')]);
    await pins.afterFlush([2]);
    await settle();
    expect(pins.layoutOf(2).id).toBe(ID(1));
    expect(flattenItems(pins.layoutOf(2)).map((i) => [i.id, i.tabId])).toEqual([['only', 20]]);
  });

  it.each([
    ['empty rows', '[]'],
    ['empty URL', JSON.stringify([['', true]])],
    ['extra tuple element', JSON.stringify([['https://a.com/', true, 1]])],
  ])('falls back to pairing when stored close evidence has %s', async (_name, contents) => {
    const saved = layout(1, [item('only', 'https://a.com/')]);
    const owners = contents === '[]' ? [] : ['only'];
    const t = setup({
      windows: {},
      windowList: [],
      local: { [LAYOUTS_KEY]: stored([saved], []) },
      session: {
        [ALIVE_KEY]: true,
        [CLOSED_KEY]: {
          v: 3,
          candidates: [{ windowId: 1, layoutId: ID(1), evidence: { contents, owners } }],
        },
      },
    });
    const values = new Map<number, unknown>([[2, `1:${ID(1)}`]]);
    t.deps.windowIdentity = {
      get: async (id) => values.get(id),
      set: async (id, value) => void values.set(id, value),
    };
    const pins = new PinManager(t.deps);
    await pins.loaded;
    t.setWindows([{ id: 2, incognito: false, focused: true }]);
    t.resync(2, [pinned(20, 2, 'https://a.com/')]);
    await pins.afterFlush([2]);
    await settle();
    expect(pins.layoutOf(2).id).toBe(ID(1));
    expect(flattenItems(pins.layoutOf(2)).map((i) => [i.id, i.tabId])).toEqual([['only', 20]]);
  });

  describe('after the identity stamp', () => {
    const evidence = (t: ReturnType<typeof setup>) =>
      (
        t.session.data.get(CLOSED_KEY) as {
          contents: { windowId: number; contents: string; owners: (string | null)[] }[];
        }
      ).contents.find((c) => c.windowId === 1);

    async function stamped(pins: { id: string; url: string; tabId: number }[]) {
      const saved = layout(
        1,
        pins.map((p) => item(p.id, p.url, p.tabId)),
      );
      const t = setup({
        windows: { 1: pins.map((p) => pinned(p.tabId, 1, p.url)) },
        local: { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: ID(1) }]) },
        session: { [ALIVE_KEY]: true },
      });
      const set = vi.fn(async () => {});
      t.deps.windowIdentity = { get: async () => undefined, set };
      const manager = new PinManager(t.deps);
      await manager.loaded;
      await settle();
      return { t, manager, set };
    }

    it('writes the stamp once across later flushes', async () => {
      const { t, manager, set } = await stamped([{ id: 'a', url: 'https://a.com/', tabId: 10 }]);
      expect(set).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 3; i++) {
        t.resync(1, [pinned(10, 1, 'https://a.com/'), tab(11 + i, { windowId: 1 })]);
        await manager.afterFlush([1]);
        await settle();
      }
      expect(set).toHaveBeenCalledTimes(1);
    });

    it('follows an owner swap between duplicate-URL pins', async () => {
      const url = 'https://dup.test/';
      const { t, manager, set } = await stamped([
        { id: 'x', url, tabId: 10 },
        { id: 'y', url, tabId: 11 },
      ]);
      expect(evidence(t)?.owners).toEqual(['x', 'y']);
      t.resync(1, [pinned(11, 1, url), pinned(10, 1, url)]);
      await manager.afterFlush([1]);
      await settle();
      expect(evidence(t)?.owners).toEqual(['y', 'x']);
      expect(set).toHaveBeenCalledTimes(1);
    });

    it('drops a removed pin from the close evidence', async () => {
      const { t, manager, set } = await stamped([
        { id: 'a', url: 'https://a.com/', tabId: 10 },
        { id: 'b', url: 'https://b.com/', tabId: 11 },
      ]);
      expect(evidence(t)?.owners).toEqual(['a', 'b']);
      t.resync(1, [pinned(11, 1, 'https://b.com/')]);
      await manager.afterFlush([1]);
      await settle();
      expect(JSON.parse(evidence(t)?.contents ?? '[]')).toEqual([['https://b.com/', true]]);
      expect(evidence(t)?.owners).toEqual(['b']);
      expect(set).toHaveBeenCalledTimes(1);
    });
  });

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

  it.each([false, true])(
    're-attaches a stamped Firefox window after 61 seconds (wake: %s)',
    async (wake) => {
      const closed = layout(1, [], {
        essentials: [item('ess', 'https://a.com/', 10)],
        pinned: [
          {
            kind: 'folder',
            id: 'f1',
            name: 'Work',
            icon: 'work',
            collapsed: false,
            children: [item('inner', 'https://b.com/', 11)],
          },
        ],
      });
      const t = setup({
        windows: { 1: [pinned(10, 1, 'https://a.com/'), pinned(11, 1, 'https://b.com/')] },
        local: { [LAYOUTS_KEY]: stored([closed], [{ windowId: 1, layoutId: ID(1) }]) },
        session: { [ALIVE_KEY]: true },
      });
      const values = new Map<number, unknown>();
      t.deps.windowIdentity = {
        get: async (id) => values.get(id),
        set: async (id, value) => void values.set(id, value),
      };
      let now = 100_000;
      t.deps.now = () => now;
      let pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      expect(pins.layoutOf(1).id).toBe(ID(1));

      pins.onWindowRemoved(1);
      await settle();
      now += 61_000;
      t.setWindows([]);
      if (wake) {
        pins = new PinManager(t.deps);
        await pins.loaded;
      }
      values.set(3, values.get(1));
      t.setWindows([{ id: 3, incognito: true, focused: true }]);
      t.resync(3, [pinned(30, 3, 'https://a.com/', { incognito: true })]);
      await pins.afterFlush([3]);
      expect(pins.layoutOf(3).incognito).toBe(true);
      expect(pins.layoutOf(3).essentials).toEqual([]);
      expect(pins.setups().map(({ id }) => id)).toEqual([ID(1)]);

      values.set(2, values.get(1));
      // Reopen closed window: same pinned tabs, new window and tab ids.
      t.setWindows([{ id: 2, incognito: false, focused: true }]);
      t.resync(2, [pinned(20, 2, 'https://a.com/'), pinned(21, 2, 'about:blank')]);
      await pins.afterFlush([2]);
      expect(pins.layoutOf(2).id).toBe(ID(1));
      expect(flattenItems(pins.layoutOf(2)).map((i) => i.tabId)).toEqual([20, null]);
      now += 5_000;
      t.resync(2, [pinned(20, 2, 'https://a.com/'), pinned(21, 2, 'https://b.com/')]);
      await pins.afterFlush([2]);
      await settle();

      const l = pins.layoutOf(2);
      expect(l.id).toBe(ID(1));
      expect(l.essentials.map((i) => [i.id, i.tabId])).toEqual([['ess', 20]]);
      expect(l.pinned[0]).toMatchObject({ kind: 'folder', id: 'f1' });
      expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
        ['ess', 20],
        ['inner', 21],
      ]);
      expect(pins.setups()).toEqual([]);

      pins.onWindowRemoved(2);
      await settle();
      // A subsequent close is identified only by the stamp on that window.
      values.set(4, values.get(1));
      values.set(5, values.get(2));
      t.setWindows([
        { id: 4, incognito: false, focused: false },
        { id: 5, incognito: false, focused: true },
      ]);
      t.resync(4, [pinned(40, 4, 'https://a.com/')]);
      t.resync(5, [pinned(50, 5, 'https://a.com/'), pinned(51, 5, 'https://b.com/')]);
      await pins.afterFlush([4, 5]);
      expect(pins.layoutOf(4).essentials).toEqual([]);
      expect(pins.layoutOf(5).id).toBe(ID(1));
    },
  );

  function closedWindows(identical = false) {
    const a = layout(1, [], { essentials: [item('ia', 'https://pin.test/', 10)] });
    const b = layout(2, [], { essentials: [item('ib', 'https://pin.test/', 20)] });
    const aTabs: [TabInfo, TabInfo] = [
      pinned(10, 1, 'https://pin.test/'),
      tab(11, { windowId: 1, url: 'https://a.test/' }),
    ];
    const bTabs = [
      pinned(20, 2, 'https://pin.test/'),
      tab(21, { windowId: 2, url: identical ? 'https://a.test/' : 'https://b.test/' }),
    ];
    const t = setup({
      windows: { 1: aTabs, 2: bTabs, 3: [pinned(30, 3, 'https://pin.test/', { pinned: false })] },
      local: {
        [LAYOUTS_KEY]: stored(
          [a, b],
          [
            { windowId: 1, layoutId: a.id },
            { windowId: 2, layoutId: b.id },
          ],
        ),
      },
      session: { [ALIVE_KEY]: true },
    });
    let now = 100_000;
    t.deps.now = () => now;
    const normal = (id: number) => ({ id, incognito: false, focused: false });
    const browserTabs = (tabs: TabInfo[]) =>
      tabs.map((t, index) => ({
        ...t,
        index,
        highlighted: t.active,
        selected: t.active,
        frozen: false,
        autoDiscardable: true,
        lastAccessed: t.lastAccessed ?? 0,
      }));
    const entry = (id: string, tabs: TabInfo[], lastModified: number) => ({
      lastModified,
      window: {
        sessionId: id,
        incognito: false,
        alwaysOnTop: false,
        focused: false,
        tabs: browserTabs(tabs).map((t) => ({ ...t, id: undefined, windowId: 0 })),
      },
    });
    const entries: ReturnType<typeof entry>[] = [];
    const snapshot = vi.fn(async () => entries.slice());
    t.deps.recentlyClosed = snapshot;
    t.deps.liveWindows = async () =>
      t.deps.windows().map((w) => ({ ...w, tabs: t.store.snapshot(w.id).tabs }));
    const close = (pins: PinManager, id: number, browserClosedTabs = id === 1 ? aTabs : bTabs) => {
      entries.unshift(entry(id === 1 ? 'closed-a' : 'closed-b', browserClosedTabs, now / 1000));
      t.setWindows(t.deps.windows().filter((w) => w.id !== id));
      t.resync(id, []);
      pins.onWindowRemoved(id);
    };
    const reopen = async (pins: PinManager, sessionId: string, id: number) => {
      const from = entries.find((s) => s.window.sessionId === sessionId);
      if (!from) throw new Error('Unknown browser session');
      const tabs = from.window.tabs.map((t, i) => ({ ...t, id: id * 10 + i, windowId: id }));
      const restore = async () => {
        t.setWindows([...t.deps.windows(), normal(id)]);
        t.resync(id, tabs);
        entries.splice(entries.indexOf(from), 1);
        return {
          lastModified: now / 1000,
          window: {
            id,
            alwaysOnTop: false,
            focused: true,
            incognito: false,
            tabs: browserTabs(tabs),
          },
        };
      };
      await pins.restoreRecentlyClosed(sessionId, restore);
      await pins.afterFlush([id]);
      await settle();
    };
    return {
      ...t,
      a,
      b,
      aTabs,
      close,
      reopen,
      normal,
      entries,
      snapshot,
      advance: (ms: number) => (now += ms),
    };
  }

  function closeEvidence(t: ReturnType<typeof setup>) {
    return t.session.data.get(CLOSED_KEY) as {
      candidates: { layoutId: string; sessionId: string }[];
      contents: { windowId: number; contents: string }[];
      seen: string[];
    };
  }

  it.each(['held', 'incomplete'])(
    'rejects close evidence after a %s browser read',
    async (read) => {
      vi.clearAllMocks();
      const { tabs, windows, sessions, storage } = closeBrowser;
      const source = { ...pinned(10, 1, 'https://pin.test/'), index: 0 };
      const win = { id: 1, incognito: false, focused: true };
      const saved = layout(1, [], { essentials: [item('ia', source.url, source.id)] });
      windows.getAll.mockResolvedValue([win]);
      windows.get.mockResolvedValue(win);
      tabs.query.mockResolvedValue([source]);
      sessions.getRecentlyClosed.mockResolvedValue([]);
      storage.local.get.mockImplementation(async (key) =>
        key === LAYOUTS_KEY
          ? { [LAYOUTS_KEY]: stored([saved], [{ windowId: 1, layoutId: saved.id }]) }
          : {},
      );
      storage.session.get.mockImplementation(async (key) =>
        key === ALIVE_KEY ? { [ALIVE_KEY]: true } : {},
      );
      const closeRecord = () =>
        storage.session.set.mock.calls
          .flatMap(([data]) => (CLOSED_KEY in data ? [data[CLOSED_KEY]] : []))
          .at(-1);
      startBackground();
      await settle();
      expect(closeRecord()).toMatchObject({ contents: [{ windowId: 1 }] });

      if (read === 'held') tabs.query.mockRejectedValue(new Error('Query failed'));
      else tabs.query.mockResolvedValue([source, { ...source, id: undefined, index: 1 }]);
      tabs.onUpdated.addListener.mock.lastCall?.[0](source.id, { pinned: true }, source);
      await settle();
      expect(tabs.query).toHaveBeenCalledWith({ windowId: 1 });

      // The closed entry matches the last available tabs, but that read cannot prove ownership.
      windows.getAll.mockResolvedValue([]);
      sessions.getRecentlyClosed.mockResolvedValue([
        {
          lastModified: Math.floor(Date.now() / 1000),
          window: { sessionId: 'closed-a', incognito: false, tabs: [source] },
        },
      ]);
      for (const [listener] of windows.onRemoved.addListener.mock.calls) listener(1);
      await settle();
      expect(closeRecord()).toMatchObject({ seen: ['closed-a'], candidates: [] });
    },
  );

  it.each(['pending resync', 'missing ordered tab'])(
    'rejects a close snapshot with a %s even when cached evidence matches',
    async (reason) => {
      const t = closedWindows();
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      expect(closeEvidence(t).contents).toContainEqual(expect.objectContaining({ windowId: 1 }));
      const pending = new ChangeSet();
      if (reason === 'pending resync') pending.resync.add(1);
      pins.onWindowClosing(1, (id) => {
        if (reason === 'missing ordered tab') {
          const snapshot = t.store.snapshot(id);
          vi.spyOn(t.store, 'snapshot').mockReturnValueOnce({
            ...snapshot,
            order: [...snapshot.order, 99],
          });
        }
        return t.store.closeSnapshot(id, pending);
      });
      t.close(pins, 1);
      await settle();
      expect(closeEvidence(t)).toMatchObject({ seen: ['closed-a'], candidates: [] });
    },
  );

  it.each(['cached', 'fresh', 'unavailable'])('handles %s close evidence', async (source) => {
    const t = closedWindows();
    if (source !== 'cached') t.resync(1, []);
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(closeEvidence(t).contents.some((row) => row.windowId === 1)).toBe(source === 'cached');
    if (source === 'fresh') {
      // The store has tabs, but the pin manager has not received the flush yet.
      t.resync(1, t.aTabs);
      pins.onWindowClosing(1, (id) => t.store.closeSnapshot(id));
    }
    t.close(pins, 1);
    await settle();
    expect(pins.setups()).toContainEqual(expect.objectContaining({ id: t.a.id }));
    expect(closeEvidence(t)).toMatchObject({
      seen: ['closed-a'],
      candidates:
        source === 'unavailable'
          ? []
          : [expect.objectContaining({ layoutId: t.a.id, sessionId: 'closed-a' })],
    });
  });

  it('binds a reopened setup from Recovery once', async () => {
    const t = closedWindows();
    const others = Array.from({ length: MAX_SETUPS }, (_, n) =>
      layout(n + 3, [], { name: `Setup ${n + 3}` }),
    );
    t.local.data.set(
      LAYOUTS_KEY,
      stored(
        [t.a, t.b, ...others],
        [
          { windowId: 1, layoutId: t.a.id },
          { windowId: 2, layoutId: t.b.id },
        ],
      ),
    );
    let pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.close(pins, 1);
    await settle();
    expect(pins.setups()).toContainEqual(expect.objectContaining({ id: t.a.id, recovered: true }));
    expect(t.local.data.get(RECOVERY_KEY)).toMatchObject({
      layouts: [expect.objectContaining({ id: t.a.id })],
    });

    await t.reopen(pins, 'closed-a', 4);
    pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(pins.layoutOf(4)).toMatchObject({ id: t.a.id, essentials: [{ id: 'ia', tabId: 40 }] });
    expect(pins.setups().some(({ id }) => id === t.a.id)).toBe(false);
    expect(disk(t).layouts.filter(({ id }) => id === t.a.id)).toHaveLength(1);
    expect(disk(t).bindings.filter(({ layoutId }) => layoutId === t.a.id)).toEqual([
      { windowId: 4, layoutId: t.a.id },
    ]);
    expect(t.local.data.get(RECOVERY_KEY)).toMatchObject({ layouts: [] });
    expect(closeEvidence(t).candidates).toEqual([]);
  });

  it('retries a failed session write carrying a close candidate', async () => {
    const t = closedWindows();
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const write = t.session.set;
    const attempt = vi.spyOn(t.session, 'set').mockImplementation(async (data) => {
      if (CLOSED_KEY in data) {
        attempt.mockImplementation(write);
        throw new Error('Session write failed');
      }
      await write(data);
    });
    t.close(pins, 1);
    await vi.advanceTimersByTimeAsync(250);
    const record = {
      seen: ['closed-a'],
      candidates: [expect.objectContaining({ layoutId: t.a.id, sessionId: 'closed-a' })],
    };
    expect(attempt).toHaveBeenCalledWith(
      expect.objectContaining({ [CLOSED_KEY]: expect.objectContaining(record) }),
    );
    expect(closeEvidence(t).candidates).toEqual([]);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(closeEvidence(t).candidates).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(closeEvidence(t)).toMatchObject(record);
  });

  it.each([false, true])('uses live peer evidence on wake (duplicate: %s)', async (duplicate) => {
    const t = closedWindows(duplicate);
    await new PinManager(t.deps).loaded;
    await settle();
    const peer = { ...t.normal(2), tabs: t.store.snapshot(2).tabs };
    const restoreStore = (windows: WindowInfo[]) => {
      t.setWindows(windows);
      t.resync(2, peer.tabs);
    };
    const windows = t.deps.windows().filter((w) => w.id !== 1);
    t.deps.ready = Promise.resolve().then(() => restoreStore(windows));
    t.resync(1, []);
    t.resync(2, []);
    if (duplicate) t.setWindows([]);
    t.deps.liveWindows = async () => [peer];
    const pins = new PinManager(t.deps);
    t.close(pins, 1);
    await settle();
    expect(closeEvidence(t).seen).toEqual(['closed-a']);
    expect(closeEvidence(t).candidates.map((c) => c.sessionId)).toEqual(
      duplicate ? [] : ['closed-a'],
    );
    expect(pins.setups().map((s) => s.id)).toContain(t.a.id);
  });

  it('still vetoes a live duplicate missing from the cached window list', async () => {
    const t = closedWindows(true);
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const peer = { ...t.normal(2), tabs: t.store.snapshot(2).tabs };
    t.setWindows(t.deps.windows().filter((w) => w.id !== peer.id));
    t.deps.liveWindows = async () => [peer];
    t.close(pins, 1);
    await settle();
    expect(closeEvidence(t).seen).toEqual(['closed-a']);
    expect(closeEvidence(t).candidates).toEqual([]);
  });

  it.each(['many tabs', 'long URL', 'blank URL', 'possible duplicate'])(
    'uses known peer tab positions even when the full fingerprint is unavailable (%s)',
    async (peer) => {
      const t = closedWindows();
      const tabs = [
        pinned(30, 3, peer === 'possible duplicate' ? t.aTabs[0].url : 'https://other.test/'),
        tab(31, {
          windowId: 3,
          url: peer === 'long URL' ? `https://other.test/#${'x'.repeat(33_000)}` : '',
        }),
      ];
      t.resync(
        3,
        peer === 'many tabs'
          ? Array.from({ length: MAX_ITEMS + 1 }, (_, i) =>
              tab(1000 + i, { windowId: 3, url: 'https://other.test/' }),
            )
          : tabs,
      );
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      t.close(pins, 1);
      await settle();
      expect(closeEvidence(t).seen).toEqual(['closed-a']);
      expect(closeEvidence(t).candidates.map((c) => c.sessionId)).toEqual(
        peer === 'possible duplicate' ? [] : ['closed-a'],
      );
    },
  );

  it.each([
    [true, false],
    [false, false],
    [true, true],
  ])('PR #35 ownership, same URL (%s), wake after 61 seconds (%s)', async (sameUrl, wake) => {
    const t = closedWindows();
    const url = t.aTabs[0].url;
    const folderItem = item('inner', url, 10);
    const staple = item('staple', sameUrl ? url : 'https://other.test/');
    const a = layout(1, [], {
      essentials: [staple],
      pinned: [
        {
          kind: 'folder',
          id: 'owner',
          name: 'Folder',
          icon: 'folder',
          collapsed: false,
          children: [folderItem],
        },
      ],
    });
    // Set up an already bound window with a real live folder item and a dormant Staple.
    t.local.data.set(LAYOUTS_KEY, stored([a], [{ windowId: 1, layoutId: a.id }]));
    let pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(flattenItems(pins.layoutOf(1)).map((i) => [i.id, i.tabId])).toEqual([
      ['staple', null],
      ['inner', 10],
    ]);
    t.close(pins, 1);
    await settle();
    expect(closeEvidence(t).candidates).toMatchObject([{ layoutId: a.id, sessionId: 'closed-a' }]);
    if (wake) {
      t.advance(61_000);
      pins = new PinManager(t.deps);
      await pins.loaded;
    }
    await t.reopen(pins, 'closed-a', 4);
    expect(pins.layoutOf(4).id).toBe(a.id);
    expect(flattenItems(pins.layoutOf(4)).map((i) => [i.id, i.tabId])).toEqual([
      ['staple', null],
      ['inner', 40],
    ]);
    const create = vi.spyOn(t.deps.tabsApi, 'create');
    expect(await pins.openItem(4, 'inner')).toBe(false);
    expect(create).not.toHaveBeenCalled();
  });

  it('PR #35 preserves each original owner across duplicate live pin URLs', async () => {
    const t = closedWindows();
    const [first, ordinary] = t.aTabs;
    const second = { ...first, id: 12 };
    const tabs = [second, first, ordinary];
    t.resync(1, tabs);
    const a = layout(1, [item('first', first.url, first.id), item('second', first.url, second.id)]);
    t.local.data.set(LAYOUTS_KEY, stored([a], [{ windowId: 1, layoutId: a.id }]));
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.close(pins, 1, tabs);
    await settle();
    await t.reopen(pins, 'closed-a', 4);
    expect(Object.fromEntries(flattenItems(pins.layoutOf(4)).map((i) => [i.id, i.tabId]))).toEqual({
      first: 41,
      second: 40,
    });
  });

  it.each([
    [true, false],
    [false, false],
    [true, true],
  ])(
    'PR #35 stale snapshot, peer starts with a setup (%s), worker wakes (%s)',
    async (hasSetup, wake) => {
      const t = closedWindows(true);
      // Start with identical ordinary tabs. A name alone is enough to persist a setup.
      const a = layout(1, [], { name: 'A' });
      const b = layout(2, [], { name: hasSetup ? 'B' : null });
      const ordinary = t.aTabs.map((t) => ({ ...t, pinned: false }));
      t.resync(1, ordinary);
      t.resync(
        2,
        ordinary.map((t) => ({ ...t, id: t.id + 10, windowId: 2 })),
      );
      t.local.data.set(
        LAYOUTS_KEY,
        stored(
          [a, b],
          [
            { windowId: 1, layoutId: a.id },
            { windowId: 2, layoutId: b.id },
          ],
        ),
      );
      let pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      await pins.mutate(2, (l) => ({ ...l, name: null }));
      t.resync(2, [tab(21, { windowId: 2, url: 'https://different.test/' })]);
      await pins.afterFlush([2]);
      await settle();
      expect(pins.layoutOf(2)).toMatchObject({ name: null, pinned: [], essentials: [] });
      expect(t.deps.windows().map((w) => w.id)).toContain(2);
      expect(t.store.snapshot(2).tabs.map((t) => t.url)).toEqual(['https://different.test/']);
      const { contents } = closeEvidence(t);
      expect(contents.find((c) => c.windowId === 2)).toBeUndefined();
      if (wake) {
        pins = new PinManager(t.deps);
        await pins.loaded;
        await settle();
        expect(closeEvidence(t).contents.some((c) => c.windowId === 2)).toBe(false);
      }
      t.close(pins, 1, ordinary);
      await settle();
      expect(closeEvidence(t).seen).toEqual(['closed-a']);
      expect(closeEvidence(t).candidates.map((c) => c.sessionId)).toEqual(['closed-a']);
      expect(pins.setups().map((s) => s.id)).toContain(a.id);
      await t.reopen(pins, 'closed-a', 4);
      expect(pins.layoutOf(4).id).toBe(a.id);
    },
  );

  it('PR #35 retains the duplicate veto while a closing peer partially flushes', async () => {
    const t = closedWindows(true);
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    pins.onWindowClosing(2, (id) => t.store.closeSnapshot(id));
    t.resync(2, t.store.snapshot(2).tabs.slice(1));
    await pins.afterFlush([2]);
    t.close(pins, 1);
    await settle();
    expect(closeEvidence(t).seen).toEqual(['closed-a']);
    expect(closeEvidence(t).candidates).toEqual([]);
    expect(pins.setups().map((s) => s.id)).toContain(t.a.id);
  });

  it.each([false, true])(
    'PR #35 pending navigation, batch flushed before close (%s)',
    async (flushFirst) => {
      const t = closedWindows();
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      const old = t.aTabs[1];
      const navigated = { ...old, url: 'https://a.test/new' };
      const changes = new ChangeSet();
      const batcher = createBatcher(async () => {
        const patches = t.store.apply(changes, new Map());
        await pins.afterFlush(patches.map((p) => p.windowId));
      });
      const cached = () => closeEvidence(t).contents.find((c) => c.windowId === 1)?.contents;
      expect(cached()).toContain(old.url);
      changes.upserts.set(old.id, navigated);
      batcher.schedule();
      if (flushFirst) await settle();
      expect(t.store.get(old.id)?.url).toBe(flushFirst ? navigated.url : old.url);
      expect(cached()).toBe(
        JSON.stringify([
          [t.aTabs[0].url, true],
          [flushFirst ? navigated.url : old.url, false],
        ]),
      );

      // Same browser entry in both arms. Model index.ts's closing-tab callback
      // deleting the pending upsert, followed by the window-removed callback.
      const older = new ChangeSet();
      if (!flushFirst) older.upserts.set(old.id, { ...old, url: 'https://a.test/older' });
      pins.onWindowClosing(1, (id) => t.store.closeSnapshot(id, older, changes));
      for (const { id, windowId } of t.aTabs) {
        changes.removed.add(id);
        changes.upserts.delete(id);
        changes.ops.push({ kind: 'remove', tabId: id, windowId });
      }
      t.setWindows(t.deps.windows().filter((w) => w.id !== 1));
      t.close(pins, 1, [t.aTabs[0], navigated]);
      batcher.schedule();
      await settle();
      expect(t.store.snapshot(1).tabs).toEqual([]);
      expect(t.entries[0]?.window.tabs[1]?.url).toBe(navigated.url);
      expect(closeEvidence(t).seen).toEqual(['closed-a']);
      expect(closeEvidence(t).candidates.map((c) => c.sessionId)).toEqual(['closed-a']);
      expect(pins.setups().map((s) => s.id)).toContain(t.a.id);
      await t.reopen(pins, 'closed-a', 4);
      expect(t.store.snapshot(4).tabs.map((t) => t.url)).toContain(navigated.url);
      expect(pins.layoutOf(4).id).toBe(t.a.id);
    },
  );

  it.each([false, true])(
    'PR #35 ambiguity with both windows removed, distinguish prior session (%s)',
    async (distinguish) => {
      const t = closedWindows(true);
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      t.close(pins, 1);
      await settle();
      expect(t.deps.windows().map((w) => w.id)).toEqual([2, 3]);
      expect(t.store.snapshot(1).tabs).toEqual([]);
      expect(t.store.snapshot(2).tabs).toHaveLength(2);
      expect(closeEvidence(t).candidates).toEqual([]);
      expect(closeEvidence(t).seen).toEqual(['closed-a']);
      if (distinguish) {
        const ordinary = t.entries[0]?.window.tabs[1];
        if (!ordinary) throw new Error('Missing prior closed tab');
        ordinary.url = 'https://prior-session-different.test/';
      }
      t.close(pins, 2);
      await settle();
      expect(t.deps.windows().map((w) => w.id)).toEqual([3]);
      expect(t.store.snapshot(2).tabs).toEqual([]);
      expect(closeEvidence(t).contents).toEqual([]);
      expect(closeEvidence(t).seen).toEqual(['closed-b', 'closed-a']);
      const evidence = t.entries.map(({ window }) => window.tabs.map((t) => [t.url, t.pinned]));
      expect(JSON.stringify(evidence[0]) === JSON.stringify(evidence[1])).toBe(!distinguish);
      expect(closeEvidence(t).candidates.map((c) => c.sessionId)).toEqual(
        distinguish ? ['closed-b'] : [],
      );
      await t.reopen(pins, 'closed-b', 4);
      expect(pins.layoutOf(4).id === t.b.id).toBe(distinguish);
      expect(pins.setups().map((s) => s.id)).toContain(t.a.id);
    },
  );

  it.each(['listed', 'returned'])(
    'PR #35 does not bind when ordered %s evidence changes',
    async (stage) => {
      const t = closedWindows();
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      t.close(pins, 1);
      await settle();
      expect(closeEvidence(t).candidates).toMatchObject([{ sessionId: 'closed-a' }]);
      const source = t.entries[0]?.window;
      if (!source) throw new Error('Missing source window session');
      const changed = 'https://changed.test/';
      // The listed arm replaces the array, so the restore result keeps the original.
      const original = source.tabs;
      if (stage === 'listed')
        source.tabs = source.tabs.map((tab, i) => (i === 1 ? { ...tab, url: changed } : tab));
      await pins.restoreRecentlyClosed('closed-a', async () => ({
        lastModified: 100,
        window: {
          ...source,
          id: 4,
          tabs: original.map((tab, i) => ({
            ...tab,
            id: i + 40,
            windowId: 4,
            url: i === 1 && stage === 'returned' ? changed : tab.url,
          })),
        },
      }));
      expect(pins.layoutOf(4).id).not.toBe(t.a.id);
      expect(pins.setups().map((s) => s.id)).toContain(t.a.id);
    },
  );

  it('keeps restored bindings until the store has seen the tabs', async () => {
    const t = closedWindows();
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.close(pins, 1);
    await settle();
    const source = t.entries[0]?.window;
    if (!source) throw new Error('Missing source window session');
    const tabs = source.tabs.map((tab, i) => ({ ...tab, id: i + 40, windowId: 4 }));
    await pins.restoreRecentlyClosed('closed-a', async () => {
      t.setWindows([...t.deps.windows(), t.normal(4)]);
      return { lastModified: 100, window: { ...source, id: 4, tabs } };
    });
    // A flush can run before the store has the restored pins.
    await pins.afterFlush([4]);
    await settle();
    t.resync(4, tabs);
    await pins.afterFlush([4]);
    await settle();
    expect(flattenItems(pins.layoutOf(4)).map((i) => [i.id, i.tabId])).toEqual([['ia', 40]]);
  });

  it('never lets an existing window pin consume a recently closed setup', async () => {
    const t = closedWindows();
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.close(pins, 1);
    await settle();
    t.resync(3, [pinned(30, 3, 'https://pin.test/')]);
    await pins.afterFlush([3]);
    await settle();
    expect(pins.setups().map(({ id }) => id)).toContain(t.a.id);
    expect(pins.layoutOf(3).essentials).toEqual([]);
  });

  it('keeps setups from an older mixed grace-period marker dormant on wake', async () => {
    const d = layout(1, [], { essentials: [item('ess', 'https://pin.test/')] });
    const t = setup({
      windows: { 2: [pinned(20, 2, 'https://pin.test/')] },
      local: { [LAYOUTS_KEY]: stored([d], []) },
      session: {
        [ALIVE_KEY]: true,
        [LATE_KEY]: { until: 61_000, candidates: [d.id], matched: [] },
      },
    });
    t.deps.now = () => 1_000;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await pins.afterFlush([2]);
    await settle();
    expect(pins.layoutOf(2).essentials).toEqual([]);
    expect(pins.setups().map(({ id }) => id)).toEqual([d.id]);
  });

  it('uses the selected session when different closed windows share the same pins', async () => {
    const t = closedWindows();
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.close(pins, 1);
    t.close(pins, 2);
    await settle();

    await t.reopen(pins, 'closed-a', 4);
    expect(pins.layoutOf(4).id).toBe(t.a.id);
    await t.reopen(pins, 'closed-b', 5);
    expect(pins.layoutOf(5).id).toBe(t.b.id);
  });

  it('migrates exact v1 close evidence on wake while leaving the startup deadline independent', async () => {
    const d = layout(1, [], { essentials: [item('ess', 'https://pin.test/')] });
    const t = setup({
      windows: {
        2: [pinned(20, 2, 'https://pin.test/')],
        3: [pinned(30, 3, 'https://pin.test/')],
      },
      local: { [LAYOUTS_KEY]: stored([d], []) },
      session: {
        [ALIVE_KEY]: true,
        [LATE_KEY]: { startup: true, until: 61_000, candidates: [d.id], matched: [] },
        [CLOSED_KEY]: { v: 1, candidates: [{ windowId: 1, layoutId: d.id, until: 61_000 }] },
      },
    });
    t.deps.now = () => 62_000;
    t.deps.windowIdentity = {
      get: async (id) => (id === 3 ? `1:${d.id}` : undefined),
      set: async () => {},
    };
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(pins.layoutOf(2).essentials).toEqual([]);
    expect(pins.layoutOf(3).id).toBe(d.id);
    expect(t.session.data.get(CLOSED_KEY)).toMatchObject({
      v: 3,
      candidates: [],
      reopened: [{ windowId: 3, until: 122_000 }],
    });
  });

  it('drops Firefox close evidence as soon as its saved setup is deleted', async () => {
    const t = closedWindows();
    t.deps.recentlyClosed = undefined;
    t.deps.windowIdentity = { get: async () => undefined, set: async () => {} };
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    pins.onWindowRemoved(1);
    await settle();
    expect(t.session.data.get(CLOSED_KEY)).toMatchObject({
      candidates: [{ windowId: 1, layoutId: t.a.id }],
    });

    await pins.deleteSetup(t.a.id);
    await settle();
    expect(t.session.data.get(CLOSED_KEY)).toMatchObject({ candidates: [] });
  });

  it('PR #35 migrates a legacy Chromium candidate without guessing pin owners', async () => {
    const t = closedWindows();
    let pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.close(pins, 1);
    await settle();
    t.session.data.set(CLOSED_KEY, {
      v: 2,
      seen: ['closed-a'],
      candidates: [{ layoutId: t.a.id, sessionId: 'closed-a', windowId: 1 }],
    });
    pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(t.session.data.get(CLOSED_KEY)).toMatchObject({
      v: 3,
      seen: ['closed-a'],
      candidates: [],
    });
    await t.reopen(pins, 'closed-a', 4);
    expect(pins.layoutOf(4).id).not.toBe(t.a.id);
    expect(pins.setups().map((s) => s.id)).toContain(t.a.id);
  });

  it('keeps a Chromium setup dormant when a new window arrives without a restore result', async () => {
    const t = closedWindows();
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.close(pins, 1);
    await settle();
    t.setWindows([t.normal(3), t.normal(4)]);
    t.resync(
      4,
      t.aTabs.map((t, index) => ({ ...t, id: 40 + index, windowId: 4 })),
    );
    await pins.afterFlush([4]);
    expect(pins.layoutOf(4).essentials).toEqual([]);
    expect(pins.setups().map(({ id }) => id)).toContain(t.a.id);
  });

  it('keeps both setups dormant when the closed-window evidence is identical', async () => {
    const t = closedWindows(true);
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.close(pins, 1);
    t.close(pins, 2);
    await settle();

    await t.reopen(pins, 'closed-a', 4);
    await t.reopen(pins, 'closed-b', 5);
    expect(pins.layoutOf(4).essentials).toEqual([]);
    expect(pins.layoutOf(5).essentials).toEqual([]);
    expect(
      pins
        .setups()
        .map(({ id }) => id)
        .sort(),
    ).toEqual([t.a.id, t.b.id]);
  });

  it.each([false, true])(
    'restores each listed Chromium session after 61 seconds, including after a wake (%s)',
    async (wake) => {
      const t = closedWindows();
      let pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      t.close(pins, 1);
      await settle();
      t.close(pins, 2);
      await settle();
      t.advance(61_000);
      t.setWindows([t.normal(3)]);
      if (wake) {
        pins = new PinManager(t.deps);
        await pins.loaded;
        await settle();
      }

      await t.reopen(pins, 'closed-a', 4);
      expect(pins.layoutOf(4).id).toBe(t.a.id);
      await t.reopen(pins, 'closed-b', 5);
      expect(pins.layoutOf(5).id).toBe(t.b.id);
      expect(pins.setups()).toEqual([]);
    },
  );

  it('drops evidence once a confirmed Chromium snapshot omits the session', async () => {
    const t = closedWindows();
    const pins = new PinManager(t.deps);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await pins.loaded;
    await settle();
    t.close(pins, 1);
    await settle();
    const previous = t.entries.splice(0);
    const restore = vi.fn(async () => ({ lastModified: 100 }));
    await expect(pins.restoreRecentlyClosed('closed-a', restore)).rejects.toThrow(
      'no longer in Recently closed',
    );
    expect(restore).not.toHaveBeenCalled();

    t.entries.push(...previous);
    await t.reopen(pins, 'closed-a', 4);
    expect(pins.layoutOf(4).essentials).toEqual([]);
    expect(pins.setups().map(({ id }) => id)).toContain(t.a.id);
    errors.mockRestore();
  });

  it('keeps Chromium close evidence on a transient snapshot or restore failure', async () => {
    const t = closedWindows();
    const pins = new PinManager(t.deps);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await pins.loaded;
    await settle();
    t.close(pins, 1);
    await settle();
    const restore = vi.fn(async () => {
      throw new Error('restore unavailable');
    });
    t.snapshot.mockRejectedValueOnce(new Error('sessions unavailable'));
    await expect(pins.restoreRecentlyClosed('closed-a', restore)).rejects.toThrow(
      'sessions unavailable',
    );
    expect(restore).not.toHaveBeenCalled();
    await expect(pins.restoreRecentlyClosed('closed-a', restore)).rejects.toThrow(
      'restore unavailable',
    );
    t.advance(61_000);
    await t.reopen(pins, 'closed-a', 4);
    expect(pins.layoutOf(4).id).toBe(t.a.id);
    errors.mockRestore();
  });

  it('consumes Chromium evidence even if a successful restore does not return a usable window', async () => {
    const t = closedWindows();
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.close(pins, 1);
    await settle();
    await pins.restoreRecentlyClosed('closed-a', async () => ({
      lastModified: 100,
      window: { id: 9, incognito: true, alwaysOnTop: false, focused: true },
    }));
    expect(pins.setups().map(({ id }) => id)).toContain(t.a.id);
    await t.reopen(pins, 'closed-a', 4);
    expect(pins.layoutOf(4).essentials).toEqual([]);
  });

  it('keeps the binding and close snapshot when the removal event wakes the worker', async () => {
    const t = closedWindows();
    const before = new PinManager(t.deps);
    await before.loaded;
    await settle();

    t.setWindows([t.normal(2), t.normal(3)]);
    t.resync(1, []);
    const pins = new PinManager(t.deps);
    t.close(pins, 1);
    await pins.loaded;
    await settle();

    await t.reopen(pins, 'closed-a', 4);
    expect(pins.layoutOf(4).id).toBe(t.a.id);
    expect(pins.layoutOf(4).essentials.map((item) => [item.id, item.tabId])).toEqual([['ia', 40]]);
  });

  it('keeps the binding when the close arrives while the window is being checked', async () => {
    const t = closedWindows();
    const before = new PinManager(t.deps);
    await before.loaded;
    await settle();

    t.setWindows([t.normal(2), t.normal(3)]);
    let pins: PinManager | undefined;
    t.deps.windowGone = async () => {
      if (pins) t.close(pins, 1);
      return true;
    };
    pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(closeEvidence(t).candidates.map((c) => c.sessionId)).toEqual(['closed-a']);
  });

  describe('Recovery list', () => {
    const recovery = (t: ReturnType<typeof setup>) => t.local.data.get(RECOVERY_KEY) as LayoutStore;
    const full = () =>
      Array.from({ length: MAX_SETUPS }, (_, k) =>
        layout(k + 1, [item(`i${k}`, `https://s${k}.com/`)], { name: `Setup ${k + 1}` }),
      );
    const atCap = (extra: Record<string, unknown> = {}) => {
      const mine = layout(100, [item('mine', 'https://a.com/', 10)], { lastUsed: 1e12 });
      return setup({
        windows: { 1: [pinned(10, 1, 'https://a.com/')], 2: [tab(20, { windowId: 2 })] },
        focused: 2,
        local: {
          [LAYOUTS_KEY]: stored([...full(), mine], [{ windowId: 1, layoutId: ID(100) }]),
          ...extra,
        },
        session: { [ALIVE_KEY]: true },
      });
    };

    it('moves the oldest setup to Recovery instead of deleting it when a window closes at the cap', async () => {
      const t = atCap();
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      pins.onWindowRemoved(1);
      await settle();

      const listed = pins.setups();
      expect(listed.filter((s) => !s.recovered).map((s) => s.id)).toHaveLength(MAX_SETUPS);
      expect(listed.filter((s) => !s.recovered).map((s) => s.id)).toContain(ID(100));
      expect(listed.filter((s) => s.recovered)).toEqual([
        expect.objectContaining({ id: ID(1), name: 'Setup 1', recovered: true }),
      ]);
      expect(t.notices).toEqual([]);
      expect(disk(t).layouts.map((l) => l.id)).not.toContain(ID(1));
      expect(recovery(t)).toEqual({
        v: 1,
        layouts: [expect.objectContaining({ id: ID(1) })],
        bindings: [],
      });
      // Both keys change in one write, so no crash in between loses the moved setup.
      expect(t.local.sets.at(-1)).toHaveProperty(RECOVERY_KEY);
      expect(t.local.sets.at(-1)).toHaveProperty(LAYOUTS_KEY);
    });

    it('writes a layouts store the released v1 parser reads back in full', async () => {
      const t = atCap();
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      await pins.mutate(2, (l) => ({ ...l, name: 'Open window' }));
      pins.onWindowRemoved(1);
      await settle();

      const written = disk(t);
      expect(written.v).toBe(1);
      const old = releasedParseLayoutStore(written);
      expect(old.layouts.map((l) => l.id).sort()).toEqual(written.layouts.map((l) => l.id).sort());
      expect(old.bindings).toEqual(written.bindings);
      expect(old.bindings).toEqual([{ windowId: 2, layoutId: pins.layoutOf(2).id }]);
      // Recovery is the only place the 51st setup lives, and an old build never reads it.
      const everything = [...written.layouts, ...recovery(t).layouts].map((l) => l.id);
      for (let k = 1; k <= MAX_SETUPS; k++) expect(everything).toContain(ID(k));
      expect(everything).toContain(ID(100));
    });

    it('keeps every layout a stored list holds past the cap, and Recovery across restarts', async () => {
      const extra = layout(101, [item('x', 'https://x.com/')], { lastUsed: 0 });
      const kept = layout(102, [item('y', 'https://y.com/')], { lastUsed: 1e12 });
      const t = setup({
        windows: { 1: [tab(20, { windowId: 1 })] },
        local: {
          [LAYOUTS_KEY]: stored([...full(), extra]),
          [RECOVERY_KEY]: stored([kept]),
        },
        session: { [ALIVE_KEY]: true },
      });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      const listed = pins.setups();
      expect(listed).toHaveLength(MAX_SETUPS + 2);
      // The most recently used 50 are ordinary; the rest wait in Recovery.
      expect(listed.filter((s) => s.recovered).map((s) => s.id)).toEqual([ID(1), ID(101)]);
      expect(listed.filter((s) => !s.recovered).map((s) => s.id)).toContain(ID(102));
    });

    it('returns a recovered setup to the ordinary list once a slot frees up', async () => {
      const t = atCap();
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      pins.onWindowRemoved(1);
      await settle();
      await pins.deleteSetup(ID(50));
      await settle();
      expect(pins.setups().some((s) => s.recovered)).toBe(false);
      expect(pins.setups().map((s) => s.id)).toContain(ID(1));
      expect(recovery(t).layouts).toEqual([]);
      expect(disk(t).layouts.map((l) => l.id)).toContain(ID(1));
    });

    it('opens a recovered setup like any setup', async () => {
      const t = atCap();
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      pins.onWindowRemoved(1);
      await settle();
      await pins.bindSetup(ID(1), 2);
      await settle();
      expect(pins.layoutOf(2).id).toBe(ID(1));
      expect(pins.setups().some((s) => s.recovered)).toBe(false);
    });

    it('keeps Recovery out of sync and backups', async () => {
      const t = atCap();
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      pins.onWindowRemoved(1);
      await settle();
      expect(pins.syncWorkspaces().map((w) => w.id)).not.toContain(ID(1));
      expect((await pins.backupLayouts()).map((l) => l.id)).not.toContain(ID(1));
    });

    it('never lets an incognito layout into Recovery', async () => {
      const priv = layout(200, [item('p', 'https://p.com/')], { incognito: true });
      const t = setup({
        windows: { 1: [tab(20, { windowId: 1 })] },
        local: { [LAYOUTS_KEY]: stored(full()), [RECOVERY_KEY]: stored([priv]) },
        session: { [ALIVE_KEY]: true },
      });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      await pins.mutate(1, (l) => ({ ...l, name: 'Edit' }));
      await settle();
      expect(pins.setups().map((s) => s.id)).not.toContain(ID(200));
      expect(JSON.stringify(recovery(t))).not.toContain('p.com');
    });

    it('does not write an empty Recovery while the key is absent', async () => {
      const t = setup({
        windows: { 1: [tab(20, { windowId: 1 })] },
        local: { [LAYOUTS_KEY]: stored([layout(1, [item('a', 'https://a.com/')], { name: 'A' })]) },
        session: { [ALIVE_KEY]: true },
      });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      await pins.mutate(1, (l) => ({ ...l, name: 'Edit' }));
      await settle();
      expect(t.local.sets.length).toBeGreaterThan(0);
      expect(t.local.sets.some((items) => RECOVERY_KEY in items)).toBe(false);
      expect(t.local.data.has(RECOVERY_KEY)).toBe(false);
    });

    it('rewrites Recovery when a backup restore lands during a persist retry', async () => {
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const waiting = layout(300, [item('r', 'https://r.com/')], { lastUsed: 0, name: 'Waiting' });
      const t = atCap({ [RECOVERY_KEY]: stored([waiting]) });
      const dir = mkdtempSync(join(tmpdir(), 'vc-pin-storage-'));
      const path = join(dir, 'local.json');
      const stagingPath = join(dir, 'pending.json');
      const read = (): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf8'));
      t.deps.storage.local = {
        async get(key) {
          const data = read();
          return key in data ? { [key]: data[key] } : {};
        },
        async set(items) {
          writeFileSync(stagingPath, JSON.stringify({ ...read(), ...items }));
          renameSync(stagingPath, path);
        },
      };

      writeFileSync(path, JSON.stringify(Object.fromEntries(t.local.data)));
      try {
        const pins = new PinManager(t.deps);
        await pins.loaded;
        await settle();
        expect(pins.setups().filter((s) => s.recovered)).toHaveLength(1);

        // Prevent the next write from staging a new snapshot, leaving both keys on disk.
        const before = read();
        mkdirSync(stagingPath);
        try {
          await pins.deleteSetup(ID(50));
          await pins.deleteSetup(ID(49));
          await vi.advanceTimersByTimeAsync(250);
          expect(warning).toHaveBeenCalledWith(
            '[vc] saving layouts failed',
            LAYOUTS_KEY,
            expect.objectContaining({ code: 'EISDIR' }),
          );
          expect(read()).toEqual(before);
        } finally {
          rmdirSync(stagingPath);
        }

        // Restore must repair Recovery before the scheduled retry can run.
        const imported = layout(99, [item('new', 'https://new.test/')], { name: 'Imported' });
        expect(await pins.restoreBackupLayouts([imported])).toBe(1);
        const saved = read();
        expect(saved[RECOVERY_KEY]).toEqual(stored([]));
        expect(parseLayoutStore(saved[LAYOUTS_KEY]).layouts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: waiting.id }),
            expect.objectContaining({ name: imported.name }),
          ]),
        );
      } finally {
        unlinkSync(path);
        rmdirSync(dir);
      }
    });

    it('includes the import in the first successful write while a persist retry is pending', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const t = setup({ windows: { 1: [] }, session: { [ALIVE_KEY]: true } });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      t.local.sets.length = 0;
      const attempt = vi.spyOn(t.local, 'set').mockRejectedValueOnce(new Error('Disk full'));

      await pins.mutate(1, (l) => ({ ...l, name: 'Pending edit' }));
      await vi.advanceTimersByTimeAsync(250);
      expect(attempt).toHaveBeenCalledTimes(1);
      expect(t.local.sets).toEqual([]);

      const imported = layout(99, [item('new', 'https://new.test/')], { name: 'Imported' });
      expect(await pins.restoreBackupLayouts([imported])).toBe(1);
      const firstWrite = parseLayoutStore(t.local.sets[0]?.[LAYOUTS_KEY]);
      expect(firstWrite.layouts.map((l) => l.name)).toEqual(
        expect.arrayContaining(['Pending edit', 'Imported']),
      );
    });

    it('does not write Recovery when it could not be read', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const t = atCap({ [RECOVERY_KEY]: stored([layout(300, [item('r', 'https://r.com/')])]) });
      const get = t.local.get.bind(t.local);
      vi.spyOn(t.local, 'get').mockImplementation(async (key: string) => {
        if (key === RECOVERY_KEY) throw new Error('read failed');
        return get(key);
      });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await pins.mutate(2, (l) => ({ ...l, name: 'Edit' }));
      await settle();
      expect(t.local.sets).toEqual([]);
    });
  });
});

/**
 * parseLayoutStore as released in v2.0.0, kept to prove a downgrade still reads what this
 * build writes. Per-layout validation is unchanged, so it is borrowed from today's parser.
 */
function releasedParseLayoutStore(raw: unknown): LayoutStore {
  const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;
  if (!isObj(raw) || raw.v !== 1 || !Array.isArray(raw.layouts)) {
    return { v: 1, layouts: [], bindings: [] };
  }
  const parsed: WindowLayout[] = [];
  const seen = new Set<string>();
  for (const r of raw.layouts) {
    if (!isObj(r)) continue;
    const l = parseLayoutStore({ v: 1, layouts: [r], bindings: [] }).layouts[0];
    if (!l || seen.has(l.id)) continue;
    seen.add(l.id);
    // The per-layout parse knows no other layouts, so it empties `collapsed`; keep the stored ids.
    const collapsed = Array.isArray(r.collapsed)
      ? r.collapsed.filter((x): x is string => typeof x === 'string')
      : [];
    parsed.push({ ...l, collapsed });
  }
  const known = new Set(parsed.map((l) => l.id));
  const bindings: LayoutStore['bindings'] = [];
  const bound = new Set<string>();
  for (const b of Array.isArray(raw.bindings) ? raw.bindings : []) {
    if (!isObj(b)) continue;
    const { windowId, layoutId } = b;
    if (typeof windowId !== 'number' || !Number.isInteger(windowId)) continue;
    if (typeof layoutId !== 'string' || !known.has(layoutId)) continue;
    if (bound.has(layoutId) || bindings.some((x) => x.windowId === windowId)) continue;
    bindings.push({ windowId, layoutId });
    bound.add(layoutId);
  }
  const unbound = parsed
    .filter((l) => !bound.has(l.id))
    .sort((a, b) => b.lastUsed - a.lastUsed)
    .slice(0, MAX_SETUPS);
  const keep = new Set([...bound, ...unbound.map((l) => l.id)]);
  const layouts = parsed
    .filter((l) => keep.has(l.id))
    .map((l) => ({
      ...l,
      collapsed: [...new Set(l.collapsed)].filter((id) => id !== l.id && keep.has(id)),
    }));
  return { v: 1, layouts, bindings };
}

describe('PinManager persistence', () => {
  const session = (t: ReturnType<typeof setup>) =>
    t.session.data.get(INCOGNITO_LAYOUTS_KEY) as LayoutStore;

  it('saves an early edit at the normal debounce when an in-flight retry fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({ windows: { 1: [] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    const finishRetry = Promise.withResolvers<void>();
    const attempt = vi
      .spyOn(t.local, 'set')
      .mockRejectedValueOnce(new Error('Initial write failed'))
      .mockImplementationOnce(async () => {
        await finishRetry.promise;
        throw new Error('Retry failed');
      });

    await pins.mutate(1, (l) => ({ ...l, name: 'Before retry' }));
    await vi.advanceTimersByTimeAsync(250);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempt).toHaveBeenCalledTimes(2);

    await pins.mutate(1, (l) => ({ ...l, name: 'Latest edit' }));
    await vi.advanceTimersByTimeAsync(250);
    expect(attempt).toHaveBeenCalledTimes(2);
    expect(t.local.data.has(LAYOUTS_KEY)).toBe(false);

    finishRetry.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(disk(t).layouts[0]?.name).toBe('Latest edit');

    await vi.advanceTimersByTimeAsync(10_000);
    expect(attempt).toHaveBeenCalledTimes(3);
  });

  it('retries every ten seconds and still saves a new edit at the normal debounce', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({ windows: { 1: [] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    const write = t.local.set;
    const attempt = vi.spyOn(t.local, 'set').mockRejectedValue(new Error('Disk full'));

    await pins.mutate(1, (l) => ({ ...l, name: 'First' }));
    await vi.advanceTimersByTimeAsync(250);
    expect(attempt).toHaveBeenCalledTimes(1);
    for (const count of [1, 2]) {
      await vi.advanceTimersByTimeAsync(9_999);
      expect(attempt).toHaveBeenCalledTimes(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(attempt).toHaveBeenCalledTimes(count + 1);
    }

    attempt.mockImplementation(write);
    await pins.mutate(1, (l) => ({ ...l, name: 'Latest' }));
    await vi.advanceTimersByTimeAsync(250);
    expect(disk(t).layouts[0]?.name).toBe('Latest');

    await vi.advanceTimersByTimeAsync(9_000);
    attempt.mockRejectedValueOnce(new Error('Disk full again'));
    await pins.mutate(1, (l) => ({ ...l, name: 'After recovery' }));
    await vi.advanceTimersByTimeAsync(9_999 + 250);
    expect(disk(t).layouts[0]?.name).toBe('Latest');
    await vi.advanceTimersByTimeAsync(1);
    expect(disk(t).layouts[0]?.name).toBe('After recovery');
  });

  it('saves and recovers private layouts while the first local snapshot is failing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const windows = { 1: [], 2: [pinned(20, 2, 'https://private.test/', { incognito: true })] };
    const t = setup({ windows, incognito: [2] });
    const write = t.local.set;
    const failure = vi.spyOn(t.local, 'set').mockRejectedValue(new Error('Disk full'));
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await pins.mutate(2, (l) => ({ ...l, name: 'Private' }));
    await vi.advanceTimersByTimeAsync(250);
    expect(session(t).layouts[0]?.name).toBe('Private');
    expect(t.session.data.has(ALIVE_KEY)).toBe(false);
    expect(t.session.data.has(LATE_KEY)).toBe(false);

    vi.clearAllTimers();
    const wake = setup({ windows, incognito: [2] });
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    const secret = pins.layoutOf(2);
    expect(active.layoutOf(2)).toMatchObject({ id: secret.id, name: 'Private', incognito: true });
    failure.mockImplementation(write);
    await vi.advanceTimersByTimeAsync(250);
    expect(t.session.data.get(ALIVE_KEY)).toBe(true);
    expect(t.session.data.has(LATE_KEY)).toBe(true);
    expect(active.layoutOf(1).id).not.toBe(secret.id);
    expect(disk(t).layouts.map(({ id }) => id)).not.toContain(secret.id);
    expect(JSON.stringify(disk(t))).not.toContain('private.test');
    expect(active.syncWorkspaces()).toEqual([]);
    expect(await active.backupLayouts()).toEqual([]);
  });

  it.each(['normal', 'unknown'])(
    'recovers an acknowledged provisional window on a %s wake',
    async (status) => {
      const t = setup({ windows: { 6: [] }, session: { [ALIVE_KEY]: true } });
      const first = new PinManager(t.deps);
      await first.loaded;
      const commands = {} as CommandDeps;
      await runPinCommand(
        { type: 'renameWindow', windowId: 7, name: 'User edit' },
        first,
        commands,
      );
      await runPinCommand(
        {
          type: 'folderCreate',
          windowId: 7,
          name: 'Saved folder',
          dest: { zone: 'pinned', folderId: null, index: 0 },
          itemIds: [],
        },
        first,
        commands,
      );
      await settle();
      const { id, pinned } = first.layoutOf(7);
      expect(pinned).toEqual([expect.objectContaining({ kind: 'folder', name: 'Saved folder' })]);
      const edit = { id, name: 'User edit', pinned };
      const binding = { windowId: 7, layoutId: id };
      expect(session(t)).toEqual(
        stored([expect.objectContaining({ ...edit, incognito: true })], [binding]),
      );
      expect(disk(t)?.layouts.map((l) => l.id) ?? []).not.toContain(id);

      vi.clearAllTimers();
      const tabs = [tab(70, { windowId: 7, url: 'https://normal.test/' })];
      const windows = { 6: [], 7: tabs };
      const wake = setup({ windows: status === 'normal' ? windows : {} });
      const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
      await active.loaded;
      if (status === 'unknown') {
        await settle();
        expect(active.layoutOf(7)).toMatchObject({ ...edit, incognito: true });
        expect(session(t).bindings).toEqual([binding]);
        expect(disk(t)?.layouts.map((l) => l.id) ?? []).not.toContain(id);
        expect(active.syncWorkspaces()).toEqual([]);
        expect(await active.backupLayouts()).toEqual([]);
        wake.resync(7, tabs);
        wake.setWindows([{ id: 7, incognito: false, focused: false }]);
      }
      await active.afterFlush([7]);
      await settle();
      const promoted = { ...edit, incognito: false };
      expect(active.layoutOf(7)).toMatchObject(promoted);
      expect(disk(t).layouts).toContainEqual(expect.objectContaining(promoted));
      expect(disk(t).bindings).toContainEqual(binding);
      expect(session(t).layouts).toEqual([]);

      vi.clearAllTimers();
      const next = setup({ windows });
      const again = new PinManager({ ...next.deps, storage: t.deps.storage });
      await again.loaded;
      expect(again.layoutOf(7)).toMatchObject(promoted);
    },
  );

  it('never attaches a legacy private session layout without a window binding', async () => {
    const url = 'https://private.test/';
    const orphan = layout(1, [item('secret', url)], { incognito: true, name: 'Private' });
    const t = setup({
      windows: { 7: [pinned(70, 7, url)] },
      session: { [ALIVE_KEY]: true, [INCOGNITO_LAYOUTS_KEY]: stored([orphan]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(pins.layoutOf(7).id).not.toBe(orphan.id);
    expect(disk(t).layouts.map(({ id }) => id)).not.toContain(orphan.id);
    expect(session(t).layouts).toEqual([]);
  });

  it.each([ALIVE_KEY, LATE_KEY, INCOGNITO_LAYOUTS_KEY])(
    'retries the rejected %s write without delaying successful saves',
    async (key) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const t = setup({ windows: { 1: [], 2: [] }, incognito: [2] });
      const write = t.session.set;
      let fail = true;
      vi.spyOn(t.session, 'set').mockImplementation(async (items) => {
        if (fail && key in items) throw new Error('Session write failed');
        await write(items);
      });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await pins.mutate(1, (l) => ({ ...l, name: 'Normal' }));
      await pins.mutate(2, (l) => ({ ...l, name: 'Private' }));
      await vi.advanceTimersByTimeAsync(250);
      expect(disk(t).layouts[0]?.name).toBe('Normal');
      expect(t.session.data.has(key)).toBe(false);
      for (const other of [ALIVE_KEY, LATE_KEY, INCOGNITO_LAYOUTS_KEY].filter((k) => k !== key)) {
        expect(t.session.data.has(other)).toBe(true);
      }

      fail = false;
      await vi.advanceTimersByTimeAsync(9_999);
      expect(t.session.data.has(key)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(t.session.data.has(key)).toBe(true);
      expect(session(t).layouts[0]?.name).toBe('Private');
      expect(t.local.sets).toHaveLength(1);
    },
  );

  it('recovers a confirmed normal layout from session after local storage rejects its promotion', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({ windows: { 1: [] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await pins.mutate(5, (l) => ({ ...l, name: 'Provisional' }));
    await settle();
    const id = pins.layoutOf(5).id;
    const failure = vi.spyOn(t.local, 'set').mockRejectedValue(new Error('Disk full'));
    const windows = { 1: [], 5: [pinned(50, 5, 'https://work.test/')] };
    t.setWindows([5].map((id) => ({ id, focused: false, incognito: false })));
    t.resync(5, windows[5]);
    await pins.afterFlush([5]);
    await pins.mutate(5, (l) => ({ ...l, name: 'Confirmed edit' }));
    await settle();
    expect(session(t).layouts[0]).toMatchObject({ id, name: 'Confirmed edit', incognito: false });

    vi.clearAllTimers();
    failure.mockRestore();
    const wake = setup({ windows });
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    expect(active.layoutOf(5).id).toBe(id);
    await settle();
    expect(disk(t).layouts).toContainEqual(expect.objectContaining({ id, name: 'Confirmed edit' }));
    expect(session(t).layouts).toEqual([]);
  });

  it.each([true, false])(
    'keeps durable content and bindings over a newer session copy (incognito=%s)',
    async (incognito) => {
      const durable = layout(1, [item('work', 'https://work.test/', 10)], {
        name: 'Durable',
        essentials: [item('staple', 'https://staple.test/')],
      });
      const stale = layout(1, [], { name: 'Older edit', incognito, lastUsed: Date.now() + 60_000 });
      const placeholder = layout(2, []);
      const t = setup({
        windows: { 1: [pinned(10, 1, 'https://work.test/')], 2: [] },
        local: { [LAYOUTS_KEY]: stored([durable], [{ windowId: 1, layoutId: durable.id }]) },
        session: {
          [ALIVE_KEY]: true,
          [INCOGNITO_LAYOUTS_KEY]: stored(
            [stale, placeholder],
            [
              { windowId: 2, layoutId: stale.id },
              { windowId: 1, layoutId: placeholder.id },
            ],
          ),
        },
      });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      expect(pins.layoutOf(1)).toMatchObject({
        id: durable.id,
        name: 'Durable',
        essentials: durable.essentials,
      });
      await settle();
      expect(session(t).layouts).toEqual([]);
    },
  );

  it('keeps edits responsive while a snapshot is in flight and retries the newest layout', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({ windows: { 1: [] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    let reject = () => {};
    const attempt = vi.spyOn(t.local, 'set').mockImplementationOnce(
      () =>
        new Promise<void>((_, fail) => {
          reject = () => fail(new Error('Disk full'));
        }),
    );
    await pins.mutate(1, (l) => ({ ...l, name: 'First' }));
    await vi.advanceTimersByTimeAsync(250);
    const edit = pins.mutate(1, (l) => ({ ...l, name: 'Newer' }));
    await vi.advanceTimersByTimeAsync(250);
    expect(pins.layoutOf(1).name).toBe('Newer');
    expect(attempt).toHaveBeenCalledTimes(1);
    reject();
    await edit;
    await vi.advanceTimersByTimeAsync(0);
    expect(disk(t).layouts[0]?.name).toBe('Newer');
  });

  it.each([true, false])(
    'keeps a durable closed setup over stale data and preserves deletion (incognito=%s)',
    async (incognito) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const durable = layout(1, [], { name: 'Durable' });
      const stale = { ...durable, name: 'Stale', incognito, lastUsed: Date.now() };
      const t = setup({
        windows: { 2: [] },
        local: { [LAYOUTS_KEY]: stored([durable], [{ windowId: 1, layoutId: durable.id }]) },
        session: {
          [ALIVE_KEY]: true,
          [INCOGNITO_LAYOUTS_KEY]: stored(
            [stale],
            incognito ? [{ windowId: 1, layoutId: stale.id }] : [],
          ),
        },
      });
      const failure = vi
        .spyOn(t.session, 'set')
        .mockRejectedValue(new Error('Cleanup unavailable'));
      const pins = new PinManager(t.deps);
      await pins.loaded;
      expect(pins.setups().map(({ name }) => name)).toEqual(['Durable']);
      await pins.deleteSetup(durable.id);
      await settle();
      expect(disk(t).layouts).toEqual([]);
      expect(session(t).layouts).toContainEqual(stale);

      vi.clearAllTimers();
      failure.mockRestore();
      const active = new PinManager(t.deps);
      await active.loaded;
      expect(active.setups()).toEqual([]);
      await settle();
      expect(session(t).layouts).toEqual([]);
    },
  );

  /** Window 5's named layout whose only copy is in session storage, local storage failing. */
  async function provisional(tabs = [pinned(50, 5, 'https://work.test/')]) {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({ windows: { 1: [] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await pins.mutate(5, (l) => ({ ...l, name: 'Provisional' }));
    await settle();
    const id = pins.layoutOf(5).id;
    const failure = vi.spyOn(t.local, 'set').mockRejectedValue(new Error('Disk full'));
    const windows = { 1: [], 5: tabs };
    t.setWindows([1, 5].map((id) => ({ id, focused: false, incognito: false })));
    t.resync(5, windows[5]);
    await pins.afterFlush([5]);
    await pins.mutate(5, (l) => ({ ...l, name: 'Only copy' }));
    await settle();
    expect(session(t).layouts).toContainEqual(
      expect.objectContaining({ id, name: 'Only copy', incognito: false }),
    );
    expect(session(t).bindings).toContainEqual({ windowId: 5, layoutId: id });
    return { t, pins, id, failure, windows };
  }

  it('holds a normal session copy while its window is unknown on wake, then promotes it', async () => {
    const { t, id, failure, windows } = await provisional();
    vi.clearAllTimers();
    failure.mockRestore();
    const wake = setup({ windows: {}, windowList: [] });
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    await settle();
    expect(session(t).layouts).toContainEqual(expect.objectContaining({ id, name: 'Only copy' }));
    expect(session(t).bindings).toContainEqual({ windowId: 5, layoutId: id });
    expect(disk(t)?.layouts.map((l) => l.id) ?? []).not.toContain(id);
    expect(active.setups()).toEqual([]);
    expect(active.syncWorkspaces()).toEqual([]);
    expect(await active.backupLayouts()).toEqual([]);

    wake.resync(5, windows[5]);
    wake.setWindows([{ id: 5, incognito: false, focused: false }]);
    await active.afterFlush([5]);
    await settle();
    expect(active.layoutOf(5)).toMatchObject({ id, name: 'Only copy', incognito: false });
    expect(disk(t).layouts).toContainEqual(expect.objectContaining({ id, name: 'Only copy' }));
    expect(disk(t).bindings).toContainEqual({ windowId: 5, layoutId: id });
    expect(session(t).layouts).toEqual([]);
  });

  it('drops a held normal session copy once its window turns out private', async () => {
    const { t, id, failure } = await provisional();
    vi.clearAllTimers();
    failure.mockRestore();
    const wake = setup({ windows: {}, windowList: [] });
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    await settle();
    wake.resync(5, [pinned(50, 5, 'https://private.test/', { incognito: true })]);
    wake.setWindows([{ id: 5, incognito: true, focused: false }]);
    await active.afterFlush([5]);
    await settle();
    expect(active.layoutOf(5).id).not.toBe(id);
    expect(session(t).layouts.map((l) => l.id)).not.toContain(id);
    expect(disk(t)?.layouts.map((l) => l.id) ?? []).not.toContain(id);
  });

  it.each(['on wake', 'after wake'])(
    'saves a held normal session copy as a setup when its window closed (%s)',
    async (when) => {
      const { t, id, failure } = await provisional();
      vi.clearAllTimers();
      failure.mockRestore();
      const wake = setup({ windows: { 1: [] }, windowList: when === 'on wake' ? undefined : [] });
      wake.deps.windowGone = async (w) => w === 5;
      const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
      await active.loaded;
      if (when === 'after wake') {
        await settle();
        expect(active.setups()).toEqual([]);
        active.onWindowRemoved(5);
      }
      await settle();
      expect(active.setups()).toEqual([expect.objectContaining({ id, name: 'Only copy' })]);
      expect(disk(t).layouts).toContainEqual(expect.objectContaining({ id, name: 'Only copy' }));
      expect(session(t).layouts).toEqual([]);
    },
  );

  it('keeps a closed window’s session-only layout recoverable until local storage accepts it', async () => {
    const { t, pins, id, failure } = await provisional();
    pins.onWindowRemoved(5);
    await settle();
    expect(pins.setups()).toEqual([expect.objectContaining({ id, name: 'Only copy' })]);
    expect(session(t).layouts).toContainEqual(expect.objectContaining({ id, name: 'Only copy' }));
    // Detached from window 5, which a store could also bind to another layout.
    expect(session(t).bindings.find(({ layoutId }) => layoutId === id)?.windowId).toBeLessThan(0);

    vi.clearAllTimers();
    failure.mockRestore();
    const wake = setup({ windows: { 1: [] } });
    wake.deps.windowGone = async (w) => w === 5;
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    await settle();
    expect(active.setups()).toEqual([expect.objectContaining({ id, name: 'Only copy' })]);
    expect(disk(t).layouts).toContainEqual(expect.objectContaining({ id, name: 'Only copy' }));
    expect(session(t).layouts).toEqual([]);
  });

  it('never brings back a deleted session-only setup', async () => {
    const { t, pins, id, failure } = await provisional();
    pins.onWindowRemoved(5);
    await settle();
    // The session write that forgets it fails: local storage is not touched either.
    const sessionFailure = vi.spyOn(t.session, 'set').mockRejectedValue(new Error('Busy'));
    failure.mockRestore();
    const localWrites = t.local.sets.length;
    await pins.deleteSetup(id);
    await settle();
    expect(t.local.sets).toHaveLength(localWrites);
    sessionFailure.mockRestore();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(session(t).layouts.map((l) => l.id)).not.toContain(id);
    expect(disk(t)?.layouts.map((l) => l.id) ?? []).not.toContain(id);

    vi.clearAllTimers();
    const wake = setup({ windows: { 1: [] } });
    wake.deps.windowGone = async () => true;
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    await settle();
    expect(active.setups()).toEqual([]);
  });

  it('saves a finished edit while an unrelated session restore is still running', async () => {
    const t = setup({ windows: { 1: [], 2: [] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await pins.mutate(1, (l) => ({ ...l, name: 'Renamed' }));
    void pins.restoreLayout(() => new Promise<void>(() => {}));
    await vi.advanceTimersByTimeAsync(250);
    expect(disk(t).layouts[0]?.name).toBe('Renamed');
  });

  it('takes the debounce snapshot after a blocked backup restore', async () => {
    const t = setup({ windows: { 1: [], 2: [] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    const write = t.local.set;
    let release = () => {};
    const blocked = vi.spyOn(t.local, 'set').mockImplementationOnce(async (items) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await write(items);
    });
    const restored = pins.restoreBackupLayouts([
      layout(99, [item('new', 'https://backup.test/')], { name: 'From backup' }),
    ]);
    await vi.advanceTimersByTimeAsync(1);
    expect(blocked).toHaveBeenCalledTimes(1);
    pins.layoutOf(2);
    await vi.advanceTimersByTimeAsync(250);
    release();
    expect(await restored).toBe(1);
    await settle();
    expect(disk(t).layouts.map(({ name }) => name)).toContain('From backup');
  });

  /** Wakes a manager on `t`'s storage, with window 5 closed and window 1 open. */
  async function wakeClosed(t: ReturnType<typeof setup>) {
    vi.clearAllTimers();
    const wake = setup({ windows: { 1: [] } });
    wake.deps.windowGone = async (w) => w === 5;
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    await settle();
    return active;
  }

  it('keeps a layout whose window closes before its first session copy is saved', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({ windows: { 1: [] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    const write = t.session.set;
    let release = () => {};
    vi.spyOn(t.session, 'set').mockImplementationOnce(async (items) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await write(items);
    });
    await pins.mutate(5, (l) => ({ ...l, name: 'Only copy' }));
    await vi.advanceTimersByTimeAsync(250);
    const id = pins.layoutOf(5).id;
    const failure = vi.spyOn(t.local, 'set').mockRejectedValue(new Error('Disk full'));
    t.setWindows([1, 5].map((id) => ({ id, focused: false, incognito: false })));
    t.resync(5, [pinned(50, 5, 'https://work.test/')]);
    await pins.afterFlush([5]);
    pins.onWindowRemoved(5);
    await vi.advanceTimersByTimeAsync(0);
    release();
    await settle();
    expect(session(t).layouts).toContainEqual(
      expect.objectContaining({ id, name: 'Only copy', incognito: false }),
    );
    // Detached from window 5, which a store could also bind to another layout.
    expect(session(t).bindings.find(({ layoutId }) => layoutId === id)?.windowId).toBeLessThan(0);

    failure.mockRestore();
    const active = await wakeClosed(t);
    expect(active.setups()).toEqual([expect.objectContaining({ id, name: 'Only copy' })]);
  });

  it('does not restore an applied setup once local storage saved its destination', async () => {
    const { t, pins, id, failure } = await provisional();
    pins.onWindowRemoved(5);
    await settle();
    expect(session(t).layouts.map((l) => l.id)).toContain(id);
    failure.mockRestore();
    const sessionFailure = vi.spyOn(t.session, 'set').mockRejectedValue(new Error('Busy'));
    expect(await pins.applySetup(id, 1)).toBeNull();
    await settle();
    // The destination is on disk, but the detached source is still in the session.
    expect(disk(t).layouts.flatMap((l) => flattenItems(l).map((i) => i.homeUrl))).toContain(
      'https://work.test/',
    );
    expect(session(t).layouts.map((l) => l.id)).toContain(id);

    sessionFailure.mockRestore();
    const active = await wakeClosed(t);
    expect(active.setups()).toEqual([]);
    expect(flattenItems(active.layoutOf(1)).map((i) => i.homeUrl)).toEqual(['https://work.test/']);
  });

  it('keeps an applied setup recoverable when its destination is not saved', async () => {
    const { t, pins, id } = await provisional();
    pins.onWindowRemoved(5);
    await settle();
    expect(await pins.applySetup(id, 1)).toBeNull();
    await settle();
    expect(disk(t)?.layouts.map((l) => l.id) ?? []).not.toContain(id);

    const active = await wakeClosed(t);
    expect(active.setups()).toEqual([expect.objectContaining({ id, name: 'Only copy' })]);
  });

  it('keeps the held layout’s session binding when a placeholder binds its window', async () => {
    const { t, id, failure, windows } = await provisional();
    vi.clearAllTimers();
    failure.mockRestore();
    const wake = setup({ windows: {}, windowList: [] });
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    expect(active.layoutOf(5).id).not.toBe(id);
    await settle();
    expect(session(t).bindings.filter(({ windowId }) => windowId === 5)).toEqual([
      { windowId: 5, layoutId: id },
    ]);

    vi.clearAllTimers();
    const next = setup({ windows: {}, windowList: [] });
    const again = new PinManager({ ...next.deps, storage: t.deps.storage });
    await again.loaded;
    await settle();
    next.resync(5, windows[5]);
    next.setWindows([{ id: 5, incognito: false, focused: false }]);
    await again.afterFlush([5]);
    await settle();
    expect(again.layoutOf(5)).toMatchObject({ id, name: 'Only copy', incognito: false });
  });

  it('keeps an applied session-only setup until its destination is saved', async () => {
    const { t, pins, id, failure } = await provisional();
    pins.onWindowRemoved(5);
    await settle();
    expect(await pins.applySetup(id, 1)).toBeNull();
    await settle();
    expect(session(t).layouts.map((l) => l.id)).toContain(id);

    failure.mockRestore();
    const active = await wakeClosed(t);
    expect(active.setups()).toEqual([expect.objectContaining({ id, name: 'Only copy' })]);
  });

  it('never restores a session-only setup once its apply is saved', async () => {
    const { t, pins, id, failure } = await provisional();
    pins.onWindowRemoved(5);
    await settle();
    failure.mockRestore();
    expect(await pins.applySetup(id, 1)).toBeNull();
    await settle();
    expect(session(t).layouts.map((l) => l.id)).not.toContain(id);
    expect(disk(t).layouts.map((l) => l.id)).not.toContain(id);

    const active = await wakeClosed(t);
    expect(active.setups()).toEqual([]);
    expect(flattenItems(active.layoutOf(1)).map((i) => i.homeUrl)).toContain('https://work.test/');
  });

  it('keeps syncing a held session-only workspace while its window is unresolved', async () => {
    const { t, id, failure } = await provisional();
    vi.clearAllTimers();
    failure.mockRestore();
    const wake = setup({ windows: {}, windowList: [] });
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    expect(active.heldWorkspaces()).toEqual(new Set([id]));
  });

  it.each(['placeholder', 'setup'])(
    'tells panels about the %s that confirming a held window changes',
    async (outcome) => {
      const { t, id, failure, windows } = await provisional();
      vi.clearAllTimers();
      failure.mockRestore();
      const wake = setup({ windows: {}, windowList: [] });
      const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
      await active.loaded;
      if (outcome === 'setup') await active.mutate(5, (l) => ({ ...l, name: 'Placeholder' }));
      else active.layoutOf(5);
      await settle();
      wake.sent.length = 0;
      wake.resync(5, windows[5]);
      wake.setWindows([{ id: 5, incognito: false, focused: false }]);
      await active.afterFlush([]);
      const msgs = wake.sent.map(({ msg }) => msg);
      if (outcome === 'placeholder')
        expect(msgs).toContainEqual(
          expect.objectContaining({
            type: 'layout',
            windowId: 5,
            layout: expect.objectContaining({ id }),
          }),
        );
      else
        expect(msgs).toContainEqual(
          expect.objectContaining({
            type: 'setups',
            setups: [expect.objectContaining({ id, name: 'Only copy' })],
          }),
        );
    },
  );

  it('settles a held layout whose window closed when the alive marker is missing', async () => {
    const { t, id, failure } = await provisional();
    failure.mockRestore();
    t.session.data.delete(ALIVE_KEY);
    const active = await wakeClosed(t);
    expect(active.setups()).toEqual([expect.objectContaining({ id, name: 'Only copy' })]);
  });

  it('keeps an open window’s layout when a held copy closes at the setup cap without the alive marker', async () => {
    const open = layout(1, [item('open', 'https://open.test/', 10)], { name: 'Open window' });
    const setups = Array.from({ length: MAX_SETUPS - 1 }, (_, n) =>
      layout(n + 2, [item(`s${n}`, `https://setup${n}.test/`)]),
    );
    const held = layout(100, [item('held', 'https://held.test/')], { name: 'Held' });
    const t = setup({
      windows: { 1: [pinned(10, 1, 'https://open.test/')] },
      local: { [LAYOUTS_KEY]: stored([open, ...setups], [{ windowId: 1, layoutId: open.id }]) },
      session: { [INCOGNITO_LAYOUTS_KEY]: stored([held], [{ windowId: 5, layoutId: held.id }]) },
    });
    t.deps.windowGone = async (w) => w === 5;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(pins.layoutOf(1).id).toBe(open.id);
    expect(disk(t).layouts.map(({ id }) => id)).toContain(open.id);
    expect(pins.setups().map(({ id }) => id)).toContain(held.id);
    // Past the late-restore grace, eviction runs and still spares the open window.
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(pins.layoutOf(1).id).toBe(open.id);
    expect(disk(t).layouts.map(({ id }) => id)).toContain(open.id);
    expect(pins.setups().map(({ id }) => id)).toContain(held.id);
    expect(pins.setups()).toHaveLength(MAX_SETUPS);
  });

  it('settles a held layout whose window closed once a later flush gets a window list', async () => {
    const { t, id, failure } = await provisional();
    vi.clearAllTimers();
    failure.mockRestore();
    const wake = setup({ windows: { 1: [] }, windowList: [] });
    wake.deps.windowGone = async (w) => w === 5;
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    await settle();
    expect(active.setups()).toEqual([]);

    wake.setWindows([{ id: 1, incognito: false, focused: false }]);
    await active.afterFlush([1]);
    await settle();
    expect(active.setups()).toEqual([expect.objectContaining({ id, name: 'Only copy' })]);
    expect(disk(t).layouts).toContainEqual(expect.objectContaining({ id, name: 'Only copy' }));
    expect(session(t).layouts).toEqual([]);
  });

  it('keeps a held layout as a setup when another layout took its window’s local binding', async () => {
    const { t, id, failure, windows } = await provisional();
    vi.clearAllTimers();
    failure.mockRestore();
    const wake = setup({ windows: {}, windowList: [] });
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
    await active.loaded;
    await settle();
    // The window list knows window 5 before a flush confirms the held copy.
    wake.setWindows([{ id: 5, incognito: false, focused: false }]);
    await active.mutate(5, (l) => ({ ...l, name: 'Renamed' }));
    await settle();
    const renamed = active.layoutOf(5).id;
    expect(renamed).not.toBe(id);
    expect(disk(t).bindings).toContainEqual({ windowId: 5, layoutId: renamed });

    vi.clearAllTimers();
    const next = setup({ windows: { 5: windows[5] } });
    const again = new PinManager({ ...next.deps, storage: t.deps.storage });
    await again.loaded;
    await settle();
    expect(again.layoutOf(5)).toMatchObject({ id: renamed, name: 'Renamed' });
    expect(again.setups()).toEqual([expect.objectContaining({ id, name: 'Only copy' })]);
    expect(disk(t).layouts).toContainEqual(expect.objectContaining({ id, name: 'Only copy' }));
  });

  it.each(['before', 'after'])(
    'restores a held setup beside an edited placeholder when local writes recover %s restart',
    async (recovery) => {
      const { t, id, failure, windows } = await provisional();
      vi.clearAllTimers();
      // Let the spy call through until the placeholder is saved, then fail the flush again.
      if (recovery === 'before') failure.mockReset();
      const wake = setup({ windows: {}, windowList: [] });
      const active = new PinManager({ ...wake.deps, storage: t.deps.storage });
      await active.loaded;
      const normal = [{ id: 5, incognito: false, focused: false }];
      if (recovery === 'before') {
        // Finish the startup flush before revealing the normal window, so the copy stays held.
        await settle();
        wake.setWindows(normal);
      }
      await active.mutate(5, (l) => ({ ...l, name: 'Placeholder' }));
      await settle();
      const placeholder = active.layoutOf(5).id;
      if (recovery === 'before') {
        expect(disk(t).layouts).toContainEqual(
          expect.objectContaining({ id: placeholder, name: 'Placeholder' }),
        );
        failure.mockRejectedValue(new Error('Disk full'));
      }
      wake.resync(5, windows[5]);
      if (recovery === 'after') wake.setWindows(normal);
      await active.afterFlush([]);
      await settle();
      expect(active.setups()).toEqual([expect.objectContaining({ id, name: 'Only copy' })]);
      // The kept placeholder is reconciled: its window is normal, so it is too.
      expect(active.layoutOf(5)).toMatchObject({ id: placeholder, incognito: false });
      const bound = session(t).bindings.filter(({ windowId }) => windowId === 5);
      expect(bound.length).toBeLessThanOrEqual(1);
      expect(session(t).bindings.find(({ layoutId }) => layoutId === id)?.windowId).toBeLessThan(0);

      if (recovery === 'before') failure.mockRestore();
      vi.clearAllTimers();
      const next = setup({ windows: { 5: windows[5] } });
      const woken = new PinManager({ ...next.deps, storage: t.deps.storage });
      await woken.loaded;
      await settle();
      expect(woken.setups()).toContainEqual(expect.objectContaining({ id, name: 'Only copy' }));
      if (recovery === 'before') {
        expect(woken.layoutOf(5)).toMatchObject({ id: placeholder, name: 'Placeholder' });
      } else {
        expect(disk(t)?.layouts.map((l) => l.id) ?? []).not.toContain(id);
        expect(session(t).layouts).toContainEqual(
          expect.objectContaining({ id, name: 'Only copy' }),
        );

        failure.mockRestore();
        await vi.advanceTimersByTimeAsync(10_000);
      }
      expect(disk(t).layouts).toContainEqual(expect.objectContaining({ id, name: 'Only copy' }));
    },
  );

  it.each([
    ['confirmed', 1],
    ['closed', 1],
    ['confirmed with a new pin', 2],
  ] as const)(
    'tells sync once per change when a held normal window is %s',
    async (outcome, calls) => {
      // Start without pins so only an explicit new pin changes the layout during reconciliation.
      const { t, id, failure } = await provisional([]);
      vi.clearAllTimers();
      failure.mockRestore();
      const wake = setup({ windows: {}, windowList: [] });
      wake.deps.windowGone = async (w) => w === 5 && outcome === 'closed';
      const onChange = vi.fn();
      const active = new PinManager({ ...wake.deps, storage: t.deps.storage, onChange });
      await active.loaded;
      await settle();
      expect(active.heldWorkspaces()).toEqual(new Set([id]));
      onChange.mockClear();

      if (outcome === 'confirmed with a new pin')
        wake.resync(5, [pinned(51, 5, 'https://new.test/')]);
      wake.setWindows([{ id: outcome === 'closed' ? 1 : 5, incognito: false, focused: false }]);
      await active.afterFlush([]);
      await settle();
      expect(active.heldWorkspaces()).toEqual(new Set());
      if (outcome === 'closed') expect(active.setups()).toEqual([expect.objectContaining({ id })]);
      else expect(active.layoutOf(5).id).toBe(id);
      expect(onChange).toHaveBeenCalledTimes(calls);
    },
  );

  it('tells sync when a held layout’s window turns out private', async () => {
    const { t, failure } = await provisional();
    vi.clearAllTimers();
    failure.mockRestore();
    const wake = setup({ windows: {}, windowList: [] });
    const onChange = vi.fn();
    const active = new PinManager({ ...wake.deps, storage: t.deps.storage, onChange });
    await active.loaded;
    await settle();
    onChange.mockClear();
    wake.resync(5, [pinned(50, 5, 'https://private.test/', { incognito: true })]);
    wake.setWindows([{ id: 5, incognito: true, focused: false }]);
    await active.afterFlush([5]);
    await settle();
    expect(active.heldWorkspaces()).toEqual(new Set());
    expect(JSON.stringify(session(t))).toContain('private.test');
    expect(active.syncWorkspaces()).toEqual([]);
    expect(JSON.stringify(disk(t) ?? {})).not.toContain('private.test');
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('keeps a setup applied before its first session copy is saved', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = setup({ windows: { 1: [] }, session: { [ALIVE_KEY]: true } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    const write = t.session.set;
    let release = () => {};
    vi.spyOn(t.session, 'set').mockImplementationOnce(async (items) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await write(items);
    });
    await pins.mutate(5, (l) => ({ ...l, name: 'Only copy' }));
    await vi.advanceTimersByTimeAsync(250);
    const id = pins.layoutOf(5).id;
    const failure = vi.spyOn(t.local, 'set').mockRejectedValue(new Error('Disk full'));
    t.setWindows([1, 5].map((id) => ({ id, focused: false, incognito: false })));
    t.resync(5, [pinned(50, 5, 'https://work.test/')]);
    await pins.afterFlush([5]);
    pins.onWindowRemoved(5);
    expect(await pins.applySetup(id, 1)).toBeNull();
    release();
    await settle();
    expect(session(t).layouts.map((l) => l.id)).toContain(id);

    failure.mockRestore();
    const active = await wakeClosed(t);
    expect(active.setups()).toEqual([expect.objectContaining({ id, name: 'Only copy' })]);
  });

  it('refuses a backup import while a deleted setup’s session copy is still there', async () => {
    const { t, pins, id, failure } = await provisional();
    pins.onWindowRemoved(5);
    await settle();
    failure.mockRestore();
    const sessionFailure = vi.spyOn(t.session, 'set').mockRejectedValue(new Error('Busy'));
    await pins.deleteSetup(id);
    await settle();
    expect(session(t).layouts.map((l) => l.id)).toContain(id);
    await expect(
      pins.restoreBackupLayouts([
        layout(99, [item('new', 'https://backup.test/')], { name: 'From backup' }),
      ]),
    ).rejects.toThrow();
    expect(disk(t)?.layouts.map(({ name }) => name) ?? []).not.toContain('From backup');

    sessionFailure.mockRestore();
    expect(
      await pins.restoreBackupLayouts([
        layout(99, [item('new', 'https://backup.test/')], { name: 'From backup' }),
      ]),
    ).toBe(1);
    expect(session(t).layouts.map((l) => l.id)).not.toContain(id);
    const active = await wakeClosed(t);
    expect(active.setups().map(({ name }) => name)).toEqual(['From backup']);
  });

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

describe('PinManager sync holds', () => {
  it('keeps the last published workspace while a listed window is held with an empty snapshot', async () => {
    const t = setup({ windows: { 1: [tab(10, { url: 'https://a.com/', windowId: 1 })] } });
    let readHeld = false;
    const pins = new PinManager({ ...t.deps, windowReadHeld: () => readHeld });
    await pins.loaded;
    await settle();
    const prior = pins.syncWorkspaces();
    expect(prior).toHaveLength(1);

    readHeld = true;
    t.resync(1, []);
    const current = pins.syncWorkspaces();
    expect(current).toEqual([]);
    expect(holdPrior(current, pins.heldWorkspaces(), prior)).toEqual(prior);

    readHeld = false;
    expect(pins.heldWorkspaces().size).toBe(0);
  });

  it('holds a bound layout whose window is missing from the list until the window closes', async () => {
    const t = setup({
      windows: {
        1: [pinned(10, 1, 'https://a.com/')],
        2: [pinned(20, 2, 'https://p.com/', { incognito: true })],
      },
      incognito: [2],
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const id = pins.layoutOf(1).id;
    expect(pins.heldWorkspaces().size).toBe(0);

    t.setWindows([]);
    // The incognito window's layout never counts.
    expect([...pins.heldWorkspaces()]).toEqual([id]);

    pins.onWindowRemoved(1);
    await settle();
    expect(pins.heldWorkspaces().size).toBe(0);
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

  it('holds a layout for sync while a restoring window can still claim it (#61)', async () => {
    const { pins, restore8, advance } = await coldStart();
    expect([...pins.heldWorkspaces()]).toEqual([ID(2)]);
    advance(30_000);
    await restore8();
    expect([...pins.heldWorkspaces()]).toEqual([]);
  });

  it('stops holding an unclaimed layout for sync once the grace period ends (#61)', async () => {
    const { pins, advance } = await coldStart();
    advance(61_000);
    expect([...pins.heldWorkspaces()]).toEqual([]);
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
  it.each([{ loading: true }, { discarded: true }])(
    'waits for a transient blank pin to reveal its intended URL (%j)',
    async (state) => {
      const url = 'https://intended.test/';
      const t = setup({ windows: { 1: [pinned(10, 1, 'about:blank', state)] } });
      const pins = new PinManager(t.deps);
      await pins.loaded;
      await settle();
      const blank = layout(8, [], { name: 'Blank', essentials: [item('blank', 'about:blank')] });
      const intended = layout(9, [], { name: 'Intended', essentials: [item('intended', url)] });

      expect(await pins.restoreBackupLayouts([blank, intended])).toBe(2);
      expect(pins.layoutOf(1).name).toBeNull();
      expect(pins.setups().map((s) => s.name)).toEqual(
        expect.arrayContaining(['Blank', 'Intended']),
      );

      t.resync(1, [pinned(10, 1, url, state)]);
      expect(await pins.restoreBackupLayouts([intended])).toBe(1);
      expect(pins.layoutOf(1)).toMatchObject({ name: intended.name, essentials: [{ tabId: 10 }] });
    },
  );

  it('counts a previous replacement pin as a copy in its window', async () => {
    const url = 'https://shared.test/';
    const distinct = 'https://distinct.test/';
    const others = [pinned(12, 1, 'https://a.test/'), pinned(13, 1, 'https://b.test/')];
    const t = setup({
      windows: {
        1: [pinned(10, 1, url), ...others],
        2: [pinned(20, 2, url), pinned(21, 2, distinct)],
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    pins.onReplaced(11, 10);
    t.resync(1, [pinned(11, 1, 'https://replacement.test/'), ...others]);
    const shared = layout(9, [], { name: 'Shared', essentials: [item('shared', url)] });
    const alternative = layout(8, [], {
      name: 'Distinct',
      essentials: [item('distinct', distinct), item('missing', 'https://missing.test/')],
    });

    expect(await pins.restoreBackupLayouts([shared, alternative])).toBe(2);
    expect(pins.layoutOf(2).name).toBe(alternative.name);
  });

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

  it('keeps both tied imports pending when the first of two replacement holds releases', async () => {
    const shared = 'https://shared.test/';
    const peer = pinned(10, 1, shared);
    const own = [
      pinned(20, 2, shared),
      pinned(22, 2, 'https://c.test/'),
      pinned(23, 2, 'https://d.test/'),
    ];
    const t = setup({ windows: { 1: [peer], 2: own } });
    const batch = {};
    const requestResync = vi.fn(() => batch);
    const pins = new PinManager({ ...t.deps, requestResync });
    await pins.loaded;
    await settle();
    const first = pins.onReplaced(11, 10);
    const second = pins.onReplaced(21, 20);
    // Both imports tie in window 1. Only the longer import qualifies in window 2.
    const short = layout(8, [], { name: 'Short', essentials: [item('one', shared)] });
    const long = layout(9, [], {
      name: 'Long',
      essentials: own.map((t, k) => item(`long${k}`, t.url)),
    });
    expect(await pins.restoreBackupLayouts([short, long])).toBe(2);
    const a = pinned(11, 1, shared);
    first.lookup(a);
    t.resync(1, [a]);
    await pins.afterFlush([1], new Map([[1, [a]]]));
    expect(pins.isReplacing(1)).toBe(false);
    expect(pins.isReplacing(2)).toBe(true);
    expect(requestResync).not.toHaveBeenCalled();
    expect(pins.setups()).toHaveLength(2);

    const b = pinned(21, 2, shared);
    const after = [b, ...own.slice(1)];
    second.lookup(b);
    t.resync(2, after);
    await pins.afterFlush([2], new Map([[2, after]]));
    expect(requestResync).toHaveBeenCalledWith(1, true);
    await pins.afterFlush(
      [1, 2],
      new Map([
        [1, [a]],
        [2, after],
      ]),
      new Set(),
      () => true,
      batch,
    );
    expect(pins.layoutOf(1)).toMatchObject({ name: short.name, essentials: [{ tabId: 11 }] });
    expect(pins.layoutOf(2)).toMatchObject({ name: long.name });
    expect(pins.setups()).toHaveLength(0);
  });

  it('waits for another flush before retrying a stale restore read', async () => {
    const url = 'https://pin.test/';
    const tabs = [pinned(10, 1, url)];
    const t = setup({ windows: { 1: tabs } });
    const batch = {};
    const requestResync = vi.fn(() => batch);
    const pins = new PinManager({ ...t.deps, requestResync, storeComplete: () => false });
    await pins.loaded;
    await settle();
    const backup = layout(9, [], { name: 'Imported', essentials: [item('one', url)] });
    await pins.restoreBackupLayouts([backup]);
    expect(requestResync).toHaveBeenCalledWith(1, true);
    requestResync.mockClear();

    // A superseded read releases the batch without a repair hold to prevent an immediate retry.
    await pins.afterFlush([1], new Map([[1, tabs]]), new Set(), () => false, batch);
    expect(requestResync).not.toHaveBeenCalled();
    expect(pins.setups()).toHaveLength(1);

    await pins.afterFlush([1]);
    expect(requestResync).toHaveBeenCalledWith(1, true);
  });

  it.each(['index gap on retry', 'incomplete initial snapshot'])(
    'binds only after a complete read of the peer (%s)',
    async (scenario) => {
      const url = 'https://pin.test/';
      const source = pinned(10, 1, url);
      const peer = pinned(20, 2, 'https://other.test/');
      const t = setup({ windows: { 1: [source], 2: [peer] } });
      let incomplete = scenario === 'incomplete initial snapshot';
      let repairing = false;
      let batch = {};
      const requestResync = vi.fn(() => batch);
      const pins = new PinManager({
        ...t.deps,
        requestResync,
        storeComplete: (w) => w !== 2 || !incomplete,
        windowReadHeld: (w) => w === 2 && repairing,
      });
      await pins.loaded;
      await settle();
      const replacement = incomplete ? undefined : pins.onReplaced(11, 10);
      const backup = layout(9, [], { name: 'Imported', essentials: [item('one', url)] });
      expect(await pins.restoreBackupLayouts([backup])).toBe(1);
      expect(pins.setups()).toHaveLength(1);
      const live = replacement ? pinned(11, 1, url) : source;
      if (replacement) {
        replacement.lookup(live);
        t.resync(1, [live]);
        await pins.afterFlush([1], new Map([[1, [live]]]));
      }
      expect(requestResync).toHaveBeenCalledWith(1, true);
      expect(requestResync).toHaveBeenCalledWith(2, true);
      const reads = new Map([
        [1, [live]],
        [2, [peer]],
      ]);
      const complete = () => true;
      if (scenario === 'index gap on retry') {
        // Every returned tab converted, but the peer's raw indices skipped a tab.
        repairing = true;
        const gapped = batch;
        batch = {};
        requestResync.mockClear();
        await pins.afterFlush([1, 2], reads, new Set(), complete, gapped, complete, (w) => w !== 2);
        expect(pins.setups()).toHaveLength(1);
        expect(requestResync).not.toHaveBeenCalled();
        repairing = false;
        await pins.afterFlush([2], new Map([[2, [peer]]]));
        expect(requestResync).toHaveBeenCalledWith(1, true);
        expect(requestResync).toHaveBeenCalledWith(2, true);
      }
      incomplete = false;
      await pins.afterFlush([1, 2], reads, new Set(), complete, batch);
      expect(pins.layoutOf(1)).toMatchObject({
        name: backup.name,
        essentials: [{ tabId: live.id }],
      });
      expect(pins.setups()).toHaveLength(0);
    },
  );

  it.each(['no edit', 'setup renamed', 'peer window named'] as const)(
    'binds an import a held peer import blocked once the hold releases (%s)',
    async (edit) => {
      const shared = 'https://shared.test/';
      const own = [
        pinned(10, 1, shared),
        pinned(12, 1, 'https://c.test/'),
        pinned(13, 1, 'https://d.test/'),
      ];
      const peer = pinned(20, 2, shared);
      const t = setup({ windows: { 1: own, 2: [peer] } });
      const batch = {};
      const requestResync = vi.fn(() => batch);
      const pins = new PinManager({ ...t.deps, requestResync });
      await pins.loaded;
      await settle();
      const second = pins.layoutOf(2).id;
      const replacement = pins.onReplaced(11, 10);
      // X matches the held window best and ties Y at the peer, so neither binds yet.
      const x = layout(9, [], {
        name: 'Held import',
        essentials: own.map((t, k) => item(`x${k}`, t.url)),
      });
      const y = layout(8, [], { name: 'Peer import', essentials: [item('y', shared)] });

      expect(await pins.restoreBackupLayouts([x, y])).toBe(2);
      expect(pins.layoutOf(2).id).toBe(second);
      expect(
        pins
          .setups()
          .map((s) => s.name)
          .sort(),
      ).toEqual([y.name, x.name].sort());
      const ySetup = pins.setups().find((s) => s.name === y.name);
      const xSetup = pins.setups().find((s) => s.name === x.name);
      if (!ySetup || !xSetup) throw new Error('Expected both imports as setups');
      if (edit === 'setup renamed') await pins.renameSetup(ySetup.id, 'Renamed');
      if (edit === 'peer window named') await pins.mutate(2, (l) => ({ ...l, name: 'Mine' }));

      const tail = pinned(11, 1, shared);
      const after = [tail, ...own.slice(1)];
      replacement.lookup(tail);
      t.resync(1, after);
      await pins.afterFlush([1], new Map([[1, after]]));
      expect(pins.isReplacing(1)).toBe(false);
      const reads = new Map([
        [1, after],
        [2, [peer]],
      ]);
      await pins.afterFlush([1, 2], reads, new Set(), () => true, batch);
      await settle();

      expect(pins.layoutOf(1)).toMatchObject({
        id: xSetup.id,
        name: x.name,
        essentials: [{ tabId: 11 }, { tabId: 12 }, { tabId: 13 }],
      });
      if (edit === 'no edit') {
        expect(pins.layoutOf(2)).toMatchObject({
          id: ySetup.id,
          name: y.name,
          essentials: [{ tabId: 20 }],
        });
        expect(pins.setups()).toHaveLength(0);
        const saved = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
        expect(saved.bindings).toContainEqual({ windowId: 2, layoutId: ySetup.id });
      } else {
        expect(pins.layoutOf(2).id).toBe(second);
        expect(pins.layoutOf(2).name).toBe(edit === 'peer window named' ? 'Mine' : null);
        expect(pins.setups()).toMatchObject([
          { id: ySetup.id, name: edit === 'setup renamed' ? 'Renamed' : y.name },
        ]);
      }
    },
  );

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

  it('keeps the appearance of an unnamed window a named restored layout rebinds', async () => {
    const t = setup({ windows: { 1: [pinned(1, 1, 'https://mail.test/')] } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    await pins.mutate(1, (l) => ({ ...l, themeId: 'nord', accent: 'blue' }));
    await settle();
    const backup = layout(9, [item('mail', 'https://mail.test/')], {
      name: 'Work',
      themeId: 'nord',
      icon: 'star',
    });
    expect(await pins.restoreBackupLayouts([backup])).toBe(1);
    await settle();
    expect(pins.layoutOf(1)).toMatchObject({
      name: 'Work',
      themeId: 'nord',
      accent: 'blue',
      icon: 'star',
    });
    expect(pins.setups()).toHaveLength(0);
  });

  it('keeps a restored layout as a setup when its appearance differs from the window', async () => {
    const t = setup({ windows: { 1: [pinned(1, 1, 'https://mail.test/')] } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    await pins.mutate(1, (l) => ({ ...l, themeId: 'nord' }));
    await settle();
    const backup = layout(9, [item('mail', 'https://mail.test/')], {
      name: 'Work',
      themeId: 'dracula',
    });
    expect(await pins.restoreBackupLayouts([backup])).toBe(1);
    await settle();
    expect(pins.layoutOf(1)).toMatchObject({ name: null, themeId: 'nord' });
    expect(pins.setups()).toMatchObject([{ name: 'Work' }]);
    const saved = (t.local.data.get(LAYOUTS_KEY) as LayoutStore).layouts;
    expect(saved.find((l) => l.name === 'Work')?.themeId).toBe('dracula');
  });

  it('gives an open window the appearance of a matching appearance-only restored layout', async () => {
    const t = setup({ windows: { 1: [pinned(1, 1, 'https://mail.test/', { title: 'mail' })] } });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.sent.length = 0;
    const backup = layout(9, [item('mail', 'https://mail.test/')], {
      themeId: 'dracula',
      density: 'compact',
    });
    expect(await pins.restoreBackupLayouts([backup])).toBe(1);
    await settle();
    expect(pins.layoutOf(1)).toMatchObject({ name: null, themeId: 'dracula', density: 'compact' });
    expect(flattenItems(pins.layoutOf(1)).map((i) => i.tabId)).toEqual([1]);
    expect(t.sent).toContainEqual({
      windowId: 1,
      msg: { type: 'layout', windowId: 1, layout: pins.layoutOf(1) },
    });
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

it('persists pruned consumed setup ids on load without rewriting layouts', async () => {
  const kept = layout(1, [item('kept', 'https://kept.test/')]);
  const t = setup({
    windows: {},
    local: { 'layouts:applied': ['gone', kept.id] },
    session: {
      [ALIVE_KEY]: true,
      [INCOGNITO_LAYOUTS_KEY]: stored([kept], [{ windowId: -1000, layoutId: kept.id }]),
    },
  });
  const pins = new PinManager(t.deps);
  await pins.loaded;
  expect(t.local.sets).toEqual([{ 'layouts:applied': [kept.id] }]);
  expect(pins.setups()).toEqual([]);
});

it('writes pruned consumed setup ids with a backup restore if the load write failed', async () => {
  const t = setup({
    windows: {},
    local: { 'layouts:applied': ['gone'] },
    session: { [ALIVE_KEY]: true },
  });
  vi.spyOn(t.local, 'set').mockRejectedValueOnce(new Error('Disk busy'));
  const pins = new PinManager(t.deps);
  await pins.loaded;
  await settle();
  expect(await pins.restoreBackupLayouts([layout(99, [item('new', 'https://new.test/')])])).toBe(1);
  const write = t.local.sets.find((items) => LAYOUTS_KEY in items && 'layouts:applied' in items);
  expect(write?.['layouts:applied']).toEqual([]);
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

describe('PinManager at capacity while a window is unsettled (#61)', () => {
  const full = () =>
    Array.from({ length: MAX_SETUPS }, (_, k) =>
      layout(k + 1, [item(`s${k}`, `https://s${k}.com/`)], { name: `Setup ${k + 1}` }),
    );
  const mine = () =>
    layout(100, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')], {
      name: 'Mine',
      lastUsed: 1e12,
    });

  it('retries an inconclusive probe before unbinding an unlisted window', async () => {
    const t = setup({
      windows: { 1: [tab(1)] },
      local: { [LAYOUTS_KEY]: stored([mine()], [{ windowId: 7, layoutId: ID(100) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const probe = vi
      .fn<(windowId: number) => Promise<boolean | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(true);
    t.deps.windowGone = probe;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(probe.mock.calls).toEqual([[7]]);
    expect(pins.heldWorkspaces().has(ID(100))).toBe(true);
    expect(pins.setups()).toEqual([]);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(probe.mock.calls).toEqual([[7], [7]]);
    expect(pins.heldWorkspaces().has(ID(100))).toBe(false);
    expect(pins.setups().map((s) => s.id)).toEqual([ID(100)]);
  });

  it('keeps the binding and stops probing when a retry finds the window open', async () => {
    const t = setup({
      windows: { 1: [tab(1)] },
      local: { [LAYOUTS_KEY]: stored([mine()], [{ windowId: 7, layoutId: ID(100) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const probe = vi
      .fn<(windowId: number) => Promise<boolean | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(false);
    t.deps.windowGone = probe;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(probe.mock.calls).toEqual([[7]]);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(probe.mock.calls).toEqual([[7], [7]]);
    expect(pins.heldWorkspaces().has(ID(100))).toBe(true);
    expect(pins.setups()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the binding and skips the retry when the window is listed again', async () => {
    const t = setup({
      windows: { 1: [tab(1)] },
      local: { [LAYOUTS_KEY]: stored([mine()], [{ windowId: 7, layoutId: ID(100) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const probe = vi
      .fn<(windowId: number) => Promise<boolean | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValue(true);
    t.deps.windowGone = probe;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(probe.mock.calls).toEqual([[7]]);
    expect(vi.getTimerCount()).toBe(1);
    t.setWindows([...t.deps.windows(), { id: 7, incognito: false, focused: false }]);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(probe.mock.calls).toEqual([[7]]);
    expect(pins.layoutOf(7).id).toBe(ID(100));
    expect(pins.setups()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('unbinds once when a removal event arrives during a retry probe', async () => {
    const t = setup({
      windows: { 1: [tab(1)] },
      local: { [LAYOUTS_KEY]: stored([mine()], [{ windowId: 7, layoutId: ID(100) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const pending = Promise.withResolvers<boolean | null>();
    const probe = vi
      .fn<(windowId: number) => Promise<boolean | null>>()
      .mockResolvedValueOnce(null)
      .mockReturnValueOnce(pending.promise);
    t.deps.windowGone = probe;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(probe.mock.calls).toEqual([[7], [7]]);
    expect(pins.heldWorkspaces().has(ID(100))).toBe(true);
    pins.onWindowRemoved(7);
    pending.resolve(null);
    await settle();

    expect(pins.heldWorkspaces().has(ID(100))).toBe(false);
    expect(pins.setups().map((s) => s.id)).toEqual([ID(100)]);
    expect(t.sent.filter(({ msg }) => msg.type === 'setups')).toEqual([
      { windowId: null, msg: { type: 'setups', setups: pins.setups() } },
    ]);
    expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).bindings).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['inconclusive responses', 'rejections'])(
    'stops probing after six attempts and keeps the binding after %s',
    async (outcome) => {
      const bindings = [{ windowId: 7, layoutId: ID(100) }];
      const t = setup({
        windows: { 1: [tab(1)] },
        local: { [LAYOUTS_KEY]: stored([mine()], bindings) },
        session: { [ALIVE_KEY]: true },
      });
      const probe = vi.fn<(windowId: number) => Promise<boolean | null>>();
      if (outcome === 'rejections') probe.mockRejectedValue(new Error('Window unavailable'));
      else probe.mockResolvedValue(null);
      t.deps.windowGone = probe;
      const pins = new PinManager(t.deps);
      await pins.loaded;

      await vi.advanceTimersByTimeAsync(120_000);

      expect(probe).toHaveBeenCalledTimes(6);
      expect(pins.heldWorkspaces().has(ID(100))).toBe(true);
      expect(pins.setups()).toEqual([]);
      expect((t.local.data.get(LAYOUTS_KEY) as LayoutStore).bindings).toEqual(bindings);
    },
  );

  it.each([
    [false, 'keeps the binding of a window missing from the list'],
    [true, 'unbinds a window the browser confirms is gone'],
  ])('on wake, gone=%s %s', async (gone, _name) => {
    const t = setup({
      windows: { 1: [tab(1)] },
      local: { [LAYOUTS_KEY]: stored([...full(), mine()], [{ windowId: 7, layoutId: ID(100) }]) },
      session: { [ALIVE_KEY]: true },
    });
    const probed: number[] = [];
    t.deps.windowGone = async (w) => {
      probed.push(w);
      return gone;
    };
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    expect(probed).toEqual([7]);
    const ids = pins
      .setups()
      .filter((s) => !s.recovered)
      .map((s) => s.id);
    expect(ids).toHaveLength(MAX_SETUPS);
    const persisted = t.local.data.get(LAYOUTS_KEY) as LayoutStore | undefined;
    if (gone) {
      // A confirmed close is an ordinary close: the least recently used moves to Recovery.
      expect(ids).toContain(ID(100));
      expect(ids).not.toContain(ID(1));
      expect(
        pins
          .setups()
          .filter((s) => s.recovered)
          .map((s) => s.id),
      ).toEqual([ID(1)]);
    } else {
      expect(ids).not.toContain(ID(100));
      expect(ids).toContain(ID(1));
      expect(persisted?.bindings ?? [{ windowId: 7, layoutId: ID(100) }]).toEqual([
        { windowId: 7, layoutId: ID(100) },
      ]);
      expect(t.notices).toEqual([]);
    }
  });

  /** Cold start with window 7 showing only a placeholder while `Mine` is still restoring. */
  async function coldStart() {
    const t = setup({
      windows: { 7: [tab(1, { windowId: 7 })] },
      // Bound to a window of the previous session, whose id is gone now.
      local: { [LAYOUTS_KEY]: stored([...full(), mine()], [{ windowId: 3, layoutId: ID(100) }]) },
    });
    let clock = 1_000_000;
    t.deps.now = () => clock;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    return { t, pins, advance: (ms: number) => (clock += ms) };
  }

  it('evicts nothing while a restoring window can still claim its layout', async () => {
    const { t, pins, advance } = await coldStart();
    expect(pins.setups().map((s) => s.id)).toContain(ID(1));

    advance(30_000);
    t.setWindows([
      { id: 7, incognito: false, focused: false },
      { id: 8, incognito: false, focused: true },
    ]);
    t.resync(8, [pinned(20, 8, 'https://a.com/'), pinned(21, 8, 'https://b.com/')]);
    await pins.afterFlush([8]);
    await settle();
    expect(pins.layoutOf(8).id).toBe(ID(100));

    advance(61_000);
    await vi.advanceTimersByTimeAsync(61_000);
    const ids = pins.setups().map((s) => s.id);
    expect(ids).toHaveLength(MAX_SETUPS);
    expect(ids).toContain(ID(1));
    expect(t.notices).toEqual([]);
  });

  it('keeps the layout late matching left unclaimed, moving the oldest to Recovery', async () => {
    const { pins, advance } = await coldStart();
    expect(pins.setups()).toHaveLength(MAX_SETUPS + 1);

    advance(61_000);
    await vi.advanceTimersByTimeAsync(61_000);
    const setups = pins.setups();
    expect(setups).toHaveLength(MAX_SETUPS + 1);
    const ordinary = setups.filter((s) => !s.recovered).map((s) => s.id);
    expect(ordinary).toHaveLength(MAX_SETUPS);
    expect(ordinary).toContain(ID(100));
    expect(setups.filter((s) => s.recovered).map((s) => s.id)).toEqual([ID(1)]);
  });
});

describe('restart matching binds only a confirmed unique match (#110)', () => {
  const work = () =>
    layout(1, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')], {
      name: 'Work',
      lastUsed: 5,
    });
  /** The saved layout survives unchanged and unbound: name, items and their ids. */
  async function expectKept(t: ReturnType<typeof setup>, pins: PinManager, saved: WindowLayout) {
    expect(pins.setups().map((s) => s.id)).toContain(saved.id);
    for (const w of t.deps.windows()) expect(pins.layoutOf(w.id).id).not.toBe(saved.id);
    const persisted = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    const kept = persisted.layouts.find((l) => l.id === saved.id);
    expect(kept?.name).toBe(saved.name);
    expect(kept && flattenItems(kept).map((i) => [i.id, i.homeUrl, i.tabId])).toEqual(
      flattenItems(saved).map((i) => [i.id, i.homeUrl, null]),
    );
    expect(persisted.bindings.some((b) => b.layoutId === saved.id)).toBe(false);
  }

  it('keeps a layout unbound when its pins were copied into two windows', async () => {
    const saved = work();
    const t = setup({
      windows: {
        7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')],
        8: [pinned(20, 8, 'https://a.com/'), pinned(21, 8, 'https://b.com/')],
      },
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    await expectKept(t, pins, saved);
  });

  it('keeps a layout unbound while a peer window could not be read', async () => {
    const saved = work();
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')], 8: [] },
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    t.deps.storeComplete = (w) => w !== 8;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    await expectKept(t, pins, saved);
  });

  it('keeps both layouts unbound when an unresolved pin could belong to either', async () => {
    const a = layout(1, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')]);
    const b = layout(2, [item('ja', 'https://a.com/'), item('jc', 'https://c.com/')]);
    const t = setup({
      windows: {
        7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'about:blank', { discarded: true })],
      },
      local: { [LAYOUTS_KEY]: stored([a, b]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    await expectKept(t, pins, a);
    await expectKept(t, pins, b);
  });

  it('keeps a late window that gave up waiting as a rival for its copied pins', async () => {
    const saved = work();
    const t = setup({
      windows: { 9: [tab(1, { windowId: 9 })] },
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    let clock = 1_000_000;
    t.deps.now = () => clock;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();

    // Windows 7 and 8 come back late, both with copies of Work's pins.
    t.setWindows([9, 7, 8].map((id) => ({ id, incognito: false, focused: false })));
    t.resync(7, [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')]);
    const copies = [pinned(20, 8, 'https://a.com/'), pinned(21, 8, 'https://b.com/')];
    t.resync(8, copies);
    await pins.afterFlush([7, 8]);
    // Window 8 keeps changing past its maximum wait, so it is reconciled on its own.
    for (let i = 0; i < 8; i++) {
      clock += 1000;
      t.resync(8, [...copies, tab(30 + i, { windowId: 8, url: `https://n${i}.test/` })]);
      await pins.afterFlush([8]);
      await vi.advanceTimersByTimeAsync(1000);
    }
    clock += 2000;
    await settle();

    expect(pins.layoutOf(8).id).not.toBe(saved.id);
    await expectKept(t, pins, saved);
  });

  it.each([false, true])('persists a late contender only when newly added (%s)', async (listed) => {
    let clock = 1_000_000;
    const saved = work();
    const t = setup({
      windows: { 7: [tab(10, { windowId: 7 })] },
      local: { [LAYOUTS_KEY]: stored([saved]) },
      session: {
        [ALIVE_KEY]: true,
        [LATE_KEY]: {
          startup: true,
          until: clock + 60_000,
          candidates: [saved.id],
          contenders: listed ? [7] : [],
        },
      },
    });
    t.deps.now = () => clock;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    t.session.sets.length = 0;

    t.resync(7, [pinned(10, 7, 'https://different.test/')]);
    await pins.afterFlush([7]);
    clock += 6000;
    await pins.afterFlush([7]);
    await settle();

    const lateWrites = t.session.sets.filter((write) => LATE_KEY in write);
    expect(lateWrites.map((write) => write[LATE_KEY])).toEqual(
      listed ? [] : [expect.objectContaining({ contenders: [7] })],
    );
  });

  it('keeps a restart window mid-replacement as a rival until the grace period ends', async () => {
    const saved = layout(1, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')], {
      name: 'Work',
    });
    const t = setup({
      windows: {
        7: [pinned(10, 7, 'https://a.com/')],
        8: [pinned(20, 8, 'https://a.com/'), pinned(21, 8, 'https://b.com/')],
      },
      windowList: [],
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    // Window 8 is still replacing a tab id when the windows first show up.
    pins.onReplaced(21, 22);
    t.setWindows([7, 8].map((id) => ({ id, incognito: false, focused: false })));
    await pins.afterFlush([7, 8]);
    await settle();
    expect(pins.layoutOf(7).id).not.toBe(saved.id);
    expect(pins.layoutOf(8).id).not.toBe(saved.id);

    // Once the replacement and the grace period are over, window 8 no longer blocks: Work
    // goes to the window that really holds its pins.
    await vi.advanceTimersByTimeAsync(LATE_RESTORE_MS);
    expect(pins.layoutOf(8).id).toBe(saved.id);
    expect(pins.layoutOf(7).id).not.toBe(saved.id);
  });

  it('still binds a unique match when the peer windows are readable', async () => {
    const saved = work();
    const t = setup({
      windows: {
        7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')],
        8: [pinned(20, 8, 'https://other.com/')],
      },
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    t.deps.storeComplete = () => true;
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(pins.layoutOf(7).id).toBe(saved.id);
    expect(flattenItems(pins.layoutOf(7)).map((i) => [i.id, i.tabId])).toEqual([
      ['ia', 10],
      ['ib', 11],
    ]);
  });
});

describe('Match this window binds a setup automatic matching left tied (#112)', () => {
  const work = () =>
    layout(1, [item('ia', 'https://a.com/'), item('ib', 'https://b.com/')], {
      name: 'Work',
      lastUsed: 5,
      essentials: [item('is', 'https://staple.test/')],
    });
  const changed = 'The window or setup changed. Choose a setup again in Window setups.';

  /** Windows 7 and 8 both show Work's pins, so restart matching leaves Work tied with both. */
  async function tied(
    o: { session?: Record<string, unknown>; others?: WindowLayout[]; saved?: WindowLayout } = {},
  ) {
    const saved = o.saved ?? work();
    const t = setup({
      windows: {
        7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')],
        8: [pinned(20, 8, 'https://a.com/'), pinned(21, 8, 'https://b.com/')],
        9: [pinned(30, 9, 'https://a.com/', { incognito: true })],
      },
      incognito: [9],
      local: { [LAYOUTS_KEY]: stored([saved, ...(o.others ?? [])]) },
      session: o.session,
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const token = (w: number, setupId = saved.id) =>
      pins
        .setups()
        .find((s) => s.id === setupId)
        ?.restore?.find((r) => r.windowId === w)?.token;
    return { t, pins, saved, token };
  }

  /** The setup is still saved exactly once, unbound, with its name, Staples and item ids. */
  async function expectKept(t: ReturnType<typeof setup>, pins: PinManager, saved: WindowLayout) {
    await settle();
    expect(pins.setups().filter((s) => s.id === saved.id)).toHaveLength(1);
    for (const w of [7, 8, 9]) expect(pins.layoutOf(w).id).not.toBe(saved.id);
    const persisted = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    const kept = persisted.layouts.filter((l) => l.id === saved.id);
    expect(kept).toHaveLength(1);
    expect(kept[0]?.name).toBe('Work');
    expect(flattenItems(kept[0] as WindowLayout).map((i) => [i.id, i.tabId])).toEqual([
      ['is', null],
      ['ia', null],
      ['ib', null],
    ]);
    expect(persisted.bindings.some((b) => b.layoutId === saved.id)).toBe(false);
  }

  it('offers the tie to both windows and binds the setup to the chosen one', async () => {
    const { t, pins, saved, token } = await tied();
    expect(token(7)).toMatch(/^[0-9a-f]{16}$/);
    expect(token(8)).toMatch(/^[0-9a-f]{16}$/);
    expect(token(9)).toBeUndefined();

    expect(await pins.associateSetup(saved.id, 7, token(7) as string)).toBe(true);
    await settle();
    const l = pins.layoutOf(7);
    expect([l.id, l.name]).toEqual([saved.id, 'Work']);
    expect(l.essentials.map((i) => i.id)).toEqual(['is']);
    expect(flattenItems(l).map((i) => [i.id, i.tabId])).toEqual([
      ['is', null],
      ['ia', 10],
      ['ib', 11],
    ]);
    // Bound once, to window 7 only, and no longer offered anywhere.
    expect(pins.layoutOf(8).id).not.toBe(saved.id);
    expect(pins.setups().map((s) => s.id)).not.toContain(saved.id);
    const persisted = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    expect(persisted.layouts.filter((x) => x.id === saved.id)).toHaveLength(1);
    expect(persisted.bindings.filter((b) => b.layoutId === saved.id)).toHaveLength(1);
  });

  it('binds nothing for a stale token or another window’s token', async () => {
    const { t, pins, saved, token } = await tied();
    const first = token(7) as string;
    const commands = {} as CommandDeps;
    // The other window's token never binds this one.
    expect(await pins.associateSetup(saved.id, 7, token(8) as string)).toBe(false);
    // Window 7 changes after the panel showed the choice.
    t.resync(7, [
      pinned(10, 7, 'https://a.com/'),
      pinned(11, 7, 'https://b.com/'),
      pinned(12, 7, 'https://new.test/'),
    ]);
    await pins.afterFlush([7]);
    expect(
      await runPinCommand(
        { type: 'setupAssociate', setupId: saved.id, windowId: 7, token: first },
        pins,
        commands,
        false,
      ),
    ).toBe(changed);
    // The setup changes too.
    const second = token(7) as string;
    expect(second).not.toBe(first);
    await pins.renameSetup(saved.id, 'Work 2');
    expect(await pins.associateSetup(saved.id, 7, second)).toBe(false);
    await pins.renameSetup(saved.id, 'Work');
    await expectKept(t, pins, saved);

    // The current token still binds, keeping the pin the browser added natively (#55's limit).
    expect(await pins.associateSetup(saved.id, 7, token(7) as string)).toBe(true);
    await settle();
    expect(flattenItems(pins.layoutOf(7)).map((i) => i.tabId)).toEqual([null, 10, 11, 12]);
  });

  it('refuses a token for another setup offered to the same window', async () => {
    const other = { ...work(), id: ID(2), name: 'Other' };
    const { t, pins, saved, token } = await tied({ others: [other] });
    const otherToken = token(7, other.id);
    expect(otherToken).toBeDefined();
    expect(token(7)).toBeDefined();
    expect(await pins.associateSetup(saved.id, 7, otherToken as string)).toBe(false);
    expect(pins.hasSetup(other.id)).toBe(true);
    await expectKept(t, pins, saved);
  });

  it('keeps both setup items with the same home URL when only one has a pinned tab', async () => {
    const saved = work();
    saved.pinned.push(item('ia2', 'https://a.com/'));
    const { pins, token } = await tied({ saved });
    expect(await pins.associateSetup(saved.id, 7, token(7) as string)).toBe(true);
    expect(flattenItems(pins.layoutOf(7)).map((i) => [i.id, i.tabId])).toEqual([
      ['is', null],
      ['ia', 10],
      ['ib', 11],
      ['ia2', null],
    ]);
  });

  it('reports the item limit and keeps both layouts when Match would exceed it', async () => {
    const saved = work();
    saved.pinned.push(
      ...Array.from({ length: MAX_ITEMS - 3 }, (_, i) => item(`extra${i}`, `https://x${i}.test/`)),
    );
    const { t, pins, token } = await tied({ saved });
    await vi.advanceTimersByTimeAsync(LATE_RESTORE_MS);
    const ab = [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')];
    t.resync(7, [...ab, pinned(12, 7, 'https://new.test/')]);
    await pins.afterFlush([7]);
    pins.onTabRemoved(12, 7);
    t.resync(7, ab);
    await pins.afterFlush([7]);
    await settle();
    const own = pins.layoutOf(7);
    expect(flattenItems(own)).toContainEqual(
      expect.objectContaining({ homeUrl: 'https://new.test/', tabId: null }),
    );
    const before = structuredClone(t.local.data.get(LAYOUTS_KEY));
    const shown = token(7);
    expect(shown).toBeDefined();

    expect(
      await runPinCommand(
        { type: 'setupAssociate', setupId: saved.id, windowId: 7, token: shown as string },
        pins,
        {} as CommandDeps,
        false,
      ),
    ).toBe(`A window holds at most ${MAX_ITEMS} pinned tabs`);
    await settle();
    expect(pins.layoutOf(7)).toEqual(own);
    expect(pins.hasSetup(saved.id)).toBe(true);
    expect(t.local.data.get(LAYOUTS_KEY)).toEqual(before);
  });

  it('sees a native unpin still waiting for a flush before it binds (#132)', async () => {
    const { t, pins, saved, token } = await tied();
    const shown = token(7) as string;
    // Tab 11 was unpinned natively; the event is queued but the store has not seen it yet.
    let queued = new ChangeSet();
    queued.upserts.set(11, tab(11, { windowId: 7, url: 'https://b.com/', title: 'T11' }));
    queued.resync.add(7);
    const flushes: number[] = [];
    t.deps.tabsPending = (w) => queued.touches(w, (id) => t.store.get(id));
    t.deps.drainTabs = async (w) => {
      flushes.push(w);
      t.resync(7, [
        pinned(10, 7, 'https://a.com/'),
        tab(11, { windowId: 7, url: 'https://b.com/' }),
      ]);
      queued = new ChangeSet();
      await pins.afterFlush([7]);
    };
    expect(await pins.associateSetup(saved.id, 7, shown)).toBe(false);
    expect(flushes).toEqual([7]);
    await settle();
    expect(pins.layoutOf(7).id).not.toBe(saved.id);
    // The setup keeps every item. With the tie gone, matching binds it to window 8 alone.
    const persisted = t.local.data.get(LAYOUTS_KEY) as LayoutStore;
    const kept = persisted.layouts.filter((l) => l.id === saved.id);
    expect(kept).toHaveLength(1);
    expect(flattenItems(kept[0] as WindowLayout).map((i) => i.id)).toEqual(['is', 'ia', 'ib']);
    expect(persisted.bindings.filter((b) => b.layoutId === saved.id)).toEqual([
      expect.objectContaining({ windowId: 8 }),
    ]);
  });

  it('binds nothing while tab changes for the window stay queued (#132)', async () => {
    const { t, pins, saved, token } = await tied();
    t.deps.tabsPending = (w) => w === 7;
    t.deps.drainTabs = async () => {};
    expect(
      await runPinCommand(
        { type: 'setupAssociate', setupId: saved.id, windowId: 7, token: token(7) as string },
        pins,
        {} as CommandDeps,
        false,
      ),
    ).toBeNull();
    await expectKept(t, pins, saved);
    // Other windows' queued changes don't hold this one up.
    expect(await pins.associateSetup(saved.id, 8, token(8) as string)).toBe(true);
  });

  it('refuses a restore requested before the setup loads while tab changes stay queued', async () => {
    const saved = work();
    const t = setup({
      windows: {
        7: [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')],
        8: [pinned(20, 8, 'https://a.com/'), pinned(21, 8, 'https://b.com/')],
      },
      local: { [LAYOUTS_KEY]: stored([saved]) },
    });
    const release = t.local.hold();
    let pending = true;
    t.deps.tabsPending = (w) => w === 7 && pending;
    t.deps.drainTabs = vi.fn(async () => {});
    const pins = new PinManager(t.deps);
    expect(pins.hasSetup(saved.id)).toBe(false);
    const restore = runPinCommand(
      { type: 'setupAssociate', setupId: saved.id, windowId: 7, token: '0000000000000000' },
      pins,
      {} as CommandDeps,
      false,
    );
    release();
    expect(await restore).toBeNull();
    expect(t.deps.drainTabs).toHaveBeenCalledWith(7);
    await expectKept(t, pins, saved);

    pending = false;
    const option = pins
      .setups()
      .find((s) => s.id === saved.id)
      ?.restore?.find((r) => r.windowId === 7);
    expect(option).toBeDefined();
    expect(await pins.associateSetup(saved.id, 7, option?.token as string)).toBe(true);
    expect(pins.layoutOf(7).id).toBe(saved.id);
  });

  it('binds a busy window whose queued updates leave its pins alone (#145)', async () => {
    const { t, pins, saved, token } = await tied();
    // Title, favicon and loading updates keep arriving faster than the flushes clear them.
    const busy = new ChangeSet();
    busy.upserts.set(
      10,
      pinned(10, 7, 'https://a.com/', { title: 'Loading…', loading: true, favIconUrl: 'x' }),
    );
    busy.upserts.set(11, pinned(11, 7, 'https://b.com/', { title: 'Inbox (3)' }));
    t.deps.tabsPending = (w) => busy.touches(w, (id) => t.store.get(id));
    t.deps.drainTabs = async () => {};
    expect(await pins.associateSetup(saved.id, 7, token(7) as string)).toBe(true);
    await settle();
    expect(pins.layoutOf(7).id).toBe(saved.id);
  });

  it('refuses an incognito window', async () => {
    const { t, pins, saved, token } = await tied();
    const commands = {} as CommandDeps;
    const normal = token(7) as string;
    expect(
      await runPinCommand(
        { type: 'setupAssociate', setupId: saved.id, windowId: 9, token: normal },
        pins,
        commands,
        true,
      ),
    ).toBe("Saved setups can't be applied to incognito windows");
    expect(await pins.associateSetup(saved.id, 9, normal)).toBe(false);
    expect(pins.layoutOf(9).incognito).toBe(true);
    expect(flattenItems(pins.layoutOf(9)).map((i) => i.id)).not.toContain('ia');
    await expectKept(t, pins, saved);
  });

  it('refuses a window that already has a setup of its own', async () => {
    const { t, pins, saved, token } = await tied();
    const stale = token(7) as string;
    await runPinCommand(
      { type: 'renameWindow', windowId: 7, name: 'Mine' },
      pins,
      {} as CommandDeps,
    );
    await settle();
    const own = pins.layoutOf(7);
    expect(token(7)).toBeUndefined();
    expect(await pins.associateSetup(saved.id, 7, stale)).toBe(false);
    await settle();
    expect(pins.layoutOf(7)).toEqual(own);
    await expectKept(t, pins, saved);
    // Window 8 can still take it.
    expect(token(8)).toBeDefined();
  });

  it('points Apply at Match this window instead of copying the setup', async () => {
    const { t, pins, saved } = await tied();
    expect(
      await runPinCommand(
        { type: 'setupApply', setupId: saved.id, windowId: 7 },
        pins,
        {} as CommandDeps,
        false,
      ),
    ).toMatch(/Match this window/);
    expect(flattenItems(pins.layoutOf(7)).map((i) => i.id)).not.toContain('ia');
    await expectKept(t, pins, saved);
  });

  it.for(['window read', 'window closed', 'setup deleted'])(
    'handles a pending match while a pinned URL is unknown, then %s (#365)',
    async (outcome, { onTestFinished }) => {
      const { t, pins, token } = await tied();
      const [setup] = pins.setups();
      const tie = setup?.restore?.find((r) => r.windowId === 7);
      if (!setup || !tie) throw new Error('Expected a tied setup');

      // Vitest runs without the Svelte compiler.
      const identity = (value: unknown) => value;
      vi.stubGlobal('$state', Object.assign(identity, { raw: identity }));
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      const panel = new TabState({ surface: 'window', windowId: 7 });
      const send = vi.fn<(message: PanelMessage) => void>();
      const addListener = vi.fn<(listener: (msg: WorkerMessage) => void) => void>();
      closeBrowser.windows.get.mockResolvedValueOnce({ id: 7, incognito: false });
      closeBrowser.runtime.connect.mockReturnValueOnce({
        postMessage: send,
        onMessage: { addListener },
        onDisconnect: { addListener: vi.fn() },
        disconnect: vi.fn(),
      });
      await panel.start();
      onTestFinished(() => panel.dispose());
      const receive = addListener.mock.lastCall?.[0];
      if (!receive) throw new Error('Expected a connected panel');
      const status = panel.matchSetup(setup, tie);
      const request = send.mock.lastCall?.[0];
      if (request?.type !== 'setupAssociate' || request.requestId === undefined)
        throw new Error('Expected a numbered match request');

      const deliverSetups = () => {
        const updates = t.sent.splice(0).filter(({ msg }) => msg.type === 'setups');
        expect(updates.length).toBeGreaterThan(0);
        for (const { msg } of updates) receive(msg);
      };
      t.sent.length = 0;
      t.resync(7, [
        pinned(10, 7, 'https://a.com/'),
        pinned(11, 7, 'about:blank', { loading: true }),
      ]);
      await pins.afterFlush([7]);
      expect(token(7)).toBeUndefined();
      deliverSetups();
      expect(status.text).toContain('Matching');

      if (outcome === 'window read') {
        t.resync(7, [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')]);
        await pins.afterFlush([7]);
        expect(token(7)).toBeDefined();
      } else if (outcome === 'window closed') {
        pins.onWindowRemoved(7);
        await settle();
      } else {
        await pins.deleteSetup(setup.id);
      }
      deliverSetups();
      if (outcome !== 'window read') expect(status.text).toBe('');
      receive({ type: 'setupMatchPending', requestId: request.requestId, text: 'Retry' });
      expect(status.text).toBe(outcome === 'window read' ? 'Retry' : '');
    },
  );

  it('keeps a tied setup from Apply while its window cannot be read or shows no URL yet', async () => {
    const { t, pins, saved, token } = await tied();
    const old = token(7) as string;
    t.deps.storeComplete = (w) => w !== 7;
    expect(token(7)).toBeUndefined();
    expect(await pins.applySetup(saved.id, 7)).toBe('restore-pending');
    expect(await pins.associateSetup(saved.id, 7, old)).toBe(false);
    t.deps.storeComplete = () => true;
    t.resync(7, [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'about:blank', { loading: true })]);
    await pins.afterFlush([7]);
    expect(token(7)).toBeUndefined();
    expect(
      await runPinCommand(
        { type: 'setupApply', setupId: saved.id, windowId: 7 },
        pins,
        {} as CommandDeps,
        false,
      ),
    ).toBe('This setup belongs to this window. Wait for its pinned tabs to load, then try again.');
    await expectKept(t, pins, saved);
    t.resync(7, [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')]);
    await pins.afterFlush([7]);
    expect(token(7)).toBeDefined();
    expect(await pins.applySetup(saved.id, 7)).toBe('restore');
  });

  it('keeps a pin the window holds dormant when it is matched', async () => {
    const { t, pins, saved, token } = await tied();
    // A tied window's pins are only adopted once the late-restore grace period ends.
    await vi.advanceTimersByTimeAsync(LATE_RESTORE_MS);
    const ab = [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')];
    t.resync(7, [...ab, pinned(12, 7, 'https://new.test/')]);
    await pins.afterFlush([7]);
    await settle();
    expect(flattenItems(pins.layoutOf(7)).map((i) => i.tabId)).toEqual([10, 11, 12]);
    pins.onTabRemoved(12, 7);
    t.resync(7, ab);
    await pins.afterFlush([7]);
    await settle();
    expect(await pins.associateSetup(saved.id, 7, token(7) as string)).toBe(true);
    await settle();
    expect(flattenItems(pins.layoutOf(7)).map((i) => [i.homeUrl, i.tabId])).toEqual([
      ['https://staple.test/', null],
      ['https://a.com/', 10],
      ['https://b.com/', 11],
      ['https://new.test/', null],
    ]);
  });

  it('keeps a closed pin that shares its URL with a pin still open when matched', async () => {
    const { t, pins, saved, token } = await tied();
    await vi.advanceTimersByTimeAsync(LATE_RESTORE_MS);
    const ab = [pinned(10, 7, 'https://a.com/'), pinned(11, 7, 'https://b.com/')];
    t.resync(7, [...ab, pinned(12, 7, 'https://a.com/')]);
    await pins.afterFlush([7]);
    await settle();
    pins.onTabRemoved(12, 7);
    t.resync(7, ab);
    await pins.afterFlush([7]);
    await settle();
    expect(await pins.associateSetup(saved.id, 7, token(7) as string)).toBe(true);
    await settle();
    expect(flattenItems(pins.layoutOf(7)).map((i) => [i.homeUrl, i.tabId])).toEqual([
      ['https://staple.test/', null],
      ['https://a.com/', 10],
      ['https://b.com/', 11],
      ['https://a.com/', null],
    ]);
  });

  it('keeps a closed pin dormant when an extra open pin shares its URL during grace', async () => {
    const saved = work();
    const url = 'https://a.com/';
    const ab = [pinned(10, 7, url), pinned(11, 7, 'https://b.com/')];
    const own = layout(2, [
      item('a', url, 10),
      item('b', 'https://b.com/', 11),
      item('closed', url),
      item('extra', url, 12),
    ]);
    const t = setup({
      windows: { 7: [...ab, pinned(12, 7, url)] },
      local: { [LAYOUTS_KEY]: stored([saved, own], [{ windowId: 7, layoutId: own.id }]) },
      session: {
        [ALIVE_KEY]: true,
        [LATE_KEY]: { until: Date.now() + LATE_RESTORE_MS, ties: [[7, saved.id]] },
      },
    });
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    const token = pins.setups().find((s) => s.id === saved.id)?.restore?.[0]?.token;
    expect(await pins.associateSetup(saved.id, 7, token as string)).toBe(true);
    await settle();
    const rows = () => flattenItems(pins.layoutOf(7));
    expect(rows().find((i) => i.id === 'closed')?.tabId).toBeNull();
    expect(rows().map((i) => i.tabId)).toEqual([null, 10, 11, null, 12]);

    t.resync(7, [...ab, pinned(12, 7, url), pinned(13, 7, 'https://staple.test/')]);
    await pins.afterFlush([7]);
    await settle();
    expect(rows().find((i) => i.id === 'is')?.tabId).toBe(13);
  });

  it('drops only confirmed closed windows from saved ties on wake', async () => {
    const saved = work();
    const t = setup({
      windows: { 7: [pinned(10, 7, 'https://a.com/')] },
      local: { [LAYOUTS_KEY]: stored([saved]) },
      session: {
        [ALIVE_KEY]: true,
        [LATE_KEY]: { until: 0, ties: [7, 8, 9, 10].map((w) => [w, saved.id]) },
      },
    });
    t.deps.windowGone = async (w) => (w === 10 ? null : w === 8);
    const pins = new PinManager(t.deps);
    await pins.loaded;
    await settle();
    expect(t.session.data.get(LATE_KEY)).toMatchObject({
      ties: [
        [7, saved.id],
        [9, saved.id],
        [10, saved.id],
      ],
    });
  });

  it('saves the removal of one of several ties', async () => {
    const { t, pins, saved } = await tied({ others: [{ ...work(), id: ID(2) }] });
    await pins.deleteSetup(ID(2));
    await settle();
    expect((t.session.data.get(LATE_KEY) as { ties?: unknown }).ties).toEqual([
      [7, saved.id],
      [8, saved.id],
    ]);
  });

  it('keeps the choice across a worker wake', async () => {
    const first = await tied();
    const late = first.t.session.data.get(LATE_KEY) as { ties?: unknown };
    expect(late.ties).toEqual([
      [7, first.saved.id],
      [8, first.saved.id],
    ]);
    const { pins, saved, token } = await tied({
      session: { [ALIVE_KEY]: true, [LATE_KEY]: { until: 0, ties: late.ties } },
    });
    expect(await pins.associateSetup(saved.id, 8, token(8) as string)).toBe(true);
    expect(pins.layoutOf(8).id).toBe(saved.id);
  });
});
