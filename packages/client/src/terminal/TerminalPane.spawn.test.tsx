// A shell that could not be started, and a terminal from the moment it is asked for until the server has
// said which one it is. The data socket is the real WsClient over a fake WebSocket, so "opens no socket
// by itself" and "asks for no tmux session" are about what reaches the server. xterm, the upload hook
// and the gestures are mocked at their seams.
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@palmux/shared';
import { DEFAULTS } from '../settings/settings';
import { createSplitRegistry } from '../session/SplitFocusContext';
import { requestTabFocus, resetTabFocus } from '../session/tab-focus';
import { cancelCreation, creationOf, resetCreations } from './creating';
import { TerminalPane, type AskedTerminal } from './TerminalPane';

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

/** What App holds of the terminals it asked for, until the pane says which one the server made. */
const asked = new Map<string, AskedTerminal>();

const registry = createSplitRegistry();
const told = { taken: vi.fn(), attached: vi.fn() };
const pane = (sessionId: string, nonce?: string) => (
  <TerminalPane
    slot="p0"
    sessionId={sessionId}
    nonce={nonce}
    onIdTaken={told.taken}
    onAttached={(id, name) => {
      if (name !== null && asked.has(id)) asked.set(id, { nonce: name });
      told.attached(id, name);
    }}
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
    askedTerminal={(id) => asked.get(id)}
    window="wq3k9x2m1a"
    gestures={{ getFontSize: () => 14, setFontSize: () => {}, focusKeyboard: () => {} }}
  />
);

const socket = () => FakeSocket.all.at(-1)!;
const tmuxOf = (s: FakeSocket) => new URL(s.url).searchParams.get('tmux');
const nonceIn = (s: FakeSocket) => new URL(s.url).searchParams.get('nonce');
const type = (text: string) => registry.apiFor('p0')!.sendInput(text);
const bytes = () => Uint8Array.from('$ ', (c) => c.charCodeAt(0)).buffer;
const accept = (s = socket()) =>
  act(() => {
    s.readyState = FakeSocket.OPEN;
    s.onopen?.();
  });
const say = (msg: ServerMessage, s = socket()) =>
  act(() => s.onmessage?.({ data: JSON.stringify(msg) }));
/** The server took the attach: the first thing it says is which terminal that is on. */
const open = (nonce: string, s = socket()) => say({ type: 'opened', nonce }, s);
/** What it goes on with, where `listed` is the terminal that has the id by then. */
const greet = (listed: string, s = socket()) => {
  say(
    { type: 'ready', cols: 80, rows: 24, maxUploadBytes: 1024, webApps: [], version: '2.0.0' },
    s,
  );
  say(
    {
      type: 'sessions',
      ids: ['3'],
      titles: {},
      tabs: [{ id: '3', kind: 'terminal', nonce: listed }],
      groups: [],
    },
    s,
  );
};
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
  asked.clear();
  instance.focus.mockClear();
  told.taken.mockReset();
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
    render(pane('3'));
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
    render(pane('3'));
    accept();
    open(NONCE);
    fail();
    expect(screen.getByTestId('exit-reconnect')).toHaveFocus();
    act(() => requestTabFocus('3'));
    expect(instance.focus).not.toHaveBeenCalled();
  });

  // What the terminal was to run is the server's to keep once it has made it.
  it('tries that very terminal again on Reconnect, and the card goes when the shell starts', () => {
    asked.set('3', { tmux: 'build' });
    const { rerender } = render(pane('3'));
    accept();
    open(NONCE);
    fail();
    rerender(pane('3', NONCE));
    reconnect();
    expect(FakeSocket.all).toHaveLength(2);
    expect([nonceIn(socket()), tmuxOf(socket())]).toEqual([NONCE, null]);
    expect(card()).toBeNull();
    accept();
    open(NONCE);
    output();
    expect(card()).toBeNull();
  });

  it('shows one card, whatever else the server says about the same socket', () => {
    render(pane('3'));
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
    const { rerender } = render(pane('3'));
    accept();
    open(NONCE);
    fail();
    rerender(pane('4'));
    expect(card()).toBeNull();
  });

  // Reconnect would ask the terminal that has the id now to run what this one was for.
  it('gives way once the tab is another terminal', () => {
    const { rerender } = render(pane('3'));
    accept();
    open(NONCE);
    fail();
    rerender(pane('3', NONCE));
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

describe('TerminalPane: the tmux target of a new terminal', () => {
  it.each([
    ['a named session', 'build', 'build'],
    ['a new unnamed one', null, ''],
  ])(
    'is asked for until the server has made the terminal, and never after: %s',
    (_l, tmux, sent) => {
      asked.set('3', { tmux });
      render(pane('3'));
      expect(tmuxOf(socket())).toBe(sent);
      accept();
      // Nothing has come back, so the server may never have heard of it.
      drop();
      expect(FakeSocket.all).toHaveLength(2);
      expect([nonceIn(socket()), tmuxOf(socket())]).toEqual(['', sent]);
      accept();
      open(NONCE);
      drop();
      expect(FakeSocket.all).toHaveLength(3);
      expect([nonceIn(socket()), tmuxOf(socket())]).toEqual([NONCE, null]);
      expect(new URL(socket().url).searchParams.get('window')).toBe('wq3k9x2m1a');
    },
  );

  it('is not asked for when the pane comes back to a tab that has printed nothing', () => {
    asked.set('3', { tmux: 'build' });
    const { rerender } = render(pane('3'));
    accept();
    open(NONCE);
    rerender(pane('4', 'ccccdddd'));
    expect(tmuxOf(socket())).toBeNull();
    rerender(pane('3', NONCE));
    expect([nonceIn(socket()), tmuxOf(socket())]).toEqual([NONCE, null]);
  });
});

describe('TerminalPane: which terminal a new one is', () => {
  it('is what its own connection says first, and never what a list has under the id', () => {
    render(pane('3'));
    accept();
    open(NONCE);
    // It has closed since, and the id is another terminal's.
    greet('bbbbcccc');
    expect(told.attached.mock.calls).toEqual([['3', NONCE]]);
    drop();
    expect(nonceIn(socket())).toBe(NONCE);
  });

  // The app hears of a name and the pane is drawn with it a moment later.
  it('is asked for by its name as soon as the app has that', () => {
    asked.set('3', { nonce: NONCE });
    render(pane('3'));
    expect(nonceIn(socket())).toBe(NONCE);
    expect(creationOf('3')).toBeUndefined();
  });

  // One from before the nonces says nothing of the kind, and greets at once.
  it('stays without a name where the server has none, and takes what was typed', () => {
    asked.set('3', { tmux: 'build' });
    render(pane('3'));
    type('ls');
    accept();
    say({ type: 'ready', cols: 80, rows: 24, maxUploadBytes: 1024, webApps: [], version: '1.4.0' });
    expect(told.attached.mock.calls).toEqual([['3', null]]);
    expect(socket().inputs).toEqual(['ls']);
    expect(creationOf('3')).toBeUndefined();
    drop();
    expect([nonceIn(socket()), tmuxOf(socket())]).toEqual([null, null]);
  });
});

// The server makes the terminal on the connection that asks for it, and says nowhere else which one it
// made. A second connection would be refused by the first one's terminal, and ask for another.
describe('TerminalPane: a new terminal whose tab is left before the server has answered', () => {
  /** The pane as App draws it: once the connection has named the terminal, the pane is told the name. */
  const Named = ({ sessionId }: { sessionId: string }) => {
    const [names, setNames] = useState<Record<string, string>>({ '4': 'ccccdddd' });
    told.attached.mockImplementation((id: string, nonce: string | null) => {
      if (nonce !== null) setNames((prev) => ({ ...prev, [id]: nonce }));
    });
    return pane(sessionId, names[sessionId]);
  };
  const setup = () => {
    const { rerender, unmount } = render(<Named sessionId="3" />);
    const [first] = FakeSocket.all;
    return { first: first!, unmount, show: (id: string) => rerender(<Named sessionId={id} />) };
  };
  const askingFor = (id: string) => FakeSocket.all.filter((s) => s.url.includes(`session=${id}`));

  it.each([
    ['the server has the connection', true],
    ['the connection is still being made', false],
  ])('is asked for once, and shown on that connection, though %s', (_label, isOpen) => {
    const { first, show } = setup();
    if (isOpen) accept(first);
    show('4');
    expect(first.readyState).not.toBe(FakeSocket.CLOSED);
    show('3');
    if (!isOpen) accept(first);
    open(NONCE, first);
    expect(askingFor('3')).toEqual([first]);
    expect(first.readyState).toBe(FakeSocket.OPEN);
    expect(told.attached).toHaveBeenLastCalledWith('3', NONCE);
    expect(told.taken).not.toHaveBeenCalled();
    expect(card()).toBeNull();
    // The pane hears all of it: this connection is its own again.
    say({ type: 'spawnFailed', error: 'no such shell' }, first);
    expect(card()).toHaveTextContent('Could not start the shell');
  });

  it('gets every key typed for it, in order, and no other terminal gets one', () => {
    const { first, show } = setup();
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
    open(NONCE, first);
    type('\r');
    expect(first.inputs).toEqual(['git ', 'status', ' --short', '\r']);
    expect(askingFor('4').flatMap((s) => s.inputs)).toEqual(['elsewhere']);
  });

  it('gets them though nobody shows it by the time it is made', () => {
    const { first, show } = setup();
    accept(first);
    type('make\r');
    show('4');
    open(NONCE, first);
    expect(first.inputs).toEqual(['make\r']);
    expect(first.readyState).toBe(FakeSocket.CLOSED);
  });

  it('takes the keys with it when the server refuses it', () => {
    const { first, show } = setup();
    accept(first);
    type('make\r');
    show('4');
    show('3');
    say({ type: 'idTaken' }, first);
    expect(told.taken.mock.calls).toEqual([['3']]);
    type('ls\r');
    // The pane is given another id, and the terminal under it is another one.
    show('5');
    accept();
    open('eeeeffff');
    expect(FakeSocket.all.flatMap((s) => s.inputs)).toEqual([]);
  });

  it('is named while another tab is shown, and attached to when the pane comes back', () => {
    const { first, show } = setup();
    accept(first);
    show('4');
    const shown = socket();
    expect(creationOf('3')).toBeDefined();
    told.attached.mockClear();
    open(NONCE, first);
    // Named, and at once no longer attached: what it prints from here on is on no screen.
    expect(told.attached.mock.calls).toEqual([
      ['3', NONCE],
      ['3', null],
    ]);
    expect(creationOf('3')).toBeUndefined();
    expect(first.readyState).toBe(FakeSocket.CLOSED);
    expect(shown.readyState).not.toBe(FakeSocket.CLOSED);
    show('3');
    expect(nonceIn(socket())).toBe(NONCE);
  });

  it('is named though the pane itself has gone', () => {
    const { first, unmount } = setup();
    accept(first);
    unmount();
    told.attached.mockClear();
    open(NONCE, first);
    expect(told.attached).toHaveBeenCalledWith('3', NONCE);
    expect(first.readyState).toBe(FakeSocket.CLOSED);
  });

  it('is over for a server that names none as soon as that one greets', () => {
    const { first, show } = setup();
    accept(first);
    show('4');
    greet('', first);
    expect(creationOf('3')).toBeUndefined();
    expect(first.readyState).toBe(FakeSocket.CLOSED);
  });

  it('is told that the id was refused, and asks for it no more', () => {
    const { first, show } = setup();
    accept(first);
    show('4');
    say({ type: 'idTaken' }, first);
    expect(told.taken.mock.calls).toEqual([['3']]);
    expect(creationOf('3')).toBeUndefined();
    drop();
    expect(askingFor('3')).toEqual([first]);
  });

  // Another window has the id, by the list, and this connection may not be open yet. Left to itself it
  // could make the terminal after all, once the id is free again, and nobody would know of it.
  it.each([
    ['the pane shows it', false],
    ['another tab is shown', true],
  ])('is not made any more once the app has given it up, while %s', (_label, isLeft) => {
    const { first, show } = setup();
    if (isLeft) show('4');
    act(() => cancelCreation('3'));
    show('4');
    act(() => vi.advanceTimersByTime(60_000));
    expect(first.readyState).toBe(FakeSocket.CLOSED);
    expect(askingFor('3')).toEqual([first]);
    expect(creationOf('3')).toBeUndefined();
  });

  it('goes on being asked for when the connection drops meanwhile', () => {
    const { first, show } = setup();
    accept(first);
    show('4');
    act(() => first.close());
    act(() => vi.advanceTimersByTime(60_000));
    const again = askingFor('3').at(-1)!;
    expect(again).not.toBe(first);
    accept(again);
    open(NONCE, again);
    expect(told.attached).toHaveBeenCalledWith('3', NONCE);
  });

  it('keeps nothing open once it is answered', () => {
    const { first, show } = setup();
    accept(first);
    open(NONCE, first);
    show('4');
    expect(creationOf('3')).toBeUndefined();
  });
});
