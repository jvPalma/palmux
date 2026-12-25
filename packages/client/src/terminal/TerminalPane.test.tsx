// The pane's answer to the server's eviction notice. xterm, the upload hook and the gestures are
// mocked at their seams; the data socket is a fake that this test speaks for.
import type { ComponentProps } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliGoto, CliResultEntry, CliResultMessage, ServerMessage } from '@palmux/shared';
import { DEFAULTS } from '../settings/settings';
import { createSplitRegistry } from '../session/SplitFocusContext';
import { resetCreations } from './creating';
import { TerminalPane } from './TerminalPane';
import { session } from '../agent/agent-test-support';
import { readDraft, resetDrafts } from '../agent/chat-drafts';
import { followSessions, resetShown } from '../agent/shown-session';
import { requestTabFocus, resetTabFocus, takeTabFocus } from '../session/tab-focus';
import type { UseTerminalParams } from './useTerminal';
import type { useFileUpload } from './useFileUpload';

const { sockets } = vi.hoisted(() => ({
  sockets: [] as Array<{
    url: string;
    message: (msg: ServerMessage) => void;
    open: () => void;
    close: () => void;
    stopped: boolean;
    results: CliResultMessage[];
    sizes: Array<[number, number]>;
    nonces: string[];
  }>,
}));

vi.mock('../lib/ws', () => ({
  WsClient: class {
    url: string;
    stopped = false;
    results: CliResultMessage[] = [];
    sizes: Array<[number, number]> = [];
    nonces: string[] = [];
    private readonly messageHandlers: Array<(msg: ServerMessage) => void> = [];
    private readonly openHandlers: Array<() => void> = [];
    private readonly closeHandlers: Array<() => void> = [];
    constructor(url: string) {
      this.url = url;
      sockets.push(this as never);
    }
    message(msg: ServerMessage) {
      for (const h of this.messageHandlers) h(msg);
    }
    open() {
      for (const h of this.openHandlers) h();
    }
    close() {
      for (const h of this.closeHandlers) h();
    }
    onBinary() {}
    onMessage(h: (msg: ServerMessage) => void) {
      this.messageHandlers.push(h);
    }
    onOpen(h: () => void) {
      this.openHandlers.push(h);
    }
    onClose(h: () => void) {
      this.closeHandlers.push(h);
    }
    connect() {}
    stopReconnect() {
      this.stopped = true;
    }
    retire() {}
    destroy() {}
    sendResize(cols: number, rows: number) {
      this.sizes.push([cols, rows]);
    }
    isOpen() {
      return true;
    }
    holdInput() {}
    nameTerminal(_id: string, nonce: string) {
      this.nonces.push(nonce);
    }
    sendInput() {
      return true;
    }
    sendCliResult(msg: CliResultMessage) {
      this.results.push(msg);
      return true;
    }
  },
}));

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
/** What the pane hands the two hooks, read as they would read it: at the moment something happens. */
let terminalParams: UseTerminalParams;
let uploadParams: Parameters<typeof useFileUpload>[0];
vi.mock('./useTerminal', () => ({
  openLink: () => {},
  useTerminal: (params: UseTerminalParams) => {
    terminalParams = params;
    return terminal;
  },
}));
vi.mock('./useFileUpload', () => ({
  useFileUpload: (params: typeof uploadParams) => {
    uploadParams = params;
    return {
      dragActive: false,
      openPicker: () => false,
      openImagePicker: () => false,
      uploadFile: () => Promise.resolve(),
    };
  },
}));
vi.mock('../mobile/useMobileGestures', () => ({ useMobileGestures: () => {} }));
const { downloadFromServer } = vi.hoisted(() => ({
  downloadFromServer: vi.fn<(pattern: string) => Promise<string | null>>(),
}));
vi.mock('./download', () => ({ downloadFromServer }));

const pane = (
  sessionId: string,
  onTransferError: (msg: string) => void = () => {},
  cli: {
    onCliOpen?: (paths: string[], goto?: CliGoto[]) => CliResultEntry[];
    onCliGit?: (repo: string) => { results: CliResultEntry[]; note?: string };
    onCliWeb?: (url: string) => CliResultEntry;
  } = {},
  extra: Partial<ComponentProps<typeof TerminalPane>> = {},
) => (
  <TerminalPane
    slot="p0"
    sessionId={sessionId}
    registry={createSplitRegistry()}
    settings={DEFAULTS}
    mobileActive={false}
    focused
    inSplit={false}
    maxUploadBytes={1024}
    isBlocked={() => false}
    onAutoCopy={() => {}}
    onTransferError={onTransferError}
    onCliOpen={cli.onCliOpen ?? (() => [])}
    onCliGit={cli.onCliGit ?? (() => ({ results: [] }))}
    onCliWeb={cli.onCliWeb ?? ((url) => ({ path: url, ok: true }))}
    onFocusRequest={() => {}}
    gestures={{ getFontSize: () => 14, setFontSize: () => {}, focusKeyboard: () => {} }}
    {...extra}
  />
);
const paneWith = (sessionId: string, extra: Partial<ComponentProps<typeof TerminalPane>>) =>
  pane(sessionId, undefined, {}, extra);
const overlay = () => screen.queryByRole('alertdialog');
const socketFor = (id: string) => sockets.filter((s) => s.url.includes(`session=${id}&`)).at(-1)!;

beforeEach(resetCreations);

describe('TerminalPane eviction', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sockets.length = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a rival takeover shows "Opened somewhere else." with Take back at once', () => {
    render(pane('3'));
    act(() => socketFor('3').message({ type: 'detached' }));
    expect(overlay()).toHaveTextContent('Opened somewhere else.');
    expect(screen.getByTestId('exit-reconnect')).toHaveTextContent('Take back');
    expect(socketFor('3').stopped).toBe(true);
  });

  // A tab moved to another window, whose attach reached this pane before the broadcast that
  // moved it did: the broadcast takes the pane to another tab, and nothing is shown meanwhile.
  it('a move to another window shows nothing, stops reconnecting, and leaves with the tab', () => {
    const { rerender } = render(pane('3'));
    act(() => socketFor('3').message({ type: 'detached', moved: true }));
    expect(overlay()).toBeNull();
    expect(socketFor('3').stopped).toBe(true);
    act(() => vi.advanceTimersByTime(1000));
    expect(overlay()).toBeNull();
    rerender(pane('4'));
    act(() => vi.advanceTimersByTime(5000));
    expect(overlay()).toBeNull();
  });

  // The broadcast never takes it away (this window's control socket missed it, and a reclaim gave
  // the tab back): the pane would sit frozen with no way out, so the takeover shows after all.
  it('a move whose tab never leaves shows the takeover after the hold', () => {
    render(pane('3'));
    act(() => socketFor('3').message({ type: 'detached', moved: true }));
    act(() => vi.advanceTimersByTime(1999));
    expect(overlay()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(overlay()).toHaveTextContent('Opened somewhere else.');
  });

  // The pane is keyed by pane, so a tab switch swaps the session in place: the old tab's takeover
  // must not sit over the new one for the connect round trip.
  it('drops the takeover the moment the pane switches to another tab', () => {
    const { rerender } = render(pane('3'));
    act(() => socketFor('3').message({ type: 'detached' }));
    expect(overlay()).not.toBeNull();
    rerender(pane('4'));
    expect(overlay()).toBeNull();
  });
});

// A pill click or a chord asks for the keyboard. A switch between two terminals of one pane keeps
// the same xterm, so without the request focus stayed on the pill and the shell needed a click.
describe('TerminalPane keyboard focus', () => {
  beforeEach(() => {
    sockets.length = 0;
    instance.focus.mockClear();
    resetTabFocus();
  });

  it('takes the keyboard when the tab it switches to was chosen, once', () => {
    const { rerender } = render(pane('3'));
    requestTabFocus('4');
    expect(instance.focus).not.toHaveBeenCalled();
    rerender(pane('4'));
    expect(instance.focus).toHaveBeenCalledTimes(1);
    rerender(pane('4'));
    expect(instance.focus).toHaveBeenCalledTimes(1);
  });

  it('takes it at once for the tab it already shows', () => {
    render(pane('3'));
    requestTabFocus('3');
    expect(instance.focus).toHaveBeenCalledTimes(1);
  });

  it('leaves the keyboard alone on a switch nobody chose (a broadcast)', () => {
    const { rerender } = render(pane('3'));
    rerender(pane('4'));
    expect(instance.focus).not.toHaveBeenCalled();
  });

  it("leaves the exit overlay's button focused", () => {
    render(pane('3'));
    act(() => socketFor('3').message({ type: 'detached' }));
    requestTabFocus('3');
    expect(instance.focus).not.toHaveBeenCalled();
  });
});

// The chat covers the terminal, which stays mounted and attached under it. Everything that would move
// the keyboard, a paste or the focus to the hidden terminal has to go to the composer instead.
describe('TerminalPane under the chat', () => {
  beforeEach(() => {
    sockets.length = 0;
    instance.focus.mockClear();
    resetTabFocus();
    resetShown();
    resetDrafts();
  });

  it('leaves the request for the keyboard to the composer, and takes it once the chat is off', () => {
    const { rerender } = render(paneWith('3', { chatOn: true }));
    requestTabFocus('3');
    expect(instance.focus).not.toHaveBeenCalled();
    rerender(paneWith('3', { chatOn: false }));
    expect(instance.focus).toHaveBeenCalledTimes(1);
  });

  it('takes nothing the composer already took', () => {
    const { rerender } = render(paneWith('3', { chatOn: true }));
    requestTabFocus('3');
    expect(takeTabFocus('3')).toBe(true);
    rerender(paneWith('3', { chatOn: false }));
    expect(instance.focus).not.toHaveBeenCalled();
  });

  it('is not the focused pane to a paste or a clipboard chord, and does not take focus after an upload', () => {
    const { rerender } = render(paneWith('3', { chatOn: true }));
    expect(terminalParams.getFocused?.()).toBe(false);
    expect(uploadParams.getFocused?.()).toBe(false);
    uploadParams.onUploaded?.();
    expect(instance.focus).not.toHaveBeenCalled();

    rerender(paneWith('3', { chatOn: false }));
    expect(terminalParams.getFocused?.()).toBe(true);
    expect(uploadParams.getFocused?.()).toBe(true);
    uploadParams.onUploaded?.();
    expect(instance.focus).toHaveBeenCalledTimes(1);
  });

  it('leaves the keyboard in the pane the user has gone to when an upload ends', () => {
    const { rerender } = render(paneWith('3', {}));
    rerender(paneWith('3', { focused: false }));
    uploadParams.onUploaded?.();
    expect(instance.focus).not.toHaveBeenCalled();
  });

  // Typed into the hidden terminal they would wait unseen on Claude's input line, and go out with the
  // next message sent from the chat.
  it('puts dictated words and an uploaded file’s path in the message, not in the terminal', () => {
    const registry = createSplitRegistry();
    const { rerender } = render(paneWith('3', { registry, chatOn: true }));
    const typed = vi.spyOn(sockets[0] as unknown as { sendInput: () => boolean }, 'sendInput');
    // No session to write to: the caller hears that nothing took the words.
    expect(registry.apiFor('p0')?.paste('fix the bug')).toBe(false);
    followSessions('3', [session()], true);
    expect(registry.apiFor('p0')?.paste('fix the bug')).toBe(true);
    expect(uploadParams.destination().message?.('/tmp/shot.png')).toBe(true);
    expect(readDraft(session()).text).toBe('fix the bug /tmp/shot.png');
    expect(typed).not.toHaveBeenCalled();

    rerender(paneWith('3', { registry, chatOn: false }));
    expect(uploadParams.destination().message).toBeNull();
    act(() => sockets[0]!.message({ type: 'opened', id: '3', nonce: '0a1b2c3d' }));
    // Its shell may still fail to start, and the path would be gone.
    expect(uploadParams.sendToPty('/tmp/shot.png')).toBe(false);
    act(() => sockets[0]!.message({ type: 'snapshot' }));
    expect(uploadParams.sendToPty('/tmp/shot.png')).toBe(true);
    expect(registry.apiFor('p0')?.paste('ls')).toBe(true);
    expect(typed.mock.calls).toEqual([['/tmp/shot.png'], ['ls']]);
  });

  // Dictated words come seconds after the owner began to speak.
  it('puts words where the pane was as they were begun, and on another terminal nowhere', () => {
    const registry = createSplitRegistry();
    followSessions('3', [session()], true);
    const { rerender } = render(paneWith('3', { registry, chatOn: false }));
    const typed = vi.spyOn(sockets[0] as unknown as { sendInput: () => boolean }, 'sendInput');
    const { destination, paste } = registry.apiFor('p0')!;
    const terminal3 = destination();
    rerender(paneWith('3', { registry, chatOn: true }));
    const chat = destination();
    expect(paste('ls', terminal3)).toBe(true);
    expect([typed.mock.calls, readDraft(session()).text]).toEqual([[['ls']], '']);

    rerender(paneWith('4', { registry, chatOn: false }));
    const elsewhere = vi.spyOn(
      socketFor('4') as unknown as { sendInput: () => boolean },
      'sendInput',
    );
    expect(paste('ls', terminal3)).toBe(false);
    expect(paste('fix the bug', chat)).toBe(true);
    expect([elsewhere.mock.calls, readDraft(session()).text]).toEqual([[], 'fix the bug']);
  });

  // The terminal's overlays carry a z-index the chat's box does not outrank, and its controls would
  // still take a Tab.
  it('is hidden, and still says which terminal it is', () => {
    const { rerender } = render(paneWith('3', { chatOn: true }));
    const wrap = document.querySelector<HTMLElement>('.term-wrap')!;
    expect(wrap).not.toBeVisible();
    expect(wrap.dataset['terminalTab']).toBe('3');
    rerender(paneWith('3', { chatOn: false }));
    expect(wrap).toBeVisible();
  });

  it('does not pull focus onto the button of a card the chat hides, and does when the chat goes', () => {
    const { rerender } = render(paneWith('3', { chatOn: true }));
    act(() => socketFor('3').message({ type: 'detached' }));
    expect(screen.getByTestId('exit-reconnect')).not.toHaveFocus();
    rerender(paneWith('3', { chatOn: false }));
    expect(screen.getByTestId('exit-reconnect')).toHaveFocus();
  });
});

// On the phone the composer grows with the draft, and the keyboard comes and goes with it. The terminal
// under the chat keeps its height through all of it, so it never refits and its shell is told nothing.
describe('TerminalPane height under the chat on a phone', () => {
  const host = () => document.querySelector<HTMLElement>('.term-host')!;
  let room = 0;
  beforeEach(() => {
    sockets.length = 0;
    room = 700;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () => ({ height: room, width: 390 }) as DOMRect,
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it('keeps the height it had when the chat went up, and follows its pane again after', () => {
    const { rerender } = render(paneWith('3', { mobileActive: true, chatOn: false }));
    expect(host().style.height).toBe('');
    rerender(paneWith('3', { mobileActive: true, chatOn: true }));
    room = 320; // the keyboard came up and the draft grew
    rerender(paneWith('3', { mobileActive: true, chatOn: true, focused: false }));
    expect(host().style.height).toBe('700px');
    rerender(paneWith('3', { mobileActive: true, chatOn: false }));
    expect(host().style.height).toBe('');
  });

  it('follows its pane on a desktop, where the composer takes no height from it', () => {
    render(paneWith('3', { chatOn: true }));
    expect(host().style.height).toBe('');
  });
});

// A toggle of a panel beside the panes refits every terminal several times over; the pane reports one.
it('sends one size for a pause, however often the terminal is refitted in it', () => {
  sockets.length = 0;
  const { rerender } = render(paneWith('3', { resizePaused: true }));
  act(() => terminalParams.onResize?.(70, 24));
  act(() => terminalParams.onResize?.(60, 24));
  act(() => terminalParams.onResize?.(50, 24));
  rerender(paneWith('3', { resizePaused: false }));
  expect(socketFor('3').sizes).toEqual([[50, 24]]);
});

// An id is given to another terminal once its shell closes. The nonce says which one the pane is on.
describe('TerminalPane nonce', () => {
  const nonceOf = (id: string) => new URL(socketFor(id).url).searchParams.get('nonce');
  beforeEach(() => {
    sockets.length = 0;
  });

  it('names the terminal it attaches to, where the list has a name for it', () => {
    const { rerender } = render(paneWith('3', { nonce: '0a1b2c3d' }));
    expect(nonceOf('3')).toBe('0a1b2c3d');
    rerender(paneWith('4', {}));
    expect(nonceOf('4')).toBeNull();
  });

  it('keeps the socket when the list brings the nonce, which is for no reconnect of this pane yet', () => {
    const { rerender } = render(paneWith('4', {}));
    rerender(paneWith('4', { nonce: '0a1b2c3d' }));
    expect(sockets).toHaveLength(1);
    expect(socketFor('4').nonces).toEqual([]);
  });

  it('is not unsaid by the late close of the connection before this one', () => {
    const onAttached = vi.fn();
    render(paneWith('3', { nonce: '0a1b2c3d', onAttached }));
    const [before] = sockets;
    act(() => before!.message({ type: 'detached' }));
    act(() => screen.getByTestId('exit-reconnect').click());
    const now = socketFor('3');
    act(() => {
      now.message({ type: 'opened', id: '3', nonce: '0a1b2c3d' });
      now.message({
        type: 'ready',
        cols: 80,
        rows: 24,
        maxUploadBytes: 1024,
        webApps: [],
        version: '2.0.0',
      });
    });
    expect(onAttached).toHaveBeenLastCalledWith('3', '0a1b2c3d');
    act(() => before!.close());
    expect(onAttached).toHaveBeenLastCalledWith('3', '0a1b2c3d');
    act(() => now.close());
    expect(onAttached).toHaveBeenLastCalledWith('3', null);
  });
});

// The app's own socket is no witness: after a restart either of the two can be back first, and the
// server it is back on may not be the one that answered before.
it('answers device queries itself unless the server of its own socket says it does', () => {
  sockets.length = 0;
  render(paneWith('3', {}));
  const ready = (more: { answersDa1?: true } = {}) =>
    act(() =>
      socketFor('3').message({
        type: 'ready',
        cols: 80,
        rows: 24,
        maxUploadBytes: 1024,
        webApps: [],
        version: '2.0.0',
        ...more,
      }),
    );
  expect(terminalParams.answersDa1Ref?.current).toBe(false);
  ready({ answersDa1: true });
  expect(terminalParams.answersDa1Ref?.current).toBe(true);
  act(() => socketFor('3').open());
  ready();
  expect(terminalParams.answersDa1Ref?.current).toBe(false);
});

// The app tells the server which terminals are being looked at, and nobody looks at one under a card.
describe('TerminalPane end card report', () => {
  const calls = (report: ReturnType<typeof vi.fn>) => report.mock.calls;
  beforeEach(() => {
    sockets.length = 0;
  });

  it('comes with the card and goes with it', () => {
    const onEndCard = vi.fn();
    render(paneWith('3', { onEndCard }));
    expect(calls(onEndCard)).toEqual([]);
    act(() => socketFor('3').message({ type: 'detached' }));
    expect(calls(onEndCard)).toEqual([['3', true]]);
    act(() => screen.getByTestId('exit-reconnect').click());
    expect(calls(onEndCard)).toEqual([
      ['3', true],
      ['3', false],
    ]);
  });

  it('is taken back when the pane goes, and not made for a card the chat hides', () => {
    const onEndCard = vi.fn();
    const { rerender, unmount } = render(paneWith('3', { onEndCard, chatOn: true }));
    act(() => socketFor('3').message({ type: 'detached' }));
    expect(calls(onEndCard)).toEqual([]);
    rerender(paneWith('3', { onEndCard, chatOn: false }));
    expect(calls(onEndCard)).toEqual([['3', true]]);
    unmount();
    expect(calls(onEndCard).at(-1)).toEqual(['3', false]);
  });
});

// `palmux download` in this terminal: the server sends the checked paths on this pane's socket.
describe('TerminalPane download', () => {
  beforeEach(() => {
    sockets.length = 0;
    downloadFromServer.mockReset();
  });

  it('downloads each path in order, one after the other, and toasts a failure', async () => {
    const order: string[] = [];
    let release: () => void = () => {};
    downloadFromServer.mockImplementation((p) => {
      order.push(p);
      if (p === '/a.mp4') return new Promise((r) => (release = () => r(null)));
      return Promise.resolve(p === '/b.mp4' ? 'not found' : null);
    });
    const errors: string[] = [];
    render(pane('3', (m) => errors.push(m)));
    await act(async () => {
      socketFor('3').message({ type: 'download', paths: ['/a.mp4', '/b.mp4', '/c'] });
    });
    // The second waits for the first, so the browser sees them in the order typed.
    expect(order).toEqual(['/a.mp4']);
    await act(async () => release());
    expect(order).toEqual(['/a.mp4', '/b.mp4', '/c']);
    expect(errors).toEqual(['not found: /b.mp4']);
  });
});

// `palmux open` / `palmux git` in this terminal: the window's answer goes back on this pane's socket.
describe('TerminalPane CLI requests', () => {
  beforeEach(() => {
    sockets.length = 0;
  });

  it('answers cliOpen with what App reports, on the socket the request came on', () => {
    const onCliOpen = vi.fn((paths: string[]) => paths.map((path) => ({ path, ok: true })));
    render(pane('3', () => {}, { onCliOpen }));
    act(() =>
      socketFor('3').message({ type: 'cliOpen', requestId: 'r1', paths: ['/a.ts', '/b.ts'] }),
    );
    expect(onCliOpen).toHaveBeenCalledWith(['/a.ts', '/b.ts']);
    expect(socketFor('3').results).toEqual([
      {
        type: 'cliResult',
        requestId: 'r1',
        results: [
          { path: '/a.ts', ok: true },
          { path: '/b.ts', ok: true },
        ],
      },
    ]);
  });

  it('hands App the positions of a cliOpen, and nothing extra when it carries none', () => {
    const onCliOpen = vi.fn((paths: string[]) => paths.map((path) => ({ path, ok: true })));
    render(pane('3', () => {}, { onCliOpen }));
    const goto = [{ path: '/a.ts', line: 4, column: 2 }];
    act(() => socketFor('3').message({ type: 'cliOpen', requestId: 'r1', paths: ['/a.ts'], goto }));
    expect(onCliOpen).toHaveBeenLastCalledWith(['/a.ts'], goto);
  });

  it('answers cliWeb with the entry App reports, on the same socket', () => {
    const onCliWeb = vi.fn((url: string) => ({
      path: url,
      ok: false,
      error: 'open in another window',
    }));
    render(pane('3', () => {}, { onCliWeb }));
    act(() =>
      socketFor('3').message({ type: 'cliWeb', requestId: 'w1', url: 'http://localhost:5173/' }),
    );
    expect(onCliWeb).toHaveBeenCalledWith('http://localhost:5173/');
    expect(socketFor('3').results).toEqual([
      {
        type: 'cliResult',
        requestId: 'w1',
        results: [{ path: 'http://localhost:5173/', ok: false, error: 'open in another window' }],
      },
    ]);
  });

  it('answers cliGit with its result and note, and leaves note out when there is none', () => {
    let note: string | undefined = 'this window has no Source Control panel';
    const onCliGit = (repo: string) => ({
      results: [{ path: repo, ok: true }],
      ...(note !== undefined ? { note } : {}),
    });
    render(pane('3', () => {}, { onCliGit }));
    act(() => socketFor('3').message({ type: 'cliGit', requestId: 'g1', repo: '/w/app' }));
    note = undefined;
    act(() => socketFor('3').message({ type: 'cliGit', requestId: 'g2', repo: '/w/app' }));
    expect(socketFor('3').results).toEqual([
      {
        type: 'cliResult',
        requestId: 'g1',
        results: [{ path: '/w/app', ok: true }],
        note: 'this window has no Source Control panel',
      },
      { type: 'cliResult', requestId: 'g2', results: [{ path: '/w/app', ok: true }] },
    ]);
  });
});
