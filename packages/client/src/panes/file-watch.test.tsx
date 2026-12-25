// The poll contract of an open file (file-watch.ts): when a check runs, when it must not, how long it
// waits, and how a viewer learns the file changed. Time is faked, and the document's visibility is
// pinned by an own property so no other test's leftovers decide it.

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_WATCH_MS,
  MIN_WATCH_MS,
  nextWatchDelay,
  useFileVersion,
  useFileWatch,
  useMediaReload,
} from './file-watch';

let visibility: 'visible' | 'hidden';

beforeEach(() => {
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (document as { visibilityState?: unknown }).visibilityState;
});

const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('nextWatchDelay', () => {
  it('is 2 s for a fast answer, three times a slow one, and never more than 10 s', () => {
    expect(nextWatchDelay(5)).toBe(MIN_WATCH_MS);
    expect(nextWatchDelay(1500)).toBe(4500);
    expect(nextWatchDelay(60_000)).toBe(MAX_WATCH_MS);
  });

  it('treats a time that is not a finite, non-negative number as an instant answer', () => {
    for (const bad of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(nextWatchDelay(bad)).toBe(MIN_WATCH_MS);
    }
  });
});

describe('useFileWatch', () => {
  it('runs a check at once, then 2 s after each answer', async () => {
    const check = vi.fn(async () => {});
    renderHook(() => useFileWatch(true, check));
    await tick(0);
    expect(check).toHaveBeenCalledTimes(1);
    await tick(1999);
    expect(check).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(check).toHaveBeenCalledTimes(2);
    await tick(2000);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('waits three times as long after a slow check, up to 10 s', async () => {
    const check = vi.fn(() => sleep(1500));
    renderHook(() => useFileWatch(true, check));
    await tick(1500); // the first check ends
    await tick(4499);
    expect(check).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('runs nothing while disabled, starts at once when enabled and stops when disabled again', async () => {
    const check = vi.fn(async () => {});
    const { rerender } = renderHook(({ on }) => useFileWatch(on, check), {
      initialProps: { on: false },
    });
    await tick(30_000);
    expect(check).not.toHaveBeenCalled();
    rerender({ on: true });
    await tick(0);
    expect(check).toHaveBeenCalledTimes(1);
    rerender({ on: false });
    await tick(30_000);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it('keeps one request in flight: a focus while one is pending starts no second', async () => {
    let finish: () => void = () => {};
    const check = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    renderHook(() => useFileWatch(true, check));
    await tick(0);
    window.dispatchEvent(new Event('focus'));
    await tick(30_000);
    expect(check).toHaveBeenCalledTimes(1);
    finish();
    // It took 30 s, so the next one waits the 10 s cap.
    await tick(9999);
    expect(check).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('checks at once when the window regains focus, and restarts the wait from there', async () => {
    const check = vi.fn(async () => {});
    renderHook(() => useFileWatch(true, check));
    await tick(1000);
    window.dispatchEvent(new Event('focus'));
    await tick(0);
    expect(check).toHaveBeenCalledTimes(2);
    await tick(1999);
    expect(check).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('asks nothing while the document is hidden, and asks at once when it is visible again', async () => {
    const check = vi.fn(async () => {});
    renderHook(() => useFileWatch(true, check));
    await tick(0);
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(30_000);
    expect(check).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('focus')); // a focus in a hidden document is not a reason either
    await tick(0);
    expect(check).toHaveBeenCalledTimes(1);
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(0);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('survives a check that throws, and runs the newest check each time', async () => {
    const first = vi.fn(async () => {
      throw new Error('offline');
    });
    const second = vi.fn(async () => {});
    const { rerender } = renderHook(({ check }) => useFileWatch(true, check), {
      initialProps: { check: first },
    });
    await tick(0);
    rerender({ check: second as never });
    await tick(2000);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  // A check held open while the pane is hidden belongs to a run that is over: its answer must not land
  // over the one the next run, started when the pane is shown again, already gave.
  it('aborts the signal of a pending check on hide, on a new source and on unmount, and starts afresh', async () => {
    const signals: AbortSignal[] = [];
    const check = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<void>(() => {});
    });
    const { rerender, unmount } = renderHook(({ on, source }) => useFileWatch(on, check, source), {
      initialProps: { on: true, source: 'a' },
    });
    await tick(0);
    rerender({ on: false, source: 'a' });
    expect(signals[0]?.aborted).toBe(true);
    rerender({ on: true, source: 'a' });
    await tick(0);
    // Shown again with the first answer still out: a new check at once, on a live signal.
    expect(check).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);
    rerender({ on: true, source: 'b' });
    await tick(0);
    expect(signals[1]?.aborted).toBe(true);
    expect(check).toHaveBeenCalledTimes(3);
    unmount();
    expect(signals[2]?.aborted).toBe(true);
  });

  // A check sent before the document was hidden belongs to a run that is over: hiding aborts it, and the
  // return starts a fresh one at once instead of waiting on the old answer.
  it('aborts a pending check when the document is hidden, and starts a fresh one when it is visible again', async () => {
    const signals: AbortSignal[] = [];
    const finish: (() => void)[] = [];
    const check = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<void>((resolve) => finish.push(resolve));
    });
    renderHook(() => useFileWatch(true, check));
    await tick(0);
    visibility = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(signals[0]?.aborted).toBe(true);
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await tick(0);
    expect(check).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);
    // The old run returning late arms nothing: the new one is still the one in flight.
    finish[0]?.();
    await tick(30_000);
    expect(check).toHaveBeenCalledTimes(2);
    finish[1]?.();
    await tick(MAX_WATCH_MS);
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('removes its listeners and timer on unmount', async () => {
    const check = vi.fn(async () => {});
    const { unmount } = renderHook(() => useFileWatch(true, check));
    await tick(0);
    unmount();
    window.dispatchEvent(new Event('focus'));
    await tick(30_000);
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe('useFileVersion', () => {
  const URL_A = '/file-raw?path=%2Fa.pdf';
  let etag: string | null;
  let fetchMock: ReturnType<typeof vi.fn>;
  const answerFor = (init?: { headers?: Record<string, string> }) =>
    etag !== null && init?.headers?.['if-none-match'] === etag
      ? { ok: false, status: 304, headers: new Headers({ etag }) }
      : { ok: true, status: 200, headers: new Headers(etag === null ? {} : { etag }) };
  beforeEach(() => {
    etag = '"v1"';
    fetchMock = vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) =>
      answerFor(init),
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  it('knows nothing until the first HEAD answers, then the version it named, and follows a change', async () => {
    const { result } = renderHook(() => useFileVersion(URL_A, true));
    // The viewer waits on this: nothing is drawn before the version it would draw is known.
    expect(result.current).toBeUndefined();
    await tick(0);
    expect(fetchMock).toHaveBeenCalledWith(URL_A, {
      method: 'HEAD',
      signal: expect.any(AbortSignal),
    });
    expect(result.current).toBe('"v1"');
    await tick(2000);
    expect(fetchMock).toHaveBeenLastCalledWith(URL_A, {
      method: 'HEAD',
      signal: expect.any(AbortSignal),
      headers: { 'if-none-match': '"v1"' },
    });
    expect(result.current).toBe('"v1"');
    etag = '"v2"';
    await tick(2000);
    expect(result.current).toBe('"v2"');
    // The next question is about the new version.
    await tick(2000);
    expect(fetchMock).toHaveBeenLastCalledWith(URL_A, {
      method: 'HEAD',
      signal: expect.any(AbortSignal),
      headers: { 'if-none-match': '"v2"' },
    });
  });

  it('asks nothing while disabled, and knows no version from a server that sends none', async () => {
    const { result, rerender } = renderHook(({ on }) => useFileVersion(URL_A, on), {
      initialProps: { on: false },
    });
    await tick(30_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current).toBeUndefined();
    etag = null;
    rerender({ on: true });
    await tick(10_000);
    expect(result.current).toBeNull();
  });

  it('a version belongs to its url: another file starts from nothing', async () => {
    const { result, rerender } = renderHook(({ url }) => useFileVersion(url, true), {
      initialProps: { url: URL_A },
    });
    await tick(0);
    etag = '"v2"';
    await tick(2000);
    expect(result.current).toBe('"v2"');
    etag = '"b1"';
    rerender({ url: '/file-raw?path=%2Fb.pdf' });
    expect(result.current).toBeUndefined();
    // A new file is asked about at once, with no version held.
    await tick(0);
    expect(fetchMock).toHaveBeenLastCalledWith('/file-raw?path=%2Fb.pdf', {
      method: 'HEAD',
      signal: expect.any(AbortSignal),
    });
    expect(result.current).toBe('"b1"');
  });

  it('a failed check changes nothing, and a failed FIRST check leaves the plain url to load', async () => {
    const { result } = renderHook(() => useFileVersion(URL_A, true));
    await tick(0);
    fetchMock.mockImplementation(async () => ({ ok: false, status: 404, headers: new Headers() }));
    await tick(2000);
    fetchMock.mockImplementation(async () => {
      throw new Error('offline');
    });
    await tick(2000);
    expect(result.current).toBe('"v1"');

    const other = renderHook(() => useFileVersion('/file-raw?path=%2Fgone.pdf', true));
    await tick(0);
    expect(other.result.current).toBeNull();
    // The file comes back: its version is known from then on.
    fetchMock.mockImplementation(
      async (_url: string, init?: { headers?: Record<string, string> }) => answerFor(init),
    );
    await tick(10_000);
    expect(other.result.current).toBe('"v1"');
  });

  it('drops the answer of a check sent before the pane was hidden and shown again', async () => {
    const held: (() => void)[] = [];
    fetchMock.mockImplementationOnce(
      (_url: string, init?: { headers?: Record<string, string> }) =>
        new Promise((resolve) => {
          const stale = answerFor(init); // the version it saw when it was sent
          held.push(() => resolve(stale));
        }),
    );
    const { result, rerender } = renderHook(({ on }) => useFileVersion(URL_A, on), {
      initialProps: { on: true },
    });
    await tick(0);
    expect(held).toHaveLength(1);
    rerender({ on: false });
    etag = '"v2"';
    rerender({ on: true });
    await tick(0);
    expect(result.current).toBe('"v2"');
    // The first answer, naming "v1", lands now: it describes a run that is over.
    await act(async () => held[0]?.());
    expect(result.current).toBe('"v2"');
    await tick(2000);
    expect(fetchMock).toHaveBeenLastCalledWith(URL_A, {
      method: 'HEAD',
      signal: expect.any(AbortSignal),
      headers: { 'if-none-match': '"v2"' },
    });
  });
});

describe('useMediaReload', () => {
  const URL_M = '/file-raw?path=%2Fa.mp3';
  const media = (paused: boolean) => {
    const el = document.createElement('audio');
    let isPaused = paused;
    Object.defineProperty(el, 'paused', { configurable: true, get: () => isPaused });
    Object.defineProperty(el, 'currentTime', { configurable: true, writable: true, value: 0 });
    return { el, setPaused: (next: boolean) => (isPaused = next) };
  };

  it('keeps the url until the file changes, then reloads a paused element and puts the time back', () => {
    const { el } = media(true);
    const { result, rerender } = renderHook(({ version }) => useMediaReload(URL_M, version), {
      initialProps: { version: null as string | null },
    });
    act(() => result.current.ref(el));
    expect(result.current.src).toBe(URL_M);
    el.currentTime = 42;
    rerender({ version: '"v2"' });
    expect(result.current.src).toBe(`${URL_M}&v=%22v2%22`);
    // The new load reports its metadata; the position the person was at comes back.
    el.currentTime = 0;
    act(() => result.current.onLoadedMetadata());
    expect(el.currentTime).toBe(42);
    // It is a one-time position: a later metadata event does not move the element again.
    el.currentTime = 7;
    act(() => result.current.onLoadedMetadata());
    expect(el.currentTime).toBe(7);
  });

  it('waits for the next pause while it is playing', () => {
    const { el, setPaused } = media(false);
    const { result, rerender } = renderHook(({ version }) => useMediaReload(URL_M, version), {
      initialProps: { version: null as string | null },
    });
    act(() => result.current.ref(el));
    rerender({ version: '"v2"' });
    expect(result.current.src).toBe(URL_M);
    setPaused(true);
    act(() => {
      el.dispatchEvent(new Event('pause'));
    });
    expect(result.current.src).toBe(`${URL_M}&v=%22v2%22`);
  });

  it('gives no src until the first version is known, then that one, as a first load and not a reload', () => {
    const { el } = media(true);
    const { result, rerender } = renderHook(({ version }) => useMediaReload(URL_M, version), {
      initialProps: { version: undefined as string | null | undefined },
    });
    act(() => result.current.ref(el));
    expect(result.current.src).toBeUndefined();
    el.currentTime = 42;
    rerender({ version: '"v1"' });
    expect(result.current.src).toBe(`${URL_M}&v=%22v1%22`);
    el.currentTime = 0;
    act(() => result.current.onLoadedMetadata());
    expect(el.currentTime).toBe(0);
  });

  // A second version can arrive before the first reload has its metadata, when the element is back at
  // the start. The position to return to is still where the person was.
  it('keeps the first position across reloads in a row, and puts it back on the last load', () => {
    const { el } = media(true);
    const { result, rerender } = renderHook(({ version }) => useMediaReload(URL_M, version), {
      initialProps: { version: '"v1"' as string | null },
    });
    act(() => result.current.ref(el));
    el.currentTime = 42;
    rerender({ version: '"v2"' });
    el.currentTime = 0; // the v2 load has started
    rerender({ version: '"v3"' });
    expect(result.current.src).toBe(`${URL_M}&v=%22v3%22`);
    act(() => result.current.onLoadedMetadata());
    expect(el.currentTime).toBe(42);
  });

  it('forgets a position when the element is given another file', () => {
    const { el } = media(true);
    const { result, rerender } = renderHook(({ url, version }) => useMediaReload(url, version), {
      initialProps: { url: URL_M, version: '"v1"' as string | null },
    });
    act(() => result.current.ref(el));
    el.currentTime = 42;
    rerender({ url: URL_M, version: '"v2"' });
    rerender({ url: '/file-raw?path=%2Fb.mp3', version: '"b1"' });
    expect(result.current.src).toBe('/file-raw?path=%2Fb.mp3&v=%22b1%22');
    el.currentTime = 0;
    act(() => result.current.onLoadedMetadata());
    expect(el.currentTime).toBe(0);
  });

  // An element that failed plays nothing: the version waiting for a pause loads now.
  it('loads a waiting version at once when the element fails, and says which version it holds', () => {
    const { el } = media(false);
    const { result, rerender } = renderHook(({ version }) => useMediaReload(URL_M, version), {
      initialProps: { version: '"v1"' as string | null },
    });
    act(() => result.current.ref(el));
    rerender({ version: '"v2"' });
    expect(result.current.src).toBe(`${URL_M}&v=%22v1%22`);
    expect(result.current.version).toBe('"v1"');
    act(() => {
      el.dispatchEvent(new Event('error'));
    });
    expect(result.current.src).toBe(`${URL_M}&v=%22v2%22`);
    expect(result.current.version).toBe('"v2"');
  });

  it('drops a pending reload when a newer version arrives or the element goes away', () => {
    const { el } = media(false);
    const { result, rerender, unmount } = renderHook(
      ({ version }) => useMediaReload(URL_M, version),
      { initialProps: { version: null as string | null } },
    );
    act(() => result.current.ref(el));
    rerender({ version: '"v2"' });
    rerender({ version: '"v3"' });
    act(() => {
      el.dispatchEvent(new Event('pause'));
    });
    expect(result.current.src).toBe(`${URL_M}&v=%22v3%22`);
    unmount();
  });
});
