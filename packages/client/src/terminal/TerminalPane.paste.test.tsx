// Where a clipboard chord pastes. The clipboard is read asynchronously, for as long as the browser's
// permission prompt is open, and the pane can be on another terminal by the time it answers. The pane,
// `useTerminal` and the upload hook are real; the socket, the clipboard and the server are fakes.
import { useRef } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage } from '@palmux/shared';
import { session } from '../agent/agent-test-support';
import { readDraft, resetDrafts } from '../agent/chat-drafts';
import { followSessions, resetShown } from '../agent/shown-session';
import { NO_MODS } from '../mobile/key-encoder';
import { useSoftKeyboard } from '../mobile/useSoftKeyboard';
import { createSplitRegistry } from '../session/SplitFocusContext';
import { DEFAULTS } from '../settings/settings';
import { resetCreations } from './creating';
import { loadImageModule } from './image-module';
import { TerminalPane } from './TerminalPane';

const { typed, sockets } = vi.hoisted(() => ({
  /** What was typed, by the session it was typed into. */
  typed: [] as Array<[string, string]>,
  sockets: [] as Array<{
    message: (msg: ServerMessage) => void;
    binary: (bytes: ArrayBuffer) => void;
  }>,
}));

vi.mock('../lib/ws', () => ({
  WsClient: class {
    message: (msg: ServerMessage) => void = () => {};
    binary: (bytes: ArrayBuffer) => void = () => {};
    constructor(private readonly url: string) {
      sockets.push(this);
    }
    onBinary(handler: (bytes: ArrayBuffer) => void) {
      this.binary = handler;
    }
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
vi.mock('../mobile/useMobileGestures', () => ({ useMobileGestures: () => {} }));

const registry = createSplitRegistry();
const errors: string[] = [];
const view = (
  sessionId: string,
  nonce?: string,
  { ctrlVPaste = false, chatOn = false, mobileActive = false } = {},
) => (
  <TerminalPane
    slot="p0"
    sessionId={sessionId}
    nonce={nonce}
    chatOn={chatOn}
    registry={registry}
    settings={{ ...DEFAULTS, ctrlVPaste }}
    mobileActive={mobileActive}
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

/** The field that has the keyboard on a phone, a physical one too. xterm hears nothing typed in it. */
const sendInput = (text: string) => registry.apiFor('p0')!.sendInput(text);
const getMods = () => NO_MODS;
const getTerminal = () => registry.apiFor('p0')!.destination().terminal;
const isBlocked = () => false;
const PhoneField = () => {
  const taRef = useRef<HTMLTextAreaElement>(null);
  useSoftKeyboard({ taRef, active: true, sendInput, getMods, getTerminal, isBlocked });
  return <textarea ref={taRef} id="mobile-kbd" data-testid="phone-field" />;
};

/** What the server says on the pane's socket as it takes the attach: which terminal it is on first, from a
 *  server that names them. */
const greet = (nonce?: string) =>
  act(() => {
    const { message } = sockets.at(-1)!;
    if (nonce !== undefined) message({ type: 'opened', nonce });
    message({
      type: 'ready',
      cols: 80,
      rows: 24,
      maxUploadBytes: 1024,
      webApps: [],
      version: '2.0.0',
    });
  });

/** The steps the clipboard takes to answer. The one named in `held` waits for `answer`. */
type Step = 'read' | 'getType' | 'readText';
let held: Step;
let reached: boolean;
let release: () => void;
const step = async <T,>(name: Step, value: T): Promise<T> => {
  if (name === held) {
    await new Promise<void>((resolve) => {
      reached = true;
      release = resolve;
    });
  }
  return value;
};
/** Puts text or, with none, an image in the clipboard, whose answer waits at `at`. */
const clipboard = (at: Step, text?: string) => {
  held = at;
  const item =
    text === undefined
      ? { types: ['image/png'], getType: () => step('getType', new Blob(['x'])) }
      : { types: ['text/plain'] };
  const value = {
    read: () => step('read', [item]),
    readText: () => step('readText', text ?? ''),
  };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value });
};
const waiting = () => vi.waitFor(() => expect(reached).toBe(true));
const answer = () =>
  act(async () => {
    release();
    // Whatever follows the clipboard's answer is queued promises alone.
    await new Promise((resolve) => setTimeout(resolve));
  });
/** Ctrl with a letter. Returns whether the browser's own answer to it still comes. */
const chord = (target: EventTarget, letter: 'c' | 'v', shiftKey: boolean) =>
  target.dispatchEvent(
    new KeyboardEvent('keydown', {
      key: letter,
      code: `Key${letter.toUpperCase()}`,
      ctrlKey: true,
      shiftKey,
      bubbles: true,
      cancelable: true,
    }),
  );
const press = (target: EventTarget, shiftKey: boolean) =>
  act(async () => {
    chord(target, 'v', shiftKey);
    await waiting();
  });
const pressChord = () => press(window, true);

const upload = vi.fn<(url: string) => Promise<Response>>();
const uploadedTo = () =>
  upload.mock.calls.map(([url]) => new URL(url, 'http://x').searchParams.get('session'));
const DROPPED = 'Session changed — clipboard not pasted';

beforeAll(loadImageModule);
beforeEach(() => {
  typed.length = 0;
  sockets.length = 0;
  errors.length = 0;
  reached = false;
  upload.mockReset();
  upload.mockImplementation(() => Promise.resolve(Response.json({ path: '/tmp/clipboard.png' })));
  vi.stubGlobal('fetch', upload);
});
afterEach(() => {
  cleanup();
  resetCreations();
  resetShown();
  resetDrafts();
  vi.unstubAllGlobals();
});

describe('text pasted with a clipboard chord', () => {
  it.each(['read', 'readText'] as const)(
    'goes to the terminal the chord was pressed in (waiting at %s)',
    async (at) => {
      clipboard(at, 'rm x');
      render(view('a', 'aaaaaaaa'));
      await pressChord();
      await answer();
      expect(typed).toEqual([['a', 'rm x']]);
      expect(errors).toEqual([]);
    },
  );

  it.each(['read', 'readText'] as const)(
    'goes nowhere when the pane shows another tab by then (waiting at %s)',
    async (at) => {
      clipboard(at, 'rm x');
      const { rerender } = render(view('a', 'aaaaaaaa'));
      await pressChord();
      rerender(view('b', 'bbbbbbbb'));
      await answer();
      expect(typed).toEqual([]);
      expect(errors).toEqual([DROPPED]);
    },
  );

  it('goes nowhere when the id is another terminal by then', async () => {
    clipboard('readText', 'rm x');
    render(view('a', 'aaaaaaaa'));
    greet('aaaaaaaa');
    await pressChord();
    greet('cccccccc');
    await answer();
    expect(typed).toEqual([]);
    expect(errors).toEqual([DROPPED]);
  });

  // A new terminal has no name until the server's first greeting gives it one.
  it('goes to the terminal that was still being created', async () => {
    clipboard('readText', 'rm x');
    render(view('a'));
    await pressChord();
    greet('aaaaaaaa');
    await answer();
    expect(typed).toEqual([['a', 'rm x']]);
    expect(errors).toEqual([]);
  });

  it('does not go to one that took the id of the terminal that was being created', async () => {
    clipboard('readText', 'rm x');
    render(view('a'));
    await pressChord();
    greet('aaaaaaaa');
    greet('cccccccc');
    await answer();
    expect(typed).toEqual([]);
    expect(errors).toEqual([DROPPED]);
  });

  it('is pasted across a reconnect to a server that names no terminals', async () => {
    clipboard('readText', 'rm x');
    render(view('a'));
    greet();
    await pressChord();
    greet();
    await answer();
    expect(typed).toEqual([['a', 'rm x']]);
    expect(errors).toEqual([]);
  });

  it('goes nowhere when the pane left the terminal before it had a name', async () => {
    clipboard('readText', 'rm x');
    const { rerender } = render(view('a'));
    await pressChord();
    rerender(view('b', 'bbbbbbbb'));
    rerender(view('a', 'cccccccc'));
    greet('cccccccc');
    await answer();
    expect(typed).toEqual([]);
    expect(errors).toEqual([DROPPED]);
  });

  it('is pasted when the pane is back on the terminal by then', async () => {
    clipboard('readText', 'rm x');
    const { rerender } = render(view('a', 'aaaaaaaa'));
    await pressChord();
    rerender(view('b', 'bbbbbbbb'));
    rerender(view('a', 'aaaaaaaa'));
    await answer();
    expect(typed).toEqual([['a', 'rm x']]);
    expect(errors).toEqual([]);
  });

  it('goes nowhere after a tab switch with the plain Ctrl+V of the setting either', async () => {
    clipboard('readText', 'rm x');
    const { container, rerender } = render(view('a', 'aaaaaaaa', { ctrlVPaste: true }));
    await press(container.querySelector('.xterm-helper-textarea')!, false);
    rerender(view('b', 'bbbbbbbb', { ctrlVPaste: true }));
    await answer();
    expect(typed).toEqual([]);
    expect(errors).toEqual([DROPPED]);
  });

  it('goes nowhere when the chat is over the terminal by then', async () => {
    clipboard('readText', 'rm x');
    followSessions('a', [session()], true);
    const { rerender } = render(view('a', 'aaaaaaaa'));
    await pressChord();
    rerender(view('a', 'aaaaaaaa', { chatOn: true }));
    await answer();
    expect(typed).toEqual([]);
    expect(readDraft(session()).text).toBe('');
    expect(errors).toEqual([DROPPED]);
  });

  // xterm refuses every input while the phone's keyboard stands in for its own.
  it('reaches the shell with the mobile layer on', async () => {
    clipboard('readText', 'one\ntwo');
    render(view('a', 'aaaaaaaa', { mobileActive: true }));
    await pressChord();
    await answer();
    expect(typed).toEqual([['a', 'one\rtwo']]);
  });

  // An ESC let through could end the brackets, and what follows would run as if it had been typed.
  it('is bracketed for a program that asks for it, and cannot end the brackets itself', async () => {
    clipboard('readText', 'a\x1b[201~\nrm x');
    render(view('a', 'aaaaaaaa'));
    act(() => sockets[0]!.binary(Uint8Array.from('\x1b[?2004h', (c) => c.charCodeAt(0)).buffer));
    await vi.waitFor(() =>
      expect(registry.apiFor('p0')!.term()!.modes.bracketedPasteMode).toBe(true),
    );
    await pressChord();
    await answer();
    const bracketed = '\x1b[200~a\u241b[201~\rrm x\x1b[201~';
    expect(typed).toEqual([['a', bracketed]]);
    expect(registry.apiFor('p0')!.paste('a\x1b[201~\nrm x')).toBe(true);
    expect(typed[1]).toEqual(['a', bracketed]);
  });

  it('is not missed when there was none', async () => {
    clipboard('readText', '');
    const { rerender } = render(view('a', 'aaaaaaaa'));
    await pressChord();
    rerender(view('b', 'bbbbbbbb'));
    await answer();
    expect([typed, errors]).toEqual([[], []]);
  });
});

describe('a clipboard chord pressed in the phone’s field', () => {
  const field = () => screen.getByTestId('phone-field');
  const show = (ctrlVPaste: boolean) =>
    render(
      <>
        {view('a', 'aaaaaaaa', { ctrlVPaste, mobileActive: true })}
        <PhoneField />
      </>,
    );

  it.each([
    ['Ctrl+Shift+V', true, false],
    ['the plain Ctrl+V of the setting', false, true],
  ])('pastes once for %s, and is no key for the shell', async (_label, shiftKey, ctrlVPaste) => {
    clipboard('readText', 'rm x');
    show(ctrlVPaste);
    await press(field(), shiftKey);
    await answer();
    expect(typed).toEqual([['a', 'rm x']]);
  });

  it('keeps the browser from pasting as well', () => {
    clipboard('readText', 'rm x');
    show(true);
    expect(chord(field(), 'v', false)).toBe(false);
  });

  it('is no key for the shell when it copies', () => {
    show(false);
    chord(field(), 'c', true);
    expect(typed).toEqual([]);
  });

  it('is the control byte with the setting off', () => {
    show(false);
    chord(field(), 'v', false);
    expect(typed).toEqual([['a', '\x16']]);
  });
});

it('leaves the plain Ctrl+V of the setting to a field of the page', () => {
  clipboard('readText', 'rm x');
  render(
    <>
      {view('a', 'aaaaaaaa', { ctrlVPaste: true })}
      <input data-testid="other" />
    </>,
  );
  expect(chord(screen.getByTestId('other'), 'v', false)).toBe(true);
  expect(reached).toBe(false);
});

describe('an image pasted with a clipboard chord', () => {
  it('is uploaded for the terminal the chord was pressed in', async () => {
    clipboard('getType');
    render(view('a', 'aaaaaaaa'));
    await pressChord();
    await answer();
    expect(uploadedTo()).toEqual(['a']);
    expect(typed).toEqual([['a', '/tmp/clipboard.png']]);
    expect(errors).toEqual([]);
  });

  it.each(['read', 'getType'] as const)(
    'is not uploaded when the pane shows another tab by then (waiting at %s)',
    async (at) => {
      clipboard(at);
      const { rerender } = render(view('a', 'aaaaaaaa'));
      await pressChord();
      rerender(view('b', 'bbbbbbbb'));
      await answer();
      expect(uploadedTo()).toEqual([]);
      expect(typed).toEqual([]);
      expect(errors).toEqual([DROPPED]);
    },
  );

  it.each(['read', 'getType'] as const)(
    'is not uploaded for the message of a chat that is over the terminal by then (waiting at %s)',
    async (at) => {
      clipboard(at);
      followSessions('a', [session()], true);
      const { rerender } = render(view('a', 'aaaaaaaa'));
      await pressChord();
      rerender(view('a', 'aaaaaaaa', { chatOn: true }));
      await answer();
      expect(uploadedTo()).toEqual([]);
      expect(readDraft(session()).text).toBe('');
      expect(errors).toEqual([DROPPED]);
    },
  );
});
