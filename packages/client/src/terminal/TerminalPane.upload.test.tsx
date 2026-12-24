// Where an uploaded file's path goes when the pane moves on during the POST. The upload hook is real;
// the socket, xterm and the gestures are fakes.
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@palmux/shared';
import { session } from '../agent/agent-test-support';
import { readDraft, resetDrafts } from '../agent/chat-drafts';
import { followSessions, pickSession, resetShown } from '../agent/shown-session';
import { createSplitRegistry } from '../session/SplitFocusContext';
import { DEFAULTS } from '../settings/settings';
import { TerminalPane } from './TerminalPane';

const { typed, sockets } = vi.hoisted(() => ({
  /** What was typed, by the session it was typed into. */
  typed: [] as Array<[string, string]>,
  sockets: [] as Array<{ message: (msg: ServerMessage) => void }>,
}));

vi.mock('../lib/ws', () => ({
  WsClient: class {
    message: (msg: ServerMessage) => void = () => {};
    constructor(private readonly url: string) {
      sockets.push(this);
    }
    onBinary() {}
    onMessage(handler: (msg: ServerMessage) => void) {
      this.message = handler;
    }
    onOpen() {}
    onClose() {}
    connect() {}
    stopReconnect() {}
    retire() {}
    destroy() {}
    sendResize() {}
    setNonce() {}
    sendInput(text: string) {
      typed.push([new URL(this.url).searchParams.get('session')!, text]);
      return true;
    }
  },
}));

// One object, so the pane's effects see stable identities and open one socket per session.
const terminal = {
  ref: { current: null },
  instance: {
    cols: 80,
    rows: 24,
    options: {},
    textarea: null,
    modes: { bracketedPasteMode: false },
    parser: { registerOscHandler: () => ({ dispose: () => {} }) },
    write: () => {},
    focus: vi.fn(),
    hasSelection: () => false,
  },
  fit: () => {},
  refreshFont: () => {},
  refreshTheme: () => {},
  syncCursor: () => {},
  serialize: () => '',
  copyLastOutput: () => {},
  search: {},
  linkAt: () => null,
  outputZone: () => null,
  clearLinks: () => {},
  clearOutputZone: () => {},
  clearImages: () => {},
};
vi.mock('./useTerminal', () => ({ useTerminal: () => terminal, openLink: () => {} }));
vi.mock('../mobile/useMobileGestures', () => ({ useMobileGestures: () => {} }));

const registry = createSplitRegistry();
const errors: string[] = [];
const view = (sessionId: string, chatOn: boolean, nonce?: string) => (
  <TerminalPane
    slot="p0"
    sessionId={sessionId}
    chatOn={chatOn}
    nonce={nonce}
    registry={registry}
    settings={DEFAULTS}
    mobileActive={false}
    focused
    inSplit={false}
    maxUploadBytes={1024}
    isBlocked={() => false}
    onAutoCopy={() => {}}
    onTransferError={(message) => errors.push(message)}
    onCliOpen={() => []}
    onCliGit={() => ({ results: [] })}
    onCliWeb={(url) => ({ path: url, ok: true })}
    onFocusRequest={() => {}}
    gestures={{ getFontSize: () => 14, setFontSize: () => {}, focusKeyboard: () => {} }}
  />
);

/** The POSTs still on their way, oldest first, each ended by `arrive`. */
let posts: Array<{ session: string | null; end: () => void }> = [];
const arrive = () => act(async () => posts.shift()!.end());
const file = (name: string) => new File(['x'], name, { type: 'image/png' });
const drop = (name: string) => act(async () => registry.apiFor('p0')!.pasteImage(file(name)));
const pick = (...names: string[]) => {
  const input = document.querySelector<HTMLInputElement>('[data-testid="upload-input"]')!;
  Object.defineProperty(input, 'files', { value: names.map(file), configurable: true });
  return act(async () => void input.dispatchEvent(new Event('change')));
};

/** The server's greeting on the pane's socket, which names the terminal it took the attach for. */
const greet = (id: string, nonce: string) =>
  act(() => {
    const { message } = sockets.at(-1)!;
    message({
      type: 'ready',
      cols: 80,
      rows: 24,
      maxUploadBytes: 1024,
      webApps: [],
      version: '2.0.0',
    });
    message({
      type: 'sessions',
      ids: [id],
      titles: {},
      tabs: [{ id, kind: 'terminal', nonce }],
      groups: [],
    });
  });

const left = session({ reg: 'r1', id: 'c1', pane: '%1' });
const right = session({ reg: 'r2', id: 'c2', pane: '%2', active: false });

beforeEach(() => {
  typed.length = 0;
  sockets.length = 0;
  errors.length = 0;
  posts = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: string) => {
      const query = new URL(input, 'http://x').searchParams;
      return new Promise((resolve) => {
        posts.push({
          session: query.get('session'),
          end: () => resolve(Response.json({ path: `/tmp/${query.get('filename')}` })),
        });
      });
    }),
  );
});
afterEach(() => {
  cleanup();
  resetShown();
  resetDrafts();
  vi.unstubAllGlobals();
});

describe('a file given to the chat', () => {
  beforeEach(() => followSessions('3', [left, right], true));

  it('is named in the message, though the terminal is shown when it is there', async () => {
    const { rerender } = render(view('3', true));
    await drop('a.png');
    rerender(view('3', false));
    await arrive();
    expect(typed).toEqual([]);
    expect(readDraft(left).text).toBe('/tmp/a.png');
    expect(terminal.instance.focus).not.toHaveBeenCalled();
  });

  it('is named in the message of the conversation it was given to', async () => {
    render(view('3', true));
    await drop('a.png');
    act(() => pickSession('3', right));
    await arrive();
    expect(readDraft(left).text).toBe('/tmp/a.png');
    expect(readDraft(right).text).toBe('');
  });

  it('takes the rest of the pick with it', async () => {
    const { rerender } = render(view('3', true));
    await pick('a.png', 'b.png');
    await arrive();
    rerender(view('3', false));
    act(() => pickSession('3', right));
    await arrive();
    expect(readDraft(left).text).toBe('/tmp/a.png /tmp/b.png');
    expect([readDraft(right).text, typed]).toEqual(['', []]);
  });

  it('is not typed anywhere when the chat had no conversation', async () => {
    followSessions('3', [], true);
    const { rerender } = render(view('3', true));
    await drop('a.png');
    rerender(view('3', false));
    await arrive();
    expect(typed).toEqual([]);
    expect(errors).toEqual(['No conversation — path not inserted (/tmp/a.png)']);
  });
});

describe('a file given to the terminal', () => {
  it('is typed there, though the chat is over it when it is there', async () => {
    followSessions('3', [left], true);
    const { rerender } = render(view('3', false));
    await drop('a.png');
    rerender(view('3', true));
    await arrive();
    expect(typed).toEqual([['3', '/tmp/a.png']]);
    expect(readDraft(left).text).toBe('');
  });

  it('is typed in no other terminal, the rest of the pick included', async () => {
    const { rerender } = render(view('3', false));
    await pick('a.png', 'b.png');
    rerender(view('4', false));
    await arrive();
    expect(posts.map((post) => post.session)).toEqual(['3']);
    await arrive();
    expect(typed).toEqual([]);
    expect(errors).toEqual([
      'Session changed — path not inserted (/tmp/a.png)',
      'Session changed — path not inserted (/tmp/b.png)',
    ]);
  });

  // An id is given out again once its terminal has closed.
  it('is not typed in another terminal that has its id by then', async () => {
    const { rerender } = render(view('3', false, 'aaaabbbb'));
    greet('3', 'aaaabbbb');
    await pick('a.png', 'b.png');
    rerender(view('4', false, 'ccccdddd'));
    rerender(view('3', false, 'bbbbcccc'));
    greet('3', 'bbbbcccc');
    await arrive();
    await arrive();
    expect(typed).toEqual([]);
    expect(errors).toEqual([
      'Session changed — path not inserted (/tmp/a.png)',
      'Session changed — path not inserted (/tmp/b.png)',
    ]);
  });

  it('is typed there when the pane has been on another tab meanwhile', async () => {
    const { rerender } = render(view('3', false, 'aaaabbbb'));
    greet('3', 'aaaabbbb');
    await drop('a.png');
    rerender(view('4', false, 'ccccdddd'));
    rerender(view('3', false, 'aaaabbbb'));
    await arrive();
    expect(typed).toEqual([['3', '/tmp/a.png']]);
    expect(errors).toEqual([]);
  });

  // Nothing says that the terminal named since is the one it was given to.
  it('is not typed when the terminal it was given to had no name yet', async () => {
    render(view('3', false));
    await drop('a.png');
    greet('3', 'aaaabbbb');
    await arrive();
    expect(typed).toEqual([]);
    expect(errors).toEqual(['Session changed — path not inserted (/tmp/a.png)']);
  });
});
