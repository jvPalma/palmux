// ── File pane (content) ───────────────────────────────────────────────────────
//
// The file pane's main area: one header carrying the path and the Read / Edit
// segmented control, and the file itself using the whole pane. It composes the
// two panes that already exist rather than rendering content of its own —
// MarkdownPane for Read, EditorPane for Edit.
//
// BOTH stay mounted, stacked, with the inactive one hidden in CSS: unmounting
// the editor on a toggle would throw away unsaved text, which is the one thing
// a Read/Edit switch must never do.
//
// Read is only offered for a file with a rendered form — .md/.markdown — so the
// option is DISABLED, not hidden, for anything else; a control that vanishes
// per-file reads as a bug.
//
// A file a browser can show (image, PDF, audio, video: shared/image-file.ts) has no editor
// at all: the pane IS the viewer and the Read/Edit control would switch nothing. A file the
// editor cannot take (binary, not UTF-8, over the limit) and a viewer that fails get one honest
// panel with a Download that is literal, in place of an empty editor box.

import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { viewableKind, type TabMeta } from '@palmux/shared';
import { Button, IconButton, Segmented } from '../ui';
import { Icon } from '../ui/icons';
import { downloadLiteral } from '../terminal/download';
import { EditorPane } from './EditorPane';
import { MarkdownPane } from './MarkdownPane';
import { MarkdownFontStepper } from './MarkdownFontStepper';
import { Breadcrumbs } from './Breadcrumbs';
import { onGoto, takeGoto } from './editor-goto';
import type { PdfFailure } from './PdfView';
import './files.css';

// pdf.js is a chunk of its own, fetched the first time a PDF tab is shown.
const PdfView = lazy(() => import('./PdfView').then((m) => ({ default: m.PdfView })));

export type FileMode = 'read' | 'edit';

export interface FilePaneProps {
  path: string;
  mode: FileMode;
  onMode: (mode: FileMode) => void;
  /** Follow a relative .md link the Read view resolved; `path` is controlled. */
  onChangePath?: ((path: string) => void) | undefined;
  /**
   * Dismiss the pane. It belongs to the HEADER FLOW, not over it: floated in the
   * top-right corner it sat on top of the Read/Edit control at every width the
   * path was short enough to leave the segments there, and swallowed its clicks.
   */
  onClose?: (() => void) | undefined;
  /**
   * Forward the buffer's dirty state to a host that draws it — the tab strip's
   * ● . FilePane already tracks it for its own header; a host mounting this as a
   * TAB has no other way to know, and an unsaved file whose tab looks identical
   * to a saved one is the close-confirm's whole reason to exist.
   */
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
  /** A save landed, or Ctrl+S on a clean buffer. */
  onSaved?: (() => void) | undefined;
  /**
   * False while the file is mounted but not the focused pane's shown tab. Its editor then leaves
   * Ctrl+S alone: a hidden one answering it would report a save nobody asked for, and a host that
   * previews the tab would pin it.
   */
  focused?: boolean | undefined;
  /** The tab this file is shown in, which a focus request names. */
  tabId?: string | undefined;
  /**
   * The server has `/file-raw` and the literal `/file-download` (`ready.fileViewers`). Without it a
   * PDF, audio or video file says the server needs a restart, and nothing offers a Download.
   */
  fileViewers?: boolean | undefined;
  /**
   * The pane's tab is on screen. A viewer loads nothing before its first time shown: PaneHost
   * mounts every restored tab, and a PDF behind the terminal must cost no request.
   */
  shown?: boolean | undefined;
  /** Say something short to the user (the Download failing). */
  onToast?: ((message: string) => void) | undefined;
  /** Open a file picked in the header's path menus, as an Explorer click does. */
  onOpenFile?: ((path: string) => void) | undefined;
  /** A path menu is opening: focus this pane first, so the pick lands in it. */
  onFocusPane?: (() => void) | undefined;
}

const NEEDS_NEWER_SERVER = 'this needs a newer palmux server (restart it)';
const COULD_NOT_SHOW = 'could not show this file here';
const PDF_FAILURE_TEXT: Record<PdfFailure, string> = {
  'not-found': 'File not found',
  password: 'this PDF is password protected',
  failed: COULD_NOT_SHOW,
};

const READABLE_EXT = new Set(['md', 'markdown']);

const isReadable = (path: string): boolean => {
  const dot = path.lastIndexOf('.');
  return dot > 0 && READABLE_EXT.has(path.slice(dot + 1).toLowerCase());
};

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

const NOOP_PATH = (): void => {};

export const FilePane = ({
  path,
  mode,
  onMode,
  onChangePath,
  onClose,
  onDirtyChange,
  onSaved,
  focused = true,
  tabId,
  fileViewers = false,
  shown = true,
  onToast,
  onOpenFile,
  onFocusPane,
}: FilePaneProps) => {
  const [dirty, setDirty] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Why this PATH cannot be shown, kept with the path it was reported for so a new path starts clean.
  const [failure, setFailure] = useState<{ path: string; reason: string } | null>(null);
  const [downloading, setDownloading] = useState(false);
  // The path the tab was first shown with: nothing loads for a viewer before that, and a path that
  // replaces this one while the tab is hidden waits for its own first showing.
  const [shownFor, setShownFor] = useState<string | null>(shown ? path : null);
  if (shown && shownFor !== path) setShownFor(path);
  const loads = shownFor === path;
  const readable = isReadable(path);
  // A file with a viewer has no editor and no rendered text form: the pane IS the viewer,
  // and the Read/Edit control would be a switch that switches nothing.
  const kind = viewableKind(path);
  const viewer = kind !== null;
  // An image keeps /file-image, which every server has; the rest need /file-raw.
  const needsNewerServer = viewer && kind !== 'image' && !fileViewers;
  const reason = needsNewerServer ? NEEDS_NEWER_SERVER : failure?.path === path ? failure.reason : null;
  const editing = !viewer && reason === null;
  // A non-markdown file has no rendered form, so Read cannot be honoured even
  // if the host asks for it.
  const active: FileMode = readable && !viewer ? mode : 'edit';
  const name = baseName(path);
  const rawUrl = `/file-raw?path=${encodeURIComponent(path)}`;

  // `palmux open file:line` parks a position for an editor. A viewer or the panel has none, so the
  // request is dropped here, for a tab opened just now and for one already open, or a stale
  // position would jump the next editor that takes this path.
  const dropsGoto = viewer || reason !== null;
  useEffect(() => {
    if (!dropsGoto) return;
    takeGoto(path);
    return onGoto(path, () => takeGoto(path));
  }, [path, dropsGoto]);

  const onUnreadable = useCallback((why: string) => setFailure({ path, reason: why }), [path]);
  const onPdfError = useCallback(
    (why: PdfFailure) => setFailure({ path, reason: PDF_FAILURE_TEXT[why] }),
    [path],
  );
  const onMediaError = useCallback(() => setFailure({ path, reason: COULD_NOT_SHOW }), [path]);
  const download = useCallback(async () => {
    setDownloading(true);
    const error = await downloadLiteral(path);
    setDownloading(false);
    if (error) onToast?.(error);
  }, [path, onToast]);

  const tab = useMemo<TabMeta>(() => ({ id: path, kind: 'markdown', url: path }), [path]);

  const onDirty = useCallback(
    (_id: string, next: boolean) => {
      setDirty(next);
      onDirtyChange?.(next);
    },
    [onDirtyChange],
  );

  return (
    <div className="pane-frame fp-frame" data-testid="file-pane">
      <div className="pane-header fp-head">
        <Breadcrumbs
          path={path}
          onOpenFile={onOpenFile}
          onOpen={onFocusPane}
          data-testid="file-pane-path"
        />
        {active === 'edit' && editing && (
          <span
            className="fp-state"
            data-tone={saveError ? 'error' : undefined}
            data-testid="file-pane-save-state"
            title={saveError ?? undefined}
          >
            {saveError ? (
              <>
                <Icon name="warning" size={12} /> {saveError}
              </>
            ) : dirty ? (
              <>
                <Icon name="dot" size={12} /> unsaved
              </>
            ) : (
              <>
                <Icon name="check" size={12} /> saved
              </>
            )}
          </span>
        )}
        {/* The embedded Read view draws no header of its own, so its size control is here. */}
        {active === 'read' && editing && <MarkdownFontStepper />}
        {editing && (
          <Segmented
            label="File view"
            value={active}
            onValueChange={onMode}
            options={[
              { value: 'read', label: 'Read', disabled: !readable },
              { value: 'edit', label: 'Edit' },
            ]}
            data-testid="file-pane-mode"
          />
        )}
        {onClose && (
          <IconButton
            label="Close file"
            size="sm"
            className="fp-close"
            data-testid="file-overlay-close"
            onClick={onClose}
          >
            <Icon name="close" size={14} />
          </IconButton>
        )}
      </div>

      <div className="fp-body">
        {reason !== null ? (
          <div className="fp-panel" data-testid="file-pane-panel" role="alert">
            <Icon name="warning" size={20} />
            <p className="fp-panel-title">palmux cannot show this file</p>
            <p className="fp-panel-reason" data-testid="file-pane-panel-reason">
              {reason}
            </p>
            {fileViewers ? (
              <Button
                variant="primary"
                disabled={downloading}
                onClick={() => void download()}
                data-testid="file-pane-download"
              >
                Download
              </Button>
            ) : (
              // The literal route does not exist on this server, and /download would read the
              // path as a glob (report[1].zip fetches report1.zip): offering it would lie.
              <p className="fp-panel-hint" data-testid="file-pane-download-hint">
                Restart the palmux server to download files from here.
              </p>
            )}
          </div>
        ) : kind === 'image' ? (
          <div className="fp-view" data-testid="file-pane-image">
            <img
              className="fp-image"
              src={`/file-image?path=${encodeURIComponent(path)}`}
              alt={name}
              onError={onMediaError}
            />
          </div>
        ) : kind === 'pdf' ? (
          <div className="fp-view" data-testid="file-pane-pdf">
            {loads && (
              <Suspense fallback={<div className="pane-loading">loading viewer…</div>}>
                <PdfView path={path} onError={onPdfError} />
              </Suspense>
            )}
          </div>
        ) : kind === 'audio' ? (
          <div className="fp-view" data-testid="file-pane-audio">
            <audio
              key={path}
              className="fp-audio"
              controls
              preload="metadata"
              src={loads ? rawUrl : undefined}
              onError={onMediaError}
            />
          </div>
        ) : kind === 'video' ? (
          <div className="fp-view" data-testid="file-pane-video">
            <video
              key={path}
              className="fp-video"
              controls
              playsInline
              preload="metadata"
              src={loads ? rawUrl : undefined}
              onError={onMediaError}
            />
          </div>
        ) : (
          <>
            {readable && (
              <div className="fp-view" data-active={active === 'read'} data-testid="file-pane-read">
                <MarkdownPane tab={tab} onChangePath={onChangePath ?? NOOP_PATH} embedded />
              </div>
            )}
            <div className="fp-view" data-active={active === 'edit'} data-testid="file-pane-edit">
              <EditorPane
                tabId={path}
                focusKey={tabId}
                filePath={path}
                active={focused && active === 'edit'}
                onDirtyChange={onDirty}
                onSaveError={setSaveError}
                onSaved={onSaved}
                onUnreadable={onUnreadable}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
};
