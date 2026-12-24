// ── Formatted markdown editor ─────────────────────────────────────────────────
//
// Read on a markdown file: the document formatted and edited in place, over the same buffer as Edit
// (rich-markdown-buffer.ts), so a save, a conflict and a change on disk are the source editor's to
// handle and mean the same in both. A document that a formatted edit would change where the owner did
// not touch it is shown by the read-only viewer instead, from the same buffer.
//
// It is a chunk of its own, loaded when a markdown file is first shown in Read.

import { EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { TabMeta } from '@palmux/shared';
import { useMarkdownFontPx } from '../settings/markdown-font-size';
import type { RichBufferApi } from './EditorPane';
import { registerEditor, unregisterEditor } from './editor-registry';
import { MarkdownPane } from './MarkdownPane';
import { bindBuffer, type BufferBinding } from './rich-markdown-buffer';
import { CodeColors } from './rich-markdown-colors';
import { richKeys } from './rich-markdown-keys';
import { richExtensions } from './rich-markdown-schema';
import { followLink, richNodeViews } from './rich-markdown-views';
import './rich-markdown.css';

export interface RichMarkdownEditorProps {
  /** The file tab's buffer. */
  api: RichBufferApi;
  /** The document's path, which its relative links and pictures start from. One per instance. */
  path: string;
  /** The tab a key of the extra-keys bar is for. */
  tabId: string;
  /** The view is on screen. */
  visible: boolean;
  /** The view is on screen in the focused pane: only then are Ctrl+S and the bar's keys for it. */
  focused: boolean;
  /** Follow a relative link to a markdown file. */
  onOpenFile: (path: string) => void;
  /** Said for every text the view takes: whether it can be edited here, or is shown read-only. */
  onKeeps: (keeps: boolean) => void;
}

export const RichMarkdownEditor = ({
  api,
  path,
  tabId,
  visible,
  focused,
  onOpenFile,
  onKeeps,
}: RichMarkdownEditorProps) => {
  const fontPx = useMarkdownFontPx();
  const [refused, setRefused] = useState<string | null>(null);
  const latest = useRef({ onOpenFile, onKeeps });
  latest.current = { onOpenFile, onKeeps };
  const bindingRef = useRef<BufferBinding | null>(null);

  // Made once: a new option object on every render would rebuild the editor's view.
  const [options] = useState(() => {
    const onClick = (_view: unknown, event: MouseEvent): boolean =>
      followLink(event, path, (target) => latest.current.onOpenFile(target));
    return {
      extensions: [...richExtensions(richNodeViews(path)), CodeColors],
      injectCSS: false,
      editorProps: {
        attributes: {
          class: 'md-body rich-md',
          'aria-label': 'Formatted document',
          'data-testid': 'rich-markdown',
          // Names, paths and commands would all be underlined.
          spellcheck: 'false',
        },
        handleDOMEvents: { click: onClick, auxclick: onClick },
      },
    };
  });
  const editor = useEditor(options);

  // Layout effects: the document is there, or the read-only view is, before the first paint.
  useLayoutEffect(() => {
    // The hook ends an editor whose commit took more than a tick to come, and makes another at once.
    if (editor.isDestroyed) return;
    const binding = bindBuffer(editor, api, (text) => {
      setRefused(text);
      latest.current.onKeeps(text === null);
    });
    bindingRef.current = binding;
    return () => {
      bindingRef.current = null;
      binding.end();
    };
  }, [editor, api]);
  useLayoutEffect(() => {
    if (visible) bindingRef.current?.show();
    else bindingRef.current?.hide();
  }, [visible, editor, api]);

  useEffect(() => {
    if (!focused) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        api.save();
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [focused, api]);

  const editable = refused === null;
  useEffect(() => {
    if (!focused || !editable) return;
    registerEditor(tabId, richKeys(editor));
    return () => unregisterEditor(tabId);
  }, [focused, editable, tabId, editor]);

  const tab = useMemo<TabMeta>(() => ({ id: path, kind: 'markdown', url: path }), [path]);
  return (
    <>
      {refused !== null && (
        <MarkdownPane
          tab={tab}
          onChangePath={onOpenFile}
          embedded
          visible={visible}
          source={refused}
        />
      )}
      {/* Kept while the read-only view stands in: the text may allow it again. */}
      <EditorContent
        editor={editor}
        className="md-scroll"
        hidden={refused !== null}
        style={{ '--md-font-size': `${fontPx}px` } as CSSProperties}
      />
    </>
  );
};
