/**
 * Window layouts: each window's Essentials, pinned tree and the saved setups that
 * windows can be bound to. Only the worker writes these; the panel reads them through
 * messages. Parsing never throws, because a corrupt entry must not take the other
 * windows' layouts down with it.
 */
import { GROUP_COLORS, type GroupColor } from './types';

export const FOLDER_ICONS = [
  'folder',
  'star',
  'work',
  'book',
  'code',
  'music',
  'cart',
  'home',
  'chat',
  'game',
] as const;
export type FolderIcon = (typeof FOLDER_ICONS)[number];

export interface PinItem {
  kind: 'item';
  id: string;
  homeUrl: string;
  /** Where the tab was last navigated; reopened after a restart or a close. */
  lastUrl: string;
  title: string;
  /** Live tab backing this item, or null when the item is dormant. */
  tabId: number | null;
}

export interface PinFolder {
  kind: 'folder';
  id: string;
  name: string;
  icon: FolderIcon;
  collapsed: boolean;
  children: PinNode[];
}

export type PinNode = PinItem | PinFolder;

export interface WindowLayout {
  /** Stable, /^l[a-z0-9]{10}$/. */
  id: string;
  /** null = use the active tab's title. */
  name: string | null;
  /** Theme for this window's panel (Zen-style spaces); absent/null uses the global theme. */
  themeId?: string | null;
  /** Shown on the window header instead of the generic window glyph. */
  icon?: FolderIcon | null;
  /** Per-window row density; absent uses the global setting. */
  density?: 'compact' | 'comfortable';
  /** Per-window accent, as one of Chrome's group colours. */
  accent?: GroupColor;
  /** Last known tab URLs, used to recover named windows after browser ids change. */
  tabUrls?: string[];
  essentials: PinItem[];
  pinned: PinNode[];
  /** Layout ids of OTHER windows collapsed in this window's panel. */
  collapsed: string[];
  incognito: boolean;
  lastUsed: number;
}

export interface LayoutStore {
  v: 1 | 2;
  layouts: WindowLayout[];
  bindings: { windowId: number; layoutId: string }[];
  recovered?: string[];
  automatic?: string[];
  reserved?: string[];
  capacityNotice?: true;
}

export type CurrentLayoutStore = LayoutStore &
  Required<Pick<LayoutStore, 'recovered' | 'automatic' | 'reserved'>> & { v: 2 };

/** Where a node lands; `index` counts siblings after removing the moved node. Shared because it travels on the wire. */
export type PinDest =
  | { zone: 'essentials'; index: number }
  | { zone: 'pinned'; folderId: string | null; index: number };

export const LAYOUTS_KEY = 'layouts';
/** Incognito layouts live only in storage.session so they never reach the disk. */
export const INCOGNITO_LAYOUTS_KEY = 'layouts:incognito';

export const MAX_ITEMS = 500;
export const MAX_SETUPS = 50;
/** Root-level folders are depth 1; a folder at depth 3 may hold items but not folders. */
export const MAX_FOLDER_DEPTH = 3;
export const MAX_NAME = 100;
/** Built-in ids and `custom-<id>`; validated because it travels on the wire and syncs. */
export const THEME_ID = /^[a-z0-9-]{1,64}$/;

const MAX_URL = 8192;
const MAX_TITLE = 200;
const MAX_ID = 40;
const LAYOUT_ID = /^l[a-z0-9]{10}$/;
const ID_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
/**
 * Only schemes the panel may open. Anything else (javascript:, data:, ...) is never stored.
 * chrome-extension: and moz-extension: cover common pinned targets such as tab-suspender and vault pages.
 */
const SCHEMES = new Set([
  'http:',
  'https:',
  'file:',
  'chrome:',
  'chrome-extension:',
  'moz-extension:',
  'about:',
]);

/** Ids are prefix + 10 chars; the random byte is rejected above 252 (= 36 * 7) to avoid modulo bias. */
export function newId(prefix: 'l' | 'i' | 'f'): string {
  let out = '';
  const buf = new Uint8Array(16);
  while (out.length < 10) {
    crypto.getRandomValues(buf);
    for (const b of buf) {
      if (b < 252 && out.length < 10) out += ID_CHARS.charAt(b % 36);
    }
  }
  return prefix + out;
}

export function emptyLayout(incognito: boolean): WindowLayout {
  return {
    id: newId('l'),
    name: null,
    essentials: [],
    pinned: [],
    collapsed: [],
    incognito,
    lastUsed: Date.now(),
  };
}

/** Number of folder levels in a subtree, counting the folder itself. */
export function folderHeight(f: PinFolder): number {
  let h = 0;
  for (const c of f.children) if (c.kind === 'folder') h = Math.max(h, folderHeight(c));
  return h + 1;
}

/** Essentials in grid order, then the pinned tree depth-first (including collapsed folders). */
export function flattenItems(l: WindowLayout): PinItem[] {
  const out: PinItem[] = [...l.essentials];
  const walk = (nodes: PinNode[]) => {
    for (const n of nodes) {
      if (n.kind === 'item') out.push(n);
      else walk(n.children);
    }
  };
  walk(l.pinned);
  return out;
}

/** A custom name or a folder makes a layout worth keeping even without pinned items. */
export function isEmptyLayout(l: WindowLayout): boolean {
  return (
    l.name === null &&
    !l.themeId &&
    !l.icon &&
    !l.density &&
    !l.accent &&
    l.essentials.length === 0 &&
    l.pinned.length === 0
  );
}

/** A window's name and appearance, carried by saved sessions and synced workspaces. */
export interface WindowLook {
  name?: string;
  themeId?: string;
  icon?: FolderIcon;
  density?: 'compact' | 'comfortable';
  accent?: GroupColor;
}

/** The layout's name and appearance; only the fields that are set. */
export function lookOf(l: WindowLayout): WindowLook {
  return {
    ...(l.name ? { name: l.name } : {}),
    ...(l.themeId ? { themeId: l.themeId } : {}),
    ...(l.icon ? { icon: l.icon } : {}),
    ...(l.density ? { density: l.density } : {}),
    ...(l.accent ? { accent: l.accent } : {}),
  };
}

function parseAppearance(raw: Record<string, unknown>): Omit<WindowLook, 'name'> {
  return {
    ...(typeof raw.themeId === 'string' && THEME_ID.test(raw.themeId)
      ? { themeId: raw.themeId }
      : {}),
    ...((FOLDER_ICONS as readonly unknown[]).includes(raw.icon)
      ? { icon: raw.icon as FolderIcon }
      : {}),
    ...(raw.density === 'compact' || raw.density === 'comfortable' ? { density: raw.density } : {}),
    ...((GROUP_COLORS as readonly unknown[]).includes(raw.accent)
      ? { accent: raw.accent as GroupColor }
      : {}),
  };
}

/** Untrusted (synced or imported) input; null when it isn't an object. */
export function parseLook(raw: unknown): WindowLook | null {
  if (!isObj(raw)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, MAX_NAME) : '';
  return { ...(name ? { name } : {}), ...parseAppearance(raw) };
}

/** Fills only what the layout doesn't set itself, so a name the user gave is never replaced. */
export function withLook(l: WindowLayout, look: WindowLook | undefined): WindowLayout {
  if (!look) return l;
  const next = {
    ...l,
    name: l.name ?? look.name ?? null,
    themeId: l.themeId || look.themeId,
    icon: l.icon || look.icon,
    density: l.density ?? look.density,
    accent: l.accent ?? look.accent,
  };
  for (const k of ['themeId', 'icon', 'density', 'accent'] as const)
    if (next[k] === undefined) delete next[k];
  return JSON.stringify(next) === JSON.stringify(l) ? l : next;
}

type NodeHit = {
  node: PinNode;
  parent: PinFolder | null;
  zone: 'essentials' | 'pinned';
  /** 0 for essentials, 1 for root-level pinned nodes, +1 per enclosing folder. */
  depth: number;
};

export function findNode(l: WindowLayout, id: string): NodeHit | null {
  const ess = l.essentials.find((i) => i.id === id);
  if (ess) return { node: ess, parent: null, zone: 'essentials', depth: 0 };
  const walk = (nodes: PinNode[], parent: PinFolder | null, depth: number): NodeHit | null => {
    for (const n of nodes) {
      if (n.id === id) return { node: n, parent, zone: 'pinned', depth };
      if (n.kind === 'folder') {
        const hit = walk(n.children, n, depth + 1);
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(l.pinned, null, 1);
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// Chrome's debug pages (kChromeDebugURLs): they crash, hang, quit or restart the browser.
const DEBUG_PAGES = new Set([
  'badcastcrash',
  'crash',
  'crashdump',
  'gpuclean',
  'gpucrash',
  'gpuhang',
  'hang',
  'inducebrowsercrashforrealz',
  'inducebrowserdcheckforrealz',
  'kill',
  'memory-exhaust',
  'memory-pressure-critical',
  'memory-pressure-moderate',
  'quit',
  'restart',
  'shorthang',
  'webuijserror',
]);

/**
 * Whether a URL opens one of Chrome's debug pages. Parsed first, so the spellings the browser
 * normalises (embedded tab or newline, `chrome:crash`, `chrome:///kill`) match too.
 */
export function isDebugUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'chrome:') return false;
  const page = u.host || u.pathname.replace(/^\/+/, '').split('/')[0] || '';
  return DEBUG_PAGES.has(page.toLowerCase());
}

/**
 * Whether a URL may be stored in a layout. Every writer checks it, so whatever is saved
 * also survives the next load.
 */
export const isLayoutUrl = (v: unknown): v is string => {
  if (typeof v !== 'string' || !v || v.length > MAX_URL || isDebugUrl(v)) return false;
  try {
    return SCHEMES.has(new URL(v).protocol);
  } catch {
    return false;
  }
};

const isTabId = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

/** Per-layout parse state: the item budget and every node id seen so far (ids must be unique for findNode). */
interface Ctx {
  items: number;
  ids: Set<string>;
}

function freshId(v: unknown, ctx: Ctx): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_ID && !ctx.ids.has(v);
}

/**
 * One bad URL costs the item that URL, not the item itself: losing an Essential's
 * placement over where its tab last was would be worse than reopening it at home.
 */
function parseItem(r: Record<string, unknown>, ctx: Ctx): PinItem | null {
  const { id } = r;
  const lastUrl = isLayoutUrl(r.lastUrl) ? r.lastUrl : null;
  const homeUrl = isLayoutUrl(r.homeUrl) ? r.homeUrl : lastUrl;
  if (ctx.items >= MAX_ITEMS || !freshId(id, ctx) || homeUrl === null) return null;
  ctx.ids.add(id);
  ctx.items++;
  return {
    kind: 'item',
    id,
    homeUrl,
    lastUrl: lastUrl ?? homeUrl,
    title: typeof r.title === 'string' ? r.title.slice(0, MAX_TITLE) : '',
    tabId: isTabId(r.tabId) ? r.tabId : null,
  };
}

/** `depth` is the depth of the folder that holds `raw`; 0 for the layout root. */
function parseNodes(raw: unknown, depth: number, ctx: Ctx): PinNode[] {
  const out: PinNode[] = [];
  if (!Array.isArray(raw)) return out;
  for (const r of raw) {
    if (!isObj(r)) continue;
    if (r.kind === 'item') {
      const item = parseItem(r, ctx);
      if (item) out.push(item);
    } else if (r.kind === 'folder') {
      const id = r.id;
      if (!freshId(id, ctx)) continue;
      ctx.ids.add(id);
      const children = parseNodes(r.children, depth + 1, ctx);
      // Too deep to exist as a folder: its (already flattened) contents move up into the parent.
      if (depth + 1 > MAX_FOLDER_DEPTH) {
        out.push(...children);
        continue;
      }
      const name = typeof r.name === 'string' ? r.name.trim().slice(0, MAX_NAME) : '';
      out.push({
        kind: 'folder',
        id,
        name: name || 'Folder',
        icon: (FOLDER_ICONS as readonly unknown[]).includes(r.icon)
          ? (r.icon as FolderIcon)
          : 'folder',
        collapsed: r.collapsed === true,
        children,
      });
    }
  }
  return out;
}

function parseLayout(raw: Record<string, unknown>): WindowLayout | null {
  const id = raw.id;
  if (typeof id !== 'string' || !LAYOUT_ID.test(id)) return null;
  const ctx: Ctx = { items: 0, ids: new Set() };
  const essentials: PinItem[] = [];
  if (Array.isArray(raw.essentials)) {
    for (const r of raw.essentials) {
      if (!isObj(r) || r.kind !== 'item') continue;
      const item = parseItem(r, ctx);
      if (item) essentials.push(item);
    }
  }
  const pinned = parseNodes(raw.pinned, 0, ctx);
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.slice(0, MAX_NAME) : null;
  const collapsed = Array.isArray(raw.collapsed)
    ? raw.collapsed.filter((x): x is string => typeof x === 'string')
    : [];
  return {
    id,
    name,
    ...parseAppearance(raw),
    ...(Array.isArray(raw.tabUrls)
      ? {
          tabUrls: raw.tabUrls
            .filter((url): url is string => typeof url === 'string' && isLayoutUrl(url))
            .slice(0, MAX_ITEMS),
        }
      : {}),
    essentials,
    pinned,
    collapsed,
    incognito: raw.incognito === true,
    lastUsed: typeof raw.lastUsed === 'number' && Number.isFinite(raw.lastUsed) ? raw.lastUsed : 0,
  };
}

/**
 * Migrate v1 without dropping excess dormant layouts. v2 stores recovery and admission
 * status as references to the same records as the ordinary setups and live bindings.
 */
export function parseLayoutStore(raw: unknown): CurrentLayoutStore {
  if (!isObj(raw) || (raw.v !== 1 && raw.v !== 2) || !Array.isArray(raw.layouts)) {
    return { v: 2, layouts: [], bindings: [], recovered: [], automatic: [], reserved: [] };
  }

  const parsed: WindowLayout[] = [];
  const seen = new Set<string>();
  for (const r of raw.layouts) {
    if (!isObj(r)) continue;
    const l = parseLayout(r);
    if (!l || seen.has(l.id)) continue;
    seen.add(l.id);
    parsed.push(l);
  }
  const known = new Set(parsed.map((l) => l.id));

  const bindings: LayoutStore['bindings'] = [];
  const bound = new Set<string>();
  for (const b of Array.isArray(raw.bindings) ? raw.bindings : []) {
    if (!isObj(b)) continue;
    const { windowId, layoutId } = b;
    if (typeof windowId !== 'number' || !Number.isInteger(windowId)) continue;
    if (typeof layoutId !== 'string' || !known.has(layoutId)) continue;
    // One layout per window and one window per layout; the first binding wins.
    if (bound.has(layoutId) || bindings.some((x) => x.windowId === windowId)) continue;
    bindings.push({ windowId, layoutId });
    bound.add(layoutId);
  }

  const normal = new Set(parsed.filter((l) => !l.incognito).map((l) => l.id));
  const references = (value: unknown, live: boolean): string[] =>
    Array.isArray(value)
      ? [
          ...new Set(
            value.filter(
              (id): id is string =>
                typeof id === 'string' && normal.has(id) && bound.has(id) === live,
            ),
          ),
        ]
      : [];
  const recovered = new Set(references(raw.recovered, false));
  const automatic = references(raw.automatic, true);
  const automaticIds = new Set(automatic);
  const reserved = references(raw.reserved, true).filter((id) => !automaticIds.has(id));
  const unbound = parsed
    .filter((l) => normal.has(l.id) && !bound.has(l.id) && !recovered.has(l.id))
    .sort((a, b) => b.lastUsed - a.lastUsed);
  for (const l of unbound.slice(Math.max(0, MAX_SETUPS - reserved.length))) recovered.add(l.id);
  const layouts = parsed.map((l) => ({
    ...l,
    collapsed: [...new Set(l.collapsed)].filter((id) => id !== l.id && known.has(id)),
  }));
  return {
    v: 2,
    layouts,
    bindings,
    recovered: [...recovered],
    automatic,
    reserved,
    ...(raw.v === 2 && raw.capacityNotice === true ? { capacityNotice: true } : {}),
  };
}

/** Portable layouts only: no incognito content, browser IDs or ordinary-tab history. */
export function parseBackupLayouts(raw: unknown): WindowLayout[] {
  const out: WindowLayout[] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(raw) ? raw : []) {
    if (!isObj(r)) continue;
    const l = parseLayout(r);
    if (!l || l.incognito || isEmptyLayout(l) || seen.has(l.id)) continue;
    seen.add(l.id);
    for (const item of flattenItems(l)) item.tabId = null;
    delete l.tabUrls;
    l.collapsed = [];
    out.push(l);
  }
  return out;
}
