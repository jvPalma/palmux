// ── Where an editor opens: `palmux open file:line[:col]` ─────────────────────
//
// The CLI names a file and a position; the tab may be open already, still being created, or open
// in Read mode (a markdown file). One store keyed by the FILE PATH covers all three: App asks, the
// file's EditorPane takes the request once Monaco holds the text (now, or when it loads), and the
// file's FileTabPane switches Read to Edit, because a line only means something in the editor.
// A request is kept until an editor takes it, so a tab created later still lands on it; a newer
// request for the same path replaces it. A path is keyed by its `fileIdentity`, the same one App
// matches tabs by: App shows a file's existing tab when it is opened under another spelling, and that
// tab's editor takes the request by its own url.

import { fileIdentity } from '@palmux/shared';

export interface EditorGoto {
  line: number;
  column?: number;
}

const pending = new Map<string, EditorGoto>();
const listeners = new Map<string, Set<() => void>>();
const keyOf = (path: string): string => fileIdentity(path) || path;

/** Ask the editor of `path` to put its cursor at `at`. */
export function requestGoto(path: string, at: EditorGoto): void {
  const key = keyOf(path);
  pending.set(key, at);
  for (const cb of listeners.get(key) ?? []) cb();
}

/** Whether a request for `path` is waiting. */
export function hasGoto(path: string): boolean {
  return pending.has(keyOf(path));
}

/** Take the request for `path`, leaving none behind. */
export function takeGoto(path: string): EditorGoto | undefined {
  const key = keyOf(path);
  const at = pending.get(key);
  pending.delete(key);
  return at;
}

/** Call `cb` on every new request for `path`; returns the way to stop. */
export function onGoto(path: string, cb: () => void): () => void {
  const key = keyOf(path);
  let set = listeners.get(key);
  if (!set) {
    set = new Set();
    listeners.set(key, set);
  }
  set.add(cb);
  return () => {
    set.delete(cb);
    if (set.size === 0) listeners.delete(key);
  };
}

/** Test seam — the module holds process-wide state by design. */
export function resetEditorGoto(): void {
  pending.clear();
  listeners.clear();
}
