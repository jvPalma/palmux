// ── Colours for the formatted view's code blocks ──────────────────────────────
//
// The same tokenizer, grammars and theme as the source editor and the read-only viewer
// (markdown-code.ts). The viewer replaces a block's markup with the coloured one, which in a document
// being edited would throw away the text typed meanwhile. So the colours are decorations here: laid
// over the text, never part of it, and only over the very text they were computed from.

import { Extension } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { grammarFor } from './markdown-code';
import { onEditorProfile } from './monaco-theme';

/** A stretch of a block's text and the theme's class for it. */
interface Span {
  from: number;
  to: number;
  className: string;
}

const key = new PluginKey<DecorationSet>('codeColors');

export const CodeColors = Extension.create({
  name: 'codeColors',
  addProseMirrorPlugins: () => [
    new Plugin<DecorationSet>({
      key,
      state: {
        init: () => DecorationSet.empty,
        apply: (tr, shown) =>
          (tr.getMeta(key) as DecorationSet | undefined) ?? shown.map(tr.mapping, tr.doc),
      },
      props: { decorations: (state) => key.getState(state) },
      view: (view) => {
        const painter = new Painter(view);
        const stop = onEditorProfile(() => painter.repaint());
        void painter.paint();
        return {
          update: (_view, before) => {
            if (before.doc !== view.state.doc) void painter.paint();
          },
          destroy: () => {
            stop();
            painter.stopped = true;
          },
        };
      },
    }),
  ],
});

class Painter {
  stopped = false;
  /** Spans by grammar and text, of the blocks the document held at the last pass. */
  private known = new Map<string, Span[]>();
  /** Those blocks. While the document holds the same ones, their colours only move with them. */
  private painted: readonly ProseMirrorNode[] = [];

  constructor(private readonly view: EditorView) {}

  /** The theme changed, and with it the classes its colours have. */
  repaint(): void {
    this.known = new Map();
    this.painted = [];
    void this.paint();
  }

  async paint(): Promise<void> {
    const { doc } = this.view.state;
    const { known } = this;
    const blocks: { node: ProseMirrorNode; at: number; grammar: string }[] = [];
    doc.descendants((node, pos) => {
      const grammar = grammarOf(node);
      if (grammar !== null) blocks.push({ node, at: pos + 1, grammar });
      return !node.isTextblock;
    });
    const nodes = blocks.map(({ node }) => node);
    if (nodes.length === this.painted.length && nodes.every((n, i) => n === this.painted[i]))
      return;
    const painted = await Promise.all(
      blocks.map(async ({ node, at, grammar }) => {
        const text = node.textContent;
        const id = `${grammar}\n${text}`;
        return { at, id, spans: known.get(id) ?? (await tokenize(text, grammar)) };
      }),
    );
    // The text changed while this was computed: the pass that change started has the right one. And a
    // theme that changed meanwhile has emptied what is known.
    if (this.stopped || this.view.state.doc !== doc || this.known !== known) return;
    this.known = new Map(painted.map(({ id, spans }) => [id, spans]));
    this.painted = nodes;
    const decorations = painted.flatMap(({ at, spans }) =>
      spans.map(({ from, to, className }) =>
        Decoration.inline(at + from, at + to, { class: className }),
      ),
    );
    this.view.dispatch(this.view.state.tr.setMeta(key, DecorationSet.create(doc, decorations)));
  }
}

const grammarOf = (node: ProseMirrorNode): string | null => {
  const language: unknown = node.type.spec.code ? node.attrs['language'] : null;
  return typeof language === 'string' && language !== ''
    ? grammarFor(language.toLowerCase())
    : null;
};

/** The coloured stretches of a text, or none when they cannot be laid over it exactly. */
async function tokenize(text: string, grammar: string): Promise<Span[]> {
  try {
    const { getMonaco } = await import('./monaco-loader');
    // Monaco draws a tab as up to four spaces. One keeps every character at its own place.
    const html = await getMonaco().editor.colorize(text.replaceAll('\t', ' '), grammar, {});
    return spansOf(html, text.length);
  } catch {
    // A grammar that fails leaves the plain text, as in the viewer.
    return [];
  }
}

function spansOf(html: string, length: number): Span[] {
  const box = document.createElement('template');
  box.innerHTML = html;
  const spans: Span[] = [];
  let at = 0;
  const walk = (parent: Node, className: string): void => {
    for (const child of parent.childNodes) {
      if (child instanceof Element) {
        if (child.tagName === 'BR') at += 1;
        else walk(child, child.className);
      } else {
        const from = at;
        at += child.textContent?.length ?? 0;
        // `mtk1` is the theme's plain text, which the block's own colour already is.
        if (className !== '' && className !== 'mtk1' && at > from) {
          spans.push({ from, to: at, className });
        }
      }
    }
  };
  walk(box.content, '');
  // Every line ends in a break, the last one too.
  return at === length + 1 || at === length ? spans : [];
}
