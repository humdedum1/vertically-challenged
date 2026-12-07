/**
 * Owns every window's layout; the worker's single writer. Tab flushes, panel edits and
 * window events all run through one queue here, which reconciles the affected windows
 * against the TabStore, persists the result and pushes it to the panels.
 */
import type { Browser } from 'wxt/browser';
import {
  emptyLayout,
  type FolderIcon,
  findNode,
  flattenItems,
  INCOGNITO_LAYOUTS_KEY,
  isEmptyLayout,
  isLayoutUrl,
  LAYOUTS_KEY,
  type LayoutStore,
  lookOf,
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
import { isPrivateSession } from '../../shared/relay';
import { isPortableWindow, type SyncWorkspace, savedFromLayout } from '../../shared/sync';
import type { TabInfo, WindowInfo } from '../../shared/types';
import type { SingleMove } from '../move-plan';
import type { TabStore } from '../tab-store';
import { isMissingTabError } from '../tab-tools';
import { type Match, type MatchWindow, matchLayouts, type PinnedTabLite, pair } from './match';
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
  /** Firefox restores a window's extension-owned session value with the window. */
  windowIdentity?: {
    get(windowId: number): Promise<unknown>;
    set(windowId: number, value: string): Promise<void>;
  };
  /** Chromium has no window session values. The panel can restore a selected session ID. */
  recentlyClosed?: () => Promise<Browser.sessions.Session[]>;
  liveWindows?: () => Promise<readonly ClosePeer[]>;
  broadcast: (windowId: number | null, msg: WorkerMessage) => void;
  notice: (windowId: number, text: string) => void;
  closingWindow?: (tabId: number, windowId: number) => Promise<boolean>;
  /**
   * Whether the browser confirms the window is gone (#61). A window merely missing from
   * the window list may still be restoring. Without this, a missing entry counts as gone.
   */
  windowGone?: (windowId: number) => Promise<boolean>;
  /**
   * Whether the store's snapshot of the window came from a complete read: no tab was
   * dropped and the window is not held after a failed read. Without this, every snapshot
   * counts as complete.
   */
  storeComplete?: (windowId: number) => boolean;
  /** Returns the pending batch that will perform this read, when supported. */
  requestResync?: (windowId: number, coherent?: true) => object;
  orderBeforeEvent?: (windowId: number) => readonly number[] | undefined;
  /** Clock for the late-restore grace period; Date.now unless a test injects one. */
  now?: () => number;
  /** A normal (non-incognito) layout or setup changed; sync publishes from these. */
  onChange?: () => void;
}

/**
 * storage.session survives worker suspension but not a browser restart (or an extension
 * reload), so its absence tells a cold start, where every id changed, from a wake.
 */
export const ALIVE_KEY = 'vc:alive';
/**
 * Windows with our own moves outstanding. A worker that wakes mid-reorder would otherwise
 * read Chrome's half-moved order as a user drag and adopt it.
 */
export const MOVING_KEY = 'vc:moving';
/**
 * The late-restore grace period (see LATE_RESTORE_MS), so a worker that is suspended and
 * woken during it carries on matching late windows. Holds layout and window ids only.
 */
export const LATE_KEY = 'vc:late';
const CLOSED_KEY = 'vc:closed-windows';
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

interface CloseEvidence {
  contents: string;
  owners: (string | null)[];
}

interface ClosedWindow {
  windowId: number;
  sessionId?: string;
  evidence?: CloseEvidence;
}

type CloseSnapshot = (windowId: number) => readonly TabInfo[] | null | undefined;
type CloseTab = Pick<Browser.tabs.Tab, 'url' | 'pinned' | 'incognito'>;
type ClosePeer = Pick<Browser.windows.Window, 'id' | 'incognito'> & {
  tabs?: readonly CloseTab[];
};

function readCloseEvidence(raw: unknown): CloseEvidence | undefined {
  if (!raw || typeof raw !== 'object') return;
  const { contents, owners } = raw as Partial<CloseEvidence>;
  if (
    typeof contents === 'string' &&
    contents.length <= 32_768 &&
    Array.isArray(owners) &&
    owners.length <= MAX_ITEMS &&
    owners.every((id) => id === null || typeof id === 'string')
  )
    return { contents, owners };
}

function windowIdentity(windowId: number, layoutId: string): string {
  return `${windowId}:${layoutId}`;
}

/** Exact ordered contents, including ordinary tabs and duplicate URLs. */
function windowContents(tabs: readonly CloseTab[]) {
  if (
    !tabs.length ||
    tabs.length > MAX_ITEMS ||
    tabs.some((t) => !t.url || t.incognito !== false || typeof t.pinned !== 'boolean')
  )
    return null;
  const contents = JSON.stringify(tabs.map((t) => [t.url, t.pinned]));
  // shortcut: bound evidence size in session storage, use a hash if larger windows need attribution.
  return contents.length <= 32_768 ? contents : null;
}

/** Missing URLs only veto when the rest of the peer could still match. */
function couldMatch(tabs: readonly CloseTab[] | null | undefined, target: readonly CloseTab[]) {
  return (
    !tabs ||
    (tabs.length === target.length &&
      target.every((t, i) => {
        const peer = tabs[i];
        return (
          peer?.incognito === false && peer.pinned === t.pinned && (!peer.url || peer.url === t.url)
        );
      }))
  );
}

/** The browser's tab position carries the exact source item's ownership. */
function captureClose(layout: WindowLayout, tabs: readonly TabInfo[]): CloseEvidence | null {
  const contents = windowContents(tabs);
  if (!contents || new Set(tabs.map((t) => t.id)).size !== tabs.length) return null;
  const byTab = new Map<number, string | null>();
  for (const { id, tabId } of flattenItems(layout)) {
    if (tabId !== null) byTab.set(tabId, byTab.has(tabId) ? null : id);
  }
  return { contents, owners: tabs.map((t) => (t.pinned ? (byTab.get(t.id) ?? null) : null)) };
}

function closedSessionWindows(sessions: readonly Browser.sessions.Session[]) {
  return sessions.flatMap((entry) => {
    const { window, lastModified } = entry;
    return window?.sessionId &&
      !isPrivateSession(entry) &&
      (window.type === undefined || window.type === 'normal')
      ? [{ sessionId: window.sessionId, lastModified, tabs: window.tabs ?? [] }]
      : [];
  });
}

interface Settled {
  windowId: number;
  /** Only an afterFlush called after this point has seen the moves' events. */
  seq: number;
  timer: ReturnType<typeof setTimeout>;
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
  /** The source tab's pending panel destination, restored only onto a verified rebind. */
  placement?: PinIdentity;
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
  /** Window ids are never reused, so a late flush for a closed window must not revive it. */
  private readonly closed = new Set<number>();
  private readonly closingPins = new Map<number, ClosingPin>();
  private readonly deferredWindowRemovals = new Map<number, () => Promise<void>>();
  /** Batches of our own Chrome moves per window that haven't been observed yet. */
  private readonly inFlight = new Map<number, number>();
  /** Whether the store's view of a window has no tab events queued behind it (last flush). */
  private readFresh: (windowId: number) => boolean = () => true;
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
  private readonly lateWaiting = new Map<number, { since: number; signature: string }>();
  /** Late windows already matched (or found unmatched); they are reconciled normally. */
  private readonly lateDone = new Set<number>();
  private lateTimer: ReturnType<typeof setTimeout> | null = null;
  /** The grace period changed and LATE_KEY needs writing. */
  private lateDirty = false;
  /** One exact close record per dormant setup. */
  private readonly recentlyClosed = new Map<string, ClosedWindow>();
  private readonly reopened = new Map<number, number>();
  private readonly reopenTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly closeContents = new Map<number, CloseEvidence & { layoutId: string }>();
  private readonly closingTabs = new Map<number, readonly TabInfo[] | null>();
  private readonly stamped = new Map<number, string>();
  private seenSessions: Set<string> | null = null;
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
      session.get(CLOSED_KEY),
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
    const [l = {}, s = {}, a = {}, mv = {}, lt = {}, cw = {}] = raw;
    const saved = parseLayoutStore(l[LAYOUTS_KEY]);
    const priv = parseLayoutStore(s[INCOGNITO_LAYOUTS_KEY]);
    // Each area only ever holds its own kind; anything else is ignored.
    for (const x of saved.layouts) if (!x.incognito) this.layouts.set(x.id, x);
    for (const x of priv.layouts) if (x.incognito) this.layouts.set(x.id, x);

    if (a[ALIVE_KEY] === true) {
      const taken = new Set<string>();
      for (const b of [...saved.bindings, ...priv.bindings]) {
        // A layout bound to two windows would have reconcile hand items back and forth.
        if (
          this.layouts.has(b.layoutId) &&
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
        for (const w of [...this.bindings.keys()]) {
          // The close that woke us still needs its binding when its queued handler runs.
          if (live.has(w) || this.closed.has(w)) continue;
          // Unconfirmed: the window keeps its layout and binding until it shows up or closes.
          const gone = !this.deps.windowGone || (await this.deps.windowGone(w));
          // The close can also arrive while the browser is being asked.
          if (gone && !this.closed.has(w)) this.unbind(w, false);
        }
      }
      const moving = mv[MOVING_KEY];
      if (Array.isArray(moving)) {
        for (const w of moving)
          if (typeof w === 'number' && this.bindings.has(w)) this.resume.add(w);
      }
      this.lastMoving = JSON.stringify(Array.isArray(moving) ? moving : []);
      this.resumeLate(lt[LATE_KEY]);
      this.resumeClosed(cw[CLOSED_KEY]);
    } else {
      // Updates clear storage.session too; live tab IDs can still identify their windows.
      for (const b of saved.bindings) {
        const x = this.layouts.get(b.layoutId);
        if (!x || this.bindings.has(b.windowId) || [...this.bindings.values()].includes(x.id))
          continue;
        const items = flattenItems(x);
        const tabs = this.deps.store.snapshot(b.windowId).tabs;
        if (
          !tabs.some(
            (t) =>
              t.pinned &&
              t.incognito === x.incognito &&
              items.some((i) => i.tabId === t.id && (i.lastUrl === t.url || i.homeUrl === t.url)),
          )
        )
          continue;
        this.bindMatch(b.windowId, {
          layoutId: x.id,
          bind: new Map(
            items.flatMap((i) =>
              i.tabId !== null && tabs.some((t) => t.id === i.tabId)
                ? [[i.id, i.tabId] as const]
                : [],
            ),
          ),
        });
      }
      const bound = new Set(this.bindings.values());
      for (const [id, x] of this.layouts) {
        // An empty layout no window claimed would only show up as an "Untitled setup".
        if (x.incognito || (!bound.has(id) && isEmptyLayout(x))) this.layouts.delete(id);
        else if (!bound.has(id))
          this.layouts.set(
            id,
            withTabIds(x, () => null),
          );
      }
      this.pendingMatch = true;
      this.tryMatch();
    }
    if (this.deps.recentlyClosed) {
      const entries = await this.deps.recentlyClosed().catch(() => null);
      if (entries) {
        const listed = new Set(closedSessionWindows(entries).map((w) => w.sessionId));
        this.pruneClosed(listed);
        // Keep the previous baseline for a removal event that woke the worker.
        if (this.seenSessions === null) {
          this.seenSessions = listed;
          this.markDirty(true);
        }
      }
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
    const now = this.now();
    this.lateUntil = now + LATE_RESTORE_MS;
    const open = windows.filter((w) => {
      if (this.hasReplacingTabs(this.deps.store.snapshot(w.id).tabs)) return false;
      const id = this.bindings.get(w.id);
      const l = id === undefined ? undefined : this.layouts.get(id);
      return !l || isEmptyLayout(l);
    });
    const bound = new Set(this.bindings.values());
    const matches = matchLayouts(
      [...this.layouts.values()].filter((x) => !bound.has(x.id)),
      open.map((w) => ({
        windowId: w.id,
        incognito: w.incognito,
        urls: this.deps.store.snapshot(w.id).tabs.map((t) => t.url),
        pinned: this.deps.store
          .snapshot(w.id)
          .tabs.filter((t) => t.pinned)
          .map((t) => ({ id: t.id, url: t.url, title: t.title })),
      })),
    );
    for (const [windowId, m] of matches) this.bindMatch(windowId, m);
    // Bound layouts were exempt from the stored cap; unmatched ones are setups now, but a
    // window still restoring may claim one, so the cap waits for late matching (#61).
    setTimeout(
      () => void this.exclusive(() => this.inLateRestore() || this.publishSetups()),
      LATE_RESTORE_MS,
    );
    for (const l of this.layouts.values()) {
      if (this.setupLayout(l.id)) this.lateCandidates.add(l.id);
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
   * Named layouts and layouts with an appearance are matched the same way, so the window gets
   * its name and appearance back. Layouts with none of these stay setups: they would change
   * nothing in the window. Named windows are never replaced, and a window keeps its own
   * appearance: a layout whose appearance differs from it stays a setup.
   */
  private rebindRestored(restored: readonly WindowLayout[]): void {
    const structured = restored.filter(
      (l) =>
        Object.keys(lookOf(l)).length > 0 ||
        l.essentials.length > 0 ||
        l.pinned.some((n) => n.kind === 'folder'),
    );
    if (!structured.length) return;
    const heldLayouts = new Map<string, Set<number>>();
    // As in the retry, a snapshot missing a tab can't prove the window lacks a tie (#64).
    const matches = this.matchImported(
      structured,
      (w) =>
        this.deps.storeComplete?.(w) === false ? undefined : this.deps.store.snapshot(w).tabs,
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
      // A held layout can also block an unheld one it ties with elsewhere, so every
      // unmatched layout of this import waits for the holds and retries with them.
      const allHolds = new Set([...heldLayouts.values()].flatMap((h) => [...h]));
      const matched = new Set([...matches.values()].map((m) => m.layoutId));
      for (const layout of structured) {
        const holds = heldLayouts.get(layout.id) ?? (matched.has(layout.id) ? undefined : allHolds);
        if (holds) this.deferredRestores.add({ bindings, layout, layouts: structured, holds });
      }
    }
    for (const [windowId, m] of matches)
      if (this.looksClash(windowId, m)) matches.delete(windowId);
      else this.bindMatch(windowId, m);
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
      if (pinned.some((t) => !t.url || seenPins.has(t.id))) return new Map();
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
      windows.push({ windowId: id, incognito: false, pinned, held });
      if (previous.size) {
        const otherPins = pinned.filter((t) => {
          const chain = this.replacements.get(t.id);
          return !chain || !previous.has(chain);
        });
        windows.push({
          windowId: id,
          incognito: false,
          pinned: [...otherPins, ...previous.values()],
          held,
        });
      }
    }
    return matchLayouts(layouts, windows, true, onHeldCandidate);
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
      if (bound.includes(w) || !this.setupLayout(m.layoutId) || this.looksClash(w, m)) continue;
      this.bindMatch(w, m);
      bound.push(w);
    }
    return bound;
  }

  /** True when the window's own appearance sets a field the matched layout sets differently. */
  private looksClash(windowId: number, m: Match): boolean {
    const own = this.boundLayout(windowId);
    const x = this.layouts.get(m.layoutId);
    if (!own || !x) return false;
    return (['themeId', 'icon', 'density', 'accent'] as const).some(
      (k) => own[k] !== undefined && x[k] !== undefined && own[k] !== x[k],
    );
  }

  /**
   * Binds a matched layout to the window, replacing the placeholder it had. The window keeps
   * the appearance the placeholder set.
   */
  private bindMatch(windowId: number, m: Match, reopenUntil?: number): void {
    const x = this.layouts.get(m.layoutId);
    if (!x) return;
    const placeholder = this.bindings.get(windowId);
    const own = placeholder === undefined ? undefined : this.layouts.get(placeholder);
    if (placeholder !== undefined) {
      this.markDirty(own?.incognito ?? true);
      this.layouts.delete(placeholder);
    }
    this.layouts.set(
      x.id,
      withTabIds(withLook(x, own && lookOf(own)), (i) => m.bind.get(i.id) ?? null),
    );
    this.bindings.set(windowId, x.id);
    this.lateCandidates.delete(x.id);
    if (reopenUntil === undefined) this.restartMatched.add(windowId);
    else this.reopened.set(windowId, reopenUntil);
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

  /** A window as matchLayouts sees it. */
  private lateWindow(windowId: number, tabs: readonly TabInfo[]) {
    return {
      windowId,
      incognito: this.incognitoOf(windowId) ?? true,
      urls: tabs.map((t) => t.url),
      pinned: tabs.filter((t) => t.pinned).map((t) => ({ id: t.id, url: t.url, title: t.title })),
    };
  }

  private inLateRestore(): boolean {
    if (this.lateUntil === 0) return false;
    if (this.now() < this.lateUntil) return true;
    this.lateUntil = 0;
    this.lateCandidates.clear();
    this.restartMatched.clear();
    this.lateDone.clear();
    this.evictSetups(null);
    // Windows still waiting stay queued: resolveLate reconciles them without matching.
    this.lateDirty = true;
    this.markDirty(true);
    return false;
  }

  /** Picks up a grace period saved by the previous worker, if it hasn't ended. */
  private resumeLate(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) return;
    const { until, candidates, matched, startup } = raw as Record<string, unknown>;
    if (typeof until !== 'number' || until <= this.now()) return;
    this.lateUntil = until;
    // Older markers may mix startup candidates with recently closed windows.
    if (startup === true && Array.isArray(candidates)) {
      for (const id of candidates)
        if (typeof id === 'string' && this.setupLayout(id)) this.lateCandidates.add(id);
    }
    if (Array.isArray(matched)) {
      for (const w of matched)
        if (typeof w === 'number' && this.bindings.has(w)) this.restartMatched.add(w);
    }
  }

  /**
   * A window that shows tabs during the grace period while it has no layout of
   * its own (unbound, or an empty placeholder) may be a late restore. Not when our own
   * command is pinning its tabs: that is the user, not Chrome restoring.
   */
  private lateEligible(windowId: number, tabs: readonly TabInfo[]): boolean {
    if (this.lateDone.has(windowId) || this.lateCandidates.size === 0) return false;
    const l = this.boundLayout(windowId);
    if (l && !isEmptyLayout(l)) return false;
    const pinned = tabs.filter((t) => t.pinned);
    const namedCandidates = [...this.lateCandidates].some(
      (id) => this.layouts.get(id)?.tabUrls?.length,
    );
    return (
      (pinned.length > 0 || (namedCandidates && tabs.length > 0)) &&
      !pinned.some((t) => this.pending.has(t.id))
    );
  }

  /**
   * Holds the window until its tabs stop changing (see LATE_SETTLE_MS). Returns
   * false once it has waited long enough; the caller then matches right away.
   */
  private holdLate(windowId: number, tabs: readonly TabInfo[]): boolean {
    const now = this.now();
    const signature = JSON.stringify(tabs.map((t) => [t.id, t.url]));
    const w = this.lateWaiting.get(windowId);
    if (w && now - w.since >= LATE_SETTLE_MAX_MS) return false;
    if (!w || w.signature !== signature) {
      this.lateWaiting.set(windowId, { since: w?.since ?? now, signature });
      if (this.lateTimer !== null) clearTimeout(this.lateTimer);
      this.lateTimer = setTimeout(() => {
        this.lateTimer = null;
        void this.exclusive(() => this.resolveLate());
      }, LATE_SETTLE_MS);
    }
    return true;
  }

  /** Matches every waiting late window at once, so the best pairs win, not the first. */
  private resolveLate(): void {
    const ids = [...this.lateWaiting.keys()].filter((w) => !this.closed.has(w));
    this.lateWaiting.clear();
    if (ids.length === 0) return;
    if (this.inLateRestore()) {
      const windows = ids.flatMap((windowId) => {
        const tabs = this.deps.store.snapshot(windowId).tabs;
        const l = this.boundLayout(windowId);
        if ((l && !isEmptyLayout(l)) || tabs.length === 0 || this.hasReplacingTabs(tabs)) return [];
        return [this.lateWindow(windowId, tabs)];
      });
      const matches = matchLayouts(this.lateCandidateLayouts(), windows);
      // Only a match is final: restored tabs can show about:blank until their URL arrives, so
      // an unmatched window is tried again when its tabs change, until the grace period ends.
      for (const windowId of matches.keys()) this.lateDone.add(windowId);
      for (const [windowId, m] of matches) this.bindMatch(windowId, m);
      if (matches.size > 0) this.publishSetups();
    }
    this.publish(this.pass(ids, 0, null));
  }

  /** resolveLate for one window that has waited LATE_SETTLE_MAX_MS. */
  private matchOneLate(windowId: number, tabs: readonly TabInfo[]): boolean {
    if (this.hasReplacingTabs(tabs)) return false;
    const m = matchLayouts(this.lateCandidateLayouts(), [this.lateWindow(windowId, tabs)]).get(
      windowId,
    );
    if (!m) return false;
    this.bindMatch(windowId, m);
    this.publishSetups();
    return true;
  }

  /**
   * During the grace period, a restart-matched window's newly arriving pinned tabs are
   * paired with its dormant items (exact URL, then origin) before rule 2 could adopt them
   * as duplicates next to those dormant tiles.
   */
  private pairDormant(windowId: number, tabs: readonly TabInfo[], deferBlank = false): boolean {
    const l = this.boundLayout(windowId);
    if (!l) return false;
    const items = flattenItems(l);
    const known = new Set(items.map((i) => i.tabId));
    const fresh = tabs.filter(
      (t) =>
        t.pinned &&
        !known.has(t.id) &&
        !this.pending.has(t.id) &&
        !this.replacements.has(t.id) &&
        !(deferBlank && t.url === 'about:blank'),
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
    this.markDirty(l.incognito);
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

  /** Layouts no window is bound to, most recently used first. Incognito and empty ones never qualify. */
  setups(): SetupSummary[] {
    const bound = new Set(this.bindings.values());
    return [...this.layouts.values()]
      .filter((l) => !l.incognito && !bound.has(l.id) && !isEmptyLayout(l))
      .sort((a, b) => b.lastUsed - a.lastUsed)
      .map((l) => ({
        id: l.id,
        name: setupName(l),
        essentials: l.essentials.map((i) => ({ url: i.homeUrl, title: i.title })),
        itemCount: flattenItems(l).length,
        folderCount: countFolders(l.pinned),
        lastUsed: l.lastUsed,
      }));
  }

  /**
   * What this device publishes for its other machines: each open normal window's layout
   * (in window order), then the saved setups, most recently used first. Empty layouts and
   * anything incognito are left out.
   */
  syncWorkspaces(): SyncWorkspace[] {
    const out: SyncWorkspace[] = [];
    for (const w of this.deps.windows()) {
      if (w.incognito) continue;
      const l = this.layoutOf(w.id);
      const snapshot = this.deps.store.snapshot(w.id);
      if (!l || l.incognito || snapshot.tabs.some((t) => t.incognito)) continue;
      const window = savedFromLayout(l, snapshot.tabs, snapshot.groups);
      if (!isPortableWindow(window)) continue;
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
      const window = l && savedFromLayout(l);
      if (!l || !window || !isPortableWindow(window)) continue;
      out.push({ id: l.id, name: s.name, kind: 'setup', lastUsed: l.lastUsed, window });
    }
    return out;
  }

  /**
   * Layouts whose window may still appear, so sync keeps their last published entry (#61):
   * a layout a restoring window can still claim during the late-restore grace, and a bound
   * layout whose window is missing from the window list without a confirmed close.
   */
  heldWorkspaces(): Set<string> {
    const held = new Set<string>();
    if (this.lateUntil !== 0 && this.now() < this.lateUntil)
      for (const id of this.lateCandidates) held.add(id);
    const listed = new Set(this.deps.windows().map((w) => w.id));
    for (const [w, id] of this.bindings) if (!listed.has(w) && !this.closed.has(w)) held.add(id);
    for (const id of held) if (this.layouts.get(id)?.incognito !== false) held.delete(id);
    return held;
  }

  /**
   * Adds a layout (another device's workspace) as a saved setup here and returns its id,
   * so it can be opened or applied like any setup. The setup cap applies as usual.
   */
  importSetup(layout: WindowLayout): Promise<string | null> {
    return this.exclusive(() => {
      if (layout.incognito || isEmptyLayout(layout) || this.layouts.has(layout.id)) return null;
      this.layouts.set(layout.id, { ...withTabIds(layout, () => null), lastUsed: Date.now() });
      this.evictSetups(null);
      this.markDirty(false);
      this.publishSetups();
      return this.layouts.has(layout.id) ? layout.id : null;
    });
  }

  backupLayouts(): Promise<WindowLayout[]> {
    return this.exclusive(() => parseBackupLayouts(this.storeFor(false).layouts));
  }

  /** Add portable layouts as dormant setups; never evict existing user data. */
  restoreBackupLayouts(raw: unknown): Promise<number> {
    return this.exclusive(async () => {
      const layouts = parseBackupLayouts(raw);
      if (this.setups().length + layouts.length > MAX_SETUPS)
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
    complete: (windowId: number) => boolean = () => true,
    ordered: (windowId: number) => boolean = complete,
  ): Promise<void> {
    const ids = [...new Set(windowIds)];
    const seq = ++this.seq;
    const now = this.now();
    for (const [id, until] of this.queryPins) if (until <= now) this.queryPins.delete(id);
    for (const map of [this.lostPins, this.queryAdoptions])
      for (const [id, row] of map) if (row.until <= now) map.delete(id);
    // Earlier queued commands can see the updated store before this pass runs.
    for (const id of queryOnly) this.queryPins.set(id, now + REPLACEMENT_TIMEOUT_MS);
    return this.exclusive(async () => {
      this.readFresh = current;
      const matched = await this.matchReopenedWindows(ids);
      const verified = this.verifyReplacements(reads, current);
      // A read that dropped a tab can't prove the window lacks a tie; the setup stays manual.
      const rebound = this.retryRestored(readBatch, (w) =>
        current(w) && complete(w) ? reads.get(w) : undefined,
      );
      if (verified.size || reads.size) this.scheduleRestoreRetries();
      const read = readBatch && {
        batch: readBatch,
        // Only a whole, gap-free read can confirm and retire a pending placement.
        current: (w: number) => current(w) && reads.has(w) && ordered(w),
      };
      const changed = this.pass([...ids, ...rebound], seq, null, undefined, read);
      for (const w of verified) changed.add(w);
      for (const w of [...rebound, ...matched]) changed.add(w);
      this.publish(changed);
      if (rebound.length || matched.length) this.publishSetups();
      for (const id of ids) if (!changed.has(id)) this.trackReopenWindow(id);
    });
  }

  onReplaced(added: number, removed: number) {
    let placed: PinIdentity | undefined;
    for (const [windowId, placement] of this.placements) {
      const row = placement.rows.get(removed);
      if (row)
        placed = {
          windowId,
          incognito: placement.incognito,
          layoutId: placement.layoutId,
          itemId: row.itemId,
        };
      this.dropPlacement(windowId, removed);
    }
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
    if (placed && !after && chain.ids.length === 0) chain.placement = placed;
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
      // Live adoption evidence lasts as long as the chain that may settle it; edits still drop it.
      const adoption = this.queryAdoptions.get(id);
      if (adoption && adoption.until > this.now() && adoption.until < chain.until)
        this.queryAdoptions.set(id, { ...adoption, until: chain.until });
      const queried = this.queryPins.get(id);
      if (queried !== undefined && queried > this.now() && queried < chain.until)
        this.queryPins.set(id, chain.until);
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
    this.restorePlacement(chain, tab, original.id, layout.id);
    return true;
  }

  /**
   * Carries a pending panel destination over to the verified replacement of the same row,
   * layout and scope. Its position is unproven again, so it waits for fresh reads, and any
   * browser move of the tab still counts as the user's drag.
   */
  private restorePlacement(chain: Replacement, tab: TabInfo, itemId: string, layoutId: string) {
    const placed = chain.placement;
    if (!placed || placed.itemId !== itemId || placed.layoutId !== layoutId) return;
    if (!sameScope(placed, tab)) return;
    const pinIndex = this.deps.store.order(tab.windowId).indexOf(tab.id);
    if (pinIndex < 0) return;
    const placement = this.placements.get(tab.windowId) ?? {
      layoutId,
      incognito: tab.incognito,
      rows: new Map(),
    };
    if (placement.layoutId !== layoutId || placement.incognito !== tab.incognito) return;
    placement.rows.set(tab.id, { itemId, pinIndex, readsLeft: 2 });
    this.placements.set(tab.windowId, placement);
  }

  isWindowClosing(windowId: number): boolean {
    return this.closed.has(windowId);
  }

  /** Freeze close evidence before shutdown's tab-removal events change the store. */
  onWindowClosing(windowId: number, snapshot?: CloseSnapshot): void {
    this.placements.delete(windowId);
    if (this.closed.has(windowId)) return;
    this.closed.add(windowId);
    if (!this.deps.recentlyClosed || this.incognitoOf(windowId) === true) return;
    const tabs = snapshot?.(windowId);
    if (tabs !== undefined) this.closingTabs.set(windowId, tabs);
  }

  onWindowRemoved(windowId: number, snapshot?: CloseSnapshot): void {
    this.onWindowClosing(windowId, snapshot);
    const closeSecond = Math.floor(this.now() / 1_000);
    // Take the browser's evidence at removal, before another close or restore can change it.
    const entries =
      this.incognitoOf(windowId) === true
        ? undefined
        : this.deps.recentlyClosed?.().catch(() => null);
    // The panel census and tab store can lag independently, especially on worker wake.
    const peers = entries ? this.deps.liveWindows?.().catch(() => null) : undefined;
    const finish = async () => {
      const layout = this.boundLayout(windowId);
      const frozen = this.closingTabs.get(windowId);
      const cached = this.closeContents.get(windowId);
      let evidence: CloseEvidence | null = null;
      if (layout && !layout.incognito && !isEmptyLayout(layout)) {
        if (frozen) evidence = captureClose(layout, frozen);
        else if (frozen === undefined && cached?.layoutId === layout.id) evidence = cached;
      }
      this.unbind(windowId, true);
      this.closeContents.delete(windowId);
      this.closingTabs.delete(windowId);
      this.stamped.delete(windowId);
      clearTimeout(this.reopenTimers.get(windowId));
      this.reopenTimers.delete(windowId);
      const hadReopened = this.reopened.delete(windowId);
      if (layout && this.lateCandidates.delete(layout.id)) this.lateDirty = true;
      const sessions = await entries;
      const live = await peers;
      const closed = sessions ? closedSessionWindows(sessions) : [];
      const matches = evidence
        ? closed.filter((w) => windowContents(w.tabs) === evidence.contents)
        : [];
      const unseen = closed.filter((w) => this.seenSessions?.has(w.sessionId) === false);
      const match = matches.length === 1 ? matches[0] : undefined;
      const shared =
        match &&
        evidence &&
        (!live ||
          live.some((w) => w.id !== windowId && !w.incognito && couldMatch(w.tabs, match.tabs)) ||
          [...this.closingTabs.values()].some((tabs) => couldMatch(tabs, match.tabs)) ||
          [...this.closeContents].some(
            ([id, cached]) =>
              this.closed.has(id) &&
              !this.closingTabs.has(id) &&
              cached.contents === evidence.contents,
          ));
      const sessionId =
        match &&
        !shared &&
        unseen.length === 1 &&
        unseen[0] === match &&
        Math.abs(match.lastModified - closeSecond) <= 1
          ? match.sessionId
          : undefined;
      if (entries) this.seenSessions = sessions ? new Set(closed.map((w) => w.sessionId)) : null;
      this.pruneClosed(this.seenSessions ?? undefined);
      if (layout && this.setupLayout(layout.id)) {
        if (this.deps.windowIdentity) this.recentlyClosed.set(layout.id, { windowId });
        else if (sessionId && evidence)
          this.recentlyClosed.set(layout.id, {
            windowId,
            sessionId,
            evidence: { contents: evidence.contents, owners: evidence.owners },
          });
      }
      if (entries || this.deps.windowIdentity || hadReopened) this.markDirty(true);
      this.publishSetups();
    };
    void this.exclusive(() => {
      // Settle the requested pin before recording the layout as recently closed.
      if (!this.hasClosingPin(windowId)) return finish();
      this.deferredWindowRemovals.set(windowId, finish);
    });
  }

  /** Receives the browser session ID that the panel actually asked Chromium to restore. */
  restoreRecentlyClosed(
    sessionId: string,
    restore: () => Promise<Browser.sessions.Session>,
  ): Promise<Browser.sessions.Session> {
    // Browser window/tab events queue their flushes behind the API result.
    return this.exclusive(async () => {
      const entries = closedSessionWindows((await this.deps.recentlyClosed?.()) ?? []);
      const listed = new Set(entries.map((w) => w.sessionId));
      this.pruneClosed(listed);
      if (!listed.has(sessionId)) throw new Error('That window is no longer in Recently closed.');

      const candidates = [...this.recentlyClosed].filter(([, c]) => c.sessionId === sessionId);
      const [candidate] = candidates;
      const evidence = candidate?.[1].evidence;
      const matches = evidence
        ? entries.filter((w) => windowContents(w.tabs) === evidence.contents)
        : [];
      const exact = matches.length === 1 && matches[0]?.sessionId === sessionId;
      const restored = await restore();
      // A successful browser restore consumes the entry even if its result cannot be bound.
      for (const [layoutId] of candidates) this.recentlyClosed.delete(layoutId);
      if (candidates.length) this.markDirty(true);
      const w = restored.window;
      if (
        candidates.length !== 1 ||
        !candidate ||
        !evidence ||
        !exact ||
        w?.id === undefined ||
        w.incognito !== false ||
        isPrivateSession(restored) ||
        (w.type !== undefined && w.type !== 'normal') ||
        !w.tabs ||
        windowContents(w.tabs) !== evidence.contents ||
        w.tabs.length !== evidence.owners.length
      )
        return restored;
      const ids = w.tabs.map((t) => t.id);
      if (
        new Set(ids).size !== ids.length ||
        w.tabs.some((t) => t.id === undefined || t.id < 0 || t.windowId !== w.id)
      )
        return restored;
      const owners = evidence.owners.filter((id) => id !== null);
      if (new Set(owners).size !== owners.length) return restored;
      const bind = new Map<string, number>();
      for (const [i, tab] of w.tabs.entries()) {
        const owner = evidence.owners[i];
        if (owner && tab.pinned && tab.id !== undefined) bind.set(owner, tab.id);
      }
      const [layoutId, { windowId: source }] = candidate;
      if (this.bindReopened(w.id, source, layoutId, w.tabs, bind)) {
        // The store may not have these tabs yet; a pass until then must keep the binding.
        for (const tabId of bind.values()) this.expect(tabId, w.id);
        this.publish(new Set([w.id]));
        this.publishSetups();
      }
      return restored;
    });
  }

  private async matchReopenedWindows(ids: readonly number[]): Promise<number[]> {
    this.pruneClosed();
    const api = this.deps.windowIdentity;
    // Chromium's native reopen events do not carry the restored session ID.
    if (!api || this.recentlyClosed.size === 0) return [];
    const matched: number[] = [];
    for (const id of ids) {
      const l = this.boundLayout(id);
      if (this.closed.has(id) || this.incognitoOf(id) !== false || (l && !isEmptyLayout(l)))
        continue;
      const tag = await api.get(id).catch(() => null);
      for (const [layoutId, { windowId: source }] of this.recentlyClosed) {
        if (tag !== windowIdentity(source, layoutId)) continue;
        if (this.bindReopened(id, source, layoutId, this.deps.store.snapshot(id).tabs))
          matched.push(id);
        break;
      }
    }
    return matched;
  }

  private bindReopened(
    windowId: number,
    source: number,
    layoutId: string,
    tabs: readonly { id?: number; url?: string; title?: string; pinned: boolean }[],
    bind?: Map<string, number>,
  ): boolean {
    const layout = this.setupLayout(layoutId);
    const current = this.boundLayout(windowId);
    if (
      !layout ||
      this.closed.has(windowId) ||
      windowId === source ||
      (current && (current.incognito || !isEmptyLayout(current)))
    )
      return false;
    const pinned = tabs.flatMap((t) =>
      t.pinned &&
      t.id !== undefined &&
      t.url &&
      !(this.deps.windowIdentity && t.url === 'about:blank')
        ? [{ id: t.id, url: t.url, title: t.title ?? '' }]
        : [],
    );
    this.recentlyClosed.delete(layoutId);
    this.bindMatch(
      windowId,
      { layoutId: layout.id, bind: bind ?? pair(flattenItems(layout), pinned) },
      this.now() + LATE_RESTORE_MS,
    );
    return true;
  }

  private trackReopenWindow(windowId: number): void {
    if (this.closed.has(windowId)) return;
    const l = this.boundLayout(windowId);
    if (!l || l.incognito || isEmptyLayout(l) || this.incognitoOf(windowId) !== false) {
      if (this.closeContents.delete(windowId)) this.markDirty(true);
      return;
    }
    const api = this.deps.windowIdentity;
    if (api) {
      const tag = windowIdentity(windowId, l.id);
      if (this.stamped.get(windowId) === tag) return;
      this.stamped.set(windowId, tag);
      void api.set(windowId, tag).catch(() => {
        if (this.stamped.get(windowId) === tag) this.stamped.delete(windowId);
      });
    }
    if (!this.deps.recentlyClosed) return;
    const evidence = captureClose(l, this.deps.store.snapshot(windowId).tabs);
    const old = this.closeContents.get(windowId);
    if (
      evidence &&
      (old?.contents !== evidence.contents ||
        old.layoutId !== l.id ||
        old.owners.some((id, i) => id !== evidence.owners[i]))
    ) {
      this.closeContents.set(windowId, { layoutId: l.id, ...evidence });
      this.markDirty(true);
    } else if (!evidence && this.closeContents.delete(windowId)) {
      this.markDirty(true);
    }
  }

  private pruneClosed(listed?: ReadonlySet<string>): void {
    const now = this.now();
    for (const [layoutId, { sessionId }] of this.recentlyClosed) {
      if (!this.setupLayout(layoutId) || (listed && sessionId && !listed.has(sessionId))) {
        this.recentlyClosed.delete(layoutId);
        this.markDirty(true);
      }
    }
    for (const [w, until] of this.reopened) {
      if (until <= now) {
        this.reopened.delete(w);
        this.markDirty(true);
      }
    }
  }

  private resumeClosed(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const { v, candidates, contents, reopened, seen } = raw as Record<string, unknown>;
    if (v !== 1 && v !== 2 && v !== 3) return;
    if (v !== 3) this.markDirty(true);
    if (Array.isArray(seen))
      this.seenSessions = new Set(seen.filter((id) => typeof id === 'string'));
    if (v === 3 && Array.isArray(contents)) {
      for (const record of contents) {
        if (!record || typeof record !== 'object') continue;
        const { windowId, layoutId } = record;
        const evidence = readCloseEvidence(record);
        if (
          typeof windowId === 'number' &&
          typeof layoutId === 'string' &&
          evidence &&
          this.boundLayout(windowId)?.incognito === false &&
          this.bindings.get(windowId) === layoutId
        )
          this.closeContents.set(windowId, { layoutId, ...evidence });
      }
    }
    if (Array.isArray(candidates)) {
      for (const record of candidates) {
        if (!record || typeof record !== 'object') continue;
        const { windowId, layoutId, until, sessionId } = record;
        const evidence = v === 3 ? readCloseEvidence(record.evidence) : undefined;
        if (
          typeof windowId === 'number' &&
          typeof layoutId === 'string' &&
          (v !== 1 || (typeof until === 'number' && Number.isFinite(until))) &&
          this.setupLayout(layoutId)
        ) {
          if (this.deps.windowIdentity && sessionId === undefined)
            this.recentlyClosed.set(layoutId, { windowId });
          else if (
            this.deps.recentlyClosed &&
            typeof sessionId === 'string' &&
            sessionId &&
            evidence
          )
            this.recentlyClosed.set(layoutId, { windowId, sessionId, evidence });
        }
      }
    }
    if (Array.isArray(reopened)) {
      for (const record of reopened) {
        if (!record || typeof record !== 'object') continue;
        const { windowId, until } = record;
        if (
          typeof windowId === 'number' &&
          typeof until === 'number' &&
          Number.isFinite(until) &&
          until > this.now() &&
          this.boundLayout(windowId)?.incognito === false
        )
          this.reopened.set(windowId, until);
      }
    }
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
        await this.exclusive(async () => {
          if (confirmed) this.forgetClosedPin(tabId, pin);
          this.closingPins.delete(tabId);
          for (const [windowId, finish] of this.deferredWindowRemovals) {
            if (this.hasClosingPin(windowId)) continue;
            this.deferredWindowRemovals.delete(windowId);
            await finish();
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

  /** Feeds setup eviction order; throttled because focus flips constantly. */
  onWindowFocused(windowId: number): void {
    if (windowId < 0) return;
    void this.exclusive(() => {
      const l = this.boundLayout(windowId);
      const now = Date.now();
      if (!l || now - l.lastUsed < LAST_USED_THROTTLE_MS) return;
      this.layouts.set(l.id, { ...l, lastUsed: now });
      this.markDirty(l.incognito);
    });
  }

  /** Applies a panel edit, then brings Chrome's pinned block into the edited order. */
  mutate(
    windowId: number,
    fn: (l: WindowLayout) => WindowLayout,
    movedNodeId?: string,
  ): Promise<void> {
    return this.exclusive(() => {
      this.edit(windowId, fn, movedNodeId);
    });
  }

  /** mutate's body, for operations already running inside the queue. */
  private edit(
    windowId: number,
    fn: (l: WindowLayout) => WindowLayout,
    movedNodeId?: string,
  ): void {
    if (this.closed.has(windowId)) return;
    const l = this.layoutOf(windowId);
    const next = fn(l);
    if (next === l) return;
    this.keepEditedPins(l, next, movedNodeId);
    this.layouts.set(l.id, { ...next, id: l.id });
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
  ): Promise<number[] | null> {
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
      if (s && !this.closed.has(windowId)) this.bindLayout(s, windowId);
    });
  }

  /**
   * Binds another device's workspace to a new window. It never becomes a saved setup on the
   * way, so opening one at the setup limit can't evict a setup the user saved.
   */
  openImported(layout: WindowLayout, windowId: number): Promise<void> {
    return this.exclusive(() => {
      if (layout.incognito || isEmptyLayout(layout) || this.layouts.has(layout.id)) return;
      if (!this.closed.has(windowId)) this.bindLayout(layout, windowId);
    });
  }

  private bindLayout(s: WindowLayout, windowId: number): void {
    const current = this.bindings.get(windowId);
    if (current !== undefined) {
      const l = this.layouts.get(current);
      if (l && !isEmptyLayout(l)) return;
      this.layouts.delete(current);
    }
    this.layouts.set(s.id, { ...withTabIds(s, () => null), lastUsed: Date.now() });
    this.bindings.set(windowId, s.id);
    this.markDirty(false);
    const changed = this.pass([windowId], 0, windowId);
    changed.add(windowId);
    this.publish(changed);
    this.publishSetups();
  }

  /**
   * "Apply to this window": the setup is appended (see appendLayout), then deleted.
   * Refused, keeping the setup, when the window can't take all of its items ('full'), or
   * when the window is incognito: its layout lives only in storage.session, so the
   * setup would be gone with the incognito session.
   */
  applySetup(setupId: string, windowId: number): Promise<'full' | 'incognito' | null> {
    return this.exclusive(() => {
      const s = this.setupLayout(setupId);
      if (!s || this.closed.has(windowId)) return null;
      const refused = this.appendInto(s, windowId);
      if (refused) return refused;
      this.layouts.delete(s.id);
      this.markDirty(false);
      this.publishSetups();
      return null;
    });
  }

  /**
   * Appends another device's workspace like applySetup, refused the same way. It never
   * becomes a saved setup on the way, so it can't evict one at the setup limit.
   */
  applyImported(layout: WindowLayout, windowId: number): Promise<'full' | 'incognito' | null> {
    return this.exclusive(() =>
      this.closed.has(windowId) ? null : this.appendInto(layout, windowId),
    );
  }

  private appendInto(s: WindowLayout, windowId: number): 'full' | 'incognito' | null {
    const target = this.layoutOf(windowId);
    if (target.incognito || s.incognito) return 'incognito';
    const room = MAX_ITEMS - flattenItems(target).length;
    if (flattenItems(s).length > room) return 'full';
    this.edit(windowId, (l) => appendLayout(l, s));
    return null;
  }

  renameSetup(setupId: string, name: string): Promise<void> {
    return this.exclusive(() => {
      const s = this.setupLayout(setupId);
      const trimmed = name.trim().slice(0, MAX_NAME);
      if (!s || !trimmed) return;
      this.layouts.set(s.id, { ...s, name: trimmed });
      this.markDirty(false);
      this.publishSetups();
    });
  }

  deleteSetup(setupId: string): Promise<void> {
    return this.exclusive(() => {
      if (!this.setupLayout(setupId)) return;
      this.layouts.delete(setupId);
      this.markDirty(false);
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
    const changed = this.transferPinned();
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
          if (this.appendPinned(t.windowId, t.item)) {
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
    // Bindings made here are changes even when reconcile below finds nothing to do.
    let late = false;
    if (this.inLateRestore()) {
      // Left alone (no layout yet, nothing adopted) until resolveLate matches it.
      if (this.lateEligible(windowId, tabs) && this.holdLate(windowId, tabs)) return null;
      if (this.lateWaiting.delete(windowId)) {
        // Waited its maximum: matched on its own, now (and again on a later change if not).
        late = this.matchOneLate(windowId, tabs);
        if (late) this.lateDone.add(windowId);
      }
      if (this.restartMatched.has(windowId)) late = this.pairDormant(windowId, tabs) || late;
    }
    const reopenUntil = this.reopened.get(windowId) ?? 0;
    const reopening = reopenUntil > this.now();
    const deferBlank = reopening && this.deps.windowIdentity !== undefined;
    if (deferBlank) late = this.pairDormant(windowId, tabs, true) || late;
    // A window without pinned tabs needs no layout until a panel asks for one.
    if (!this.bindings.has(windowId) && !tabs.some((t) => t.pinned)) return null;
    let layout = this.layoutOf(windowId);
    let urlsChanged = false;
    if (layout.name && tabs.length > 0) {
      const tabUrls = tabs
        .map((t) => t.url)
        .filter(isLayoutUrl)
        .slice(0, MAX_ITEMS);
      if (JSON.stringify(tabUrls) !== JSON.stringify(layout.tabUrls)) {
        layout = { ...layout, tabUrls };
        this.layouts.set(layout.id, layout);
        urlsChanged = true;
      }
    } else if (!layout.name && layout.tabUrls) {
      const { tabUrls: _, ...rest } = layout;
      layout = rest;
      this.layouts.set(layout.id, layout);
      urlsChanged = true;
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
    // Firefox initially reports some restored pins as about:blank. Leave those
    // unpaired until their real URLs arrive so reconcile cannot mint duplicates.
    if (deferBlank && flattenItems(layout).some((i) => i.tabId === null)) {
      const blank = tabs.filter((t) => t.pinned && t.url === 'about:blank');
      for (const t of blank) if (!pending.has(t.id)) pending.set(t.id, null);
      if (blank.length && !this.reopenTimers.has(windowId)) {
        this.reopenTimers.set(
          windowId,
          setTimeout(() => {
            this.reopenTimers.delete(windowId);
            void this.afterFlush([windowId]);
          }, reopenUntil - this.now()),
        );
      }
    }
    for (const [id, from] of this.unconfirmedTransfers())
      if (!pending.has(id)) pending.set(id, from);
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
    // A replacement anywhere in the window also holds a pending placement's moves below.
    const held = replacing.size > 0 || this.windowHasReplacement(windowId);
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
          held || this.inFlight.has(windowId) || [...place].some((id) => !store.get(id)?.pinned);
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
    if (
      (replacing.size || (held && waiting)) &&
      beforeEdit &&
      reorderedLivePins(beforeEdit, layout)
    )
      this.deferredReorders.add(windowId);
    // The held reorder takes precedence over a native drag until we can issue moves.
    const deferred = this.deferredReorders.has(windowId);
    const r = reconcile(layout, windowId, tabs, store, {
      inFlight: own || staleness !== 'none' || resumed || moving || settling || deferred,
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
    const unconfirmed = this.unconfirmedTransfers();
    for (const [windowId, layoutId] of [...this.bindings]) {
      let layout = this.layouts.get(layoutId);
      if (!layout) continue;
      for (const item of flattenItems(layout)) {
        // A tab our command is moving here is not a drag back to where it came from.
        if (
          item.tabId === null ||
          this.pending.has(item.tabId) ||
          this.replacements.has(item.tabId) ||
          unconfirmed.has(item.tabId)
        )
          continue;
        const t = this.deps.store.get(item.tabId);
        if (!t?.pinned || t.windowId === windowId || this.closed.has(t.windowId)) continue;
        // A full target can't take it; it stays here, dormant, rather than being lost.
        layout = this.appendPinned(t.windowId, item)
          ? removeItem(layout, item.id)
          : withTabIds(layout, (i) => (i.id === item.id ? null : i.tabId));
        touched.add(windowId);
        touched.add(t.windowId);
      }
      this.layouts.set(layoutId, layout);
    }
    return touched;
  }

  /**
   * Saved rows whose tab the store shows pinned in another window while either window has
   * tab events still queued: a read taken mid-drag can show a tab that has already come
   * back. Mapped to the window whose layout holds the row, which keeps it until both ends
   * are read again.
   */
  private unconfirmedTransfers(): Map<number, number> {
    const held = new Map<number, number>();
    for (const [windowId, layoutId] of this.bindings) {
      const layout = this.layouts.get(layoutId);
      if (!layout) continue;
      for (const { tabId } of flattenItems(layout)) {
        if (tabId === null) continue;
        const t = this.deps.store.get(tabId);
        if (!t?.pinned || t.windowId === windowId) continue;
        if (!this.readFresh(windowId) || !this.readFresh(t.windowId)) held.set(tabId, windowId);
      }
    }
    return held;
  }

  /** Appends to the window's pinned root; false when the window is gone or the layout is full. */
  private appendPinned(windowId: number, item: PinItem): boolean {
    if (this.closed.has(windowId)) return false;
    const l = this.layoutOf(windowId);
    const next = insertItems(l, [item], { zone: 'pinned', folderId: null, index: l.pinned.length });
    if (next === l) return false;
    this.layouts.set(l.id, next);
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
      return;
    }
    this.layouts.set(
      id,
      withTabIds(l, () => null),
    );
    this.evictSetups(notify ? windowId : null);
  }

  /** Drops the least recently used setups past the cap; `closing` is the window that caused it. */
  private evictSetups(closing: number | null): void {
    // Unmatched layouts may still be claimed by a late window; inLateRestore evicts after.
    if (this.lateUntil !== 0 && this.now() < this.lateUntil) return;
    const bound = new Set(this.bindings.values());
    const setups = [...this.layouts.values()]
      .filter((l) => !l.incognito && !bound.has(l.id))
      .sort((a, b) => a.lastUsed - b.lastUsed);
    while (setups.length > MAX_SETUPS) {
      const old = setups.shift() as WindowLayout;
      this.layouts.delete(old.id);
      this.markDirty(false);
      if (closing === null) continue;
      // The closing window has no panel left; tell the one the user is looking at.
      const open = this.deps.windows().filter((w) => w.id !== closing && !this.closed.has(w.id));
      const to = open.find((w) => w.focused) ?? open[0];
      if (to) this.deps.notice(to.id, `Removed the oldest saved setup “${setupName(old)}”`);
    }
  }

  // --- Output ----------------------------------------------------------------------------

  private publish(changed: ReadonlySet<number>): void {
    for (const w of changed) {
      const l = this.boundLayout(w);
      if (!l) continue;
      this.markDirty(l.incognito);
      this.deps.broadcast(w, { type: 'layout', windowId: w, layout: l });
      this.trackReopenWindow(w);
    }
  }

  private publishSetups(): void {
    this.pruneClosed();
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
          startup: true,
          until: this.lateUntil,
          candidates: [...this.lateCandidates],
          matched: [...this.restartMatched],
        }
      : null;
    this.lateDirty = false;
    const data = { local: this.storeFor(false), session: this.storeFor(true) };
    const closed = {
      v: 3,
      candidates: [...this.recentlyClosed].map(([layoutId, c]) => ({ layoutId, ...c })),
      // Bound session storage usage even when a profile has hundreds of open windows.
      contents: [...this.closeContents].slice(-MAX_SETUPS).map(([windowId, c]) => ({
        windowId,
        ...c,
      })),
      reopened: [...this.reopened].map(([windowId, until]) => ({ windowId, until })),
      seen: this.seenSessions ? [...this.seenSessions] : null,
    };
    this.writes = this.writes
      .then(async () => {
        if (local) await this.deps.storage.local.set({ [LAYOUTS_KEY]: data.local });
        // After the local write, so a wake never trusts bindings that weren't saved.
        if (session || alive || late) {
          await this.deps.storage.session.set({
            [INCOGNITO_LAYOUTS_KEY]: data.session,
            [CLOSED_KEY]: closed,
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
  private storeFor(incognito: boolean): LayoutStore {
    const held = new Set<string>();
    for (const [w, id] of this.bindings) {
      if (this.deps.store.snapshot(w).tabs.some((t) => t.incognito)) held.add(id);
    }
    const layouts = [...this.layouts.values()].filter(
      (l) => l.incognito === incognito && (incognito || !held.has(l.id)),
    );
    const ids = new Set(layouts.map((l) => l.id));
    const bindings = [...this.bindings]
      .filter(([, layoutId]) => ids.has(layoutId))
      .map(([windowId, layoutId]) => ({ windowId, layoutId }));
    return { v: 1, layouts, bindings };
  }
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
