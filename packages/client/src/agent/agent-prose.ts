// ── A reply of the agent, as HTML ─────────────────────────────────────────────
//
// The markdown viewer's renderer (sanitized; with no file to resolve them against, relative links
// are inert), and one rule of the chat's own: showing a reply must make the browser fetch nothing.
// The owner opens a document on purpose, but a reply appears by itself, and an agent that read a
// hostile page can be talked into writing what it knows into the address of an image. So a remote
// image is a link, and whatever else loads on its own goes.

import { renderMarkdown } from '../panes/markdown-render';

export async function renderProse(text: string): Promise<string> {
  const template = document.createElement('template');
  template.innerHTML = await renderMarkdown(text);
  const { content } = template;
  for (const element of content.querySelectorAll('svg, video, audio, source')) element.remove();
  for (const element of content.querySelectorAll('[srcset], [style], [background]')) {
    for (const name of ['srcset', 'style', 'background']) element.removeAttribute(name);
  }
  for (const image of content.querySelectorAll('img')) {
    const src = image.getAttribute('src');
    if (src === null || src.startsWith('data:')) continue;
    const link = document.createElement('a');
    link.href = src;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = image.alt || src;
    image.replaceWith(link);
  }
  return template.innerHTML;
}
