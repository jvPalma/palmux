// What an automatic reconnect of the data socket leaves on screen. The server replays the whole ring on
// every attach, so the pane has to start each replay from a blank terminal. The pane, `useTerminal`,
// xterm and WsClient are real, because the order of xterm's write queue and the client's own reconnect
// are what is under test; only the WebSocket is a fake that this test speaks for.
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@palmux/shared';
import type { Terminal } from '@xterm/xterm';
import { DEFAULTS } from '../settings/settings';
import { createSplitRegistry } from '../session/SplitFocusContext';
import { resetTabFocus } from '../session/tab-focus';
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
  /** What was typed into the PTY (the binary frames). */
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

vi.mock('./useFileUpload', () => ({
  useFileUpload: () => ({
    dragActive: false,
    openPicker: () => false,
    openImagePicker: () => false,
    uploadFile: () => Promise.resolve(),
  }),
}));
vi.mock('../mobile/useMobileGestures', () => ({ useMobileGestures: () => {} }));

// The pane takes its xterm from `useTerminal`, so the instance and its range readers are read there.
let terminal: ReturnType<typeof import('./useTerminal').useTerminal>;
vi.mock('./useTerminal', async (orig) => {
  const real = await orig<typeof import('./useTerminal')>();
  return {
    ...real,
    useTerminal: (...args: Parameters<typeof real.useTerminal>) =>
      (terminal = real.useTerminal(...args)),
  };
});
const term = (): Terminal => terminal.instance!;

const registry = createSplitRegistry();
const view = (sessionId: string) => (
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
    gestures={{ getFontSize: () => 14, setFontSize: () => {}, focusKeyboard: () => {} }}
  />
);

const socket = () => FakeSocket.all.at(-1)!;
const accept = () =>
  act(() => {
    socket().readyState = FakeSocket.OPEN;
    socket().onopen?.();
  });
const say = (msg: ServerMessage) => act(() => socket().onmessage?.({ data: JSON.stringify(msg) }));
const output = (text: string) =>
  act(() => socket().onmessage?.({ data: new TextEncoder().encode(text).buffer }));
const replay = (text: string) => {
  say({ type: 'snapshot' });
  output(text);
};
/** xterm parses what is queued on its next timer, and an async OSC handler goes on in a microtask. */
const parsed = () => act(() => vi.advanceTimersByTimeAsync(5));
/** The server closes the socket (1012 after a restart), and the client's own backoff brings a new one. */
const reconnect = async () => {
  const before = FakeSocket.all.length;
  act(() => socket().close());
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(FakeSocket.all).toHaveLength(before + 1);
  accept();
};

/** Every line the terminal holds, scrollback included, without the blank rows below the last text. */
const lines = () => {
  const buffer = term().buffer.active;
  const all = Array.from({ length: buffer.length }, (_, y) =>
    buffer.getLine(y)!.translateToString(true),
  );
  return all.slice(0, all.findLastIndex((line) => line !== '') + 1);
};
const numbered = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`);

const BEL = '\x07';
const osc52 = (text: string) => `\x1b]52;c;${btoa(text)}${BEL}`;
const writeText = vi.fn<(text: string) => Promise<void>>();
const copies = () => writeText.mock.calls.map(([text]) => text);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  FakeSocket.all = [];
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('an automatic reconnect that gets a replay', () => {
  it('ends with exactly the snapshot on screen, then the live output', async () => {
    render(view('0'));
    accept();
    replay('one\r\n');
    output('two\r\n');
    await parsed();
    expect(lines()).toEqual(['one', 'two']);

    await reconnect();
    replay('one\r\ntwo\r\nthree\r\n');
    output('four');
    await parsed();
    expect(lines()).toEqual(['one', 'two', 'three', 'four']);
  });

  it('keeps all the scrollback the snapshot holds, once', async () => {
    render(view('0'));
    accept();
    replay(`${numbered(60).join('\r\n')}\r\n`);
    await parsed();

    await reconnect();
    replay(numbered(80).join('\r\n'));
    await parsed();
    expect(lines()).toEqual(numbered(80));
  });

  // Typing into the terminal makes xterm parse the next write at once: the blank screen must not be
  // that write, or it is painted before the replay is parsed.
  it.each([
    ['nothing was typed', () => {}],
    ['a key was typed', () => act(() => term().input('x', true))],
  ])('shows the old screen until the replay is parsed (%s)', async (_label, type) => {
    render(view('0'));
    accept();
    replay('one\r\n');
    await parsed();

    act(() => socket().close());
    expect(lines()).toEqual(['one']);
    await act(() => vi.advanceTimersByTimeAsync(200));
    accept();
    await parsed();
    expect(lines()).toEqual(['one']);
    type();
    say({ type: 'snapshot' });
    expect(lines()).toEqual(['one']);
    output('one\r\ntwo\r\n');
    expect(lines()).toEqual(['one']);
    await parsed();
    expect(lines()).toEqual(['one', 'two']);
  });

  it('draws the snapshot whole after a connection that ended inside an escape sequence', async () => {
    render(view('0'));
    accept();
    output(`one\r\n\x1b]52;c;${btoa('half a copy')}`);
    await parsed();

    await reconnect();
    replay(`one\r\ntwo\r\n${BEL}three`);
    await parsed();
    expect(lines()).toEqual(['one', 'two', 'three']);
    expect(copies()).toEqual([]);
  });

  it('forgets the links and the command output of the old rows, and keeps the snapshot’s own', async () => {
    const link = (url: string) => `\x1b]8;;${url}${BEL}LINK\x1b]8;;${BEL}\r\n`;
    const command = (out: string) => `$ x\r\n\x1b]133;C${BEL}${out}\r\n\x1b]133;D;0${BEL}`;
    render(view('0'));
    accept();
    replay(link('https://old.example/') + command('old output'));
    await parsed();
    expect(terminal.linkAt(0, 0)).toBe('https://old.example/');
    expect(terminal.copyLastOutput()).toBe('old output');

    await reconnect();
    replay('plain\r\nplain\r\nplain\r\n');
    await parsed();
    expect(terminal.linkAt(0, 0)).toBeNull();
    expect(terminal.outputZone()).toBeNull();

    await reconnect();
    replay(`plain\r\n${link('https://new.example/')}${command('new output')}`);
    await parsed();
    expect(terminal.linkAt(0, 0)).toBeNull();
    expect(terminal.linkAt(0, 1)).toBe('https://new.example/');
    expect(terminal.copyLastOutput()).toBe('new output');
  });

  // The first replay is still in xterm's queue when the second arrives: the end of the first must not
  // open the input gate for the answers to the second's queries.
  it('drops the answers to a replay that follows another one still queued', async () => {
    render(view('0'));
    accept();
    replay('one\r\n');
    act(() => socket().close());
    // `online` reconnects at once, so no timer runs and xterm has parsed nothing yet.
    act(() => void window.dispatchEvent(new Event('online')));
    accept();
    replay('one\r\n\x1b[c');
    await parsed();
    expect(lines()).toEqual(['one']);
    expect(FakeSocket.all.flatMap((s) => s.inputs)).toEqual([]);

    act(() => term().input('after', true));
    expect(socket().inputs).toEqual(['after']);
  });

  it('leaves nothing of itself on the tab the pane switches to', async () => {
    const mounted = render(view('a'));
    accept();
    replay('from a\r\n');
    await parsed();
    await reconnect();
    replay('from a\r\nmore from a\r\n');
    mounted.rerender(view('b'));
    accept();
    output('b');
    await parsed();
    expect(lines()).toEqual(['b']);
  });
});

// A shell that has printed nothing yet has no ring to replay.
describe('an automatic reconnect that gets no replay', () => {
  it('leaves the old screen alone, and the output goes on after it', async () => {
    render(view('0'));
    accept();
    replay('one\r\n');
    await parsed();

    await reconnect();
    await parsed();
    expect(lines()).toEqual(['one']);
    output('two');
    await parsed();
    expect(lines()).toEqual(['one', 'two']);
  });

  it('does not let the new connection finish an escape sequence of the old one', async () => {
    render(view('0'));
    accept();
    output(`one\r\n\x1b]52;c;${btoa('half a copy')}`);
    await parsed();

    await reconnect();
    output(`two${BEL}`);
    await parsed();
    expect(copies()).toEqual([]);
    expect(lines()).toEqual(['one', 'two']);
  });

  it('takes its first output as live when the old one ended between the marker and the replay', async () => {
    render(view('0'));
    accept();
    output('one\r\n');
    say({ type: 'snapshot' });
    await parsed();

    await reconnect();
    output(`two${osc52('live copy')}`);
    await parsed();
    expect(copies()).toEqual(['live copy']);
    expect(lines()).toEqual(['one', 'two']);
  });
});
