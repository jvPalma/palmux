// The dictation view, and above all the failure that took the whole app down:
// `loadedmetadata` fired, the handler read `e.currentTarget.duration` inside a
// functional setState, React ran that updater during the NEXT render — by which
// time it had nulled currentTarget — and the throw happened in the render phase,
// where no handler's try/catch can reach it. Every terminal went with it.

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, Rule } from 'postcss';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DictationView } from './DictationView';
import type { DictationState } from './useDictation';
import { Icon } from '../ui/icons';

/** The drawn shapes of a registered icon, to compare against what a control
 *  rendered. Rendered into a detached node so `screen` never sees it. */
const iconPaths = (name: string): string | undefined => {
  const host = document.createElement('div');
  render(<Icon name={name} />, { container: host });
  return host.querySelector('svg')?.innerHTML;
};

const ENTRIES = [
  { name: '20260901-2140', time: 1_756_000_000_000, text: 'hello there', audio: true },
  { name: '20260901-2130', time: 1_755_000_000_000, text: '', audio: true },
];

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ entries: ENTRIES }),
  }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

/** The recorder is the app's, and so is its state: the view shows it. */
const viewProps = (state: DictationState = 'idle') => ({
  state,
  onToggle: vi.fn(),
  onCopy: vi.fn(),
  onInsert: vi.fn(),
});

const renderView = async (state?: DictationState) => {
  const props = viewProps(state);
  const { rerender } = render(<DictationView {...props} />);
  await screen.findByTestId(`dv-card-${ENTRIES[0]!.name}`);
  /** The recorder goes on to its next state. */
  const goOn = (next: DictationState) =>
    act(async () => rerender(<DictationView {...props} state={next} />));
  return { ...props, goOn };
};

describe('DictationView', () => {
  it('lists an entry with text and one that is audio-only', async () => {
    await renderView();
    expect(screen.getByTestId('dv-card-20260901-2140').textContent).toContain('hello there');
    // Audio with no text is an OFFER, not an error: it gets a Transcribe button.
    expect(screen.getByTestId('dv-transcribe-20260901-2130')).toBeTruthy();
    expect(screen.queryByTestId('dv-transcribe-20260901-2140')).toBeNull();
  });

  // The record button, and the card actions, are drawn with the shared icons —
  // the view carried its own mic/stop SVGs and used ✕-style glyphs for the rest.
  // Every action is icon-only, so its label is its whole accessible name.
  it('draws its controls as icons and keeps their accessible names', async () => {
    await renderView();
    const record = screen.getByTestId('dictation-record');
    expect(record.querySelectorAll('svg')).toHaveLength(1);
    expect(record.querySelector('svg')?.innerHTML).toBe(iconPaths('mic'));
    expect(record).toHaveTextContent('Record');

    const name = '20260901-2140';
    for (const [id, label, icon] of [
      [`dv-play-${name}`, 'Play recording', 'play'],
      [`dv-copy-${name}`, 'Copy transcript', 'copy'],
      [`dv-insert-${name}`, 'Insert into terminal', 'newline'],
    ] as const) {
      const button = screen.getByTestId(id);
      expect(button.querySelectorAll('svg')).toHaveLength(1);
      expect(button.querySelector('svg')?.innerHTML, id).toBe(iconPaths(icon));
      expect(button).toHaveAttribute('aria-label', label);
      expect(button.textContent).toBe('');
    }
  });

  // Stop is a square, not a second mic, and the label says which it is.
  it('swaps the record button to the stop icon while recording', async () => {
    const { onToggle } = await renderView('recording');
    const record = screen.getByTestId('dictation-record');
    expect(record).toHaveTextContent('Stop');
    expect(record.querySelector('svg')?.innerHTML).toBe(iconPaths('stop'));
    fireEvent.click(record);
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('keeps the mic, disabled, while a clip is being transcribed', async () => {
    await renderView('working');
    const record = screen.getByTestId('dictation-record');
    expect(record).toBeDisabled();
    expect(record).toHaveTextContent('Transcribing…');
    expect(record.querySelector('svg')?.innerHTML).toBe(iconPaths('mic'));
  });

  // ❚❚ / ▶ were one glyph swapped on state; the icon and the label both follow
  // what the audio element reports.
  it('shows pause and its label while a clip plays, and play again when it stops', async () => {
    await renderView();
    const name = '20260901-2140';
    const button = () => screen.getByTestId(`dv-play-${name}`);
    const audio = screen.getByTestId(`dv-audio-${name}`);

    act(() => void audio.dispatchEvent(new Event('play')));
    expect(button().querySelector('svg')?.innerHTML).toBe(iconPaths('pause'));
    expect(button()).toHaveAttribute('aria-label', 'Pause');

    act(() => void audio.dispatchEvent(new Event('pause')));
    expect(button().querySelector('svg')?.innerHTML).toBe(iconPaths('play'));
    expect(button()).toHaveAttribute('aria-label', 'Play recording');
  });

  // The crash, reproduced at its source. React invokes a functional updater
  // lazily; anything the updater reads off the synthetic event is gone by then.
  it('survives loadedmetadata — the duration is read in the handler, not the updater', async () => {
    await renderView();
    const audio = screen.getByTestId('dv-audio-20260901-2140') as HTMLAudioElement;
    Object.defineProperty(audio, 'duration', { value: 12.4, configurable: true });

    // Fire it the way the browser does, then force the re-render the updater
    // runs in. Before the fix this threw inside render and unmounted the tree.
    audio.dispatchEvent(new Event('loadedmetadata'));

    await waitFor(() => {
      expect(screen.getByTestId('dv-card-20260901-2140').textContent).toContain('0:12');
    });
    // Still mounted — which is the entire claim.
    expect(screen.getByTestId('dictation-view')).toBeTruthy();
  });

  it('reports a history that will not load instead of rendering an empty list', async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    render(<DictationView {...viewProps()} />);
    expect(await screen.findByTestId('dictation-error')).toHaveTextContent(
      'Could not load history',
    );
  });

  // Its clip is on the server by then, with the words or without them.
  it('reads the history again as a recording ends, and at no other time', async () => {
    const { goOn } = await renderView();
    await goOn('recording');
    await goOn('working');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await goOn('idle');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does so for a recording that was on when the view opened', async () => {
    const { goOn } = await renderView('recording');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await goOn('idle');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('takes back that the history would not load once it does', async () => {
    fetchMock.mockImplementationOnce(async () => ({ ok: false, status: 500 }));
    const props = viewProps('working');
    const { rerender } = render(<DictationView {...props} />);
    await screen.findByTestId('dictation-error');
    await act(async () => rerender(<DictationView {...props} state="idle" />));
    expect(screen.queryByTestId('dictation-error')).toBeNull();
    expect(screen.getByTestId(`dv-card-${ENTRIES[0]!.name}`)).toBeTruthy();
  });

  it('inserts a stored entry as asked', async () => {
    const { onInsert } = await renderView();
    fireEvent.click(screen.getByTestId('dv-insert-20260901-2140'));
    expect(onInsert.mock.calls).toEqual([['hello there']]);
  });
});

// ── The card layout ───────────────────────────────────────────────────────────
//
// The owner's screenshot: a long transcript filled the card and the three action
// buttons were squeezed into a column beside it, so the text wrapped at ~150px.
// The card is now a HEADER (date · duration left, actions right) over a
// full-width transcript clamped to four lines.

const LONG = 'O card com as datas, no fundo tem o termo e depois o prazo dele. '.repeat(12).trim();

const LAYOUT_ENTRIES = [
  { name: '20260901-2200', time: 1_756_000_000_000, text: LONG, audio: true },
  { name: '20260901-2150', time: 1_755_900_000_000, text: 'short one', audio: true },
  { name: '20260901-2140', time: 1_755_800_000_000, text: '', audio: true },
];

/** happy-dom has no layout, so `scrollHeight`/`clientHeight` are 0. The view
 *  decides "does this overflow its clamp" by comparing them, so the test supplies
 *  a fake layout: a text node taller than four lines overflows, a short one fits. */
const stubLayout = (): void => {
  const lines = (el: HTMLElement): number => Math.ceil((el.textContent ?? '').length / 40);
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return lines(this) * 18;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.getAttribute('data-clamped') === 'true'
        ? Math.min(lines(this), 4) * 18
        : lines(this) * 18;
    },
  });
};

const renderLayout = async () => {
  render(<DictationView {...viewProps()} />);
  await screen.findByTestId('dv-card-20260901-2200');
};

describe('DictationView card layout', () => {
  beforeEach(() => {
    stubLayout();
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ entries: LAYOUT_ENTRIES }),
    }));
  });
  afterEach(() => {
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
    Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight');
  });

  it('puts date, duration and every action in one header above the text', async () => {
    await renderLayout();
    const name = '20260901-2200';
    const audio = screen.getByTestId(`dv-audio-${name}`);
    Object.defineProperty(audio, 'duration', { value: 127, configurable: true });
    act(() => void audio.dispatchEvent(new Event('loadedmetadata')));

    const head = screen.getByTestId(`dv-head-${name}`);
    await waitFor(() =>
      expect(within(head).getByTestId(`dv-when-${name}`)).toHaveTextContent('2:07'),
    );
    expect(within(head).getByTestId(`dv-when-${name}`).textContent).toMatch(/ · 2:07$/);
    for (const id of ['play', 'copy', 'insert']) {
      expect(within(head).getByTestId(`dv-${id}-${name}`)).toBeTruthy();
    }
    // The transcript is NOT in the header: that was the squeezed column.
    const text = screen.getByTestId(`dv-text-${name}`);
    expect(head.contains(text)).toBe(false);
    expect(head.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows the transcript bare — no quotation marks around it', async () => {
    await renderLayout();
    expect(screen.getByTestId('dv-text-20260901-2150').textContent).toBe('short one');
  });

  it('clamps a long transcript and lets the toggle expand and collapse it', async () => {
    await renderLayout();
    const name = '20260901-2200';
    const text = () => screen.getByTestId(`dv-text-${name}`);
    const toggle = () => screen.getByTestId(`dv-toggle-${name}`);

    expect(text()).toHaveAttribute('data-clamped', 'true');
    expect(toggle()).toHaveTextContent('Show more');
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(toggle());
    expect(text()).toHaveAttribute('data-clamped', 'false');
    expect(toggle()).toHaveTextContent('Show less');
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');

    fireEvent.click(toggle());
    expect(text()).toHaveAttribute('data-clamped', 'true');
    expect(toggle()).toHaveTextContent('Show more');
  });

  // Keyboard operation comes from the element, not from handlers: a real <button>
  // takes Tab, Enter and Space, a div with onClick takes none of them.
  it('makes the toggle a real, focusable button', async () => {
    await renderLayout();
    const toggle = screen.getByTestId('dv-toggle-20260901-2200');
    expect(toggle.tagName).toBe('BUTTON');
    expect(toggle).toHaveAttribute('type', 'button');
    expect(toggle.getAttribute('tabindex')).toBeNull();
    expect(toggle).not.toBeDisabled();
  });

  it('offers no toggle for a transcript that fits its clamp', async () => {
    await renderLayout();
    expect(screen.getByTestId('dv-text-20260901-2150')).toHaveAttribute('data-clamped', 'true');
    expect(screen.queryByTestId('dv-toggle-20260901-2150')).toBeNull();
  });

  it('keeps Transcribe in the header of an audio-only entry, with no transcript', async () => {
    await renderLayout();
    const name = '20260901-2140';
    const head = screen.getByTestId(`dv-head-${name}`);
    expect(within(head).getByTestId(`dv-transcribe-${name}`)).toHaveTextContent('Transcribe');
    expect(within(head).getByTestId(`dv-play-${name}`)).toBeTruthy();
    expect(screen.queryByTestId(`dv-text-${name}`)).toBeNull();
    expect(screen.queryByTestId(`dv-toggle-${name}`)).toBeNull();
    expect(within(head).getByTestId(`dv-when-${name}`).textContent).not.toBe('');
  });

  it('shows the scrubber under the text only once the clip has started, and seeks with it', async () => {
    await renderLayout();
    const name = '20260901-2200';
    const audio = screen.getByTestId(`dv-audio-${name}`) as HTMLAudioElement;
    Object.defineProperty(audio, 'duration', { value: 127, configurable: true });
    act(() => void audio.dispatchEvent(new Event('loadedmetadata')));
    expect(screen.queryByTestId(`dv-scrub-${name}`)).toBeNull();

    act(() => void audio.dispatchEvent(new Event('play')));
    const scrub = screen.getByTestId(`dv-scrub-${name}`) as HTMLInputElement;
    expect(scrub).toBeEnabled();
    const text = screen.getByTestId(`dv-text-${name}`);
    expect(text.compareDocumentPosition(scrub) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(scrub).toHaveAttribute('type', 'range');
    expect(scrub).toHaveAttribute('aria-label', 'Seek recording');

    fireEvent.change(scrub, { target: { value: '42' } });
    expect(audio.currentTime).toBe(42);

    act(() => void audio.dispatchEvent(new Event('ended')));
    expect(screen.queryByTestId(`dv-scrub-${name}`)).toBeNull();
  });

  // B12-I02. A MediaRecorder clip (webm) reports `duration: Infinity` at
  // loadedmetadata and the real length only later, on durationchange. The scrubber
  // read the first answer only, so it sat at max 0 and could seek nowhere.
  it('keeps the scrubber disabled until the duration is known, and takes it from durationchange', async () => {
    await renderLayout();
    const name = '20260901-2200';
    const audio = screen.getByTestId(`dv-audio-${name}`) as HTMLAudioElement;
    Object.defineProperty(audio, 'duration', { value: Infinity, configurable: true });
    act(() => void audio.dispatchEvent(new Event('loadedmetadata')));
    act(() => void audio.dispatchEvent(new Event('play')));

    const scrub = () => screen.getByTestId(`dv-scrub-${name}`) as HTMLInputElement;
    expect(scrub()).toBeDisabled();
    expect(screen.getByTestId(`dv-when-${name}`).textContent).not.toMatch(/·/);

    Object.defineProperty(audio, 'duration', { value: 42.5, configurable: true });
    act(() => void audio.dispatchEvent(new Event('durationchange')));
    expect(scrub()).toBeEnabled();
    expect(scrub()).toHaveAttribute('max', '42.5');
    expect(screen.getByTestId(`dv-when-${name}`).textContent).toMatch(/ · 0:43$/);
  });

  it('keeps one clip playing at a time', async () => {
    await renderLayout();
    const a = screen.getByTestId('dv-audio-20260901-2200') as HTMLAudioElement;
    const b = screen.getByTestId('dv-audio-20260901-2150') as HTMLAudioElement;
    const pauseA = vi.spyOn(a, 'pause').mockImplementation(() => undefined);
    vi.spyOn(a, 'paused', 'get').mockReturnValue(false);
    vi.spyOn(b, 'play').mockResolvedValue(undefined);

    fireEvent.click(screen.getByTestId('dv-play-20260901-2150'));
    expect(pauseA).toHaveBeenCalled();
  });
});

// happy-dom has no layout, so the cascade can only be read as text. These are the
// facts the markup above depends on: a transcript at full card width, four lines,
// body size, and token spacing.
describe('dictation-view.css card rules', () => {
  const css = parse(readFileSync(join(__dirname, 'dictation-view.css'), 'utf8'));
  const decls = (selector: string): Record<string, string> => {
    const out: Record<string, string> = {};
    css.walkRules((rule: Rule) => {
      if (rule.selectors.includes(selector)) rule.walkDecls((d) => void (out[d.prop] = d.value));
    });
    return out;
  };

  it('stacks the card: header over text, not text beside actions', () => {
    expect(decls('.dictation-card')['flex-direction']).toBe('column');
    expect(decls('.dictation-card-head')['justify-content']).toBe('space-between');
    expect(decls('.dictation-card-head')['flex-wrap']).toBe('wrap');
  });

  it('sets the transcript at body size and clamps it to four lines', () => {
    const text = decls('.dictation-card-text');
    expect(text['font-size']).toBe('var(--fs-2)');
    expect(Number(text['line-height'])).toBeGreaterThanOrEqual(1.5);
    const clamped = decls(".dictation-card-text[data-clamped='true']");
    expect(clamped['-webkit-line-clamp']).toBe('4');
    expect(clamped['overflow']).toBe('hidden');
  });

  it('separates cards by --sp-2 and takes every colour from a token', () => {
    expect(decls('.dictation-card')['margin-bottom']).toBe('var(--sp-2)');
    const dictation: string[] = [];
    css.walkRules((rule: Rule) => {
      if (rule.selector.startsWith('.dictation-card')) {
        rule.walkDecls((d) => void dictation.push(d.value));
      }
    });
    expect(dictation.join(' ')).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  });
});
