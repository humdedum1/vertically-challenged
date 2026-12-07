import { SaxesParser } from 'saxes';
import { afterEach, beforeEach, vi } from 'vitest';

type Node = { nodeType: number; nodeValue: string };
type Element = {
  localName: string;
  namespaceURI: string | null;
  prefix: string | null;
  childNodes: Node[];
  children: Element[];
  textContent: string;
};

// Unit tests run in Node. The loopback browser fixtures also exercise the native XML parser.
class TestDOMParser {
  parseFromString(xml: string) {
    const parser = new SaxesParser({ xmlns: true });
    const stack: Element[] = [];
    let documentElement: Element | null = null;
    parser.on('opentag', (tag) => {
      const element: Element = {
        localName: tag.local,
        namespaceURI: tag.uri || null,
        prefix: tag.prefix || null,
        childNodes: [],
        children: [],
        textContent: '',
      };
      const parent = stack.at(-1);
      if (parent) parent.children.push(element);
      else documentElement = element;
      stack.push(element);
    });
    const text = (nodeType: number, nodeValue: string) => {
      stack.at(-1)?.childNodes.push({ nodeType, nodeValue });
      for (const element of stack) element.textContent += nodeValue;
    };
    parser.on('text', (value) => text(3, value));
    parser.on('cdata', (value) => text(4, value));
    parser.on('closetag', () => stack.pop());
    try {
      parser.write(xml).close();
    } catch {
      documentElement = null;
    }
    return { documentElement, getElementsByTagNameNS: () => [] };
  }
}

beforeEach(() => vi.stubGlobal('DOMParser', TestDOMParser));
afterEach(() => vi.unstubAllGlobals());
