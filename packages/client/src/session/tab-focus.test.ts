// The request a gesture parks for the pane that shows its tab.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { onTabFocusRequest, requestTabFocus, resetTabFocus, takeTabFocus } from './tab-focus';

afterEach(() => resetTabFocus());

describe('a tab focus request', () => {
  it('is taken once, and only by the tab it names', () => {
    requestTabFocus('3');
    expect(takeTabFocus('2')).toBe(false);
    expect(takeTabFocus('3')).toBe(true);
    expect(takeTabFocus('3')).toBe(false);
  });

  it('is replaced by a newer one', () => {
    requestTabFocus('3');
    requestTabFocus('4');
    expect(takeTabFocus('3')).toBe(false);
    expect(takeTabFocus('4')).toBe(true);
  });

  it('tells every listener, so a pane already showing the tab can take it at once', () => {
    const listener = vi.fn();
    const stop = onTabFocusRequest(listener);
    requestTabFocus('3');
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
    requestTabFocus('4');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  // An editor loads Monaco seconds after it was asked for: a press elsewhere meanwhile means the
  // user moved on, and the late editor must not take the keyboard back.
  it('is dropped by a press anywhere', () => {
    requestTabFocus('3');
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(takeTabFocus('3')).toBe(false);
    requestTabFocus('4');
    expect(takeTabFocus('4')).toBe(true);
  });

  // A double-click on a pill renames it: the terminal that mounts after the input took focus must
  // not take it back. A terminal's or an editor's own input surface is the target, not "elsewhere".
  it('is dropped when focus lands in another field, and kept for a terminal or editor surface', () => {
    const field = document.body.appendChild(document.createElement('input'));
    const term = document.body.appendChild(document.createElement('div'));
    term.className = 'xterm';
    const helper = term.appendChild(document.createElement('textarea'));
    requestTabFocus('3');
    helper.focus();
    expect(takeTabFocus('3')).toBe(true);
    requestTabFocus('4');
    field.focus();
    expect(takeTabFocus('4')).toBe(false);
    field.remove();
    term.remove();
  });
});
