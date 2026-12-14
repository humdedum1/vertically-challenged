import { assert, describe, expect, it } from 'vitest';
import { sessionToBookmarksHtml, sessionToMarkdown } from '../src/shared/session-export';
import { parseSessions, type Session } from '../src/shared/sessions';

const session = {
  id: 's1',
  name: 'Trip <plan>',
  createdAt: 0,
  windows: [
    {
      groups: [{ title: 'Hotels', color: 'blue', collapsed: false }],
      tabs: [
        { url: 'https://a.example/x?a=1&b=2', title: 'Hotel [A]', pinned: false, group: 0 },
        { url: 'https://b.example/(menu)', title: '', pinned: false, group: null },
      ],
    },
  ],
} as unknown as Session;

describe('session export', () => {
  it('writes Markdown with groups and safe link text and URLs', () => {
    const md = sessionToMarkdown(session);
    expect(md).toContain('# Trip \\<plan>');
    expect(md).toContain('### Hotels');
    expect(md).toContain('- [Hotel \\[A\\]](https://a.example/x?a=1&b=2)');
    expect(md).toContain('- [https://b.example/(menu)](https://b.example/%28menu%29)');
  });

  it('escapes < in titles, window and group names, and in the URL fallback', () => {
    const s = {
      id: 's2',
      name: '<b>',
      createdAt: 0,
      windows: [
        {
          groups: [{ title: '<script>', color: 'blue', collapsed: false }],
          tabs: [
            { url: 'https://a.example/', title: '<script>', pinned: false, group: 0 },
            { url: 'https://b.example/<x>[1]', title: '', pinned: false, group: null },
          ],
        },
      ],
    } as unknown as Session;
    const md = sessionToMarkdown(s);
    expect(md).toContain('# \\<b>');
    expect(md).toContain('### \\<script>');
    expect(md).toContain('- [\\<script>](https://a.example/)');
    expect(md).toContain('- [https://b.example/\\<x>\\[1\\]](https://b.example/<x>[1])');
  });

  it('falls back to the URL for a whitespace-only title', () => {
    const s = {
      ...session,
      windows: [
        {
          groups: [],
          tabs: [{ url: 'https://c.example/', title: '   ', pinned: false, group: null }],
        },
      ],
    } as unknown as Session;
    expect(sessionToMarkdown(s)).toContain('- [https://c.example/](https://c.example/)');
  });

  it('falls back to the URL when the tab title is omitted', () => {
    const s = {
      ...session,
      windows: [{ groups: [], tabs: [{ url: 'https://c.example/', pinned: false, group: null }] }],
    } as unknown as Session;
    expect(sessionToMarkdown(s)).toContain('- [https://c.example/](https://c.example/)');
  });

  it('escapes strikethrough markers in exported text', () => {
    const s = {
      ...session,
      name: '~~Trip~~',
      windows: [
        {
          groups: [{ title: '~~Hotels~~', color: 'blue', collapsed: false }],
          tabs: [{ url: 'https://a.example/~hotel', title: '~~Hotel~~', pinned: false, group: 0 }],
        },
      ],
    } as unknown as Session;
    const md = sessionToMarkdown(s);
    expect(md).toContain('# \\~\\~Trip\\~\\~');
    expect(md).toContain('### \\~\\~Hotels\\~\\~');
    expect(md).toContain('- [\\~\\~Hotel\\~\\~](https://a.example/~hotel)');
  });

  it('keeps Markdown links intact when a title or URL ends in a backslash', () => {
    const s = {
      ...session,
      windows: [
        {
          groups: [],
          tabs: [
            { url: 'https://a.example/', title: 'Hotel\\', pinned: false, group: null },
            { url: 'https://b.example/path\\', title: '', pinned: false, group: null },
            { url: 'https://c.example/?q=\\(#f\\', title: '', pinned: false, group: null },
          ],
        },
      ],
    } as unknown as Session;
    const md = sessionToMarkdown(s);
    expect(md).toContain('- [Hotel\\\\](https://a.example/)');
    expect(md).toContain('- [https://b.example/path\\\\](https://b.example/path/)');
    expect(md).toContain('- [https://c.example/?q=\\\\(#f\\\\](https://c.example/?q=%5C%28#f%5C)');
  });

  it.each([
    ['https://a.example/path\\', 'https://a.example/path/'],
    ['http://a.example/a\\(b)%5C', 'http://a.example/a/%28b%29%5C'],
    ['https://a.example/?q=\\', 'https://a.example/?q=%5C'],
    // Parsing a query-only backslash would also insert a slash after the host.
    ['https://a.example?q=\\', 'https://a.example?q=%5C'],
    ['http://a.example/#f\\', 'http://a.example/#f%5C'],
    ['http://a.example#f\\', 'http://a.example#f%5C'],
    ['https://a.example/a\\b?q=\\(', 'https://a.example/a/b?q=%5C%28'],
  ])('handles backslashes in imported Markdown link destinations for %j', (url, destination) => {
    const [imported] = parseSessions([
      {
        ...session,
        windows: [{ groups: [], tabs: [{ url, title: 'Saved tab', pinned: false, group: null }] }],
      },
    ]);
    assert(imported, 'The session should import successfully');
    expect(sessionToMarkdown(imported)).toContain(`- [Saved tab](${destination})`);
  });

  it('renders heading markers, emphasis, backticks and entities literally', () => {
    const s = {
      id: 's3',
      name: '# *a* _b_ `c` &lt; #',
      createdAt: 0,
      windows: [
        {
          groups: [{ title: '# *g*', color: 'blue', collapsed: false }],
          tabs: [
            { url: 'https://a.example/', title: '*x* _y_ `z` &amp;', pinned: false, group: 0 },
          ],
        },
      ],
    } as unknown as Session;
    const md = sessionToMarkdown(s);
    expect(md).toContain('# \\# \\*a\\* \\_b\\_ \\`c\\` \\&lt; \\#');
    expect(md).toContain('### \\# \\*g\\*');
    expect(md).toContain('- [\\*x\\* \\_y\\_ \\`z\\` \\&amp;](https://a.example/)');
  });

  it('writes a bookmarks file with every field escaped', () => {
    const html = sessionToBookmarksHtml(session);
    expect(html.startsWith('<!DOCTYPE NETSCAPE-Bookmark-file-1>')).toBe(true);
    expect(html).toContain('<H3>Trip &lt;plan&gt;</H3>');
    expect(html).toContain('HREF="https://a.example/x?a=1&amp;b=2"');
    expect(html).not.toContain('<plan>');
  });

  // A restored backup can carry any string as a URL, and these become clickable script links.
  const exportsOf = (url: string): string[] => {
    const hostile = {
      ...session,
      windows: [{ groups: [], tabs: [{ url, title: 'x', pinned: false, group: null }] }],
    } as unknown as Session;
    return [sessionToBookmarksHtml(hostile), sessionToMarkdown(hostile)];
  };

  it.each([
    ' JavaScript:alert(1)',
    'DATA:text/html,<script>alert(1)</script>',
    '\u0001vbscript:msgbox(1)',
  ])('leaves the script link %j out of both exports', (url) => {
    const [html, md] = exportsOf(url);
    expect(html).not.toContain('<A HREF');
    expect(md).not.toContain('- [');
  });

  // new URL() throws on these, but a laxer parser can still read the scheme.
  it.each(['javascript://a b/%0Aalert(1)', 'data://[', 'vbscript://a b/'])(
    'leaves the unparseable link %j out of both exports',
    (url) => {
      const [html, md] = exportsOf(url);
      expect(html).not.toContain('<A HREF');
      expect(md).not.toContain('- [');
    },
  );

  it.each(['http://a.example/', 'file:///tmp/a', 'about:blank', 'chrome://settings/'])(
    'keeps %j in both exports',
    (url) => {
      const [html, md] = exportsOf(url);
      expect(html).toContain(`HREF="${url}"`);
      expect(md).toContain(`](${url})`);
    },
  );
});
