import { readFileSync } from 'node:fs';
import { parse } from 'svelte/compiler';
import { expect, it } from 'vitest';

it('disables the Settings section transition when reduced motion is preferred', () => {
  const source = readFileSync(
    new URL('../src/sidepanel/panels/SettingsPanel.svelte', import.meta.url),
    'utf8',
  );
  const { css } = parse(source, { modern: true });
  const reducedMotion = css?.children.find(
    (node) =>
      node.type === 'Atrule' &&
      node.name === 'media' &&
      /^\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)$/.test(node.prelude),
  );
  const detailsSelector =
    /^:global\(:root:not\(\s*\[data-motion="full"\]\s*\)\)\s+details::details-content$/;
  const disablesDetailsTransition = reducedMotion?.block?.children.some(
    (node) =>
      node.type === 'Rule' &&
      node.prelude.children.some((selector) =>
        detailsSelector.test(source.slice(selector.start, selector.end)),
      ) &&
      node.block.children.some(
        (declaration) =>
          declaration.type === 'Declaration' &&
          declaration.property === 'transition' &&
          declaration.value === 'none',
      ),
  );

  expect(disablesDetailsTransition, 'reduced-motion override for details::details-content').toBe(
    true,
  );
});
