/**
 * Reconciliation: brings a window's layout and Chrome's real pinned tabs back into
 * agreement after tab events. Chrome is the truth for which tabs exist and are pinned;
 * the layout is the truth for order, except when the user reorders in Chrome's own
 * strip. Pure; the worker applies the result after every TabStore flush.
 */

import { isNewTabUrl } from '../../shared/browser-urls';
import {
  flattenItems,
  isLayoutUrl,
  MAX_ITEMS,
  newId,
  type PinDest,
  type PinItem,
  type PinNode,
  type WindowLayout,
} from '../../shared/layout';
import type { TabInfo } from '../../shared/types';
import { planMoves, type SingleMove } from '../move-plan';
import { insertItems, moveNode, removeItem } from './ops';

/** TabStore satisfies this. */
export interface TabLookup {
  get(id: number): TabInfo | undefined;
}

export interface ReconcileResult {
  layout: WindowLayout;
  /** Items whose tab moved to another window: append to that window's layout. */
  transfers: { windowId: number; item: PinItem }[];
  /** Chrome moves that bring the pinned block into layout order. */
  moves: SingleMove[];
  changed: boolean;
}

export function reconcile(
  layout: WindowLayout,
  windowId: number,
  windowTabs: readonly TabInfo[],
  tabs: TabLookup,
  opts: {
    inFlight: boolean;
    /**
     * Tabs our own commands are still turning into pinned tabs, by the window they will be
     * pinned in (null: being closed or unpinned). Until the tab shows up pinned there, its
     * item keeps the binding, and no window adopts the tab as a new item.
     */
    pending?: ReadonlyMap<number, number | null>;
    replacing?: ReadonlySet<number>;
    place?: ReadonlySet<number>;
    /** Placements that still own their layout slot but have no coherent browser order. */
    exhausted?: ReadonlySet<number>;
  },
): ReconcileResult {
  const pending = opts.pending ?? new Map<number, number | null>();
  const transfers: ReconcileResult['transfers'] = [];
  let out = layout;
  /** Copy-on-write: the input is returned as-is when nothing needed changing. */
  const own = (): WindowLayout => {
    // Ops results are already fresh copies; only the input itself must never be written.
    if (out === layout) {
      out = structuredClone(out);
    }
    return out;
  };

  // Rule 1: follow each bound tab. Field updates go on a single clone; removals reuse ops.
  const bound = new Set<number>();
  const removals: string[] = [];
  for (const orig of flattenItems(layout)) {
    if (orig.tabId === null) continue;
    const t = tabs.get(orig.tabId);
    if (
      opts.replacing?.has(orig.tabId) ||
      (pending.get(orig.tabId) === windowId && !(t?.pinned && t.windowId === windowId))
    ) {
      bound.add(orig.tabId);
      continue;
    }
    // A second item claiming the same tab would make two tiles drive one tab.
    if (!t || bound.has(orig.tabId)) {
      setFields(own(), orig.id, { tabId: null });
      continue;
    }
    if (!t.pinned) {
      removals.push(orig.id);
      continue;
    }
    if (t.windowId !== windowId) {
      removals.push(orig.id);
      transfers.push({ windowId: t.windowId, item: structuredClone(orig) });
      continue;
    }
    bound.add(orig.tabId);
    // A URL the layout can't store would cost the item on the next load; keep the old one.
    const lastUrl = isLayoutUrl(t.url) ? t.url : orig.lastUrl;
    // An item opened on the new-tab page ("New tab in folder") makes its first real page home.
    // Firefox reports such a tab as about:blank before about:newtab; that is no page either.
    const provisional = isNewTabUrl(lastUrl) || lastUrl === 'about:blank';
    const homeUrl = isNewTabUrl(orig.homeUrl) && !provisional ? lastUrl : orig.homeUrl;
    if (orig.lastUrl !== lastUrl || orig.title !== t.title || orig.homeUrl !== homeUrl) {
      setFields(own(), orig.id, { lastUrl, homeUrl, title: t.title });
    }
  }
  for (const id of removals) out = removeItem(out, id);

  // Rule 2: pinned tabs no item knows about become plain items; rule 3 then places them.
  // One on a URL the layout can't store stays a stray pinned tab until it navigates.
  const budget = MAX_ITEMS - flattenItems(out).length;
  const fresh: PinItem[] = windowTabs
    .filter(
      (t) =>
        t.pinned &&
        !bound.has(t.id) &&
        !pending.has(t.id) &&
        !opts.replacing?.has(t.id) &&
        isLayoutUrl(t.url),
    )
    .slice(0, Math.max(0, budget))
    .map((t) => ({
      kind: 'item',
      id: newId('i'),
      homeUrl: t.url,
      lastUrl: t.url,
      title: t.title,
      tabId: t.id,
    }));
  if (fresh.length > 0) {
    out = insertItems(out, fresh, { zone: 'pinned', folderId: null, index: out.pinned.length });
  }

  const pinnedIds = new Set(
    windowTabs.filter((t) => t.pinned && !opts.replacing?.has(t.id)).map((t) => t.id),
  );
  const liveItems = (l: WindowLayout) =>
    flattenItems(l).filter((i) => i.tabId !== null && pinnedIds.has(i.tabId));

  // Rule 3: the user reordered in Chrome's strip; adopt that order.
  if (!opts.inFlight) {
    const live = liveItems(out);
    out = adoptChromeOrder(
      out,
      windowTabs,
      opts.place ? live.filter((i) => !opts.place?.has(i.tabId as number)) : live,
    );
  }

  // Rule 4: whatever still differs is put right in Chrome.
  const order = windowTabs.map((t) => t.id);
  const desired = liveItems(out).map((i) => i.tabId as number);
  const firstUnpinned = windowTabs.find((t) => !t.pinned)?.id ?? null;
  const exhausted = opts.exhausted;
  let moves: SingleMove[] = [];
  if (!opts.replacing?.size) {
    if (exhausted || pinnedIds.size > desired.length) {
      const movable = new Set(desired.filter((id) => !exhausted?.has(id)));
      const active = new Set([...movable].filter((id) => opts.place?.has(id)));
      // Unsaved pins don't constrain a new pin's relative order, but their slots
      // must stay occupied if a panel reorder requires moving other pins too.
      const target = keepPlacementSlots(
        order,
        movable,
        firstUnpinned,
        exhausted ? active : new Set(),
      );
      const saved = target.filter((id) => movable.has(id) || exhausted?.has(id));
      moves =
        planPlacements(order, saved, firstUnpinned, active) ??
        planPlacements(order, target, firstUnpinned, movable) ??
        [];
    } else {
      moves =
        (opts.place && planPlacements(order, desired, firstUnpinned, opts.place)) ??
        planMoves(order, desired, firstUnpinned);
    }
  }

  const changed = out !== layout || transfers.length > 0;
  return { layout: changed ? out : layout, transfers, moves, changed };
}

/** Fill the other pin slots in layout order without relocating rows whose placement is unproven. */
function keepPlacementSlots(
  order: readonly number[],
  movable: ReadonlySet<number>,
  before: number | null,
  active: ReadonlySet<number>,
): number[] {
  const pinned = order.slice(0, before === null ? order.length : order.indexOf(before));
  const desired = [...movable];
  const target: number[] = [];
  let next = 0;
  for (const id of pinned) {
    if (active.has(id)) continue;
    if (!movable.has(id)) target.push(id);
    else {
      while (active.has(desired[next] as number)) target.push(desired[next++] as number);
      target.push(desired[next++] as number);
    }
  }
  return [...target, ...desired.slice(next)];
}

/** Keep the other pins stationary when correcting the browser's automatic insertion. */
function planPlacements(
  order: readonly number[],
  desired: readonly number[],
  before: number | null,
  place: ReadonlySet<number>,
): SingleMove[] | undefined {
  const rank = new Map(desired.map((id, i) => [id, i]));
  // Compare only rows in the target. Keep all tabs in the move simulation below.
  const current = order
    .slice(0, before === null ? order.length : order.indexOf(before))
    .filter((id) => rank.has(id));
  const fixed = desired.filter((id) => !place.has(id));
  const existing = current.filter((id) => !place.has(id));
  if (existing.length !== fixed.length || !existing.every((id, i) => id === fixed[i]))
    return undefined;
  // In each gap between stationary pins, keep the longest already ordered run of insertions.
  const gaps = (ids: readonly number[]) => {
    const result = new Map<number, number>();
    let gap = 0;
    for (const id of ids) {
      if (place.has(id)) result.set(id, gap);
      else gap++;
    }
    return result;
  };
  const wantGap = gaps(desired);
  const haveGap = gaps(current);
  const keep = new Set(
    longestIncreasing(
      current.filter((id) => place.has(id) && haveGap.get(id) === wantGap.get(id)),
      (id) => rank.get(id) as number,
    ),
  );
  const sim = [...order];
  const moves: SingleMove[] = [];
  let anchor = before;
  for (const id of [...desired].reverse()) {
    if (place.has(id) && !keep.has(id)) {
      const from = sim.indexOf(id);
      if (from === -1) return undefined;
      sim.splice(from, 1);
      const index = anchor === null ? sim.length : sim.indexOf(anchor);
      sim.splice(index, 0, id);
      if (from !== index) moves.push({ tabId: id, index });
    }
    anchor = id;
  }
  return moves;
}

function setFields(l: WindowLayout, id: string, patch: Partial<PinItem>): void {
  const it = flattenItems(l).find((i) => i.id === id);
  if (it) Object.assign(it, patch);
}

/**
 * Chrome-side reorder rule. The longest run of items already in Chrome's relative order
 * stays put, so one dragged tab moves one item rather than reshuffling everything. Each
 * other ("displaced") item, in Chrome order, goes directly after the item Chrome now
 * shows before it, taking that item's zone and folder; with no predecessor it goes
 * before the first item that stays put. Dormant items are never touched. When the
 * longest run is ambiguous (an adjacent swap), the item earlier in Chrome is kept.
 */
function adoptChromeOrder(
  l: WindowLayout,
  windowTabs: readonly TabInfo[],
  live: readonly PinItem[],
): WindowLayout {
  const byTab = new Map(live.map((i) => [i.tabId as number, i.id]));
  const chrome: string[] = [];
  for (const t of windowTabs) {
    const id = byTab.get(t.id);
    if (id !== undefined) chrome.push(id);
  }
  const layoutOrder = live.map((i) => i.id);
  if (chrome.every((id, k) => id === layoutOrder[k])) return l;

  const pos = new Map(chrome.map((id, k) => [id, k]));
  const kept = new Set(longestIncreasing(layoutOrder, (id) => pos.get(id) as number));

  let out = l;
  for (let k = 0; k < chrome.length; k++) {
    const id = chrome[k] as string;
    if (kept.has(id)) continue;
    // Chrome's first item has no predecessor; the items after it may be displaced too
    // (and will chain after it), so the first item that stays put is the stable anchor.
    const anchor = k > 0 ? chrome[k - 1] : chrome.find((c) => kept.has(c));
    if (anchor === undefined) continue;
    const dest = destNextTo(out, id, anchor, k > 0 ? 1 : 0);
    if (dest) out = moveNode(out, id, dest);
  }
  return out;
}

/** Destination beside `anchor` (offset 1 = after, 0 = before), indexed as if `id` were already removed. */
function destNextTo(l: WindowLayout, id: string, anchor: string, offset: 0 | 1): PinDest | null {
  const ess = l.essentials.filter((i) => i.id !== id);
  const ei = ess.findIndex((i) => i.id === anchor);
  if (ei >= 0) return { zone: 'essentials', index: ei + offset };
  const walk = (nodes: PinNode[], folderId: string | null): PinDest | null => {
    const rest = nodes.filter((n) => n.id !== id);
    const i = rest.findIndex((n) => n.id === anchor);
    if (i >= 0) return { zone: 'pinned', folderId, index: i + offset };
    for (const n of nodes) {
      if (n.kind === 'folder') {
        const hit = walk(n.children, n.id);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(l.pinned, null);
}

/** Elements of `xs` forming a longest subsequence with strictly increasing `key` (patience sort). */
function longestIncreasing<T>(xs: readonly T[], key: (x: T) => number): T[] {
  const tails: number[] = []; // index into xs of the smallest tail per length
  const prev: number[] = new Array(xs.length).fill(-1);
  for (let i = 0; i < xs.length; i++) {
    const v = key(xs[i] as T);
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (key(xs[tails[mid] as number] as T) < v) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1] as number;
    tails[lo] = i;
  }
  const res: T[] = [];
  for (
    let i = tails.length ? (tails[tails.length - 1] as number) : -1;
    i >= 0;
    i = prev[i] as number
  ) {
    res.push(xs[i] as T);
  }
  return res.reverse();
}
