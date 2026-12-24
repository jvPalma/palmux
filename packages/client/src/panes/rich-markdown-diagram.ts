// ── A diagram in the formatted view ───────────────────────────────────────────
//
// A `mermaid` code block shows its drawing while the cursor is elsewhere, and its source, to edit, once
// the drawing is clicked. It is one block of text to the document throughout: the drawing is never a
// part of it.

import type { NodeViewRenderer } from '@tiptap/core';
import { onDiagramTheme, renderMermaid, showDiagram } from './mermaid';

/** A drawing is a control, and what stands in for one that failed is not. */
const BUTTON = [
  ['role', 'button'],
  ['tabindex', '0'],
  ['aria-label', 'Diagram: edit its source'],
] as const;

export const diagramView: NodeViewRenderer = ({ node, editor, getPos }) => {
  const dom = document.createElement('div');
  const box = document.createElement('div');
  box.className = 'md-diagram';
  box.contentEditable = 'false';
  const pre = document.createElement('pre');
  const contentDOM = document.createElement('code');
  contentDOM.className = 'language-mermaid';
  pre.append(contentDOM);
  dom.append(box, pre);

  let block = node;
  /** The source the box shows, or is about to. */
  let drawn: string | null = null;
  let fits = false;
  /** Clicked, and the editor's focus is still on its way. */
  let opening = false;
  let ended = false;

  const editing = (): boolean => {
    if (editor.isFocused) opening = false;
    const at = getPos();
    if (at === undefined || !editor.isFocused) return opening;
    const { from, to } = editor.state.selection;
    return from > at && to < at + block.nodeSize;
  };

  const settle = (): void => {
    if (ended) return;
    const edited = editing();
    if (!edited && drawn !== block.textContent) void draw(block.textContent);
    box.hidden = edited;
    pre.hidden = !edited && fits;
  };

  const draw = async (source: string): Promise<void> => {
    drawn = source;
    const diagram = await renderMermaid(source);
    if (ended || drawn !== source) return;
    fits = showDiagram(box, diagram);
    for (const [name, value] of BUTTON) {
      if (fits) box.setAttribute(name, value);
      else box.removeAttribute(name);
    }
    settle();
  };

  const open = (): void => {
    const at = getPos();
    if (at === undefined) return;
    // Before the focus arrives: the cursor cannot be put in what is not shown.
    opening = true;
    settle();
    editor.commands.focus(at + 1);
  };
  // The press would take the focus to the box, or start a selection in it.
  box.addEventListener('mousedown', (event) => event.preventDefault());
  box.addEventListener('click', open);
  box.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    open();
  });

  // Every change of the selection or the focus is a transaction. A document put in another's place is
  // none, but it makes this view or updates it, and is in the editor by the end of the same task.
  const afterwards = (): void => queueMicrotask(settle);
  editor.on('transaction', settle);
  const stopTheme = onDiagramTheme(() => {
    drawn = null;
    settle();
  });
  afterwards();

  return {
    dom,
    contentDOM,
    update: (next) => {
      if (next.type !== block.type || next.attrs['language'] !== block.attrs['language'])
        return false;
      block = next;
      afterwards();
      return true;
    },
    stopEvent: (event) => event.target instanceof Node && box.contains(event.target),
    ignoreMutation: (mutation) =>
      mutation.type !== 'selection' && !contentDOM.contains(mutation.target),
    destroy: () => {
      ended = true;
      editor.off('transaction', settle);
      stopTheme();
    },
  };
};
