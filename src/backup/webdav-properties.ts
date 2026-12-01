type Element = { name: string; text: string; children: Element[] };

const entities: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};
const qname = '[A-Za-z_][\\w.-]*(?::[A-Za-z_][\\w.-]*)?';
// XML 1.0 §2.3 Name, for processing-instruction targets.
const nameStart =
  ':A-Z_a-z\\xC0-\\xD6\\xD8-\\xF6\\xF8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C\\u200D' +
  '\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}';
const xmlName = `[${nameStart}][${nameStart}.0-9\\xB7\\u0300-\\u036F\\u203F\\u2040-]*`;
const attribute = `\\s+(${qname})\\s*=\\s*(?:"([^"<]*)"|'([^'<]*)')`;
// Strict lexing for mutation checks: XML 1.0 §2.3 S is only space, TAB, CR and LF.
const S = '[\\t\\n\\r ]';
const strictTag = new RegExp(
  `^(?:</${qname}${S}*>|<${qname}(?:${S}+${qname}${S}*=${S}*(?:"[^"<]*"|'[^'<]*'))*${S}*/?>)$`,
);
const pseudo = (key: string, value: string) => `${S}+${key}${S}*=${S}*(?:"${value}"|'${value}')`;
// §2.8 XMLDecl: version, then optional encoding and standalone, in that order.
const xmlDecl = new RegExp(
  `^<\\?xml${pseudo('version', '1\\.[0-9]+')}(?:${pseudo('encoding', '([A-Za-z][\\w.-]*)')})?` +
    `(?:${pseudo('standalone', '(?:yes|no)')})?${S}*\\?>$`,
);
const xmlNamespace = 'http://www.w3.org/XML/1998/namespace';
const xmlnsNamespace = 'http://www.w3.org/2000/xmlns/';
/** The encoding that bytes and media type agree on, when it is a supported one. */
export type ProvenEncoding = 'utf-8' | 'utf-16' | undefined;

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
// `strict` is false when the lenient read accepted syntax that XML 1.0 and Namespaces in XML forbid
// in the lexical subset seen here (tags, attributes, declaration, comments, text outside the root),
// or when the declared encoding is unproven or disagrees with the one the bytes were decoded as.
// `vocabulary` lists the namespaces whose element names are kept; any other element has name ''.
function document(
  xml: string,
  encoding: ProvenEncoding,
  vocabulary = ['DAV:'],
): { root?: Element; strict: boolean } {
  const root: Element = { name: '', children: [], text: '' };
  const frames = [{ tag: '', node: root, namespaces: new Map<string, string>() }];
  const token = new RegExp(
    `<!--[^]*?-->|<\\?(?![Xx][Mm][Ll][\\t\\n\\r ?])${xmlName}(?:[\\t\\n\\r ][^]*?)?\\?>|<!\\[CDATA\\[([^]*?)\\]\\]>|</(${qname})\\s*>|<(${qname})((?:${attribute})*)\\s*(/?)>|([^<]+)`,
    'yu',
  );
  const declaration = /^[\t\n\r ]*<\?xml\s+[^<>]*\?>/.exec(xml)?.[0];
  const decl = declaration === undefined ? undefined : xmlDecl.exec(declaration);
  const declared = (decl?.[1] ?? decl?.[2])?.toLowerCase();
  let strict = !!encoding && decl !== null && (declared === undefined || declared === encoding);
  token.lastIndex = declaration?.length ?? 0;
  while (token.lastIndex < xml.length) {
    const match = token.exec(xml);
    const parent = frames.at(-1);
    if (!match || !parent) return { strict: false };
    const [raw, cdata, close, open, attrs, , , , empty, content] = match;
    // §2.5: no "--" inside a comment, and it may not end in "-".
    if (raw.startsWith('<!--')) strict &&= !/--|-$/.test(raw.slice(4, -3));
    // Namespaces in XML §7: processing-instruction targets contain no colon.
    if (raw.startsWith('<?')) strict &&= !/^<\?[^\t\n\r ?]*:/.test(raw);
    if (raw.startsWith('<!--') || raw.startsWith('<?')) continue;
    if (cdata !== undefined) {
      if (frames.length === 1) return { strict: false };
      parent.node.text += cdata;
    } else if (close) {
      if (parent.tag !== close) return { strict: false };
      strict &&= strictTag.test(raw);
      frames.pop();
    } else if (open) {
      strict &&= strictTag.test(raw);
      const namespaces = new Map(parent.namespaces);
      const seen = new Set<string>();
      const prefixed: [string, string][] = [];
      for (const [, key, double, single] of (attrs ?? '').matchAll(new RegExp(attribute, 'g'))) {
        if (!key || seen.has(key)) return { strict: false };
        seen.add(key);
        strict &&= legalReferences(double ?? single ?? '');
        const value = decode(double ?? single ?? '');
        // Namespaces in XML 1.0 §3: the reserved namespace names are never the default.
        if (key === 'xmlns') {
          strict &&= value !== xmlNamespace && value !== xmlnsNamespace;
          namespaces.set('', value);
        } else if (key.startsWith('xmlns:')) {
          const prefix = key.slice(6);
          // §3: no empty prefixed binding, no xmlns prefix or name, xml only to its URI.
          strict &&=
            !!value &&
            prefix !== 'xmlns' &&
            value !== xmlnsNamespace &&
            (prefix !== 'xml') === (value !== xmlNamespace);
          namespaces.set(prefix, value);
        } else if (key.includes(':')) prefixed.push(key.split(':') as [string, string]);
      }
      // §5.3: attribute prefixes are declared, and expanded attribute names are unique.
      const expanded = prefixed.map(([p, local]) =>
        p === 'xml' ? `${xmlNamespace} ${local}` : `${namespaces.get(p)} ${local}`,
      );
      strict &&=
        prefixed.every(([p]) => p === 'xml' || namespaces.has(p)) &&
        new Set(expanded).size === expanded.length;
      const parts = open.split(':');
      const prefix = parts.length === 2 ? (parts[0] ?? '') : '';
      if (prefix && !namespaces.has(prefix)) return { strict: false };
      const name = vocabulary.includes(namespaces.get(prefix) ?? '') ? (parts.at(-1) ?? '') : '';
      const node: Element = { name, children: [], text: '' };
      parent.node.children.push(node);
      if (!empty) frames.push({ tag: open, node, namespaces });
    } else if (content) {
      if (content.includes(']]>')) return { strict: false };
      // §2.1: outside the root only raw S, checked before references are decoded.
      if (frames.length === 1) strict &&= /^[\t\n\r ]*$/.test(content);
      strict &&= legalReferences(content);
      parent.node.text += decode(content);
    }
  }
  return frames.length === 1 && root.children.length === 1 && !root.text.trim()
    ? { root: root.children[0], strict }
    : { strict: false };
}

const children = (node: Element, name: string) =>
  node.children.filter((child) => child.name === name);
const simpleText = (node: Element | undefined) => (node && !node.children.length ? node.text : '');

// XML 1.0 §2.2 Char, and the only whitespace XML treats as formatting.
const xmlChars = /^[\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]*$/u;
const xmlTrim = (s: string) => s.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
/**
 * Every character reference names a legal XML character. Only for text and attribute values: XML
 * parses no references in comments, processing instructions or CDATA (§2.4).
 */
const legalReferences = (text: string) =>
  [...text.matchAll(/&#(x[\da-f]+|\d+);/gi)].every(([, ref = '']) => {
    const n = ref[0] === 'x' || ref[0] === 'X' ? Number.parseInt(ref.slice(1), 16) : Number(ref);
    return n <= 0x10ffff && xmlChars.test(String.fromCodePoint(n));
  });

/** `encoding` is what bytes and media type prove (`propfind`); only DELETE evidence needs it. */
export function davResources(xml: string, encoding: ProvenEncoding) {
  const legal = xmlChars.test(xml); // Raw characters, everywhere in the document.
  let doc: Element | undefined;
  let strict = false;
  try {
    ({ root: doc, strict } = document(xml, encoding));
  } catch {
    return [];
  }
  if (doc?.name !== 'multistatus') return [];
  return children(doc, 'response').map((row) => {
    const hrefs = children(row, 'href');
    const href = hrefs.length === 1 ? simpleText(hrefs[0]).trim() : '';
    // For mutation checks: only XML whitespace is formatting; anything else is part of the href.
    const strictHref = hrefs.length === 1 ? xmlTrim(simpleText(hrefs[0])) : '';
    const propstats = children(row, 'status').length ? [] : children(row, 'propstat');
    const groups = propstats.map((stat) => children(stat, 'prop'));
    const names = groups.flatMap((props) => props.flatMap((p) => p.children.map((c) => c.name)));
    // Strict shape for a mutation check: one href, well-formed propstats, each DAV property once.
    const unambiguous =
      legal &&
      strict &&
      hrefs.length === 1 &&
      propstats.length > 0 &&
      propstats.every((stat, i) => {
        const status = children(stat, 'status');
        return (
          status.length === 1 &&
          groups[i]?.length === 1 &&
          // RFC 9112 §4 status-line; the reason phrase may be empty or omitted.
          /^HTTP\/\d(?:\.\d)? [1-5]\d\d(?: [\t\u0020-\u007e\u0080-\u00ff]*)?$/.test(
            xmlTrim(simpleText(status[0])),
          )
        );
      }) &&
      new Set(names.filter(Boolean)).size === names.filter(Boolean).length;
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
    // No type was reported: never proof of a file, and never a denied type that names something.
    const claims = groups
      .flatMap((props) => props.flatMap((p) => children(p, 'resourcetype')))
      .some((p) => p.children.length > 0 || p.text.trim());
    const untyped = propstats.length > 0 && types.length === 0 && !claims;
    const property = (name: string) => {
      const matches = properties.filter((p) => p.name === name);
      return matches.length === 1 ? simpleText(matches[0]) : '';
    };
    return {
      href,
      strictHref,
      file: type?.children.length === 0,
      untyped,
      collection: type?.children.some(({ name }) => name === 'collection') === true,
      etag: property('getetag').trim(),
      displayName: property('displayname'),
      // The type and tag that authorize a DELETE may only be padded with XML whitespace.
      unambiguous:
        unambiguous &&
        properties.every(
          (p) =>
            (p.name !== 'getetag' && p.name !== 'resourcetype') ||
            xmlTrim(p.text) === p.text.trim(),
        ),
    };
  });
}

/**
 * The keys of a complete S3 ListObjectsV2 answer, or undefined unless the whole document is
 * well-formed and says, in one element of its root, that nothing was left out.
 */
export function s3ListedKeys(xml: string): string[] | undefined {
  if (!xmlChars.test(xml)) return;
  try {
    const { root, strict } = document(xml, 'utf-8', [
      '',
      'http://s3.amazonaws.com/doc/2006-03-01/',
    ]);
    if (!root || !strict || root.name !== 'ListBucketResult') return;
    const truncated = children(root, 'IsTruncated');
    if (truncated.length !== 1 || xmlTrim(simpleText(truncated[0])) !== 'false') return;
    if (children(root, 'NextContinuationToken').length) return;
    const keys = children(root, 'Contents').map((row) => {
      const key = children(row, 'Key');
      return key.length === 1 ? simpleText(key[0]) : '';
    });
    return keys.includes('') ? undefined : keys;
  } catch {}
}
