// What the mark says and what it draws: a dot for each state the owner should look at, none for the
// rest, and a label that carries the program's own message.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { render, screen } from '@testing-library/react';
import { parse } from 'postcss';
import { describe, expect, it } from 'vitest';
import type { AttentionState, TabAttention } from '@palmux/shared';
import { AttentionMark } from './AttentionMark';

const draw = (attention?: TabAttention) => render(<AttentionMark attention={attention} />);
const mark = () => screen.getByTestId('attention-mark');

describe('AttentionMark', () => {
  it.each<[AttentionState, string, string]>([
    ['waiting', 'Waiting', 'var(--tab-c-yellow)'],
    ['done', 'Done', 'var(--tab-c-green)'],
    ['bell', 'Bell', 'var(--t-accent)'],
  ])('draws %s as a labelled dot in its color', (state, label, color) => {
    draw({ state });
    expect(mark()).toHaveAttribute('role', 'img');
    expect(mark()).toHaveAccessibleName(label);
    expect(mark()).toHaveAttribute('data-state', state);
    expect(mark().style.background).toBe(color);
  });

  it('carries the message in its label and in its tooltip', () => {
    draw({ state: 'waiting', message: 'Permission: Bash' });
    expect(mark()).toHaveAccessibleName('Waiting: Permission: Bash');
    expect(mark()).toHaveAttribute('title', 'Waiting: Permission: Bash');
  });

  it.each<[string, TabAttention | undefined]>([
    ['no attention', undefined],
    ['none', { state: 'none' }],
    ['working', { state: 'working', message: 'running tests' }],
  ])('draws nothing for %s', (_, attention) => {
    const { container } = draw(attention);
    expect(container).toBeEmptyDOMElement();
  });

  // A mark that could stretch or shrink would change the pill or row that holds it.
  it('is a round 8px dot that keeps its size in any flex row', () => {
    const declared: { [prop: string]: string } = {};
    parse(readFileSync(join(__dirname, 'ui.css'), 'utf8')).walkRules('.ui-attention', (rule) => {
      rule.walkDecls((d) => void (declared[d.prop] = d.value));
    });
    expect(declared).toEqual({
      flex: '0 0 auto',
      width: 'var(--sp-2)',
      height: 'var(--sp-2)',
      'border-radius': '50%',
    });
  });
});
