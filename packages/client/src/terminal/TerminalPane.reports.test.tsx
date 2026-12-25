// Terminal reports (DSR, CPR) and the replay of the ring. A program that asked where the cursor is got
// its answer long ago: a second one, sent while the pane redraws its history, reaches whatever reads
// the PTY now as typed text. The parser, the write queue and `useTerminal` are real, because which
// bytes count as history is a question of queue order; only the socket is a fake.
import { act, cleanup, render } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@palmux/shared';
import type { Terminal } from '@xterm/xterm';
import { DEFAULTS } from '../settings/settings';
import { createSplitRegistry } from '../session/SplitFocusContext';
import { loadImageModule } from './image-module';
import { TerminalPane } from './TerminalPane';

interface FakeSocket {
  link: WebSocket | null;
  url: string;
  inputs: string[];
  message: (msg: ServerMessage) => void;
  binary: (text: string) => void;
}
const { sockets } = vi.hoisted(() => ({ sockets: [] as FakeSocket[] }));

vi.mock('../lib/ws', () => ({
  WsClient: class {
    link: WebSocket | null = null;
    inputs: string[] = [];
    private readonly messageHandlers: Array<(msg: ServerMessage) => void> = [];
    private readonly binaryHandlers: Array<(buf: ArrayBuffer) => void> = [];
    constructor(readonly url: string) {
      sockets.push(this as never);
    }
    message(msg: ServerMessage) {
      for (const h of this.messageHandlers) h(msg);
    }
    binary(text: string) {
      const bytes = Uint8Array.from(text, (c) => c.charCodeAt(0));
      for (const h of this.binaryHandlers) h(bytes.buffer as ArrayBuffer);
    }
    onBinary(h: (buf: ArrayBuffer) => void) {
      this.binaryHandlers.push(h);
    }
    onMessage(h: (msg: ServerMessage) => void) {
      this.messageHandlers.push(h);
    }
    onOpen() {}
    onClose() {}
    connect() {}
    nameTerminal() {}
    stopReconnect() {}
    private isDestroyed = false;
    retire() {}
    destroy() {
      this.isDestroyed = true;
    }
    sendResize() {}
    sendInput(d: string) {
      if (this.isDestroyed) return false;
      this.inputs.push(d);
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

const registry = createSplitRegistry();
const view = (sessionId: string, props: Partial<ComponentProps<typeof TerminalPane>> = {}) => (
  <TerminalPane
    slot="p0"
    sessionId={sessionId}
    nonce={sessionId.repeat(8)}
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
    {...props}
  />
);
const socketFor = (id: string) => sockets.filter((s) => s.url.includes(`session=${id}&`)).at(-1)!;
const replay = (socket: FakeSocket, text: string) => {
  socket.message({ type: 'snapshot' });
  socket.binary(text);
};
/** Resolves once xterm has parsed everything queued so far. */
const parsed = () => new Promise<void>((resolve) => term!.write('', resolve));

/** "Where is the cursor?", and the answers from the first row at a column. */
const DSR = '\x1b[6n';
const cursorAt = (col: number) => `\x1b[1;${col}R`;

const kitty = (keys: string, payload = ''): string => `\x1b_G${keys};${payload}\x1b\\`;
const pixel = kitty('i=7,a=T,f=32,s=1,v=1', 'AAAA/w==');
/** Holds every image at its decode until the returned function is called. */
const holdDecodes = () => {
  let resolve: (size: { width: number; height: number }) => void = () => {};
  const promise = new Promise<{ width: number; height: number }>((done) => {
    resolve = done;
  });
  const decode = vi.fn(() => promise);
  vi.stubGlobal('ImageData', class {});
  vi.stubGlobal('createImageBitmap', decode);
  return {
    started: () => vi.waitFor(() => expect(decode).toHaveBeenCalled()),
    finish: () => resolve({ width: 1, height: 1 }),
  };
};

beforeAll(loadImageModule);
beforeEach(() => {
  sockets.length = 0;
  term = null;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('a cursor-position query', () => {
  it('gets no answer from inside a replay, and one as soon as the replay is over', async () => {
    render(view('0'));
    const socket = socketFor('0');
    replay(socket, `ab${DSR}`);
    // Queued behind the replay before any of it is parsed: this one is a program asking now.
    socket.binary(`c${DSR}`);
    await parsed();
    expect(socket.inputs).toEqual([cursorAt(4)]);
  });

  // The pane swaps sessions in place, so the old replay can still be queued when the new session's
  // socket exists. Its answers belong to neither shell.
  it('gets no answer from a replay the pane was still to parse when it switched tabs', async () => {
    const mounted = render(view('a'));
    replay(socketFor('a'), `old${DSR}`);
    mounted.rerender(view('b'));
    socketFor('b').binary(`b${DSR}`);
    await parsed();
    expect(socketFor('a').inputs).toEqual([]);
    expect(socketFor('b').inputs).toEqual([cursorAt(2)]);
  });

  it('gets no answer from the second of two replays queued together', async () => {
    render(view('0'));
    const socket = socketFor('0');
    replay(socket, `one${DSR}`);
    replay(socket, `two${DSR}`);
    await parsed();
    expect(socket.inputs).toEqual([]);
  });
});

// An image is answered once it is decoded, which takes longer than a tab switch.
describe('a Kitty command', () => {
  const query = kitty('i=31,s=1,v=1,a=q,t=d,f=24', 'AAAA');
  const answerTo = (id: number) => expect.stringMatching(new RegExp(`^\\x1b_Gi=${id};`));

  it('is never answered to the shell of the tab the pane switched to meanwhile', async () => {
    const decodes = holdDecodes();
    const mounted = render(view('a'));
    socketFor('a').binary(pixel);
    await decodes.started();
    mounted.rerender(view('b'));
    socketFor('b').binary(`b${DSR}${query}`);
    decodes.finish();
    await parsed();
    expect(socketFor('a').inputs).toEqual([answerTo(7)]);
    expect(socketFor('b').inputs).toEqual([cursorAt(2), answerTo(31)]);
  });

  it('is not answered from a replay, however late its image is decoded', async () => {
    const decodes = holdDecodes();
    render(view('0'));
    const socket = socketFor('0');
    replay(socket, pixel);
    socket.binary(query);
    await decodes.started();
    decodes.finish();
    await parsed();
    expect(socket.inputs).toEqual([answerTo(31)]);
  });

  // The phone turns xterm's own input off, and the drawer blocks typing. A program's answer is neither.
  it('is answered on a phone, under an open panel as well', async () => {
    render(
      view('0', {
        settings: { ...DEFAULTS, mobileMode: 'on' },
        mobileActive: true,
        isBlocked: () => true,
      }),
    );
    const socket = socketFor('0');
    socket.binary(query + kitty('i=32,a=T,t=f,f=100', btoa('/etc/hostname')));
    await parsed();
    expect(socket.inputs).toEqual([
      '\x1b_Gi=31;OK\x1b\\',
      '\x1b_Gi=32;ENOTSUP:file transmission unavailable\x1b\\',
    ]);
    act(() => term!.input('x', true));
    expect(socket.inputs).toHaveLength(2);
  });
});

// tmux learns what it may send from this one answer, and a server of before 2.0 leaves it to the window.
describe('a device-attributes query', () => {
  const DA1 = '\x1b[c';
  const ANSWER = '\x1b[?62;4;9;22c';
  const phone = {
    settings: { ...DEFAULTS, mobileMode: 'on' as const },
    mobileActive: true,
  };

  it.each([
    ['on a phone', phone],
    ['under an open panel', { isBlocked: () => true }],
  ])('is answered %s when the server does not', async (_name, props) => {
    render(view('0', props));
    const socket = socketFor('0');
    socket.binary(DA1);
    await parsed();
    expect(socket.inputs).toEqual([ANSWER]);
  });

  it('is not answered from a replay', async () => {
    render(view('0', phone));
    const socket = socketFor('0');
    replay(socket, DA1);
    socket.binary('live');
    await parsed();
    expect(socket.inputs).toEqual([]);
  });

  it('is answered to the shell that asked, though the pane shows another tab by then', async () => {
    const mounted = render(view('a'));
    socketFor('a').binary(DA1);
    mounted.rerender(view('b'));
    await parsed();
    expect([socketFor('a').inputs, socketFor('b').inputs]).toEqual([[ANSWER], []]);
  });

  it('is left to a server that answers it', async () => {
    render(view('0', phone));
    const socket = socketFor('0');
    socket.message({ type: 'opened', id: '0', nonce: '00000000' });
    socket.message({ type: 'ready', answersDa1: true } as ServerMessage);
    socket.binary(DA1);
    await parsed();
    expect(socket.inputs).toEqual([]);
  });
});

// An image holds the parser at its decode, and the user goes on meanwhile.
describe('while an image holds the parser', () => {
  const press = (key: string, keyCode: number, shiftKey = false) =>
    act(() => {
      term!.textarea!.dispatchEvent(
        new KeyboardEvent('keydown', { key, keyCode, shiftKey, bubbles: true, cancelable: true }),
      );
    });
  const paste = (text: string) =>
    act(() => {
      const event = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
      term!.textarea!.dispatchEvent(event);
    });
  /** The pointer goes down in the first cell. */
  const click = () =>
    act(() => {
      // happy-dom computes no padding where none is set, and xterm reads one.
      term!.element!.querySelector<HTMLElement>('.xterm-screen')!.style.padding = '0px';
      term!.element!.dispatchEvent(
        new MouseEvent('mousedown', { clientX: 5, clientY: 7, bubbles: true, cancelable: true }),
      );
    });
  const refocus = () =>
    act(() => {
      term!.textarea!.dispatchEvent(new Event('blur'));
      term!.textarea!.dispatchEvent(new Event('focus'));
    });
  /** Secondary and version attributes, status, cursor, a mode, a setting, colours, the size in cells. */
  const QUERIES = [
    '\x1b[>c',
    '\x1b[>0q',
    '\x1b[5n',
    DSR,
    '\x1b[?6n',
    '\x1b[?25$p',
    '\x1bP$q"p\x1b\\',
    '\x1b]10;?\x07',
    '\x1b]11;?\x07',
    '\x1b]4;1;?\x07',
    '\x1b[18t',
  ];
  /** Focus and mouse reports on, the mouse in cells or in pixels. */
  const reporting = (encoding: 1006 | 1016) => `\x1b[?1004h\x1b[?1000h\x1b[?${encoding}h`;

  beforeEach(() => {
    // A cell of 10×20, without which xterm cannot say where the pointer is.
    const measureText = () => ({
      width: 10,
      fontBoundingBoxAscent: 20,
      fontBoundingBoxDescent: 0,
    });
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext = () => ({ font: '', measureText });
      },
    );
    // With a cell there is an image to draw.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
      this: HTMLCanvasElement,
      kind: string,
    ) {
      if (kind !== '2d') return null;
      const context = { canvas: this, measureText, clearRect: () => {}, drawImage: () => {} };
      return context as unknown as CanvasRenderingContext2D;
    } as typeof HTMLCanvasElement.prototype.getContext);
  });
  afterEach(() => void vi.restoreAllMocks());

  it('sends a key and a paste at once, and still none of its answers', async () => {
    const decodes = holdDecodes();
    render(view('0'));
    const socket = socketFor('0');
    replay(socket, QUERIES.join('') + pixel + QUERIES.join(''));
    await decodes.started();
    press('a', 65);
    press('Enter', 13);
    paste('two words');
    const typed = ['a', '\r', 'two words'];
    expect(socket.inputs).toEqual(typed);
    decodes.finish();
    await parsed();
    expect(socket.inputs).toEqual(typed);
  });

  it('tells a key from an answer of the same bytes', async () => {
    const decodes = holdDecodes();
    render(view('0'));
    const socket = socketFor('0');
    replay(socket, `a${DSR}${pixel}\x1b[1;2H${DSR}`);
    await decodes.started();
    expect(socket.inputs).toEqual([]);
    press('F3', 114, true);
    decodes.finish();
    await parsed();
    expect(socket.inputs).toEqual([cursorAt(2)]);
  });

  it.each([1006, 1016] as const)('sends no focus or mouse report (mouse mode %i)', async (mode) => {
    const decodes = holdDecodes();
    render(view('0'));
    const socket = socketFor('0');
    replay(socket, reporting(mode) + pixel);
    await decodes.started();
    refocus();
    click();
    expect(socket.inputs).toEqual([]);
    decodes.finish();
    await parsed();
    expect(socket.inputs).toEqual([]);
    // The same two are reports to the program that runs now.
    refocus();
    click();
    const at = mode === 1006 ? '1;1' : '5;7';
    expect(socket.inputs).toEqual(['\x1b[O', '\x1b[I', `\x1b[<0;${at}M`]);
  });

  it('sends what a phone types, and nothing that xterm says by itself', async () => {
    const decodes = holdDecodes();
    render(view('0', { settings: { ...DEFAULTS, mobileMode: 'on' }, mobileActive: true }));
    const socket = socketFor('0');
    replay(socket, reporting(1006) + QUERIES.join('') + pixel + QUERIES.join(''));
    await decodes.started();
    refocus();
    click();
    act(() => {
      registry.apiFor('p0')!.sendInput('a');
      registry.apiFor('p0')!.paste('two words');
    });
    decodes.finish();
    await parsed();
    expect(socket.inputs).toEqual(['a', 'two words']);
  });

  it('answers what a tab asked to that tab, though the pane shows another by then', async () => {
    const decodes = holdDecodes();
    const mounted = render(view('a'));
    socketFor('a').binary(`${pixel}\x1b[1;1H${QUERIES.join('')}`);
    await decodes.started();
    mounted.rerender(view('b'));
    socketFor('b').binary(`b${DSR}`);
    decodes.finish();
    await parsed();
    expect(socketFor('a').inputs).toHaveLength(1 + QUERIES.length);
    expect(socketFor('a').inputs).toContain(cursorAt(1));
    expect(socketFor('b').inputs).toEqual([cursorAt(2)]);
  });

  // The program of the old tab asked for focus reports, and the new one has not had its say yet.
  it('sends the keys and the clicks to the tab on screen, and a focus report to the one that asked', async () => {
    const decodes = holdDecodes();
    const mounted = render(view('a'));
    socketFor('a').binary(reporting(1006) + pixel);
    await decodes.started();
    mounted.rerender(view('b'));
    press('a', 65);
    click();
    paste('two words');
    refocus();
    expect(socketFor('b').inputs).toEqual(['a', '\x1b[<0;1;1M', 'two words']);
    // The first is xterm's own, as the mode is set.
    expect(socketFor('a').inputs).toEqual(['\x1b[I', '\x1b[O', '\x1b[I']);
    decodes.finish();
    await parsed();
    expect(socketFor('b').inputs).toHaveLength(3);
  });

  it('has a query of each kind that is answered once the replay is over', async () => {
    render(view('0'));
    const socket = socketFor('0');
    replay(socket, 'text');
    for (const query of QUERIES) socket.binary(query);
    await parsed();
    expect(socket.inputs).toHaveLength(QUERIES.length);
  });
});

// A program may ask for the clipboard, and the browser may ask the user first.
it('gives the clipboard to the program that asked for it, though the pane shows another tab by then', async () => {
  let allow: (text: string) => void = () => {};
  const readText = vi.fn(() => new Promise<string>((resolve) => (allow = resolve)));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText } });
  const mounted = render(view('a'));
  socketFor('a').binary('\x1b]52;c;?\x07');
  await vi.waitFor(() => expect(readText).toHaveBeenCalled());
  mounted.rerender(view('b'));
  allow('secret');
  await parsed();
  expect(socketFor('a').inputs).toEqual([`\x1b]52;c;${btoa('secret')}\x07`]);
  expect(socketFor('b').inputs).toEqual([]);
});

// The connection can be another one by the time the user answers, with a new shell behind it.
it('gives the clipboard to no shell once the connection of the one that asked is over', async () => {
  let allow: (text: string) => void = () => {};
  const readText = vi.fn(() => new Promise<string>((resolve) => (allow = resolve)));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { readText } });
  render(view('a'));
  const socket = socketFor('a');
  const connect = () => {
    socket.link = {} as WebSocket;
    socket.message({ type: 'opened', id: 'a', nonce: 'aaaaaaaa' });
  };
  connect();
  socket.binary('\x1b]52;c;?\x07');
  await vi.waitFor(() => expect(readText).toHaveBeenCalled());
  connect();
  allow('secret');
  await parsed();
  expect(socket.inputs).toEqual([]);
  socket.binary('\x1b[5n');
  await parsed();
  expect(socket.inputs).toEqual(['\x1b[0n']);
});

// What the user types is not a report. A replay waiting its turn in the queue holds nothing back.
it('sends a key typed before the replay is parsed', async () => {
  render(view('0'));
  const socket = socketFor('0');
  replay(socket, 'text');
  act(() => term!.input('x', true));
  expect(socket.inputs).toEqual(['x']);
  await parsed();
});
