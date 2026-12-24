// ── Desktop keybinding registry ───────────────────────────────────────────────
//
// A rebindable action registry that sits ABOVE xterm.js: a capture-phase handler
// (see useKeybindings) resolves a physical-keyboard chord to an Action and runs
// it, but ONLY for explicitly-bound chords — every unbound key falls through to
// xterm untouched (so DECCKM/DECKPAM and all default encoding are preserved).
// Bindings persist per-device in localStorage and default to the map below.

export type Action =
  | 'commandPalette'
  | 'quickOpen'
  | 'search'
  | 'newTab'
  | 'newEditorTab'
  | 'newTerminalTab'
  | 'closeTab'
  | 'nextTab'
  | 'prevTab'
  | 'settings'
  | 'tips'
  | 'diagnostics'
  | 'exportScrollback'
  | 'copyLastOutput'
  | 'dictate'
  | 'dictationHistory'
  | 'uploadFile'
  | 'downloadFile'
  | 'splitRight'
  | 'splitDown'
  | 'toggleSidebar'
  | 'openSourceControl'
  | 'scmNextChange'
  | 'scmPrevChange'
  | 'scmNextFile'
  | 'scmPrevFile'
  | 'scmReviewed'
  | 'toggleWrap'
  | 'toggleChat'
  | 'increaseFontSize'
  | 'decreaseFontSize'
  | 'resetFontSize';

export const ACTIONS: readonly Action[] = [
  'commandPalette',
  'quickOpen',
  'search',
  'newTab',
  'newEditorTab',
  'newTerminalTab',
  'closeTab',
  'nextTab',
  'prevTab',
  'settings',
  'tips',
  'diagnostics',
  'exportScrollback',
  'copyLastOutput',
  'dictate',
  'dictationHistory',
  'uploadFile',
  'downloadFile',
  'splitRight',
  'splitDown',
  'toggleSidebar',
  'openSourceControl',
  'scmNextChange',
  'scmPrevChange',
  'scmNextFile',
  'scmPrevFile',
  'scmReviewed',
  'toggleWrap',
  'toggleChat',
  'increaseFontSize',
  'decreaseFontSize',
  'resetFontSize',
];

export const ACTION_LABELS: Record<Action, string> = {
  commandPalette: 'Command palette',
  quickOpen: 'Go to file',
  search: 'Search scrollback',
  newTab: 'New tab',
  newEditorTab: 'New editor tab',
  newTerminalTab: 'New terminal tab',
  closeTab: 'Close tab',
  nextTab: 'Next tab',
  prevTab: 'Previous tab',
  settings: 'Open settings',
  tips: 'Open tips',
  diagnostics: 'Copy diagnostics report',
  exportScrollback: 'Export scrollback',
  copyLastOutput: 'Copy last command output',
  dictate: 'Dictate (voice → text)',
  dictationHistory: 'Dictation history',
  uploadFile: 'Upload a file',
  downloadFile: 'Download from the server',
  splitRight: 'Split right',
  splitDown: 'Split down',
  toggleSidebar: 'Toggle sidebar',
  openSourceControl: 'Open Source Control',
  scmNextChange: 'Review: next change',
  scmPrevChange: 'Review: previous change',
  scmNextFile: 'Review: next file',
  scmPrevFile: 'Review: previous file',
  scmReviewed: 'Review: Reviewed (Unstage in Staged)',
  toggleWrap: 'Toggle word wrap',
  toggleChat: 'Toggle chat view',
  increaseFontSize: 'Increase font size',
  decreaseFontSize: 'Decrease font size',
  resetFontSize: 'Reset font size',
};

export interface Chord {
  /** Normalised key: a single lowercased char, or a named key (`Tab`, `ArrowUp`). */
  key: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
}

export const DEFAULT_BINDINGS: Record<Action, Chord> = {
  commandPalette: { key: 'p', ctrl: true, shift: true },
  quickOpen: { key: 'p', ctrl: true, alt: true },
  search: { key: 'f', ctrl: true, shift: true },
  newTab: { key: 't', ctrl: true, shift: true },
  closeTab: { key: 'w', ctrl: true, shift: true },
  nextTab: { key: 'Tab', ctrl: true },
  prevTab: { key: 'Tab', ctrl: true, shift: true },
  settings: { key: ',', ctrl: true },
  tips: { key: '/', ctrl: true },
  diagnostics: { key: 'i', ctrl: true, shift: true },
  exportScrollback: { key: 's', ctrl: true, shift: true },
  copyLastOutput: { key: 'g', ctrl: true, shift: true },
  dictate: { key: 'd', ctrl: true, alt: true },
  dictationHistory: { key: 'h', ctrl: true, alt: true },
  uploadFile: { key: 'u', ctrl: true, alt: true },
  downloadFile: { key: 'k', ctrl: true, alt: true },
  splitRight: { key: 'd', ctrl: true, shift: true },
  splitDown: { key: 'e', ctrl: true, shift: true },
  toggleSidebar: { key: 'b', ctrl: true, alt: true },
  // Ctrl+Alt+G, not VS Code's Ctrl+Shift+G: that one is `copyLastOutput` here, and
  // `matchAction` answers the first match, so reusing it would make one of the two
  // unreachable. The review keys are letters, not VS Code's F7: GNOME takes Alt+F7
  // (move window) before the browser sees it, and a Mac's F-row is media keys.
  openSourceControl: { key: 'g', ctrl: true, alt: true },
  scmNextChange: { key: 'j', ctrl: true, alt: true },
  scmPrevChange: { key: 'j', ctrl: true, alt: true, shift: true },
  scmNextFile: { key: 'n', ctrl: true, alt: true },
  scmPrevFile: { key: 'n', ctrl: true, alt: true, shift: true },
  // The same two chords as the review's next and previous file (owner, 2026-12-02): a review
  // action wins while a review is the active tab, and these act everywhere else.
  newEditorTab: { key: 'n', ctrl: true, alt: true },
  newTerminalTab: { key: 'n', ctrl: true, alt: true, shift: true },
  scmReviewed: { key: 'Enter', ctrl: true, alt: true },
  toggleWrap: { key: 'z', alt: true },
  toggleChat: { key: 'a', ctrl: true, alt: true },
  increaseFontSize: { key: '=', ctrl: true },
  decreaseFontSize: { key: '-', ctrl: true },
  resetFontSize: { key: '0', ctrl: true },
};

function normalizeKey(key: string): string {
  return key.length === 1 ? key.toLowerCase() : key;
}

function sanitizeChord(c: Chord): Chord {
  const out: Chord = { key: normalizeKey(String(c.key)) };
  if (c.ctrl) out.ctrl = true;
  if (c.alt) out.alt = true;
  if (c.shift) out.shift = true;
  if (c.meta) out.meta = true;
  return out;
}

export function chordFromEvent(e: KeyboardEvent): Chord {
  let key = normalizeKey(e.key);
  // Option+letter on a Mac types a symbol (Option+Z is 'Ω'): match the physical key.
  if (
    e.altKey &&
    !e.ctrlKey &&
    !e.getModifierState?.('AltGraph') &&
    !/^[a-z0-9]$/.test(key) &&
    /^Key[A-Z]$/.test(e.code ?? '')
  ) {
    key = e.code.slice(3).toLowerCase();
  }
  const chord: Chord = { key };
  if (e.ctrlKey) chord.ctrl = true;
  if (e.altKey) chord.alt = true;
  if (e.shiftKey) chord.shift = true;
  if (e.metaKey) chord.meta = true;
  return chord;
}

export function chordEq(a: Chord, b: Chord): boolean {
  return (
    a.key.toLowerCase() === b.key.toLowerCase() &&
    !!a.ctrl === !!b.ctrl &&
    !!a.alt === !!b.alt &&
    !!a.shift === !!b.shift &&
    !!a.meta === !!b.meta
  );
}

const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta']);

/**
 * The actions App wires only while a review is the active tab. One of them may share its chord
 * with an action of the rest, which then acts on every other tab.
 */
export const REVIEW_ACTIONS: ReadonlySet<Action> = new Set<Action>([
  'scmNextChange',
  'scmPrevChange',
  'scmNextFile',
  'scmPrevFile',
  'scmReviewed',
]);

/**
 * Resolve a keydown to a bound Action, or null if nothing matches / bare modifier. Only actions
 * `isWired` accepts count, so a chord a review action shares falls through to the other action
 * when no review is active; a wired review action wins over it.
 */
export function matchAction(
  bindings: Record<Action, Chord>,
  e: KeyboardEvent,
  isWired: (action: Action) => boolean = () => true,
): Action | null {
  if (MODIFIER_KEYS.has(e.key)) return null;
  const chord = chordFromEvent(e);
  const hits = ACTIONS.filter((a) => isWired(a) && chordEq(chord, bindings[a]));
  return hits.find((a) => REVIEW_ACTIONS.has(a)) ?? hits[0] ?? null;
}

/**
 * Another action already bound to `chord` (for the editor's conflict check). A review action and
 * an action of the rest may share a chord, so they never conflict.
 */
export function findConflict(
  bindings: Record<Action, Chord>,
  action: Action,
  chord: Chord,
): Action | null {
  const review = REVIEW_ACTIONS.has(action);
  for (const a of ACTIONS) {
    if (a !== action && REVIEW_ACTIONS.has(a) === review && chordEq(bindings[a], chord)) return a;
  }
  return null;
}

/** Human-readable chord, e.g. `Ctrl+Shift+P`. */
export function formatChord(chord: Chord): string {
  const parts: string[] = [];
  if (chord.ctrl) parts.push('Ctrl');
  if (chord.alt) parts.push('Alt');
  if (chord.shift) parts.push('Shift');
  if (chord.meta) parts.push('Meta');
  parts.push(chord.key.length === 1 ? chord.key.toUpperCase() : chord.key);
  return parts.join('+');
}

const STORAGE_KEY = 'palmux-keybindings';

export function loadBindings(): Record<Action, Chord> {
  const merged: Record<Action, Chord> = { ...DEFAULT_BINDINGS };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const stored = JSON.parse(raw) as Partial<Record<Action, Chord>>;
      for (const action of ACTIONS) {
        const c = stored[action];
        if (c && typeof c.key === 'string') merged[action] = sanitizeChord(c);
      }
    }
  } catch {
    /* ignore — fall back to defaults */
  }
  return merged;
}

export function saveBindings(bindings: Record<Action, Chord>): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(bindings));
  } catch {
    /* ignore */
  }
}

export function resetBindings(): Record<Action, Chord> {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
  return { ...DEFAULT_BINDINGS };
}
