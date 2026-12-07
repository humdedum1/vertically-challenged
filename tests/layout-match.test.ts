import { describe, expect, it } from 'vitest';
import { matchLayouts } from '../src/background/pins/match';
import type { PinItem, WindowLayout } from '../src/shared/layout';

let n = 0;
const item = (url: string, over: Partial<PinItem> = {}): PinItem => ({
  kind: 'item',
  id: `i${++n}`,
  homeUrl: url,
  lastUrl: url,
  title: '',
  tabId: null,
  ...over,
});

const layout = (id: string, items: PinItem[], over: Partial<WindowLayout> = {}): WindowLayout => ({
  id,
  name: null,
  essentials: [],
  pinned: items,
  collapsed: [],
  incognito: false,
  lastUsed: 0,
  ...over,
});

const tabs = (...urls: string[]) => urls.map((url, i) => ({ id: 100 + i, url, title: '' }));
const win = (windowId: number, pinned: ReturnType<typeof tabs>, incognito = false) => ({
  windowId,
  incognito,
  pinned,
});

describe('matching competing import candidates', () => {
  it('does not fall back to a weaker layout when the best layouts tie in an import', () => {
    const a = 'https://a.test/';
    const b = 'https://b.test/';
    const best = layout('first', [item(a), item(b)], { lastUsed: 2 });
    const tied = layout('second', [item(a), item(b)], { lastUsed: 1 });
    const weaker = layout('weaker', [item(a)]);
    const unique = layout('unique', [item('https://unique.test/')]);
    const windows = [win(1, tabs(a, b)), win(2, tabs('https://unique.test/'))];

    const matches = matchLayouts([best, tied, weaker, unique], windows);
    expect([...matches.keys()]).toEqual([2]);
    expect(matches.get(2)?.layoutId).toBe(unique.id);
    expect(matchLayouts([best, weaker], windows).get(1)?.layoutId).toBe(best.id);
  });

  it('does not fall back to a weaker window when the best windows tie in an import', () => {
    const a = 'https://a.test/';
    const b = 'https://b.test/';
    const imported = layout('imported', [item(a), item(b)]);
    const best = win(1, tabs(a, b));
    const tied = win(2, tabs(a, b));
    const weaker = win(3, tabs(a, 'https://other.test/'));

    expect(matchLayouts([imported], [best, tied, weaker]).size).toBe(0);
    expect([...matchLayouts([imported], [best, weaker]).keys()]).toEqual([1]);
  });

  it('leaves equally strong import candidates unmatched on either side of the assignment', () => {
    const common = 'https://shared.test/';
    const unique = 'https://specific.test/';
    const one = layout('l1', [item(common)]);
    const two = layout('l2', [item(common)], { lastUsed: 1 });
    const three = layout('l3', [item(unique)]);
    const matches = matchLayouts(
      [one, two, three],
      [win(1, tabs(common)), win(2, tabs(common)), win(3, tabs(unique))],
    );
    expect([...matches.keys()]).toEqual([3]);
    expect(matches.get(3)?.layoutId).toBe(three.id);
  });
});

describe('matchLayouts', () => {
  it('binds exact URL matches in order', () => {
    const a = item('https://a.com/');
    const b = item('https://b.com/');
    const m = matchLayouts(
      [layout('l1', [a, b])],
      [win(1, tabs('https://b.com/', 'https://a.com/'))],
    );
    expect(m.get(1)?.layoutId).toBe('l1');
    expect([...(m.get(1)?.bind ?? [])]).toEqual([
      [b.id, 100],
      [a.id, 101],
    ]);
  });

  it('binds two identical items to two distinct tabs', () => {
    const a = item('https://mail.google.com/mail/u/0/');
    const b = item('https://mail.google.com/mail/u/0/');
    const m = matchLayouts(
      [layout('l1', [a, b])],
      [win(1, tabs('https://mail.google.com/mail/u/0/', 'https://mail.google.com/mail/u/0/'))],
    );
    expect(m.get(1)?.bind.get(a.id)).toBe(100);
    expect(m.get(1)?.bind.get(b.id)).toBe(101);
  });

  it('ignores the hash when comparing', () => {
    const a = item('https://a.com/x');
    const m = matchLayouts([layout('l1', [a])], [win(1, tabs('https://a.com/x#top'))]);
    expect(m.get(1)?.bind.get(a.id)).toBe(100);
  });

  it('falls back to the same origin', () => {
    const a = item('https://a.com/home');
    const m = matchLayouts([layout('l1', [a])], [win(1, tabs('https://a.com/x'))]);
    expect(m.get(1)?.bind.get(a.id)).toBe(100);
  });

  it('matches lastUrl as well as homeUrl', () => {
    const a = item('https://a.com/home', { lastUrl: 'https://a.com/last' });
    const m = matchLayouts([layout('l1', [a])], [win(1, tabs('https://a.com/last'))]);
    expect(m.get(1)?.bind.get(a.id)).toBe(100);
  });

  it('leaves a window below half unmatched', () => {
    const a = item('https://a.com/');
    const m = matchLayouts(
      [layout('l1', [a])],
      [win(1, tabs('https://a.com/', 'https://x.com/', 'https://y.com/', 'https://z.com/'))],
    );
    expect(m.size).toBe(0);
  });

  it('matches at exactly half', () => {
    const a = item('https://a.com/');
    const b = item('https://b.com/');
    const m = matchLayouts(
      [layout('l1', [a, b])],
      [win(1, tabs('https://a.com/', 'https://x.com/'))],
    );
    expect([...(m.get(1)?.bind ?? [])]).toEqual([[a.id, 100]]);
  });

  it('gives a contested layout to the higher score', () => {
    const a = item('https://a.com/');
    const b = item('https://b.com/');
    const m = matchLayouts(
      [layout('l1', [a, b])],
      [
        win(1, tabs('https://a.com/', 'https://x.com/')),
        win(2, tabs('https://a.com/', 'https://b.com/')),
      ],
    );
    expect(m.get(2)?.layoutId).toBe('l1');
    expect(m.has(1)).toBe(false);
  });

  it('leaves equally supported unnamed layouts unassigned', () => {
    const l1 = layout('l1', [item('https://a.com/')], { lastUsed: 1 });
    const l2 = layout('l2', [item('https://a.com/')], { lastUsed: 2 });
    const m = matchLayouts([l1, l2], [win(1, tabs('https://a.com/'))]);
    expect(m.size).toBe(0);
  });

  it('leaves an empty pinned list unmatched', () => {
    expect(matchLayouts([layout('l1', [item('https://a.com/')])], [win(1, [])]).size).toBe(0);
  });

  it('never matches across incognito', () => {
    const l = layout('l1', [item('https://a.com/')]);
    expect(matchLayouts([l], [win(1, tabs('https://a.com/'), true)]).size).toBe(0);
    const li = layout('l2', [item('https://a.com/')], { incognito: true });
    expect(matchLayouts([li], [win(1, tabs('https://a.com/'))]).size).toBe(0);
    expect(matchLayouts([li], [win(1, tabs('https://a.com/'), true)]).get(1)?.layoutId).toBe('l2');
  });

  it('compares unparseable URLs as raw strings with no origin', () => {
    const a = item('weird', { lastUrl: 'weird' });
    expect(
      matchLayouts([layout('l1', [a])], [win(1, tabs('weird'))])
        .get(1)
        ?.bind.get(a.id),
    ).toBe(100);
    const b = item('weird-a', { lastUrl: 'weird-a' });
    expect(matchLayouts([layout('l1', [b])], [win(1, tabs('weird-b'))]).size).toBe(0);
  });
});

describe('named window restart matching', () => {
  const named = (id: string, urls: string[]) => layout(id, [], { name: id, tabUrls: urls });
  const restored = (windowId: number, urls: string[]) => ({ ...win(windowId, []), urls });

  it('recovers names without pinned tabs despite changed ids and tab order', () => {
    const matches = matchLayouts(
      [
        named('Work', ['https://work.test/a', 'https://work.test/b#old']),
        named('Home', ['https://home.test/']),
      ],
      [
        restored(8, ['https://home.test/']),
        restored(7, ['https://work.test/b#new', 'https://work.test/a']),
      ],
    );
    expect(matches.get(7)?.layoutId).toBe('Work');
    expect(matches.get(8)?.layoutId).toBe('Home');
    expect(matches.get(7)?.bind.size).toBe(0);
  });

  it('does not guess between identical windows or saved names', () => {
    expect(
      matchLayouts(
        [named('Work', ['https://same.test/']), named('Home', ['https://same.test/'])],
        [restored(7, ['https://same.test/'])],
      ).size,
    ).toBe(0);
    expect(
      matchLayouts(
        [named('Work', ['https://same.test/'])],
        [restored(7, ['https://same.test/']), restored(8, ['https://same.test/'])],
      ).size,
    ).toBe(0);
  });

  it('does not match unrelated windows through one shared page', () => {
    expect(
      matchLayouts(
        [named('Work', ['https://shared.test/', 'https://work.test/a', 'https://work.test/b'])],
        [restored(7, ['https://shared.test/', 'https://home.test/a', 'https://home.test/b'])],
      ).size,
    ).toBe(0);
  });

  it('never restores a normal window name into an incognito window', () => {
    expect(
      matchLayouts(
        [named('Work', ['https://work.test/'])],
        [{ ...restored(7, ['https://work.test/']), incognito: true }],
      ).size,
    ).toBe(0);
  });

  it('uses regular tabs to distinguish windows sharing pinned sites', () => {
    const matches = matchLayouts(
      [
        layout('Work', [item('https://shared.test/')], {
          name: 'Work',
          tabUrls: ['https://work.test/'],
        }),
        layout('Home', [item('https://shared.test/')], {
          name: 'Home',
          tabUrls: ['https://home.test/'],
        }),
      ],
      [
        { ...win(7, tabs('https://shared.test/')), urls: ['https://home.test/'] },
        { ...win(8, tabs('https://shared.test/')), urls: ['https://work.test/'] },
      ],
    );
    expect(matches.get(7)?.layoutId).toBe('Home');
    expect(matches.get(8)?.layoutId).toBe('Work');
  });
});

it('does not swap named layouts with identical pinned and regular tabs', () => {
  const urls = ['https://shared.test/'];
  const named = (id: string) =>
    layout(id, [item('https://shared.test/')], { name: id, tabUrls: urls });
  const matches = matchLayouts(
    [named('Work'), named('Home')],
    [{ ...win(7, tabs(...urls)), urls }],
  );
  expect(matches.size).toBe(0);
});

it('recovers overlapping named windows once the stronger match is assigned', () => {
  const a = 'https://a.test/';
  const b = 'https://b.test/';
  const c = 'https://c.test/';
  const matches = matchLayouts(
    [
      layout('Work', [], { name: 'Work', tabUrls: [a, b, c] }),
      layout('Home', [], { name: 'Home', tabUrls: [a, b] }),
    ],
    [
      { ...win(7, []), urls: [a, b, c] },
      { ...win(8, []), urls: [a, b] },
    ],
  );
  expect(matches.get(7)?.layoutId).toBe('Work');
  expect(matches.get(8)?.layoutId).toBe('Home');
});

describe('pinned tabs copied into every window', () => {
  const own = (name: string, count: number) =>
    Array.from({ length: count }, (_, i) => `https://${name}.example.test/${i}`);
  // 17 pins now shown by every window; before the copying each window had its own part.
  const workPins = own('work-pin', 11);
  const homePins = own('home-pin', 6);
  const all = [...workPins, ...homePins];
  const saved = (id: string, pins: string[], urls: string[], over: Partial<WindowLayout> = {}) =>
    layout(
      id,
      pins.map((url) => item(url)),
      { name: id, tabUrls: [...pins, ...urls], ...over },
    );
  const open = (windowId: number, urls: string[], incognito = false) => ({
    ...win(windowId, tabs(...all), incognito),
    urls: [...all, ...urls],
  });
  const work = own('work', 5);
  const home = own('home', 4);
  const play = own('play', 5);
  const ids = (m: ReturnType<typeof matchLayouts>) =>
    Object.fromEntries([...m].map(([w, x]) => [w, x.layoutId]));

  it('returns every name by the tabs that only one window has', () => {
    const m = matchLayouts(
      [
        saved('Work', workPins, work),
        saved('Home', homePins, home),
        saved('Play', [], play),
        // Old duplicate binding at least half of the pins of any window.
        saved('Stale', all.slice(0, 9), own('stale', 5), { lastUsed: 99 }),
      ],
      [open(1, home), open(2, play), open(3, work)],
    );
    expect(ids(m)).toEqual({ 1: 'Home', 2: 'Play', 3: 'Work' });
    expect(m.get(3)?.bind.size).toBe(11);
    expect(m.get(1)?.bind.size).toBe(6);
    expect(m.get(2)?.bind.size).toBe(0);
  });

  it('compares with open windows that are not being matched', () => {
    const late = open(1, home);
    const m = matchLayouts(
      [saved('Home', homePins, home), saved('Stale', all, own('stale', 5), { lastUsed: 99 })],
      [late],
      [late, open(2, work)],
    );
    expect(ids(m)).toEqual({ 1: 'Home' });
  });

  it('does not guess a name when the own tabs fit two windows', () => {
    const m = matchLayouts(
      [saved('Home', homePins, home)],
      [open(1, home), open(2, home), open(3, work)],
    );
    expect(m.size).toBe(0);
  });

  it('needs more than one own tab to overrule the pinned tabs', () => {
    const m = matchLayouts(
      [saved('Pins', all, own('pins', 3)), saved('One', [], own('one', 1))],
      [open(1, own('one', 1))],
      [open(1, own('one', 1)), open(2, work)],
    );
    expect(ids(m)).toEqual({ 1: 'Pins' });
  });

  it('never treats a pin as copied across the incognito boundary', () => {
    const layouts = [saved('Pins', all, []), saved('Home', [], home)];
    const m = matchLayouts(layouts, [open(1, home)], [open(1, home), open(2, work, true)]);
    expect(ids(m)).toEqual({ 1: 'Pins' });
    expect(
      ids(matchLayouts(layouts, [open(1, home, true)], [open(1, home, true), open(2, work)])),
    ).toEqual({});
  });
});

it('holds only the pair that an unresolved peer can still tie', () => {
  const work = ['https://work.test/a', 'https://work.test/b', 'https://work.test/c'];
  const home = [
    'https://home.test/a',
    'https://home.test/b',
    'https://home.test/c',
    'https://home.test/d',
  ];
  const layouts = [
    layout('Work', [], { name: 'Work', tabUrls: work }),
    layout('Home', [], { name: 'Home', tabUrls: home }),
  ];
  const first = { ...win(1, []), urls: work };
  const rival = { ...win(2, []), urls: [work[0] as string, '', ''], ready: false };
  const third = { ...win(3, []), urls: home };
  const held = matchLayouts(layouts, [first, rival, third]);
  expect([...held.keys()]).toEqual([3]);
  const resolved = matchLayouts(layouts, [
    first,
    { ...rival, urls: [work[0] as string, 'https://other.test/', ''] },
    third,
  ]);
  expect([...resolved.keys()]).toEqual([1, 3]);
});

it('holds conflicting evidence while an already bound copy witness is unread', () => {
  const url = 'https://work.test/staple';
  const layouts = [
    layout('Exact', [item(url)]),
    layout('Origin', [item('https://work.test/other')]),
  ];
  const first = win(1, tabs(url));
  const unread = { ...win(2, []), missing: true };
  expect(matchLayouts(layouts, [first], [first, unread]).size).toBe(0);
  expect(matchLayouts(layouts, [first], [first, win(2, [])]).get(1)?.layoutId).toBe('Exact');
  expect(
    matchLayouts(layouts, [first], [first, { ...unread, incognito: true }]).get(1)?.layoutId,
  ).toBe('Exact');
});

describe('CodeRabbit #134 matcher findings', () => {
  it('does not count pins cached from an unread window as a confirmed copy', () => {
    const b = 'https://b.test/pin';
    const own = ['https://own.test/1', 'https://own.test/2'];
    const layouts = [
      layout('Exact', [item(b)]),
      layout('Named', [], { name: 'Named', tabUrls: own }),
    ];
    const first = { ...win(1, tabs(b)), urls: [b, ...own] };
    const unread = { ...win(2, tabs(b)), missing: true };
    // The unread cache may be stale, so the exact layout can still be right: hold.
    expect(matchLayouts(layouts, [first], [first, unread]).size).toBe(0);
    // Two readable windows confirm the copy, so the fingerprint wins.
    const copy = win(2, tabs(b));
    expect(matchLayouts(layouts, [first], [first, copy]).get(1)?.layoutId).toBe('Named');
    // A readable peer without the pin leaves the exact layout distinctive.
    expect(matchLayouts(layouts, [first], [first, win(2, [])]).get(1)?.layoutId).toBe('Exact');
  });

  it('does not count an exact pin as confirmed when an earlier unresolved pin can displace it', () => {
    const a = 'https://a.test/home';
    const b = 'https://b.test/last';
    const layouts = [layout('L', [item(a, { lastUrl: b })])];
    const first = win(1, [
      { id: 10, url: '', title: '' },
      { id: 11, url: a, title: '' },
    ]);
    const second = win(2, tabs('https://a.test/other'));
    const copies = [win(3, tabs(b)), win(4, tabs(b))];
    const all = [first, second, ...copies];
    // If the unresolved pin turns out to be B, window 1 only ties window 2: hold.
    expect(matchLayouts(layouts, [first, second], all).size).toBe(0);
    // Resolved, window 1 still wins on its exact pin as before.
    const readable = win(1, tabs('https://c.test/', a));
    expect(
      matchLayouts(layouts, [readable, second], [readable, second, ...copies]).get(1)?.layoutId,
    ).toBe('L');
  });
});
