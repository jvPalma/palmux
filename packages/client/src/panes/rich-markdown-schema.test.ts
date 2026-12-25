import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, it } from 'vitest';
import { loadMarkdown, reconcile } from './markdown-reconcile';
import { markdownCodec, richExtensions } from './rich-markdown-schema';

describe('text pasted from the clipboard', () => {
  let editor: Editor | undefined;
  afterEach(() => editor?.destroy());

  /** The file once `text` is pasted into an empty one. */
  const pasted = (text: string): string | null => {
    editor = new Editor({ extensions: richExtensions() });
    const codec = markdownCodec(editor.schema);
    const { doc, source } = loadMarkdown(codec, '')!;
    editor.commands.setContent(doc.toJSON());
    editor.view.pasteText(text, new Event('paste') as ClipboardEvent);
    return reconcile(codec, source, editor.state.doc);
  };

  it.each([
    'see README.md and run build.sh, then src/main.rs',
    'see https://a.example/x_y now',
    'write to ana@a.example or www.a.example',
  ])('is written as it was: %s', (text) => {
    expect(pasted(text)).toBe(`${text}\n`);
  });
});
