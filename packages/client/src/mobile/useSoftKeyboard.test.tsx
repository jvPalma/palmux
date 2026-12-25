// Soft-keyboard backspace must honour the extra-keys bar's armed modifiers.
// It used to emit a bare \x7f for every delete inputType, so CTRL/ALT+Backspace
// erased ONE character and left the modifier armed for the next keystroke.

import { useRef } from 'react';
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useSoftKeyboard } from './useSoftKeyboard';
import { NO_MODS, type KeyMods } from './key-encoder';
import type { TerminalRef } from '../session/destination';

const Host = ({
  sendInput,
  mods,
  pasteText,
  place,
}: {
  sendInput: (t: string) => void;
  mods: KeyMods;
  pasteText?: (t: string) => boolean;
  place: { terminal: TerminalRef | undefined; isBlocked: boolean };
}) => {
  const taRef = useRef<HTMLTextAreaElement>(null);
  useSoftKeyboard({
    taRef,
    active: true,
    sendInput,
    getMods: () => mods,
    getTerminal: () => place.terminal,
    isBlocked: () => place.isBlocked,
    ...(pasteText ? { pasteText } : {}),
  });
  return <textarea ref={taRef} id="mobile-kbd" />;
};

const setup = (mods: KeyMods = NO_MODS, pasteText?: (t: string) => boolean) => {
  const send = vi.fn();
  /** What is on screen, which a test changes as it goes. */
  const place = { terminal: { id: 'a', nonce: 'aaaaaaaa' } as TerminalRef, isBlocked: false };
  const { container } = render(
    <Host sendInput={send} mods={mods} place={place} {...(pasteText ? { pasteText } : {})} />,
  );
  return { send, place, ta: container.querySelector('textarea')! };
};

const beforeInput = (ta: HTMLTextAreaElement, inputType: string) =>
  fireEvent(ta, new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true }));

describe('backspace with sticky modifiers', () => {
  it('unmodified backspace still sends DEL', () => {
    const { send, ta } = setup();
    beforeInput(ta, 'deleteContentBackward');
    expect(send).toHaveBeenCalledWith('\x7f');
  });

  it('CTRL+backspace sends ^H — the shell binds that to its full-word kill', () => {
    const { send, ta } = setup({ ...NO_MODS, ctrl: true });
    beforeInput(ta, 'deleteContentBackward');
    expect(send).toHaveBeenCalledWith('\x08');
  });

  it('ALT+backspace sends ESC DEL (kill back to the word boundary)', () => {
    const { send, ta } = setup({ ...NO_MODS, alt: true });
    beforeInput(ta, 'deleteContentBackward');
    expect(send).toHaveBeenCalledWith('\x1b\x7f');
  });

  it('an unmodified deleteWordBackward keeps sending ^W', () => {
    const { send, ta } = setup();
    beforeInput(ta, 'deleteWordBackward');
    expect(send).toHaveBeenCalledWith('\x17');
  });

  it('ALT+deleteWordBackward switches to the word-boundary kill', () => {
    const { send, ta } = setup({ ...NO_MODS, alt: true });
    beforeInput(ta, 'deleteWordBackward');
    expect(send).toHaveBeenCalledWith('\x1b\x7f');
  });
});

describe('backspace mid-composition', () => {
  // happy-dom's CompositionEvent init drops `data`, so build the event by hand.
  const compose = (ta: HTMLTextAreaElement, ...steps: string[]) => {
    ta.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    for (const data of steps) {
      const ev = new Event('compositionupdate', { bubbles: true });
      Object.defineProperty(ev, 'data', { value: data });
      ta.dispatchEvent(ev);
    }
  };

  it('a one-character shrink with no modifier erases one character', () => {
    const { send, ta } = setup();
    compose(ta, 'bar', 'ba');
    expect(send).toHaveBeenLastCalledWith('\x7f');
  });

  it('a one-character shrink with CTRL armed kills the whole word', () => {
    // GBoard composes almost every word, so this — not deleteContentBackward —
    // is the path a mid-word CTRL+Backspace actually takes.
    const { send, ta } = setup({ ...NO_MODS, ctrl: true });
    compose(ta, 'bar', 'ba');
    expect(send).toHaveBeenLastCalledWith('\x08');
  });
});

// The app keeps Ctrl+W from closing its window and leaves the chord itself to the shell.
it('sends the shell a chord whose browser default the app has prevented', () => {
  const { send, ta } = setup();
  const prevent = (e: Event) => e.preventDefault();
  window.addEventListener('keydown', prevent, { capture: true });
  fireEvent.keyDown(ta, { key: 'w', ctrlKey: true });
  window.removeEventListener('keydown', prevent, { capture: true });
  expect(send.mock.calls).toEqual([['\x17']]);
});

describe('clipboard paste', () => {
  // The keyboard hands a paste over as a beforeinput with a DataTransfer;
  // happy-dom's InputEvent init drops it, so attach it by hand.
  const paste = (ta: HTMLTextAreaElement, text: string) => {
    const ev = new InputEvent('beforeinput', {
      inputType: 'insertFromPaste',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ev, 'dataTransfer', { value: { getData: () => text } });
    fireEvent(ta, ev);
  };

  it('routes pasted text through the pane paste path, not raw sendInput', () => {
    // Raw sendInput sent the newlines as \n, which a TUI reads as Enter — the
    // paste submitted line by line instead of arriving as multi-line text.
    const pasteText = vi.fn(() => true);
    const { send, ta } = setup(NO_MODS, pasteText);

    paste(ta, 'line one\nline two');

    expect(pasteText).toHaveBeenCalledWith('line one\nline two');
    expect(send).not.toHaveBeenCalled();
  });

  it('never consumes an armed modifier on a single-character paste', () => {
    const pasteText = vi.fn(() => true);
    const { send, ta } = setup({ ...NO_MODS, ctrl: true }, pasteText);

    paste(ta, 'c');

    expect(pasteText).toHaveBeenCalledWith('c');
    expect(send).not.toHaveBeenCalled();
  });

  it('falls back to sendInput when no paste path is wired', () => {
    const { send, ta } = setup();
    paste(ta, 'hello');
    expect(send).toHaveBeenCalledWith('hello');
  });
});

describe('a paste the browser does not call a paste', () => {
  // Measured on Samsung's clipboard-history panel: pasting a 3997-character,
  // 64-line entry fires NO paste event and NO insertFromPaste. It arrives as
  // ONE beforeinput of inputType 'insertText' carrying the whole text.
  const insertText = (ta: HTMLTextAreaElement, data: string) => {
    const ev = new InputEvent('beforeinput', {
      inputType: 'insertText',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ev, 'data', { value: data });
    fireEvent(ta, ev);
  };

  it('routes multi-line insertText through the paste path, not as typing', () => {
    // As typing it reaches the shell as N lines typed by hand — no bracketed
    // paste, so the app RUNS them instead of inserting them.
    const pasteText = vi.fn(() => true);
    const { send, ta } = setup(NO_MODS, pasteText);

    insertText(ta, 'line one\nline two\nline three');

    expect(pasteText).toHaveBeenCalledWith('line one\nline two\nline three');
    expect(send).not.toHaveBeenCalled();
  });

  it('still treats ordinary typing as typing', () => {
    // The discriminator is a LINE BREAK, not length: a keystroke never has one,
    // and neither does an IME word commit or an autocorrect replacement.
    const pasteText = vi.fn(() => true);
    const { send, ta } = setup(NO_MODS, pasteText);

    insertText(ta, 'a');
    insertText(ta, 'palavra');

    expect(pasteText).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith('a');
    expect(send).toHaveBeenCalledWith('palavra');
  });

  it('keeps applying an armed modifier to a single keystroke', () => {
    const pasteText = vi.fn(() => true);
    const { send, ta } = setup({ ...NO_MODS, ctrl: true }, pasteText);

    insertText(ta, 'c');

    expect(pasteText).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith('\x03'); // ^C
  });

  it('does not swallow a paste it cannot read', () => {
    // Silently eating it is the worst outcome: no text, no error, no clue.
    const { send, ta } = setup();
    const ev = new InputEvent('beforeinput', {
      inputType: 'insertFromPaste',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ev, 'data', { value: '' });
    fireEvent(ta, ev);

    expect(send).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(false); // the textarea still gets a chance
  });
});

/** One event of the phone's keyboard. */
type Step = ['text', string] | ['start'] | ['update', string] | ['end', string];
const play = (ta: HTMLTextAreaElement, steps: Step[]) => {
  for (const [kind, data] of steps) {
    if (kind === 'text') {
      const ev = new InputEvent('beforeinput', {
        inputType: 'insertText',
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(ev, 'data', { value: data });
      fireEvent(ta, ev);
      continue;
    }
    const type = {
      start: 'compositionstart',
      update: 'compositionupdate',
      end: 'compositionend',
    }[kind];
    const ev = new Event(type, { bubbles: true });
    Object.defineProperty(ev, 'data', { value: data ?? '' });
    ta.dispatchEvent(ev);
  }
};

describe('Samsung Keyboard re-including committed digits', () => {
  // Captured over CDP from a Galaxy S26 Ultra (Samsung Keyboard, 2026-10-24).
  // Digits and punctuation commit at once via insertText; when a letter or a
  // second digit follows, the keyboard reopens a composition that re-includes
  // the trailing DIGIT RUN it believes is in the field — and it opens that
  // composition with an EMPTY update first. Each step below is one real event.
  const typed = (steps: Step[]) => {
    const { send, ta } = setup();
    play(ta, steps);
    return send.mock.calls.map((c) => c[0]).join('');
  };

  it('"12" — the empty opening update must not forget the committed "1"', () => {
    // Was "112".
    expect(
      typed([['text', '1'], ['start'], ['update', ''], ['start'], ['update', '12'], ['end', '12']]),
    ).toBe('12');
  });

  it('"12:00" — only the trailing digit run is re-included, not the ":"', () => {
    // Was "12:000".
    expect(
      typed([
        ['text', '1'],
        ['text', '2'],
        ['text', ':'],
        ['text', '0'],
        ['start'],
        ['start'],
        ['update', '00'],
        ['end', '00'],
      ]),
    ).toBe('12:00');
  });

  it('"[1m" — a bracket before the digit does not defeat the match', () => {
    // Was "[11m".
    expect(
      typed([['text', '['], ['text', '1'], ['start'], ['start'], ['update', '1m'], ['end', '1m']]),
    ).toBe('[1m');
  });

  it('a fresh word after a space is sent whole', () => {
    expect(typed([['text', '5'], ['text', ' '], ['start'], ['update', 'ab'], ['end', 'ab']])).toBe(
      '5 ab',
    );
  });
});

// The keyboard does not know that another terminal has come on screen, by a tap or because another
// window closed the first one. What it goes on to change in the word was never typed in the new one.
describe('a word begun in one terminal, with another on screen before it ends', () => {
  const B: TerminalRef = { id: 'b', nonce: 'bbbbbbbb' };
  /** What is sent for `after`, once `before` was typed and B has come on screen. */
  const typedInB = (before: Step[], after: Step[]) => {
    const { send, place, ta } = setup();
    play(ta, before);
    send.mockClear();
    place.terminal = B;
    play(ta, after);
    return send.mock.calls.map((c) => c[0]).join('');
  };

  it('sends no correction of it, nor the rest of it, and then the next word', () => {
    const word: Step[] = [
      ['update', 'the'],
      ['update', 'then'],
    ];
    const begun: Step[] = [['start'], ['update', 'teh']];
    expect(typedInB(begun, [...word, ['end', 'then']])).toBe('');
    expect(typedInB(begun, [['end', 'the']])).toBe('');
    expect(typedInB(begun, [['end', 'the'], ['start'], ['update', 'ls'], ['end', 'ls']])).toBe(
      'ls',
    );
  });

  it('stays that word after a character of its own is typed in the new one', () => {
    expect(
      typedInB(
        [['start'], ['update', 'teh']],
        [
          ['text', '.'],
          ['update', 'the'],
        ],
      ),
    ).toBe('.');
  });

  it('is that word too when it takes up digits typed in the first', () => {
    const digits: Step[] = [
      ['text', '1'],
      ['text', '2'],
    ];
    const taken: Step[] = [['start'], ['update', ''], ['update', '12p'], ['end', '12p']];
    expect(typedInB(digits, taken)).toBe('');
    expect(typedInB(digits, [['start'], ['update', 'ls'], ['end', 'ls']])).toBe('ls');
    expect(typedInB(digits, [['text', '3'], ['start'], ['update', '123p']])).toBe('3');
  });

  it('is a word of neither when its digits were typed in both', () => {
    const { send, place, ta } = setup();
    const A = place.terminal;
    play(ta, [['text', '1']]);
    place.terminal = B;
    play(ta, [['text', '2']]);
    place.terminal = A;
    send.mockClear();
    play(ta, [['start'], ['update', '123'], ['update', '1'], ['end', '1']]);
    expect(send.mock.calls).toEqual([]);
  });

  // Samsung takes up the digits before a word, and not the ":" before those.
  it('is a word of the new one when it takes up only what was typed there', () => {
    const own: Step[] = [['text', '1'], ['start'], ['update', ''], ['update', '12'], ['end', '13']];
    expect(typedInB([['text', ':']], own)).toBe('12\x7f3');
  });

  it('goes on in the same terminal, however it is told', () => {
    const { send, place, ta } = setup();
    play(ta, [['start'], ['update', 'teh']]);
    place.terminal = { id: 'a', nonce: 'aaaaaaaa' };
    play(ta, [['end', 'the']]);
    expect(send.mock.calls.map((c) => c[0]).join('')).toBe('teh\x7f\x7fhe');
  });

  it('sends no correction of what was typed while nothing took it', () => {
    const { send, place, ta } = setup();
    place.isBlocked = true;
    play(ta, [['start'], ['update', 'teh']]);
    place.isBlocked = false;
    play(ta, [['end', 'the'], ['start'], ['update', 'ls']]);
    expect(send.mock.calls).toEqual([['ls']]);
  });
});
