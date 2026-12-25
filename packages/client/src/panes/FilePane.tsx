// ── File pane (content) ───────────────────────────────────────────────────────
//
// The file pane's main area: one header carrying the path and the Read / Edit
// segmented control, and the file itself using the whole pane. It composes the
// panes that already exist rather than rendering content of its own — EditorPane
// for Edit, and for Read a markdown file's formatted editor over the same buffer
// (RichMarkdownEditor), with the read-only MarkdownPane until that is there.
//
// BOTH stay mounted, stacked, with the inactive one hidden in CSS: unmounting
// the editor on a toggle would throw away unsaved text, which is the one thing
// a Read/Edit switch must never do.
//
// Read is only offered for a file with a rendered form — .md/.markdown, .html/.htm — so
// the option is DISABLED, not hidden, for anything else; a control that vanishes
// per-file reads as a bug. An HTML file is not rendered by the markdown pane: it is
// drawn in a sandboxed frame (html-preview.ts).
//
// A file a browser can show (image, PDF, audio, video: shared/image-file.ts) has no editor
// at all: the pane IS the viewer and the Read/Edit control would switch nothing. A file the
// editor cannot take (binary, not UTF-8, over the limit) and a viewer that fails get one honest
// panel with a Download that is literal, in place of an empty editor box.

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { viewableKind, type TabMeta } from '@palmux/shared';
import { Button, IconButton, Segmented } from '../ui';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { Icon } from '../ui/icons';
import { downloadLiteral } from '../terminal/download';
import { EditorPane, type EditorConflict, type RichBufferApi } from './EditorPane';
import { MarkdownPane } from './MarkdownPane';
import { MarkdownFontStepper } from './MarkdownFontStepper';
import { Breadcrumbs } from './Breadcrumbs';
import { onGoto, takeGoto, type EditorGoto } from './editor-goto';
import { useFileVersion, useFileWatch, useMediaReload, versionedUrl } from './file-watch';
import { htmlWrapper } from './html-preview';
import type { PdfFailure } from './PdfView';
import './files.css';

// pdf.js is a chunk of its own, fetched the first time a PDF tab is shown. React.lazy keeps a
// rejected import for the life of the page, so one failed fetch (a dropped connection, a deploy that
// replaced the hashed file) failed every PDF opened after it until a reload. A failure therefore
// makes a new lazy, which the next PDF rendered imports afresh. A loaded viewer is never replaced:
// a new component identity would remount every open PDF and reload its document.
const loadPdfView = () =>
  lazy(() =>
    import('./PdfView')
      .then((m) => ({ default: m.PdfView }))
      .catch((error: unknown) => {
        PdfView = loadPdfView();
        throw error;
      }),
  );
let PdfView = loadPdfView();

// The formatted markdown editor is a chunk too, fetched the first time a markdown file is shown in
// Read, with the same second chance after a failure.
const loadRichEditor = () =>
  lazy(() =>
    import('./RichMarkdownEditor')
      .then((m) => ({ default: m.RichMarkdownEditor }))
      .catch((error: unknown) => {
        RichEditor = loadRichEditor();
        throw error;
      }),
  );
let RichEditor = loadRichEditor();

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
  /**
   * The server answers ETags (`ready.fileEtags`). The open file is then followed on disk while this
   * pane is shown: a clean editor, the Read view and every viewer reload when it changes, and a save
   * is held to the version read. Without it nothing is watched and nothing is conditional.
   */
  fileEtags?: boolean | undefined;
  /** Say something short to the user (the Download failing). */
  onToast?: ((message: string) => void) | undefined;
  /** Open a file picked in the header's path menus, as an Explorer click does. */
  onOpenFile?: ((path: string) => void) | undefined;
  /** A path menu is opening: focus this pane first, so the pick lands in it. */
  onFocusPane?: (() => void) | undefined;
}

const NEEDS_NEWER_SERVER = 'this needs a newer palmux server (restart it)';
const COULD_NOT_SHOW = 'could not show this file here';
const EDIT_AS_SOURCE = 'Formatted editing would change this file; edit it as source';
const UNWRITABLE = 'markdown cannot hold this edit; undo it or edit the file as source';
const discardUnwritable = (path: string): string =>
  `${path}\n\nMarkdown cannot hold an edit made in this view, so that edit and what was typed after it are not in the file. Discard them and edit the source?`;
const PDF_FAILURE_TEXT: Record<PdfFailure, string> = {
  'not-found': 'File not found',
  password: 'this PDF is password protected',
  failed: COULD_NOT_SHOW,
};

const READABLE_EXT = new Set(['md', 'markdown', 'html', 'htm']);

const isReadable = (path: string): boolean => {
  const dot = path.lastIndexOf('.');
  return dot > 0 && READABLE_EXT.has(path.slice(dot + 1).toLowerCase());
};

const isHtml = (path: string): boolean => /\.html?$/i.test(path);

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

const NOOP_PATH = (): void => {};

/**
 * The Read view of an HTML file: its text, read through `/file` so that the editor's size and text
 * limits hold here too, drawn by the two-frame wrapper. It is read only while on screen. With ETags
 * the file is followed, as the markdown view follows its own; without them it is read again each
 * time the view comes on screen, which is how a save made in Edit shows up.
 */
const HtmlRead = ({
  path,
  reading,
  visible,
  fileEtags,
}: {
  path: string;
  /** Read is the view chosen, on screen or not. */
  reading: boolean;
  visible: boolean;
  fileEtags: boolean;
}) => {
  // `n` counts the texts drawn and keys the frame: a new `srcdoc` on a loaded frame can add a
  // history entry, which a web pane's Back would then walk.
  const [drawn, setDrawn] = useState<{ n: number; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const etag = useRef<string | null>(null);

  const read = useCallback(
    async (signal: AbortSignal) => {
      let res: Response;
      try {
        res = await fetch(`/file?path=${encodeURIComponent(path)}`, {
          signal,
          ...(etag.current === null ? {} : { headers: { 'if-none-match': etag.current } }),
        });
      } catch {
        // Said here, because the watch drops what a check throws.
        if (!signal.aborted) setError('could not read the file');
        return;
      }
      if (signal.aborted || res.status === 304) return;
      const body = (await res.json().catch(() => null)) as {
        text?: unknown;
        etag?: string;
        error?: string;
      } | null;
      if (signal.aborted) return;
      const text = body?.text;
      if (!res.ok || typeof text !== 'string') {
        setError(body?.error ?? `HTTP ${res.status}`);
        return;
      }
      etag.current = body?.etag ?? res.headers.get('etag');
      setDrawn((last) => (last?.text === text ? last : { n: (last?.n ?? 0) + 1, text }));
    },
    [path],
  );

  useFileWatch(visible && fileEtags, read, path);
  useEffect(() => {
    if (!visible || fileEtags) return;
    const abort = new AbortController();
    void read(abort.signal);
    return () => abort.abort();
  }, [visible, fileEtags, read]);

  const wrapper = useMemo(() => (drawn === null ? null : htmlWrapper(drawn.text)), [drawn]);
  // No frame behind the source: a page that navigated away has only the browser's own page to show,
  // and the frame Read comes back with starts from the file.
  if (!reading) return null;
  // A later read that fails leaves the report on screen: a failed check is not a failed file.
  if (drawn === null || wrapper === null) {
    return error === null ? (
      <div className="pane-loading">loading…</div>
    ) : (
      <div className="pane-loading" role="alert" data-testid="html-preview-error">
        {error}
      </div>
    );
  }
  return (
    <iframe
      key={drawn.n}
      className="pane-iframe"
      sandbox="allow-scripts"
      srcDoc={wrapper}
      title={baseName(path)}
      data-testid="html-preview"
    />
  );
};

/**
 * The Read view of a markdown file: the formatted editor over the tab's buffer. Until it is there (its
 * chunk, or the buffer, still loading), and if it cannot be, the read-only viewer shows the file.
 */
const MarkdownRead = ({
  path,
  tabId,
  api,
  visible,
  focused,
  fileEtags,
  onOpenFile,
  onKeeps,
}: {
  path: string;
  tabId: string;
  /** The buffer, once the source editor holds the text. */
  api: RichBufferApi | null;
  visible: boolean;
  focused: boolean;
  fileEtags: boolean;
  onOpenFile: (path: string) => void;
  onKeeps: (keeps: boolean) => void;
}) => {
  // PaneHost mounts every restored tab: one nobody looked at must not fetch the editor.
  const [seen, setSeen] = useState(visible);
  if (visible && !seen) setSeen(true);
  const [state, setState] = useState<'waiting' | 'ready' | 'failed'>('waiting');
  const onAnswer = useCallback(
    (keeps: boolean) => {
      setState('ready');
      onKeeps(keeps);
    },
    [onKeeps],
  );
  const onError = useCallback(() => setState('failed'), []);
  const tab = useMemo<TabMeta>(() => ({ id: path, kind: 'markdown', url: path }), [path]);
  return (
    <>
      {state !== 'ready' && (
        <MarkdownPane
          tab={tab}
          onChangePath={onOpenFile}
          embedded
          visible={visible}
          fileEtags={fileEtags}
        />
      )}
      {api !== null && seen && state !== 'failed' && (
        <ErrorBoundary label="Formatted view" onError={onError}>
          <Suspense fallback={null}>
            <RichEditor
              api={api}
              path={path}
              tabId={tabId}
              visible={visible}
              focused={focused}
              onOpenFile={onOpenFile}
              onKeeps={onAnswer}
            />
          </Suspense>
        </ErrorBoundary>
      )}
    </>
  );
};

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
  fileEtags = false,
  shown = true,
  onToast,
  onOpenFile,
  onFocusPane,
}: FilePaneProps) => {
  const [dirty, setDirty] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Why this PATH cannot be shown, kept with the path it was reported for so a new path starts clean.
  // A viewer's failure also keeps the version it was given (`useFileVersion`'s), because a file caught
  // half written is shown once a new version is on disk.
  const [failure, setFailure] = useState<{
    path: string;
    reason: string;
    version?: string | null;
  } | null>(null);
  const [downloading, setDownloading] = useState(false);
  // The editor's buffer and the file on disk both changed, or a save found the file changed: the
  // two ways out, which the header offers.
  const [conflict, setConflict] = useState<EditorConflict | null>(null);
  // The formatted view has an edit its file cannot hold. Said beside the conflict or the save error,
  // since each has a way out of its own.
  const [unwritable, setUnwritable] = useState(false);
  // The editor's buffer, and what the formatted view said of its text: whether it can be edited there.
  // Both are kept with their path, because a tab moves from one file to another.
  const [buffer, setBuffer] = useState<{ path: string; api: RichBufferApi } | null>(null);
  const [formatted, setFormatted] = useState<{ path: string; keeps: boolean } | null>(null);
  // A file that cannot be edited formatted opens in Edit, once, and only if nobody chose a view yet.
  const [sourceFirst, setSourceFirst] = useState<string | null>(null);
  if (sourceFirst !== null && sourceFirst !== path) setSourceFirst(null);
  const chosenRef = useRef<string | null>(null);
  // The path the tab was first shown with: nothing loads for a viewer before that, and a path that
  // replaces this one while the tab is hidden waits for its own first showing.
  const [shownFor, setShownFor] = useState<string | null>(shown ? path : null);
  if (shown && shownFor !== path) setShownFor(path);
  // A failure belongs to its path. Kept past a change, a preview tab that went A → B → A showed A's
  // old panel and never asked again (the file may be fixed, the password known by now).
  if (failure !== null && failure.path !== path) setFailure(null);
  // Where `palmux open file:line` put the cursor of this tab's editor.
  const [goTo, setGoTo] = useState<{ path: string; at: EditorGoto } | null>(null);
  if (goTo !== null && goTo.path !== path) setGoTo(null);
  const loads = shownFor === path;
  const readable = isReadable(path);
  const html = isHtml(path);
  // A file with a viewer has no editor and no rendered text form: the pane IS the viewer,
  // and the Read/Edit control would be a switch that switches nothing.
  const kind = viewableKind(path);
  const viewer = kind !== null;
  // An image keeps /file-image, which every server has; the rest need /file-raw.
  const needsNewerServer = viewer && kind !== 'image' && !fileViewers;
  const name = baseName(path);
  const rawUrl = `/file-raw?path=${encodeURIComponent(path)}`;
  const imageUrl = `/file-image?path=${encodeURIComponent(path)}`;
  // A viewer cannot read the version its own load saw, so it loads the version a HEAD named, with that
  // version in its url: what is drawn is what the later checks compare against, and a new version
  // loads again. Without the capability there is nothing to wait for. The checks go on behind the
  // panel, so a viewer that failed on a file caught half written shows the finished file.
  const version = useFileVersion(
    kind === 'image' ? imageUrl : rawUrl,
    fileEtags && viewer && !needsNewerServer && loads && shown,
  );
  const viewVersion = fileEtags ? version : null;
  const viewReady = viewVersion !== undefined;
  const media = useMediaReload(rawUrl, viewVersion);
  // The version the viewer holds, which is the one a failure belongs to: a clip keeps an older one
  // while it plays, the others are given each version as it is known.
  const heldVersionRef = useRef<string | null | undefined>(viewVersion);
  heldVersionRef.current = kind === 'audio' || kind === 'video' ? media.version : viewVersion;
  // The version that failed keeps its panel; another one is a new file to show.
  if (
    failure?.path === path &&
    failure.version !== undefined &&
    viewVersion !== undefined &&
    viewVersion !== failure.version
  ) {
    setFailure(null);
  }
  const reason = needsNewerServer
    ? NEEDS_NEWER_SERVER
    : failure?.path === path
      ? failure.reason
      : null;
  const editing = !viewer && reason === null;
  // A non-markdown file has no rendered form, so Read cannot be honoured even
  // if the host asks for it.
  const active: FileMode = readable && !viewer && sourceFirst !== path ? mode : 'edit';
  const rich = formatted?.path === path ? formatted : null;

  const onUnreadable = useCallback((why: string) => setFailure({ path, reason: why }), [path]);
  const onPdfError = useCallback(
    (why: PdfFailure) =>
      setFailure({ path, reason: PDF_FAILURE_TEXT[why], version: heldVersionRef.current ?? null }),
    [path],
  );
  const onMediaError = useCallback(
    () => setFailure({ path, reason: COULD_NOT_SHOW, version: heldVersionRef.current ?? null }),
    [path],
  );
  const onPdfChunkError = useCallback(() => onPdfError('failed'), [onPdfError]);
  const download = useCallback(async () => {
    setDownloading(true);
    try {
      const error = await downloadLiteral(path);
      if (error) onToast?.(error);
    } catch {
      onToast?.('Download failed');
    } finally {
      // A Download left disabled is a dead end: the panel offers nothing else.
      setDownloading(false);
    }
  }, [path, onToast]);
  const downloadNow = useCallback(() => void download(), [download]);

  const onApi = useCallback(
    (api: RichBufferApi | null) => setBuffer(api === null ? null : { path, api }),
    [path],
  );
  const answeredRef = useRef<string | null>(null);
  // A tab that comes back to a file asks again: it can have been corrected meanwhile. In a layout
  // effect's cleanup, which runs before the formatted view answers in a layout effect of its own.
  useLayoutEffect(
    () => () => {
      answeredRef.current = null;
    },
    [path],
  );
  const onKeeps = useCallback(
    (keeps: boolean) => {
      const first = answeredRef.current !== path;
      answeredRef.current = path;
      setFormatted({ path, keeps });
      if (first && !keeps && chosenRef.current !== path) setSourceFirst(path);
    },
    [path],
  );
  const api = buffer?.path === path ? buffer.api : null;
  /** False when the view stays as it is, for an edit that Edit could not show. */
  const chooseMode = useCallback(
    (next: FileMode): boolean => {
      // Edit shows the buffer, which such an edit is not in, and the first key there would end it. The
      // owner decides, and only about a file on screen.
      if (next === 'edit' && api !== null && !api.land()) {
        if (!shown || !window.confirm(discardUnwritable(path))) return false;
        api.discardEdit();
      }
      chosenRef.current = path;
      setSourceFirst(null);
      onMode(next);
      return true;
    },
    [path, onMode, api, shown],
  );

  // `palmux open file:line`. A viewer and the panel have no line to go to, and a hidden tab may refuse.
  // The position is dropped then: left behind, it would move the next editor of this path.
  const goToRef = useRef<(at: EditorGoto) => void>(() => {});
  goToRef.current = (at) => {
    if (editing && chooseMode('edit')) setGoTo({ path, at });
  };
  // One tab takes it, though several can hold the file: one on screen, else the first in the strip.
  // The command selects a tab in the update it asks in, so `shown` is known in the render that follows
  // and not before; and layout effects of every tab run ahead of their other effects.
  const [asked, hearGoto] = useReducer((count: number) => count + 1, 0);
  useEffect(() => onGoto(path, hearGoto), [path]);
  const takenRef = useRef<EditorGoto | undefined>(undefined);
  useLayoutEffect(() => {
    if (shown) takenRef.current = takeGoto(path);
  }, [asked, path, shown]);
  useEffect(() => {
    const at = takenRef.current ?? takeGoto(path);
    takenRef.current = undefined;
    if (at !== undefined) goToRef.current(at);
  }, [asked, path, shown]);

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
          visible={shown}
          data-testid="file-pane-path"
        />
        {/* Both views edit the one buffer, and autosave stops in a conflict: the way out is offered
            in both. */}
        {editing && conflict && (
          <>
            <span
              className="fp-state"
              data-tone="error"
              data-testid="file-pane-conflict"
              role="alert"
              title={saveError ?? undefined}
            >
              <Icon name="warning" size={12} /> {saveError ?? 'Changed on disk'}
            </span>
            <Button
              size="sm"
              disabled={conflict.pending}
              onClick={conflict.reload}
              data-testid="file-pane-conflict-reload"
            >
              Reload
            </Button>
            <Button
              size="sm"
              disabled={conflict.pending}
              onClick={conflict.overwrite}
              data-testid="file-pane-conflict-overwrite"
            >
              Overwrite
            </Button>
          </>
        )}
        {(active === 'edit' || rich !== null) && editing && !conflict && (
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
        {active === 'read' && editing && !html && <MarkdownFontStepper />}
        {editing && (
          <Segmented
            label="File view"
            value={active}
            onValueChange={chooseMode}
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

      {/* The header's second line. Beside the path and the controls a phone would show the first words
          of these, or none while a conflict has its two buttons there. */}
      {editing && unwritable && (
        <p className="rich-md-note" data-tone="error" data-testid="file-pane-refusal" role="alert">
          <Icon name="warning" size={12} /> {UNWRITABLE}
        </p>
      )}
      {editing && rich?.keeps === false && (
        <p className="rich-md-note" data-testid="file-pane-note">
          {EDIT_AS_SOURCE}
        </p>
      )}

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
                onClick={downloadNow}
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
              src={viewReady ? versionedUrl(imageUrl, viewVersion) : undefined}
              alt={name}
              onError={onMediaError}
            />
          </div>
        ) : kind === 'pdf' ? (
          <div className="fp-view" data-testid="file-pane-pdf">
            {/* A chunk that fails to load (a deploy replaced it, the network dropped) is thrown
                during render. Caught here it is this file's panel; caught by the boundary around
                every pane, it took the editors beside it, unsaved text and all. */}
            {loads && viewReady && (
              <ErrorBoundary key={path} label="PDF viewer" onError={onPdfChunkError}>
                <Suspense fallback={<div className="pane-loading">loading viewer…</div>}>
                  <PdfView
                    path={path}
                    version={viewVersion}
                    onError={onPdfError}
                    onDownload={downloadNow}
                  />
                </Suspense>
              </ErrorBoundary>
            )}
          </div>
        ) : kind === 'audio' ? (
          <div className="fp-view" data-testid="file-pane-audio">
            <audio
              key={path}
              ref={media.ref}
              className="fp-audio"
              controls
              preload="metadata"
              src={loads ? media.src : undefined}
              onLoadedMetadata={media.onLoadedMetadata}
              onError={onMediaError}
            />
          </div>
        ) : kind === 'video' ? (
          <div className="fp-view" data-testid="file-pane-video">
            <video
              key={path}
              ref={media.ref}
              className="fp-video"
              controls
              playsInline
              preload="metadata"
              src={loads ? media.src : undefined}
              onLoadedMetadata={media.onLoadedMetadata}
              onError={onMediaError}
            />
          </div>
        ) : (
          <>
            {readable && (
              <div className="fp-view" data-active={active === 'read'} data-testid="file-pane-read">
                {html ? (
                  <HtmlRead
                    key={path}
                    path={path}
                    reading={active === 'read'}
                    visible={shown && active === 'read'}
                    fileEtags={fileEtags}
                  />
                ) : (
                  <MarkdownRead
                    key={path}
                    path={path}
                    tabId={tabId ?? path}
                    api={api}
                    visible={shown && active === 'read'}
                    focused={focused && active === 'read'}
                    fileEtags={fileEtags}
                    onOpenFile={onChangePath ?? NOOP_PATH}
                    onKeeps={onKeeps}
                  />
                )}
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
                watching={shown}
                fileEtags={fileEtags}
                onConflict={setConflict}
                onUnwritable={setUnwritable}
                onApi={onApi}
                goTo={goTo?.path === path ? goTo.at : null}
              />
            </div>
          </>
        )}
      </div>
    </div>
  );
};
