// An OSC 52 copy must happen once, when the program prints it, and never again when the server
// replays its ring (a tab switch, a reconnect, a restore). The pane is real, `useTerminal` is real, so
// the real xterm parser, the real ClipboardAddon (its browser provider ends in `navigator.clipboard`,
// which is the one thing stubbed and counted) and the real order in which the two register are what is
// under test; only the socket is a fake that this test speaks for.
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@palmux/shared';
import type { Terminal } from '@xterm/xterm';
import { DEFAULTS } from '../settings/settings';
import { createSplitRegistry } from '../session/SplitFocusContext';
import { TerminalPane } from './TerminalPane';
import { resetTabFocus } from '../session/tab-focus';

interface FakeSocket {
  url: string;
  inputs: string[];
  message: (msg: ServerMessage) => void;
  binary: (bytes: Uint8Array) => void;
}
const { sockets } = vi.hoisted(() => ({ sockets: [] as FakeSocket[] }));

vi.mock('../lib/ws', () => ({
  WsClient: class {
    url: string;
    inputs: string[] = [];
    private readonly messageHandlers: Array<(msg: ServerMessage) => void> = [];
    private readonly binaryHandlers: Array<(buf: ArrayBuffer) => void> = [];
    constructor(url: string) {
      this.url = url;
      sockets.push(this as never);
    }
    message(msg: ServerMessage) {
      for (const h of this.messageHandlers) h(msg);
    }
    binary(bytes: Uint8Array) {
      // The pane copies the frame into its own Uint8Array, so a view of the same bytes is enough.
      const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      for (const h of this.binaryHandlers) h(buf as ArrayBuffer);
    }
    onBinary(h: (buf: ArrayBuffer) => void) {
      this.binaryHandlers.push(h);
    }
    onMessage(h: (msg: ServerMessage) => void) {
      this.messageHandlers.push(h);
    }
    onOpen() {}
    connect() {}
    stopReconnect() {}
    destroy() {}
    sendResize() {}
    sendInput(d: string) {
      this.inputs.push(d);
      return true;
    }
    sendCliResult() {
      return true;
    }
  },
}));
vi.mock('./useFileUpload', () => ({
  useFileUpload: () => ({
    dragActive: false,
    openPicker: () => false,
    openImagePicker: () => false,
    uploadFile: () => Promise.resolve(),
  }),
}));
vi.mock('../mobile/useMobileGestures', () => ({ useMobileGestures: () => {} }));

// The pane takes its xterm from `useTerminal`, so the instance is read off the DOM it renders into.
let term: Terminal | null = null;
vi.mock('./useTerminal', async (orig) => {
  const real = await orig<typeof import('./useTerminal')>();
  return {
    ...real,
    useTerminal: (...args: Parameters<typeof real.useTerminal>) => {
      const result = real.useTerminal(...args);
      term = result.instance;
      return result;
    },
  };
});

const b64 = (s: string) => btoa(s);
const BEL = '\x07';
const ST = '\x1b\\';
const osc52 = (text: string, end = BEL, ident = '52') => `\x1b]${ident};c;${b64(text)}${end}`;
const bytes = (s: string) => new TextEncoder().encode(s);

const view = (sessionId: string) => (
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
    onTransferError={() => {}}
    onCliOpen={() => []}
    onCliGit={() => ({ results: [] })}
    onCliWeb={(url) => ({ path: url, ok: true })}
    onFocusRequest={() => {}}
    gestures={{ getFontSize: () => 14, setFontSize: () => {}, focusKeyboard: () => {} }}
  />
);
const socketFor = (id: string) => sockets.filter((s) => s.url.includes(`session=${id}&`)).at(-1)!;
const replay = (socket: FakeSocket, data: string) => {
  socket.message({ type: 'snapshot' });
  socket.binary(bytes(data));
};
// Live output arrives as latin1-coded bytes (the pane decodes it the way the server's PTY sends it).
const live = (socket: FakeSocket, data: string) =>
  socket.binary(Uint8Array.from(data, (c) => c.charCodeAt(0)));
// Resolves once xterm has parsed everything queued so far, async clipboard handlers included.
const parsed = () => new Promise<void>((resolve) => term!.write('', resolve));
const row = (y = 0) => term!.buffer.active.getLine(y)!.translateToString(true);

const writeText = vi.fn<(text: string) => Promise<void>>();
const copies = () => writeText.mock.calls.map(([text]) => text);

beforeEach(() => {
  sockets.length = 0;
  term = null;
  writeText.mockReset();
  writeText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText, readText: () => Promise.resolve('') },
  });
});
afterEach(() => {
  cleanup();
  resetTabFocus();
});

describe('an OSC 52 copy and the replay of the ring', () => {
  it('copies a live OSC 52 once', async () => {
    render(view('0'));
    live(socketFor('0'), osc52('live text'));
    await parsed();
    expect(copies()).toEqual(['live text']);
  });

  // Each spelling xterm's parser takes for the same sequence; none of them may copy from a replay.
  it.each([
    ['BEL', osc52('x')],
    ['ST (ESC backslash)', osc52('x', ST)],
    ['C1 ST (U+009C)', osc52('x', '\u009c')],
    ['a zero-padded identifier (052)', osc52('x', BEL, '052')],
    ['a C1 introducer (U+009D)', `\u009d52;c;${b64('x')}${BEL}`],
  ])('does not copy from a replay that holds %s', async (_name, sequence) => {
    render(view('0'));
    replay(socketFor('0'), `before${sequence}after`);
    await parsed();
    expect(copies()).toEqual([]);
    expect(row()).toBe('beforeafter');
  });

  it('copies a live OSC 52 after a replay that held one, and again after a reconnect replays it', async () => {
    render(view('0'));
    const socket = socketFor('0');
    replay(socket, osc52('old'));
    await parsed();
    live(socket, osc52('new'));
    await parsed();
    expect(copies()).toEqual(['new']);

    // A WebSocket reconnect sends the same snapshot frame again, ring now holding both copies.
    replay(socket, osc52('old') + osc52('new'));
    await parsed();
    expect(copies()).toEqual(['new']);

    live(socket, osc52('second'));
    await parsed();
    expect(copies()).toEqual(['new', 'second']);
  });

  it('keeps a replay queued before a session switch suppressed, and the live copy after it works', async () => {
    const mounted = render(view('a'));
    replay(socketFor('a'), osc52('from a'));
    // Nothing is parsed yet: xterm takes the writes on its next tick, after the switch below.
    mounted.rerender(view('b'));
    live(socketFor('b'), osc52('live in b'));
    await parsed();
    expect(copies()).toEqual(['live in b']);
  });

  it('keeps the replay of the next session suppressed too', async () => {
    const mounted = render(view('a'));
    mounted.rerender(view('b'));
    replay(socketFor('b'), osc52('from b'));
    live(socketFor('b'), osc52('live in b'));
    await parsed();
    expect(copies()).toEqual(['live in b']);
  });

  // reset() keeps the parser's state. A replay can stop inside an OSC (the ring is cut at a chunk, a
  // program was mid-print), and the next session's first BEL would otherwise finish it.
  it('does not let a new session finish the unterminated OSC 52 of the old one', async () => {
    const mounted = render(view('a'));
    replay(socketFor('a'), `prompt \x1b]52;c;${b64('secret from a')}`);
    await parsed();
    mounted.rerender(view('b'));
    live(socketFor('b'), `hello${BEL}`);
    await parsed();
    expect(copies()).toEqual([]);

    live(socketFor('b'), osc52('real copy in b'));
    await parsed();
    expect(copies()).toEqual(['real copy in b']);
  });

  it('applies what follows a cancelled OSC 52 in a replay', async () => {
    render(view('0'));
    replay(socketFor('0'), `\x1b]52;c;${b64('x')}\x18visible \x1b[31mred\x1b[0m\x1b[?2004h`);
    await parsed();
    expect(copies()).toEqual([]);
    expect(row()).toBe('visible red');
    // Cell 8 is the 'r' of "red": palette colour 1, set by the SGR after the cancelled sequence.
    expect(term!.buffer.active.getLine(0)!.getCell(8)!.getFgColor()).toBe(1);
    expect(term!.modes.bracketedPasteMode).toBe(true);
  });

  it('renders a replay with no OSC 52 as before and releases the input gate when it is parsed', async () => {
    render(view('0'));
    const socket = socketFor('0');
    replay(socket, 'plain \x1b[1mbold\x1b[0m');
    // Typed while the replay is still queued: it is the replay's own answers that are dropped.
    act(() => term!.input('too early', true));
    expect(socket.inputs).toEqual([]);
    await parsed();
    expect(row()).toBe('plain bold');
    act(() => term!.input('after', true));
    expect(socket.inputs).toEqual(['after']);
  });

  it('stops listening when the pane goes away', () => {
    const mounted = render(view('0'));
    expect(() => mounted.unmount()).not.toThrow();
  });
});
