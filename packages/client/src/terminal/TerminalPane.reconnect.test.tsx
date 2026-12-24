// What an automatic reconnect of the data socket leaves on screen. The server replays the whole ring on
// every attach, so the pane has to start each replay from a blank terminal. The pane, `useTerminal`,
// xterm and WsClient are real, because the order of xterm's write queue and the client's own reconnect
// are what is under test; only the WebSocket is a fake that this test speaks for.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@palmux/shared';
import type { Terminal } from '@xterm/xterm';
import { DEFAULTS } from '../settings/settings';
import { createSplitRegistry } from '../session/SplitFocusContext';
import { resetTabFocus } from '../session/tab-focus';
import { loadImageModule } from './image-module';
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
const onIdTaken = vi.fn<(id: string) => void>();
const onAttached = vi.fn<(id: string, nonce: string | null) => void>();
const view = (sessionId: string, nonce?: string) => (
  <TerminalPane
    slot="p0"
    sessionId={sessionId}
    nonce={nonce}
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
    onIdTaken={onIdTaken}
    onAttached={onAttached}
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
const drop = async () => {
  const before = FakeSocket.all.length;
  act(() => socket().close());
  await act(() => vi.advanceTimersByTimeAsync(200));
  expect(FakeSocket.all).toHaveLength(before + 1);
};
const reconnect = async () => {
  await drop();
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

/** What the image addon keeps of the Kitty protocol, which nothing public reports. */
interface KittyStores {
  _pendingTransmissions: Map<number, unknown>;
  _kittyStorage: { images: ReadonlyMap<number, unknown> };
}
const pictures = () => {
  const { _addonManager } = term() as unknown as {
    _addonManager: { _addons: { instance: { _handlers?: Map<string, KittyStores> } }[] };
  };
  const kitty = _addonManager._addons
    .map(({ instance }) => instance._handlers?.get('kitty'))
    .find((handler) => handler !== undefined)!;
  return {
    files: kitty._kittyStorage.images.size,
    arriving: kitty._pendingTransmissions.size,
  };
};

const BEL = '\x07';
const osc52 = (text: string) => `\x1b]52;c;${btoa(text)}${BEL}`;
const writeText = vi.fn<(text: string) => Promise<void>>();
const copies = () => writeText.mock.calls.map(([text]) => text);

beforeAll(loadImageModule);
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  FakeSocket.all = [];
  writeText.mockReset();
  writeText.mockResolvedValue(undefined);
  onIdTaken.mockReset();
  onAttached.mockReset();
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

  // A Kitty file is kept by the id the program chose, so the next session's program that chose the same
  // one would get this one's picture.
  it('leaves no picture, whole or half sent, to the tab the pane switches to', async () => {
    const kitty = (keys: string, payload = '') => `\x1b_G${keys};${payload}\x1b\\`;
    const mounted = render(view('a'));
    accept();
    output(
      kitty('i=31,a=t,f=24,s=1,v=1,q=2', 'AAAA') + kitty('i=32,a=t,f=24,s=2,v=1,m=1,q=2', 'AAAA'),
    );
    await parsed();
    expect(pictures()).toEqual({ files: 1, arriving: 1 });

    mounted.rerender(view('b'));
    accept();
    await parsed();
    expect(pictures()).toEqual({ files: 0, arriving: 0 });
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

// The server marks a snapshot even when there is nothing in it: the shell is a new one, and what is on
// screen was printed by the one before it.
describe('a snapshot with nothing in it', () => {
  it('blanks the screen, and what the new shell prints starts at the top', async () => {
    render(view('0'));
    accept();
    replay('one\r\n');
    await parsed();

    await reconnect();
    replay('');
    await parsed();
    expect(lines()).toEqual([]);
    output('two');
    await parsed();
    expect(lines()).toEqual(['two']);
  });

  it('is still a replay to the output that follows it: that is live', async () => {
    render(view('0'));
    accept();
    replay('');
    output(osc52('live copy'));
    await parsed();
    expect(copies()).toEqual(['live copy']);
  });
});

// The button starts a new connection for the tab already on screen. What the last shell printed is the
// only trace of why it ended, so it stays until something takes its place.
describe('Reconnect on the end card', () => {
  const end = async () => {
    render(view('0'));
    accept();
    replay('last words\r\n');
    await parsed();
    say({ type: 'exit', code: 1, signal: null });
    await act(() => vi.advanceTimersByTimeAsync(250));
    act(() => screen.getByTestId('exit-reconnect').click());
    await parsed();
  };

  it('keeps the old screen while the attach is pending, and when the shell cannot start', async () => {
    await end();
    expect(lines()).toEqual(['last words']);
    accept();
    say({ type: 'spawnFailed', error: 'no such shell' });
    await parsed();
    expect(lines()).toEqual(['last words']);
  });

  it.each([
    ['a snapshot', () => replay('$ ')],
    // A server that marks no empty snapshot goes straight to the new shell's output.
    ['output with no snapshot before it', () => output('$ ')],
  ])('starts from a blank screen on %s', async (_label, answer) => {
    await end();
    accept();
    answer();
    output('new');
    await parsed();
    expect(lines()).toEqual(['$ new']);
  });
});

// Ids are given out again, and the app hears of it on its control socket, which can be back before this
// one is. Which terminal a pane is on is what its own connection said.
describe('the terminal a reconnect asks for', () => {
  const asked = () => new URL(socket().url).searchParams.get('nonce');
  /** What the server sends on every attach it takes. */
  const greet = (nonce: string) => {
    say({
      type: 'ready',
      cols: 80,
      rows: 24,
      maxUploadBytes: 1024,
      webApps: [],
      version: '2.0.0',
    });
    say({
      type: 'sessions',
      ids: ['0', '1'],
      titles: {},
      tabs: ['0', '1'].map((id) => ({ id, kind: 'terminal', nonce })),
      groups: [],
    });
  };
  const card = () => screen.queryByRole('alertdialog');

  it('is the one it was on, and never the one that took its id', async () => {
    const mounted = render(view('0', 'aaaabbbb'));
    accept();
    greet('aaaabbbb');
    await drop();
    mounted.rerender(view('0', 'bbbbcccc'));
    expect(card()).toHaveTextContent('This tab is another terminal now.');

    const before = FakeSocket.all.length;
    act(() => socket().close());
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(FakeSocket.all).toHaveLength(before);
    expect(FakeSocket.all.filter(({ url }) => url.includes('bbbbcccc'))).toEqual([]);
  });

  it('is the new one once the owner opens it', async () => {
    const mounted = render(view('0', 'aaaabbbb'));
    accept();
    greet('aaaabbbb');
    mounted.rerender(view('0', 'bbbbcccc'));
    act(() => screen.getByTestId('exit-reconnect').click());
    expect(asked()).toBe('bbbbcccc');
    accept();
    greet('bbbbcccc');
    expect(card()).toBeNull();
    await reconnect();
    expect(asked()).toBe('bbbbcccc');
  });

  it('is the one its first attach created, whatever the list says after it', async () => {
    const mounted = render(view('0'));
    expect(asked()).toBe('');
    accept();
    greet('aaaabbbb');
    await drop();
    expect(asked()).toBe('aaaabbbb');
    mounted.rerender(view('0', 'bbbbcccc'));
    expect(card()).not.toBeNull();
    expect(FakeSocket.all.filter(({ url }) => url.includes('bbbbcccc'))).toEqual([]);
  });

  // Another window may have picked the same free id, and the list names whichever terminal got it.
  it('is a new one still, when the connection ended before it said which one it had created', async () => {
    const mounted = render(view('0'));
    accept();
    mounted.rerender(view('0', 'aaaabbbb'));
    await drop();
    expect(asked()).toBe('');
    expect(card()).toBeNull();

    accept();
    greet('aaaabbbb');
    await drop();
    expect(asked()).toBe('aaaabbbb');
  });

  it('is none, once the id turns out to be taken, until the pane is given another', async () => {
    const mounted = render(view('0'));
    accept();
    say({ type: 'idTaken' });
    expect(onIdTaken.mock.calls).toEqual([['0']]);
    act(() => socket().close());
    mounted.rerender(view('0', 'aaaabbbb'));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(FakeSocket.all).toHaveLength(1);
    expect(card()).toBeNull();

    mounted.rerender(view('1'));
    expect(FakeSocket.all).toHaveLength(2);
    expect(new URL(socket().url).searchParams.get('session')).toBe('1');
    expect(asked()).toBe('');
    accept();
    greet('bbbbcccc');
    await reconnect();
    expect(new URL(socket().url).searchParams.get('session')).toBe('1');
    expect(onIdTaken).toHaveBeenCalledTimes(1);
  });

  // Attaching is what gives a terminal of 1.4 its name for good, and that can be another one.
  it('is under the name the attach gave it', async () => {
    const mounted = render(view('0', 'aaaabbbb'));
    accept();
    greet('bbbbcccc');
    mounted.rerender(view('0', 'bbbbcccc'));
    expect(card()).toBeNull();
    // Later lists are the control socket's to hear, for this pane as well.
    say({
      type: 'sessions',
      ids: ['0'],
      titles: {},
      tabs: [{ id: '0', kind: 'terminal', nonce: 'ccccdddd' }],
      groups: [],
    });
    await drop();
    expect(asked()).toBe('bbbbcccc');
  });
});

// xterm parses what a connection brought a moment later, and an answer is for the shell that asked.
describe('the connection the pane leaves for another tab', () => {
  const DA1 = '\x1b[c';
  const ANSWER = '\x1b[?62;4;9;22c';
  const urls = (open: boolean) =>
    FakeSocket.all
      .filter(({ readyState }) => (readyState === FakeSocket.CLOSED) !== open)
      .map(({ url }) => new URL(url).searchParams.get('session'));

  it('takes the answers to what it brought, and then ends', async () => {
    const mounted = render(view('a'));
    accept();
    output(DA1);
    const [a] = FakeSocket.all;
    mounted.rerender(view('b'));
    accept();
    expect(a!.readyState).toBe(FakeSocket.OPEN);
    await parsed();
    expect(FakeSocket.all.map(({ inputs }) => inputs)).toEqual([[ANSWER], []]);
    expect([urls(true), urls(false)]).toEqual([['b'], ['a']]);
  });

  it('is heard no more, and does not come back', async () => {
    const mounted = render(view('a', 'aaaabbbb'));
    accept();
    output('from a');
    const [a] = FakeSocket.all;
    mounted.rerender(view('b', 'bbbbcccc'));
    accept();
    onAttached.mockClear();
    act(() => {
      a!.onmessage?.({ data: new TextEncoder().encode('late').buffer });
      a!.onmessage?.({ data: JSON.stringify({ type: 'idTaken' }) });
      a!.close();
      window.dispatchEvent(new Event('online'));
    });
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(FakeSocket.all).toHaveLength(2);
    expect(lines()).toEqual([]);
    expect(onIdTaken).not.toHaveBeenCalled();
    expect(onAttached).not.toHaveBeenCalled();
  });

  it('waits its turn when the pane goes on to a third tab at once', async () => {
    const mounted = render(view('a'));
    accept();
    output(DA1);
    mounted.rerender(view('b'));
    accept();
    output(DA1);
    mounted.rerender(view('c'));
    accept();
    await parsed();
    expect(FakeSocket.all.map(({ inputs }) => inputs)).toEqual([[ANSWER], [ANSWER], []]);
    expect(urls(true)).toEqual(['c']);
  });

  // Left to open, it would attach, and take the terminal from another window or start one.
  it('ends at once when it was not open yet, and with the pane', () => {
    const mounted = render(view('a'));
    mounted.rerender(view('b'));
    expect(urls(true)).toEqual(['b']);
    accept();
    output(DA1);
    mounted.rerender(view('c'));
    expect(urls(true)).toEqual(['b', 'c']);
    mounted.unmount();
    expect(urls(true)).toEqual([]);
  });
});

// The attach gives a terminal of 1.4 the name it keeps, and the app can hear of that first: the list
// comes on another connection. Only the pane's own knows whether it is still the same terminal.
describe('a list that names another terminal while the pane is being attached', () => {
  const greet = (nonce: string) => {
    say({
      type: 'ready',
      cols: 80,
      rows: 24,
      maxUploadBytes: 1024,
      webApps: [],
      version: '2.0.0',
    });
    say({
      type: 'sessions',
      ids: ['0'],
      titles: {},
      tabs: [{ id: '0', kind: 'terminal', nonce }],
      groups: [],
    });
  };
  const card = () => screen.queryByRole('alertdialog');
  const asked = () => new URL(socket().url).searchParams.get('nonce');

  it('is not believed before the connection has answered', async () => {
    const mounted = render(view('0', 'aaaabbbb'));
    accept();
    mounted.rerender(view('0', 'bbbbcccc'));
    expect(card()).toBeNull();
    greet('bbbbcccc');
    expect(card()).toBeNull();
    expect(onAttached).toHaveBeenLastCalledWith('0', 'bbbbcccc');
    await drop();
    expect(asked()).toBe('bbbbcccc');
  });

  it('is taken back by the answer when the connection was not open yet', async () => {
    const mounted = render(view('0', 'aaaabbbb'));
    mounted.rerender(view('0', 'bbbbcccc'));
    accept();
    greet('bbbbcccc');
    expect(card()).toBeNull();
    expect(onAttached).toHaveBeenLastCalledWith('0', 'bbbbcccc');
    await drop();
    expect(asked()).toBe('bbbbcccc');
  });

  it('is right when the connection ends with no answer, and the pane asks no more', async () => {
    const mounted = render(view('0', 'aaaabbbb'));
    accept();
    mounted.rerender(view('0', 'bbbbcccc'));
    act(() => socket().close());
    expect(card()).toHaveTextContent('This tab is another terminal now.');
    expect(onAttached).toHaveBeenLastCalledWith('0', null);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(FakeSocket.all).toHaveLength(1);
  });

  // The list can also be the late one, and stays so while the server is away.
  it('is not taken for news when it is older than the answer', async () => {
    render(view('0', 'aaaabbbb'));
    accept();
    greet('bbbbcccc');
    await drop();
    act(() => socket().close()); // it never opened
    await act(() => vi.advanceTimersByTimeAsync(400));
    expect(FakeSocket.all).toHaveLength(3);
    expect(card()).toBeNull();
    expect(asked()).toBe('bbbbcccc');
  });
});

/** The last word on each tab's terminal is what counts: none, until its own connection names one. */
describe('the terminal the pane says it is on', () => {
  const greet = (id: string, nonce: string) => {
    say({
      type: 'ready',
      cols: 80,
      rows: 24,
      maxUploadBytes: 1024,
      webApps: [],
      version: '2.0.0',
    });
    say({
      type: 'sessions',
      ids: [id],
      titles: {},
      tabs: [{ id, kind: 'terminal', nonce }],
      groups: [],
    });
  };
  const said = (id: string) => onAttached.mock.calls.findLast(([tab]) => tab === id)?.[1] ?? null;

  it('is the one its attach names, whatever the list has under the id before that', () => {
    const mounted = render(view('0'));
    accept();
    mounted.rerender(view('0', 'bbbbcccc'));
    expect(said('0')).toBeNull();
    greet('0', 'aaaabbbb');
    expect(said('0')).toBe('aaaabbbb');
  });

  // What the terminal does meanwhile does not reach the screen, so nobody has seen it.
  it('is none from the moment the connection drops until the next one is greeted', async () => {
    render(view('0', 'aaaabbbb'));
    accept();
    greet('0', 'aaaabbbb');
    act(() => socket().close());
    expect(said('0')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(200));
    accept();
    expect(said('0')).toBeNull();
    greet('0', 'aaaabbbb');
    expect(said('0')).toBe('aaaabbbb');
  });

  // A socket that is still closing when the network comes back is cut loose, and never says it closed.
  it('is none as soon as another connection is made in place of one that said nothing', () => {
    render(view('0', 'aaaabbbb'));
    accept();
    greet('0', 'aaaabbbb');
    socket().readyState = FakeSocket.CLOSED;
    act(() => void window.dispatchEvent(new Event('online')));
    expect(FakeSocket.all).toHaveLength(2);
    // The new one can take as long as it likes to open.
    expect(said('0')).toBeNull();
    accept();
    greet('0', 'aaaabbbb');
    expect(said('0')).toBe('aaaabbbb');
  });

  it.each<ServerMessage>([
    { type: 'idTaken' },
    { type: 'spawnFailed', error: 'no such shell' },
    { type: 'detached' },
    { type: 'detached', moved: true },
    { type: 'exit', code: 0, signal: null },
  ])('is none as soon as the server says %j', (msg) => {
    render(view('0', 'aaaabbbb'));
    accept();
    greet('0', 'aaaabbbb');
    onAttached.mockClear();
    say(msg);
    expect(onAttached.mock.calls).toEqual([['0', null]]);
  });

  it('is none once the list gives the id to another terminal', () => {
    const mounted = render(view('0', 'aaaabbbb'));
    accept();
    greet('0', 'aaaabbbb');
    mounted.rerender(view('0', 'bbbbcccc'));
    expect(said('0')).toBeNull();
  });

  it('is none once the pane goes to another tab, attaches again or is gone', () => {
    const mounted = render(view('0', 'aaaabbbb'));
    accept();
    greet('0', 'aaaabbbb');
    mounted.rerender(view('1', 'bbbbcccc'));
    expect(said('0')).toBeNull();
    accept();
    greet('1', 'bbbbcccc');
    expect(said('1')).toBe('bbbbcccc');

    say({ type: 'detached' });
    act(() => screen.getByTestId('exit-reconnect').click());
    expect(said('1')).toBeNull();
    accept();
    greet('1', 'bbbbcccc');
    expect(said('1')).toBe('bbbbcccc');
    mounted.unmount();
    expect(said('1')).toBeNull();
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
