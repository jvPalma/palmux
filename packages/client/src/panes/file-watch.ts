// ── Watching a file that is open ───────────────────────────────────────────────
//
// An open file changes under its tab (an agent edits it, a build rewrites it) and the tab had no way
// to know. There is no watcher and no push channel, for the reason the Source Control status and the
// Explorer poll: an inotify watch per open file is a firehose on a build output. The server gives
// every file a version (an ETag), so a check is one conditional request and an unchanged file costs a
// 304.
//
// The contract is the status store's (scm/status-store.ts), per pane: it runs only while the pane is
// SHOWN and the document is visible, at once when it becomes shown, when the window regains focus or
// visibility and when the pane's own view flips to it, with one request in flight, and then
// `max(2 s, 3 × tookMs)` after each answer, capped at 10 s. Hidden means no timer and no request. A
// check that throws changes nothing: a poll failing is not a file failing. A check belongs to the run
// that sent it: hiding the pane or the document, a change of the file it watches or an unmount aborts
// its signal, which its fetch carries, and a check whose signal is aborted applies nothing, so an answer
// held open across a hide and a show can never overwrite the newer one; the show starts a fresh check.

import { useCallback, useEffect, useRef, useState } from 'react';

/** Never check faster than this, however fast the server answers. */
export const MIN_WATCH_MS = 2000;
/** Never wait longer than this between checks, however slow the server is. */
export const MAX_WATCH_MS = 10_000;

/** How long to wait after a check that took `tookMs`; anything that is not a finite time counts as 0. */
export const nextWatchDelay = (tookMs: number): number => {
  const took = Number.isFinite(tookMs) && tookMs >= 0 ? tookMs : 0;
  return Math.min(MAX_WATCH_MS, Math.max(MIN_WATCH_MS, 3 * took));
};

const documentVisible = (): boolean => document.visibilityState === 'visible';

/**
 * Run `check` while `enabled` and the document is visible: now, on every focus or visibility return,
 * and after each answer. The newest `check` is the one that runs, so a caller needs no stable identity.
 * `source` names what is watched: a new one starts over, as hiding and showing does. `check` is handed
 * the signal of its run and must apply nothing once it is aborted.
 */
export function useFileWatch(
  enabled: boolean,
  check: (signal: AbortSignal) => Promise<void>,
  source = '',
): void {
  const checkRef = useRef(check);
  checkRef.current = check;

  useEffect(() => {
    if (!enabled) return;
    let ended = false;
    // The check that is out, if one is: its own controller, so a hide can abort that one alone.
    let inflight: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const stop = (): void => {
      clearTimeout(timer);
      inflight?.abort();
      inflight = null;
    };
    const run = async (): Promise<void> => {
      clearTimeout(timer);
      if (ended || inflight !== null || !documentVisible()) return;
      const mine = new AbortController();
      inflight = mine;
      const started = Date.now();
      try {
        await checkRef.current(mine.signal);
      } catch {
        /* the next check asks again */
      }
      // Aborted meanwhile: the run that replaced it owns the schedule.
      if (inflight !== mine) return;
      inflight = null;
      if (!documentVisible()) return;
      timer = setTimeout(() => void run(), nextWatchDelay(Date.now() - started));
    };
    const onVisibility = (): void => {
      if (documentVisible()) void run();
      else stop();
    };
    const onFocus = (): void => void run();

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    void run();
    return () => {
      ended = true;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled, source]);
}

/**
 * The version of the file at `url` that a viewer (an image, a PDF, a media element) should draw, which
 * it puts in its url (`&v=`). A viewer cannot read the version its own load saw, so it loads nothing
 * until this knows one: `undefined` until the first check for `url` has answered, then the newest
 * version known. What is drawn is then the version the checks compare against, and a file that changed
 * while the tab was hidden is drawn as it is now. `null` when no version is known (the first check
 * failed, or the server sends none): the viewer loads the plain url, so its own error path still says
 * what is wrong, and a version seen later reloads it once. A HEAD answers without the bytes, and an
 * answer belongs to its url: a pane that moves to another file starts from nothing.
 */
export function useFileVersion(url: string, enabled: boolean): string | null | undefined {
  const latest = useRef<{ url: string; etag: string | null } | null>(null);
  const [known, setKnown] = useState<{ url: string; etag: string | null } | null>(null);

  useFileWatch(
    enabled,
    async (signal) => {
      const held = latest.current?.url === url ? latest.current.etag : undefined;
      let etag = held ?? null;
      try {
        const res = await fetch(url, {
          method: 'HEAD',
          signal,
          ...(held ? { headers: { 'if-none-match': held } } : {}),
        });
        if (signal.aborted) return;
        // A 304 is not ok: unchanged. Anything else that is not a 200 tells nothing new.
        if (res.ok) etag = res.headers.get('etag') ?? etag;
      } catch {
        if (signal.aborted) return;
      }
      if (held !== undefined && etag === held) return;
      latest.current = { url, etag };
      setKnown(latest.current);
    },
    url,
  );

  return known?.url === url ? known.etag : undefined;
}

/**
 * A media element's `src` that follows the file, and the `version` it holds. `version` is
 * `useFileVersion`'s: nothing is loaded while it is `undefined`, and the first one known is the
 * element's first load. A later one reloads the element only while it is PAUSED, because a reload
 * mid-playback drops what the person is listening to; one seen during playback waits for the next
 * pause, or for an error (an element that failed plays nothing). The position comes back once the new load has
 * its metadata. It is the position of the FIRST of several reloads in a row (the element is back at the
 * start while a reload loads), it belongs to its url, and another file forgets it.
 */
export function useMediaReload(url: string, version: string | null | undefined) {
  const element = useRef<HTMLMediaElement | null>(null);
  const ref = useCallback((el: HTMLMediaElement | null) => {
    element.current = el;
  }, []);
  const [applied, setApplied] = useState<{ url: string; version: string | null } | null>(null);
  const resumeAt = useRef<{ url: string; time: number } | null>(null);
  const current = applied?.url === url ? applied : null;
  // The url's first version is not a reload: the element is given it as its first src, in this render.
  if (current === null && version !== undefined) setApplied({ url, version });
  const loaded = current !== null ? current.version : version;

  useEffect(() => {
    if (current === null || version === undefined || version === current.version) return;
    const media = element.current;
    const apply = (): void => {
      if (media && resumeAt.current?.url !== url)
        resumeAt.current = { url, time: media.currentTime };
      setApplied({ url, version });
    };
    if (!media || media.paused) {
      apply();
      return;
    }
    media.addEventListener('pause', apply, { once: true });
    media.addEventListener('error', apply, { once: true });
    return () => {
      media.removeEventListener('pause', apply);
      media.removeEventListener('error', apply);
    };
  }, [url, version, current]);

  useEffect(
    () => () => {
      resumeAt.current = null;
    },
    [url],
  );

  const onLoadedMetadata = useCallback(() => {
    const media = element.current;
    const resume = resumeAt.current;
    resumeAt.current = null;
    if (media && resume?.url === url) media.currentTime = resume.time;
  }, [url]);

  return {
    ref,
    src: loaded === undefined ? undefined : versionedUrl(url, loaded),
    version: loaded,
    onLoadedMetadata,
  };
}

/** `url` with the file's version in it, so a new version is a new url (and the old load is not reused). */
export const versionedUrl = (url: string, version: string | null): string =>
  version === null ? url : `${url}&v=${encodeURIComponent(version)}`;
