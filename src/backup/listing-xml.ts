type Element = { name: string; text: string; children: Element[] };

const entities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};
// XML 1.0 §2.3 Name characters, without the colon (Namespaces in XML NCName).
const ncStart =
  'A-Z_a-z\\xC0-\\xD6\\xD8-\\xF6\\xF8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C\\u200D' +
  '\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}';
const ncRest = `${ncStart}.0-9\\xB7\\u0300-\\u036F\\u203F\\u2040-`;
const ncName = `[${ncStart}][${ncRest}]*`;
const qname = `${ncName}(?::${ncName})?`;
// For processing-instruction targets.
const xmlName = `[:${ncStart}][:${ncRest}]*`;
const attribute = `\\s+(${qname})\\s*=\\s*(?:"([^"<]*)"|'([^'<]*)')`;
// XML 1.0 §2.2 Char, for both literal text and character references.
const invalidChar = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

function decode(value: string, strictChars: boolean): string {
  return value.replace(/&([^;]*);|&/g, (_, entity: string | undefined) => {
    if (entity && Object.hasOwn(entities, entity)) return entities[entity] ?? '';
    if (entity && /^#(?:\d+|x[\da-fA-F]+)$/.test(entity)) {
      const n = entity[1] === 'x' ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      if (n > 0 && n <= 0x10ffff) {
        const char = String.fromCodePoint(n);
        if (!strictChars || !invalidChar.test(char)) return char;
      }
    }
    throw new Error('Invalid XML entity');
  });
}

// The MV3 worker has no DOMParser. Element names are kept in the listing's namespace.
function document(
  xml: string,
  { namespace, strictChars = false }: { namespace?: string; strictChars?: boolean },
): Element | undefined {
  if (strictChars && invalidChar.test(xml)) return;
  const root: Element = { name: '', children: [], text: '' };
  const frames = [{ tag: '', node: root, namespaces: new Map<string, string>() }];
  const token = new RegExp(
    `<!--[^]*?-->|<!DOCTYPE[\\t\\n\\r ]+${qname}[\\t\\n\\r ]*>|<\\?(?![Xx][Mm][Ll][\\t\\n\\r ?])${xmlName}(?:[\\t\\n\\r ][^]*?)?\\?>|<!\\[CDATA\\[([^]*?)\\]\\]>|</(${qname})\\s*>|<(${qname})((?:${attribute})*)\\s*(/?)>|([^<]+)`,
    'yu',
  );
  const prolog = /^[\t\n\r ]*(?:<\?xml\s+[^<>]*\?>)?/.exec(xml)?.[0];
  token.lastIndex = prolog?.length ?? 0;
  let doctype = false;
  while (token.lastIndex < xml.length) {
    const match = token.exec(xml);
    const parent = frames.at(-1);
    if (!match || !parent) return;
    const [raw, cdata, close, open, attrs, , , , empty, content] = match;
    // A bare DOCTYPE (no external ID or internal subset) declares nothing; dev's listing accepted
    // one anywhere in the prolog (XML 1.0 §2.8), so once, before the root element.
    if (raw.startsWith('<!D')) {
      if (doctype || root.children.length) return;
      doctype = true;
      continue;
    }
    if (raw.startsWith('<!--') || raw.startsWith('<?')) continue;
    if (cdata !== undefined) {
      if (frames.length === 1) return;
      parent.node.text += cdata;
    } else if (close) {
      if (parent.tag !== close) return;
      frames.pop();
    } else if (open) {
      const namespaces = new Map(parent.namespaces);
      const seen = new Set<string>();
      for (const [, key, double, single] of (attrs ?? '').matchAll(new RegExp(attribute, 'gu'))) {
        if (!key || seen.has(key)) return;
        seen.add(key);
        const value = decode(double ?? single ?? '', strictChars);
        if (key === 'xmlns') namespaces.set('', value);
        else if (key.startsWith('xmlns:')) namespaces.set(key.slice(6), value);
      }
      const parts = open.split(':');
      const prefix = parts.length === 2 ? (parts[0] ?? '') : '';
      if (prefix && !namespaces.has(prefix)) return;
      const uri = namespaces.get(prefix) ?? '';
      namespace ??= uri;
      const name = uri === namespace ? (parts.at(-1) ?? '') : '';
      const node: Element = { name, children: [], text: '' };
      parent.node.children.push(node);
      if (!empty) frames.push({ tag: open, node, namespaces });
    } else if (content) {
      if (content.includes(']]>')) return;
      parent.node.text += decode(content, strictChars);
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
    doc = document(xml, { namespace: 'DAV:' });
  } catch {
    return [];
  }
  if (doc?.name !== 'multistatus') return [];
  return children(doc, 'response').map((row) => {
    const hrefs = children(row, 'href');
    const href = hrefs.length === 1 ? simpleText(hrefs[0]).trim() : '';
    const propstats = children(row, 'status').length ? [] : children(row, 'propstat');
    const groups = propstats.map((stat) => children(stat, 'prop'));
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
    // No type was reported (or only an href, as dev accepted): never proof of a file, and never a
    // denied type that names something, nor a response-level status.
    const claims = groups
      .flatMap((props) => props.flatMap((p) => children(p, 'resourcetype')))
      .some((p) => p.children.length > 0 || p.text.trim());
    const untyped = !children(row, 'status').length && types.length === 0 && !claims;
    const property = (name: string) => {
      const matches = properties.filter((p) => p.name === name);
      return matches.length === 1 ? simpleText(matches[0]) : '';
    };
    return {
      href,
      file: type?.children.length === 0,
      untyped,
      collection: type?.children.some(({ name }) => name === 'collection') === true,
      etag: property('getetag').trim(),
      displayName: property('displayname'),
    };
  });
}

export function s3ListPage(xml: string) {
  let doc: Element | undefined;
  try {
    doc = document(xml, { strictChars: true });
  } catch {
    return;
  }
  if (doc?.name !== 'ListBucketResult' || doc.text.trim()) return;
  const field = (node: Element, name: string) => {
    const matches = children(node, name);
    return matches.length === 1 ? simpleText(matches[0]) : '';
  };
  return {
    truncated: field(doc, 'IsTruncated').trim(),
    next: field(doc, 'NextContinuationToken'),
    keys: children(doc, 'Contents')
      .flatMap((content) => children(content, 'Key').map(simpleText))
      .filter(Boolean),
  };
}
