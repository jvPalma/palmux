// ── The path of an open file, as a navigator ──────────────────────────────────
//
// One crumb per segment of the file's path, the file last and bold. A crumb is a button that opens
// a kit DropdownMenu listing its folder (the file's crumb lists its siblings), the way VS Code's
// breadcrumbs do: choosing a folder keeps the menu open and lists THAT folder, a "back" item at the
// top goes up, and choosing a file opens it like an Explorer click (the host's `onOpenFile`).
// The listing is the Explorer's own request (`files-api.ts`), so one change reaches both. On a touch
// screen a crumb opens on a completed tap, so a swipe that starts on one scrolls the bar instead.
//
// The crumbs come from the file's `fileIdentity`, the one App matches tabs by: `/work/./a.md` is the
// crumbs `work` and `a.md`. A path with a `..` segment gets none and is drawn as it is: after a
// symlink, `link/..` is not the folder `link` sits in, and collapsed it would name another file while
// `/files/list`, which resolves `..` by name, listed a folder the file is not in. A listing is accepted
// only when the server reports exactly the
// folder that was asked for. A server that trims a name would answer `report ` with the listing of
// `report`, and a file picked from it would be the wrong file in the wrong folder; the menu shows an
// error row and offers no file instead.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { fileIdentity } from '@palmux/shared';
import { DropdownMenu, type DropdownMenuItemSpec } from '../ui/DropdownMenu';
import { Icon } from '../ui/icons';
import { entryIconUrl, iconIndex, loadIconIndex, type IconIndex } from './file-icons';
import { fetchDirListing, type FileEntry } from './files-api';
import { normalizePin } from './explorer-pins';
import { pressMove } from './press';
import './breadcrumbs.css';

/** One segment of a path. `dir` is the folder its menu opens on. */
export interface Crumb {
  label: string;
  dir: string;
  /** The last crumb: the file itself, whose menu lists the folder it sits in. */
  file: boolean;
}

const parentOf = (dir: string): string => dir.slice(0, dir.lastIndexOf('/')) || '/';
const nameOf = (dir: string): string => (dir === '/' ? '/' : dir.slice(dir.lastIndexOf('/') + 1));
const joinPath = (dir: string, name: string): string =>
  dir === '/' ? `/${name}` : `${dir}/${name}`;

/**
 * The crumbs of an absolute file path, from its `fileIdentity`. A path that is not absolute, names
 * the root or holds a `..` segment has none: the caller draws it as it is.
 */
export function crumbsOf(path: string): Crumb[] {
  const canonical = fileIdentity(path);
  if (canonical === '' || canonical === '/' || canonical.split('/').includes('..')) return [];
  const names = canonical.slice(1).split('/');
  return names.map((label, i) => {
    const file = i === names.length - 1;
    return {
      label,
      dir: file ? parentOf(canonical) : `/${names.slice(0, i + 1).join('/')}`,
      file,
    };
  });
}

type View =
  | { dir: string; status: 'loading' }
  | { dir: string; status: 'ready'; entries: FileEntry[] }
  | { dir: string; status: 'error'; message: string };

const noop = (): void => {};

/** A pointer handler that answers a touch and leaves every other pointer to Radix. */
const touchOnly =
  (handler: (e: ReactPointerEvent) => void) =>
  (e: ReactPointerEvent): void => {
    if (e.pointerType === 'touch') handler(e);
  };

const statusRow = (label: string): DropdownMenuItemSpec => ({
  id: 'status',
  label,
  disabled: true,
  onSelect: noop,
});

export interface BreadcrumbsProps {
  /** The file's absolute path. */
  path: string;
  /**
   * Open a file picked in a menu. Without it the crumbs are plain text: a host that cannot open
   * files has nothing for a menu to do.
   */
  onOpenFile?: ((path: string) => void) | undefined;
  /**
   * A menu is opening: the host focuses this pane first, so the file goes to the pane the user is
   * in and not to the one that was focused before. A Radix trigger swallows the pointerdown the
   * pane's own mousedown handler would have heard.
   */
  onOpen?: (() => void) | undefined;
  /**
   * The pane is on screen. Panes stay mounted when another tab is shown, and the menu is portalled
   * to the body, outside the pane: hidden with a menu open, the menu stayed over the tab now shown
   * and kept the keyboard.
   */
  visible?: boolean | undefined;
  'data-testid'?: string | undefined;
}

export const Breadcrumbs = ({
  path,
  onOpenFile,
  onOpen,
  visible = true,
  'data-testid': testid = 'breadcrumbs',
}: BreadcrumbsProps) => {
  const crumbs = crumbsOf(path);
  const [openAt, setOpenAt] = useState<number | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [icons, setIcons] = useState<IconIndex | null>(iconIndex);
  // Only the newest listing may land: a slow answer for a folder the user already left is dropped.
  const latest = useRef(0);
  const bar = useRef<HTMLElement | null>(null);

  const list = useCallback((dir: string) => {
    const mine = ++latest.current;
    setView({ dir, status: 'loading' });
    fetchDirListing(dir).then(
      (listing) => {
        if (mine !== latest.current) return;
        setView(
          listing.path === dir
            ? { dir, status: 'ready', entries: listing.entries }
            : {
                dir,
                status: 'error',
                message: `the server listed a different path: ${listing.path}`,
              },
        );
      },
      (error: unknown) => {
        if (mine !== latest.current) return;
        setView({
          dir,
          status: 'error',
          message: error instanceof Error ? error.message : 'could not list this folder',
        });
      },
    );
  }, []);

  const close = useCallback(() => {
    latest.current += 1;
    setOpenAt(null);
  }, []);

  // A new file under this pane (a relative link followed in Read) leaves no menu open on the old one.
  useEffect(close, [path, close]);
  // Nor does hiding the pane, and the close drops a listing still in flight, so it cannot land later.
  useEffect(() => {
    if (!visible) close();
  }, [visible, close]);

  // The file is the crumb that matters and it is last: show the end of a path too long for the bar.
  // The bar also measures 0 while its tab is hidden (panes stay mounted), so it scrolls again when
  // it first gets a width.
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el) return;
    const toEnd = (): void => {
      el.scrollLeft = el.scrollWidth;
    };
    toEnd();
    if (typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const watch = new ResizeObserver(() => {
      // A narrower bar keeps its offset, which would push the file out of view when "saved" appears.
      const atEnd = el.scrollLeft + width >= el.scrollWidth - 1;
      if (el.clientWidth > 0 && (width === 0 || atEnd)) toEnd();
      width = el.clientWidth;
    });
    watch.observe(el);
    return () => watch.disconnect();
  }, [path]);

  const openMenu = (crumb: Crumb): void => {
    onOpen?.();
    if (icons === null) void loadIconIndex().then(setIcons);
    setOpenAt(crumbs.indexOf(crumb));
    list(crumb.dir);
  };

  const glyph = (name: string, dir: boolean): ReactNode => {
    const url = entryIconUrl(icons, name, dir);
    return url ? (
      <img className="bc-glyph" src={url} alt="" loading="lazy" />
    ) : (
      <Icon name={dir ? 'folder' : 'file'} size={14} />
    );
  };

  const itemsFor = (crumb: Crumb, current: View | null): DropdownMenuItemSpec[] => {
    // The first frame after a crumb opens has no view yet.
    const shown: View = current ?? { dir: crumb.dir, status: 'loading' };
    const items: DropdownMenuItemSpec[] = [];
    if (shown.dir !== '/') {
      const up = parentOf(shown.dir);
      items.push({
        id: 'up',
        label: nameOf(up),
        icon: <Icon name="chevron-left" size={14} />,
        keepOpen: true,
        onSelect: () => list(up),
      });
    }
    if (shown.status === 'loading') return [...items, statusRow('Loading…')];
    if (shown.status === 'error') return [...items, statusRow(shown.message)];
    if (shown.entries.length === 0) return [...items, statusRow('Empty folder')];
    // Every entry, as the Explorer lists a folder: a capped menu left the rest unreachable.
    for (const entry of shown.entries) {
      const full = joinPath(shown.dir, entry.name);
      items.push(
        entry.dir
          ? {
              id: `d:${entry.name}`,
              label: entry.name,
              icon: glyph(entry.name, true),
              keepOpen: true,
              onSelect: () => list(normalizePin(full)),
            }
          : {
              id: `f:${entry.name}`,
              label: entry.name,
              icon: glyph(entry.name, false),
              onSelect: () => onOpenFile?.(full),
            },
      );
    }
    return items;
  };

  if (crumbs.length === 0) {
    return (
      <span className="bc bc-plain" data-testid={testid} title={path}>
        {path}
      </span>
    );
  }

  return (
    <nav className="bc" aria-label="File path" data-testid={testid} title={path} ref={bar}>
      <ol className="bc-list">
        {crumbs.map((crumb, i) => {
          const label = crumb.file ? <b>{crumb.label}</b> : crumb.label;
          const className = `bc-crumb${crumb.file ? ' bc-file' : ''}`;
          const tap = pressMove(() => openMenu(crumb));
          return (
            // Keyed by position: a pick that opens another file keeps the crumb that held focus, so
            // the menu hands focus back to a button that is still there.
            <li className="bc-item" key={i}>
              {i > 0 && (
                <span className="bc-sep" aria-hidden="true">
                  <Icon name="chevron-right" size={12} />
                </span>
              )}
              {onOpenFile === undefined ? (
                <span className={className} aria-current={crumb.file ? 'page' : undefined}>
                  {label}
                </span>
              ) : (
                <DropdownMenu
                  items={openAt === i ? itemsFor(crumb, view) : [statusRow('Loading…')]}
                  testidPrefix="bc-menu"
                  open={openAt === i}
                  onOpenChange={(next) => (next ? openMenu(crumb) : close())}
                >
                  <button
                    type="button"
                    className={className}
                    data-testid={`bc-crumb-${i}`}
                    aria-current={crumb.file ? 'page' : undefined}
                    // On touch a crumb opens on a completed TAP (`pressMove`): the bar scrolls
                    // sideways, and a swipe that starts on a crumb is how a phone brings a long
                    // filename's folders into view. Radix's trigger opens on pointerdown and cancels
                    // it, and its modal menu then stops the pan. Cancelling first would keep Radix out
                    // and the pan with it, so the touch press is stopped in the capture phase: React
                    // never runs its bubble phase, where Radix's handler sits, and the browser's pan,
                    // a default action, is untouched. A bubble-phase window listener does not hear the
                    // press either. A mouse and the keyboard keep Radix's own handling.
                    onPointerDownCapture={touchOnly((e) => {
                      e.stopPropagation();
                      tap.onPointerDown(e);
                    })}
                    onPointerMove={touchOnly(tap.onPointerMove)}
                    onPointerUp={touchOnly(tap.onPointerUp)}
                    onPointerCancel={touchOnly(tap.onPointerCancel)}
                    onPointerLeave={touchOnly(tap.onPointerLeave)}
                  >
                    {label}
                  </button>
                </DropdownMenu>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
};
