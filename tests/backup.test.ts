import { describe, expect, it } from 'vitest';
import { BackupError, decode, encode, isEncrypted } from '../src/backup/codec';
import {
  buildFullBackup,
  FULL_FORMAT,
  mergeSessions,
  parseFullBackup,
  stripRemoteCss,
} from '../src/backup/snapshot';
import { DEFAULT_SETTINGS } from '../src/settings/schema';
import type { WindowLayout, WindowLook } from '../src/shared/layout';
import type { Session } from '../src/shared/sessions';

const session = (id: string, createdAt: number): Session => ({
  id,
  name: id,
  createdAt,
  windows: [{ tabs: [{ url: 'https://example.com/' }], groups: [] } as never],
});
const isCustom = (id: string) => id.startsWith('custom-');
const parts = (sessions: unknown) => ({
  settings: DEFAULT_SETTINGS,
  themes: [],
  layouts: [],
  sessions,
  customCss: 'body{}',
});

describe('backup codec', () => {
  it('round-trips plain and encrypted, and marks encrypted files', async () => {
    const v = { a: [1, 2, 'três'] };
    const plain = await encode(v);
    expect(isEncrypted(plain)).toBe(false);
    expect(await decode(plain)).toEqual(v);
    const enc = await encode(v, 'hunter2');
    expect(isEncrypted(enc)).toBe(true);
    expect(await decode(enc, 'hunter2')).toEqual(v);
  });

  it('rejects a wrong passphrase, a missing one and corruption', async () => {
    const enc = await encode({ a: 1 }, 'right');
    await expect(decode(enc, 'wrong')).rejects.toThrow(BackupError);
    await expect(decode(enc)).rejects.toThrow(/passphrase/);
    const bad = enc.slice();
    bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 0xff;
    await expect(decode(bad, 'right')).rejects.toThrow(BackupError);
    await expect(decode(new TextEncoder().encode('{"a":1}'))).rejects.toThrow(BackupError);
  });

  // A server (or plain-http transport) could swap in an unencrypted file to skip the passphrase.
  it('refuses an unencrypted file when a passphrase is given', async () => {
    const plain = await encode({ forged: 1 });
    await expect(decode(plain, 'hunter2')).rejects.toThrow(/not encrypted/);
    expect(await decode(plain)).toEqual({ forged: 1 });
  });

  it('rejects an absurd iteration count in a crafted header', async () => {
    const enc = await encode({ a: 1 }, 'p');
    new DataView(enc.buffer).setUint32(4, 0xffffffff);
    await expect(decode(enc, 'p')).rejects.toThrow(BackupError);
    // A server can't make the user spend much more than a normal restore: at most 2x.
    new DataView(enc.buffer).setUint32(4, 3_000_000);
    await expect(decode(enc, 'p')).rejects.toThrow(/Not a valid backup/);
  });
});

describe('full backup', () => {
  const look = {
    name: 'Reading room',
    themeId: 'nord',
    icon: 'book',
    density: 'compact',
    accent: 'pink',
  } satisfies WindowLook;
  const groupedSession: Session = {
    id: 'reading',
    name: 'Saved reading',
    createdAt: 5,
    windows: [
      {
        tabs: [
          { url: 'https://example.test/pin', title: 'Pin', pinned: true, group: null },
          { url: 'https://example.test/read', title: 'Article', pinned: false, group: 0 },
        ],
        groups: [{ title: 'Later', color: 'blue', collapsed: true }],
        layout: { essentials: [0], pinned: [] },
      },
    ],
  };
  const styledSession: Session = {
    ...groupedSession,
    id: 'styled',
    windows: groupedSession.windows.map((window) => ({ ...window, look })),
  };
  const setup: WindowLayout = {
    ...look,
    id: 'lfixture000',
    essentials: [
      {
        kind: 'item',
        id: 'ifixture000',
        title: 'Pin',
        homeUrl: 'https://example.test/pin',
        lastUrl: 'https://example.test/pin',
        tabId: null,
      },
    ],
    pinned: [],
    collapsed: [],
    incognito: false,
    lastUsed: 1,
  };

  it('restores a v1 file with old settings and both legacy and styled saved windows', async () => {
    const v1 = {
      format: 'vc-full-backup',
      version: 1,
      appVersion: '1.0.0',
      createdAt: '2026-01-01T00:00:00.000Z',
      backup: {
        format: 'vertically-challenged',
        kind: 'backup',
        version: 1,
        settings: { version: 11, appearance: { themeId: 'ember', mode: 'dark', radius: 9 } },
        layouts: [setup],
        themes: [],
      },
      sessions: [groupedSession, styledSession],
      customCss: 'body{}',
    };
    const r = parseFullBackup(await decode(await encode(v1)), isCustom);
    expect(r).toMatchObject({
      ok: true,
      value: { settings: { appearance: { themeId: 'velo', mode: 'dark', radius: 9 } } },
      warnings: [],
    });
    expect(r.ok && r.value.sessions).toEqual([groupedSession, styledSession]);
    expect(r.ok && r.value.layouts).toEqual([setup]);
  });

  it('round-trips a v2 full backup with every look field, empty look and no private layout', async () => {
    const unnamed = {
      ...groupedSession,
      windows: groupedSession.windows.map((window) => ({ ...window, look: {} })),
    };
    const input = {
      ...parts([styledSession, unnamed]),
      layouts: [setup, { ...setup, id: 'lprivate000', incognito: true }],
    };
    const built = buildFullBackup(input, '1.0.0');
    const wire = await decode(await encode(built, 'pw'), 'pw');
    expect(wire).toMatchObject({ version: 2, backup: { version: 1 } });
    expect(parseFullBackup(wire, isCustom)).toEqual({
      ok: true,
      value: {
        settings: DEFAULT_SETTINGS,
        themes: [],
        layouts: [setup],
        sessions: [styledSession, unnamed],
        customCss: 'body{}',
      },
      warnings: [],
    });
  });

  it('refuses a newer or foreign format and drops invalid sessions', () => {
    expect(parseFullBackup({ format: 'nope' }, isCustom).ok).toBe(false);
    const built = buildFullBackup(parts([]), '1');
    expect(parseFullBackup({ ...built, version: 3 }, isCustom)).toMatchObject({
      ok: false,
      error: expect.stringContaining('newer version'),
    });
    for (const version of [0, -1, Number.NaN, 0.5, 2.5, '1', '2', undefined])
      expect(parseFullBackup({ ...built, version }, isCustom).ok, String(version)).toBe(false);
    const r = parseFullBackup({ ...built, sessions: [session('ok', 1), { id: '../x' }] }, isCustom);
    expect(r.ok && r.value.sessions.length).toBe(1);
    expect(r.ok && r.warnings.join()).toMatch(/invalid sessions/);
    expect(built.format).toBe(FULL_FORMAT);
  });
});

describe('mergeSessions', () => {
  it('keeps existing sessions untouched and adds only new ids', () => {
    const existing = [session('a', 1), session('b', 9)];
    const out = mergeSessions(existing, [{ ...session('a', 5), name: 'changed' }, session('c', 3)]);
    expect(out.map((s) => s.id)).toEqual(['a', 'b', 'c']);
    expect(out[0]?.name).toBe('a');
  });
});

describe('restored custom CSS', () => {
  it('drops url() and @import but keeps the rest', () => {
    const r = stripRemoteCss(
      '@import "https://evil/x.css"; a{color:red;background:url( https://evil/?q=1 )}',
    );
    expect(r.css).not.toMatch(/evil|@import|url\(/);
    expect(r.css).toContain('color:red');
    expect(r.stripped).toBe(true);
    expect(stripRemoteCss('a{color:red}').stripped).toBe(false);
    for (const css of [
      'a{background:image-set("https://x/a" 1x)}',
      'a{background:\\75rl(https://x/a)}',
      'a{background:src("https://x/a")}',
    ])
      expect(stripRemoteCss(css)).toEqual({ css: '', stripped: true });
  });

  // Removing the inner @import must not splice the outer pieces into a new one.
  it('leaves no @import or url() behind after a splice', () => {
    for (const css of [
      '@im@import;port "https://evil/x.css";',
      'a{background:ur url(x)l(https://evil/)}',
    ])
      expect(stripRemoteCss(css).css).not.toMatch(/@import|url\s*\(/i);
  });

  it('warns when a backup file carried remote CSS', () => {
    const full = buildFullBackup(parts([]), '1');
    const r = parseFullBackup({ ...full, customCss: 'a{background:url(https://evil/)}' }, isCustom);
    expect(r.ok && r.value.customCss).not.toContain('evil');
    expect(r.ok && r.warnings.join()).toMatch(/custom CSS/);
  });
});
