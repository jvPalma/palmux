// The composer: what sends, what keeps the text, and who takes the keyboard.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentSessionInfo } from '@palmux/shared';
import { requestTabFocus, resetTabFocus } from '../session/tab-focus';
import { later, refusal, session, startServer, type FakeAgentServer } from './agent-test-support';
import { resetDrafts, setDraftText } from './chat-drafts';
import { Composer } from './Composer';
import { followSessions, resetShown } from './shown-session';

let server: FakeAgentServer;
beforeEach(() => {
  server = startServer();
  // The chat over it has listed the terminal's sessions, and says with that which terminal it is.
  followSessions('3', [session()], true, 'aaaa0003');
});
afterEach(() => {
  cleanup();
  resetDrafts();
  resetShown();
  resetTabFocus();
  vi.unstubAllGlobals();
});

const mount = (over: Partial<AgentSessionInfo> = {}, visible = true) =>
  render(<Composer tabId="3" session={session(over)} visible={visible} />);
const field = () => screen.getByTestId<HTMLTextAreaElement>('chat-input');
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const sent = () => server.of('/agent/send').map((request) => request.body);

describe('sending', () => {
  it('sends on Enter, to the conversation on screen, and clears the field', async () => {
    mount();
    type('say hi');
    // Prevented, or the field would take the newline as well.
    expect(fireEvent.keyDown(field(), { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(field().value).toBe(''));
    expect(sent()).toEqual([{ tab: '3', reg: 'r1', id: 'c1', nonce: 'aaaa0003', text: 'say hi' }]);
  });

  it('sends with the button', async () => {
    mount();
    type('say hi');
    fireEvent.click(screen.getByTestId('chat-send'));
    await waitFor(() => expect(field().value).toBe(''));
    expect(sent()).toHaveLength(1);
  });

  it('leaves Shift+Enter, and the Enter that ends a composition, to the field', () => {
    mount();
    type('say hi');
    expect(fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(field(), { key: 'Enter', isComposing: true })).toBe(true);
    expect(sent()).toHaveLength(0);
  });

  it('has nothing to send while the text is blank', () => {
    mount();
    expect(screen.getByTestId('chat-send')).toBeDisabled();
    type('  \n');
    expect(screen.getByTestId('chat-send')).toBeDisabled();
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(sent()).toHaveLength(0);
  });

  it.each([
    ['session gone', 409],
    ['pane is in copy mode', 409],
    ['unknown session', 404],
    ['HTTP 500', 500],
  ])('keeps the text when the server says "%s", and shows it', async (reason, status) => {
    server.writes = [refusal(reason, status)];
    mount();
    type('say hi');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(`Not sent: ${reason}`));
    expect(field().value).toBe('say hi');
    // The reason was about a text that is being changed now.
    type('say hi again');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the text when no answer comes', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
    mount();
    type('say hi');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Cannot reach palmux'));
    expect(field().value).toBe('say hi');
  });
});

// What is in the field when the server has taken the message is the next one, and it can begin with
// the same words.
describe('an edit while the message is on its way', () => {
  /** What the browser does for one edit: the selection stands as it was until the field changes. */
  function edit(inputType: string, start: number, end: number, value: string, init = {}) {
    field().focus();
    field().setSelectionRange(start, end);
    fireEvent(field(), new InputEvent('beforeinput', { inputType, bubbles: true, ...init }));
    type(value);
  }
  const during = async (change: () => void): Promise<string> => {
    const send = later();
    server.writes = [send.response];
    mount();
    type('yes');
    fireEvent.click(screen.getByTestId('chat-send'));
    change();
    await act(async () => send.arrive(null, 204));
    expect(screen.getByTestId('chat-send')).toHaveProperty('disabled', field().value === '');
    return field().value;
  };

  it.each<[string, () => void, string]>([
    ['typed', () => edit('insertText', 3, 3, 'yes!'), '!'],
    ['pasted', () => edit('insertFromPaste', 3, 3, 'yes please'), ' please'],
    [
      'typed and corrected',
      () => {
        edit('insertText', 3, 3, 'yes!');
        edit('deleteContentBackward', 4, 4, 'yes');
        edit('insertText', 3, 3, 'yes?');
      },
      '?',
    ],
  ])('leaves what was %s after it', async (_, change, left) => {
    expect(await during(change)).toBe(left);
  });

  it.each<[string, () => void, string]>([
    ['pasted over it', () => edit('insertFromPaste', 0, 3, 'yes please'), 'yes please'],
    // The field holds the same text, so no change is reported at all.
    ['pasted over it unchanged', () => edit('insertFromPaste', 0, 3, 'yes'), 'yes'],
    ['brought back by an undo', () => edit('historyUndo', 3, 3, 'yes please'), 'yes please'],
    [
      'put there by a keyboard that rewrites the word',
      () => edit('insertCompositionText', 3, 3, 'yesterday', { isComposing: true }),
      'yesterday',
    ],
    ['changed without a word', () => type('yes please'), 'yes please'],
    [
      'deleted into and written again',
      () => {
        edit('deleteContentBackward', 3, 3, 'ye');
        edit('insertText', 2, 2, 'yes');
        edit('insertText', 3, 3, 'yes!');
      },
      'yes!',
    ],
  ])('keeps the whole of a text %s', async (_, change, whole) => {
    expect(await during(change)).toBe(whole);
  });
});

describe('the draft', () => {
  it('survives the terminal view and another tab: the composer goes and comes back', () => {
    const { unmount } = mount();
    type('half a thought');
    unmount();
    mount();
    expect(field().value).toBe('half a thought');
  });

  it('stays with its conversation when another is shown', () => {
    const { rerender } = mount();
    type('for c1');
    rerender(<Composer tabId="3" session={session({ reg: 'r2', id: 'c2' })} visible />);
    expect(field().value).toBe('');
    rerender(<Composer tabId="3" session={session()} visible />);
    expect(field().value).toBe('for c1');
  });
});

describe('Stop', () => {
  it('sends Escape, whatever is written', async () => {
    mount();
    type('half a thought');
    fireEvent.click(screen.getByTestId('chat-stop'));
    await waitFor(() => expect(server.of('/agent/keys')).toHaveLength(1));
    expect(server.of('/agent/keys')[0]?.body).toEqual({
      tab: '3',
      reg: 'r1',
      id: 'c1',
      nonce: 'aaaa0003',
      key: 'Escape',
    });
    expect(field().value).toBe('half a thought');
  });
});

describe('a press that another conversation came under', () => {
  it.each([
    ['chat-send', { reg: 'r2', id: 'c2' }],
    ['chat-stop', { reg: 'r1', id: 'c2' }],
  ])('on %s does nothing', async (button, other) => {
    const { rerender } = mount();
    type('for c1');
    const pressed = screen.getByTestId(button);
    fireEvent.pointerDown(pressed);
    setDraftText({ tab: '3', ...other }, 'for the other one');
    rerender(<Composer tabId="3" session={session(other)} visible />);
    fireEvent.click(pressed);
    await act(async () => {});
    expect(server.log).toEqual([]);
  });
});

describe('a session found without the hooks', () => {
  it('can be written to only after they are installed, and says how', () => {
    mount({ canSend: false });
    expect(field()).toBeDisabled();
    expect(screen.getByTestId('chat-send')).toBeDisabled();
    expect(screen.getByTestId('chat-stop')).toBeDisabled();
    expect(screen.getByTestId('chat-note')).toHaveTextContent(
      'Install the hooks to send from here (palmux hooks install)',
    );
  });
});

describe('the keyboard', () => {
  it('goes to the composer when its tab was chosen, before it is there or after', () => {
    requestTabFocus('3');
    mount();
    expect(field()).toHaveFocus();
    field().blur();
    requestTabFocus('3');
    expect(field()).toHaveFocus();
  });

  it('is not taken on its own, for another tab, or while hidden', () => {
    const { rerender } = mount({}, false);
    requestTabFocus('3');
    expect(field()).not.toHaveFocus();
    rerender(<Composer tabId="3" session={session()} visible />);
    expect(field()).toHaveFocus();
    field().blur();
    requestTabFocus('4');
    expect(field()).not.toHaveFocus();
  });
});
