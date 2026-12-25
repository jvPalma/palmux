// ── The editors the extra-keys bar can talk to ────────────────────────────────
//
// On mobile the extra-keys bar is the only keyboard a phone does not give you:
// ESC, the arrows, HOME/END, PGUP/PGDN, TAB. Those matter in an EDITOR at least
// as much as in a terminal, and until now the bar could only reach a PTY — the
// keys were dead on every editor tab.
//
// The obvious route does not work, and this was measured before the registry was
// built rather than after: a synthetic `KeyboardEvent` does NOT move Monaco.
// Real keys moved the cursor 408px → 448px; dispatching the same key with the
// right `key`, `code` and `keyCode` moved it nowhere. Monaco 0.55 takes input
// through the **EditContext API** (`div.native-edit-context`, not a textarea),
// so keyboard events it did not receive from the browser are ignored by design.
// The supported path is `editor.trigger(source, handlerId, payload)`, which
// needs the editor INSTANCE — hence this registry, mirroring the shape of
// `session/SplitFocusContext` for the same reason: ref-held, read at call time,
// so a send closure never has to re-bind.
//
// Panes stay mounted while their tab exists, and a markdown file has two editors over one text, so a
// pane registers the editor that is on screen, for as long as it is, under its tab's id.

import { editorKeyAction } from '../mobile/editor-keys';
import type { KeyMods } from '../mobile/key-encoder';

/** What an editor pane exposes to the shared input surfaces. */
export interface EditorApi {
  /** Run a Monaco command id (`cursorDown`, `cursorHome`, …). */
  run(handlerId: string): void;
  /** Type text at the cursor, honouring the current selection. */
  type(text: string): void;
  /** Switch a mark on or off. Absent where the text has none. */
  mark?(mark: 'bold' | 'italic'): void;
  /** Put DOM focus back in the editor after a bar press stole it. */
  focus(): void;
}

const editors = new Map<string, EditorApi>();
let focusedId: string | null = null;

export function registerEditor(id: string, api: EditorApi): void {
  editors.set(id, api);
  // First editor in wins the focus by default: a pane that has just mounted is
  // the one the user is looking at, and nothing else would claim it until they
  // touch the editor — which on a phone they may never do before reaching for
  // the bar.
  focusedId ??= id;
}

export function unregisterEditor(id: string): void {
  editors.delete(id);
  if (focusedId === id) focusedId = editors.keys().next().value ?? null;
}

/** The editor the tab has on screen: another one once the tab shows another file or view. */
export const editorOf = (id: string): EditorApi | undefined => editors.get(id);

/** Called when an editor takes DOM focus, and on pane activation. */
export function focusEditor(id: string): void {
  if (editors.has(id)) focusedId = id;
}

/** The editor the bar should talk to, or null when no editor is mounted. */
export function focusedEditor(): EditorApi | null {
  return (focusedId && editors.get(focusedId)) || null;
}

/**
 * Do what a key of the bar means in the editor tab `tabId` shows. Nothing when the key has no meaning
 * there, or the tab shows no editor: one still loading, or a file it only displays.
 */
export function pressEditorKey(tabId: string, name: string, mods: KeyMods): void {
  const editor = editors.get(tabId);
  const action = editorKeyAction(name, mods);
  if (!editor || action.kind === 'none') return;
  if (action.kind === 'type') editor.type(action.text);
  else if (action.kind === 'mark') editor.mark?.(action.mark);
  else editor.run(action.id);
  // The press moved DOM focus onto the bar's button; put it back or the
  // NEXT press has nothing to act on.
  editor.focus();
}

/** Test seam — the module holds process-wide state by design. */
export function resetEditorRegistry(): void {
  editors.clear();
  focusedId = null;
}
