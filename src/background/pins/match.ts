/**
 * Browser IDs are scoped to a session. Reattach saved layouts using pinned-tab URLs
 * and saved URLs from named windows when continuity is unknown.
 * Pure; the worker applies the result.
 */
import { flattenItems, MAX_ITEMS, type PinItem, type WindowLayout } from '../../shared/layout';

export interface PinnedTabLite {
  id: number;
  url: string;
  title: string;
}

export interface Match {
  layoutId: string;
  bind: Map<string, number>;
}

/** Fragments change without the page changing, so they never count. Unparseable URLs stay raw. */
function normalise(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return url;
  }
}

function originOf(url: string): string | null {
  try {
    const o = new URL(url).origin;
    return o === 'null' ? null : o;
  } catch {
    return null;
  }
}

/** Pairs a window's pinned tabs with a layout's items: exact URLs first, then same origin. */
export function pair(
  items: readonly PinItem[],
  tabs: readonly PinnedTabLite[],
): Map<string, number> {
  const keyed = items.map((item) => ({
    item,
    urls: [normalise(item.lastUrl), normalise(item.homeUrl)],
    origins: [originOf(item.lastUrl), originOf(item.homeUrl)],
  }));
  const bind = new Map<string, number>();
  const take = (tab: PinnedTabLite, hit: (k: (typeof keyed)[number]) => boolean): boolean => {
    const k = keyed.find((x) => !bind.has(x.item.id) && hit(x));
    if (!k) return false;
    bind.set(k.item.id, tab.id);
    return true;
  };

  const left: PinnedTabLite[] = [];
  for (const tab of tabs) {
    const u = normalise(tab.url);
    if (!take(tab, (k) => k.urls.includes(u))) left.push(tab);
  }
  for (const tab of left) {
    const o = originOf(tab.url);
    if (o !== null) take(tab, (k) => k.origins.includes(o));
  }
  return bind;
}

export interface MatchWindow {
  windowId: number;
  incognito: boolean;
  pinned: readonly PinnedTabLite[];
  /** An empty URL represents one observed tab whose URL is unresolved. */
  urls?: readonly string[];
  /** The window is known to exist, but its tabs could not be read. */
  missing?: boolean;
  /** A settling window can hold a rival even before it can commit. */
  ready?: boolean;
  /** A native replacement may still own any layout it plausibly matches. */
  held?: boolean;
}

type Score = readonly [
  tier: number,
  primary: number,
  secondary: number,
  binds: number,
  overlap: number,
];

interface Candidate {
  window: MatchWindow;
  match: Match;
  known: Score;
  possible: Score;
}

function compare(a: Score, b: Score): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4];
}

const noMatch: Score = [0, 0, 0, 0, 0];

function score(
  pinned: boolean,
  distinctive: number,
  bound: number,
  items: number,
  fingerprint: boolean,
  overlap: number,
): Score {
  if (pinned && distinctive) return [3, distinctive, bound / items, bound, overlap];
  if (fingerprint) return [2, overlap, 0, 0, 0];
  if (pinned) return [1, bound, overlap, 0, 0];
  return noMatch;
}

function candidatesFor(
  layouts: readonly WindowLayout[],
  windows: readonly MatchWindow[],
  witnesses: readonly MatchWindow[],
): Candidate[] {
  const flat = layouts.map((layout) => ({ layout, items: flattenItems(layout) }));
  const candidates: Candidate[] = [];
  for (const window of windows) {
    const { pinned, missing } = window;
    const knownPins = pinned.filter((t) => t.url);
    const unknownPins = pinned.length - knownPins.length;
    const sightings = new Map<string, number>();
    const unresolvedWindows = new Set<number>();
    let unresolvedPeerPins = 0;
    let unknownPinSlots = 0;
    for (const peer of witnesses) {
      if (peer.incognito !== window.incognito) continue;
      if (peer.missing) {
        unknownPinSlots += MAX_ITEMS;
        unresolvedWindows.add(peer.windowId);
        if (peer.windowId !== window.windowId) unresolvedPeerPins += MAX_ITEMS;
        // Cached pins of an unread window are possible sightings only, never confirmed copies.
        continue;
      }
      const peerUrls = new Set<string>();
      for (const tab of peer.pinned) {
        if (tab.url) peerUrls.add(normalise(tab.url));
        else {
          unknownPinSlots++;
          unresolvedWindows.add(peer.windowId);
          if (peer.windowId !== window.windowId) unresolvedPeerPins++;
        }
      }
      for (const url of peerUrls) sightings.set(url, (sightings.get(url) ?? 0) + 1);
    }
    const copied = (url: string) => (sightings.get(url) ?? 0) > 1;
    const couldBeCopied = (url: string) => {
      if (sightings.has(url)) {
        return witnesses.some(
          (peer) =>
            peer.incognito === window.incognito &&
            unresolvedWindows.has(peer.windowId) &&
            (peer.missing || !peer.pinned.some((tab) => tab.url && normalise(tab.url) === url)),
        );
      }
      return unresolvedWindows.size >= 2;
    };
    // Discount a copied pin on both sides, including in a window that shows it unpinned.
    const urls = window.urls?.slice(0, MAX_ITEMS) ?? [];
    const liveUrls = urls.filter(Boolean).map(normalise);
    const live = new Set(liveUrls.filter((url) => !copied(url)));
    const unknownUrls = urls.length - liveUrls.length;
    const byId = new Map(knownPins.map((t) => [t.id, normalise(t.url)]));
    // `pair` walks pins in order, so an unresolved pin can take an item before a later pin does.
    const firstUnknown = pinned.findIndex((t) => !t.url);
    const displaceable = new Set(
      firstUnknown < 0 ? [] : pinned.slice(firstUnknown).map((t) => t.id),
    );
    const pinNeed = Math.max(1, Math.ceil(pinned.length / 2));
    for (const { layout, items } of flat) {
      if (layout.incognito !== window.incognito) continue;
      const bind = pair(items, knownPins);
      const savedUrls = layout.tabUrls?.map(normalise) ?? [];
      const saved = new Set(savedUrls.filter((url) => !copied(url)));
      const hits = [...live].filter((url) => saved.has(url));
      const knownHits = hits.filter((url) => !couldBeCopied(url)).length;
      const possibleHits = Math.min(saved.size, hits.length + unknownUrls);
      const exact = new Map<string, number>();
      const sure = new Map<string, number>();
      for (const item of items) {
        const id = bind.get(item.id);
        const url = id === undefined ? undefined : byId.get(id);
        const home = normalise(item.homeUrl);
        const last = normalise(item.lastUrl);
        if (url !== undefined && !copied(url) && (home === url || last === url)) {
          exact.set(url, (exact.get(url) ?? 0) + 1);
          // An earlier unresolved pin showing the item's other URL would take the item.
          if (home === last || !displaceable.has(id as number))
            sure.set(url, (sure.get(url) ?? 0) + 1);
        }
      }
      let distinctive = 0;
      for (const count of exact.values()) distinctive += count;
      let certainDistinct = 0;
      // A missing peer pin can make at most one distinct exact URL shared.
      for (const [index, count] of [...sure.values()].sort((a, b) => b - a).entries()) {
        if (index >= unresolvedPeerPins) certainDistinct += count;
      }
      const possibleDistinct = Math.min(items.length, distinctive + unknownPins);
      const possibleBinds = Math.min(items.length, bind.size + unknownPins);
      const minHits = savedUrls.some(copied) || liveUrls.some(copied) ? 2 : 1;
      const minKnownHits =
        minHits === 2 || savedUrls.some(couldBeCopied) || liveUrls.some(couldBeCopied) ? 2 : 1;
      const maxSavedDiscount = [...saved].filter(
        (url) => !live.has(url) && couldBeCopied(url),
      ).length;
      const maxLiveDiscount = [...live].filter(
        (url) => !saved.has(url) && couldBeCopied(url),
      ).length;
      const knownFingerprint =
        !!layout.name &&
        knownHits >= minKnownHits &&
        knownHits > Math.max(saved.size, live.size + unknownUrls) / 2;
      const possibleFingerprint =
        !!layout.name &&
        possibleHits >= minHits &&
        possibleHits >
          Math.max(
            saved.size - Math.min(unknownPinSlots, maxSavedDiscount),
            live.size - Math.min(unknownPinSlots, maxLiveDiscount),
            possibleHits,
          ) /
            2;
      const known = missing
        ? noMatch
        : score(
            bind.size >= pinNeed,
            certainDistinct,
            bind.size,
            items.length,
            knownFingerprint,
            knownHits,
          );
      const possible = missing
        ? score(
            items.length > 0,
            items.length,
            items.length,
            items.length,
            !!layout.tabUrls?.length,
            saved.size,
          )
        : score(
            possibleBinds >= pinNeed,
            possibleDistinct,
            possibleBinds,
            items.length,
            possibleFingerprint,
            possibleHits,
          );
      if (possible[0] > 0)
        candidates.push({ window, match: { layoutId: layout.id, bind }, known, possible });
    }
  }
  return candidates;
}

/** Commit only if the pair beats every possible rival at both endpoints. */
export function matchLayouts(
  layouts: readonly WindowLayout[],
  windows: readonly MatchWindow[],
  witnesses: readonly MatchWindow[] = windows,
): Map<number, Match> {
  return resolveLayouts(layouts, windows, witnesses).matches;
}

/** Uncommitted pairs still have a role after automatic matching ends. */
export function resolveLayouts(
  layouts: readonly WindowLayout[],
  windows: readonly MatchWindow[],
  witnesses: readonly MatchWindow[],
  onHeldCandidate?: (layoutId: string, windowId: number) => void,
) {
  let candidates = candidatesFor(layouts, windows, witnesses);
  const held = new Set<string>();
  for (const { window, match } of candidates) {
    if (!window.held) continue;
    held.add(match.layoutId);
    onHeldCandidate?.(match.layoutId, window.windowId);
  }
  const out = new Map<number, Match>();
  const taken = new Set<string>();
  while (candidates.length) {
    const byWindow = new Map<number, Candidate[]>();
    const byLayout = new Map<string, Candidate[]>();
    for (const c of candidates) {
      const windows = byWindow.get(c.window.windowId);
      if (windows) windows.push(c);
      else byWindow.set(c.window.windowId, [c]);
      const layouts = byLayout.get(c.match.layoutId);
      if (layouts) layouts.push(c);
      else byLayout.set(c.match.layoutId, [c]);
    }
    const beats = (c: Candidate, peers: readonly Candidate[]) =>
      peers.every((other) => other === c || compare(c.known, other.possible) > 0);
    const winners = candidates.filter(
      (c) =>
        !held.has(c.match.layoutId) &&
        c.window.ready !== false &&
        c.known[0] > 0 &&
        beats(c, byWindow.get(c.window.windowId) ?? []) &&
        beats(c, byLayout.get(c.match.layoutId) ?? []),
    );
    if (!winners.length) break;
    for (const c of winners) {
      out.set(c.window.windowId, c.match);
      taken.add(c.match.layoutId);
    }
    // A real commit removes only its two endpoints. Copy witnesses stay open.
    candidates = candidates.filter(
      (c) => !out.has(c.window.windowId) && !taken.has(c.match.layoutId),
    );
  }
  return {
    matches: out,
    remaining: candidates.map(({ window, match, known }) => ({
      window,
      match,
      observed: known[0] > 0,
    })),
  };
}
