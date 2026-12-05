/**
 * Owns every window's layout; the worker's single writer. Tab flushes, panel edits and
 * window events all run through one queue here, which reconciles the affected windows
 * against the TabStore, persists the result and pushes it to the panels.
 */
import type { Browser } from 'wxt/browser';
import {
  type CurrentLayoutStore,
  emptyLayout,
  type FolderIcon,
  findNode,
  flattenItems,
  INCOGNITO_LAYOUTS_KEY,
  isEmptyLayout,
  isLayoutUrl,
  LAYOUTS_KEY,
  MAX_ITEMS,
  MAX_NAME,
  MAX_SETUPS,
  newId,
  type PinDest,
  type PinItem,
  type PinNode,
  parseBackupLayouts,
  parseLayoutStore,
  type WindowLayout,
  type WindowLook,
  withLook,
} from '../../shared/layout';
import type { SetupSummary, WorkerMessage } from '../../shared/protocol';
import { type SyncWorkspace, savedFromLayout } from '../../shared/sync';
import type { TabInfo, WindowInfo } from '../../shared/types';
import type { SingleMove } from '../move-plan';
import type { TabStore } from '../tab-store';
import { isMissingTabError } from '../tab-tools';
import { type Match, type MatchWindow, type PinnedTabLite, pair, resolveLayouts } from './match';
import { appendLayout, insertItems, removeItem } from './ops';
import { type ReconcileResult, reconcile } from './reconcile';

/** The slice of chrome.storage.StorageArea the manager uses. */
export interface StorageArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove?(key: string): Promise<void>;
}

/** A session's restored tab, ready to be bound to a fresh item. */
export interface RestoredItem {
  kind: 'item';
  tabId: number;
  url: string;
  title: string;
}
export type RestoredNode =
  | RestoredItem
  | {
      kind: 'folder';
      name: string;
      icon: FolderIcon;
      collapsed: boolean;
      children: RestoredNode[];
    };
/** What restoring a session window left in `windowId`: pinned tabs and where they belong. */
export interface RestoredLayout {
  windowId: number;
  essentials: RestoredItem[];
  pinned: RestoredNode[];
  /** The saved window's name and appearance; applied only where the window has none. */
  look?: WindowLook;
}

export interface PinManagerDeps {
  store: TabStore;
  /** Resolves once the store and the window list reflect the live browser. */
  ready: Promise<void>;
  tabsApi: {
    move(id: number, p: { index: number }): Promise<unknown>;
    create(p: Browser.tabs.CreateProperties): Promise<{ id?: number }>;
    update(id: number, p: Browser.tabs.UpdateProperties): Promise<unknown>;
    discard(id: number): Promise<unknown>;
    remove(ids: number[]): Promise<void>;
  };
  storage: { local: StorageArea; session: StorageArea };
  windows: () => readonly WindowInfo[];
  windowUnread?: (windowId: number) => boolean;
  queryWindow: (windowId: number) => Promise<TabInfo[] | null>;
  broadcast: (windowId: number | null, msg: WorkerMessage) => void;
  notice: (windowId: number, text: string) => boolean;
  closingWindow?: (tabId: number, windowId: number) => Promise<boolean>;
  /** Returns the pending batch that will perform this read, when supported. */
  requestResync?: (windowId: number, coherent?: true) => object;
  orderBeforeEvent?: (windowId: number) => readonly number[] | undefined;
  /** Clock for the late-restore grace period; Date.now unless a test injects one. */
  now?: () => number;
  /** A normal (non-incognito) layout or setup changed; sync publishes from these. */
  onChange?: () => void;
}

/**
 * storage.session survives worker suspension. An extension update or a browser exit
 * clears it, so without it there is no trusted continuity for browser IDs.
 */
export const ALIVE_KEY = 'vc:alive';
/**
 * Windows with our own moves outstanding. A worker that wakes mid-reorder would otherwise
 * read Chrome's half-moved order as a user drag and adopt it.
 */
export const MOVING_KEY = 'vc:moving';
/**
 * The late-restore grace period (see LATE_RESTORE_MS), so a worker that is suspended and
 * woken during it carries on matching late windows.
 */
export const LATE_KEY = 'vc:late';
export const SETUPS_FULL = 'Window setups is full. Free a slot before saving this window.';
const SETUP_NOT_SAVED = 'Window setups is full. This window was not saved.';
const PERSIST_DELAY_MS = 250;
const LAST_USED_THROTTLE_MS = 60_000;
/** How long Chrome gets to report a batch of moves before it is re-planned. */
const SETTLE_TIMEOUT_MS = 1000;
/** Re-plans after a batch went unreported; past this the layout simply stays as it is. */
const MAX_MOVE_RETRIES = 3;
/** A transfer re-queues its target window; the cap keeps a bug from spinning a flush forever. */
const MAX_PASSES = 4;
/** How long a tab our command is pinning may take to show up pinned before reconcile stops waiting. */
const PENDING_TIMEOUT_MS = 5000;
const REPLACEMENT_TIMEOUT_MS = 5000;
/**
 * After a cold start Chrome may restore some windows, or some of a window's pinned tabs,
 * after restart matching ran. For this long, such arrivals are still matched against
 * the saved layouts instead of being adopted as plain pinned tabs.
 */
export const LATE_RESTORE_MS = 60_000;
/**
 * A late window's pinned tabs often arrive a few at a time; matching on the first one
 * alone could pick the wrong setup (any setup with that site qualifies). The window waits
 * until no pinned tab has arrived for this long, and at most LATE_SETTLE_MAX_MS.
 */
const LATE_SETTLE_MS = 1500;
const LATE_SETTLE_MAX_MS = 6000;

interface Settled {
  windowId: number;
  /** Only an afterFlush called after this point has seen the moves' events. */
  seq: number;
  timer: ReturnType<typeof setTimeout>;
}

interface RestoreWait {
  since: number;
  changed: number;
  signature: string;
}

interface RestoreChoice {
  token: string;
  signature: string;
  source: WindowLayout;
}

interface ClosingPin {
  windowId: number;
  layoutId: string;
  itemId: string;
  incognito: boolean;
  removed: boolean;
  done: Promise<void>;
}

type PinScope = Pick<TabInfo, 'windowId' | 'incognito'>;
interface Replacement {
  ids: number[];
  departures: Map<number, number | null>;
  scope?: PinScope;
  layoutId?: string;
  lostSource?: PinIdentity;
  unchecked: Set<number>;
  blocked: boolean;
  until: number;
  timer: ReturnType<typeof setTimeout>;
}

interface PinIdentity extends PinScope {
  layoutId: string;
  itemId: string;
}

interface RecentPin extends PinIdentity {
  until: number;
}

interface PinPlacement {
  layoutId: string;
  incognito: boolean;
  rows: Map<
    number,
    { itemId: string; fromIndex?: number; pinIndex?: number; readsLeft: number; batch?: object }
  >;
}

interface CoherentRead {
  batch: object;
  current: (windowId: number) => boolean;
}

interface DeferredRestore {
  bindings: Map<number, string | undefined>;
  layout: WindowLayout;
  layouts: readonly WindowLayout[];
  holds: ReadonlySet<number>;
  batch?: object;
}

function sameScope(a: PinScope, b: PinScope): boolean {
  return a.windowId === b.windowId && a.incognito === b.incognito;
}

/** Only a relative change among still-bound rows is a reorder. */
function reorderedLivePins(before: WindowLayout, after: WindowLayout): boolean {
  const positions = new Map(flattenItems(before).map((row, index) => [row.tabId, index]));
  let previous = -1;
  for (const { tabId } of flattenItems(after)) {
    if (tabId === null) continue;
    const position = positions.get(tabId);
    if (position === undefined) continue;
    if (position < previous) return true;
    previous = position;
  }
  return false;
}

export class PinManager {
  /** Storage read and restart matching done; every other operation queues behind it. */
  readonly loaded: Promise<void>;
  private readonly layouts = new Map<string, WindowLayout>();
  /** windowId → layoutId; one layout per window and vice versa. */
  private readonly bindings = new Map<number, string>();
  private readonly recovered = new Set<string>();
  private capacityNotice = false;
  private readonly automatic = new Set<string>();
  private readonly reserved = new Set<string>();
  /** Former bindings are candidates for this cold restore, even at the dormant limit. */
  private readonly displaced = new Set<string>();
  /** Window ids are never reused, so a late flush for a closed window must not revive it. */
  private readonly closed = new Set<number>();
  private readonly closingPins = new Map<number, ClosingPin>();
  private readonly deferredWindowRemovals = new Set<number>();
  /** Batches of our own Chrome moves per window that haven't been observed yet. */
  private readonly inFlight = new Map<number, number>();
  private settled: Settled[] = [];
  private seq = 0;
  /** Re-plans per window since its pinned block last matched the layout. */
  private readonly retries = new Map<number, number>();
  /**
   * Windows whose moves were given up on, with Chrome's pinned order at that point. While
   * Chrome still shows that order it is not a user reorder, so it is never adopted.
   */
  private readonly stale = new Map<number, number[]>();
  /** Windows that had moves outstanding when the previous worker went away. */
  private readonly resume = new Set<number>();
  /** Panel reorders accepted during a replacement and still waiting to be applied. */
  private readonly deferredReorders = new Set<number>();
  private readonly placements = new Map<number, PinPlacement>();
  /** Restart matching waits for a window list; see tryMatch. */
  private pendingMatch = false;
  /** End of the late-restore grace period (LATE_RESTORE_MS); 0 when there is none. */
  private lateUntil = 0;
  /** Layouts restart matching left unmatched, still eligible for a late window. */
  private readonly lateCandidates = new Set<string>();
  /** Windows bound by restart matching, whose dormant items may still find a late tab. */
  private readonly restartMatched = new Set<number>();
  /** Late windows waiting for their tabs to settle, with when each was first seen. */
  private readonly lateWaiting = new Map<number, RestoreWait>();
  private restoreChoices = new Map<string, Map<number, RestoreChoice>>();
  /** Restore matching established tab IDs; the first complete reconcile keeps the saved order. */
  private readonly restoreOrder = new Set<number>();
  private lateTimer: ReturnType<typeof setTimeout> | null = null;
  /** The grace period changed and LATE_KEY needs writing. */
  private lateDirty = false;
  /** Set when the stored layouts couldn't be read: writing would replace them. */
  private noPersist = false;
  /** `vc:alive` is written with the first layouts write after restart matching. */
  private aliveDue = false;
  private queue: Promise<unknown>;
  private writes: Promise<unknown> = Promise.resolve();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = { local: false, session: false };
  private lastSetups = '[]';
  private lastMoving = '[]';
  /** Tabs our own commands are pinning into a window, or (null) closing or unpinning; see reconcile's `pending`. */
  private readonly pending = new Map<
    number,
    { windowId: number | null; timer: ReturnType<typeof setTimeout> }
  >();
  /** Dormant items whose tab is being created; a second open of the same item is dropped. */
  private readonly opening = new Set<string>();
  private readonly replacements = new Map<number, Replacement>();
  private readonly lostPins = new Map<number, RecentPin>();
  private readonly queryPins = new Map<number, number>();
  private readonly queryAdoptions = new Map<number, RecentPin>();
  private readonly deferredRestores = new Set<DeferredRestore>();

  constructor(private readonly deps: PinManagerDeps) {
    this.loaded = this.load().catch((err: unknown) => {
      console.error('[vc] loading layouts failed', err);
    });
    this.queue = this.loaded;
    // The store was filled without a flush, so every window is reconciled once up front.
    void this.loaded.then(() => this.afterFlush(this.deps.windows().map((w) => w.id)));
  }

  /**
   * Runs `fn` after every earlier operation and before any later one. Anything that must
   * not interleave with a reconcile goes through here; e.g. creating a tab for a dormant
   * item and binding it to that item in one exclusive step keeps rule 2 from adopting
   * the new tab as a separate item first.
   */
  private exclusive<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch((err: unknown) => console.error('[vc] layout update failed', err));
    return run;
  }

  // --- Loading ---------------------------------------------------------------------------

  private readStored(): Promise<Record<string, unknown>[]> {
    const { local, session } = this.deps.storage;
    return Promise.all([
      local.get(LAYOUTS_KEY),
      session.get(INCOGNITO_LAYOUTS_KEY),
      session.get(ALIVE_KEY),
      session.get(MOVING_KEY),
      session.get(LATE_KEY),
    ]);
  }

  private async load(): Promise<void> {
    await this.deps.ready;
    let raw: Record<string, unknown>[];
    try {
      raw = await this.readStored();
    } catch {
      try {
        raw = await this.readStored();
      } catch (err) {
        // Saving now would replace every saved setup with what this worker builds up.
        console.warn('[vc] layouts unavailable; changes are not saved until restart', err);
        this.noPersist = true;
        return;
      }
    }
    const [l = {}, s = {}, a = {}, mv = {}, lt = {}] = raw;
    const saved = parseLayoutStore(l[LAYOUTS_KEY]);
    const priv = parseLayoutStore(s[INCOGNITO_LAYOUTS_KEY]);
    // Each area only ever holds its own kind; anything else is ignored.
    for (const x of saved.layouts) if (!x.incognito) this.layouts.set(x.id, x);
    for (const x of priv.layouts) if (x.incognito) this.layouts.set(x.id, x);
    for (const id of saved.recovered) this.recovered.add(id);
    this.capacityNotice = saved.capacityNotice === true;
    for (const id of saved.automatic) this.automatic.add(id);
    for (const id of saved.reserved) this.reserved.add(id);

    if (a[ALIVE_KEY] === true) {
      const taken = new Set<string>();
      for (const b of [...saved.bindings, ...priv.bindings]) {
        const layout = this.layouts.get(b.layoutId);
        const incognito = this.incognitoOf(b.windowId);
        // A layout bound to two windows would have reconcile hand items back and forth.
        if (
          layout &&
          (incognito === null || incognito === layout.incognito) &&
          !this.bindings.has(b.windowId) &&
          !taken.has(b.layoutId)
        ) {
          this.bindings.set(b.windowId, b.layoutId);
          taken.add(b.layoutId);
        }
      }
      // Windows closed while the worker was gone. An empty list means the query failed,
      // and dropping every binding on that basis would duplicate all layouts.
      const live = new Set(this.deps.windows().map((w) => w.id));
      if (live.size > 0) {
        for (const w of [...this.bindings.keys()])
          if (!live.has(w) && !this.deps.store.order(w).length) this.unbind(w, false);
      }
      const moving = mv[MOVING_KEY];
      if (Array.isArray(moving)) {
        for (const w of moving)
          if (typeof w === 'number' && this.bindings.has(w)) this.resume.add(w);
      }
      this.lastMoving = JSON.stringify(Array.isArray(moving) ? moving : []);
      this.resumeLate(lt[LATE_KEY]);
      if ((l[LAYOUTS_KEY] as { v?: unknown } | undefined)?.v === 1) this.markDirty(false);
    } else {
      for (const b of saved.bindings) {
        if (!this.layouts.has(b.layoutId)) continue;
        this.displaced.add(b.layoutId);
        // A binding recorded in the previous run already has a saved identity.
        this.automatic.delete(b.layoutId);
      }
      for (const [id, x] of this.layouts) if (x.incognito) this.layouts.delete(id);
      this.pendingMatch = true;
      this.tryMatch();
    }
    this.lastSetups = JSON.stringify(this.setups());
  }

  /**
   * Restart matching needs the windows. If the window query failed, matching waits for a
   * later pass instead of treating every layout as unmatched (and every restored pinned
   * tab as new). Windows bound to an empty layout in the meantime may still match.
   */
  private tryMatch(): boolean {
    if (!this.pendingMatch) return false;
    const windows = this.deps.windows();
    if (windows.length === 0) return false;
    this.pendingMatch = false;
    this.lateUntil = this.now() + LATE_RESTORE_MS;
    for (const l of this.layouts.values()) {
      if (!this.automatic.has(l.id) && this.setupLayout(l.id)) this.lateCandidates.add(l.id);
    }
    this.matchRestore(true);
    // Give former owners the remaining slots without displacing any dormant setup.
    for (const id of [...this.displaced]) {
      this.displaced.delete(id);
      this.admitDormant(id);
    }
    this.lateDirty = true;
    this.aliveDue = true;
    this.markDirty(false);
    this.markDirty(true);
    return true;
  }

  /**
   * After a reinstall Chrome keeps the pinned tabs but the extension adopted them as plain
   * pins. A restored layout with Staples or folders is matched (by URL, as at startup) to
   * windows that only have plain pins, so their Staples come back instead of staying a setup.
   * Named layouts are matched the same way, so the window gets its name back. Layouts with
   * neither stay setups: they would change nothing in the window. Named windows are never
   * replaced, so a restore cannot overwrite a name the user gave.
   */
  private rebindRestored(restored: readonly WindowLayout[]): void {
    const structured = restored.filter(
      (l) => l.name || l.essentials.length > 0 || l.pinned.some((n) => n.kind === 'folder'),
    );
    if (!structured.length) return;
    const heldLayouts = new Map<string, Set<number>>();
    const matches = this.matchImported(
      structured,
      (w) => this.deps.store.snapshot(w).tabs,
      (layoutId, w) => {
        const holds = heldLayouts.get(layoutId);
        if (holds) holds.add(w);
        else heldLayouts.set(layoutId, new Set([w]));
      },
    );
    if (heldLayouts.size) {
      const bindings = new Map(
        this.plainImportWindows().map(({ id }) => [id, this.bindings.get(id)]),
      );
      for (const layout of structured) {
        const holds = heldLayouts.get(layout.id);
        if (holds) this.deferredRestores.add({ bindings, layout, layouts: structured, holds });
      }
    }
    for (const [windowId, m] of matches) this.bindMatch(windowId, m);
    if (matches.size) this.publish(this.pass([...matches.keys()], 0, null));
  }

  private plainImportWindows(): WindowInfo[] {
    return this.deps.windows().filter((w) => {
      if (w.incognito || this.closed.has(w.id)) return false;
      const l = this.boundLayout(w.id);
      return (
        !l ||
        (!l.incognito &&
          !l.name &&
          !l.essentials.length &&
          l.pinned.every((n) => n.kind === 'item'))
      );
    });
  }

  private matchImported(
    layouts: readonly WindowLayout[],
    read: (windowId: number) => readonly TabInfo[] | undefined,
    onHeldCandidate?: (layoutId: string, windowId: number) => void,
  ): Map<number, Match> {
    const windows: MatchWindow[] = [];
    const seenPins = new Set<number>();
    for (const { id } of this.plainImportWindows()) {
      const tabs = read(id);
      if (!tabs || tabs.some((t) => t.windowId !== id || t.incognito)) return new Map();
      const pinned = tabs.filter((t) => t.pinned);
      if (pinned.some((t) => unresolved(t) || seenPins.has(t.id))) return new Map();
      for (const t of pinned) seenPins.add(t.id);
      const previous = new Map<Replacement, PinnedTabLite>();
      const layout = this.boundLayout(id);
      if (layout) {
        for (const chain of new Set(this.replacements.values())) {
          const source =
            layout.pinned.find(
              (n) =>
                n.kind === 'item' && n.tabId !== null && this.replacements.get(n.tabId) === chain,
            ) ?? this.dormantReplacementSource(chain, layout, id);
          const tabId = chain.ids[0];
          if (source?.kind === 'item' && tabId !== undefined)
            previous.set(chain, { id: tabId, url: source.lastUrl, title: source.title });
        }
      }
      // The last bound source and a visible replacement are both evidence until release.
      const held = previous.size > 0 || this.isReplacing(id) || this.hasReplacingTabs(tabs);
      if (!tabs.length && (!onHeldCandidate || !previous.size)) return new Map();
      const observation = this.restoreWindow(id, tabs);
      windows.push({ ...observation, missing: false, held });
      if (previous.size) {
        const otherPins = pinned.filter((t) => {
          const chain = this.replacements.get(t.id);
          return !chain || !previous.has(chain);
        });
        windows.push({
          ...observation,
          missing: false,
          pinned: [...otherPins, ...previous.values()],
          held,
        });
      }
    }
    const witnesses = this.deps.windows().map(({ id }) => {
      const observed = windows.find((w) => w.windowId === id);
      return observed ?? this.restoreWindow(id);
    });
    return resolveLayouts(layouts, windows, witnesses, onHeldCandidate).matches;
  }

  private windowHasReplacement(windowId: number): boolean {
    return (
      this.isReplacing(windowId) || this.hasReplacingTabs(this.deps.store.snapshot(windowId).tabs)
    );
  }

  private scheduleRestoreRetries(): void {
    for (const retry of this.deferredRestores) {
      if (retry.batch || [...retry.holds].some((w) => this.windowHasReplacement(w))) continue;
      const windows = this.plainImportWindows();
      if (
        !windows.some(
          ({ id }) => retry.bindings.has(id) && this.bindings.get(id) === retry.bindings.get(id),
        ) ||
        this.setupLayout(retry.layout.id) !== retry.layout
      ) {
        this.deferredRestores.delete(retry);
        continue;
      }
      for (const { id } of windows) {
        const batch = this.deps.requestResync?.(id, true);
        if (batch) retry.batch = batch;
      }
      if (!retry.batch) this.deferredRestores.delete(retry);
    }
  }

  private retryRestored(
    batch: object | undefined,
    read: (windowId: number) => readonly TabInfo[] | undefined,
  ): number[] {
    if (!batch) return [];
    const byImport = new Map<readonly WindowLayout[], Map<number, Match>>();
    const matches: [number, Match][] = [];
    for (const retry of this.deferredRestores) {
      if (retry.batch !== batch) continue;
      this.deferredRestores.delete(retry);
      const { bindings, layout, layouts } = retry;
      if (this.setupLayout(layout.id) !== layout) continue;
      let fresh = byImport.get(layouts);
      if (!fresh) {
        fresh = this.matchImported(
          layouts.flatMap((l) => this.setupLayout(l.id) ?? []),
          read,
        );
        byImport.set(layouts, fresh);
      }
      for (const [w, m] of fresh) {
        if (m.layoutId === layout.id && bindings.has(w) && this.bindings.get(w) === bindings.get(w))
          matches.push([w, m]);
      }
    }
    const bound: number[] = [];
    for (const [w, m] of matches) {
      if (bound.includes(w) || !this.setupLayout(m.layoutId)) continue;
      this.bindMatch(w, m);
      bound.push(w);
    }
    return bound;
  }

  /** Binds a matched layout to the window, replacing an (empty) placeholder it had. */
  private bindMatch(windowId: number, m: Match): void {
    const x = this.layouts.get(m.layoutId);
    if (!x) return;
    const placeholder = this.bindings.get(windowId);
    if (placeholder !== undefined) {
      this.markDirty(this.layouts.get(placeholder)?.incognito ?? true);
      this.layouts.delete(placeholder);
      this.automatic.delete(placeholder);
    }
    this.layouts.set(
      x.id,
      withTabIds(x, (i) => m.bind.get(i.id) ?? null),
    );
    this.bindings.set(windowId, x.id);
    this.displaced.delete(x.id);
    this.recovered.delete(x.id);
    this.lateCandidates.delete(x.id);
    this.restartMatched.add(windowId);
    this.restoreOrder.add(windowId);
    this.lateWaiting.delete(windowId);
    this.lateDirty = true;
    this.markDirty(false);
    this.markDirty(true);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private boundLayout(windowId: number): WindowLayout | undefined {
    const id = this.bindings.get(windowId);
    return id === undefined ? undefined : this.layouts.get(id);
  }

  private lateCandidateLayouts(): WindowLayout[] {
    return [...this.lateCandidates]
      .map((c) => this.setupLayout(c))
      .filter((c): c is WindowLayout => c !== undefined);
  }

  private restoreWindow(
    windowId: number,
    tabs: readonly TabInfo[] = this.deps.store.snapshot(windowId).tabs,
  ): MatchWindow {
    const observation = (tab: TabInfo) => (unresolved(tab) ? '' : tab.url);
    return {
      windowId,
      incognito: this.incognitoOf(windowId) ?? true,
      missing: this.deps.windowUnread?.(windowId) || this.windowHasReplacement(windowId),
      urls: tabs.map(observation),
      pinned: tabs
        .filter((t) => t.pinned)
        .map((t) => ({ id: t.id, url: observation(t), title: t.title })),
    };
  }

  /** A clean wake picks up the attempt, including choices left after automatic matching. */
  private resumeLate(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const { until, candidates, matched, waiting, order } = raw as Record<string, unknown>;
    if (typeof until !== 'number' || !Number.isFinite(until) || until < 0) return;
    this.lateUntil = until;
    if (Array.isArray(candidates)) {
      for (const id of candidates)
        if (typeof id === 'string' && this.setupLayout(id)) this.lateCandidates.add(id);
    }
    if (Array.isArray(matched)) {
      for (const w of matched)
        if (typeof w === 'number' && this.bindings.has(w)) this.restartMatched.add(w);
    }
    if (Array.isArray(order)) {
      for (const w of order)
        if (typeof w === 'number' && this.restartMatched.has(w)) this.restoreOrder.add(w);
    }
    if (Array.isArray(waiting)) {
      for (const entry of waiting) {
        if (!Array.isArray(entry)) continue;
        const [w, wait] = entry;
        if (
          typeof w === 'number' &&
          this.incognitoOf(w) === false &&
          wait &&
          Number.isFinite(wait.since) &&
          Number.isFinite(wait.changed) &&
          typeof wait.signature === 'string'
        ) {
          this.lateWaiting.set(w, wait as RestoreWait);
        }
      }
    }
  }

  private canRestore(windowId: number): boolean {
    const layout = this.boundLayout(windowId);
    return (
      this.incognitoOf(windowId) === false &&
      !this.closed.has(windowId) &&
      (!layout || (!layout.incognito && isEmptyLayout(layout) && layout.collapsed.length === 0))
    );
  }

  /** Re-evaluates the entire field, including contenders still inside their quiet period. */
  private matchRestore(startup = false): number[] {
    if (!this.lateUntil && !this.lateWaiting.size && !this.restoreChoices.size) return [];
    if (this.lateTimer !== null) {
      clearTimeout(this.lateTimer);
      this.lateTimer = null;
    }
    const layouts = this.lateCandidateLayouts();
    const waiting = [...this.lateWaiting.keys()];
    const remaining = this.lateUntil - this.now();
    const expired = remaining <= 0;
    if (!expired && !layouts.length && !waiting.length && !this.restartMatched.size) return [];
    if (expired && this.lateUntil !== 0) {
      this.lateUntil = 0;
      this.restartMatched.clear();
      this.lateDirty = true;
    }

    const ids = new Set([...this.deps.windows().map((w) => w.id), ...waiting]);
    const witnesses = [...ids].filter((w) => !this.closed.has(w)).map((w) => this.restoreWindow(w));
    const now = Date.now();
    let next = remaining;
    const candidates: MatchWindow[] = [];
    for (const w of witnesses) {
      const tabs = this.deps.store.snapshot(w.windowId).tabs;
      if (
        !this.canRestore(w.windowId) ||
        (expired && !this.lateWaiting.has(w.windowId)) ||
        !layouts.some(
          (layout) =>
            layout.incognito === w.incognito &&
            (w.missing || w.pinned.length > 0 || layout.tabUrls?.length),
        ) ||
        (!tabs.length && !w.missing) ||
        w.pinned.some((p) => this.pending.has(p.id))
      ) {
        if (this.lateWaiting.delete(w.windowId)) this.lateDirty = true;
        continue;
      }
      if (expired) {
        // A discarded ordinary blank is no longer prospective evidence after grace.
        candidates.push({ ...w, urls: w.urls?.filter(Boolean), ready: false });
        continue;
      }
      // Pin flags matter even when the URL is still unknown. Times carry across a clean wake.
      const signature = JSON.stringify(
        tabs.map((t) => [t.id, t.pinned, unresolved(t) ? '' : t.url]),
      );
      const prev = this.lateWaiting.get(w.windowId);
      const wait =
        prev?.signature === signature
          ? prev
          : { since: prev?.since ?? now, changed: startup ? now - LATE_SETTLE_MS : now, signature };
      if (wait !== prev) {
        this.lateWaiting.set(w.windowId, wait);
        this.lateDirty = true;
      }
      const due = Math.min(wait.since + LATE_SETTLE_MAX_MS, wait.changed + LATE_SETTLE_MS) - now;
      candidates.push({ ...w, ready: due <= 0 });
      if (due > 0) next = Math.min(next, due);
    }

    const { matches, remaining: pairs } = resolveLayouts(layouts, candidates, witnesses);
    for (const [windowId, match] of matches) this.bindMatch(windowId, match);
    if (expired) {
      const held = new Set(pairs.map(({ window }) => window.windowId));
      const eligible = new Set(pairs.map(({ match }) => match.layoutId));
      for (const id of waiting)
        if (!held.has(id) && this.lateWaiting.delete(id)) this.lateDirty = true;
      for (const id of this.lateCandidates)
        if (!eligible.has(id) && this.lateCandidates.delete(id)) this.lateDirty = true;
    }
    const choices = new Map<string, Map<number, RestoreChoice>>();
    for (const { window, match, observed } of pairs) {
      if (
        !observed ||
        (!expired && window.ready === false) ||
        window.missing ||
        window.pinned.some((tab) => !tab.url)
      )
        continue;
      const source = this.setupLayout(match.layoutId);
      if (!source) continue;
      const { windowId } = window;
      const signature = restoreSignature(this.restoreWindow(windowId));
      const prior = this.restoreChoices.get(source.id)?.get(windowId);
      const choice =
        prior?.signature === signature && prior.source === source
          ? prior
          : { source, signature, token: crypto.randomUUID() };
      const targets = choices.get(source.id) ?? new Map<number, RestoreChoice>();
      targets.set(windowId, choice);
      choices.set(source.id, targets);
    }
    const choicesPresent = choices.size || this.restoreChoices.size;
    this.restoreChoices = choices;
    if (this.lateDirty) this.markDirty(true);
    // Quiet timers are only needed for contenders that can reach a new decision or expire.
    if (!expired && (this.lateWaiting.size || this.restartMatched.size)) {
      this.lateTimer = setTimeout(() => {
        this.lateTimer = null;
        void this.exclusive(() => this.publish(this.pass([], 0, null)));
      }, next);
    }
    if (matches.size || choicesPresent) this.publishSetups();
    return [...new Set([...matches.keys(), ...waiting.filter((w) => !this.lateWaiting.has(w))])];
  }

  /**
   * During the grace period, a restart-matched window's newly arriving pinned tabs are
   * paired with its dormant items (exact URL, then origin) before rule 2 could adopt them
   * as duplicates next to those dormant tiles.
   */
  private pairDormant(windowId: number, tabs: readonly TabInfo[]): boolean {
    if (!this.restartMatched.has(windowId)) return false;
    const l = this.boundLayout(windowId);
    if (!l) return false;
    const items = flattenItems(l);
    const known = new Set(items.map((i) => i.tabId));
    const fresh = tabs.filter(
      (t) =>
        t.pinned &&
        !unresolved(t) &&
        !known.has(t.id) &&
        !this.pending.has(t.id) &&
        !this.replacements.has(t.id),
    );
    if (fresh.length === 0) return false;
    const reserved = new Set<string>();
    for (const chain of new Set(this.replacements.values())) {
      const source = this.dormantReplacementSource(chain, l, windowId);
      if (source) reserved.add(source.id);
    }
    const dormant = items.filter((i) =>
      i.tabId === null
        ? !reserved.has(i.id)
        : !this.replacements.has(i.tabId) && !this.deps.store.get(i.tabId),
    );
    if (dormant.length === 0) return false;
    const bind = pair(
      dormant,
      fresh.map((t) => ({ id: t.id, url: t.url, title: t.title })),
    );
    if (bind.size === 0) return false;
    this.layouts.set(
      l.id,
      withTabIds(l, (i) => bind.get(i.id) ?? i.tabId),
    );
    return true;
  }

  // --- Reads -----------------------------------------------------------------------------

  /** The window's layout; an empty bound one is created on demand. Call after `loaded`. */
  layoutOf(windowId: number): WindowLayout {
    const id = this.bindings.get(windowId);
    const bound = id === undefined ? undefined : this.layouts.get(id);
    if (bound) return bound;
    const l = emptyLayout(this.incognitoOf(windowId) ?? true);
    this.layouts.set(l.id, l);
    this.bindings.set(windowId, l.id);
    if (!l.incognito) this.automatic.add(l.id);
    return l;
  }

  /**
   * Whether the window's layout is (or would be) incognito, without binding one to it: a
   * refused request for a window that never opened leaves nothing behind. Unknown is
   * incognito, like `layoutOf`.
   */
  isIncognito(windowId: number): boolean {
    const id = this.bindings.get(windowId);
    const bound = id === undefined ? undefined : this.layouts.get(id);
    return bound ? bound.incognito : (this.incognitoOf(windowId) ?? true);
  }

  /**
   * Tabs are the surest sign (an incognito window holds only incognito tabs), then the
   * window list; null when neither knows yet. Callers fail closed and treat null as
   * incognito, so a window's URLs never reach the disk before it is known to be normal.
   */
  private incognitoOf(windowId: number): boolean | null {
    const tabs = this.deps.store.snapshot(windowId).tabs;
    if (tabs.length > 0) return tabs.some((t) => t.incognito);
    return this.deps.windows().find((w) => w.id === windowId)?.incognito ?? null;
  }

  private hasFullFingerprint(
    windowId: number,
    layout: WindowLayout,
    tabs: readonly TabInfo[],
  ): boolean {
    return (
      !this.restartMatched.has(windowId) ||
      (layout.tabUrls?.length ?? 0) <= tabs.filter((tab) => isLayoutUrl(tab.url)).length
    );
  }

  private incompleteObservation(windowId: number, tabs: readonly TabInfo[]): boolean {
    return (
      this.deps.windowUnread?.(windowId) === true ||
      tabs.some(
        (t) =>
          unresolved(t) &&
          (this.restartMatched.has(windowId) ||
            t.pinned ||
            !t.discarded ||
            t.url !== 'about:blank'),
      )
    );
  }

  /** Layouts no window is bound to, most recently used first. Incognito ones never qualify. */
  setups(): SetupSummary[] {
    const bound = new Set(this.bindings.values());
    return [...this.layouts.values()]
      .filter((l) => !l.incognito && !bound.has(l.id))
      .sort(
        (a, b) =>
          Number(this.recovered.has(b.id)) - Number(this.recovered.has(a.id)) ||
          b.lastUsed - a.lastUsed,
      )
      .map((l) => ({
        id: l.id,
        name: setupName(l),
        essentials: l.essentials.map((i) => ({ url: i.homeUrl, title: i.title })),
        itemCount: flattenItems(l).length,
        folderCount: countFolders(l.pinned),
        lastUsed: l.lastUsed,
        ...(this.recovered.has(l.id) ? { recovered: true } : {}),
        ...(this.restoreChoices.has(l.id)
          ? {
              restore: [...(this.restoreChoices.get(l.id) ?? [])]
                .filter(([, choice]) => choice.source === l)
                .map(([windowId, { token }]) => ({ windowId, token })),
            }
          : {}),
      }));
  }

  /**
   * What this device publishes for its other machines: each open normal window's layout
   * (in window order), then the saved setups, most recently used first. Empty layouts and
   * anything incognito are left out.
   */
  syncWorkspaces(previous: readonly SyncWorkspace[] = []): SyncWorkspace[] {
    const out: SyncWorkspace[] = [];
    const prior = new Map(previous.map((workspace) => [workspace.id, workspace]));
    for (const w of this.deps.windows()) {
      if (w.incognito || this.lateWaiting.has(w.id)) continue;
      const l = this.layoutOf(w.id);
      const snapshot = this.deps.store.snapshot(w.id);
      if (!l || l.incognito || snapshot.tabs.some((t) => t.incognito)) continue;
      if (
        !snapshot.tabs.length ||
        this.incompleteObservation(w.id, snapshot.tabs) ||
        !this.hasFullFingerprint(w.id, l, snapshot.tabs)
      ) {
        const saved = prior.get(l.id);
        if (saved) out.push(saved);
        continue;
      }
      const window = savedFromLayout(l, snapshot.tabs, snapshot.groups);
      if (window.tabs.length === 0 && isEmptyLayout(l)) continue;
      out.push({
        id: l.id,
        name: setupName(l),
        kind: 'window',
        lastUsed: l.lastUsed,
        window,
      });
    }
    for (const s of this.setups()) {
      const l = this.layouts.get(s.id);
      if (!l || isEmptyLayout(l)) continue;
      const saved = prior.get(l.id);
      if (saved && (this.pendingMatch || this.lateCandidates.has(l.id) || s.recovered)) {
        out.push(saved);
        continue;
      }
      if (s.recovered) continue;
      out.push({
        id: l.id,
        name: s.name,
        kind: 'setup',
        lastUsed: l.lastUsed,
        window: savedFromLayout(l),
      });
    }
    return out;
  }

  /** Keeps another device's workspace as a dormant setup. */
  importSetup(layout: WindowLayout): Promise<'saved' | 'full' | null> {
    return this.exclusive(() => {
      if (layout.incognito || isEmptyLayout(layout) || this.layouts.has(layout.id)) return null;
      if (!this.hasSetupRoom()) return 'full';
      this.layouts.set(layout.id, { ...withTabIds(layout, () => null), lastUsed: Date.now() });
      this.markDirty(false);
      this.publishSetups();
      return 'saved';
    });
  }

  backupLayouts(): Promise<WindowLayout[]> {
    return this.exclusive(() => parseBackupLayouts(this.storeFor(false).layouts));
  }

  /** Add portable layouts as dormant setups; never evict existing user data. */
  restoreBackupLayouts(raw: unknown): Promise<number> {
    return this.exclusive(async () => {
      const layouts = parseBackupLayouts(raw);
      if (!this.hasSetupRoom(layouts.length))
        throw new Error(
          `Not enough room: at most ${MAX_SETUPS} saved window setups. Remove some setups and try again.`,
        );
      if (!layouts.length) return 0;
      if (this.noPersist)
        throw new Error('Browser is closing; try importing the backup again after restarting');
      const restored = layouts.map((source) => {
        const l = appendLayout(emptyLayout(false), source);
        l.name = source.name;
        return l;
      });
      // Flush older snapshots first, then save before reporting a successful restore.
      if (this.persistTimer !== null) {
        clearTimeout(this.persistTimer);
        this.persist();
      }
      const data = this.storeFor(false);
      data.layouts.push(...restored);
      const write = this.writes.then(() => this.deps.storage.local.set({ [LAYOUTS_KEY]: data }));
      this.writes = write.catch(() => {});
      await write;
      for (const l of restored) this.layouts.set(l.id, l);
      this.rebindRestored(restored);
      this.deps.onChange?.();
      this.publishSetups();
      return layouts.length;
    });
  }

  // --- Events ----------------------------------------------------------------------------

  /** Called after each TabStore flush with the windows its patches touched. */
  afterFlush(
    windowIds: Iterable<number>,
    reads: ReadonlyMap<number, TabInfo[]> = new Map(),
    queryOnly: ReadonlySet<number> = new Set(),
    current: (windowId: number) => boolean = () => true,
    readBatch?: object,
  ): Promise<void> {
    const ids = [...new Set(windowIds)];
    const seq = ++this.seq;
    const now = this.now();
    for (const [id, until] of this.queryPins) if (until <= now) this.queryPins.delete(id);
    for (const map of [this.lostPins, this.queryAdoptions])
      for (const [id, row] of map) if (row.until <= now) map.delete(id);
    // Earlier queued commands can see the updated store before this pass runs.
    for (const id of queryOnly) this.queryPins.set(id, now + REPLACEMENT_TIMEOUT_MS);
    return this.exclusive(() => {
      const verified = this.verifyReplacements(reads, current);
      const rebound = this.retryRestored(readBatch, (w) => (current(w) ? reads.get(w) : undefined));
      if (verified.size || reads.size) this.scheduleRestoreRetries();
      const read = readBatch && {
        batch: readBatch,
        current: (w: number) => current(w) && reads.has(w),
      };
      const changed = this.pass([...ids, ...rebound], seq, null, undefined, read);
      for (const w of verified) changed.add(w);
      for (const w of rebound) changed.add(w);
      this.publish(changed);
      if (rebound.length) this.publishSetups();
    });
  }

  onReplaced(added: number, removed: number) {
    for (const windowId of this.placements.keys()) this.dropPlacement(windowId, removed);
    const before = this.replacements.get(removed);
    const after = this.replacements.get(added);
    let chain = before ?? after;
    if (!chain) {
      const now = this.now();
      const entry: Replacement = {
        ids: [],
        departures: new Map(),
        unchecked: new Set(),
        blocked: false,
        until: now + REPLACEMENT_TIMEOUT_MS,
        timer: setTimeout(
          () => void this.exclusive(() => this.expireReplacement(entry)),
          REPLACEMENT_TIMEOUT_MS,
        ),
      };
      const loss = this.lostPins.get(removed);
      if (loss && loss.until > now && !this.deps.store.get(removed)) {
        // Once accepted, this identity belongs to the chain's deadline.
        this.observeReplacement(entry, loss);
        entry.lostSource = loss;
        const layout = this.boundLayout(loss.windowId);
        if (!layout || !this.dormantReplacementSource(entry, layout, loss.windowId))
          delete entry.lostSource;
      }
      chain = entry;
    }
    if (after || added === removed || (before && before.ids.at(-1) !== removed)) {
      chain.blocked = true;
      if (after) after.blocked = true;
    }
    for (const id of [removed, added]) {
      const loss = this.lostPins.get(id);
      this.observeReplacement(
        chain,
        this.deps.store.get(id) ?? (loss && loss.until > this.now() ? loss : undefined),
      );
      if (!this.replacements.has(id)) {
        this.replacements.set(id, chain);
        chain.ids.push(id);
      }
    }
    this.replacements.get(removed)?.departures.set(removed, null);
    chain.unchecked.add(added);
    return {
      windowId: chain.scope?.windowId,
      lookup: (tab?: TabInfo) => {
        if (this.replacements.get(added) !== chain || chain.until <= this.now()) return;
        this.observeReplacement(chain, tab);
        chain.unchecked.delete(added);
        return chain.scope?.windowId;
      },
    };
  }

  private observeReplacement(chain: Replacement, tab?: PinScope): void {
    if (!tab) return;
    if (chain.scope && !sameScope(chain.scope, tab)) chain.blocked = true;
    else if (!chain.scope) {
      chain.scope = { windowId: tab.windowId, incognito: tab.incognito };
      chain.layoutId = this.bindings.get(tab.windowId);
    }
  }

  keepAdoptedPin(tabId: number, departed?: number | null): void {
    this.queryPins.delete(tabId);
    this.queryAdoptions.delete(tabId);
    if (departed !== undefined) {
      this.lostPins.delete(tabId);
      const chain = this.replacements.get(tabId);
      if (chain) {
        chain.blocked = true;
        if (chain.departures.get(tabId) !== null) chain.departures.set(tabId, departed);
      }
    }
  }

  hasReplacementDeparture(tab: TabInfo): boolean {
    const departure = this.replacements.get(tab.id)?.departures.get(tab.id);
    return departure === null || departure === tab.windowId;
  }

  isReplacing(windowId: number): boolean {
    return [...this.replacements.values()].some((chain) => chain.scope?.windowId === windowId);
  }

  private hasReplacingTabs(tabs: readonly TabInfo[]): boolean {
    return tabs.some((t) => this.replacements.has(t.id));
  }

  private forgetReplacement(chain: Replacement): void {
    clearTimeout(chain.timer);
    for (const id of chain.ids) this.replacements.delete(id);
  }

  private expireReplacement(chain: Replacement): void {
    const windows = new Set<number>();
    if (chain.scope) windows.add(chain.scope.windowId);
    for (const id of chain.ids) {
      const t = this.deps.store.get(id);
      if (t) windows.add(t.windowId);
    }
    this.forgetReplacement(chain);
    this.scheduleRestoreRetries();
    this.publish(this.pass([...windows], 0, null));
  }

  private verifyReplacements(
    reads: ReadonlyMap<number, TabInfo[]>,
    current: (windowId: number) => boolean,
  ): Set<number> {
    const changed = new Set<number>();
    if (!this.replacements.size) return changed;
    const usable = [...reads].filter(([w]) => {
      if (this.closed.has(w)) return false;
      if (current(w)) return true;
      if (this.isReplacing(w)) this.deps.requestResync?.(w);
      return false;
    });
    // Competing window reads must invalidate a claim before either one can bind it.
    for (const [, tabs] of usable) {
      for (const tab of tabs) {
        const chain = this.replacements.get(tab.id);
        if (chain) this.observeReplacement(chain, tab);
      }
    }
    for (const [windowId, tabs] of usable) {
      for (const tab of tabs) {
        const chain = this.replacements.get(tab.id);
        const live = this.deps.store.get(tab.id);
        if (
          !chain ||
          chain.blocked ||
          chain.until <= this.now() ||
          chain.unchecked.size ||
          chain.ids.at(-1) !== tab.id ||
          !tab.pinned ||
          tab.windowId !== windowId ||
          !live?.pinned ||
          !sameScope(live, tab) ||
          chain.ids
            .slice(0, -1)
            .some((id) => tabs.some((t) => t.id === id) || this.deps.store.get(id))
        )
          continue;
        if (this.rebindReplacement(tab, chain)) changed.add(windowId);
        this.forgetReplacement(chain);
      }
    }
    return changed;
  }

  private dormantReplacementSource(
    chain: Replacement,
    layout: WindowLayout,
    windowId: number,
  ): PinItem | undefined {
    const source = chain.lostSource;
    if (
      !source ||
      chain.blocked ||
      chain.until <= this.now() ||
      chain.layoutId !== layout.id ||
      source.layoutId !== layout.id ||
      source.windowId !== windowId ||
      source.incognito !== layout.incognito
    )
      return;
    const row = findNode(layout, source.itemId)?.node;
    return row?.kind === 'item' && row.tabId === null ? row : undefined;
  }

  private rebindReplacement(tab: TabInfo, chain: Replacement): boolean {
    const { id, windowId, incognito } = tab;
    const [source] = chain.ids;
    let layout = this.boundLayout(windowId);
    if (
      source === undefined ||
      !layout ||
      layout.incognito !== incognito ||
      (chain.layoutId !== undefined && chain.layoutId !== layout.id)
    )
      return false;
    const items = flattenItems(layout);
    const rowFor = (tabId: number) => {
      const loss = this.lostPins.get(tabId);
      return items.find(
        (row) =>
          row.tabId === tabId ||
          (row.tabId === null &&
            loss &&
            row.id === loss.itemId &&
            loss.layoutId === layout?.id &&
            loss.until > this.now() &&
            sameScope(loss, tab)),
      );
    };
    const original =
      items.find((row) => row.tabId === source) ??
      this.dormantReplacementSource(chain, layout, windowId);
    if (!original) return false;
    const copies: PinItem[] = [];
    for (const candidate of chain.ids.slice(1)) {
      const copy = rowFor(candidate);
      if (!copy) continue;
      const adoption = this.queryAdoptions.get(candidate);
      if (
        copy === original ||
        !adoption ||
        copy.id !== adoption.itemId ||
        adoption.layoutId !== layout.id ||
        adoption.until <= this.now() ||
        !sameScope(adoption, tab)
      )
        return false;
      copies.push(copy);
    }
    for (const copy of copies) layout = removeItem(layout, copy.id);
    this.layouts.set(
      layout.id,
      withTabIds(layout, (row) => (row.id === original.id ? id : row.tabId)),
    );
    const p = this.pending.get(source);
    if (p && (p.windowId === windowId || p.windowId === null)) {
      clearTimeout(p.timer);
      this.pending.delete(source);
      this.expect(id, p.windowId);
    }
    const order = this.stale.get(windowId);
    if (order?.includes(source))
      this.stale.set(
        windowId,
        order.map((t) => (t === source ? id : t)),
      );
    for (const old of chain.ids) this.lostPins.delete(old);
    return true;
  }

  /** Freeze the last complete layout before shutdown's tab-removal events are flushed. */
  onWindowClosing(windowId: number): void {
    this.placements.delete(windowId);
    this.closed.add(windowId);
  }

  onWindowRemoved(windowId: number): void {
    this.placements.delete(windowId);
    this.closed.add(windowId);
    void this.exclusive(() => {
      if (this.lateWaiting.delete(windowId)) {
        this.lateDirty = true;
        this.markDirty(true);
      }
      // Settle the requested pin before deciding whether the closing layout is empty.
      if (this.hasClosingPin(windowId)) {
        this.deferredWindowRemovals.add(windowId);
      } else {
        this.unbind(windowId, true);
        this.publishSetups();
        this.publish(this.pass([], 0, null));
      }
    });
  }

  onTabRemoved(tabId: number, windowId: number, isWindowClosing = false): void {
    if (isWindowClosing) this.onWindowClosing(windowId);
    else this.onTabDeparted(windowId, tabId);
    const pin = this.closingPins.get(tabId);
    if (!pin) return;
    pin.removed = true;
    const layout = this.boundLayout(windowId);
    if (layout?.incognito === pin.incognito && this.pinIdForTab(windowId, tabId) === pin.itemId) {
      pin.windowId = windowId;
      pin.layoutId = layout.id;
    }
  }

  pinIdForTab(windowId: number, tabId: number): string | undefined {
    const layout = this.boundLayout(windowId);
    return layout && flattenItems(layout).find((item) => item.tabId === tabId)?.id;
  }

  dropPlacement(windowId: number, tabId: number): void {
    const placement = this.placements.get(windowId);
    if (placement?.rows.delete(tabId) && !placement.rows.size) this.placements.delete(windowId);
  }

  onTabInserted(windowId: number, tabId: number, index: number, incognito?: boolean): void {
    const placement = this.placements.get(windowId);
    if (!placement || (incognito !== undefined && placement.incognito !== incognito)) return;
    if (!Number.isInteger(index) || index < 0) return;
    for (const [id, row] of placement.rows) {
      if (
        id !== tabId &&
        row.pinIndex === undefined &&
        row.fromIndex !== undefined &&
        index <= row.fromIndex
      )
        row.fromIndex++;
    }
  }

  onTabDeparted(windowId: number, tabId: number, position?: number): void {
    this.dropPlacement(windowId, tabId);
    const placement = this.placements.get(windowId);
    if (!placement) return;
    const order = position === undefined ? this.deps.orderBeforeEvent?.(windowId) : undefined;
    const removed = position ?? order?.indexOf(tabId) ?? -1;
    for (const [id, row] of placement.rows) {
      if (row.pinIndex !== undefined || row.fromIndex === undefined) continue;
      // An unlocated departure can shift the source. Keep it unknown until a move reports it.
      if (!Number.isInteger(removed) || removed < 0 || (order && order[row.fromIndex] !== id))
        row.fromIndex = undefined;
      else if (removed < row.fromIndex) row.fromIndex--;
    }
  }

  onPinUpdated(tab: TabInfo, index: number): void {
    const placement = this.placements.get(tab.windowId);
    const row = placement?.rows.get(tab.id);
    if (!row) return;
    if (tab.pinned && tab.incognito === placement?.incognito) row.pinIndex ??= index;
    else this.dropPlacement(tab.windowId, tab.id);
  }

  onPinMoved(windowId: number, tabId: number, fromIndex: number, toIndex: number): void {
    const placement = this.placements.get(windowId);
    if (!placement) return;
    for (const [id, pending] of placement.rows) {
      if (id === tabId || pending.pinIndex !== undefined || pending.fromIndex === undefined)
        continue;
      const index = pending.fromIndex;
      if (fromIndex < index && index <= toIndex) pending.fromIndex--;
      else if (toIndex <= index && index < fromIndex) pending.fromIndex++;
    }
    const row = placement.rows.get(tabId);
    if (!row) return;
    // The same append can be reported on either side of the pinned update.
    if (
      row.pinIndex !== undefined &&
      (fromIndex !== row.fromIndex || toIndex !== row.pinIndex || fromIndex <= toIndex)
    ) {
      this.dropPlacement(windowId, tabId);
    } else {
      row.fromIndex = toIndex;
    }
  }

  private hasClosingPin(windowId: number): boolean {
    for (const [tabId, pin] of this.closingPins) {
      if (pin.windowId === windowId || this.pinIdForTab(windowId, tabId) === pin.itemId)
        return true;
    }
    return false;
  }

  /** Firefox can fulfill tabs.remove() after Stay. Use evidence from this request only. */
  async closePin(
    tabId: number,
    windowId: number,
    incognito: boolean,
    itemId?: string,
  ): Promise<void> {
    const attempt = await this.exclusive(() => {
      const active = this.closingPins.get(tabId);
      if (active) return { done: active.done };
      if (!itemId || this.closed.has(windowId)) return null;
      const layoutId = [...this.bindings.values()].find((id) => {
        const l = this.layouts.get(id);
        if (!l || l.incognito !== incognito) return false;
        const item = findNode(l, itemId)?.node;
        return item?.kind === 'item' && item.tabId === tabId;
      });
      if (!layoutId) return null;
      const pin: ClosingPin = {
        windowId,
        layoutId,
        itemId,
        incognito,
        removed: false,
        done: Promise.resolve().then(() => this.closeFirefoxTab(tabId, pin)),
      };
      this.closingPins.set(tabId, pin);
      return { done: pin.done };
    });
    // The selected tab can outlive its saved row while an unpin is queued or a prompt is open.
    return attempt ? attempt.done : this.closeFirefoxTab(tabId);
  }

  private async closeFirefoxTab(tabId: number, pin?: ClosingPin): Promise<void> {
    let confirmed = false;
    try {
      const native = this.deps.tabsApi.remove([tabId]);
      // Last-tab window removal can be reported after native fulfillment. Probe alongside it.
      const windowId = pin?.windowId;
      const windowClosed =
        windowId !== undefined &&
        this.deps.store
          .order(windowId)
          .every((id) => id === tabId || this.pending.get(id)?.windowId === null)
          ? this.deps.closingWindow?.(tabId, windowId)
          : undefined;
      await native;
      confirmed = pin?.removed === true || (await windowClosed) === true;
    } catch (err) {
      if (!isMissingTabError(err)) throw err;
    } finally {
      if (pin) {
        await this.exclusive(() => {
          if (confirmed) this.forgetClosedPin(tabId, pin);
          this.closingPins.delete(tabId);
          for (const windowId of this.deferredWindowRemovals) {
            if (this.hasClosingPin(windowId)) continue;
            this.deferredWindowRemovals.delete(windowId);
            this.unbind(windowId, true);
            this.publishSetups();
          }
        });
      }
    }
  }

  private forgetClosedPin(tabId: number, pin: ClosingPin): void {
    for (const [windowId, layoutId] of this.bindings) {
      const layout = this.layouts.get(layoutId);
      const item = layout && findNode(layout, pin.itemId)?.node;
      if (!layout || layout.incognito !== pin.incognito || item?.kind !== 'item') continue;
      if (item.tabId !== tabId && !(item.tabId === null && layoutId === pin.layoutId)) continue;
      if (this.closed.has(windowId)) {
        this.layouts.set(layoutId, removeItem(layout, pin.itemId));
        this.markDirty(layout.incognito);
      } else {
        if (item.tabId === tabId) this.expectGone([tabId]);
        this.edit(windowId, (l) => removeItem(l, pin.itemId));
      }
      return;
    }
  }

  /** Updates setup recency, throttled because focus changes frequently. */
  onWindowFocused(windowId: number): void {
    if (windowId < 0) return;
    void this.exclusive(() => {
      const l = this.boundLayout(windowId);
      const now = Date.now();
      if (
        !l ||
        isEmptyLayout(l) ||
        this.lateWaiting.has(windowId) ||
        now - l.lastUsed < LAST_USED_THROTTLE_MS
      )
        return;
      this.layouts.set(l.id, { ...l, lastUsed: now });
      this.markDirty(l.incognito);
    });
  }

  /** Applies a panel edit, then brings Chrome's pinned block into the edited order. */
  mutate(
    windowId: number,
    fn: (l: WindowLayout) => WindowLayout,
    save = true,
    movedNodeId?: string,
  ): Promise<void> {
    return this.exclusive(() => {
      this.edit(windowId, fn, save, movedNodeId);
    });
  }

  /** mutate's body, for operations already running inside the queue. */
  private edit(
    windowId: number,
    fn: (l: WindowLayout) => WindowLayout,
    save = false,
    movedNodeId?: string,
  ): void {
    if (this.closed.has(windowId)) return;
    const l = this.layoutOf(windowId);
    const next = fn(l);
    if (next === l) return;
    if (save && !isEmptyLayout(next) && !this.reserveSetup(l, windowId)) return;
    if (isEmptyLayout(next) && this.reserved.delete(l.id)) this.automatic.add(l.id);
    const updated = { ...next, id: l.id };
    if (l.name && !next.name) delete updated.tabUrls;
    this.keepEditedPins(l, updated, movedNodeId);
    this.layouts.set(l.id, updated);
    // A fresh edit gets a fresh set of attempts at moving Chrome.
    this.stale.delete(windowId);
    this.retries.delete(windowId);
    // seq 0 acknowledges no settled moves: an edit is not a flush.
    const changed = this.pass([windowId], 0, windowId, l);
    changed.add(windowId);
    this.publish(changed);
  }

  private keepEditedPins(before: WindowLayout, after: WindowLayout, movedNodeId?: string): void {
    for (const { bindings } of this.deferredRestores)
      for (const [windowId, binding] of bindings)
        if (binding === before.id) bindings.delete(windowId);
    // A removed or explicitly rebound source cannot regain its earlier ownership.
    const lostOwnership = (pin: PinIdentity) => {
      if (pin.layoutId !== before.id) return false;
      const row = findNode(after, pin.itemId)?.node;
      return row?.kind !== 'item' || row.tabId !== null;
    };
    for (const [tabId, pin] of this.lostPins) if (lostOwnership(pin)) this.lostPins.delete(tabId);
    for (const [tabId, chain] of this.replacements)
      if (tabId === chain.ids[0] && chain.lostSource && lostOwnership(chain.lostSource))
        delete chain.lostSource;

    const moved = movedNodeId ? findNode(before, movedNodeId)?.node : undefined;
    const movedTree = moved && { ...before, essentials: [], pinned: [moved] };
    for (const [w, placement] of this.placements) {
      if (placement.layoutId !== before.id) continue;
      for (const [tabId, row] of placement.rows) {
        const old = findNode(before, row.itemId);
        const next = findNode(after, row.itemId);
        if (
          next?.node.kind !== 'item' ||
          next.node.tabId !== tabId ||
          old?.zone !== next.zone ||
          old.parent?.id !== next.parent?.id ||
          (movedTree && findNode(movedTree, row.itemId))
        )
          this.dropPlacement(w, tabId);
      }
    }
    for (const [tabId, pin] of this.queryAdoptions) {
      if (pin.layoutId !== before.id) continue;
      const old = findNode(before, pin.itemId);
      const next = findNode(after, pin.itemId);
      if (
        !old ||
        !next ||
        old.zone !== next.zone ||
        old.parent?.id !== next.parent?.id ||
        (movedTree && findNode(movedTree, pin.itemId)) ||
        JSON.stringify(old.node) !== JSON.stringify(next.node)
      )
        this.queryAdoptions.delete(tabId);
    }
  }

  // --- Panel commands that need the queue -------------------------------------------------

  /**
   * Re-creates a dormant item's tab at its home URL. The create and the binding happen in
   * one exclusive step, and the tab stays pending until the store has seen it, so neither
   * rule 1 (tab unknown → dormant) nor rule 2 (unknown pinned tab → new item) can split it
   * off. A second open while the first is in flight is dropped. Resolves to false when
   * the item is not dormant (anymore), so the caller can activate it instead.
   */
  openItem(windowId: number, itemId: string): Promise<boolean> {
    if (this.opening.has(itemId)) return Promise.resolve(true);
    this.opening.add(itemId);
    return this.exclusive(async () => {
      try {
        if (this.closed.has(windowId)) return true;
        const hit = findNode(this.layoutOf(windowId), itemId);
        if (hit?.node.kind !== 'item') return true;
        if (hit.node.tabId !== null) return false;
        const url = hit.node.homeUrl;
        const tab = await this.deps.tabsApi.create({ windowId, url, pinned: true, active: true });
        if (tab.id === undefined) return true;
        const tabId = tab.id;
        this.expect(tabId, windowId);
        this.edit(windowId, (l) =>
          findNode(l, itemId) ? withTabIds(l, (i) => (i.id === itemId ? tabId : i.tabId)) : l,
        );
        return true;
      } finally {
        this.opening.delete(itemId);
      }
    });
  }

  /**
   * Session restore: `run` creates the pinned tabs and `report`s which of them belong in
   * the layout. It runs inside the queue, so no reconcile can adopt the new pinned tabs as
   * plain items before they are bound; each stays pending until the store has seen it.
   * Whatever was reported is bound even when `run` throws (the error is rethrown), so a
   * failed restore doesn't lose the layout of the tabs it did create. The items are
   * appended after the window's existing layout (a new window has none); past MAX_ITEMS
   * the remaining tabs simply stay plain pinned tabs.
   */
  restoreLayout(run: (report: (r: RestoredLayout) => void) => Promise<void>): Promise<void> {
    return this.exclusive(async () => {
      let reported: RestoredLayout | null = null;
      try {
        await run((r) => {
          reported = r;
        });
      } finally {
        if (reported) this.bindRestored(reported);
      }
    });
  }

  private bindRestored(r: RestoredLayout): void {
    if (this.closed.has(r.windowId)) return;
    // A synced window always carries a look, empty when unnamed: nothing to bind here.
    const look = r.look && Object.keys(r.look).length ? r.look : undefined;
    if (!look && !r.essentials.length && !r.pinned.length) return;
    let budget = MAX_ITEMS - flattenItems(this.layoutOf(r.windowId)).length;
    const bind = (n: RestoredItem): PinItem | null => {
      // Sessions restore schemes a layout can't store (ftp:); that tab stays a plain one.
      if (budget <= 0 || !isLayoutUrl(n.url)) return null;
      budget--;
      this.expect(n.tabId, r.windowId);
      return {
        kind: 'item',
        id: newId('i'),
        homeUrl: n.url,
        lastUrl: n.url,
        title: n.title,
        tabId: n.tabId,
      };
    };
    const walk = (nodes: RestoredNode[]): PinNode[] => {
      const out: PinNode[] = [];
      for (const n of nodes) {
        if (n.kind === 'item') {
          const i = bind(n);
          if (i) out.push(i);
        } else {
          const children = walk(n.children);
          if (children.length) out.push({ ...n, id: newId('f'), children });
        }
      }
      return out;
    };
    const essentials = r.essentials.map(bind).filter((i): i is PinItem => i !== null);
    const pinned = walk(r.pinned);
    if (!essentials.length && !pinned.length && !look) return;
    this.edit(r.windowId, (l) => {
      const next = withLook(l, look);
      if (!essentials.length && !pinned.length) return next;
      return {
        ...next,
        essentials: [...l.essentials, ...essentials],
        pinned: [...l.pinned, ...pinned],
      };
    });
  }

  /**
   * Places items at `dest` of `windowId`'s layout in one step. `moved` items (by the
   * window whose layout holds them) are taken out of their layouts; `tabs` reuse the item
   * already bound to them in any window, else get a new item. A tab on a URL a layout
   * can't store gets no item and is only pinned, a stray row until it navigates. Returns
   * the tabs Chrome still has to move into the window and/or pin (they are pending until
   * it has), or null when nothing was placed (the window is gone, the layout is full or
   * `dest` is missing).
   */
  pinInto(
    windowId: number,
    dest: PinDest,
    tabs: readonly TabInfo[],
    moved: readonly { windowId: number; itemId: string }[],
  ): Promise<number[] | 'setups-full' | null> {
    return this.exclusive(() => {
      if (this.closed.has(windowId)) return null;
      const target = this.layoutOf(windowId);
      const work = new Map<string, WindowLayout>();
      const get = (id: string) => work.get(id) ?? (this.layouts.get(id) as WindowLayout);
      const owner = new Map<string, number>([...this.bindings].map(([w, id]) => [id, w]));
      const picked: PinItem[] = [];
      /** Tabs pinned without an item: their URL can't be stored, so they stay strays. */
      const strays: number[] = [];
      const take = (layoutId: string, itemId: string): boolean => {
        const l = get(layoutId);
        const hit = findNode(l, itemId);
        if (hit?.node.kind !== 'item' || picked.some((p) => p.id === itemId)) return false;
        picked.push(hit.node);
        work.set(layoutId, removeItem(l, itemId));
        return true;
      };
      for (const m of moved) {
        const id = this.bindings.get(m.windowId);
        if (id !== undefined) take(id, m.itemId);
      }
      for (const t of tabs) {
        if (picked.some((p) => p.tabId === t.id)) continue;
        // A tab that already has an item, in any window, moves as that item.
        const owned = [...this.bindings.values()].find((id) =>
          flattenItems(get(id)).some((x) => x.tabId === t.id),
        );
        const existing = owned && flattenItems(get(owned)).find((x) => x.tabId === t.id);
        if (owned && existing && take(owned, existing.id)) continue;
        if (!isLayoutUrl(t.url)) {
          strays.push(t.id);
          continue;
        }
        picked.push({
          kind: 'item',
          id: newId('i'),
          homeUrl: t.url,
          lastUrl: t.url,
          title: t.title,
          tabId: t.id,
        });
      }
      const base = get(target.id);
      const next = picked.length ? insertItems(base, picked, dest) : base;
      if (picked.length ? next === base : strays.length === 0) return null;
      if (
        next !== base &&
        (dest.zone === 'essentials' || dest.folderId !== null || moved.length > 0) &&
        !this.reserveSetup(target, windowId)
      )
        return 'setups-full';
      work.set(target.id, next);

      const touched: number[] = [];
      for (const [id, l] of work) {
        const before = this.layouts.get(id);
        if (before && before !== l) this.keepEditedPins(before, l);
        this.layouts.set(id, l);
        const w = owner.get(id);
        if (w !== undefined && w !== windowId) touched.push(w);
      }
      const chrome: number[] = [];
      const held = this.windowHasReplacement(windowId);
      const order = held
        ? (this.deps.orderBeforeEvent ?? ((w) => this.deps.store.order(w)))(windowId)
        : undefined;
      for (const id of [...picked.map((i) => i.tabId), ...strays]) {
        if (id === null) continue;
        this.keepAdoptedPin(id);
        const t = this.deps.store.get(id);
        if (t?.pinned && t.windowId === windowId) continue;
        const row = held && t?.windowId === windowId && picked.find((i) => i.tabId === id);
        if (row && t && t.incognito === target.incognito) {
          const placement = this.placements.get(windowId) ?? {
            layoutId: target.id,
            incognito: target.incognito,
            rows: new Map(),
          };
          const fromIndex = order?.indexOf(id) ?? -1;
          placement.rows.set(id, {
            itemId: row.id,
            fromIndex: fromIndex < 0 ? undefined : fromIndex,
            readsLeft: 2,
          });
          this.placements.set(windowId, placement);
        }
        this.expect(id, windowId);
        chrome.push(id);
      }
      // As in edit(): a fresh edit gets a fresh set of attempts at moving Chrome.
      this.stale.delete(windowId);
      this.retries.delete(windowId);
      const changed = this.pass([windowId, ...touched], 0, windowId, target);
      for (const w of [windowId, ...touched]) changed.add(w);
      this.publish(changed);
      this.publishSetups();
      return chrome;
    });
  }

  /**
   * Tabs a command is about to close or unpin while it removes their items. Until the
   * store shows them gone or unpinned, no window adopts them as new items.
   */
  expectGone(tabIds: readonly number[]): void {
    for (const id of tabIds) this.expect(id, null);
  }

  /** Marks a tab as pending for `windowId`; see reconcile's `pending`. */
  private expect(tabId: number, windowId: number | null): void {
    const old = this.pending.get(tabId);
    if (old) clearTimeout(old.timer);
    const entry = {
      windowId,
      timer: setTimeout(
        () =>
          void this.exclusive(() => {
            if (this.pending.get(tabId) !== entry) return;
            this.pending.delete(tabId);
            if (windowId !== null) {
              this.dropPlacement(windowId, tabId);
              this.publish(this.pass([windowId], 0, null));
            }
          }),
        PENDING_TIMEOUT_MS,
      ),
    };
    this.pending.set(tabId, entry);
  }

  /** Our command failed; the tab is no longer expected anywhere. */
  dropPending(tabIds: readonly number[]): Promise<void> {
    return this.exclusive(() => {
      const ws = new Set<number>();
      for (const id of tabIds) {
        for (const windowId of this.placements.keys()) this.dropPlacement(windowId, id);
        const p = this.pending.get(id);
        if (!p) continue;
        clearTimeout(p.timer);
        this.pending.delete(id);
        if (p.windowId !== null) ws.add(p.windowId);
      }
      if (ws.size) this.publish(this.pass([...ws], 0, null));
    });
  }

  /**
   * Clears the window's pending tabs that Chrome now shows pinned there (and any closed
   * or unpinned tabs that are gone or unpinned now). True when the
   * window had any: their arrival at the end of the pinned block is our doing, not a
   * user reorder, so that pass must not adopt Chrome's order.
   */
  private settlePending(windowId: number): boolean {
    let any = false;
    for (const [id, p] of this.pending) {
      // Another window's arrivals are settled when that window is reconciled, which is
      // the pass that must not adopt them.
      if (p.windowId !== null && p.windowId !== windowId) continue;
      const t = this.deps.store.get(id);
      const done = p.windowId === null ? !t?.pinned : t?.pinned === true && t.windowId === windowId;
      if (p.windowId === windowId) any = true;
      if (done) {
        clearTimeout(p.timer);
        this.pending.delete(id);
      }
    }
    return any;
  }

  // --- Setups (commands) ------------------------------------------------------------------

  /** A layout no window is bound to; incognito layouts are never setups. */
  private setupLayout(setupId: string): WindowLayout | undefined {
    const l = this.layouts.get(setupId);
    if (!l || l.incognito || [...this.bindings.values()].includes(setupId)) return undefined;
    return l;
  }

  /** Whether `setupId` names a saved setup right now. */
  hasSetup(setupId: string): boolean {
    return this.setupLayout(setupId) !== undefined;
  }

  /**
   * Binds a saved setup to a window just opened for it, every item dormant. A layout the
   * new window already got (an empty placeholder) is replaced; a non-empty one wins.
   */
  bindSetup(setupId: string, windowId: number): Promise<void> {
    return this.exclusive(() => {
      const s = this.setupLayout(setupId);
      if (s) this.bindSetupTo(s, windowId);
    });
  }

  /** Resolve a held pair against the live window before changing either identity. */
  associateSetup(setupId: string, windowId: number, token: string): Promise<boolean> {
    return this.exclusive(async () => {
      const choice = this.restoreChoices.get(setupId)?.get(windowId);
      if (!choice || choice.token !== token || !this.canRestore(windowId)) return false;
      const tabs = await this.deps.queryWindow(windowId);
      if (
        !tabs?.length ||
        tabs.some((tab) => tab.windowId !== windowId || tab.incognito) ||
        !this.canRestore(windowId) ||
        this.windowHasReplacement(windowId) ||
        choice.source !== this.setupLayout(setupId) ||
        this.deps.windowUnread?.(windowId) ||
        choice.signature !== restoreSignature(this.restoreWindow(windowId, tabs)) ||
        choice.signature !== restoreSignature(this.restoreWindow(windowId))
      )
        return false;
      const bind = pair(flattenItems(choice.source), this.restoreWindow(windowId, tabs).pinned);
      this.bindMatch(windowId, { layoutId: setupId, bind });
      const changed = this.pass([windowId], 0, windowId);
      if (!this.lateUntil) this.restartMatched.delete(windowId);
      changed.add(windowId);
      this.publish(changed);
      return true;
    });
  }

  private bindSetupTo(s: WindowLayout, windowId: number): boolean {
    if (this.closed.has(windowId) || this.incognitoOf(windowId) === true) return false;
    const current = this.boundLayout(windowId);
    if (current) {
      if (current.incognito || !isEmptyLayout(current)) return false;
      this.layouts.delete(current.id);
      this.automatic.delete(current.id);
    }
    this.layouts.set(s.id, { ...withTabIds(s, () => null), lastUsed: Date.now() });
    this.bindings.set(windowId, s.id);
    this.recovered.delete(s.id);
    this.lateCandidates.delete(s.id);
    this.markDirty(false);
    const changed = this.pass([windowId], 0, windowId);
    changed.add(windowId);
    this.publish(changed);
    this.publishSetups();
    return true;
  }

  /** Opens or adds a peer workspace directly, without admitting a dormant copy. */
  useWorkspace(
    layout: WindowLayout,
    windowId: number,
    action: 'open' | 'apply',
  ): Promise<'full' | 'incognito' | 'unavailable' | null> {
    return this.exclusive(() => {
      if (
        layout.incognito ||
        isEmptyLayout(layout) ||
        this.layouts.has(layout.id) ||
        this.closed.has(windowId)
      )
        return 'unavailable';
      const incognito = this.incognitoOf(windowId);
      if (incognito === true || (action === 'apply' && incognito === null)) return 'incognito';
      if (action === 'open') return this.bindSetupTo(layout, windowId) ? null : 'unavailable';
      return this.appendSetupTo(layout, this.layoutOf(windowId), windowId);
    });
  }

  private appendSetupTo(
    source: WindowLayout,
    target: WindowLayout,
    windowId: number,
  ): 'full' | 'incognito' | null {
    if (target.incognito) return 'incognito';
    const room = MAX_ITEMS - flattenItems(target).length;
    if (flattenItems(source).length > room) return 'full';
    this.automatic.delete(target.id);
    this.edit(windowId, (l) => appendLayout(l, source));
    return null;
  }

  /**
   * "Apply to this window": the setup is appended (see appendLayout), then deleted.
   * Refused, keeping the setup, when the window can't take all of its items ('full'), or
   * when the window is incognito: its layout lives only in storage.session, so the
   * setup would be gone with the incognito session.
   */
  applySetup(setupId: string, windowId: number): Promise<'full' | 'incognito' | 'restore' | null> {
    return this.exclusive(() => {
      const s = this.setupLayout(setupId);
      if (!s || this.closed.has(windowId)) return null;
      if (this.restoreChoices.get(s.id)?.has(windowId)) return 'restore';
      const target = this.layoutOf(windowId);
      if (target.incognito) return 'incognito';
      if (this.recovered.has(s.id) && isEmptyLayout(target)) {
        this.bindSetupTo(s, windowId);
        return null;
      }
      const refused = this.appendSetupTo(s, target, windowId);
      if (refused) return refused;
      this.layouts.delete(s.id);
      this.recovered.delete(s.id);
      this.lateCandidates.delete(s.id);
      this.markDirty(false);
      this.publishSetups();
      return null;
    });
  }

  renameSetup(setupId: string, name: string): Promise<void> {
    return this.exclusive(() => {
      const s = this.setupLayout(setupId);
      const trimmed = name.trim().slice(0, MAX_NAME);
      if (!s || !trimmed) return;
      this.layouts.set(s.id, { ...s, name: trimmed });
      this.markDirty(false);
      this.publish(this.pass([], 0, null));
      this.publishSetups();
    });
  }

  deleteSetup(setupId: string): Promise<void> {
    return this.exclusive(() => {
      if (!this.setupLayout(setupId)) return;
      this.layouts.delete(setupId);
      this.recovered.delete(setupId);
      this.lateCandidates.delete(setupId);
      this.markDirty(false);
      this.publish(this.pass([], 0, null));
      this.publishSetups();
    });
  }

  // --- Reconciling -----------------------------------------------------------------------

  /**
   * One reconcile pass. Returns the windows whose layout changed. `own` is a window whose
   * layout was just edited: the edit is the intent, so its Chrome order is not adopted.
   */
  private pass(
    ids: readonly number[],
    seq: number,
    own: number | null,
    beforeEdit?: WindowLayout,
    read?: CoherentRead,
  ): Set<number> {
    if (this.pendingMatch) {
      if (!this.tryMatch()) return new Set();
      // Nothing was reconciled while matching waited.
      ids = [...ids, ...this.deps.windows().map((w) => w.id)];
      this.publishSetups();
    }
    const restored = this.matchRestore();
    const changed = this.transferPinned();
    for (const w of restored) changed.add(w);
    const todo = [...new Set([...ids, ...changed])];
    const passes = new Map<number, number>();
    for (let w = todo.shift(); w !== undefined; w = todo.shift()) {
      const n = (passes.get(w) ?? 0) + 1;
      if (n > MAX_PASSES) continue;
      passes.set(w, n);
      const r = this.reconcileOne(w, w === own, seq, w === own ? beforeEdit : undefined, read);
      if (r) {
        if (r.changed) changed.add(w);
        // Fallback for transfers the pre-pass missed.
        for (const t of r.transfers) {
          if (this.appendPinned(t.windowId, t.item, r.layout)) {
            changed.add(t.windowId);
            todo.push(t.windowId);
          }
        }
      }
    }
    return changed;
  }

  /**
   * The guard is decided before this flush acknowledges settled batches, so the flush
   * that first sees our moves still doesn't adopt them; new moves wait until no batch is
   * outstanding, because planning against a half-applied order would repeat them.
   */
  private reconcileOne(
    windowId: number,
    own: boolean,
    seq: number,
    beforeEdit?: WindowLayout,
    read?: CoherentRead,
  ): ReconcileResult | null {
    const moving = (this.inFlight.get(windowId) ?? 0) > 0;
    this.ackSettled(windowId, seq);
    if (this.closed.has(windowId)) return null;
    const { store } = this.deps;
    // The window's tabs and the lookup must describe the same store state, so both are
    // read in this one synchronous step.
    const tabs = store.snapshot(windowId).tabs;
    // Keep the saved tree and fingerprints while committed tabs are still incomplete.
    if (this.lateWaiting.has(windowId) || (!own && this.incompleteObservation(windowId, tabs)))
      return null;
    if (!own && tabs.length === 0) return null;
    const late = this.pairDormant(windowId, tabs);
    const restoringOrder = this.restoreOrder.delete(windowId);
    if (restoringOrder) {
      this.lateDirty = true;
      this.markDirty(true);
    }
    // A window without pinned tabs needs no layout until a panel asks for one.
    if (!this.bindings.has(windowId) && !tabs.some((t) => t.pinned)) return null;
    let layout = this.layoutOf(windowId);
    let urlsChanged = false;
    if (
      layout.name &&
      tabs.length > 0 &&
      !tabs.some(unresolved) &&
      this.hasFullFingerprint(windowId, layout, tabs)
    ) {
      const tabUrls = tabs
        .map((t) => t.url)
        .filter(isLayoutUrl)
        .slice(0, MAX_ITEMS);
      if (JSON.stringify(tabUrls) !== JSON.stringify(layout.tabUrls)) {
        layout = { ...layout, tabUrls };
        this.layouts.set(layout.id, layout);
        urlsChanged = true;
      }
    }
    const incognito = this.incognitoOf(windowId) ?? layout.incognito;
    const flipped = incognito !== layout.incognito;
    if (flipped) {
      // Moves the layout to the other storage area on the next write.
      layout = { ...layout, incognito };
      this.layouts.set(layout.id, layout);
      this.markDirty(false);
      this.markDirty(true);
    }
    const staleness = this.staleness(windowId, tabs);
    const stale = staleness === 'hold';
    const resumed = this.resume.delete(windowId);
    const settling = this.settlePending(windowId);
    const pending = new Map([...this.pending].map(([id, p]) => [id, p.windowId]));
    for (const i of flattenItems(layout)) {
      if (i.tabId === null) continue;
      const t = store.get(i.tabId);
      if (t && (this.lateWaiting.has(t.windowId) || this.deps.windowUnread?.(t.windowId)))
        pending.set(t.id, windowId);
    }
    const replacing = new Set<number>();
    if (this.replacements.size) {
      for (const t of tabs) if (t.pinned && this.replacements.has(t.id)) replacing.add(t.id);
      for (const { tabId } of flattenItems(layout))
        if (tabId !== null && this.replacements.has(tabId)) replacing.add(tabId);
      for (const [id, chain] of this.replacements) {
        const loss = this.lostPins.get(id);
        if (
          (loss?.layoutId === layout.id && loss.windowId === windowId && loss.until > this.now()) ||
          (id === chain.ids[0] && this.dormantReplacementSource(chain, layout, windowId))
        )
          replacing.add(id);
      }
    }
    if (replacing.size && beforeEdit && reorderedLivePins(beforeEdit, layout))
      this.deferredReorders.add(windowId);
    // The held reorder takes precedence over a native drag until we can issue moves.
    const deferred = this.deferredReorders.has(windowId);
    const placement = this.placements.get(windowId);
    let place: Set<number> | undefined;
    let exhausted: Set<number> | undefined;
    let waiting = false;
    if (placement && placement.layoutId === layout.id && placement.incognito === incognito) {
      for (const [id, row] of placement.rows) {
        const tab = store.get(id);
        if (
          !tab ||
          !sameScope(tab, { windowId, incognito }) ||
          this.pinIdForTab(windowId, id) !== row.itemId
        )
          this.dropPlacement(windowId, id);
      }
      if (placement.rows.size) {
        place = new Set(placement.rows.keys());
        const blocked =
          replacing.size > 0 ||
          this.windowHasReplacement(windowId) ||
          this.inFlight.has(windowId) ||
          [...place].some((id) => !store.get(id)?.pinned);
        // Retire a confirmed row only on a pass that can issue its move.
        const settled =
          read &&
          !blocked &&
          [...placement.rows.values()].every(
            (row) => row.batch === read.batch || (!row.batch && row.readsLeft === 0),
          ) &&
          read.current(windowId);
        waiting = blocked;
        let nextBatch: object | undefined;
        for (const [id, row] of placement.rows) {
          if (read && row.batch === read.batch) {
            delete row.batch;
            if (settled) {
              this.dropPlacement(windowId, id);
              continue;
            }
          }
          if (!row.batch && row.readsLeft > 0 && !blocked) {
            row.readsLeft--;
            nextBatch ??= this.deps.requestResync?.(windowId, true);
            row.batch = nextBatch;
          }
          if (row.batch || row.readsLeft > 0) waiting = true;
          else {
            exhausted ??= new Set();
            exhausted.add(id);
          }
        }
      }
    } else if (placement) {
      this.placements.delete(windowId);
    }
    const r = reconcile(layout, windowId, tabs, store, {
      inFlight:
        restoringOrder || own || staleness !== 'none' || resumed || moving || settling || deferred,
      pending,
      replacing,
      place,
      exhausted,
    });
    if (r.changed) {
      this.rememberPins(windowId, layout, r.layout);
      this.layouts.set(layout.id, r.layout);
    }
    if (!replacing.size && !waiting) {
      const idle = !this.inFlight.has(windowId);
      if (idle) this.deferredReorders.delete(windowId);
      if (r.moves.length === 0) this.retries.delete(windowId);
      else if (!stale && idle) this.issueMoves(windowId, r.moves);
    }
    if (resumed) void this.writeMoving();
    return flipped || late || urlsChanged ? { ...r, changed: true } : r;
  }

  private rememberPins(windowId: number, before: WindowLayout, after: WindowLayout): void {
    const previous = new Map(flattenItems(before).map((row) => [row.id, row.tabId]));
    const now = this.now();
    for (const row of flattenItems(after)) {
      const old = previous.get(row.id);
      const pin = { windowId, incognito: after.incognito, layoutId: after.id, itemId: row.id };
      if (old != null && row.tabId === null && !this.deps.store.get(old)) {
        this.lostPins.set(old, { ...pin, until: now + REPLACEMENT_TIMEOUT_MS });
      } else if (old === undefined && row.tabId !== null) {
        const until = this.queryPins.get(row.tabId);
        if (until !== undefined && until > now)
          this.queryAdoptions.set(row.tabId, { ...pin, until });
        this.queryPins.delete(row.tabId);
      }
    }
  }

  /**
   * Where a window stands after we gave up on its moves (see `stale`):
   * - 'hold': Chrome still shows the order we gave up on; it is not a user reorder.
   * - 'retry': tabs were pinned or unpinned, but the ones still there keep the order we
   *   gave up on. Still not a user reorder, so it isn't adopted, and the changed set is
   *   a fresh chance for the moves.
   * - 'none': nothing given up, or the user did reorder (or the give-up was recorded
   *   against an empty or unrelated snapshot), so normal reconciling resumes.
   */
  private staleness(windowId: number, tabs: readonly TabInfo[]): 'hold' | 'retry' | 'none' {
    const then = this.stale.get(windowId);
    if (!then) return 'none';
    const now = tabs.filter((t) => t.pinned).map((t) => t.id);
    if (now.length === then.length && now.every((id, k) => id === then[k])) return 'hold';
    this.stale.delete(windowId);
    const nowSet = new Set(now);
    const thenSet = new Set(then);
    const kept = then.filter((id) => nowSet.has(id));
    const keptNow = now.filter((id) => thenSet.has(id));
    const sameOrder = kept.length > 0 && kept.every((id, k) => id === keptNow[k]);
    if (!sameOrder) return 'none';
    this.retries.delete(windowId);
    return 'retry';
  }

  /**
   * A pinned tab dragged to another window takes its item along (same id, so folders
   * and Essentials placement in the panel stay recognisable). Done before any reconcile
   * so the target's rule 2 doesn't mint a second item for the tab.
   */
  private transferPinned(): Set<number> {
    const touched = new Set<number>();
    for (const [windowId, layoutId] of [...this.bindings]) {
      let layout = this.layouts.get(layoutId);
      if (!layout) continue;
      for (const item of flattenItems(layout)) {
        // A tab our command is moving here is not a drag back to where it came from.
        if (
          item.tabId === null ||
          this.pending.has(item.tabId) ||
          this.replacements.has(item.tabId)
        )
          continue;
        const t = this.deps.store.get(item.tabId);
        if (
          !t?.pinned ||
          t.incognito !== layout.incognito ||
          t.windowId === windowId ||
          this.closed.has(t.windowId) ||
          this.lateWaiting.has(t.windowId)
        )
          continue;
        // A full target can't take it; it stays here, dormant, rather than being lost.
        layout = this.appendPinned(t.windowId, item, layout)
          ? removeItem(layout, item.id)
          : withTabIds(layout, (i) => (i.id === item.id ? null : i.tabId));
        touched.add(windowId);
        touched.add(t.windowId);
      }
      this.layouts.set(layoutId, layout);
    }
    return touched;
  }

  /** Appends to the window's pinned root; false when the window is gone or the layout is full. */
  private appendPinned(windowId: number, item: PinItem, source: WindowLayout): boolean {
    if (this.closed.has(windowId)) return false;
    const l = this.layoutOf(windowId);
    if (l.incognito !== source.incognito) return false;
    const next = insertItems(l, [item], { zone: 'pinned', folderId: null, index: l.pinned.length });
    if (next === l) return false;
    this.layouts.set(l.id, next);
    if (!this.automatic.has(source.id)) this.automatic.delete(l.id);
    return true;
  }

  /**
   * Our own moves arrive back as tab events in later flushes, partly applied. While any
   * are outstanding the window is reconciled with `inFlight`, so those intermediate
   * orders are not mistaken for the user dragging in Chrome's strip.
   */
  private issueMoves(windowId: number, moves: readonly SingleMove[]): void {
    this.inFlight.set(windowId, (this.inFlight.get(windowId) ?? 0) + 1);
    void (async () => {
      // Recorded first, so a worker that dies mid-batch knows on wake not to adopt.
      await this.writeMoving();
      for (const m of moves) {
        try {
          await this.deps.tabsApi.move(m.tabId, { index: m.index });
        } catch (err) {
          // The tab may have closed or be mid-drag; the retry below re-plans.
          console.debug('[vc] pin move failed', err);
        }
      }
      const entry: Settled = {
        windowId,
        seq: this.seq,
        timer: setTimeout(() => void this.exclusive(() => this.retry(entry)), SETTLE_TIMEOUT_MS),
      };
      this.settled.push(entry);
    })();
  }

  /**
   * No flush saw the batch (failed moves produce no events). Re-plan with the guard still
   * on; after MAX_MOVE_RETRIES the batch is dropped and the layout keeps its order.
   */
  private retry(entry: Settled): void {
    if (!this.settled.includes(entry)) return;
    const w = entry.windowId;
    const n = (this.retries.get(w) ?? 0) + 1;
    if (n > MAX_MOVE_RETRIES) {
      this.retries.delete(w);
      const pinned = this.deps.store.snapshot(w).tabs.filter((t) => t.pinned);
      this.stale.set(
        w,
        pinned.map((t) => t.id),
      );
      this.release(entry);
      return;
    }
    this.retries.set(w, n);
    this.release(entry);
    this.publish(this.pass([w], 0, w));
  }

  /** Releases move batches that settled before this flush was called. */
  private ackSettled(windowId: number, seq: number): void {
    for (const e of this.settled.filter((x) => x.windowId === windowId && x.seq < seq)) {
      this.release(e);
    }
  }

  private release(entry: Settled): boolean {
    const i = this.settled.indexOf(entry);
    if (i < 0) return false;
    this.settled.splice(i, 1);
    clearTimeout(entry.timer);
    const n = (this.inFlight.get(entry.windowId) ?? 1) - 1;
    if (n > 0) this.inFlight.set(entry.windowId, n);
    else {
      this.inFlight.delete(entry.windowId);
      void this.writeMoving();
    }
    return true;
  }

  /** Mirrors the windows with moves outstanding into storage.session (see MOVING_KEY). */
  private writeMoving(): Promise<unknown> {
    const list = [...new Set([...this.inFlight.keys(), ...this.resume])].sort((a, b) => a - b);
    const json = JSON.stringify(list);
    if (this.noPersist || json === this.lastMoving) return this.writes;
    this.lastMoving = json;
    this.writes = this.writes
      .then(() => this.deps.storage.session.set({ [MOVING_KEY]: list }))
      .catch((err: unknown) => console.warn('[vc] saving move marker failed', err));
    return this.writes;
  }

  // --- Setups ----------------------------------------------------------------------------

  /** Incognito and empty layouts are dropped; anything else stays as a setup, all dormant. */
  private unbind(windowId: number, notify: boolean): void {
    const id = this.bindings.get(windowId);
    if (id === undefined) return;
    this.bindings.delete(windowId);
    this.deferredReorders.delete(windowId);
    this.placements.delete(windowId);
    const l = this.layouts.get(id);
    if (!l) return;
    this.markDirty(l.incognito);
    if (l.incognito || isEmptyLayout(l)) {
      this.layouts.delete(id);
      this.automatic.delete(id);
      this.reserved.delete(id);
      return;
    }
    this.admitDormant(id, notify ? windowId : null);
  }

  private hasSetupRoom(adding = 1, except?: string): boolean {
    const bound = new Set(this.bindings.values());
    let used = this.reserved.size;
    for (const l of this.layouts.values()) {
      if (
        l.id !== except &&
        !l.incognito &&
        !isEmptyLayout(l) &&
        !bound.has(l.id) &&
        !this.recovered.has(l.id) &&
        !this.displaced.has(l.id)
      )
        used++;
    }
    return used + adding <= MAX_SETUPS;
  }

  private reserveSetup(l: WindowLayout, windowId: number): boolean {
    if (l.incognito || !this.automatic.has(l.id)) return true;
    if (!this.hasSetupRoom()) {
      this.deps.notice(windowId, SETUPS_FULL);
      return false;
    }
    this.automatic.delete(l.id);
    this.reserved.add(l.id);
    return true;
  }

  showCapacityNotice(windowId: number): void {
    if (
      this.capacityNotice &&
      this.incognitoOf(windowId) === false &&
      this.deps.notice(windowId, SETUP_NOT_SAVED)
    ) {
      this.capacityNotice = false;
      this.markDirty(false);
    }
  }

  private admitDormant(id: string, closing: number | null = null): void {
    const l = this.layouts.get(id);
    const automatic = this.automatic.delete(id);
    const reserved = this.reserved.delete(id);
    if (!l) return;
    if (!reserved && !this.hasSetupRoom(1, id)) {
      if (automatic) {
        this.layouts.delete(id);
        this.lateCandidates.delete(id);
        // Only a normal window can receive feedback about a normal setup.
        const open = this.deps
          .windows()
          .filter((w) => !w.incognito && w.id !== closing && !this.closed.has(w.id));
        open.sort((a, b) => Number(b.focused) - Number(a.focused));
        this.capacityNotice = !open.some((w) => this.deps.notice(w.id, SETUP_NOT_SAVED));
        return;
      }
      this.recovered.add(id);
    }
    this.layouts.set(
      id,
      withTabIds(l, () => null),
    );
  }

  // --- Output ----------------------------------------------------------------------------

  private publish(changed: ReadonlySet<number>): void {
    for (const w of changed) {
      const l = this.boundLayout(w);
      if (!l) continue;
      this.markDirty(l.incognito);
      this.deps.broadcast(w, { type: 'layout', windowId: w, layout: l });
    }
  }

  private publishSetups(): void {
    const setups = this.setups();
    const json = JSON.stringify(setups);
    if (json === this.lastSetups) return;
    this.lastSetups = json;
    this.deps.broadcast(null, { type: 'setups', setups });
  }

  /**
   * Writes at most once per 250 ms window. The timer is not pushed back by later
   * changes, so a steady stream of tab events still gets saved.
   */
  private markDirty(incognito: boolean): void {
    // Incognito layouts are never published; their changes don't concern sync.
    if (!incognito) this.deps.onChange?.();
    if (this.noPersist) return;
    if (incognito) this.dirty.session = true;
    else this.dirty.local = true;
    if (this.persistTimer === null) {
      this.persistTimer = setTimeout(() => this.persist(), PERSIST_DELAY_MS);
    }
  }

  /** Queued like src/background/sessions.ts `mutate`, so two writes never land out of order. */
  private persist(): void {
    this.persistTimer = null;
    const { local, session } = this.dirty;
    this.dirty = { local: false, session: false };
    const alive = this.aliveDue;
    this.aliveDue = false;
    const late = this.lateDirty
      ? {
          until: this.lateUntil,
          candidates: [...this.lateCandidates],
          matched: [...this.restartMatched],
          waiting: [...this.lateWaiting],
          order: [...this.restoreOrder],
        }
      : null;
    this.lateDirty = false;
    const data = { local: this.storeFor(false), session: this.storeFor(true) };
    this.writes = this.writes
      .then(async () => {
        if (local) await this.deps.storage.local.set({ [LAYOUTS_KEY]: data.local });
        // After the local write, so a wake never trusts bindings that weren't saved.
        if (session || alive || late) {
          await this.deps.storage.session.set({
            [INCOGNITO_LAYOUTS_KEY]: data.session,
            ...(alive ? { [ALIVE_KEY]: true } : {}),
            ...(late ? { [LATE_KEY]: late } : {}),
          });
        }
      })
      .catch((err: unknown) => console.warn('[vc] saving layouts failed', err));
  }

  /**
   * Incognito layouts and their bindings never reach storage.local. A layout still marked
   * normal whose window holds incognito tabs is held back too, until a pass relabels it.
   */
  private storeFor(incognito: boolean): CurrentLayoutStore {
    const held = new Set<string>();
    for (const [w, id] of this.bindings) {
      if (this.deps.store.snapshot(w).tabs.some((t) => t.incognito)) held.add(id);
    }
    const layouts = [...this.layouts.values()].filter(
      (l) => l.incognito === incognito && (incognito || !held.has(l.id)) && !isEmptyLayout(l),
    );
    const ids = new Set(layouts.map((l) => l.id));
    const bindings = [...this.bindings]
      .filter(([, layoutId]) => ids.has(layoutId))
      .map(([windowId, layoutId]) => ({ windowId, layoutId }));
    const bound = new Set(bindings.map((b) => b.layoutId));
    return {
      v: 2,
      layouts,
      bindings,
      recovered: [...this.recovered].filter((id) => !incognito && ids.has(id) && !bound.has(id)),
      automatic: [...this.automatic].filter((id) => !incognito && bound.has(id)),
      reserved: [...this.reserved].filter((id) => !incognito && bound.has(id)),
      ...(!incognito && this.capacityNotice ? { capacityNotice: true } : {}),
    };
  }
}

function unresolved(tab: TabInfo): boolean {
  return !tab.url || (tab.url === 'about:blank' && (tab.loading || tab.discarded));
}

function restoreSignature(window: MatchWindow): string {
  return JSON.stringify([window.urls, window.pinned.map(({ id, url }) => [id, url])]);
}

function withTabIds(l: WindowLayout, f: (i: PinItem) => number | null): WindowLayout {
  const out = structuredClone(l);
  for (const i of flattenItems(out)) i.tabId = f(i);
  return out;
}

function countFolders(nodes: readonly PinNode[]): number {
  let n = 0;
  for (const x of nodes) if (x.kind === 'folder') n += 1 + countFolders(x.children);
  return n;
}

function setupName(l: WindowLayout): string {
  return l.name ?? (flattenItems(l)[0]?.title || 'Untitled setup');
}
