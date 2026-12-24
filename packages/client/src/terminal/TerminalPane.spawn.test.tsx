// A shell that could not be started, and the tmux target that waits for a spawn that works. The data
// socket is the real WsClient over a fake WebSocket, so "opens no socket by itself" and "reconnects
// without tmux=" are about what reaches the server. xterm, the upload hook and the gestures are
// mocked at their seams.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@palmux/shared';
import { DEFAULTS } from '../settings/settings';
import { createSplitRegistry } from '../session/SplitFocusContext';
import { requestTabFocus, resetTabFocus } from '../session/tab-focus';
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

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(): void {}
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

/** App's pending map, served as App serves it: `'peek'` reads, without it the entry is taken. */
const pending = new Map<string, string | null>();
const takeSpawnTmux = (id: string, peek?: 'peek'): string | null | undefined => {
  const target = pending.get(id);
  if (peek === undefined) pending.delete(id);
  return target;
};

const registry = createSplitRegistry();
const pane = (sessionId: string) => (
  <TerminalPane
    slot="p0"
    sessionId={sessionId}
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
    takeSpawnTmux={takeSpawnTmux}
    window="wq3k9x2m1a"
    gestures={{ getFontSize: () => 14, setFontSize: () => {}, focusKeyboard: () => {} }}
  />
);

const socket = () => FakeSocket.all.at(-1)!;
const tmuxOf = (s: FakeSocket) => new URL(s.url).searchParams.get('tmux');
const bytes = () => Uint8Array.from('$ ', (c) => c.charCodeAt(0)).buffer;
const accept = (s = socket()) =>
  act(() => {
    s.readyState = FakeSocket.OPEN;
    s.onopen?.();
  });
const say = (msg: ServerMessage) => act(() => socket().onmessage?.({ data: JSON.stringify(msg) }));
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
  pending.clear();
  instance.focus.mockClear();
  resetTabFocus();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('TerminalPane: a shell that could not be started', () => {
  it('says why, offers Reconnect at once and opens no socket by itself', () => {
    render(pane('3'));
    accept();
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
    fail();
    expect(screen.getByTestId('exit-reconnect')).toHaveFocus();
    act(() => requestTabFocus('3'));
    expect(instance.focus).not.toHaveBeenCalled();
  });

  it('tries again on Reconnect, and the card goes when the shell starts', () => {
    pending.set('3', 'build');
    render(pane('3'));
    accept();
    fail();
    reconnect();
    expect(FakeSocket.all).toHaveLength(2);
    expect(tmuxOf(socket())).toBe('build');
    expect(card()).toBeNull();
    accept();
    output();
    expect(card()).toBeNull();
    expect(pending.has('3')).toBe(false);
  });

  // A server that drops the failed shell's mirror may evict or end this socket as well: the reason
  // the shell did not start stays the one thing shown.
  it('keeps the tmux target whatever the failed socket still delivers', () => {
    pending.set('3', 'build');
    render(pane('3'));
    accept();
    fail();
    say({ type: 'exit', code: 1, signal: null });
    output();
    reconnect();
    expect(tmuxOf(socket())).toBe('build');
    expect(pending.get('3')).toBe('build');
  });

  it('shows one card, whatever else the server says about the same socket', () => {
    render(pane('3'));
    accept();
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
    fail();
    rerender(pane('4'));
    expect(card()).toBeNull();
  });
});

describe('TerminalPane: the tmux target of a new terminal', () => {
  it.each([
    ['live output', () => output()],
    [
      'a replay',
      () => {
        say({ type: 'snapshot' });
        output();
      },
    ],
  ])('is asked for until %s arrives, and never after', (_label, firstOutput) => {
    pending.set('3', 'build');
    render(pane('3'));
    expect(tmuxOf(socket())).toBe('build');
    accept();
    // Nothing has come out of the shell yet, so a reconnect cannot know it started.
    drop();
    expect(FakeSocket.all).toHaveLength(2);
    expect(tmuxOf(socket())).toBe('build');
    accept();
    firstOutput();
    expect(pending.has('3')).toBe(false);
    drop();
    expect(FakeSocket.all).toHaveLength(3);
    expect(tmuxOf(socket())).toBeNull();
    expect(new URL(socket().url).searchParams.get('window')).toBe('wq3k9x2m1a');
  });

  it('is spent the same way when it asks for a new unnamed session', () => {
    pending.set('3', null);
    render(pane('3'));
    expect(tmuxOf(socket())).toBe('');
    accept();
    output();
    drop();
    expect(tmuxOf(socket())).toBeNull();
  });

  it('goes when the shell exits before printing anything', () => {
    pending.set('3', 'build');
    render(pane('3'));
    accept();
    say({ type: 'exit', code: 0, signal: null });
    expect(pending.has('3')).toBe(false);
  });

  it('is still asked for when the pane comes back to a tab that has printed nothing', () => {
    pending.set('3', 'build');
    const { rerender } = render(pane('3'));
    accept();
    rerender(pane('4'));
    expect(tmuxOf(socket())).toBeNull();
    rerender(pane('3'));
    expect(tmuxOf(socket())).toBe('build');
  });

  it('of the tab the pane moved to is out of reach of a late frame from the old socket', () => {
    pending.set('3', 'build');
    pending.set('4', 'notes');
    const { rerender } = render(pane('3'));
    accept();
    // A frame the first tab's socket had already handed over when the pane moved on.
    const late = socket().onmessage!;
    rerender(pane('4'));
    act(() => late({ data: bytes() }));
    expect(pending.get('4')).toBe('notes');
  });
});
