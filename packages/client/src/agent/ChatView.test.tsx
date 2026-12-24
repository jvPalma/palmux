// The chat view over a server that answers the four routes: which session it is on, what it draws, and
// how the owner answers.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestTabFocus, resetTabFocus } from '../session/tab-focus';
import {
  fixtureRecords,
  later,
  page,
  pass,
  refusal,
  replied,
  said,
  session,
  setDocumentVisible,
  startServer,
  type FakeAgentServer,
} from './agent-test-support';
import { resetDrafts } from './chat-drafts';
import { ChatView } from './ChatView';
import { ComposerBar } from './ComposerBar';
import { messageOf, resetShown } from './shown-session';

let server: FakeAgentServer;
beforeEach(() => {
  vi.useFakeTimers();
  server = startServer();
});
afterEach(() => {
  cleanup();
  resetDrafts();
  resetShown();
  resetTabFocus();
  setDocumentVisible(true);
  delete document.documentElement.dataset['mobile'];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const onOpenTerminal = vi.fn();
const view = (visible = true, tabId = '3', nonce: string | undefined = `aaaa000${tabId}`) => (
  <ChatView tabId={tabId} nonce={nonce} visible={visible} onOpenTerminal={onOpenTerminal} />
);
/** The chat of a terminal that this window has asked for and the server has not named yet. */
const pendingView = (
  <ChatView tabId="3" nonce={undefined} visible onOpenTerminal={onOpenTerminal} />
);
async function open(visible = true) {
  onOpenTerminal.mockClear();
  const mounted = render(view(visible));
  await pass();
  return mounted;
}
const rows = () => screen.queryAllByTestId('chat-row').map((row) => row.textContent?.trim());
const field = () => screen.getByTestId<HTMLTextAreaElement>('chat-input');
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const waiting = { state: 'waiting', message: 'Claude needs your permission to use Bash' } as const;

describe('the transcript', () => {
  it('is drawn row by row, as the shared fixture has it', async () => {
    server.pages = [page(fixtureRecords())];
    await open();
    await pass();
    expect(rows()[0]).toBe('List the sample files');
    expect(rows()[1]).toBe('I will look at the files.');
    const calls = screen.getAllByTestId('chat-tool-trigger').map((el) => el.textContent);
    expect(calls.slice(0, 2)).toEqual(['Bash ls sample', 'Read /home/dev/sample-project/alpha.ts']);
    expect(screen.getAllByTestId('chat-tool-result')[0]).toHaveTextContent('alpha.ts beta.ts');
    // Neither what Claude thought nor what the harness wrote in the owner's place.
    const all = rows().join('\n');
    expect(all).not.toContain('Invented reasoning');
    expect(all).not.toContain('Sidechain');
    expect(all).not.toContain('Sample harness note');
  });

  it('shows a reply within two seconds of its being written', async () => {
    server.pages = [page([said('hello')])];
    await open();
    server.pages = [page([replied('hello to you')])];
    await pass(1000);
    expect(rows()).toEqual(['hello', expect.stringContaining('hello to you')]);
  });

  it('says that a conversation has only begun', async () => {
    server.pages = [refusal('no transcript', 404)];
    await open();
    expect(screen.getByTestId('chat-empty')).toHaveTextContent('Nothing in this conversation yet');
    expect(field()).toBeEnabled();
  });

  it('says why it cannot be read, while there is nothing else to show', async () => {
    server.pages = [refusal('HTTP 500', 500)];
    await open();
    expect(screen.getByRole('alert')).toHaveTextContent('HTTP 500');
    server.pages = [page([said('hello')])];
    await pass(1000);
    expect(rows()).toEqual(['hello']);
    // A question that failed later is asked again; the chat on screen is no worse for it.
    server.pages = [refusal('HTTP 500', 500)];
    await pass(1000);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(rows()).toEqual(['hello']);
  });
});

describe('a transcript that went away', () => {
  it('leaves what was read, and says that it is not the conversation any more', async () => {
    server.pages = [page([said('hello')]), refusal('no transcript', 404)];
    await open();
    expect(screen.queryByTestId('chat-lost')).toBeNull();
    await pass(1000);
    expect(rows()).toEqual(['hello']);
    expect(screen.getByTestId('chat-lost')).toHaveTextContent('no longer be read');
    server.pages = [page([said('hello again')], { fileId: '1:2', reset: true })];
    await pass(1000);
    expect(rows()).toEqual(['hello again']);
    expect(screen.queryByTestId('chat-lost')).toBeNull();
  });
});

describe('the sessions', () => {
  const left = session({ reg: 'r1', id: 'c1', pane: '%1', title: 'Fix the tests', active: false });
  const right = session({ reg: 'r2', id: 'c2', pane: '%2', title: 'Write the docs' });

  it('names the one there is', async () => {
    server.sessions = [right];
    await open();
    expect(screen.getByTestId('chat-head')).toHaveTextContent('Write the docs');
    expect(screen.queryByTestId('chat-session')).toBeNull();
  });

  it('offers both, by pane and first prompt, and opens on the active pane’s', async () => {
    server.sessions = [left, right];
    await open();
    expect(server.of('/agent/transcript').map((r) => r.query['reg'])).toEqual(['r2']);
    const picker = screen.getByTestId('chat-session');
    expect(picker).toHaveTextContent('%2 Write the docs');
    act(() => picker.focus());
    fireEvent.keyDown(picker, { key: 'Enter' });
    await pass();
    expect(screen.getByTestId('chat-session-option-r1:c1')).toHaveTextContent('%1 Fix the tests');
    server.pages = [page([said('the other one')])];
    fireEvent.click(screen.getByTestId('chat-session-option-r1:c1'));
    await pass();
    const asked = server.of('/agent/transcript').at(-1)?.query;
    expect(asked).toEqual({ tab: '3', reg: 'r1', session: 'c1' });
    expect(rows()).toEqual(['the other one']);
  });

  it('says there is none, with a way back to the terminal', async () => {
    server.sessions = [];
    await open();
    expect(screen.getByTestId('chat-none')).toHaveTextContent(
      'No Claude Code session in this terminal',
    );
    expect(server.of('/agent/transcript')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Open terminal' }));
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
  });

  it('shows the session that starts while it is looked at', async () => {
    server.sessions = [];
    await open();
    server.sessions = [right];
    server.pages = [page([said('hello')])];
    await pass(1000);
    expect(rows()).toEqual(['hello']);
  });

  it('follows /clear into the new conversation', async () => {
    server.pages = [page([said('before')])];
    await open();
    server.sessions = [session({ id: 'c2' })];
    server.pages = [page([]), page([said('after')])];
    await pass(1000);
    expect(rows()).toEqual(['after']);
    expect(screen.queryByTestId('chat-gone')).toBeNull();
  });

  it('stays with what is being written when /clear overtakes it, and leads back to it', async () => {
    server.pages = [page([said('before')])];
    await open();
    type('half a thought');
    server.sessions = [session({ id: 'c2', title: 'New conversation' })];
    await pass(1000);
    expect(field().value).toBe('half a thought');
    expect(screen.getByTestId('chat-gone')).toBeVisible();

    const pick = (name: string) => {
      fireEvent.click(screen.getByTestId('chat-session'));
      fireEvent.click(screen.getByRole('option', { name }));
    };
    pick('%1 New conversation');
    await pass(1000);
    expect(field().value).toBe('');
    expect(screen.queryByTestId('chat-gone')).toBeNull();
    pick('%1 List the sample files');
    await pass(1000);
    expect(field().value).toBe('half a thought');
    expect(screen.getByTestId('chat-gone')).toBeVisible();
  });

  it('stays with a message that /clear overtook, until it is dealt with', async () => {
    server.pages = [page([said('before')])];
    await open();
    type('fix the tests');
    const send = later();
    server.writes = [send.response];
    fireEvent.keyDown(field(), { key: 'Enter' });
    // The new conversation is listed before the server refuses what was meant for the old one.
    server.sessions = [session({ id: 'c2', title: 'New conversation' })];
    await pass(1000);
    send.arrive({ error: 'conversation changed' }, 409);
    await pass(1000);
    expect(screen.getByRole('alert')).toHaveTextContent('Not sent: conversation changed');
    expect(field().value).toBe('fix the tests');
    expect(rows()).toEqual(['before']);
    expect(screen.getByTestId('chat-gone')).toBeVisible();

    // Both are the same Claude in the same pane, and the picker still tells them apart.
    const picker = screen.getByTestId('chat-session');
    expect(picker).toHaveTextContent('%1 List the sample files');
    fireEvent.click(picker);
    server.pages = [page([said('after')])];
    fireEvent.click(screen.getByRole('option', { name: '%1 New conversation' }));
    await pass(1000);
    expect(rows()).toEqual(['after']);
    expect(field().value).toBe('');
    expect(screen.queryByTestId('chat-gone')).toBeNull();
  });

  it('keeps the chat and the draft of a session that is gone, and says so', async () => {
    server.pages = [page([said('hello')])];
    await open();
    type('half a thought');
    server.sessions = [];
    await pass(1000);
    expect(screen.getByTestId('chat-gone')).toHaveTextContent(
      'This session is no longer in this terminal',
    );
    expect(rows()).toEqual(['hello']);
    expect(screen.getByTestId('chat-head')).toHaveTextContent('List the sample files');
    const read = server.of('/agent/transcript').length;
    await pass(3000);
    expect(server.of('/agent/transcript')).toHaveLength(read);

    server.writes = [refusal('session gone')];
    fireEvent.keyDown(field(), { key: 'Enter' });
    await pass();
    expect(screen.getByRole('alert')).toHaveTextContent('Not sent: session gone');
    expect(field().value).toBe('half a thought');
  });

  it('offers what is left when the one on screen is gone', async () => {
    server.sessions = [left, right];
    server.pages = [page([said('hello')])];
    await open();
    server.sessions = [left];
    await pass(1000);
    expect(rows()).toEqual(['hello']);
    fireEvent.click(screen.getByTestId('chat-session'));
    server.pages = [page([said('the other one')])];
    fireEvent.click(screen.getByTestId('chat-session-option-r1:c1'));
    await pass();
    expect(rows()).toEqual(['the other one']);
    expect(screen.queryByTestId('chat-gone')).toBeNull();
    expect(screen.queryByTestId('chat-session')).toBeNull();
  });

  it('says why they cannot be listed, until they can', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
    await open();
    expect(screen.getByRole('alert')).toHaveTextContent('Cannot reach palmux');
    vi.stubGlobal('fetch', server.fetch);
    server.pages = [page([said('hello')])];
    await pass(1000);
    expect(rows()).toEqual(['hello']);
  });
});

describe('a hidden chat', () => {
  it('asks for nothing', async () => {
    const { rerender } = await open(false);
    await pass(5000);
    expect(server.log).toEqual([]);
    rerender(view(true));
    await pass();
    expect(server.log.map((r) => r.path)).toEqual(['/agent/sessions', '/agent/transcript']);
    rerender(view(false));
    await pass(5000);
    expect(server.log).toHaveLength(2);
  });

  it('asks for nothing while its document is hidden', async () => {
    await open();
    act(() => setDocumentVisible(false));
    const before = server.log.length;
    await pass(5000);
    expect(server.log).toHaveLength(before);
  });
});

describe('Claude waiting for an answer', () => {
  const bar = () => screen.queryByTestId('chat-waiting');
  const keys = () => server.of('/agent/keys').map((r) => r.body);

  it('is answered with a key, and the question goes at once', async () => {
    server.sessions = [session(waiting)];
    await open();
    expect(bar()).toHaveTextContent('Claude needs your permission to use Bash');
    expect(
      ['1', '2', '3', 'Escape'].map((key) => screen.getByTestId(`chat-key-${key}`).textContent),
    ).toEqual(['1', '2', '3', 'Esc']);
    fireEvent.click(screen.getByTestId('chat-key-1'));
    expect(bar()).toBeNull();
    server.sessions = [session()];
    await pass();
    expect(keys()).toEqual([{ tab: '3', reg: 'r1', id: 'c1', nonce: 'aaaa0003', key: '1' }]);
    expect(bar()).toBeNull();
  });

  it('does not come back for a list that was asked for before the key arrived', async () => {
    server.sessions = [session(waiting)];
    await open();
    // A list that is on its way as the key is pressed, and still says waiting.
    let release: () => void = () => {};
    server.holdSessions = new Promise((resolve) => {
      release = resolve;
    });
    await pass(1000);
    const key = later();
    server.writes = [key.response];
    fireEvent.click(screen.getByTestId('chat-key-1'));
    release();
    server.holdSessions = null;
    await pass(1000);
    expect(bar()).toBeNull();
    // The next question is another one.
    key.arrive({});
    await pass();
    await pass(1000);
    expect(bar()).not.toBeNull();
  });

  it('comes back with the reason when the key was refused', async () => {
    server.sessions = [session(waiting)];
    server.writes = [refusal('pane is in copy mode')];
    await open();
    fireEvent.click(screen.getByTestId('chat-key-2'));
    await pass();
    expect(bar()).not.toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('Not sent: pane is in copy mode');
  });

  it.each([
    ['another Claude', { reg: 'r2', id: 'c2' }],
    ['another conversation', { reg: 'r1', id: 'c2' }],
  ])('never takes a press meant for it as an answer to %s', async (_, other) => {
    server.sessions = [session(waiting)];
    await open();
    const pressed = screen.getByTestId('chat-key-1');
    fireEvent.pointerDown(pressed);
    server.sessions = [session({ ...waiting, ...other })];
    await pass(1000);
    fireEvent.click(pressed);
    await pass();
    expect(keys()).toEqual([]);
    // The question on screen now is the new one's, with keys of its own.
    fireEvent.click(screen.getByTestId('chat-key-1'));
    await pass();
    expect(keys()).toEqual([{ tab: '3', ...other, nonce: 'aaaa0003', key: '1' }]);
  });

  it('shows the next conversation’s question while the key for this one is on its way', async () => {
    server.sessions = [session(waiting)];
    server.writes = [later().response];
    await open();
    fireEvent.click(screen.getByTestId('chat-key-1'));
    expect(bar()).toBeNull();
    server.sessions = [session({ ...waiting, id: 'c2', message: 'May I write the file?' })];
    await pass(1000);
    expect(bar()).toHaveTextContent('May I write the file?');
  });

  it('leaves the composer its keyboard when a finger answers, and answers once', async () => {
    server.sessions = [session(waiting)];
    await open();
    const key = screen.getByTestId('chat-key-1');
    const touch = { pointerId: 1, pointerType: 'touch', clientX: 100, clientY: 100 };
    // A finger that slides on is a scroll that began here.
    fireEvent.pointerDown(key, touch);
    fireEvent.pointerMove(key, { ...touch, clientY: 60 });
    fireEvent.pointerUp(key, { ...touch, clientY: 60 });
    await pass();
    expect(keys()).toEqual([]);
    fireEvent.pointerDown(key, touch);
    fireEvent.pointerUp(key, touch);
    // fireEvent answers false when a handler called preventDefault: the focus does not move.
    expect(fireEvent.mouseDown(field(), { detail: 1 })).toBe(false);
    fireEvent.click(field(), { detail: 1 });
    await pass();
    expect(keys()).toEqual([{ tab: '3', reg: 'r1', id: 'c1', nonce: 'aaaa0003', key: '1' }]);
  });

  it('can be answered in the terminal instead', async () => {
    server.sessions = [session(waiting)];
    await open();
    fireEvent.click(screen.getByTestId('chat-waiting-terminal'));
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
    expect(keys()).toEqual([]);
  });

  it('shows nothing in any other state', async () => {
    for (const state of ['none', 'working', 'done', 'bell'] as const) {
      server.sessions = [session({ state, message: 'Claude is done' })];
      await open();
      expect(bar(), state).toBeNull();
      cleanup();
    }
  });
});

describe('a session found without the hooks', () => {
  it('can be read, and says what to install to write to it', async () => {
    server.sessions = [session({ canSend: false })];
    server.pages = [page([said('hello')])];
    await open();
    expect(rows()).toEqual(['hello']);
    expect(field()).toBeDisabled();
    expect(screen.getByTestId('chat-note')).toHaveTextContent('palmux hooks install');
  });
});

describe('switching', () => {
  it('to the terminal and back keeps what is written', async () => {
    const { unmount } = await open();
    type('half a thought');
    unmount();
    await open();
    expect(field().value).toBe('half a thought');
  });

  it('to another terminal shows that one’s session', async () => {
    server.pages = [page([said('hello')])];
    const { rerender } = await open();
    server.sessions = [session({ reg: 'r9', id: 'c9' })];
    server.pages = [page([said('elsewhere')])];
    rerender(view(true, '4'));
    expect(rows()).toEqual([]);
    await pass();
    expect(server.of('/agent/sessions').at(-1)?.query).toEqual({ tab: '4', nonce: 'aaaa0004' });
    expect(rows()).toEqual(['elsewhere']);
  });

  it('gives the keyboard to the composer when the tab was chosen', async () => {
    requestTabFocus('3');
    await open();
    expect(field()).toHaveFocus();
  });
});

// Ids are recycled, and two windows can pick the same one: what runs under the id by then can be a Claude
// nobody opened this chat for.
describe('the terminal the chat was opened for', () => {
  const buttons = () => [screen.getByTestId('chat-stop'), screen.getByTestId('chat-send')];
  const bar = <ComposerBar tabId="3" onSwipe={() => {}} />;
  const nothingSent = () => {
    expect(server.of('/agent/send')).toEqual([]);
    expect(server.of('/agent/keys')).toEqual([]);
  };

  it('is the one it asks about', async () => {
    await open();
    expect(server.of('/agent/sessions')[0]?.query).toEqual({ tab: '3', nonce: 'aaaa0003' });
  });

  it('is waited for while the server has not said which one it is', async () => {
    const { rerender } = render(pendingView);
    await pass(3000);
    expect(server.log).toEqual([]);
    expect(screen.queryByTestId('chat-none')).toBeNull();
    expect(screen.queryByTestId('chat-composer')).toBeNull();
    rerender(view());
    await pass();
    expect(server.of('/agent/sessions')).toHaveLength(1);
    expect(field()).toBeEnabled();
  });

  // It never says so from before the terminals had names, and the terminal is under the chat.
  it('can be left for the terminal while the server has not said which one it is', async () => {
    onOpenTerminal.mockClear();
    const { rerender } = render(pendingView);
    await pass(3000);
    expect(screen.getByTestId('chat-unnamed')).toHaveTextContent(
      'The server has not said which terminal this is',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open terminal' }));
    expect(onOpenTerminal).toHaveBeenCalledTimes(1);
    expect(server.log).toEqual([]);
    rerender(view());
    await pass();
    expect(screen.queryByTestId('chat-unnamed')).toBeNull();
  });

  it('leaves the phone’s bar nothing to write to while it is waited for', async () => {
    document.documentElement.dataset['mobile'] = 'true';
    render(
      <>
        {pendingView}
        {bar}
      </>,
    );
    await pass(3000);
    expect(field()).toBeDisabled();
    for (const button of buttons()) expect(button).toBeDisabled();
  });

  it('has no session when another terminal has the tab before this chat has a list', async () => {
    server.lists = [refusal('another terminal')];
    await open();
    expect(screen.getByTestId('chat-none')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['desktop', undefined],
    ['phone', 'true'],
  ])(
    'keeps its conversation and its draft, and sends nothing, once another one has the tab, on a %s',
    async (_label, mobile) => {
      if (mobile) document.documentElement.dataset['mobile'] = mobile;
      server.sessions = [session({ pane: null })];
      server.pages = [page([said('hello')])];
      render(
        <>
          {view()}
          {mobile && bar}
        </>,
      );
      await pass();
      type('half a thought');

      server.sessions = [session({ reg: 'r9', id: 'c9', pane: null })];
      server.lists = [refusal('another terminal')];
      await pass(1000);
      expect(rows()).toEqual(['hello']);
      expect(screen.getByTestId('chat-gone')).toBeVisible();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(field().value).toBe('half a thought');
      for (const button of buttons()) {
        expect(button).toBeDisabled();
        fireEvent.click(button);
      }
      fireEvent.keyDown(field(), { key: 'Enter' });
      await pass();
      nothingSent();

      // The list can go wrong for a moment, as while the server restarts.
      server.sessions = [session({ pane: null })];
      await pass(1000);
      expect(screen.queryByTestId('chat-gone')).toBeNull();
      expect(field().value).toBe('half a thought');
      for (const button of buttons()) expect(button).toBeEnabled();
    },
  );

  // Words dictated and files uploaded for a message arrive when they do. The chat was opened again
  // meanwhile, found another terminal, and forgot the conversation they are for.
  it.each([
    ['desktop', undefined],
    ['phone', 'true'],
  ])(
    'is not taken for the next one by words that come late, which stay and go nowhere, on a %s',
    async (_label, mobile) => {
      if (mobile) document.documentElement.dataset['mobile'] = mobile;
      const chat = (
        <>
          {view()}
          {mobile && bar}
        </>
      );
      const { unmount } = render(chat);
      await pass();
      const add = messageOf('3');
      unmount();
      server.lists = [refusal('another terminal'), refusal('another terminal')];
      render(chat);
      await pass();
      expect(screen.getByTestId('chat-none')).toBeInTheDocument();

      act(() => void add('run the tests'));
      for (const wait of [0, 1000]) {
        await pass(wait);
        expect(field().value).toBe('run the tests');
        for (const button of buttons()) {
          expect(button).toBeDisabled();
          fireEvent.click(button);
        }
        fireEvent.keyDown(field(), { key: 'Enter' });
      }
      await pass();
      nothingSent();
      type('run all the tests');
      expect(field().value).toBe('run all the tests');
    },
  );

  // The next terminal can show the very tmux pane this one did, with the same Claude in it, and a second
  // can pass before the chat hears of it.
  it.each([
    ['the desktop', false],
    ['a phone', true],
  ])('is the one everything sent from %s is for', async (_, onPhone) => {
    if (onPhone) document.documentElement.dataset['mobile'] = 'true';
    server.sessions = [session(waiting)];
    render(
      <>
        {view()}
        {onPhone && bar}
      </>,
    );
    await pass();
    type('half a thought');
    server.writes = [1, 2, 3].map(() => refusal('another terminal'));
    for (const button of ['chat-stop', 'chat-send', 'chat-key-1']) {
      fireEvent.click(screen.getByTestId(button));
      await pass();
    }
    const sent = [...server.of('/agent/keys'), ...server.of('/agent/send')];
    expect(sent.map(({ body }) => body?.['nonce'])).toEqual(Array(3).fill('aaaa0003'));
    expect(field().value).toBe('half a thought');
    expect(screen.getByText(/another terminal/)).toBeInTheDocument();
  });

  it('has no question to answer once another one has the tab', async () => {
    server.sessions = [session(waiting)];
    await open();
    expect(screen.getByTestId('chat-waiting')).toBeInTheDocument();
    server.lists = [refusal('another terminal')];
    await pass(1000);
    expect(screen.queryByTestId('chat-waiting')).toBeNull();
  });
});

describe('on a phone', () => {
  // The bar is App's, and is there before the chat's first list as well.
  it('leaves the bar nothing to stop or send to until this terminal’s sessions are listed', async () => {
    document.documentElement.dataset['mobile'] = 'true';
    const both = (chat: boolean) => (
      <>
        {chat && view()}
        <ComposerBar tabId="3" onSwipe={() => {}} />
      </>
    );
    const buttons = () => [screen.getByTestId('chat-stop'), screen.getByTestId('chat-send')];
    server.sessions = [session({ reg: 'r1', id: 'c1' })];
    const { rerender } = render(both(true));
    await pass();
    type('say hi');
    for (const button of buttons()) expect(button).toBeEnabled();

    // Back at the terminal the owner went to another tmux pane, and now to the chat again.
    rerender(both(false));
    let release: () => void = () => {};
    server.holdSessions = new Promise((resolve) => {
      release = resolve;
    });
    rerender(both(true));
    await pass();
    for (const button of buttons()) {
      expect(button).toBeDisabled();
      fireEvent.click(button);
    }
    expect(field()).toBeDisabled();
    await pass();
    expect(server.of('/agent/send')).toEqual([]);
    expect(server.of('/agent/keys')).toEqual([]);

    release();
    await pass();
    expect(field().value).toBe('say hi');
    for (const button of buttons()) expect(button).toBeEnabled();
  });

  it('leaves the composer to the bar, which writes to the session on screen', async () => {
    document.documentElement.dataset['mobile'] = 'true';
    server.sessions = [session({ reg: 'r2', id: 'c2' })];
    render(
      <>
        {view()}
        <ComposerBar tabId="3" onSwipe={() => {}} />
      </>,
    );
    await pass();
    expect(screen.queryByTestId('chat-composer')).toBeNull();
    type('say hi');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await pass();
    expect(server.of('/agent/send').map((r) => r.body)).toEqual([
      { tab: '3', reg: 'r2', id: 'c2', nonce: 'aaaa0003', text: 'say hi' },
    ]);
  });
});
