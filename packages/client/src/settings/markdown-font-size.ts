// ── Markdown viewer font size ─────────────────────────────────────────────────
//
// The markdown viewer's own size, kept per device under a key of its own and NOT as a
// `ClientSettings` field. `useSettings` persists the WHOLE `palmux-settings` object, so a
// window holding stale settings in memory (a detached window, or one still on the previous
// bundle) would write its older copy back over a size another window had just set. Nothing
// else ever writes this key, so a whole-object save, a server broadcast or a legacy window
// cannot touch it, and it is never synced: which size reads well is a property of the
// screen in front of you.
//
// Absent means "follow the terminal" (its size plus one, as the viewer always did), and
// only an explicit change writes it. Clearing removes the key, which is the same state.

import { useEffect, useState, useSyncExternalStore } from 'react';
import { clampFontSize, loadSettings, onSettingsChange } from './settings';

export const MARKDOWN_FONT_SIZE_KEY = 'palmux-markdown-font-size';

/** Until a size is chosen the viewer reads a touch larger than the terminal, like the editor. */
const FOLLOW_OFFSET = 1;

const listeners = new Set<() => void>();

/**
 * A choice storage refused (quota, a denied private mode), held for this session so the step just
 * pressed still changes the viewer. `undefined` is "nothing held", which differs from a held `null`
 * (a clear that could not be stored). It is consulted before storage, because storage that refuses
 * a write often refuses the read as well; a write that lands, or another window's, drops it.
 */
let unsaved: { size: number | null } | undefined;

/** The chosen size, or null when none is stored or what is stored is not a number. */
export function readMarkdownFontSize(): number | null {
  if (unsaved) return unsaved.size;
  try {
    const raw = localStorage.getItem(MARKDOWN_FONT_SIZE_KEY);
    if (raw === null || raw.trim() === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? clampFontSize(Math.round(n)) : null;
  } catch {
    return null;
  }
}

/** Choose a size, or `null` to follow the terminal again. */
export function writeMarkdownFontSize(size: number | null): void {
  const next = size === null ? null : clampFontSize(Math.round(size));
  try {
    if (next === null) localStorage.removeItem(MARKDOWN_FONT_SIZE_KEY);
    else localStorage.setItem(MARKDOWN_FONT_SIZE_KEY, String(next));
    unsaved = undefined;
  } catch {
    unsaved = { size: next };
  }
  // A same-window write fires no `storage` event, so the listeners are told here.
  for (const cb of listeners) cb();
}

/**
 * Subscribe to a change from this window or another. A cleared storage
 * (`localStorage.clear()`) reports `key: null` and counts too.
 */
export function onMarkdownFontSizeChange(cb: () => void): () => void {
  const onStorage = (e: StorageEvent): void => {
    if (e.key !== MARKDOWN_FONT_SIZE_KEY && e.key !== null) return;
    unsaved = undefined;
    cb();
  };
  listeners.add(cb);
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(cb);
    window.removeEventListener('storage', onStorage);
  };
}

/** The chosen size, live; null while it follows the terminal. */
export function useMarkdownFontSize(): number | null {
  return useSyncExternalStore(onMarkdownFontSizeChange, readMarkdownFontSize);
}

/**
 * The size the viewer draws at: its own once chosen, which a change of the terminal's no
 * longer moves, else the terminal's plus one.
 */
export function useMarkdownFontPx(): number {
  const own = useMarkdownFontSize();
  const [terminal, setTerminal] = useState(() => loadSettings().fontSize);
  useEffect(() => onSettingsChange((s) => setTerminal(s.fontSize)), []);
  return own ?? terminal + FOLLOW_OFFSET;
}
