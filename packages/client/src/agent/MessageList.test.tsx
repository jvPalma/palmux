// The list of messages: what each row draws, and where the reader is left as rows arrive, turn out
// taller than guessed, or are opened. happy-dom has no layout, so the browser's part is modelled
// here: rows have the height `heightOf` gives their text, an offset past the end is clamped to it and
// a change of offset is reported by a `scroll` event.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageList } from './MessageList';
import type { ChatRow } from './useAgentTranscript';

const VIEW = 300;
let viewHeight = VIEW;
/** What each row measures, by its text; a tool row that is open is taller. */
let heightOf: (row: HTMLElement) => number;
let resized: { el: Element; owner: FakeResizeObserver; tell: () => void }[] = [];

class FakeResizeObserver {
  private readonly cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
  }
  observe(el: Element): void {
    resized.push({
      el,
      owner: this,
      tell: () =>
        this.cb(
          [
            {
              target: el,
              contentRect: { height: (el as HTMLElement).clientHeight, width: 400 },
            } as unknown as ResizeObserverEntry,
          ],
          this as unknown as ResizeObserver,
        ),
    });
  }
  unobserve(el: Element): void {
    resized = resized.filter((entry) => entry.el !== el || entry.owner !== this);
  }
  disconnect(): void {
    resized = resized.filter((entry) => entry.owner !== this);
  }
}

const isList = (el: Element): boolean => (el as HTMLElement).dataset['testid'] === 'chat-list';
const list = () => screen.getByTestId('chat-list');
const extent = (): number => Number.parseFloat(screen.getByTestId('chat-extent').style.height);
/** Tell the row's observer that its box changed. */
const resize = (el: Element) =>
  act(() => {
    for (const entry of resized) if (entry.el === el) entry.tell();
  });

beforeEach(() => {
  viewHeight = VIEW;
  heightOf = () => 50;
  resized = [];
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      return isList(this) ? viewHeight : 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      const height = this.dataset['testid'] === 'chat-row' ? heightOf(this) : 0;
      return { height } as DOMRect;
    },
  );
  const { get, set } = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop') ?? {};
  if (!get || !set) throw new Error('Element.prototype has no scrollTop accessor to wrap');
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation(function (
    this: Element,
    top: number,
  ) {
    const before = get.call(this) as number;
    set.call(this, Math.min(Math.max(0, top), Math.max(0, extent() - viewHeight)));
    if (get.call(this) !== before) this.dispatchEvent(new Event('scroll'));
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const users = (count: number, from = 0): ChatRow[] =>
  Array.from({ length: count }, (_, i) => ({ kind: 'user', text: `message ${from + i}` }));
const read: ChatRow = {
  kind: 'tool',
  toolUseId: 't1',
  name: 'Read',
  summary: 'src/a.ts',
  input: { file_path: 'src/a.ts', limit: 20 },
  result: { text: 'export const a = 1;', isError: false },
};

const scrollTo = (top: number) =>
  act(() => {
    list().scrollTop = top;
  });
const startOf = (row: HTMLElement): number =>
  Number.parseFloat(/translateY\((-?[\d.]+)px\)/.exec(row.style.transform)?.[1] ?? '');
/** How far below the top edge the row that says `text` begins. */
const y = (text: string): number => {
  const row = screen.getByText(text).closest<HTMLElement>('[data-testid="chat-row"]');
  if (!row) throw new Error(`no row says ${text}`);
  return startOf(row) - list().scrollTop;
};
/** The text at the top edge of the view, and how far above the edge its row begins. */
function atTop(): { text: string; hidden: number } | undefined {
  const top = list().scrollTop;
  const row = screen
    .getAllByTestId('chat-row')
    .find((el) => startOf(el) <= top && startOf(el) + heightOf(el) > top);
  return row && { text: row.textContent ?? '', hidden: top - startOf(row) };
}
const atTail = (): boolean => list().scrollTop === Math.max(0, extent() - viewHeight);

describe('the rows', () => {
  it('draws what was said as it was said', () => {
    render(<MessageList rows={[{ kind: 'user', text: '<b>two</b>\nlines' }]} />);
    expect(screen.getByTestId('chat-row').textContent).toBe('<b>two</b>\nlines');
  });

  it('draws a reply as markdown', async () => {
    const text = 'Done: **beta** now exports 2.';
    render(<MessageList rows={[{ kind: 'assistant', text }]} />);
    // The text is there before the renderer is.
    expect(screen.getByTestId('chat-row').textContent).toContain('**beta**');
    await waitFor(() => expect(screen.getByText('beta').tagName).toBe('STRONG'));
  });

  it('draws a tool call as one closed row that opens to its input and result', () => {
    render(<MessageList rows={[read]} />);
    const trigger = screen.getByRole('button');
    expect(trigger).toHaveTextContent(/^Read src\/a\.ts$/);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('chat-tool-input').textContent).toBe(
      'file_path: src/a.ts\nlimit: 20',
    );
    expect(screen.getByTestId('chat-tool-result').textContent).toBe('export const a = 1;');
  });

  it('marks a result that is an error, and draws a call that has none yet', () => {
    render(
      <MessageList
        rows={[
          { ...read, result: { text: 'no such file', isError: true } },
          { kind: 'tool', toolUseId: 't2', name: 'Bash', summary: 'ls', input: { command: 'ls' } },
        ]}
      />,
    );
    const results = screen.getAllByTestId('chat-tool-result');
    expect(results).toHaveLength(1);
    expect(results[0]).toHaveAttribute('data-error', 'true');
  });

  it('says a record was too large', () => {
    render(<MessageList rows={[{ kind: 'skipped' }]} />);
    expect(screen.getByTestId('chat-row')).toHaveTextContent('A record too large to show');
  });

  it('mounts only the rows near the view', () => {
    render(<MessageList rows={users(5000)} />);
    expect(screen.getAllByTestId('chat-row').length).toBeLessThan(40);
  });
});

describe('the tail', () => {
  it('is where the list opens, whatever the rows turn out to measure', () => {
    heightOf = (row) => (row.textContent?.endsWith('7') ? 400 : 20);
    render(<MessageList rows={users(200)} />);
    expect(atTail()).toBe(true);
    expect(screen.getByText('message 199')).toBeInTheDocument();
  });

  it('is followed as rows arrive, while the reader is there', () => {
    const { rerender } = render(<MessageList rows={users(50)} />);
    rerender(<MessageList rows={users(51)} />);
    expect(atTail()).toBe(true);
    expect(screen.getByText('message 50')).toBeInTheDocument();
  });

  it('is left alone once the reader scrolled up, and followed again when they come back', () => {
    const { rerender } = render(<MessageList rows={users(50)} />);
    scrollTo(list().scrollTop - 220);
    const place = atTop();
    expect(place).toBeDefined();
    rerender(<MessageList rows={users(60)} />);
    expect(atTop()).toEqual(place);
    expect(atTail()).toBe(false);
    scrollTo(1_000_000);
    rerender(<MessageList rows={users(70)} />);
    expect(atTail()).toBe(true);
  });

  it('stays in view when the view gets shorter: the keyboard, a longer draft', () => {
    render(<MessageList rows={users(50)} />);
    viewHeight = 120;
    resize(list());
    expect(atTail()).toBe(true);
    expect(list().scrollTop).toBe(extent() - 120);
  });

  // An observer is told of a new height before the paint, and what React does later comes after it.
  it('moves the rows below one that grew before the browser paints', () => {
    render(<MessageList rows={users(50)} />);
    const row = screen.getByText('message 47').closest<HTMLElement>('[data-testid="chat-row"]');
    const before = extent();
    heightOf = (el) => (el === row ? 180 : 50);
    // Not in `act`, which would do at once what React put off.
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
    for (const entry of resized) if (entry.el === row) entry.tell();
    expect(extent()).toBe(before + 130);
  });

  it('is followed when a row there grows: a reply that became markdown', () => {
    render(<MessageList rows={users(50)} />);
    const last = screen.getByText('message 49').closest<HTMLElement>('[data-testid="chat-row"]');
    if (!last) throw new Error('no last row');
    const before = extent();
    heightOf = (row) => (row === last ? 180 : 50);
    resize(last);
    expect(extent()).toBe(before + 130);
    expect(atTail()).toBe(true);
  });
});

describe('the reader’s place', () => {
  it('holds while the rows above it measure other than they were guessed', () => {
    heightOf = (row) => 30 + ((row.textContent?.length ?? 0) % 5) * 40;
    render(<MessageList rows={users(500)} />);
    // Up through rows that were never drawn, a view at a time: each is measured as it comes in,
    // and the one at the top edge must not move for it.
    for (let step = 0; step < 12; step++) {
      const target = list().scrollTop - 250;
      scrollTo(target);
      const place = atTop();
      expect(place, `step ${step}`).toBeDefined();
      for (const row of screen.getAllByTestId('chat-row')) resize(row);
      expect(atTop(), `step ${step}`).toEqual(place);
    }
  });

  it('moves by what they scrolled, however tall the rows are that come in above', () => {
    // Rows from 488 on are near enough to the tail to be drawn with it; none before is.
    heightOf = (row) => (Number(row.textContent?.split(' ')[1]) < 488 ? 170 : 50);
    render(<MessageList rows={users(500)} />);
    scrollTo(list().scrollTop - 200);
    const before = y('message 488');
    // One that was never drawn comes into view, taller than it was guessed to be.
    scrollTo(list().scrollTop - 340);
    expect(screen.getByText('message 486')).toBeInTheDocument();
    expect(y('message 488')).toBe(before + 340);
  });

  it('holds when a reply that just came in above it becomes markdown', async () => {
    const reply: ChatRow = { kind: 'assistant', text: 'a **long** reply' };
    const last = users(12, 100);
    heightOf = (row) => (row.querySelector('strong') ? 200 : 50);
    render(<MessageList rows={[...users(100), reply, ...last]} />);
    expect(screen.queryByText(/reply/)).toBeNull();
    // Two scrolls in one frame: the reply is drawn and measured as text by the second.
    scrollTo(list().scrollTop - 330);
    scrollTo(list().scrollTop - 40);
    expect(y('a **long** reply')).toBeGreaterThan(0);
    const before = y('message 100');
    await waitFor(() => expect(screen.getByText('long').tagName).toBe('STRONG'));
    const row = screen.getByText('long').closest('[data-testid="chat-row"]');
    if (row) resize(row);
    expect(y('message 100')).toBe(before);
  });

  it('is what they read, when the row that is cut by the top edge grows: it became markdown', () => {
    render(<MessageList rows={users(500)} />);
    scrollTo(list().scrollTop - 1020);
    const cut = atTop();
    expect(cut?.hidden).toBeGreaterThan(0);
    const row = screen
      .getAllByTestId('chat-row')
      .find((el) => el.textContent === cut?.text) as HTMLElement;
    const below = 50 - (cut?.hidden ?? 0);
    heightOf = (el) => (el === row ? 350 : 50);
    resize(row);
    expect(atTop()?.text).toBe(cut?.text);
    // Its end, where the next row begins, is where it was.
    expect(350 - (atTop()?.hidden ?? 0)).toBe(below);
  });

  it('is the tool row that was just opened, not the tail it was opened at', () => {
    heightOf = (row) => (row.querySelector('[data-state="open"]') ? 260 : 24);
    render(<MessageList rows={[...users(40), read, ...users(2, 40)]} />);
    expect(atTail()).toBe(true);
    const row = screen
      .getAllByTestId('chat-row')
      .find((el) => el.querySelector('[data-state]')) as HTMLElement;
    const top = list().scrollTop;
    fireEvent.click(screen.getByRole('button'));
    resize(row);
    expect(list().scrollTop).toBe(top);
    // Closed again, the end of the list is back in view, and is followed again.
    fireEvent.click(screen.getByRole('button'));
    resize(row);
    expect(atTail()).toBe(true);
  });

  it('is still the tail when an open tool row there grows without them: its result came', () => {
    heightOf = (row) => {
      if (!row.querySelector('[data-state="open"]'))
        return row.querySelector('[data-state]') ? 24 : 50;
      return row.querySelector('[data-testid="chat-tool-result"]') ? 250 : 80;
    };
    const { result: _, ...asked } = read;
    const { rerender } = render(<MessageList rows={[...users(40), asked]} />);
    fireEvent.click(screen.getByRole('button'));
    const row = screen.getByRole('button').closest('[data-testid="chat-row"]') as HTMLElement;
    resize(row);
    scrollTo(1_000_000);
    expect(atTail()).toBe(true);

    const before = extent();
    rerender(<MessageList rows={[...users(40), read]} />);
    resize(row);
    expect(extent()).toBe(before + 170);
    expect(atTail()).toBe(true);
    rerender(<MessageList rows={[...users(40), read, ...users(3, 40)]} />);
    expect(atTail()).toBe(true);
  });

  it('finds a tool row open that was scrolled away open', () => {
    render(<MessageList rows={[read, ...users(200)]} />);
    scrollTo(0);
    fireEvent.click(screen.getByRole('button'));
    scrollTo(5000);
    expect(screen.queryByRole('button')).toBeNull();
    scrollTo(0);
    expect(screen.getByRole('button')).toHaveAttribute('aria-expanded', 'true');
  });
});
