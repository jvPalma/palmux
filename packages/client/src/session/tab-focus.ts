// ── Keyboard focus for the tab the user just chose ────────────────────────────
//
// Choosing a tab on a strip, or creating one (a chord, a chooser), leaves the keyboard in it: the
// terminal's xterm or the editor's Monaco, so the next key needs no click first. The gesture cannot
// focus anything itself. A switch between two terminals of one pane keeps the same xterm, which
// never mounts again, and a new editor loads Monaco after the render. So the gesture parks a
// request here and the pane that shows the tab takes it once it can.
//
// Only those gestures ask. A preview opened from the Explorer or Source Control leaves focus in the
// list, as VS Code's does, and a tab shown by a broadcast (another window closed this one) takes
// nothing. Desktop only: on a phone the keyboard is `#mobile-kbd`, and focusing the terminal would
// blur it and drop the soft keyboard, so App never asks there.

let pending: string | null = null;
const listeners = new Set<() => void>();

/** A text field that is not a terminal's or an editor's own input surface. */
const isOtherField = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  target.matches('input, textarea, select, [contenteditable]:not([contenteditable="false"])') &&
  !target.closest('.xterm, .monaco-editor');

const disarm = (): void => {
  document.removeEventListener('pointerdown', cancel, { capture: true });
  document.removeEventListener('focusin', onFocusIn, { capture: true });
};

/**
 * The user moved on: a press anywhere, or focus landing in another field (a pill's rename input,
 * a dock field). An editor or a terminal that mounts later must not take the keyboard back.
 */
function cancel(): void {
  pending = null;
  disarm();
}

function onFocusIn(e: FocusEvent): void {
  if (isOtherField(e.target)) cancel();
}

/** Ask the pane showing tab `id` to take the keyboard. A newer request replaces an older one. */
export function requestTabFocus(id: string): void {
  pending = id;
  // The same function and phase are added once, however many requests are made.
  document.addEventListener('pointerdown', cancel, { capture: true });
  document.addEventListener('focusin', onFocusIn, { capture: true });
  for (const listener of [...listeners]) listener();
}

/** True once, for the pane whose tab was asked for: it should focus its input now. */
export function takeTabFocus(id: string): boolean {
  if (pending !== id) return false;
  cancel();
  return true;
}

/** Called on every request, so a pane already showing the tab can take it at once. */
export function onTabFocusRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test seam: the module holds window-wide state by design. */
export function resetTabFocus(): void {
  cancel();
  listeners.clear();
}
