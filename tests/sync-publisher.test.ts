import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSyncPublisher,
  DEVICE_KEY,
  SYNC_STATUS_KEY,
  type SyncStatus,
} from '../src/background/sync/publisher';
import type { WindowLayout } from '../src/shared/layout';
import type { Session } from '../src/shared/sessions';
import { SYNC_ITEM_QUOTA, type SyncWorkspace, savedFromLayout } from '../src/shared/sync';
import { readSync } from '../src/shared/sync-store';

function area(init: Record<string, unknown> = {}) {
  const data = new Map(Object.entries(structuredClone(init)));
  let writes = 0;
  return {
    data,
    writes: () => writes,
    async get(keys: string | null) {
      if (keys === null) return Object.fromEntries(structuredClone([...data]));
      return data.has(keys) ? { [keys]: structuredClone(data.get(keys)) } : {};
    },
    async set(items: Record<string, unknown>) {
      writes++;
      for (const [k, v] of Object.entries(items)) {
        if (JSON.stringify(v).length + k.length > SYNC_ITEM_QUOTA)
          throw new Error('QUOTA_BYTES_PER_ITEM quota exceeded');
        data.set(k, structuredClone(v));
      }
    },
    async remove(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) data.delete(k);
    },
  };
}

const layout = (id: string, n: number): WindowLayout => ({
  id,
  name: null,
  essentials: Array.from({ length: n }, (_, i) => ({
    kind: 'item' as const,
    id: `i${id}${i}`,
    homeUrl: `https://site${i}.example/`,
    lastUrl: `https://site${i}.example/`,
    title: `Site ${i}`,
    tabId: i,
  })),
  pinned: [],
  collapsed: [],
  incognito: false,
  lastUsed: 1,
});
const ws = (id: string, n = 3): SyncWorkspace => ({
  id,
  name: `W ${id}`,
  kind: 'window',
  lastUsed: 1,
  window: savedFromLayout(layout(id, n)),
});
const session = (id: string, tabs: number): Session => ({
  id,
  name: id,
  createdAt: 1,
  windows: [
    {
      tabs: Array.from({ length: tabs }, (_, i) => ({
        url: `https://e.com/${id}/${i}/${Math.random()}`,
        title: `t${i}`,
        pinned: false,
        group: null,
      })),
      groups: [],
    },
  ],
});

function setup(
  o: {
    workspaces?: SyncWorkspace[];
    sessions?: Session[];
    prefs?: { workspaces: boolean; sessions: boolean; intervalMinutes?: number };
    sync?: Record<string, unknown>;
  } = {},
) {
  const sync = area(o.sync);
  const local = area();
  let clock = 1_000_000_000_000;
  const state = {
    workspaces: o.workspaces ?? [ws('laaaaaaaaaa')],
    sessions: o.sessions ?? [],
    prefs: o.prefs ?? { workspaces: true, sessions: true },
    held: new Set<string>(),
  };
  const p = createSyncPublisher({
    sync,
    local,
    workspaces: async () => state.workspaces,
    held: async () => state.held,
    sessions: async () => state.sessions,
    settings: async () => ({ intervalMinutes: 1, ...state.prefs }),
    platform: async () => 'linux',
    now: () => clock,
  });
  return { p, sync, local, state, tick: (ms: number) => (clock += ms) };
}
const status = async (local: ReturnType<typeof area>) =>
  (await local.get(SYNC_STATUS_KEY))[SYNC_STATUS_KEY] as SyncStatus;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('sync publisher', () => {
  it('does not let an alarm bypass the configured interval after Sync now', async () => {
    const { p, sync, state, tick } = setup();
    await p.now();
    state.workspaces = [ws('laaaaaaaaaa', 5)];
    tick(59_000);
    await p.auto();
    expect(sync.writes()).toBe(1);
    tick(1000);
    await p.auto();
    expect(sync.writes()).toBe(2);
  });

  it('uses the persisted publication time after a worker wake', async () => {
    const { p, sync, local } = setup({
      prefs: { workspaces: true, sessions: true, intervalMinutes: 5 },
    });
    local.data.set(SYNC_STATUS_KEY, { publishedAt: 1_000_000_000_000 });
    await p.schedule();
    await vi.advanceTimersByTimeAsync(60_000);
    await p.settled();
    expect(sync.writes()).toBe(0);
    await vi.advanceTimersByTimeAsync(240_000);
    await p.settled();
    expect(sync.writes()).toBe(1);
  });

  it('honors manual-only sync while keeping Sync now available', async () => {
    const { p, sync } = setup({ prefs: { workspaces: true, sessions: true, intervalMinutes: 0 } });
    p.schedule();
    await vi.advanceTimersByTimeAsync(120_000);
    await p.settled();
    expect(sync.writes()).toBe(0);
    await p.now();
    expect(sync.writes()).toBe(1);
  });

  it('waits the configured interval and does not postpone indefinitely during changes', async () => {
    const { p, sync, state, tick } = setup({
      prefs: { workspaces: true, sessions: true, intervalMinutes: 5 },
    });
    await p.now();
    const writes = sync.writes();
    state.workspaces = [ws('laaaaaaaaaa', 5)];
    p.schedule();
    await vi.advanceTimersByTimeAsync(60_000);
    await p.settled();
    expect(sync.writes()).toBe(writes);
    await vi.advanceTimersByTimeAsync(180_000);
    tick(240_000);
    p.schedule();
    await vi.advanceTimersByTimeAsync(60_000);
    await p.settled();
    expect(sync.writes()).toBe(writes + 1);
  });

  it('creates a device identity and publishes a document others can read', async () => {
    const { p, sync, local } = setup();
    await p.now();
    const me = (await local.get(DEVICE_KEY))[DEVICE_KEY] as { id: string; name: string };
    expect(me.id).toMatch(/^[a-z0-9]{10}$/);
    expect(me.name).toBe('Linux computer');
    const snap = await readSync(await sync.get(null));
    expect(snap.docs).toHaveLength(1);
    expect(snap.docs[0]?.device).toEqual({ id: me.id, name: 'Linux computer', os: 'linux' });
    expect(snap.docs[0]?.workspaces.map((w) => w.id)).toEqual(['laaaaaaaaaa']);
    const st = await status(local);
    expect(st.error).toBeNull();
    expect(st.bytes).toBeGreaterThan(0);
  });

  it('does not rewrite an unchanged document', async () => {
    const { p, sync, tick } = setup();
    await p.now();
    const writes = sync.writes();
    tick(120_000);
    p.schedule();
    await vi.advanceTimersByTimeAsync(20_000);
    await p.settled();
    expect(sync.writes()).toBe(writes);
  });

  it('debounces bursts of changes into one write, at most once a minute', async () => {
    const { p, sync, state, tick } = setup();
    await p.now();
    const writes = sync.writes();
    for (let i = 0; i < 5; i++) {
      state.workspaces = [ws('laaaaaaaaaa', 3 + i)];
      p.schedule();
      await vi.advanceTimersByTimeAsync(2_000);
      tick(2_000);
    }
    await vi.advanceTimersByTimeAsync(70_000);
    await p.settled();
    expect(sync.writes()).toBe(writes + 1);
    const snap = await readSync(await sync.get(null));
    expect(snap.docs[0]?.workspaces[0]?.window.tabs).toHaveLength(7);
  });

  it('splits a big document into chunks within the item limit and drops old chunks', async () => {
    const big = Array.from({ length: 40 }, (_, i) => session(`s${i}`, 60));
    const { p, sync, state } = setup({ sessions: big });
    await p.now();
    const before = [...sync.data.keys()].filter((k) => /:\d+$/.test(k)).length;
    expect(before).toBeGreaterThan(1);
    state.sessions = [];
    await p.now();
    const after = [...sync.data.keys()].filter((k) => /:\d+$/.test(k)).length;
    expect(after).toBe(1);
    expect((await readSync(await sync.get(null))).docs[0]?.sessions).toEqual([]);
  });

  it('stays within its budget and reports what it left out', async () => {
    const big = Array.from({ length: 80 }, (_, i) => session(`s${i}`, 80));
    const { p, local, sync } = setup({ sessions: big });
    await p.now();
    const st = await status(local);
    expect(st.bytes).toBeLessThanOrEqual(st.budget + 600);
    expect(st.omitted.sessions).toBeGreaterThan(0);
    expect((await readSync(await sync.get(null))).docs[0]?.workspaces).toHaveLength(1);
  });

  it('removes its document when both switches are off', async () => {
    const { p, sync, state, local } = setup();
    await p.now();
    state.prefs = { workspaces: false, sessions: false };
    await p.now();
    expect([...sync.data.keys()].filter((k) => k.startsWith('dev:'))).toEqual([]);
    expect((await status(local)).off).toBe(true);
  });

  it('leaves sessions out when that switch is off', async () => {
    const { p, sync } = setup({
      sessions: [session('s1', 3)],
      prefs: { workspaces: true, sessions: false },
    });
    await p.now();
    const doc = (await readSync(await sync.get(null))).docs[0];
    expect(doc?.sessions).toEqual([]);
    expect(doc?.workspaces).toHaveLength(1);
  });

  it('forgets another device and prunes ones unseen for 90 days, never itself', async () => {
    const other = setup();
    await other.p.now();
    const otherId = ((await other.local.get(DEVICE_KEY))[DEVICE_KEY] as { id: string }).id;
    const shared = Object.fromEntries(other.sync.data);
    const mine = setup({ sync: shared });
    await mine.p.now();
    expect((await readSync(await mine.sync.get(null))).docs).toHaveLength(2);
    await mine.p.forget(otherId);
    expect((await readSync(await mine.sync.get(null))).docs).toHaveLength(1);

    const again = setup({ sync: shared });
    again.tick(91 * 24 * 3600 * 1000);
    await again.p.now();
    const docs = (await readSync(await again.sync.get(null))).docs;
    expect(docs.map((d) => d.device.id)).not.toContain(otherId);
    expect(docs).toHaveLength(1);
  });

  it('renames this device and republishes', async () => {
    const { p, sync } = setup();
    await p.now();
    await p.rename('  Work laptop  ');
    expect((await readSync(await sync.get(null))).docs[0]?.device.name).toBe('Work laptop');
  });

  it('reports a full storage instead of throwing', async () => {
    const { p, sync, local } = setup();
    sync.set = async () => {
      throw new Error('QUOTA_BYTES quota exceeded');
    };
    await p.now();
    expect((await status(local)).error).toBe('Sync storage is full');
  });
});

describe('sync publisher while a window is uncertain (#61)', () => {
  const A = 'laaaaaaaaaa';
  const B = 'lbbbbbbbbbb';
  const C = 'lcccccccccc';
  const published = async (sync: ReturnType<typeof area>) =>
    (await readSync(await sync.get(null))).docs[0]?.workspaces ?? [];

  it('keeps a held workspace’s last published entry instead of downgrading it', async () => {
    const { p, sync, state } = setup({ workspaces: [ws(A, 3), ws(B)] });
    await p.now();
    const before = (await published(sync)).find((w) => w.id === A);
    // A restoring window has not claimed A yet: the layout alone would publish as a setup.
    state.workspaces = [ws(B), { ...ws(A, 1), kind: 'setup' }, { ...ws(C), kind: 'setup' }];
    state.held = new Set([A]);
    await p.now();
    const after = await published(sync);
    expect(after.map((w) => [w.id, w.kind])).toEqual([
      [B, 'window'],
      [A, 'window'],
      [C, 'setup'],
    ]);
    expect(after[1]).toEqual(before);
  });

  it('keeps a held workspace the current state leaves out', async () => {
    const { p, sync, state } = setup({ workspaces: [ws(A, 3), ws(B)] });
    await p.now();
    state.workspaces = [ws(B)];
    state.held = new Set([A]);
    await p.now();
    expect((await published(sync)).map((w) => w.id)).toEqual([B, A]);
  });

  it('publishes the current state once the window settles', async () => {
    const { p, sync, state } = setup({ workspaces: [ws(A, 3), ws(B)] });
    await p.now();
    state.workspaces = [ws(B), { ...ws(A, 1), kind: 'setup' }];
    state.held = new Set([A]);
    await p.now();
    state.held = new Set();
    await p.now();
    const after = await published(sync);
    expect(after.map((w) => [w.id, w.kind])).toEqual([
      [B, 'window'],
      [A, 'setup'],
    ]);
  });

  describe('at the budget edges (#71)', () => {
    const id = (i: number) => `l${String(i).padStart(10, '0')}`;
    /** A window whose random URLs barely compress, so a few dozen fill the byte budget. */
    const noisy = (wid: string, n = 30): SyncWorkspace => {
      const l = layout(wid, n);
      l.essentials = l.essentials.map((e) => {
        const url = `https://${crypto.randomUUID()}.example/${crypto.randomUUID()}`;
        return { ...e, homeUrl: url, lastUrl: url, title: crypto.randomUUID() };
      });
      return { ...ws(wid), window: savedFromLayout(l) };
    };

    it('keeps a held entry when open windows fill the byte budget', async () => {
      const { p, sync, state, local } = setup({ workspaces: [noisy(A), ws(B)], sessions: [] });
      await p.now();
      const before = (await published(sync)).find((w) => w.id === A);
      if (!before) throw new Error('Expected A in the first document');
      const windows = Array.from({ length: 60 }, (_, i) => noisy(id(i)));
      state.workspaces = [...windows, { ...ws(A, 1), kind: 'setup' }];
      state.held = new Set([A]);
      await p.now();
      const after = await published(sync);
      expect((await status(local)).omitted.workspaces).toBeGreaterThan(0);
      expect(after.at(-1)).toEqual(before);
      // fitDoc skips a window that doesn't fit and tries later ones, so the accepted
      // windows need not be a prefix; they keep their input order.
      const accepted = new Set(after.slice(0, -1).map((w) => w.id));
      expect(after.slice(0, -1).map((w) => w.id)).toEqual(
        windows.filter((w) => accepted.has(w.id)).map((w) => w.id),
      );
    });

    it('keeps a held entry when open windows reach 100 workspaces', async () => {
      const { p, sync, state, local } = setup({ workspaces: [ws(A, 3)], sessions: [] });
      await p.now();
      const before = (await published(sync)).find((w) => w.id === A);
      const windows = Array.from({ length: 100 }, (_, i) => ws(id(i), 1));
      state.workspaces = [...windows, { ...ws(A, 1), kind: 'setup' }];
      state.held = new Set([A]);
      await p.now();
      const after = await published(sync);
      expect(after).toHaveLength(100);
      expect(after.at(-1)).toEqual(before);
      expect(after.slice(0, -1).map((w) => w.id)).toEqual(windows.slice(0, 99).map((w) => w.id));
      expect((await status(local)).omitted.workspaces).toBe(1);
    });

    it('writes at most 100 workspaces and counts the rest as omitted', async () => {
      const { p, sync, local } = setup({
        workspaces: Array.from({ length: 101 }, (_, i) => ws(id(i), 1)),
        sessions: [],
      });
      await p.now();
      expect((await published(sync)).map((w) => w.id)).toEqual(
        Array.from({ length: 100 }, (_, i) => id(i)),
      );
      expect((await status(local)).omitted.workspaces).toBe(1);
    });
  });

  it('has nothing to hold on a first publish, and holds nothing when workspaces are off', async () => {
    const { p, sync, state } = setup({ workspaces: [ws(B)] });
    state.held = new Set([A]);
    await p.now();
    expect((await published(sync)).map((w) => w.id)).toEqual([B]);
    state.workspaces = [ws(A), ws(B)];
    state.held = new Set();
    await p.now();
    state.held = new Set([A]);
    state.prefs = { workspaces: false, sessions: true };
    await p.now();
    expect(await published(sync)).toEqual([]);
  });
});

describe('device identity', () => {
  it('creates one id when first calls overlap', async () => {
    const { p } = setup();
    const [a, b] = await Promise.all([p.device(), p.device()]);
    expect(a.id).toBe(b.id);
  });

  it('picks up a rename', async () => {
    const { p } = setup();
    await p.rename('Desk');
    expect((await p.device()).name).toBe('Desk');
  });

  it('skips unpinned, unnamed windows but keeps pinned or named ones', async () => {
    const empty = (id: string, name: string): SyncWorkspace => ({
      ...ws(id, 0),
      name,
      window: {
        tabs: [{ url: 'chrome://newtab/', title: 'New Tab', pinned: false, group: null }],
        groups: [],
        layout: { essentials: [], pinned: [] },
      },
    });
    const { p, sync } = setup({
      workspaces: [
        empty('lbbbbbbbbbb', 'Untitled setup'),
        empty('lcccccccccc', 'My work'),
        ws('laaaaaaaaaa'),
      ],
    });
    await p.now();
    const snap = await readSync(await sync.get(null));
    expect(snap.docs[0]?.workspaces.map((w) => w.id).sort()).toEqual([
      'laaaaaaaaaa',
      'lcccccccccc',
    ]);
  });
});
