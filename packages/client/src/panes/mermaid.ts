// ── Mermaid diagrams ──────────────────────────────────────────────────────────
//
// A `mermaid` code block as a drawing, for the markdown viewer and the formatted editor. The library is
// a large chunk, fetched when a document holds its first such block.
//
// A document is not trusted. The library runs in its strict mode and takes no setting from the
// document, and its drawing is sanitised to bare SVG with no link in it. That alone does not keep a
// diagram from loading anything: the library draws in the page, to measure, before it hands its drawing
// over, and by then a picture in it has been requested. So what the library has READ is looked at
// first, and a diagram that names something to load is not drawn.

import type { Mermaid } from 'mermaid';
import { onEditorProfile } from './monaco-theme';
import './rich-markdown.css';

export type Diagram = { svg: string } | { error: string };

type Parsed = Awaited<ReturnType<Mermaid['mermaidAPI']['getDiagramFromText']>>;

const LOADS = 'This diagram names something to load from outside it, so it is not drawn.';

/** A style that makes the browser load something. `url(#part)` is a part of the drawing itself. */
const LOADING_STYLE = /@import|(?<![\w-])(?:url|src|(?:-webkit-)?image-set)\((?!["'\s]*#)/i;

const namesLoadingStyle = (text: string): boolean =>
  LOADING_STYLE.test(
    text
      .replace(/\\([\da-f]{1,6})\s?/gi, (escape, hex: string) => {
        const code = parseInt(hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : escape;
      })
      .replaceAll('\\', ''),
  );

/** Whether the library would fetch something to draw this: a picture, an icon, or by a style. */
function loads({ db, text }: Parsed): boolean {
  const read = db as {
    getData?: () => { nodes?: { img?: unknown }[] };
    getActors?: () => Map<string, { properties?: { icon?: unknown } | null }>;
  };
  return (
    namesLoadingStyle(text) ||
    (read.getData?.().nodes ?? []).some((node) => node.img !== undefined) ||
    [...(read.getActors?.().values() ?? [])].some((actor) => actor.properties?.icon !== undefined)
  );
}

/**
 * The source with its html made text. Labels are drawn as text, so a tag has no use but a line break,
 * and one the library strips would join what stands on either side of it after it was looked at.
 */
const withoutHtml = (source: string): string =>
  source.replace(/<<[\w\s-]+>>|<br\s*\/?>|<(?=[a-z!?/])/gi, (match) =>
    match === '<' ? '#lt;' : match,
  );

/** What tells the parts of a chart apart, in the order they are handed out. */
const SERIES = 'blue green orange purple cyan yellow red magenta lime light-blue pink gray'.split(
  ' ',
);

/** The app's colours under the library's names, where its own guess from the first few is unreadable. */
function themeVariables(): Record<string, unknown> {
  const page = getComputedStyle(document.documentElement);
  const token = (name: string): string => page.getPropertyValue(`--${name}`).trim();
  const [text, subtext, accent] = [token('t-text'), token('t-subtext'), token('t-accent')];
  const [base, mantle, surface] = [token('t-base'), token('t-mantle'), token('t-surface')];
  const series = SERIES.map((name) => token(`tab-c-${name}`));
  const ink = SERIES.map((name) => token(`tab-c-${name}-ink`));
  const each = (name: string, colors: string[], first = 0): Record<string, string> =>
    Object.fromEntries(colors.map((color, i) => [`${name}${i + first}`, color]));
  return {
    darkMode: page.getPropertyValue('color-scheme').trim() !== 'light',
    fontFamily: getComputedStyle(document.body).fontFamily,
    background: base,
    primaryColor: surface,
    primaryTextColor: text,
    primaryBorderColor: accent,
    secondaryColor: mantle,
    secondaryTextColor: text,
    secondaryBorderColor: subtext,
    tertiaryColor: mantle,
    tertiaryTextColor: text,
    tertiaryBorderColor: subtext,
    lineColor: subtext,
    textColor: text,
    edgeLabelBackground: mantle,
    noteBkgColor: mantle,
    noteTextColor: text,
    noteBorderColor: token('t-accent-alt'),
    doneTaskBkgColor: mantle,
    doneTaskBorderColor: subtext,
    critBkgColor: surface,
    critBorderColor: token('tab-c-red'),
    archEdgeColor: subtext,
    archEdgeArrowColor: subtext,
    archGroupBorderColor: subtext,
    ...each('cScale', series),
    ...each('cScaleLabel', ink),
    ...each('git', series.slice(0, 8)),
    ...each('gitBranchLabel', ink.slice(0, 8)),
    ...each('pie', series, 1),
    pieOpacity: '1',
    pieSectionTextColor: ink[0],
    pieStrokeColor: base,
    pieOuterStrokeColor: base,
    xyChart: { plotColorPalette: series.join(',') },
  };
}

/** Call `cb` when the colours a diagram is drawn in have changed. */
export function onDiagramTheme(cb: () => void): () => void {
  let drawn = JSON.stringify(themeVariables());
  // Every reconnect publishes the palette again, changed or not.
  return onEditorProfile(() => {
    const now = JSON.stringify(themeVariables());
    if (now === drawn) return;
    drawn = now;
    cb();
  });
}

let count = 0;
let configured = '';
let turn: Promise<unknown> = Promise.resolve();

/** The drawing of a diagram's source, or why there is none. Never rejects. */
export function renderMermaid(source: string): Promise<Diagram> {
  // One after the other: the library has one configuration, and a new theme must not reach the middle
  // of a drawing.
  const drawing = turn.then(() => draw(source));
  turn = drawing;
  return drawing;
}

async function draw(source: string): Promise<Diagram> {
  const bench = document.createElement('div');
  try {
    const [{ default: mermaid }, { default: DOMPurify }] = await Promise.all([
      import('mermaid'),
      import('dompurify'),
    ]);
    const variables = themeVariables();
    const theme = JSON.stringify(variables);
    if (theme !== configured) {
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: 'base',
        look: 'classic',
        themeVariables: variables,
        htmlLabels: false,
        suppressErrorRendering: true,
        // Every setting there is, so a document can change none: some are written into styles. The
        // one that would let html into the labels has no default, so it is named. The library drops
        // a name it does not know.
        secure: [...Object.keys(mermaid.mermaidAPI.defaultConfig), 'htmlLabels'],
      });
      configured = theme;
    }
    const text = withoutHtml(source);
    // The library's own limit, which it keeps only when it draws.
    if (text.length > (mermaid.mermaidAPI.defaultConfig.maxTextSize ?? Infinity)) {
      return { error: 'This diagram is too large to draw.' };
    }
    if (loads(await mermaid.mermaidAPI.getDiagramFromText(text))) return { error: LOADS };
    // In the page, or nothing has a size to measure, but out of its flow and its sight. Some
    // diagrams are as wide as the box they are drawn in: the reading column's width.
    bench.style.cssText =
      'position:fixed;top:0;left:0;width:820px;visibility:hidden;pointer-events:none';
    document.body.append(bench);
    count += 1;
    const { svg } = await mermaid.render(`palmux-diagram-${count}`, text, bench);
    const clean = DOMPurify.sanitize(svg, {
      USE_PROFILES: { svg: true, svgFilters: true },
      RETURN_DOM_FRAGMENT: true,
    });
    const drawing = clean.querySelector('svg');
    if (!drawing) return { error: 'The diagram is empty.' };
    for (const el of drawing.querySelectorAll('*')) {
      for (const { name, value } of [...el.attributes]) {
        if (/(?:^|:)href$/i.test(name) && !value.startsWith('#')) el.removeAttribute(name);
      }
      if (el.localName !== 'a') continue;
      // A link holds the place of what it wraps: the group it becomes keeps it.
      const group = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      for (const { name, value } of el.attributes) group.setAttribute(name, value);
      group.append(...el.childNodes);
      el.replaceWith(group);
    }
    const written = drawing.outerHTML;
    return namesLoadingStyle(written) ? { error: LOADS } : { svg: written };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    bench.remove();
  }
}

/** Put a diagram in `box`, or the reason there is none, and answer whether it could be drawn. */
export function showDiagram(box: HTMLElement, diagram: Diagram): boolean {
  if ('svg' in diagram) {
    box.innerHTML = diagram.svg;
    return true;
  }
  const reason = document.createElement('p');
  reason.className = 'md-diagram-error';
  reason.setAttribute('role', 'alert');
  reason.textContent = diagram.error;
  box.replaceChildren(reason);
  return false;
}
