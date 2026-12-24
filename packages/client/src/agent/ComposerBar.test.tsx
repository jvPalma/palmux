// The composer bar: what takes the extra-keys bar's place while a phone shows a tab as chat. It is
// the phone's only route to the drawer, so a swipe has to be read wherever on it it begins, and must
// never send what is written. happy-dom resolves no cascade, so what the CSS promises is read as text.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { parse, type Declaration, type Rule } from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSessionInfo } from '@palmux/shared';
import { refusal, session, startServer, type FakeAgentServer } from './agent-test-support';
import { resetDrafts, setDraftText } from './chat-drafts';
import { ComposerBar } from './ComposerBar';
import { followSessions, pickSession, resetShown } from './shown-session';

let server: FakeAgentServer;
beforeEach(() => {
  server = startServer();
});
afterEach(() => {
  cleanup();
  resetDrafts();
  resetShown();
  vi.unstubAllGlobals();
});

const target = { tab: '3', reg: 'r1', id: 'c1' };
/** Which terminal the tab is, as the chat over it knows. */
const nonce = 'aaaa0003';
function mount(over: Partial<AgentSessionInfo> | null = {}, text = 'say hi') {
  if (over) followSessions('3', [session(over)], true, nonce);
  if (text) setDraftText(target, text);
  const onSwipe = vi.fn();
  render(<ComposerBar tabId="3" onSwipe={onSwipe} />);
  return onSwipe;
}

const at = (x: number, y = 100, pointerType = 'touch') => ({
  pointerId: 1,
  pointerType,
  clientX: x,
  clientY: y,
});
/** A finger down on `el`, moved to (`x`, `y`), and lifted there. */
function drag(el: Element, from: number, x: number, y = 100) {
  fireEvent.pointerDown(el, at(from));
  fireEvent.pointerMove(el, at(x, y));
  fireEvent.pointerUp(el, at(x, y));
}
const tap = (el: Element) => drag(el, 100, 102);
const field = () => screen.getByTestId<HTMLTextAreaElement>('chat-input');
const PARTS = ['chat-stop', 'chat-input', 'chat-send', 'composer-bar'];

describe('a swipe', () => {
  it.each(PARTS)('that begins on %s is a swipe, and sends nothing', async (part) => {
    const onSwipe = mount();
    drag(screen.getByTestId(part), 300, 200);
    expect(onSwipe.mock.calls).toEqual([['left']]);
    drag(screen.getByTestId(part), 100, 200);
    expect(onSwipe.mock.calls).toEqual([['left'], ['right']]);
    await act(async () => {});
    expect(server.log).toEqual([]);
    expect(field().value).toBe('say hi');
  });

  it('is judged on where the finger lifted, when no move said it left', () => {
    const onSwipe = mount();
    fireEvent.pointerDown(screen.getByTestId('chat-send'), at(300));
    fireEvent.pointerUp(screen.getByTestId('chat-send'), at(200));
    expect(onSwipe.mock.calls).toEqual([['left']]);
    expect(server.log).toEqual([]);
  });

  it.each([
    ['too short', 250, 200, 100],
    ['mostly vertical', 300, 230, 0],
  ])('that is %s does nothing', (_, from, x, y) => {
    const onSwipe = mount();
    for (const part of PARTS) drag(screen.getByTestId(part), from, x, y);
    expect(onSwipe).not.toHaveBeenCalled();
    expect(server.log).toEqual([]);
  });

  it('the system took away does nothing', () => {
    const onSwipe = mount();
    const send = screen.getByTestId('chat-send');
    fireEvent.pointerDown(send, at(300));
    fireEvent.pointerCancel(send, at(300));
    fireEvent.pointerUp(send, at(300));
    expect(onSwipe).not.toHaveBeenCalled();
    expect(server.log).toEqual([]);
  });

  it('opens the drawer with no session to write to as well', () => {
    const onSwipe = mount(null, '');
    drag(screen.getByTestId('composer-bar'), 300, 200);
    expect(onSwipe.mock.calls).toEqual([['left']]);
    expect(field()).toBeDisabled();
  });

  it('is not what a mouse does when it selects text', () => {
    const onSwipe = mount();
    fireEvent.pointerDown(field(), at(300, 100, 'mouse'));
    fireEvent.pointerUp(field(), at(200, 100, 'mouse'));
    expect(onSwipe).not.toHaveBeenCalled();
  });
});

describe('a tap', () => {
  it('sends on release, once, whatever click follows it', async () => {
    mount();
    const send = screen.getByTestId('chat-send');
    fireEvent.pointerDown(send, at(100));
    expect(server.log).toEqual([]);
    fireEvent.pointerUp(send, at(100));
    fireEvent.click(send, { detail: 1 });
    await waitFor(() => expect(field().value).toBe(''));
    expect(server.of('/agent/send').map((r) => r.body)).toEqual([
      { ...target, nonce, text: 'say hi' },
    ]);
  });

  it('stops, and leaves the text', async () => {
    mount();
    tap(screen.getByTestId('chat-stop'));
    await waitFor(() => expect(server.of('/agent/keys')).toHaveLength(1));
    expect(server.of('/agent/keys')[0]?.body).toEqual({ ...target, nonce, key: 'Escape' });
    expect(field().value).toBe('say hi');
  });

  it.each([
    ['another Claude', '3', { reg: 'r2', id: 'c2' }],
    ['another conversation', '3', { reg: 'r1', id: 'c2' }],
    ['another tab', '4', { reg: 'r1', id: 'c1' }],
  ])('does nothing once %s took the place of the one pressed', async (_, tab, other) => {
    const next = session(other);
    followSessions('3', [session(), next], true, nonce);
    followSessions('4', [next], true, 'aaaa0004');
    setDraftText(target, 'for c1');
    setDraftText({ tab, ...other }, 'for the other one');
    const onSwipe = vi.fn();
    const { rerender } = render(<ComposerBar tabId="3" onSwipe={onSwipe} />);
    for (const button of ['chat-send', 'chat-stop']) {
      rerender(<ComposerBar tabId="3" onSwipe={onSwipe} />);
      act(() => pickSession('3', session()));
      fireEvent.pointerDown(screen.getByTestId(button), at(100));
      act(() => pickSession(tab, next));
      rerender(<ComposerBar tabId={tab} onSwipe={onSwipe} />);
      fireEvent.pointerUp(screen.getByTestId(button), at(100));
    }
    await act(async () => {});
    expect(server.log).toEqual([]);
    // It was a tap all the same, on nothing: the next one is the new one's.
    tap(screen.getByTestId('chat-send'));
    await waitFor(() => expect(server.of('/agent/send')).toHaveLength(1));
    expect(server.of('/agent/send')[0]?.body).toMatchObject({ tab, ...other });
  });

  it('is the primary button’s alone: a right click neither sends nor stops', async () => {
    mount();
    for (const button of [1, 2]) {
      for (const part of ['chat-send', 'chat-stop']) {
        const el = screen.getByTestId(part);
        fireEvent.pointerDown(el, { ...at(100, 100, 'mouse'), button });
        fireEvent.pointerUp(el, { ...at(100, 100, 'mouse'), button });
      }
    }
    await act(async () => {});
    expect(server.log).toEqual([]);
    expect(field().value).toBe('say hi');
  });

  it('works without a pointer: a click with no count acts', async () => {
    mount();
    fireEvent.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(server.of('/agent/send')).toHaveLength(1));
  });

  it('hands its field to the host, which raises the keyboard into it', () => {
    followSessions('3', [session()], true);
    const input = { current: null as HTMLTextAreaElement | null };
    render(<ComposerBar tabId="3" onSwipe={vi.fn()} fieldRef={input} />);
    expect(input.current).toBe(field());
  });

  it('on a button keeps the keyboard up, and on the field raises it', () => {
    mount();
    // fireEvent answers false when a handler called preventDefault.
    expect(fireEvent.pointerDown(screen.getByTestId('chat-send'), at(100))).toBe(false);
    expect(fireEvent.pointerDown(screen.getByTestId('chat-stop'), at(100))).toBe(false);
    expect(fireEvent.pointerDown(field(), at(100))).toBe(true);
  });
});

describe('what it shows', () => {
  it('keeps the text and says why it was not sent', async () => {
    server.writes = [refusal('session gone')];
    mount();
    tap(screen.getByTestId('chat-send'));
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Not sent: session gone'),
    );
    expect(field().value).toBe('say hi');
  });

  it('says how to send to a session found without the hooks', () => {
    mount({ canSend: false }, '');
    expect(field()).toBeDisabled();
    expect(screen.getByTestId('chat-note')).toHaveTextContent('palmux hooks install');
  });
});

describe('the thresholds and the sheet', () => {
  const source = (path: string): string => readFileSync(join(__dirname, path), 'utf8');
  const constant = (text: string, name: string): string | undefined =>
    new RegExp(`const ${name} = (\\d+);`).exec(text)?.[1];

  it('are the extra-keys bar’s', () => {
    const bar = source('ComposerBar.tsx');
    const keys = source('../mobile/ExtraKeysBar.tsx');
    expect(constant(bar, 'SLOP_PX')).toBeDefined();
    expect(constant(bar, 'SLOP_PX')).toBe(constant(keys, 'MOVE_CANCEL_PX'));
    expect(constant(bar, 'SWIPE_PX')).toBe(constant(keys, 'DRAWER_SWIPE_PX'));
  });

  const valueOf = (selector: string, prop: string): string | undefined => {
    let value: string | undefined;
    parse(source('chat.css')).walkDecls(prop, (decl: Declaration) => {
      if ((decl.parent as Rule).selectors.includes(selector)) value = decl.value;
    });
    return value;
  };

  // The browser would take the drag for a scroll or a back gesture, and the bar would hear a
  // pointercancel instead of a release.
  it('leave a horizontal drag to the bar, and a vertical one in the field to its text', () => {
    expect(valueOf('.composer-bar', 'touch-action')).toBe('none');
    expect(valueOf('.composer-bar .chat-input', 'touch-action')).toBe('pan-y');
  });

  // A disabled control swallows the press in some browsers: the bar has to be under the finger.
  it('let a swipe that begins on a disabled control reach the bar', () => {
    expect(valueOf('.composer-bar :disabled', 'pointer-events')).toBe('none');
  });
});
