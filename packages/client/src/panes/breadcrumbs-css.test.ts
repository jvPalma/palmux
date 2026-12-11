// The stylesheet half of the breadcrumb bar: one line that scrolls sideways, inside a header that
// has no room for a second row. happy-dom has no layout, so the rules are read as text.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, Rule } from 'postcss';
import { describe, expect, it } from 'vitest';

const sheet = parse(readFileSync(join(__dirname, 'breadcrumbs.css'), 'utf8'));
const valueOf = (selector: string, prop: string): string | undefined => {
  let found: string | undefined;
  sheet.walkRules((rule: Rule) => {
    if (!rule.selectors.includes(selector)) return;
    rule.walkDecls(prop, (d) => {
      found = d.value;
    });
  });
  return found;
};

describe('the bar', () => {
  it('is one line that takes the spare room of the header and scrolls sideways', () => {
    expect(valueOf('.bc', 'flex')).toBe('1 1 auto');
    expect(valueOf('.bc', 'min-width')).toBe('0');
    expect(valueOf('.bc', 'overflow-x')).toBe('auto');
    expect(valueOf('.bc', 'white-space')).toBe('nowrap');
    // A scrollbar would add a row to a header of one.
    expect(valueOf('.bc', 'scrollbar-width')).toBe('none');
    expect(valueOf('.bc::-webkit-scrollbar', 'display')).toBe('none');
  });

  it('lays the crumbs in a row as wide as they are, so the bar has something to scroll', () => {
    expect(valueOf('.bc-list', 'display')).toBe('flex');
    expect(valueOf('.bc-list', 'width')).toBe('max-content');
    expect(valueOf('.bc-item', 'flex')).toBe('none');
  });

  it('draws the file in the text colour and the folders in the secondary one', () => {
    expect(valueOf('.bc', 'color')).toBe('var(--t-subtext)');
    expect(valueOf('.bc-file', 'color')).toBe('var(--t-text)');
  });

  it('keeps the focus ring inside the crumb, which the bar would otherwise clip', () => {
    expect(valueOf('button.bc-crumb:focus-visible', 'outline-offset')).toBe('-2px');
  });
});
