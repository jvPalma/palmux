// ── Asking the server again and again, while somebody looks ───────────────────
//
// The contract of panes/file-watch.ts with the chat's own pace: only while `enabled` and the document
// is visible, at once when that begins and when the window regains focus, one request in flight. An
// open file can wait two seconds; a reply has to be on screen within two of being written, so the next
// question here follows an answer by one. A run belongs to its signal: hiding the chat or the
// document, another `source` or an unmount aborts it, and an aborted run must apply nothing.

import { useCallback, useEffect, useRef } from 'react';

export const POLL_MS = 1000;

const documentVisible = (): boolean => document.visibilityState === 'visible';

/**
 * `run` answers whether there is more to ask for right now; if not, it runs again in `POLL_MS`.
 * Returns a way to ask at once, dropping the question that is out.
 */
export function usePoll(
  enabled: boolean,
  run: (signal: AbortSignal) => Promise<boolean>,
  source: string,
): () => void {
  const runRef = useRef(run);
  runRef.current = run;
  const restart = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let inflight: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const stop = (): void => {
      clearTimeout(timer);
      inflight?.abort();
      inflight = null;
    };
    const start = async (): Promise<void> => {
      clearTimeout(timer);
      if (inflight !== null || !documentVisible()) return;
      const mine = new AbortController();
      inflight = mine;
      const more = await runRef.current(mine.signal);
      // Aborted meanwhile: whatever stopped it owns the schedule.
      if (inflight !== mine) return;
      inflight = null;
      if (more) void start();
      else timer = setTimeout(() => void start(), POLL_MS);
    };
    const startOver = (): void => {
      stop();
      void start();
    };
    const onVisibility = (): void => (documentVisible() ? void start() : stop());
    const onFocus = (): void => void start();

    restart.current = startOver;
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    void start();
    return () => {
      restart.current = null;
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled, source]);

  return useCallback(() => restart.current?.(), []);
}
