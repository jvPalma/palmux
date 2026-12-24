// ── The formatted view on the file's buffer ───────────────────────────────────
//
// The file tab has one buffer, the Monaco model its source editor owns (EditorPane.tsx), and the
// formatted view is a second editor over it. Text goes into the view when the model changes under it
// and back into the model when the source editor asks (`setFlush`), so a save, a Reload or an
// Overwrite takes the text on screen and never an older one.

import type { Editor } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { EditorState, Selection } from '@tiptap/pm/state';
import type * as Monaco from 'monaco-editor';
import type { RichBufferApi } from './EditorPane';
import { isTooBig, loadMarkdown, reconcile, type MarkdownSource } from './markdown-reconcile';
import { markdownCodec } from './rich-markdown-schema';

/** `EndOfLinePreference.LF`, by value: this module takes only types from Monaco. */
const LF = 1 as Monaco.editor.EndOfLinePreference;

export interface BufferBinding {
  /** The view is on screen: it shows the buffer as it is, and follows it. */
  show: () => void;
  /** The view left the screen: what was typed is in the buffer, if markdown has a text for it. */
  hide: () => void;
  end: () => void;
}

/**
 * Bind `editor` to the buffer. `onLoad` is told of every text the view takes: `null` when it shows
 * it, and the text itself when a formatted edit would change what the owner did not touch, so that the
 * view must not write (markdown-reconcile.ts).
 */
export function bindBuffer(
  editor: Editor,
  api: RichBufferApi,
  onLoad: (refused: string | null) => void,
): BufferBinding {
  const model = api.model();
  const codec = markdownCodec(editor.schema);
  /** What the shown document was read from; null while the view holds none it may write. */
  let source: MarkdownSource | null = null;
  /** The model's version the view holds: as it was read, or as this view last wrote it. -1: none. */
  let held = -1;
  let edited = false;
  let writing = false;
  let visible = false;

  const load = (): void => {
    held = model.getVersionId();
    const text = model.getValue(LF);
    // The size is the file's, as a save writes it: `text` is without its CRs and its byte order mark.
    const keeps = !api.mixedEndings() && !isTooBig(model.getValue(undefined, true));
    const loaded = keeps ? loadMarkdown(codec, text) : null;
    source = loaded?.source ?? null;
    if (loaded !== null) showDocument(editor, loaded.doc);
    onLoad(loaded === null ? text : null);
  };

  const flush = (): boolean => {
    if (!edited || source === null || model.isDisposed() || editor.isDestroyed) return true;
    const text = reconcile(codec, source, editor.state.doc);
    if (text === null) return false;
    edited = false;
    writing = true;
    try {
      writeText(model, text);
    } finally {
      writing = false;
    }
    held = model.getVersionId();
    return true;
  };

  const onUpdate = (): void => {
    edited = true;
    api.noteEdit();
  };
  const stopFollowing = api.onModelContentChange(() => {
    if (writing) return;
    // The buffer moved on without this view: an edit not written yet was made to a text it no longer
    // holds, and writing that would undo whatever moved it.
    edited = false;
    held = -1;
    if (visible) load();
  });
  editor.on('update', onUpdate);
  api.setFlush(flush);

  return {
    show: () => {
      visible = true;
      // Read here and not on every change: a hidden view would parse the document at each key typed
      // in the source editor.
      if (model.getVersionId() !== held) load();
    },
    hide: () => {
      flush();
      visible = false;
    },
    end: () => {
      flush();
      api.setFlush(null);
      stopFollowing();
      editor.off('update', onUpdate);
    },
  };
}

/**
 * Put a document in the view that is not an edit of the one there: nothing to undo, nothing to save.
 * The cursor stays in the block and at the distance it was, or as near as the new text allows.
 */
function showDocument(editor: Editor, doc: ProseMirrorNode): void {
  const { plugins, selection } = editor.state;
  const { $anchor } = selection;
  const index = $anchor.index(0);
  const offset = $anchor.pos - $anchor.posAtIndex(index, 0);
  const at = Math.min(index, Math.max(0, doc.childCount - 1));
  const block = doc.resolve(0).posAtIndex(at, 0);
  const size = doc.maybeChild(at)?.nodeSize ?? 0;
  const near = doc.resolve(block + Math.min(offset, Math.max(0, size - 1)));
  editor.view.updateState(
    EditorState.create({ doc, plugins, selection: Selection.near(near, -1) }),
  );
}

/**
 * Make the model hold `text` through an edit of the lines that differ, so the source editor keeps its
 * cursor, its scroll and an undo of this edit alone. By line and never by offset: the model may end its
 * lines with CRLF.
 */
function writeText(model: Monaco.editor.ITextModel, text: string): void {
  const now = model.getLinesContent();
  const next = text.split('\n');
  const shorter = Math.min(now.length, next.length);
  let head = 0;
  while (head < shorter && now[head] === next[head]) head += 1;
  if (head === now.length && head === next.length) return;
  let tail = 0;
  while (tail < shorter - head && now.at(-1 - tail) === next.at(-1 - tail)) tail += 1;
  // An edit of whole lines needs one on each side: lines added or removed take a neighbour along.
  if (head + tail === shorter) {
    if (head > 0) head -= 1;
    else tail -= 1;
  }
  const last = now.length - tail;
  const range = {
    startLineNumber: head + 1,
    startColumn: 1,
    endLineNumber: last,
    endColumn: model.getLineMaxColumn(last),
  };
  const lines = next.slice(head, next.length - tail).join('\n');
  model.pushEditOperations([], [{ range, text: lines }], () => null);
}
