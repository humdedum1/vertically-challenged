type Element = { name: string; text: string; children: Element[] };

const entities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};
const qname = '[A-Za-z_][\\w.-]*(?::[A-Za-z_][\\w.-]*)?';
const attribute = `\\s+(${qname})\\s*=\\s*(?:"([^"<]*)"|'([^'<]*)')`;

function decode(value: string): string {
  return value.replace(/&([^;]*);|&/g, (_, entity: string | undefined) => {
    if (entity && Object.hasOwn(entities, entity)) return entities[entity] ?? '';
    if (entity && /^#(?:\d+|x[\da-f]+)$/i.test(entity)) {
      const n = entity[1] === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      if (n > 0 && n <= 0x10ffff) return String.fromCodePoint(n);
    }
    throw new Error('Invalid XML entity');
  });
}

// The MV3 worker has no DOMParser. Unsupported XML leaves the resource type unverified.
function document(xml: string): Element | undefined {
  const root: Element = { name: '', children: [], text: '' };
  const frames = [{ tag: '', node: root, namespaces: new Map<string, string>() }];
  const token = new RegExp(
    `<!--[^]*?-->|<!\\[CDATA\\[([^]*?)\\]\\]>|</(${qname})\\s*>|<(${qname})((?:${attribute})*)\\s*(/?)>|([^<]+)`,
    'y',
  );
  token.lastIndex = /^[\t\n\r ]*<\?xml\s+[^<>]*\?>/.exec(xml)?.[0].length ?? 0;
  while (token.lastIndex < xml.length) {
    const match = token.exec(xml);
    const parent = frames.at(-1);
    if (!match || !parent) return;
    const [raw, cdata, close, open, attrs, , , , empty, content] = match;
    if (raw.startsWith('<!--')) continue;
    if (cdata !== undefined) {
      if (frames.length === 1) return;
      parent.node.text += cdata;
    } else if (close) {
      if (parent.tag !== close) return;
      frames.pop();
    } else if (open) {
      const namespaces = new Map(parent.namespaces);
      const seen = new Set<string>();
      for (const [, key, double, single] of (attrs ?? '').matchAll(new RegExp(attribute, 'g'))) {
        if (!key || seen.has(key)) return;
        seen.add(key);
        const value = decode(double ?? single ?? '');
        if (key === 'xmlns') namespaces.set('', value);
        else if (key.startsWith('xmlns:')) namespaces.set(key.slice(6), value);
      }
      const parts = open.split(':');
      const prefix = parts.length === 2 ? (parts[0] ?? '') : '';
      if (prefix && !namespaces.has(prefix)) return;
      const name = namespaces.get(prefix) === 'DAV:' ? (parts.at(-1) ?? '') : '';
      const node: Element = { name, children: [], text: '' };
      parent.node.children.push(node);
      if (!empty) frames.push({ tag: open, node, namespaces });
    } else if (content) {
      if (content.includes(']]>')) return;
      parent.node.text += decode(content);
    }
  }
  return frames.length === 1 && root.children.length === 1 && !root.text.trim()
    ? root.children[0]
    : undefined;
}

const children = (node: Element, name: string) =>
  node.children.filter((child) => child.name === name);
const simpleText = (node: Element | undefined) => (node && !node.children.length ? node.text : '');

export function davResources(xml: string) {
  let doc: Element | undefined;
  try {
    doc = document(xml);
  } catch {
    return [];
  }
  if (doc?.name !== 'multistatus') return [];
  return children(doc, 'response').map((row) => {
    const hrefs = children(row, 'href');
    const href = hrefs.length === 1 ? simpleText(hrefs[0]).trim() : '';
    const propstats = children(row, 'status').length ? [] : children(row, 'propstat');
    const properties = propstats.flatMap((stat) => {
      const statuses = children(stat, 'status');
      const props = children(stat, 'prop');
      if (statuses.length !== 1 || props.length !== 1 || !props[0]) return [];
      return /^HTTP\/\d(?:\.\d)? 2\d\d(?: |$)/.test(simpleText(statuses[0]).trim())
        ? props[0].children
        : [];
    });
    const types = properties.filter(({ name }) => name === 'resourcetype');
    const type = types.length === 1 && !types[0]?.text.trim() ? types[0] : undefined;
    const property = (name: string) => {
      const matches = properties.filter((p) => p.name === name);
      return matches.length === 1 ? simpleText(matches[0]) : '';
    };
    return {
      href,
      file: type?.children.length === 0,
      collection: type?.children.some(({ name }) => name === 'collection') === true,
      etag: property('getetag').trim(),
      displayName: property('displayname'),
    };
  });
}
