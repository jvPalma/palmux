// The dot that says a terminal wants the owner: a program there waits for an answer, has finished, or
// rang the bell. Working and none draw nothing, so a strip or a list marks only what needs a look.

import type { AttentionState, TabAttention } from '@palmux/shared';

const MARKS: { [K in AttentionState]: { label: string; color: string } | null } = {
  none: null,
  working: null,
  waiting: { label: 'Waiting', color: 'var(--tab-c-yellow)' },
  done: { label: 'Done', color: 'var(--tab-c-green)' },
  bell: { label: 'Bell', color: 'var(--t-accent)' },
};

export const AttentionMark = ({ attention }: { attention?: TabAttention | undefined }) => {
  const mark = attention && MARKS[attention.state];
  if (!mark) return null;
  const label = attention.message ? `${mark.label}: ${attention.message}` : mark.label;
  return (
    <span
      className="ui-attention"
      // Inline: two of the three are tab hues, and the kit sheet names kit tokens only.
      style={{ background: mark.color }}
      role="img"
      aria-label={label}
      title={label}
      data-testid="attention-mark"
      data-state={attention.state}
    />
  );
};
