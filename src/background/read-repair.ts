import type { TabInfo } from '../shared/types';

/**
 * Windows whose tab read failed or came back incomplete while the browser still lists
 * them (issue #61). A held window keeps its last good snapshot; only explicit tab events,
 * a successful targeted read or confirmed absence change it. storage.session, so the hold
 * and its retry outlive a worker restart but not a browser restart. Value:
 * `{ [windowId]: TabInfo[] | null }`, where null (incognito) keeps the window id only.
 */
export const HELD_KEY = 'vc:held';
/** Durable retry while any window is held; timers below cover the first few seconds. */
export const REPAIR_ALARM = 'vc:repair';
const RETRY_MS = [1000, 3000, 10_000];
/** Targeted failures before the next retry also tries an all-tabs fallback. */
const FALLBACK_AFTER = 2;

type Snapshot = readonly TabInfo[];
interface Area {
  get(key: string): Promise<Record<string, unknown>>;
  set(values: Record<string, unknown>): Promise<void>;
}
interface Alarms {
  create(name: string, info: { periodInMinutes: number }): Promise<void> | void;
  clear(name: string): Promise<unknown>;
}

/** Only the browser's own missing-window error for this id confirms the window is gone. */
export function windowGone(err: unknown, windowId: number): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return new RegExp(`^(Invalid window ID|No window with id): ${windowId}\\.?$`).test(message);
}

/**
 * Rows an all-tabs fallback may give held windows. A window is repaired only when the
 * fallback lists it and keeps every tab the held snapshot knows, so a partial read can add
 * tabs but never drop one. Windows that are not held are never touched.
 */
export function fallbackRepairs(
  held: ReadonlyMap<number, Snapshot>,
  all: readonly (TabInfo & { index?: number })[],
): Map<number, TabInfo[]> {
  const out = new Map<number, TabInfo[]>();
  for (const [windowId, known] of held) {
    const rows = all
      .filter((t) => t.windowId === windowId)
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const ids = new Set(rows.map((t) => t.id));
    if (rows.length > 0 && known.every((t) => ids.has(t.id))) out.set(windowId, rows);
  }
  return out;
}

export class ReadRepair {
  private readonly held = new Map<number, { incognito: boolean; failures: number }>();
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>();
  private write: Promise<void> = Promise.resolve();
  private saveFailed = false;

  constructor(
    private readonly deps: {
      session: Area;
      alarms: Alarms;
      /** Re-reads the window through the normal flush. */
      resync: (windowId: number) => void;
      /** The window's current snapshot, saved with the hold. */
      snapshot: (windowId: number) => Snapshot;
    },
  ) {}

  isHeld(windowId: number): boolean {
    return this.held.has(windowId);
  }

  /** Held windows that are due an all-tabs fallback along with their targeted read. */
  fallbackDue(windowId: number): boolean {
    return (this.held.get(windowId)?.failures ?? 0) >= FALLBACK_AFTER;
  }

  /** The window could not be read and is not confirmed gone: keep it and retry. */
  hold(windowId: number, incognito: boolean): void {
    const prev = this.held.get(windowId);
    const failures = (prev?.failures ?? 0) + 1;
    this.held.set(windowId, { incognito, failures });
    clearTimeout(this.timers.get(windowId));
    const delay = RETRY_MS[failures - 1];
    if (delay !== undefined)
      this.timers.set(
        windowId,
        setTimeout(() => {
          this.timers.delete(windowId);
          this.deps.resync(windowId);
        }, delay),
      );
    if (!prev) void this.persist();
  }

  /** A targeted read succeeded or the window is confirmed gone. */
  settle(windowId: number): void {
    if (!this.held.delete(windowId)) return;
    clearTimeout(this.timers.get(windowId));
    this.timers.delete(windowId);
    void this.persist();
  }

  /** The alarm fired: re-read every held window. */
  retryAll(): void {
    if (this.saveFailed) void this.persist();
    for (const windowId of this.held.keys()) this.deps.resync(windowId);
  }

  /** Holds from the previous worker: window id to its last good snapshot, if stored. */
  async restore(): Promise<Map<number, TabInfo[] | null>> {
    const out = new Map<number, TabInfo[] | null>();
    try {
      const raw = (await this.deps.session.get(HELD_KEY))[HELD_KEY];
      if (!raw || typeof raw !== 'object') return out;
      for (const [key, tabs] of Object.entries(raw)) {
        const id = Number(key);
        if (Number.isInteger(id)) out.set(id, Array.isArray(tabs) ? (tabs as TabInfo[]) : null);
      }
    } catch (err) {
      console.warn('[vc] held windows unreadable', err);
    }
    return out;
  }

  /** Writes are chained so an older set can't land after a newer one. */
  persist(): Promise<void> {
    this.write = this.write.then(async () => {
      const value: Record<number, TabInfo[] | null> = {};
      for (const [id, { incognito }] of this.held)
        value[id] = incognito ? null : this.deps.snapshot(id).filter((t) => !t.incognito);
      try {
        await this.deps.session.set({ [HELD_KEY]: value });
        this.saveFailed = false;
      } catch (err) {
        this.saveFailed = true;
        console.warn('[vc] held windows not saved', err);
      }
      try {
        if (this.held.size > 0) await this.deps.alarms.create(REPAIR_ALARM, { periodInMinutes: 1 });
        else if (!this.saveFailed) await this.deps.alarms.clear(REPAIR_ALARM);
      } catch (err) {
        console.warn('[vc] repair alarm not updated', err);
      }
    });
    return this.write;
  }
}
