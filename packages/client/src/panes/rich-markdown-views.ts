// ── What the formatted view draws and does beyond its markup ──────────────────
//
// The document holds every address as the author wrote it, so that it is written back unchanged. Only
// what is on screen is resolved: a picture's `src`, and where a click on a link goes.

import type { NodeViewRenderer } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import {
  decodeTarget,
  isAnchor,
  isExternal,
  isMd,
  MD_FILE_URL,
  resolveRelative,
} from './markdown-render';
import { diagramView } from './rich-markdown-diagram';
import type { RichNodeViews } from './rich-markdown-schema';

/** Node views for the document at `path`. */
export const richNodeViews = (path: string): RichNodeViews => ({
  image: imageView(path),
  codeBlock: codeBlockView,
});

const imageView =
  (path: string): NodeViewRenderer =>
  ({ node }) => {
    const dom = document.createElement('img');
    const draw = ({ attrs }: ProseMirrorNode): void => {
      const src = String(attrs['src'] ?? '');
      const remote = isExternal(src) || src.startsWith('data:');
      dom.src = remote ? src : MD_FILE_URL(resolveRelative(path, decodeTarget(src)));
      dom.alt = String(attrs['alt'] ?? '');
      dom.title = String(attrs['title'] ?? '');
    };
    draw(node);
    return {
      dom,
      update: (next) => {
        if (next.type !== node.type) return false;
        draw(next);
        return true;
      },
    };
  };

const codeBlockView: NodeViewRenderer = (props) => {
  const { node } = props;
  if (node.attrs['language'] === 'mermaid') return diagramView(props);
  const dom = document.createElement('pre');
  const contentDOM = document.createElement('code');
  const language: unknown = node.attrs['language'];
  if (language) contentDOM.className = `language-${String(language)}`;
  dom.append(contentDOM);
  return {
    dom,
    contentDOM,
    update: (next) => next.type === node.type && next.attrs['language'] === language,
  };
};

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const OPENS = /^(?:https?|mailto|tel):/i;

/**
 * A click on a link in the document at `path`: a markdown file opens through `onOpenFile`, anything
 * else beside the app. A click that asks for a new window (a middle one, or with a modifier) gets the
 * file itself in one, as in the viewer.
 */
export function followLink(
  event: MouseEvent,
  path: string,
  onOpenFile: (path: string) => void,
): boolean {
  const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
  if (!link) return false;
  // Never the browser's own answer: an authored address is relative to the document, not to the app.
  event.preventDefault();
  // The end of a drag that selected the link's text.
  if (document.getSelection()?.isCollapsed === false) return false;
  const href = link.getAttribute('href') ?? '';
  if (href === '' || isAnchor(href)) return false;
  if (SCHEME.test(href)) {
    if (OPENS.test(href)) openBeside(href);
    return true;
  }
  const target = resolveRelative(path, decodeTarget(href.split('#')[0] ?? ''));
  const plain =
    event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
  if (isMd(href) && plain) onOpenFile(target);
  else openBeside(MD_FILE_URL(target));
  return true;
}

const openBeside = (url: string): void => void window.open(url, '_blank', 'noopener,noreferrer');
