// The stylesheet half of the markdown viewer: where the scrollbar sits, and that the prose is
// coloured from the theme tokens. happy-dom has no layout and no cascade worth trusting, so the
// rules are read as text, as tab-strip-css.test.ts and groups-css.test.ts do. A rule's value is
// the LAST declaration that names the exact selector, which is how this sheet is written: a
// selector list is one rule, and a later block on the same selector overrides an earlier one.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, Rule, type Declaration } from 'postcss';
import { afterEach, describe, expect, it } from 'vitest';
import { COLOR_PROFILES, applyThemeTokens } from '../settings/themes';

const sheet = parse(readFileSync(join(__dirname, '../index.css'), 'utf8'));

interface Decl {
  selectors: string[];
  prop: string;
  value: string;
  /** True when the rule sits under an at-rule (a media query), which is not the base rule. */
  nested: boolean;
}

const decls: Decl[] = [];
sheet.walkDecls((d: Declaration) => {
  const rule = d.parent;
  if (!(rule instanceof Rule)) return;
  decls.push({
    selectors: rule.selectors.map((s) => s.replace(/\s+/g, ' ').trim()),
    prop: d.prop,
    value: d.value.replace(/\s+/g, ' ').trim(),
    nested: rule.parent?.type === 'atrule',
  });
});

/** The value a selector ends with for a property, or undefined if nothing declares it. */
const valueOf = (selector: string, prop: string): string | undefined =>
  decls.findLast((d) => !d.nested && d.prop === prop && d.selectors.includes(selector))?.value;

const mobileValueOf = (selector: string, prop: string): string | undefined =>
  decls.findLast((d) => d.selectors.includes(selector) && d.prop === prop)?.value;

describe('the scroller and the column', () => {
  it('scrolls on a wrapper that spans the pane, so the bar is at the pane edge', () => {
    expect(valueOf('.md-scroll', 'overflow-y')).toBe('auto');
    expect(valueOf('.md-scroll', 'flex')).toBe('1 1 auto');
    expect(valueOf('.md-scroll', 'min-height')).toBe('0');
    // Nothing narrows the scroller: a max-width or a margin on it would put the bar back
    // beside the text.
    for (const prop of ['max-width', 'width', 'margin', 'padding']) {
      expect(valueOf('.md-scroll', prop), prop).toBeUndefined();
    }
  });

  it('wears the shared thumb colour, and no bar on a phone', () => {
    expect(valueOf('.md-scroll', 'scrollbar-width')).toBe('thin');
    expect(valueOf('.md-scroll', 'scrollbar-color')).toBe('var(--ui-scroll-thumb) transparent');
    expect(
      decls.find((d) => d.selectors.includes(":root[data-mobile='true'] .md-scroll"))?.value,
    ).toBe('none');
  });

  it('leaves the column as a centred, bounded box that does not scroll', () => {
    expect(valueOf('.md-body', 'max-width')).toBe('820px');
    // A block fills its scroller. A fixed width would pin it to the pane, and the old 100% was
    // a workaround for a flex item that this is not any more.
    expect(valueOf('.md-body', 'width')).toBeUndefined();
    expect(valueOf('.md-scroll', 'display')).toBeUndefined();
    expect(valueOf('.md-body', 'margin')).toBe('0 auto');
    for (const prop of ['overflow', 'overflow-y', 'flex', 'min-height']) {
      expect(valueOf('.md-body', prop), prop).toBeUndefined();
    }
  });
});

describe('lists', () => {
  // The bundle's reset takes every marker off, so the prose has to ask for its own.
  it('asks for bullets and numbers, and a task item drops its own', () => {
    expect(valueOf('.md-body ul', 'list-style')).toBe('disc');
    expect(valueOf('.md-body ul ul', 'list-style')).toBe('circle');
    expect(valueOf('.md-body ol', 'list-style')).toBe('decimal');
    expect(valueOf(".md-body li:has(> input[type='checkbox'])", 'list-style')).toBe('none');
  });
});

describe('colours come from the theme tokens', () => {
  it('colours the two title levels with the accent and the rest with the text', () => {
    expect(valueOf('.md-body h1', 'color')).toBe('var(--t-accent)');
    expect(valueOf('.md-body h2', 'color')).toBe('var(--t-accent)');
    for (const h of ['h3', 'h4', 'h5', 'h6']) {
      expect(valueOf(`.md-body ${h}`, 'color'), h).toBe('var(--t-text)');
    }
  });

  it('gives a link the accent, and a hover that is a different step of it', () => {
    expect(valueOf('.md-body a', 'color')).toBe('var(--t-accent)');
    const hover = valueOf('.md-body a:hover', 'color');
    expect(hover).toMatch(/^color-mix\(in srgb, var\(--t-accent\) \d+%, var\(--t-text\)\)$/);
  });

  it('sets inline code on the surface in its own derived colour, with no frame of its own', () => {
    expect(valueOf('.md-body code', 'background')).toBe('var(--t-surface)');
    // Exactly the published colour, with no mix on top: the contrast test below measures that colour.
    expect(valueOf('.md-body code', 'color')).toBe('var(--md-code-fg)');
    expect(valueOf('.md-body code', 'border')).toBeUndefined();
    // A fenced block keeps its own ground and the text colour.
    expect(valueOf('.md-body pre code', 'background')).toBe('transparent');
    expect(valueOf('.md-body pre code', 'color')).toBe('var(--t-text)');
  });

  it('draws a quote with an accent rule and subtext, a table header on the mantle', () => {
    expect(valueOf('.md-body blockquote', 'border-left')).toBe('3px solid var(--t-accent)');
    expect(valueOf('.md-body blockquote', 'color')).toBe('var(--t-subtext)');
    expect(valueOf('.md-body thead th', 'background')).toBe('var(--t-mantle)');
    expect(valueOf('.md-body th', 'border')).toBe('1px solid var(--t-surface)');
    expect(valueOf('.md-body td', 'border')).toBe('1px solid var(--t-surface)');
    expect(valueOf('.md-body hr', 'border-top')).toBe('1px solid var(--t-surface)');
  });

  it('themes the task checkbox with the accent', () => {
    expect(valueOf(".md-body input[type='checkbox']", 'accent-color')).toBe('var(--t-accent)');
  });

  it('holds no colour literal anywhere in the viewer rules', () => {
    const literal = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
    const offenders = decls
      .filter((d) => d.selectors.some((s) => /(^|[ >+~])\.md-/.test(s)))
      .filter((d) => literal.test(d.value))
      .map((d) => `${d.selectors.join(', ')} { ${d.prop}: ${d.value} }`);
    expect(offenders).toEqual([]);
  });

  it('keeps the mobile override of the scrollbar in the same sheet', () => {
    expect(mobileValueOf('.md-scroll', 'scrollbar-width')).toBeDefined();
  });
});

// WCAG 2 contrast, written out here rather than imported, so the check does not share a mistake with
// the derivation it checks.
const channel = (c: number): number => {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const relativeLuminance = (hex: string): number => {
  const n = Number.parseInt(hex.slice(1), 16);
  return (
    0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255)
  );
};
const contrast = (a: string, b: string): number => {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x) as [
    number,
    number,
  ];
  return (hi + 0.05) / (lo + 0.05);
};

describe('inline code contrast', () => {
  afterEach(() => document.documentElement.removeAttribute('style'));

  // The ANSI red mixed 60% toward the text read as low as 2.8:1 on a light theme's chip. Plain text on
  // the surface is under 4.5:1 in both Solarized themes too, so the colour is derived per theme.
  it.each(COLOR_PROFILES.map((p) => [p.id, p] as const))(
    'reads at 4.5:1 or more on its chip in %s',
    (_id, profile) => {
      applyThemeTokens(profile);
      const style = document.documentElement.style;
      const fg = style.getPropertyValue('--md-code-fg');
      const chip = style.getPropertyValue('--t-surface');
      expect(fg).toMatch(/^#[0-9a-f]{6}$/);
      expect(contrast(fg, chip)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it("ships the default theme's colour before any theme is applied", () => {
    const root = parse(readFileSync(join(__dirname, '../index.css'), 'utf8'));
    let shipped: string | undefined;
    root.walkRules(':root', (rule) =>
      rule.walkDecls('--md-code-fg', (d) => {
        shipped = d.value;
      }),
    );
    applyThemeTokens(COLOR_PROFILES[0]!);
    expect(shipped).toBe(document.documentElement.style.getPropertyValue('--md-code-fg'));
  });
});
