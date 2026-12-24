// What chat.css promises and nothing else can check: its colours are the theme's, a finger on the
// list pans it, and the list is as tall as its rows. happy-dom has no layout, so the sheet is read as
// text; scale.test.ts holds its sizes.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { parse, type Declaration, type Rule } from 'postcss';
import { afterEach, describe, expect, it } from 'vitest';
import { TAB_COLOR_NAMES } from '@palmux/shared';
import { MessageList } from './MessageList';

const declarations: { selectors: string[]; prop: string; value: string }[] = [];
parse(readFileSync(join(__dirname, 'chat.css'), 'utf8')).walkDecls((decl: Declaration) => {
  declarations.push({
    selectors: (decl.parent as Rule).selectors,
    prop: decl.prop,
    value: decl.value,
  });
});

afterEach(cleanup);

describe('chat.css', () => {
  it('takes every colour from the theme', () => {
    const tokens = [
      'base',
      'mantle',
      'surface',
      'text',
      'subtext',
      'accent',
      'accent-alt',
      'accent-ink',
    ];
    const known = new Set([
      ...tokens.map((name) => `--t-${name}`),
      ...TAB_COLOR_NAMES.map((name) => `--tab-c-${name}`),
    ]);
    for (const { prop, value } of declarations) {
      expect(value, `${prop}: ${value}`).not.toMatch(/#[\da-f]{3,8}\b|\b(?:rgb|hsl|oklch)a?\(/i);
      for (const [name] of value.matchAll(/--(?:t|tab-c)-[a-z-]+/g)) expect(known).toContain(name);
      if (/^(?:color|background|border(?:-(?!radius)\w+)?|outline)$/.test(prop)) {
        expect(value, prop).toMatch(/var\(--(?:t|tab-c)-/);
      }
    }
  });

  it('leaves a touch on the messages to the browser, which pans them', () => {
    const touching = declarations.filter(({ prop }) => prop === 'touch-action');
    expect(touching.length).toBeGreaterThan(0);
    for (const { selectors } of touching) {
      for (const selector of selectors) expect(selector).toMatch(/^\.composer-bar\b/);
    }
  });

  // Against react-window's real elements: the rule leans on them, and an upgrade could move them.
  it('lets nothing but the rows’ own height size the list', () => {
    render(<MessageList rows={[{ kind: 'user', text: 'hello' }]} />);
    const hidden = declarations
      .filter(({ prop, value }) => prop === 'display' && value === 'none')
      .flatMap(({ selectors }) => selectors);
    const spacers = [...screen.getByTestId('chat-list').children].filter(
      (child) =>
        (child as HTMLElement).dataset['testid'] !== 'chat-extent' &&
        child.getAttribute('aria-hidden') === 'true',
    );
    expect(spacers).toHaveLength(1);
    expect(hidden.some((selector) => spacers[0]?.matches(selector))).toBe(true);
    expect(hidden.some((selector) => screen.getByTestId('chat-extent').matches(selector))).toBe(
      false,
    );
  });
});
