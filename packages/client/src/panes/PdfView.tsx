// ── PDF viewer ─────────────────────────────────────────────────────────────────
//
// A PDF file tab's body: pdf.js drawing each page onto a canvas, fitted to the pane's width.
// There is no text layer, annotation layer, form layer or search in this version: the point is
// to read the document, and what it costs is a lazy chunk a terminal-only session never fetches.
//
// FilePane mounts this only once its tab has been SHOWN, so a restored tab behind the terminal
// costs no pdf.js, no worker and no request. This module then loads the document by URL and
// lets pdf.js ask `/file-raw` for byte ranges: a 78 MB manual draws its first page without
// downloading the rest (`disableStream` and `disableAutoFetch`, see the options below).
//
// Pages are placeholders at the right height; only the ones near the viewport hold a canvas, and
// a page that scrolls far away releases it (and any render in flight), so memory follows what is
// on screen and not the length of the document. The canvas is drawn at min(devicePixelRatio, 2),
// and held to the backing-store limits below (lower on a phone), so a very tall page is drawn
// coarser, not blank.
//
// A PDF regenerated while it is open can show pages of both versions until it is opened again,
// which the FilePane's check of the file's version does within seconds (or the reload button):
// pdf.js reads ranges as they are needed and nothing binds them to one version. Accepted by the
// owner; the file is not locked and a range request carries no version.

import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
// The LEGACY build, library and worker alike: the modern library calls `Map.prototype.getOrInsertComputed`
// to draw a page and its worker `Promise.try`, unpolyfilled, so a browser that lacks either (one a
// release or two behind) could not draw an ordinary PDF. The legacy build carries the polyfills; the
// API is the same, and it is still a lazy chunk.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PDFDocumentProxy, PDFPageProxy, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { Button, IconButton, Input } from '../ui';
import { Icon } from '../ui/icons';
import { versionedUrl } from './file-watch';

/** Where pdf.js finds what it loads on demand. The client build copies these (vite-pdfjs-assets.ts). */
const assetUrl = (dir: string): string => new URL(`/pdfjs/${dir}/`, window.location.origin).href;

/** Pages within this many viewport heights of the scroller hold a canvas. */
const NEAR_ROOT_MARGIN = '150% 0px';
const MAX_PIXEL_RATIO = 2;
/**
 * The canvas backing store's limits, pdf.js's own viewer defaults (`maxCanvasPixels` 2^25,
 * `maxCanvasDim` 32767). Past them a browser refuses or blanks the canvas, and a tall page fitted to
 * a wide pane at 2x got there (1200 x 40000). Both sides scale by one factor, so the page keeps its
 * proportions and its CSS box still fits the column.
 */
const MAX_CANVAS_PIXELS = 2 ** 25;
const MAX_CANVAS_DIM = 32767;
/**
 * A phone's browser backs far less canvas, and pdf.js's viewer lowers its pixel limit to 5 MP on
 * Android and iOS. Fitted to a 390px column at 2x, a tall page under the desktop limit still asked
 * for 20 MP (about 77 MiB), which a phone can refuse or draw blank. The device test is pdf.js's own, an iPad that reports
 * a Mac with touch points included, and not the mobile layer's: a touchscreen laptop is a desktop.
 */
const MOBILE_MAX_CANVAS_PIXELS = 5_242_880;
const isMobileBrowser = (): boolean => {
  const { maxTouchPoints, platform, userAgent } = navigator;
  return (
    /Android/.test(userAgent) ||
    /\b(?:iPad|iPhone|iPod)(?=;)/.test(userAgent) ||
    (platform === 'MacIntel' && maxTouchPoints > 1)
  );
};

/** Why a document could not be shown. FilePane owns the wording: this module is a lazy chunk. */
export type PdfFailure = 'not-found' | 'password' | 'failed';

/** pdf.js rejects a missing file with its status before it reads a byte; anything else is generic. */
const failureOf = (e: unknown): PdfFailure => {
  const found = e as { status?: unknown; missing?: unknown } | null;
  return found?.status === 404 || found?.missing === true ? 'not-found' : 'failed';
};

const isCancelled = (e: unknown): boolean =>
  (e as { name?: unknown } | null)?.name === 'RenderingCancelledException';

interface PasswordPrompt {
  wrong: boolean;
  submit: (password: string) => void;
  cancel: () => void;
}

interface PdfPageProps {
  doc: PDFDocumentProxy;
  pageNumber: number;
  rootRef: RefObject<HTMLElement>;
  /** Width the page is fitted to, in CSS px; 0 while the pane is hidden. */
  width: number;
  /** height / width of page 1, used until this page's own size is known. */
  fallbackRatio: number;
  /** A draw of this page ended, drawn or not. */
  onDrawn: (pageNumber: number, drawn: boolean) => void;
  onDownload?: (() => void) | undefined;
}

const PdfPage = ({
  doc,
  pageNumber,
  rootRef,
  width,
  fallbackRatio,
  onDrawn,
  onDownload,
}: PdfPageProps) => {
  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);
  const [ratio, setRatio] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const onDrawnRef = useRef(onDrawn);
  onDrawnRef.current = onDrawn;

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const last = entries[entries.length - 1];
        if (last) setNear(last.isIntersecting);
      },
      { root: rootRef.current, rootMargin: NEAR_ROOT_MARGIN },
    );
    observer.observe(box);
    return () => observer.disconnect();
  }, [rootRef]);

  useEffect(() => {
    if (!near || width <= 0) return;
    let cancelled = false;
    let task: RenderTask | undefined;
    let page: PDFPageProxy | undefined;
    const canvas = canvasRef.current;
    void (async () => {
      try {
        page = await doc.getPage(pageNumber);
        if (cancelled || !canvas) return;
        const base = page.getViewport({ scale: 1 });
        setRatio(base.height / base.width);
        const pixelRatio = Math.min(window.devicePixelRatio || 1, MAX_PIXEL_RATIO);
        const fit = (width / base.width) * pixelRatio;
        const [w, h] = [base.width * fit, base.height * fit];
        const maxPixels = isMobileBrowser() ? MOBILE_MAX_CANVAS_PIXELS : MAX_CANVAS_PIXELS;
        const cap = Math.min(
          1,
          MAX_CANVAS_DIM / w,
          MAX_CANVAS_DIM / h,
          Math.sqrt(maxPixels / (w * h)),
        );
        const viewport = page.getViewport({ scale: fit * cap });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        task = page.render({ canvas, viewport });
        await task.promise;
        if (cancelled) return;
        setFailed(false);
        onDrawnRef.current(pageNumber, true);
      } catch (e) {
        if (cancelled || isCancelled(e)) return;
        setFailed(true);
        onDrawnRef.current(pageNumber, false);
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
      page?.cleanup();
      // A zero-sized canvas is how a browser is told to drop its backing store.
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
  }, [near, width, doc, pageNumber]);

  return (
    <div
      ref={boxRef}
      className="pdf-page"
      data-testid={`pdf-page-${pageNumber}`}
      // The page's own proportions, which only the page knows: a CSS rule cannot hold them.
      style={{ aspectRatio: `1 / ${ratio ?? fallbackRatio}` }}
    >
      <canvas ref={canvasRef} className="pdf-canvas" aria-label={`Page ${pageNumber}`} />
      {failed && (
        <div className="pdf-page-error" role="alert">
          <span>Could not draw this page</span>
          {/* The other pages may be fine, so the document stays; the file itself is a click away. */}
          {onDownload && (
            <Button size="sm" onClick={onDownload} data-testid={`pdf-page-download-${pageNumber}`}>
              Download
            </Button>
          )}
        </div>
      )}
    </div>
  );
};

interface PdfPagesProps {
  doc: PDFDocumentProxy;
  onError: (failure: PdfFailure) => void;
  onDownload?: (() => void) | undefined;
}

const PdfPages = ({ doc, onError, onDownload }: PdfPagesProps) => {
  const rootRef = useRef<HTMLDivElement>(null);
  const columnRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [fallbackRatio, setFallbackRatio] = useState<number | null>(null);
  // The pages whose last draw failed. Once that is every page, nothing of the document can be
  // shown and FilePane's panel says so; a page that draws later leaves the set.
  const failedRef = useRef(new Set<number>());
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onDrawn = useCallback(
    (pageNumber: number, drawn: boolean) => {
      const failed = failedRef.current;
      if (drawn) {
        failed.delete(pageNumber);
        return;
      }
      const before = failed.size;
      failed.add(pageNumber);
      if (failed.size !== before && failed.size === doc.numPages) onErrorRef.current('failed');
    },
    [doc],
  );

  // The column's content box is exactly the width a page is fitted to. A hidden pane measures 0
  // and draws nothing; it draws again when it is shown.
  useEffect(() => {
    const column = columnRef.current;
    if (!column) return;
    const observer = new ResizeObserver((entries) => {
      const last = entries[entries.length - 1];
      if (last) setWidth(Math.floor(last.contentRect.width));
    });
    observer.observe(column);
    return () => observer.disconnect();
  }, [fallbackRatio]);

  useEffect(() => {
    let cancelled = false;
    void doc.getPage(1).then(
      (page) => {
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        setFallbackRatio(base.height / base.width);
      },
      () => {
        if (!cancelled) setFallbackRatio(Math.SQRT2);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [doc]);

  return (
    <div className="pdf-scroll" ref={rootRef} data-testid="pdf-scroll">
      {fallbackRatio !== null && (
        <div className="pdf-pages" ref={columnRef}>
          {Array.from({ length: doc.numPages }, (_, i) => (
            <PdfPage
              key={i + 1}
              doc={doc}
              pageNumber={i + 1}
              rootRef={rootRef}
              width={width}
              fallbackRatio={fallbackRatio}
              onDrawn={onDrawn}
              onDownload={onDownload}
            />
          ))}
        </div>
      )}
    </div>
  );
};

export interface PdfViewProps {
  /** Absolute path of the PDF on the server. */
  path: string;
  /** The document cannot be shown; FilePane puts its "cannot show this file" panel up. */
  onError: (failure: PdfFailure) => void;
  /** Save the file as it is (FilePane's literal Download), offered beside a page that cannot be drawn. */
  onDownload?: (() => void) | undefined;
  /**
   * The file's version (see useFileVersion), null when none is known. It is in the url the document is
   * read from, and a new one loads the document again, as the reload button does.
   */
  version?: string | null | undefined;
}

export const PdfView = ({ path, onError, onDownload, version = null }: PdfViewProps) => {
  // Two PDF tabs can ask for a password at once (two panes, or one behind the shown tab): a fixed
  // id would label one field with the other's prompt.
  const passwordId = useId();
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [prompt, setPrompt] = useState<PasswordPrompt | null>(null);
  const [password, setPassword] = useState('');
  const [reload, setReload] = useState(0);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    let cancelled = false;
    setDoc(null);
    setPrompt(null);
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    const task = pdfjs.getDocument({
      url: new URL(
        versionedUrl(`/file-raw?path=${encodeURIComponent(path)}`, version),
        window.location.origin,
      ).href,
      cMapUrl: assetUrl('cmaps'),
      cMapPacked: true,
      standardFontDataUrl: assetUrl('standard_fonts'),
      wasmUrl: assetUrl('wasm'),
      iccUrl: assetUrl('iccs'),
      // Both, or the file is read whole: with streaming on, pdf.js keeps reading the first request to
      // its end in the background whatever disableAutoFetch says (measured: all 78 MB of a manual
      // arrived to draw page 1). Without streaming it drops that request once the server has
      // answered that it takes ranges, and asks for only the bytes a page needs.
      disableStream: true,
      disableAutoFetch: true,
    });
    task.onPassword = (submit: (password: string) => void, reason: number) => {
      if (cancelled) return;
      setPassword('');
      setPrompt({
        wrong: reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD,
        submit,
        cancel: () => {
          cancelled = true;
          void task.destroy();
          setPrompt(null);
          onErrorRef.current('password');
        },
      });
    };
    task.promise.then(
      (loaded) => {
        if (cancelled) return;
        setPrompt(null);
        setDoc(loaded);
      },
      (e: unknown) => {
        if (!cancelled) onErrorRef.current(failureOf(e));
      },
    );
    return () => {
      cancelled = true;
      void task.destroy();
    };
  }, [path, reload, version]);

  return (
    <div className="pdf-view" data-testid="pdf-view">
      <div className="pdf-bar">
        <span className="pdf-count" data-testid="pdf-count">
          {doc ? `${doc.numPages} ${doc.numPages === 1 ? 'page' : 'pages'}` : 'Loading…'}
        </span>
        <IconButton
          label="Reload PDF"
          size="sm"
          data-testid="pdf-reload"
          onClick={() => setReload((n) => n + 1)}
        >
          <Icon name="reload" size={14} />
        </IconButton>
      </div>
      {prompt && (
        <form
          className="pdf-password"
          data-testid="pdf-password"
          onSubmit={(e) => {
            e.preventDefault();
            if (password) prompt.submit(password);
          }}
        >
          <label className="pdf-password-label" htmlFor={passwordId}>
            {prompt.wrong ? 'Incorrect password' : 'This PDF is password protected'}
          </label>
          {/* No autofocus: the PDF may have been opened from the Explorer or the CLI, and those
              opens leave the keyboard where it was (CLAUDE.md, "A chosen tab takes the keyboard"). */}
          <Input
            id={passwordId}
            type="password"
            autoComplete="off"
            invalid={prompt.wrong}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            data-testid="pdf-password-input"
          />
          <div className="pdf-password-actions">
            <Button variant="primary" type="submit" data-testid="pdf-password-submit">
              Open
            </Button>
            <Button onClick={prompt.cancel} data-testid="pdf-password-cancel">
              Cancel
            </Button>
          </div>
        </form>
      )}
      {doc && (
        <PdfPages key={`${path}#${reload}`} doc={doc} onError={onError} onDownload={onDownload} />
      )}
    </div>
  );
};
