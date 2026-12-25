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
import { resetCreations, startCreation } from './creating';
import { TerminalPane } from './TerminalPane';
import type { TrzszBridgeOptions } from './trzsz';

const { typed, sockets, bridges } = vi.hoisted(() => ({
  bridges: [] as TrzszBridgeOptions[],
  /** What was typed, by the session it was typed into. */
  typed: [] as Array<[string, string]>,
  sockets: [] as Array<{ url: string; message: (msg: ServerMessage) => void }>,
}));

vi.mock('../lib/ws', () => ({
  WsClient: class {
    message: (msg: ServerMessage) => void = () => {};
    constructor(readonly url: string) {
      sockets.push(this);
    }
    onBinary() {}
    onMessage(handler: (msg: ServerMessage) => void) {
      this.message = handler;
    }
    onOpen() {}
    onClose() {}
    isOpen() {
      return true;
    }
    connect() {}
    holdInput() {}
    stopReconnect() {}
    retire() {}
    destroy() {}
    sendResize() {}
    nameTerminal() {}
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
vi.mock('./trzsz', async (original) => {
  const { createTrzszBridge } = await original<typeof import('./trzsz')>();
  return {
    createTrzszBridge: (options: TrzszBridgeOptions) => {
      bridges.push(options);
      return createTrzszBridge(options);
    },
  };
});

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
const openPicker = () => registry.apiFor('p0')!.openPicker();
/** What the picker that is open gives. */
const choose = (...names: string[]) => {
  const input = document.querySelector<HTMLInputElement>('[data-testid="upload-input"]')!;
  Object.defineProperty(input, 'files', { value: names.map(file), configurable: true });
  return act(async () => void input.dispatchEvent(new Event('change')));
};
const pick = (...names: string[]) => {
  openPicker();
  return choose(...names);
};

/** What the server says on the last connection for `asked` as it takes the attach: it has the terminal,
 *  under `id`. */
const greet = (asked: string, nonce: string, id = asked) =>
  act(() => {
    const { message } = sockets.findLast(({ url }) => url.includes(`session=${asked}&`))!;
    message({ type: 'opened', id, nonce });
    message({
      type: 'ready',
      cols: 80,
      rows: 24,
      maxUploadBytes: 1024,
      webApps: [],
      version: '2.0.0',
    });
    message({ type: 'snapshot' });
  });

/** This window asks for a new terminal under the id. */
const create = (id: string) => startCreation({ id }, () => {});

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
  resetCreations();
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

  // A list gave its tab another id, and another tab the one it was asked for under, before the answer.
  it('is named in the message of its own tab, not of the one that has its first id', async () => {
    const nonce = create('4');
    const { rerender } = render(view('4', false, nonce));
    rerender(view('3', true, nonce));
    await drop('a.png');
    await arrive();
    expect(readDraft(left).text).toBe('/tmp/a.png');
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

  it('is named in the message its picker was opened for, whatever is shown when it is chosen', async () => {
    const { rerender } = render(view('3', true));
    openPicker();
    act(() => pickSession('3', right));
    rerender(view('3', false));
    await choose('a.png');
    await arrive();
    expect(readDraft(left).text).toBe('/tmp/a.png');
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
    const { rerender } = render(view('3', false, 'aaaabbbb'));
    greet('3', 'aaaabbbb');
    await drop('a.png');
    rerender(view('3', true, 'aaaabbbb'));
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
      'Session changed — path not inserted (/tmp/a.png, /tmp/b.png)',
    ]);
  });

  // The picker can be open for minutes, and the pane and its hidden inputs serve the next tab too.
  it('is typed in no other terminal that the pane shows when it is chosen', async () => {
    const { rerender } = render(view('3', false, 'aaaabbbb'));
    openPicker();
    rerender(view('4', false, 'ccccdddd'));
    await choose('a.png');
    expect(posts.map((post) => post.session)).toEqual(['3']);
    await arrive();
    expect(typed).toEqual([]);
    expect(errors).toEqual(['Session changed — path not inserted (/tmp/a.png)']);
  });

  it('goes where the last picker was opened, not where one before it was', async () => {
    const { rerender } = render(view('3', false, 'aaaabbbb'));
    openPicker();
    rerender(view('4', false, 'ccccdddd'));
    greet('4', 'ccccdddd');
    await pick('a.png');
    await arrive();
    expect(typed).toEqual([['4', '/tmp/a.png']]);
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
      'Session changed — path not inserted (/tmp/a.png, /tmp/b.png)',
    ]);
  });

  it('is typed there when the pane has been on another tab meanwhile', async () => {
    const { rerender } = render(view('3', false, 'aaaabbbb'));
    greet('3', 'aaaabbbb');
    await drop('a.png');
    rerender(view('4', false, 'ccccdddd'));
    rerender(view('3', false, 'aaaabbbb'));
    greet('3', 'aaaabbbb');
    await arrive();
    expect(typed).toEqual([['3', '/tmp/a.png']]);
    expect(errors).toEqual([]);
  });

  it('is typed in the terminal that was still being created when it was given to it', async () => {
    const nonce = create('3');
    render(view('3', false, nonce));
    await drop('a.png');
    greet('3', nonce);
    await arrive();
    expect(typed).toEqual([['3', '/tmp/a.png']]);
    expect(errors).toEqual([]);
  });

  // Until then its terminal can still turn out not to be, and the path would be gone with it.
  it('is shown where the terminal has not been made by the time it is there', async () => {
    render(view('3', false, create('3')));
    await drop('a.png');
    await arrive();
    expect(typed).toEqual([]);
    expect(errors).toEqual(['Terminal not ready — path not inserted (/tmp/a.png)']);
  });

  it('is typed there though its tab was left and shown again before the server had made it', async () => {
    const nonce = create('3');
    const { rerender } = render(view('3', false, nonce));
    await drop('a.png');
    rerender(view('4', false, 'ccccdddd'));
    rerender(view('3', false, nonce));
    greet('3', nonce);
    await arrive();
    expect(typed).toEqual([['3', '/tmp/a.png']]);
    expect(errors).toEqual([]);
  });

  // A closing shell can still have the first id, and the server knows no tab by it.
  it('is sent for it under the id a list gave its tab before the answer', async () => {
    const nonce = create('3');
    const { rerender } = render(view('3', false, nonce));
    rerender(view('5', false, nonce));
    await drop('a.png');
    expect(posts.map((post) => post.session)).toEqual(['5']);
  });

  it('is typed there though the server has it under another id', async () => {
    const nonce = create('3');
    const { rerender } = render(view('3', false, nonce));
    await drop('a.png');
    greet('3', nonce, '5');
    rerender(view('5', false, nonce));
    await arrive();
    // On the connection that asked for it under 3.
    expect(typed).toEqual([['3', '/tmp/a.png']]);
    expect(errors).toEqual([]);
  });

  it('is not typed in the next terminal to be created under the same id', async () => {
    const { rerender } = render(view('3', false, create('3')));
    await drop('a.png');
    const next = create('3');
    rerender(view('4', false, 'ccccdddd'));
    rerender(view('3', false, next));
    greet('3', next);
    await arrive();
    expect(typed).toEqual([]);
    expect(errors).toEqual(['Session changed — path not inserted (/tmp/a.png)']);
  });
});

// A transfer (`trz`, `tsz`) talks to the shell it runs in, and what it says can come after the pane
// has left that shell: the last word of one that is stopped by the tab switch does.
describe('a file transfer in the shell', () => {
  it('answers the shell it runs in', () => {
    const { rerender } = render(view('3', false, 'aaaabbbb'));
    const { sendToServer } = bridges.at(-1)!;
    rerender(view('4', false, 'ccccdddd'));
    sendToServer('#STOP:');
    expect(typed).toEqual([['3', '#STOP:']]);
  });
});
