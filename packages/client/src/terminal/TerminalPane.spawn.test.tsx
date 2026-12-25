// A shell that could not be started, and a terminal from the moment it is asked for until the server has
// said which one it is. The data socket is the real WsClient over a fake WebSocket, so "opens no socket
// by itself" and "asks for no tmux session" are about what reaches the server. xterm, the upload hook
// and the gestures are mocked at their seams.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@palmux/shared';
import { DEFAULTS } from '../settings/settings';
import { createSplitRegistry } from '../session/SplitFocusContext';
import { requestTabFocus, resetTabFocus } from '../session/tab-focus';
import { creationOf, pruneCreations, resetCreations, startCreation } from './creating';
import { TerminalPane } from './TerminalPane';

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static all: FakeSocket[] = [];

  readyState = FakeSocket.CONNECTING;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  /** What was typed for the terminal (the binary frames). */
  readonly inputs: string[] = [];

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: unknown): void {
    if (typeof data !== 'string') this.inputs.push(new TextDecoder().decode(data as ArrayBuffer));
  }
  close(): void {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }
}

const instance = {
  cols: 80,
  rows: 24,
  options: {},
  textarea: null,
  modes: { bracketedPasteMode: false },
  buffer: { active: { viewportY: 0 } },
  parser: { registerOscHandler: () => ({ dispose: () => {} }) },
  reset: () => {},
  write: () => {},
  focus: vi.fn(),
  blur: () => {},
  hasSelection: () => false,
};
// One object, so the pane's effects see stable identities and open one socket per session.
const terminal = {
  ref: { current: null },
  instance,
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
vi.mock('./useTerminal', () => ({ openLink: () => {}, useTerminal: () => terminal }));
vi.mock('./useFileUpload', () => ({
  useFileUpload: () => ({
    dragActive: false,
    openPicker: () => false,
    openImagePicker: () => false,
    uploadFile: () => Promise.resolve(),
  }),
}));
vi.mock('../mobile/useMobileGestures', () => ({ useMobileGestures: () => {} }));

const registry = createSplitRegistry();
const told = { made: vi.fn(), attached: vi.fn() };
/** The app asks for a new terminal, and gives its pane the name it asked for it by. */
const create = (id = '3', tmux?: string | null) =>
  startCreation({ id, tmux, window: 'wq3k9x2m1a' }, told.made);
const pane = (sessionId: string, nonce?: string) => (
  <TerminalPane
    slot="p0"
    sessionId={sessionId}
    nonce={nonce}
    onAttached={told.attached}
    registry={registry}
    settings={DEFAULTS}
    mobileActive={false}
    focused
    inSplit={false}
    maxUploadBytes={1024}
    isBlocked={() => false}
    onAutoCopy={() => {}}
    onTransferError={() => {}}
    onCliOpen={() => []}
    onCliGit={() => ({ results: [] })}
    onCliWeb={(url) => ({ path: url, ok: true })}
    onFocusRequest={() => {}}
    window="wq3k9x2m1a"
    gestures={{ getFontSize: () => 14, setFontSize: () => {}, focusKeyboard: () => {} }}
  />
);

const socket = () => FakeSocket.all.at(-1)!;
const tmuxOf = (s: FakeSocket) => new URL(s.url).searchParams.get('tmux');
/** The terminal a connection is for: one there is, or a new one. */
const nonceIn = (s: FakeSocket) => new URL(s.url).searchParams.get('nonce');
const newIn = (s: FakeSocket) => new URL(s.url).searchParams.get('new');
const type = (text: string) => registry.apiFor('p0')!.sendInput(text);
const bytes = () => Uint8Array.from('$ ', (c) => c.charCodeAt(0)).buffer;
const accept = (s = socket()) =>
  act(() => {
    s.readyState = FakeSocket.OPEN;
    s.onopen?.();
  });
const say = (msg: ServerMessage, s = socket()) =>
  act(() => s.onmessage?.({ data: JSON.stringify(msg) }));
/** The server took the attach: the first thing it says is which terminal that is on, and its id. */
const open = (nonce: string, s = socket(), id = new URL(s.url).searchParams.get('session')!) =>
  say({ type: 'opened', id, nonce }, s);
/** What it goes on with, and all that one from before the names says. */
const greet = (s = socket()) =>
  say(
    { type: 'ready', cols: 80, rows: 24, maxUploadBytes: 1024, webApps: [], version: '1.4.0' },
    s,
  );
const output = () => act(() => socket().onmessage?.({ data: bytes() }));
/** The server closes the connection, and any backoff the client armed runs out. */
const drop = () => {
  act(() => socket().close());
  act(() => vi.advanceTimersByTime(60_000));
};
const fail = (error = 'spawn /no/such/shell ENOENT') => say({ type: 'spawnFailed', error });
const card = () => screen.queryByRole('alertdialog');
const reconnect = () => fireEvent.click(screen.getByTestId('exit-reconnect'));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  FakeSocket.all = [];
  instance.focus.mockClear();
  told.made.mockReset();
  told.attached.mockReset();
  resetTabFocus();
  resetCreations();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const NONCE = 'aaaabbbb';

describe('TerminalPane: a shell that could not be started', () => {
  it('says why, offers Reconnect at once and opens no socket by itself', () => {
    render(pane('3', NONCE));
    accept();
    open(NONCE);
    fail();
    expect(screen.getByRole('alertdialog')).toHaveAccessibleName(
      'Could not start the shell: spawn /no/such/shell ENOENT',
    );
    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(
      'The tab keeps what it was running. Reconnecting tries again.',
    );
    expect(screen.getByTestId('exit-reconnect')).toHaveTextContent('Reconnect');
    drop();
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('keeps the keyboard on Reconnect when the tab is chosen again', () => {
    render(pane('3', NONCE));
    accept();
    open(NONCE);
    fail();
    expect(screen.getByTestId('exit-reconnect')).toHaveFocus();
    act(() => requestTabFocus('3'));
    expect(instance.focus).not.toHaveBeenCalled();
  });

  // What the terminal was to run is the server's to keep once it has made it.
  it('tries that very terminal again on Reconnect, and the card goes when the shell starts', () => {
    const nonce = create('3', 'build');
    render(pane('3', nonce));
    accept();
    open(nonce);
    fail();
    reconnect();
    expect(FakeSocket.all).toHaveLength(2);
    expect([nonceIn(socket()), tmuxOf(socket())]).toEqual([nonce, null]);
    expect(card()).toBeNull();
    accept();
    open(nonce);
    output();
    expect(card()).toBeNull();
  });

  it('shows one card, whatever else the server says about the same socket', () => {
    render(pane('3', NONCE));
    accept();
    open(NONCE);
    say({ type: 'exit', code: 1, signal: null });
    fail();
    say({ type: 'detached' });
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
    expect(card()).toHaveTextContent('Could not start the shell');
    expect(card()).not.toHaveTextContent('Session ended.');
    expect(card()).not.toHaveTextContent('Opened somewhere else.');
  });

  it('leaves with the tab when the pane switches to another one', () => {
    const { rerender } = render(pane('3', NONCE));
    accept();
    open(NONCE);
    fail();
    rerender(pane('4'));
    expect(card()).toBeNull();
  });

  // Reconnect would ask the terminal that has the id now to run what this one was for.
  it('gives way once the tab is another terminal', () => {
    const { rerender } = render(pane('3', NONCE));
    accept();
    open(NONCE);
    fail();
    expect(card()).toHaveAccessibleName('Could not start the shell: spawn /no/such/shell ENOENT');
    rerender(pane('3', 'bbbbcccc'));
    expect(card()).toHaveAccessibleName('This tab is another terminal now.');
    expect(screen.getByTestId('exit-reconnect')).toHaveTextContent('Open it');
    reconnect();
    expect(nonceIn(socket())).toBe('bbbbcccc');
    expect(card()).toBeNull();
    // Nor does the old reason come back once the other one is on screen.
    accept();
    open('bbbbcccc');
    output();
    expect(card()).toBeNull();
  });
});

describe('TerminalPane: a new terminal', () => {
  it.each([
    ['a named tmux session', 'build', 'build'],
    ['a new unnamed one', null, ''],
    ['a plain shell', undefined, null],
  ])(
    'is asked for by the same name until the server has it, and never after: %s',
    (_label, tmux, sent) => {
      const nonce = create('3', tmux);
      render(pane('3', nonce));
      expect(FakeSocket.all).toHaveLength(1);
      expect([newIn(socket()), tmuxOf(socket())]).toEqual([nonce, sent]);
      accept();
      // Nothing has come back, so the server may never have heard of it.
      drop();
      expect(FakeSocket.all).toHaveLength(2);
      expect([newIn(socket()), tmuxOf(socket())]).toEqual([nonce, sent]);
      accept();
      open(nonce);
      drop();
      expect(FakeSocket.all).toHaveLength(3);
      expect([newIn(socket()), nonceIn(socket()), tmuxOf(socket())]).toEqual([null, nonce, null]);
      expect(new URL(socket().url).searchParams.get('window')).toBe('wq3k9x2m1a');
    },
  );

  // Where another window has taken the id meanwhile.
  it('is under the id that the server says, and what was typed for it follows', () => {
    const nonce = create();
    const { rerender } = render(pane('3', nonce));
    type('git ');
    accept();
    open(nonce, socket(), '5');
    expect(told.attached.mock.calls).toEqual([['5', nonce]]);
    expect(socket().inputs).toEqual(['git ']);
    rerender(pane('5', nonce));
    type('status');
    // The connection is that terminal's already.
    expect(FakeSocket.all).toHaveLength(1);
    expect(socket().inputs).toEqual(['git ', 'status']);
    drop();
    expect(new URL(socket().url).searchParams.get('session')).toBe('5');
    expect([newIn(socket()), nonceIn(socket())]).toEqual([null, nonce]);
  });

  // The list has another tab under the id before the server has answered: the tab goes on under one that
  // is free, and what the server is asked stays the same.
  it('is waited for on the same connection when its tab gets another id meanwhile', () => {
    const nonce = create();
    const { rerender } = render(pane('3', nonce));
    accept();
    type('ls');
    rerender(pane('4', nonce));
    expect(FakeSocket.all).toHaveLength(1);
    open(nonce, socket(), '4');
    expect(told.attached).toHaveBeenLastCalledWith('4', nonce);
    expect(socket().inputs).toEqual(['ls']);
    drop();
    expect(new URL(socket().url).searchParams.get('session')).toBe('4');
  });

  it('is not made again when it had ended by then', () => {
    const nonce = create();
    render(pane('3', nonce));
    accept();
    say({ type: 'exit', code: null, signal: null });
    drop();
    expect(card()).toHaveTextContent('Session ended.');
    expect(FakeSocket.all).toHaveLength(1);
    reconnect();
    expect([newIn(socket()), nonceIn(socket())]).toEqual([null, nonce]);
  });

  // The answer can come before the pane has its xterm, which waits for the image module.
  it('takes what is typed on the way to it when the answer came before the pane', () => {
    const nonce = create();
    accept();
    open(nonce);
    render(pane('3', nonce));
    type('ls');
    accept();
    open(nonce);
    expect(socket().inputs).toEqual(['ls']);
  });

  it('sends that also when the pane leaves before the connection is answered', () => {
    const nonce = create();
    accept();
    open(nonce);
    const { rerender } = render(pane('3', nonce));
    const own = socket();
    accept();
    type('ls');
    rerender(pane('4', 'bbbbbbbb'));
    act(() => own.onmessage?.({ data: JSON.stringify({ type: 'opened', id: '3', nonce }) }));
    expect(own.inputs).toEqual(['ls']);
  });

  it('keeps nothing for a terminal that closed before a pane showed it', () => {
    const nonce = create();
    accept();
    open(nonce);
    pruneCreations((listed) => listed !== nonce);
    render(pane('3', nonce));
    expect(creationOf(nonce)).toBeUndefined();
  });

  // One from before the names says nothing of the kind, and greets at once.
  it('stays without a name where the server has none, and takes what was typed', () => {
    const nonce = create('3', 'build');
    render(pane('3', nonce));
    type('ls');
    accept();
    greet();
    expect(told.attached.mock.calls).toEqual([['3', null]]);
    expect(socket().inputs).toEqual(['ls']);
    drop();
    expect([newIn(socket()), nonceIn(socket()), tmuxOf(socket())]).toEqual([null, null, null]);
  });
});

describe('TerminalPane: a new terminal whose tab is left before the server has answered', () => {
  const setup = () => {
    const nonce = create();
    const { rerender, unmount } = render(pane('3', nonce));
    const names: Record<string, string> = { '3': nonce, '4': 'ccccdddd' };
    const [first] = FakeSocket.all;
    return { nonce, first: first!, unmount, show: (id: string) => rerender(pane(id, names[id])) };
  };
  const askingFor = (id: string) => FakeSocket.all.filter((s) => s.url.includes(`session=${id}`));

  it.each([
    ['the server has the connection', true],
    ['the connection is still being made', false],
  ])('is asked for once, and shown on that connection, though %s', (_label, isOpen) => {
    const { nonce, first, show } = setup();
    if (isOpen) accept(first);
    show('4');
    expect(first.readyState).not.toBe(FakeSocket.CLOSED);
    show('3');
    if (!isOpen) accept(first);
    open(nonce, first);
    expect(askingFor('3')).toEqual([first]);
    expect(first.readyState).toBe(FakeSocket.OPEN);
    expect(told.attached).toHaveBeenLastCalledWith('3', nonce);
    expect(card()).toBeNull();
    // The pane hears all of it: this connection is its own again.
    say({ type: 'spawnFailed', error: 'no such shell' }, first);
    expect(card()).toHaveTextContent('Could not start the shell');
  });

  it('gets every key typed for it, in order, and no other terminal gets one', () => {
    const { nonce, first, show } = setup();
    type('git ');
    accept(first);
    type('status');
    show('4');
    accept();
    open('ccccdddd');
    type('elsewhere');
    show('3');
    type(' --short');
    expect(first.inputs).toEqual([]);
    open(nonce, first);
    type('\r');
    expect(first.inputs).toEqual(['git ', 'status', ' --short', '\r']);
    expect(askingFor('4').flatMap((s) => s.inputs)).toEqual(['elsewhere']);
  });

  it.each([
    ['another tab is shown', (at: ReturnType<typeof setup>) => at.show('4')],
    ['the pane itself has gone', (at: ReturnType<typeof setup>) => at.unmount()],
  ])('is made and gets its keys though %s, and says where it is', (_label, leave) => {
    const at = setup();
    accept(at.first);
    type('make\r');
    leave(at);
    told.attached.mockClear();
    open(at.nonce, at.first, '5');
    expect(told.made.mock.calls).toEqual([['5', at.nonce]]);
    expect(told.attached).not.toHaveBeenCalled();
    expect(at.first.inputs).toEqual(['make\r']);
    expect(at.first.readyState).toBe(FakeSocket.CLOSED);
    expect(creationOf(at.nonce)).toBeUndefined();
  });

  it('is attached to by its name when the pane comes back after that', () => {
    const { nonce, first, show } = setup();
    accept(first);
    show('4');
    open(nonce, first);
    show('3');
    expect([newIn(socket()), nonceIn(socket())]).toEqual([null, nonce]);
  });

  it.each([
    ['a server that names none greets', () => greet(FakeSocket.all[0])],
    ['it had ended', () => say({ type: 'exit', code: null, signal: null }, FakeSocket.all[0])],
  ])('is asked for no more once %s', (_label, answer) => {
    const { nonce, first, show } = setup();
    accept(first);
    show('4');
    answer();
    expect(creationOf(nonce)).toBeUndefined();
    expect(first.readyState).toBe(FakeSocket.CLOSED);
    act(() => vi.advanceTimersByTime(60_000));
    expect(askingFor('3')).toEqual([first]);
  });

  it('goes on being asked for when the connection drops meanwhile', () => {
    const { nonce, first, show } = setup();
    accept(first);
    show('4');
    act(() => first.close());
    act(() => vi.advanceTimersByTime(60_000));
    const again = askingFor('3').at(-1)!;
    expect(again).not.toBe(first);
    expect(newIn(again)).toBe(nonce);
    accept(again);
    open(nonce, again);
    expect(told.made).toHaveBeenCalledWith('3', nonce);
  });
});
