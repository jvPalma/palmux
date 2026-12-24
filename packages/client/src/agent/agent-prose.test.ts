// A reply as markdown that makes the browser fetch nothing by being shown.
//
// @vitest-environment jsdom
// happy-dom mis-walks what DOMPurify walks (see markdown-render.test.ts).

import { describe, expect, it } from 'vitest';
import { renderProse } from './agent-prose';

const rendered = async (text: string): Promise<DocumentFragment> => {
  const template = document.createElement('template');
  template.innerHTML = await renderProse(text);
  return template.content;
};

describe('renderProse', () => {
  it('renders markdown, and leaves a link to be followed', async () => {
    const prose = await rendered('**Done**, see [the docs](https://example.com/docs).');
    expect(prose.querySelector('strong')?.textContent).toBe('Done');
    expect(prose.querySelector('a')?.getAttribute('href')).toBe('https://example.com/docs');
  });

  it('runs nothing', async () => {
    const prose = await rendered('<img src=x onerror=alert(1)><script>alert(2)</script>Hi');
    expect(prose.querySelector('script')).toBeNull();
    expect(prose.querySelector('[onerror]')).toBeNull();
    expect(prose.textContent).toContain('Hi');
  });

  it('links to a remote image instead of loading it', async () => {
    const prose = await rendered('See ![the chart](https://example.com/chart.png?q=1).');
    const link = prose.querySelector('a');
    expect(link?.textContent).toBe('the chart');
    expect(link?.getAttribute('href')).toBe('https://example.com/chart.png?q=1');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(prose.querySelector('img')).toBeNull();
  });

  it('names an image that has no text by its address', async () => {
    const prose = await rendered('![](https://example.com/chart.png)');
    expect(prose.querySelector('a')?.textContent).toBe('https://example.com/chart.png');
  });

  it.each([
    '<img alt="x" src="//example.com/a.png">',
    '<img alt="x" srcset="https://example.com/a.png 1x">',
    '<picture><source srcset="https://example.com/a.png"><img alt="x"></picture>',
    '<video src="https://example.com/a.mp4" poster="https://example.com/a.png"></video>',
    '<audio src="https://example.com/a.mp3"></audio>',
    '<table background="https://example.com/a.png"><tr><td>x</td></tr></table>',
    '<p style="background: url(https://example.com/a.png)">x</p>',
    '<svg><image href="https://example.com/a.png"></image></svg>',
  ])('fetches nothing for %s', async (html) => {
    const prose = await rendered(html);
    for (const element of prose.querySelectorAll('*')) {
      for (const { name, value } of element.attributes) {
        const followed = element.tagName === 'A' && name === 'href';
        if (!followed) expect(value, `${element.tagName} ${name}`).not.toContain('example.com');
      }
    }
  });
});
