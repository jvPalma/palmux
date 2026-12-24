// @vitest-environment jsdom
//
// Drawing a Mermaid block: what reaches the page, what the library is told, and when it is loaded at
// all. The library reads the sources here as it does in the app, but it cannot draw: it measures text
// with a real layout, which jsdom has none of. Its drawing is whatever a test says it is. DOMPurify is
// the real one, so jsdom (see markdown-render.test.ts).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderDiagrams } from './markdown-render';
import { onDiagramTheme, renderMermaid } from './mermaid';
import { applyThemeTokens, COLOR_PROFILES } from '../settings/themes';

const lib = vi.hoisted(() => ({ loads: 0, initialize: vi.fn(), render: vi.fn() }));
vi.mock('mermaid', async (importOriginal) => {
  lib.loads += 1;
  const { default: mermaid } = await importOriginal<typeof import('mermaid')>();
  lib.initialize.mockImplementation(mermaid.initialize);
  return {
    default: { initialize: lib.initialize, render: lib.render, mermaidAPI: mermaid.mermaidAPI },
  };
});

const FLOW = 'flowchart LR\n  A --> B';
const drawn = (inside = '<g><rect width="10" height="10"/><text>A</text></g>') =>
  `<svg id="x" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${inside}</svg>`;

beforeEach(() => {
  open = new AbortController();
  applyThemeTokens(COLOR_PROFILES[0]!);
  lib.initialize.mockClear();
  lib.render.mockReset().mockResolvedValue({ svg: drawn() });
});
afterEach(() => {
  open.abort();
  document.body.innerHTML = '';
});

/** The document is on screen until this ends. */
let open: AbortController;

const page = (html: string): HTMLElement => {
  document.body.innerHTML = `<div id="page">${html}</div>`;
  return document.getElementById('page')!;
};
const svgOf = async (source: string): Promise<Element> => {
  const result = await renderMermaid(source);
  if (!('svg' in result)) throw new Error(`not drawn: ${result.error}`);
  const box = document.createElement('div');
  box.innerHTML = result.svg;
  return box.firstElementChild!;
};

// First in the file: a module once loaded stays loaded.
describe('a document with no diagram', () => {
  it('does not load the library', async () => {
    const root = page('<pre><code class="language-ts">const a = 1;</code></pre><p>mermaid</p>');
    await renderDiagrams(root, open.signal);
    expect(lib.loads).toBe(0);
    expect(root.querySelector('svg')).toBeNull();
  });
});

describe('a diagram in the viewer', () => {
  const block = (source: string) => `<pre><code class="language-mermaid">${source}</code></pre>`;

  it('is drawn in the place of its source', async () => {
    const root = page(`<p>before</p>${block(FLOW)}<p>after</p>`);
    await renderDiagrams(root, open.signal);
    expect(lib.render.mock.calls[0]?.[1]).toBe(FLOW);
    expect(root.querySelector('svg text')?.textContent).toBe('A');
    expect(root.querySelector('pre')?.hidden).toBe(true);
    expect(root.querySelector('svg')?.closest('p')).toBeNull();
  });

  it('shows the source and the error when it does not parse, and draws the others', async () => {
    const root = page(block('flowchart LR\n  A --') + block(FLOW));
    await renderDiagrams(root, open.signal);
    const [bad, good] = root.querySelectorAll('pre');
    expect(bad?.hidden).toBe(false);
    expect(bad?.textContent).toContain('A --');
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('Parse error');
    expect(good?.hidden).toBe(true);
    expect(root.querySelectorAll('svg')).toHaveLength(1);
  });

  it('is drawn anew in its place when the theme changes, while it is on screen', async () => {
    const root = page(block(FLOW));
    await renderDiagrams(root, open.signal);
    const texts = () => [...root.querySelectorAll('svg')].map((svg) => svg.textContent);
    lib.render.mockResolvedValue({ svg: drawn('<text>again</text>') });
    applyThemeTokens(COLOR_PROFILES[1]!);
    await vi.waitFor(() => expect(texts()).toEqual(['again']));
    open.abort();
    applyThemeTokens(COLOR_PROFILES[2]!);
    await renderMermaid(FLOW); // its turn comes after any drawing asked for before it
    expect(lib.render).toHaveBeenCalledTimes(3);
  });

  it('is not drawn into a document that is gone', async () => {
    const root = page(block(FLOW));
    const drawing = renderDiagrams(root, open.signal);
    open.abort();
    await drawing;
    expect(root.querySelector('svg')).toBeNull();
    expect(root.querySelector('pre')?.hidden).toBe(false);
  });

  it('is said to have failed when the library cannot be loaded or gives nothing', async () => {
    lib.render.mockResolvedValueOnce({ svg: '' });
    const root = page(block(FLOW));
    await renderDiagrams(root, open.signal);
    expect(root.querySelector('pre')?.hidden).toBe(false);
    expect(root.querySelector('[role="alert"]')?.textContent).not.toBe('');
  });
});

describe('what reaches the page', () => {
  it('has no script and no handler', async () => {
    lib.render.mockResolvedValue({
      svg: drawn('<script>steal()</script><g onclick="steal()"><text>A</text></g>'),
    });
    const svg = await svgOf(FLOW);
    expect(svg.querySelector('script')).toBeNull();
    expect(svg.querySelector('[onclick]')).toBeNull();
    expect(svg.textContent).toBe('A');
  });

  it('has no link, no picture and no html', async () => {
    lib.render.mockResolvedValue({
      svg: drawn(
        '<a xlink:href="https://a.example/x" href="https://a.example/x" transform="translate(5, 6)"><text>A</text></a>' +
          '<image href="https://a.example/x.png"/><image xlink:href="https://a.example/x.png"/>' +
          '<foreignObject><img src="https://a.example/x.png"></foreignObject>',
      ),
    });
    const svg = await svgOf(FLOW);
    expect(svg.outerHTML).not.toContain('a.example');
    expect(svg.querySelector('a')).toBeNull();
    // What the link wrapped is where the link put it.
    expect(svg.querySelector('text')?.closest('[transform="translate(5, 6)"]')).not.toBeNull();
  });

  it('keeps the arrows, which point at parts of the drawing itself', async () => {
    lib.render.mockResolvedValue({
      svg: drawn('<style>#x .edge{stroke:#333;}</style><path marker-end="url(#arrow)" d="M0 0"/>'),
    });
    const svg = await svgOf(FLOW);
    expect(svg.querySelector('path')?.getAttribute('marker-end')).toBe('url(#arrow)');
    expect(svg.querySelector('style')?.textContent).toContain('stroke:#333');
  });

  it('is nothing at all when a style in it would load something', async () => {
    for (const inside of [
      '<style>#x{background:url(https://a.example/x.png)}</style>',
      '<rect style="fill:url(&quot;https://a.example/x.svg#a&quot;)"/>',
      '<rect filter="url(//a.example/x.svg#a)"/>',
    ]) {
      lib.render.mockResolvedValue({ svg: drawn(inside) });
      expect(await renderMermaid(FLOW), inside).toHaveProperty('error');
    }
  });
});

// The library draws in the page to measure, so by the time its drawing can be cleaned the request is
// gone. What would make one is found in what the library read, before.
describe('a source that would load something', () => {
  const X = 'https://a.example/x.png';
  it.each([
    ['a picture shape', `flowchart LR\n  A@{ img: "${X}", label: "x" }`],
    ['one with its name escaped', `flowchart LR\n  A@{ "\\x69mg": "${X}" }`],
    ['one named by an alias', `flowchart LR\n  A@{ label: &k img, *k : "${X}" }`],
    ['one named around a comment', `flowchart LR\n  A@{ im%%{x}%%g: "${X}" }`],
    ['one in another theme', `---\nconfig:\n  theme: dark\n---\nflowchart LR\n  A@{ img: "${X}" }`],
    ['an icon', `sequenceDiagram\n  participant A\n  properties A: {"icon": "${X}"}`],
    [
      'one with its name escaped',
      `sequenceDiagram\n  participant A\n  properties A: {"\\u0069con": "x"}`,
    ],
    ['a style', `stateDiagram-v2\n  A --> B\n  style A background:url(${X})`],
    ['a class', 'stateDiagram-v2\n  A --> B\n  classDef x fill:URL( "//a.example/x.svg" )'],
    ['an escaped style', `stateDiagram-v2\n  A --> B\n  style A background:u\\72l(${X})`],
    [
      'a style around a comment',
      `stateDiagram-v2\n  A --> B\n  style A background:u%%{x}%%rl(${X})`,
    ],
    ['an image set', `stateDiagram-v2\n  A --> B\n  style A background:image-set("${X}" 1x)`],
  ])('is not drawn: %s', async (_name, source) => {
    const result = await renderMermaid(source);
    expect(lib.render).not.toHaveBeenCalled();
    expect(result).toEqual({ error: expect.stringContaining('load') as string });
  });

  it.each([
    ['a name that ends in url', 'sequenceDiagram\n  A->>B: getUrl(id)'],
    ['an icon of the library', 'flowchart LR\n  A@{ icon: "fa:user", label: "img: x" }'],
    ['a click on an address, which is taken out after', `flowchart LR\n  A\n  click A "${X}"`],
    ['a gradient of its own', 'stateDiagram-v2\n  A --> B\n  style A fill:url(#part)'],
  ])('is drawn when it only looks like one: %s', async (_name, source) => {
    expect(await renderMermaid(source)).toHaveProperty('svg');
  });

  it('is not even read when it is larger than the library draws', async () => {
    const result = await renderMermaid(`${FLOW}\n%% ${'x'.repeat(50_000)}`);
    expect(result).toEqual({ error: expect.stringContaining('too large') as string });
    expect(lib.render).not.toHaveBeenCalled();
  });

  it('has its html drawn as the text it is, but for a line break', async () => {
    await renderMermaid(
      `flowchart LR\n  A["one<br>two <img alt='>' src=${X}>"] --> B["ic<!-- -->on"]`,
    );
    expect(lib.render.mock.calls[0]?.[1]).toBe(
      `flowchart LR\n  A["one<br>two #lt;img alt='>' src=${X}>"] --> B["ic#lt;!-- -->on"]`,
    );
    await renderMermaid('classDiagram\n  class A {\n    <<interface>>\n  }\n  A <|-- B');
    expect(lib.render.mock.calls[1]?.[1]).toContain('<<interface>>');
  });
});

describe('what the library is told', () => {
  const config = () => lib.initialize.mock.calls.at(-1)?.[0] as Record<string, unknown>;

  it('runs strict, never by itself, in the theme of the app', async () => {
    applyThemeTokens(COLOR_PROFILES[3]!);
    await renderMermaid(FLOW);
    expect(config()).toMatchObject({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      htmlLabels: false,
      suppressErrorRendering: true,
    });
    const token = (name: string) => document.documentElement.style.getPropertyValue(name);
    expect(config()['themeVariables']).toMatchObject({
      background: token('--t-base'),
      primaryTextColor: token('--t-text'),
    });
  });

  it('takes no setting from a document', async () => {
    const { default: mermaid } = await import('mermaid');
    applyThemeTokens(COLOR_PROFILES[2]!);
    await renderMermaid(FLOW);
    const before = JSON.stringify(mermaid.mermaidAPI.getConfig());
    const wanted = {
      theme: 'forest',
      themeCSS: 'g{fill:red}',
      themeVariables: { primaryColor: 'red' },
      fontFamily: 'x',
      altFontFamily: 'x}svg{background:url(https://a.example/x.png)',
      dompurifyConfig: { ADD_TAGS: ['image'] },
      htmlLabels: true,
      securityLevel: 'loose',
      flowchart: { htmlLabels: true, curve: 'step' },
    };
    const init = `%%{init: ${JSON.stringify(wanted).replaceAll('"', "'")}}%%\n`;
    const matter = `---\nconfig: ${JSON.stringify(wanted)}\n---\n`;
    for (const source of [init + FLOW, matter + FLOW]) {
      await mermaid.mermaidAPI.parse(source);
      expect(JSON.stringify(mermaid.mermaidAPI.getConfig())).toBe(before);
    }
  });

  it('is told of a new theme, and so is whoever has a diagram on the page', async () => {
    applyThemeTokens(COLOR_PROFILES[1]!);
    await renderMermaid(FLOW);
    const before = config()['themeVariables'];
    const redraw = vi.fn();
    const stop = onDiagramTheme(redraw);
    // Every reconnect publishes the palette again.
    applyThemeTokens(COLOR_PROFILES[1]!);
    expect(redraw).not.toHaveBeenCalled();
    applyThemeTokens(COLOR_PROFILES[2]!);
    expect(redraw).toHaveBeenCalledTimes(1);
    await renderMermaid(FLOW);
    expect(config()['themeVariables']).not.toEqual(before);
    stop();
    applyThemeTokens(COLOR_PROFILES[1]!);
    expect(redraw).toHaveBeenCalledTimes(1);
  });

  it('draws one at a time, each under a name of its own', async () => {
    const finish: (() => void)[] = [];
    lib.render.mockImplementation(
      () => new Promise((resolve) => finish.push(() => resolve({ svg: drawn() }))),
    );
    const both = Promise.all([renderMermaid(FLOW), renderMermaid(FLOW)]);
    await vi.waitFor(() => expect(finish).toHaveLength(1));
    finish[0]?.();
    await vi.waitFor(() => expect(finish).toHaveLength(2));
    finish[1]?.();
    await both;
    const [first, second] = lib.render.mock.calls.map((call) => call[0] as string);
    expect(first).not.toBe(second);
    // What it measured in is gone from the page.
    expect(document.body.children).toHaveLength(0);
  });
});
