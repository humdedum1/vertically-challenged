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

function decode(value: string, strictChars = false): string {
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
function davDocument(xml: string): Element | undefined {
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
        const value = decode(double ?? single ?? '');
        if (key === 'xmlns') namespaces.set('', value);
        else if (key.startsWith('xmlns:')) namespaces.set(key.slice(6), value);
      }
      const parts = open.split(':');
      const prefix = parts.length === 2 ? (parts[0] ?? '') : '';
      if (prefix && !namespaces.has(prefix)) return;
      const uri = namespaces.get(prefix) ?? '';
      const name = uri === 'DAV:' ? (parts.at(-1) ?? '') : '';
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
    doc = davDocument(xml);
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

const s3Namespace = 'http://s3.amazonaws.com/doc/2006-03-01/';
const s3Unreadable = () => new Error('the S3 server returned a listing that could not be read');
const xmlSpace = (value: string) => value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');

function decodeS3Xml(bytes: Uint8Array, contentType: string | null): string {
  const bom = (bytes[0] ?? 0) * 256 + (bytes[1] ?? 0);
  const encoding = bom === 0xfeff ? 'utf-16be' : bom === 0xfffe ? 'utf-16le' : 'utf-8';
  const agrees = (label: string) =>
    label.toLowerCase() === encoding || (encoding !== 'utf-8' && label.toLowerCase() === 'utf-16');
  const xml = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  const declaration = /^<\?xml[\t\n\r ][^?]*?\?>/.exec(xml)?.[0];
  const declared = declaration?.match(
    /[\t\n\r ]encoding[\t\n\r ]*=[\t\n\r ]*(['"])([^'"]*)\1/,
  )?.[2];
  if (declared !== undefined && !agrees(declared)) throw s3Unreadable();

  const params = /;[\t ]*(?:([^=;\s,]+)[\t ]*=[\t ]*(?:"((?:\\.|[^"\\])*)"|([^;\s",]+))[\t ]*)?/y;
  let index = contentType?.indexOf(';') ?? -1;
  let charset = false;
  while (contentType && index >= 0 && index < contentType.length) {
    params.lastIndex = index;
    const match = params.exec(contentType);
    if (!match) throw s3Unreadable();
    index = params.lastIndex;
    if (match[1]?.toLowerCase() !== 'charset') continue;
    const label = match[2]?.replace(/\\(.)/g, '$1') ?? match[3] ?? '';
    if (charset || !agrees(label)) throw s3Unreadable();
    charset = true;
  }
  return xml;
}

function s3Root(root: globalThis.Element | null): root is globalThis.Element {
  return (
    root?.localName === 'ListBucketResult' &&
    (root.namespaceURI === null || root.namespaceURI === s3Namespace)
  );
}

function legacyS3Keys(xml: string, parser: DOMParser): string[] {
  // Older servers could return bare Key tags even in a malformed listing. Only a recognizable
  // first page can offer these candidates, and they never establish completion or pagination.
  const opening = /^[\t\n\r ]*(<ListBucketResult(?=[\t\n\r >])[^<>]*?)>/.exec(xml)?.[1];
  if (
    !opening ||
    !s3Root(parser.parseFromString(`${opening}/>`, 'application/xml').documentElement)
  )
    return [];
  return Array.from(xml.matchAll(/<Key>([^<]+)<\/Key>/g), ([, raw = '']) => {
    try {
      return invalidChar.test(raw) ? '' : decode(raw, true);
    } catch {
      return '';
    }
  }).filter(Boolean);
}

export function s3ListPage(bytes: Uint8Array, contentType: string | null, first: boolean) {
  let xml: string;
  try {
    xml = decodeS3Xml(bytes, contentType);
  } catch {
    throw s3Unreadable();
  }
  const markup = /<!--.*?-->|<\?.*?\?>|<!\[CDATA\[.*?\]\]>|<!DOCTYPE/gs;
  for (const [token] of xml.matchAll(markup)) {
    if (token === '<!DOCTYPE') throw s3Unreadable();
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(xml, 'application/xml');
  const root = doc.documentElement;
  if (
    !s3Root(root) ||
    doc.getElementsByTagNameNS(
      'http://www.mozilla.org/newlayout/xml/parsererror.xml',
      'parsererror',
    ).length ||
    // Chromium can keep the partial listing root and insert an XHTML parse error into it.
    doc.getElementsByTagNameNS('http://www.w3.org/1999/xhtml', 'parsererror').length
  ) {
    const keys = first ? legacyS3Keys(xml.replace(markup, ' '), parser) : [];
    if (keys.length) return { keys };
    throw s3Unreadable();
  }
  const own = (node: globalThis.Element, name: string, namespace = root.namespaceURI) =>
    Array.from(node.children).filter(
      (child) => child.namespaceURI === namespace && child.localName === name,
    );
  const field = (nodes: globalThis.Element[]) =>
    nodes.length === 1 && !nodes[0]?.children.length ? (nodes[0]?.textContent ?? '') : '';
  const rows = own(root, 'Contents');
  const keys = rows.map((row) => field(own(row, 'Key'))).filter(Boolean);
  const bareKeys = [...own(root, 'Key'), ...(first && root.prefix ? own(root, 'Key', null) : [])];
  const legacyRows = root.prefix ? own(root, 'Contents', null) : [];
  const counts = own(root, 'KeyCount');
  const count = xmlSpace(field(counts));
  const truncated = xmlSpace(field(own(root, 'IsTruncated')));
  const tokens = own(root, 'NextContinuationToken');
  const next = field(tokens);
  if (
    bareKeys.length ||
    legacyRows.length ||
    keys.length !== rows.length ||
    Array.from(root.childNodes).some(
      (node) => (node.nodeType === 3 || node.nodeType === 4) && xmlSpace(node.nodeValue ?? ''),
    ) ||
    (counts.length && (!/^\d+$/.test(count) || Number(count) !== keys.length)) ||
    tokens.length > 1 ||
    tokens[0]?.children.length ||
    (truncated === 'false' && next)
  ) {
    const legacy = first ? bareKeys.map((key) => field([key])) : [];
    // Only page one may offer unqualified keys as restore candidates.
    if (first && root.prefix) {
      for (const row of [...rows, ...legacyRows]) {
        if (!own(row, 'Key').length) legacy.push(field(own(row, 'Key', null)));
      }
    }
    return { keys: [...keys, ...legacy.filter(Boolean)] };
  }
  return { keys, truncated, next };
}
