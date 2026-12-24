// ── The messages of a chat ────────────────────────────────────────────────────
//
// A `VirtualList` of rows whose heights nobody knows until they are drawn. The list is told a guess
// for each and then what it measured, and every such correction moves whatever is below it, so this
// file keeps the view where the reader has it: at the tail, which is followed as rows arrive, or on
// the first row in view, by its number and where it is from the top edge. The review pane does the same
// for its own rows (review/scroll-anchor.ts); rows here are only ever added at the end, so a number
// is enough.
//
// Rows are identified by number: give the list a new `key` when they are replaced (`load`).

import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type UIEvent,
} from 'react';
import { VirtualList } from '../ui';
import { ChatRowItem, isSettled, type ChatRowProps } from './ChatRowItem';
import type { ChatRow } from './useAgentTranscript';

/** A row nobody has measured. Fixed, so that measuring one row never moves the guess of another. */
const GUESS_PX = 48;
/** This close to the end is at the end: an offset can be a fraction short of it. */
const TAIL_PX = 8;
/** Used until the list has measured itself. */
const DEFAULT_LIST_PX = 600;

/** Where the reader is: at the end, or `offset` pixels past the start of a row. */
type Place = 'tail' | { index: number; offset: number };

const scrollerOf = (extent: HTMLElement | null): HTMLElement | null =>
  extent?.parentElement ?? null;

const atEnd = (element: HTMLElement, total: number): boolean =>
  element.scrollTop + element.clientHeight >= total - TAIL_PX;

const placeIn = (offsets: readonly number[], index: number, top: number): Place => ({
  index,
  offset: top - (offsets[index] ?? 0),
});

export const MessageList = ({ rows }: { rows: readonly ChatRow[] }) => {
  const heights = useRef(new Map<number, number>());
  const openTools = useRef(new Set<string>());
  /** Whether each tool call was open when it was last measured. */
  const wasOpen = useRef(new Map<number, boolean>());
  const [revision, setRevision] = useState(0);
  // Where each row begins, and at the end where the last one ends.
  const offsets = useMemo(() => {
    const out = [0];
    for (let i = 0; i < rows.length; i++) {
      out.push((out[i] ?? 0) + (heights.current.get(i) ?? GUESS_PX));
    }
    return out;
    // `revision` says a measured height changed.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [rows.length, revision]);
  const total = offsets[rows.length] ?? 0;

  const extent = useRef<HTMLDivElement>(null);
  const place = useRef<Place>('tail');
  /** The offset this file last set: the `scroll` event it raises is not the reader's. */
  const written = useRef<number | null>(null);

  const latest = useRef({ rows, offsets });
  latest.current = { rows, offsets };
  const onMeasure = useCallback((index: number, height: number, open: boolean) => {
    const known = heights.current.get(index);
    // A hidden row measures nothing, which is not its height.
    if (height <= 0) return;
    const before = wasOpen.current.get(index);
    wasOpen.current.set(index, open);
    if (known !== undefined && Math.abs(known - height) < 0.5) return;
    // The reader opened or closed this row, and is looking at it: following the tail would take it
    // off the screen. The end is followed again once it is back in view. A row that grew on its own,
    // as a call's result does, is no reason to leave it.
    if (latest.current.rows[index]?.kind === 'tool' && before !== undefined && before !== open) {
      const element = scrollerOf(extent.current);
      if (element) place.current = placeIn(latest.current.offsets, index, element.scrollTop);
    }
    heights.current.set(index, height);
    setRevision((n) => n + 1);
  }, []);

  /** Put the view back where the reader has it, in the rows as they are now. */
  const restore = useCallback(() => {
    const element = scrollerOf(extent.current);
    if (!element || element.clientHeight === 0) return;
    const at = place.current;
    const top =
      at === 'tail'
        ? Math.max(0, total - element.clientHeight)
        : (offsets[at.index] ?? 0) + at.offset;
    if (Math.abs(top - element.scrollTop) >= 1) {
      element.scrollTop = top;
      written.current = element.scrollTop;
    }
    if (atEnd(element, total)) place.current = 'tail';
  }, [offsets, total]);

  const onScroll = (e: UIEvent<HTMLDivElement>): void => {
    const element = e.currentTarget;
    if (element.clientHeight === 0) return;
    if (written.current !== null && Math.abs(element.scrollTop - written.current) < 1) return;
    written.current = null;
    if (atEnd(element, total)) {
      place.current = 'tail';
      return;
    }
    // The first row that begins in the view and has its height, or else the one the top edge cuts. A
    // row that only now came in is about to take another, its own for the guess and again when it is
    // a reply that becomes markdown, and what the reader followed is below it.
    const top = element.scrollTop;
    const bottom = top + element.clientHeight;
    const first = offsets.findIndex((offset) => offset >= top);
    let index = Math.max(0, first);
    while (index < rows.length && !(heights.current.has(index) && isSettled(rows[index]))) index++;
    if ((offsets[index] ?? 0) >= bottom) index = offsets.findLastIndex((offset) => offset <= top);
    place.current = placeIn(offsets, index, top);
  };

  const rowHeight = useCallback(
    (index: number) => (offsets[index + 1] ?? 0) - (offsets[index] ?? 0),
    [offsets],
  );
  const rowProps = useMemo<ChatRowProps>(
    () => ({ rows, openTools: openTools.current, onMeasure }),
    [rows, onMeasure],
  );

  return (
    <VirtualList
      className="chat-list"
      rowCount={rows.length}
      rowHeight={rowHeight}
      rowComponent={ChatRowItem}
      rowProps={rowProps}
      defaultHeight={DEFAULT_LIST_PX}
      onScroll={onScroll}
      onResize={restore}
      data-testid="chat-list"
    >
      <Extent extentRef={extent} height={total} onLayout={restore} />
    </VirtualList>
  );
};

interface ExtentProps {
  extentRef: RefObject<HTMLDivElement>;
  height: number;
  onLayout: () => void;
}

/**
 * A box as tall as the rows. react-window sizes its scroller from the average of the rows it has laid
 * out, and the browser cuts an offset short where that ends, so chat.css hides react-window's own
 * spacer and this one alone gives the scroller its height. And a child's layout effect runs before
 * the list's, which then picks the rows to draw from the offset restored here, not the old one.
 */
const Extent = ({ extentRef, height, onLayout }: ExtentProps) => {
  useLayoutEffect(onLayout, [onLayout]);
  return (
    <div
      ref={extentRef}
      aria-hidden="true"
      className="chat-extent"
      data-testid="chat-extent"
      style={{ height }}
    />
  );
};
