// ── The extra-keys bar in the formatted view ──────────────────────────────────
//
// A key pressed on a keyboard is answered twice: by the view's keymaps (lists, tables, undoing what
// `# ` became), and by the browser for all they leave, which is every move of the caret and most
// deletions. The browser does that only for keys it delivered itself, so a key of the bar is offered
// to the keymaps and what they leave is done here.

import type { Editor } from '@tiptap/core';
import { Selection, TextSelection } from '@tiptap/pm/state';
import type { EditorApi } from './editor-registry';

/** Whether a keymap of the view took the key. */
const offer = ({ view }: Editor, key: string, shiftKey = false): boolean => {
  const event = new KeyboardEvent('keydown', { key, shiftKey });
  return view.someProp('handleKeyDown', (handle) => handle(view, event)) === true;
};

interface Motion {
  key: string;
  to: 'left' | 'right' | 'backward' | 'forward';
  by: 'character' | 'line' | 'lineboundary';
  /** A screenful of the lines, not one. */
  page?: true;
}

/** Only the browser knows where a line on the page starts, and what is above a word. */
function move(editor: Editor, { key, to, by, page }: Motion, extend: boolean): void {
  const { view } = editor;
  view.focus();
  if (offer(editor, key, extend)) return;
  const caret = view.dom.ownerDocument.getSelection();
  if (caret === null) return;
  for (let left = page ? linesOnScreen(editor) : 1; left > 0; left -= 1) {
    caret.modify(extend ? 'extend' : 'move', to, by);
  }
  const { focusNode, focusOffset } = caret;
  if (focusNode === null || !view.dom.contains(focusNode)) return;
  const { doc, selection, tr } = view.state;
  const head = view.posAtDOM(focusNode, focusOffset);
  const anchor = extend ? selection.anchor : head;
  view.dispatch(
    tr.setSelection(TextSelection.between(doc.resolve(anchor), doc.resolve(head))).scrollIntoView(),
  );
}

function linesOnScreen({ view }: Editor): number {
  const { top, bottom } = view.coordsAtPos(view.state.selection.head);
  const height = view.dom.parentElement?.clientHeight ?? 0;
  return bottom > top ? Math.max(1, Math.floor(height / (bottom - top)) - 1) : 1;
}

/** One character, or the picture or line break that stands in its place. */
function erase(editor: Editor, key: 'Backspace' | 'Delete'): void {
  if (offer(editor, key)) return;
  const { state } = editor;
  const { $from, empty } = state.selection;
  const back = key === 'Backspace';
  const node = back ? $from.nodeBefore : $from.nodeAfter;
  if (!empty || !$from.parent.inlineContent || node === null) return;
  const size = (node.isText ? [...node.textContent].at(back ? -1 : 0)?.length : node.nodeSize) ?? 0;
  const from = back ? $from.pos - size : $from.pos;
  editor.view.dispatch(state.tr.delete(from, from + size).scrollIntoView());
}

/** As typed: `**` after a word may make it bold, and a mark just switched on is taken. */
function type(editor: Editor, text: string): void {
  if (text === '\n') {
    offer(editor, 'Enter');
    return;
  }
  const { view } = editor;
  const { from, to } = view.state.selection;
  const insert = () => view.state.tr.insertText(text).scrollIntoView();
  const taken = view.someProp('handleTextInput', (handle) => handle(view, from, to, text, insert));
  if (!taken) view.dispatch(insert());
}

const select = ({ view }: Editor, selection: Selection): void =>
  view.dispatch(view.state.tr.setSelection(selection).scrollIntoView());

/** The browser's own copy, which the view answers with what it has selected. */
const clipboard = ({ view }: Editor, command: 'copy' | 'cut'): void => {
  view.focus();
  view.dom.ownerDocument.execCommand(command);
};

const MOTIONS: Record<string, Motion> = {
  cursorLeft: { key: 'ArrowLeft', to: 'left', by: 'character' },
  cursorRight: { key: 'ArrowRight', to: 'right', by: 'character' },
  cursorUp: { key: 'ArrowUp', to: 'backward', by: 'line' },
  cursorDown: { key: 'ArrowDown', to: 'forward', by: 'line' },
  cursorHome: { key: 'Home', to: 'backward', by: 'lineboundary' },
  cursorEnd: { key: 'End', to: 'forward', by: 'lineboundary' },
  cursorPageUp: { key: 'PageUp', to: 'backward', by: 'line', page: true },
  cursorPageDown: { key: 'PageDown', to: 'forward', by: 'line', page: true },
};

const COMMANDS: Record<string, (editor: Editor) => unknown> = {
  cursorTop: (editor) => select(editor, Selection.atStart(editor.state.doc)),
  cursorBottom: (editor) => select(editor, Selection.atEnd(editor.state.doc)),
  deleteLeft: (editor) => erase(editor, 'Backspace'),
  deleteRight: (editor) => erase(editor, 'Delete'),
  tab: (editor) => offer(editor, 'Tab'),
  outdent: (editor) => offer(editor, 'Tab', true),
  cancelSelection: (editor) => select(editor, Selection.near(editor.state.selection.$head)),
  undo: (editor) => editor.commands.undo(),
  redo: (editor) => editor.commands.redo(),
  'editor.action.selectAll': (editor) => editor.commands.selectAll(),
  'editor.action.clipboardCopyAction': (editor) => clipboard(editor, 'copy'),
  'editor.action.clipboardCutAction': (editor) => clipboard(editor, 'cut'),
};

/** What `editor` does with the keys of the bar. One it has nothing for does nothing. */
export const richKeys = (editor: Editor): EditorApi => ({
  run: (id) => {
    const plain = id.replace(/Select$/, '');
    const motion = MOTIONS[plain];
    if (motion) move(editor, motion, plain !== id);
    else COMMANDS[id]?.(editor);
  },
  type: (text) => type(editor, text),
  mark: (mark) => editor.commands.toggleMark(mark),
  focus: () => editor.view.focus(),
});
