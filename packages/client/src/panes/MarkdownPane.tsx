// ── Markdown viewer pane ──────────────────────────────────────────────────────
//
// Read-only rendered markdown for a `markdown` tab. Two views over one tab:
//   • document — the file at tab.url rendered (lazy marked+dompurify chunk),
//     with relative .md links navigating IN PLACE (updateTab keeps the path
//     synced/persisted exactly like a web tab's url);
//   • browser — the configured markdownRoots as a click-through tree (server
//     /md-list, roots-confined), shown when the tab has no path or via 📂.
// Editing is the editor tab's job; this pane never writes.

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type { TabMeta } from '@palmux/shared';
import { renderDiagrams, renderMarkdown } from './markdown-render';
import { Icon } from '../ui/icons';
import { useMarkdownFontPx } from '../settings/markdown-font-size';
import { MarkdownFontStepper } from './MarkdownFontStepper';
import { Breadcrumbs } from './Breadcrumbs';
import { useFileWatch } from './file-watch';

interface Listing {
  dir: string | null;
  /** The configured root containing `dir` — breadcrumbs never go above it. */
  root: string | null;
  dirs: string[];
  files: string[];
}

interface MarkdownPaneProps {
  tab: TabMeta;
  /**
   * Follow a relative .md link. A markdown tab moves to it (updateTab{url}); the Read view of a file
   * tab hands it to the host's open instead, since that tab is an editor (see PaneHost).
   */
  onChangePath: (path: string) => void;
  /** Mobile: opens the session drawer. */
  onMenu?: (() => void) | undefined;
  /**
   * The pane is the Read view of a file tab, whose own header carries the path and the size
   * stepper: this one draws none. Hiding a second header in CSS would leave a second bar of
   * controls mounted behind it.
   */
  embedded?: boolean | undefined;
  /** Open a file picked in the header's path menus, as an Explorer click does. */
  onOpenFile?: ((path: string) => void) | undefined;
  /** A path menu is opening: focus this pane first, so the pick lands in it. */
  onFocusPane?: (() => void) | undefined;
  /**
   * The tab is on screen: a path menu left open closes when it is hidden (see Breadcrumbs), and the
   * file is followed on disk only while it is.
   */
  visible?: boolean | undefined;
  /**
   * The server answers ETags (`ready.fileEtags`): the shown document is checked against the file and
   * re-rendered, in place, when it changed.
   */
  fileEtags?: boolean | undefined;
  /**
   * The document's text, for a host that holds it (the unsaved buffer of a file tab). Nothing is
   * fetched or watched then: this text is the document, and a new one is drawn in its place.
   */
  source?: string | undefined;
}

const baseName = (p: string): string => p.split('/').pop() ?? p;

export const MarkdownPane = ({
  tab,
  onChangePath,
  onMenu,
  embedded = false,
  onOpenFile,
  onFocusPane,
  visible = true,
  fileEtags = false,
  source,
}: MarkdownPaneProps) => {
  const path = tab.url;
  const [browsing, setBrowsing] = useState(path === undefined);
  const [browseDir, setBrowseDir] = useState<string | null>(null);
  const [listing, setListing] = useState<Listing | null>(null);
  const [html, setHtml] = useState('');
  const bodyRef = useRef<HTMLDivElement>(null);
  // Prose base size: its own once the device chose one, else the terminal's plus one (as the
  // editor's). All prose uses em units, so setting the base scales headings/code/etc.
  // proportionally.
  const mdFontSize = useMarkdownFontPx();
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [nonce, setNonce] = useState(0); // refresh = re-fetch the same path
  // What the shown document was rendered from: its path, the file's version and its text. The
  // identity is the key: a check whose answer finds another record than the one it started from
  // describes a document that is gone.
  const shownRef = useRef<{ path: string; etag: string; text: string } | null>(null);
  // Read by the load below, which must not re-run when the server's `ready` arrives.
  const fileEtagsRef = useRef(fileEtags);
  fileEtagsRef.current = fileEtags;

  // A path appearing (created-with-path, or navigation) shows the document; a
  // path-less tab only ever browses. Adjusting `browsing` on a path CHANGE during
  // render (not in an effect) avoids the extra render pass — `browsing` is also
  // toggled by the 📂 button, so it can't be pure-derived.
  const prevPath = useRef(path);
  if (prevPath.current !== path) {
    prevPath.current = path;
    setBrowsing(path === undefined);
  }

  const given = source !== undefined;
  useEffect(() => {
    if (source === undefined) return;
    let stale = false;
    void (async () => {
      try {
        const rendered = await renderMarkdown(source, path);
        if (stale) return;
        setHtml(rendered);
        setStatus('ready');
      } catch (err) {
        if (stale) return;
        setError(err instanceof Error ? err.message : String(err));
        setStatus('error');
      }
    })();
    return () => {
      stale = true;
    };
  }, [source, path]);

  // Document view: fetch + render, newest request wins.
  useEffect(() => {
    if (path === undefined || browsing || given) return;
    let stale = false;
    setStatus('loading');
    void (async () => {
      try {
        const res = await fetch(`/md-file?path=${encodeURIComponent(path)}`);
        if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
        const text = await res.text();
        const etag = fileEtagsRef.current ? res.headers.get('etag') : null;
        const rendered = await renderMarkdown(text, path);
        if (stale) return;
        shownRef.current = etag === null ? null : { path, etag, text };
        setHtml(rendered);
        setStatus('ready');
      } catch (err) {
        if (stale) return;
        setError(err instanceof Error ? err.message : String(err));
        setStatus('error');
      }
    })();
    return () => {
      stale = true;
    };
  }, [path, browsing, nonce, given]);

  // Follow the file on disk. A check is a conditional fetch and a 304 changes nothing; a new version
  // is re-rendered into the document that is already on screen, with no loading state, so the
  // reader keeps their place. The text is compared as well: a touched file is a new version of the
  // same document and redraws nothing. An answer to a check from before a hide is dropped. Only the
  // document the tab shows NOW is asked about: in the render where the tab moves to another path the
  // record is still the old one's, until the new path loads.
  useFileWatch(
    fileEtags && visible && !browsing && !given && path !== undefined && status === 'ready',
    async (signal) => {
      const from = shownRef.current;
      if (!from || from.path !== path) return;
      const res = await fetch(`/md-file?path=${encodeURIComponent(from.path)}`, {
        headers: { 'if-none-match': from.etag },
        signal,
      });
      if (signal.aborted || !res.ok) return; // 304 is not ok: unchanged. Anything else changes nothing.
      const etag = res.headers.get('etag');
      const text = await res.text();
      if (signal.aborted || etag === null || etag === from.etag) return;
      const rendered = text === from.text ? null : await renderMarkdown(text, from.path);
      if (signal.aborted || shownRef.current !== from) return;
      shownRef.current = { path: from.path, etag, text };
      if (rendered !== null) setHtml(rendered);
    },
    path,
  );

  // Browser view: list the roots (dir null) or a confined directory.
  useEffect(() => {
    if (!browsing) return;
    let stale = false;
    setStatus('loading');
    void (async () => {
      try {
        const q = browseDir === null ? '' : `?dir=${encodeURIComponent(browseDir)}`;
        const res = await fetch(`/md-list${q}`);
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? `HTTP ${res.status}`);
        }
        const data = (await res.json()) as Listing;
        if (stale) return;
        setListing(data);
        setStatus('ready');
      } catch (err) {
        if (stale) return;
        setError(err instanceof Error ? err.message : String(err));
        setStatus('error');
      }
    })();
    return () => {
      stale = true;
    };
  }, [browsing, browseDir]);

  // Internal .md links (rewritten by the renderer) navigate this same tab —
  // EXCEPT a modified click (ctrl/cmd/shift/middle), which the browser should
  // handle via the link's real /md-file fallback href (open raw in a new tab).
  const onBodyClick = useCallback(
    (e: ReactMouseEvent) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      const link = (e.target as HTMLElement).closest('a[data-md-path]');
      const target = link?.getAttribute('data-md-path');
      if (!target) return;
      e.preventDefault();
      onChangePath(target);
    },
    [onChangePath],
  );

  // Open a browsed file: just change the path — the [path] effect flips OUT of
  // the browser view once it lands, so there is no blank-document flash (and if
  // the round-trip never completes, the browser view stays put, not a blank).
  const openFile = useCallback((file: string) => onChangePath(file), [onChangePath]);

  // Breadcrumbs clamp to the containing root — never render ancestors ABOVE it
  // (those lie outside the confined roots and would only 403). The root itself
  // shows as one crumb; deeper segments follow.
  const crumbs = (() => {
    if (!browsing || !browseDir) return [];
    const root = listing?.root;
    const rootSegs = root ? root.split('/').filter(Boolean).length : 0;
    const all = browseDir.split('/').filter(Boolean);
    return all
      .map((seg, i) => ({ label: seg, path: `/${all.slice(0, i + 1).join('/')}`, depth: i + 1 }))
      .filter((c) => c.depth >= rootSegs); // root crumb + everything below it
  })();

  // Colour fenced code AFTER the html is in the DOM. Deliberately a separate
  // pass rather than part of renderMarkdown: it is async and it loads monaco,
  // so the prose must be readable first and the colour arrive when it arrives.
  // A document with no fenced block loads nothing.
  useEffect(() => {
    const host = bodyRef.current;
    if (!host || !html) return;
    let stale = false;
    void (async () => {
      const { highlightCodeBlocks } = await import('./markdown-code');
      if (stale || !bodyRef.current) return;
      await highlightCodeBlocks(bodyRef.current);
    })();
    return () => {
      stale = true;
    };
  }, [html]);

  // The same for its diagrams, and a document with none loads nothing for them either.
  useEffect(() => {
    const host = bodyRef.current;
    if (!host?.querySelector('code.language-mermaid')) return;
    const ended = new AbortController();
    // A chunk that does not load (a deploy replaced it) leaves the diagrams' source to read.
    renderDiagrams(host, ended.signal).catch(() => undefined);
    return () => ended.abort();
  }, [html]);

  return (
    <div className="pane-frame" data-testid="markdown-pane">
      {!embedded && (
        <div className="pane-header">
          {onMenu && (
            <button
              className="pane-btn"
              aria-label="Menu"
              onPointerDown={(e) => (e.preventDefault(), onMenu())}
            >
              <Icon name="menu" />
            </button>
          )}
          {path !== undefined && !browsing ? (
            <>
              <span className="pane-title">
                <Icon name="book" />
              </span>
              <Breadcrumbs
                path={path}
                onOpenFile={onOpenFile}
                onOpen={onFocusPane}
                visible={visible}
                data-testid="md-breadcrumbs"
              />
            </>
          ) : (
            <>
              <span className="pane-title">
                <Icon name="book" /> {path ? baseName(path) : 'markdown'}
              </span>
              <span className="md-path" title={path ?? ''}>
                {browsing ? (browseDir ?? 'roots') : (path ?? '')}
              </span>
            </>
          )}
          <span className="spacer" />
          {path !== undefined && !browsing && <MarkdownFontStepper />}
          <button
            className="pane-btn"
            title="Browse configured folders"
            data-testid="md-browse"
            onClick={() => {
              setBrowseDir(null);
              setBrowsing(true);
            }}
          >
            <Icon name="folder-open" />
          </button>
          {path !== undefined && !browsing && (
            <button
              className="pane-btn"
              title="Re-read the file"
              data-testid="md-refresh"
              onClick={() => setNonce((n) => n + 1)}
            >
              <Icon name="reload" />
            </button>
          )}
          {path !== undefined && browsing && (
            <button
              className="pane-btn"
              title="Back to the document"
              data-testid="md-back"
              onClick={() => setBrowsing(false)}
            >
              <Icon name="back" />
            </button>
          )}
        </div>
      )}

      {browsing ? (
        <div className="md-browser" data-testid="md-browser">
          <div className="md-crumbs">
            <button
              className="md-crumb"
              data-testid="md-crumb-roots"
              onClick={() => setBrowseDir(null)}
            >
              roots
            </button>
            {crumbs.map((c) => (
              <span key={c.path}>
                {' / '}
                <button className="md-crumb" onClick={() => setBrowseDir(c.path)}>
                  {c.label}
                </button>
              </span>
            ))}
          </div>
          {status === 'error' ? (
            <p className="pane-loading" data-testid="md-error">
              {error}
            </p>
          ) : status === 'loading' ? (
            <p className="pane-loading">Loading…</p>
          ) : (
            <ul className="md-entries" data-testid="md-entries">
              {listing?.dirs.map((d) => (
                <li key={d}>
                  <button className="md-entry dir" onClick={() => setBrowseDir(d)}>
                    <Icon name="folder" size={14} /> {listing.dir === null ? d : baseName(d)}
                  </button>
                </li>
              ))}
              {listing?.files.map((f) => (
                <li key={f}>
                  <button className="md-entry file" onClick={() => openFile(f)}>
                    <Icon name="file" size={14} /> {baseName(f)}
                  </button>
                </li>
              ))}
              {listing && listing.dirs.length === 0 && listing.files.length === 0 && (
                <li className="pane-loading">nothing here</li>
              )}
            </ul>
          )}
        </div>
      ) : status === 'error' ? (
        <p className="pane-loading" data-testid="md-error">
          {error}
        </p>
      ) : status === 'loading' ? (
        <p className="pane-loading">Loading…</p>
      ) : (
        // The scroller spans the pane, so its scrollbar sits on the pane's edge; the reading
        // column (.md-body) keeps its max-width inside it.
        <div className="md-scroll" data-testid="md-scroll">
          <div
            ref={bodyRef}
            className="md-body"
            data-testid="md-body"
            style={{ fontSize: mdFontSize }}
            onClick={onBodyClick}
            // Rendered through marked → DOMPurify → link rewriting (markdown-render.ts),
            // then coloured in place by Monaco's tokenizer (markdown-code.ts).
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </div>
      )}
    </div>
  );
};
