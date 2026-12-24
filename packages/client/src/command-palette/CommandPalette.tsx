import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { initialVimState, vimKey, type VimState } from '../keybindings/vim-input';
import { indexFiles, rankFiles } from './file-rank';
import './palette-files.css';

/** How many files the palette draws for a query. */
const MAX_FILES = 50;
const NO_ITEMS: PaletteItem[] = [];

export interface PaletteItem {
  key: string;
  label: string;
  /** Right-aligned hint, e.g. the action's current keybinding. */
  hint?: string;
  run: () => void;
}

/** What Quick Open has to search: a project's files, or why there are none. */
export type PaletteFiles =
  | {
      status: 'ready';
      /** The project's absolute top. */
      root: string;
      /** Relative to `root`. */
      files: string[];
      /** The server stopped at a limit, so files are missing. */
      truncated: boolean;
    }
  | { status: 'loading' }
  | { status: 'no-project' }
  | { status: 'failed'; error: string };

export type CommandPaletteProps = {
  onClose: () => void;
  /** Modal (vim) editing of the query, per the `vimInputMode` setting. */
  vimMode?: boolean;
} & (
  | { items: PaletteItem[]; files?: undefined; onOpenFile?: undefined }
  /** Quick Open: the palette lists files instead, and hands over the absolute path chosen. */
  | { files: PaletteFiles; onOpenFile: (path: string) => void; items?: undefined }
);

/** What the list says when it has no row to show. */
function emptyText(files: PaletteFiles | undefined): string {
  switch (files?.status) {
    case 'loading':
      return 'Listing files…';
    case 'no-project':
      return 'Add a project in Source Control to search its files';
    case 'failed':
      return files.error;
    default:
      return 'No matches';
  }
}

/** Subsequence fuzzy match: every query char appears in order within the text. */
export function fuzzyMatch(query: string, text: string): boolean {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  let i = 0;
  for (const ch of t) {
    if (i < q.length && ch === q[i]) i++;
    if (i === q.length) return true;
  }
  return q.length === 0;
}

export function CommandPalette({
  items = NO_ITEMS,
  files,
  onOpenFile,
  onClose,
  vimMode = false,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [vim, setVim] = useState<VimState>(() => initialVimState(''));
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // The reducer owns the caret while a key is handled; push it onto the DOM after
  // React has rendered the new text, or the browser would put it back at the end.
  const pendingCaret = useRef<number | null>(null);

  useLayoutEffect(() => {
    const at = pendingCaret.current;
    if (at === null) return;
    pendingCaret.current = null;
    inputRef.current?.setSelectionRange(at, at);
  });

  const commands = useMemo(
    () => (query ? items.filter((it) => fuzzyMatch(query, it.label)) : items),
    [query, items],
  );
  // Two steps, so a keystroke ranks the listing without preparing it again and an arrow key does
  // neither.
  const listing = files?.status === 'ready' ? files : undefined;
  const listed = listing?.files;
  const index = useMemo(() => listed && indexFiles(listed), [listed]);
  const paths = useMemo(() => (index ? rankFiles(index, query, MAX_FILES) : []), [index, query]);
  const filtered: PaletteItem[] = listing
    ? paths.map((path) => {
        const cut = path.lastIndexOf('/');
        return {
          key: path,
          label: path.slice(cut + 1),
          ...(cut > 0 ? { hint: path.slice(0, cut) } : {}),
          run: () => onOpenFile?.(`${listing.root}/${path}`),
        };
      })
    : commands;
  const activeIdx = Math.min(active, Math.max(0, filtered.length - 1));

  /** Choose a row from the keyboard, which may be scrolled out of the list. */
  const moveTo = (to: number) => {
    const next = Math.max(0, Math.min(to, filtered.length - 1));
    setActive(next);
    listRef.current?.children[next]?.scrollIntoView({ block: 'nearest' });
  };

  const run = (item: PaletteItem | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // Escape in normal mode with nothing pending has no vim meaning, so it must
    // fall through and CLOSE the palette — otherwise vim users have no way out
    // except clicking outside.
    const vimClaimsEscape = e.key !== 'Escape' || vim.mode === 'insert' || vim.pending !== '';
    if (vimMode && vimClaimsEscape) {
      const { state, handled } = vimKey(vim, e.key);
      if (handled) {
        // Normal mode swallows bare letters, so they must not reach the input
        // (nor the app-wide keybinding layer above us).
        e.preventDefault();
        e.stopPropagation();
        setVim(state);
        pendingCaret.current = state.caret;
        if (state.text !== query) {
          setQuery(state.text);
          moveTo(0);
        }
        return;
      }
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveTo(activeIdx + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveTo(activeIdx - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      run(filtered[activeIdx]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  return (
    <div className="panel-overlay" onPointerDown={onClose}>
      <div
        className="palette"
        onPointerDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={files ? 'Go to file' : 'Command palette'}
      >
        <div className="palette-input-row">
          <input
            ref={inputRef}
            // eslint-disable-next-line jsx-a11y/no-autofocus
            autoFocus
            className="palette-input"
            placeholder={files ? 'Type a file name…' : 'Type a command…'}
            value={query}
            onChange={(e) => {
              const text = e.target.value;
              setQuery(text);
              moveTo(0);
              // Keep the reducer's view of the text in sync with insert-mode typing.
              setVim((s) => ({ ...s, text, caret: e.target.selectionStart ?? text.length }));
            }}
            onKeyDown={onKeyDown}
            data-testid="palette-input"
          />
          {vimMode && (
            <span className="palette-vim-mode" data-testid="palette-vim-mode">
              {vim.mode === 'normal' ? 'NORMAL' : 'INSERT'}
            </span>
          )}
        </div>
        <ul className="palette-list" ref={listRef}>
          {filtered.map((it, i) => (
            <li
              key={it.key}
              className={`palette-item${files ? ' palette-file' : ''}${i === activeIdx ? ' active' : ''}`}
              title={files ? it.key : undefined}
              data-testid={`palette-item-${it.key}`}
              onPointerEnter={() => setActive(i)}
              onPointerDown={(e) => {
                e.preventDefault();
                run(it);
              }}
            >
              <span>{it.label}</span>
              {it.hint && <span className="palette-hint">{it.hint}</span>}
            </li>
          ))}
          {filtered.length === 0 && (
            <li className="palette-item palette-empty" data-testid="palette-empty">
              {emptyText(files)}
            </li>
          )}
          {listing?.truncated && (
            <li className="palette-item palette-empty" data-testid="palette-truncated">
              The project has more files than palmux lists, so some are missing here
            </li>
          )}
        </ul>
      </div>
    </div>
  );
}
