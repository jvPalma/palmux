// The HTML Read view's wrapper document, parsed by jsdom: the escaping is right only if a real HTML
// parser reads the file's text back as it was.
//
// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import { htmlWrapper } from './html-preview';

const parse = (markup: string): Document => new DOMParser().parseFromString(markup, 'text/html');
const frameOf = (text: string): HTMLIFrameElement => {
  const frames = parse(htmlWrapper(text)).querySelectorAll('iframe');
  expect(frames).toHaveLength(1);
  return frames[0] as HTMLIFrameElement;
};

describe('htmlWrapper', () => {
  it('sets the policy before anything of the file', () => {
    const wrapper = htmlWrapper('<img src="/ping">');
    expect(wrapper).toMatch(
      /^<!doctype html><html><head><meta http-equiv="Content-Security-Policy" /,
    );
    const meta = parse(wrapper).head.firstElementChild;
    expect(meta?.getAttribute('http-equiv')).toBe('Content-Security-Policy');
    expect((meta?.getAttribute('content') ?? '').split('; ')).toEqual([
      "default-src 'none'",
      "script-src 'unsafe-inline'",
      "style-src 'unsafe-inline'",
      'img-src data: blob:',
      'font-src data:',
      'media-src data: blob:',
      "frame-src 'none'",
      "form-action 'none'",
      "base-uri 'none'",
    ]);
  });

  it('puts the file in a second frame that may run scripts and nothing else', () => {
    expect(frameOf('<p>x</p>').getAttribute('sandbox')).toBe('allow-scripts');
  });

  it.each([
    'say "hello"',
    'a & b &amp; &quot; &lt;tag&gt;',
    '"></iframe><img src="/ping">',
    '</iframe></body></html><script>fetch("/files/list")</script>',
    "<!doctype html>\n<html>\n  <body data-x='1'>é 漢</body>\n</html>\n",
    '',
  ])('carries %j to the inner frame unchanged', (text) => {
    expect(frameOf(text).getAttribute('srcdoc')).toBe(text);
  });
});
