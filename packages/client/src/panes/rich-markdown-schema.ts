// ── The formatted view's document, and its two-way road to markdown ───────────
//
// One list of extensions gives the editor its schema and the serialiser its rules, so what the view
// can hold and what can be written are the same thing. The library's own rules are kept wherever
// they read and write the same markdown. The ones replaced here lost something the author wrote: a
// linked picture's link, a wrapped line, a fence inside a fence, or a plain `snake_case` that came
// back as `snake\_case`.

import {
  decodeHtmlEntities,
  flattenExtensions,
  getSchema,
  Node,
  type AnyExtension,
  type JSONContent,
  type MarkdownParseHelpers,
  type MarkdownRendererHelpers,
  type MarkdownToken,
  type MarkdownTokenizer,
  type NodeViewRenderer,
  type RenderContext,
} from '@tiptap/core';
import type { Node as ProseMirrorNode, Schema } from '@tiptap/pm/model';
import { Image } from '@tiptap/extension-image';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { renderTableToMarkdown, Table, TableKit } from '@tiptap/extension-table';
import { MarkdownManager } from '@tiptap/markdown';
import StarterKit from '@tiptap/starter-kit';
import {
  Marked,
  Tokenizer,
  type MarkedToken,
  type Token,
  type TokenizerObject,
  type Tokens,
  type TokensList,
} from 'marked';
import {
  isBareLink,
  MAX_TEXT_BYTES,
  sameContent,
  SrcIndex,
  type MarkdownCodec,
} from './markdown-reconcile';

/** How the view draws the nodes that are more than their markup; the schema alone needs none. */
export interface RichNodeViews {
  image: NodeViewRenderer;
  codeBlock: NodeViewRenderer;
}

/**
 * A line break in the source that is no break on the page. As a newline in the text it would show as
 * a break here, and the first key typed in the paragraph would make it one: ProseMirror reads the
 * paragraph back from the DOM and turns a newline into its line-break node.
 */
const SoftBreak = Node.create({
  name: 'softBreak',
  group: 'inline',
  inline: true,
  selectable: false,
  parseHTML: () => [{ tag: 'span[data-soft-break]' }],
  renderHTML: () => ['span', { 'data-soft-break': '' }, ' '],
  renderText: () => ' ',
});

// ── Reading ───────────────────────────────────────────────────────────────────

// The library's own tokenizers split all of the text that is left at every block, and look at every
// paragraph for one that starts inside it (the parser ends a paragraph at a list or a table by
// itself). A long document would take time by the square of its length on each save.
const libraryTable = Table.config.markdownTokenizer as MarkdownTokenizer;
const TABLE_TOKENIZER: MarkdownTokenizer = {
  ...libraryTable,
  start: () => -1,
  tokenize(src, tokens, lexer) {
    const table = libraryTable.tokenize(src, tokens, lexer) as Tokens.Table | undefined;
    if (!table) return undefined;
    // It also takes the line right under the table, which would then be in no block at all.
    const raw = src.split('\n', table.rows.length + 2).join('\n');
    return { ...(table as MarkdownToken), raw };
  },
};
const libraryTasks = TaskList.config.markdownTokenizer as MarkdownTokenizer;
const TASK_TOKENIZER: MarkdownTokenizer = {
  ...libraryTasks,
  start: () => -1,
  tokenize(src, tokens, lexer) {
    if (!/^\s*[-+*][ \t]+\[[ xX]\][ \t]/.test(src)) return undefined;
    const end = src.search(/\n[ \t]*\n(?=\S)/);
    return libraryTasks.tokenize(end === -1 ? src : src.slice(0, end + 1), tokens, lexer);
  },
};

type Parse = (token: MarkdownToken, h: MarkdownParseHelpers) => JSONContent | JSONContent[];

/** The library puts a mark on words only, so `[![badge](a.svg)](b)` would lose its link. */
const marked =
  (type: string, attrs?: (token: MarkdownToken) => Record<string, unknown>): Parse =>
  (token, h) =>
    h.parseInline(token.tokens ?? []).map((node) => ({
      ...node,
      marks: [...(node.marks ?? []), attrs ? { type, attrs: attrs(token) } : { type }],
    }));

/** An item's text is a paragraph wherever it stands: the parser gives a tight list's a type of its own. */
const itemBlocks = (tokens: readonly MarkdownToken[], h: MarkdownParseHelpers): JSONContent[] =>
  h.parseChildren(
    tokens
      .filter((token) => token.type !== 'space')
      .map((token) => (token.type === 'text' ? { ...token, type: 'paragraph' } : token)),
  );

/** Code. The parser counts the blank line under an indented block of a list as one of its lines. */
const codeOf = ({ raw = '', text = '', ...token }: { raw?: string; text?: string }): string => {
  if ('codeBlockStyle' in token) return text.replace(/\n+$/, '');
  // The indent of the fence is not the code's. The parser takes it off for backticks alone.
  const indent = /^ +(?=~)/.exec(raw)?.[0].length;
  return indent === undefined ? text : text.replace(new RegExp(`^ {1,${indent}}`, 'gm'), '');
};

const startingWithText = (blocks: JSONContent[]): JSONContent[] =>
  blocks[0]?.type === 'paragraph' ? blocks : [{ type: 'paragraph' }, ...blocks];

// The library knows these as elements of a drawing and drops them. In prose `<path>` is a
// placeholder, like the `<name>` it keeps.
const DRAWING_TAG =
  /^<\/?(?:circle|defs|ellipse|g|image|line|mask|path|polygon|polyline|rect|stop|switch|symbol|use)\b/i;

const NAMED_ENTITY = /&(?!(?:lt|gt|quot|amp);)[a-zA-Z][a-zA-Z0-9]*;/g;

/** `&mdash;` as the character. The library decodes the four that matter to markup, and numbers. */
function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  const box = document.createElement('textarea');
  return text.replace(NAMED_ENTITY, (entity) => {
    box.innerHTML = entity;
    return box.value;
  });
}

const TOKENIZER: TokenizerObject = {
  codespan(src) {
    const { codespan } = Tokenizer.prototype;
    const span = codespan.call(this, src);
    if (!span || !/\n[ \t]/.test(span.raw)) return span;
    // What indents a wrapped line is the paragraph's, not the code's. The parser leaves it in.
    const text = codespan.call(this, span.raw.replace(/\n[ \t]+/g, '\n'))?.text ?? span.text;
    return { ...span, text };
  },
  inlineText(src) {
    const raw = this.rules.inline.text.exec(src)?.[0];
    if (raw === undefined) return undefined;
    return {
      type: 'text',
      raw,
      text: decodeEntities(raw),
      escaped: this.lexer.state.inRawBlock,
    };
  },
  tag(src) {
    const raw = this.rules.inline.tag.exec(src)?.[0];
    if (raw === undefined || !DRAWING_TAG.test(raw)) return false;
    // The parser takes any inline token here; its types name the one it makes itself.
    return { type: 'text', raw, text: raw, escaped: false } as unknown as Tokens.Tag;
  },
};

/** The parser's JSON as the schema takes it: no empty texts, and a wrapped line as a soft break. */
function toTree(node: JSONContent): JSONContent {
  const content = (node.content ?? []).flatMap((child): JSONContent[] => {
    if (child.type !== 'text') return [toTree(child)];
    if (!child.text) return [];
    if (node.type === 'codeBlock') return [child];
    if (node.type === 'heading') return [{ ...child, text: child.text.replaceAll('\n', ' ') }];
    return child.text
      .split('\n')
      .flatMap((text, line) => [
        ...(line === 0 ? [] : [{ type: 'softBreak', marks: child.marks ?? [] }]),
        ...(text === '' ? [] : [{ ...child, text }]),
      ]);
  });
  // A `>` with nothing behind it is a quote to every reader. The schema wants a line in it.
  if (node.type === 'blockquote' && content.length === 0) content.push({ type: 'paragraph' });
  return { ...node, content };
}

// ── What a text says ──────────────────────────────────────────────────────────

const HTML_BREAK = /^<br\s*\/?>\s*$/i;

type Lex = (text: string) => TokensList;

/** Text past the header's last column, which a reader leaves out: under a wider header it is a cell. */
function hasTextBesideColumns({ raw, align }: Tokens.Table, lex: Lex): boolean {
  const rows = raw.split('\n').slice(2);
  return rows.some((row) => {
    // One in code or behind a backslash is no end of a cell, which the parser says better.
    const width = row
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|').length;
    if (width <= align.length) return false;
    const [wider] = lex(`${'|a'.repeat(width)}|\n${'|-'.repeat(width)}|\n${row}`) as MarkedToken[];
    const cells = wider?.type === 'table' ? wider.rows.flat() : [];
    return cells.slice(align.length).some((cell) => cell.text.trim() !== '');
  });
}

/** Every cell is written as wide as the widest of its column: one long cell makes a long table huge. */
const isHugeWritten = ({ header, rows }: Tokens.Table): boolean => {
  const widest = [header, ...rows].flat().reduce((max, { text }) => Math.max(max, text.length), 0);
  return widest * rows.length > MAX_TEXT_BYTES;
};

/** The columns before it make a tab narrower than the four that the parser takes it for. */
const NARROW_TAB = /^(?:[ >]{4}|\t)*[ >]{1,3}\t|^[ >\t]*>\t/;

/** The parser reads the tabs of a list as four spaces each, in code too: whether that is seen in the text. */
function losesTab(source: string, code: string): boolean {
  const indents = new Map<string, number>();
  for (const line of code.split('\n')) {
    const text = line.replace(/^[ >]+/, '');
    indents.set(text, Math.max(indents.get(text) ?? 0, line.length - text.length));
  }
  return source.split('\n').some((line) => {
    // The code of a quote has kept its tabs.
    if (!line.includes('\t') || indents.has(line.replace(/^[ >]+/, ''))) return false;
    const before = /^[\s>]*/.exec(line)?.[0] ?? '';
    const text = line.slice(before.length);
    if (text === '') return false;
    if (NARROW_TAB.test(before)) return true;
    const indent = indents.get(text.replaceAll('\t', '    '));
    if (indent === undefined) return false;
    // A tab further out than the code is the list's.
    const tab = before.lastIndexOf('\t');
    return text.includes('\t') || (tab !== -1 && before.length - tab - 1 < indent);
  });
}

/** The library writes a mark that goes over the end of another as `**a *b*** <em>c</em>`: no words. */
function withTagMarks(tokens: readonly Token[]): readonly Token[] {
  for (const [at, { type, raw }] of tokens.entries()) {
    const name = type === 'html' ? /^<(strong|em)>$/.exec(raw)?.[1] : undefined;
    const end = name ? tokens.findIndex((token, i) => i > at && token.raw === `</${name}>`) : -1;
    if (name === undefined || end === -1) continue;
    const mark = { type: name, raw: `</${name}>`, tokens: tokens.slice(at + 1, end) };
    return [...tokens.slice(0, at), mark, ...withTagMarks(tokens.slice(end + 1))];
  }
  return tokens;
}

/**
 * Everything a text holds, in its order: its words with their marks, and what is not words. Two texts
 * that differ only in how they were written have the same. Null when one holds something that this
 * view has no place for (a link definition, or a kind of token added to the parser later).
 */
function meaningOf(source: string, lex: Lex): string | null {
  const parts: string[] = [];
  const code: string[] = [];
  let current = '';
  // A task with no words is text to the parser, and the view ticks it with a small letter.
  const tokens = lex(source.replace(/\[X\](?=[ \t]*(?:\n|$))/g, '[x]'));
  // The parser reads some quotes twice, and a definition has a token the first time only.
  let isHeld = Object.keys(tokens.links).length === 0;
  const endsInSpace = (): boolean => parts.at(-1) === ' ';
  const block = (...holds: unknown[]): void => {
    if (endsInSpace()) parts.pop();
    parts.push(`\n${JSON.stringify(holds)}\n`);
    current = '';
  };
  const word = (text: string, marks: readonly string[]): void => {
    const all = [...new Set(marks)].sort().join();
    if (all !== current) parts.push(`\u0001${all}\u0002`);
    current = all;
    parts.push(text);
  };
  const words = (text: string, marks: readonly string[]): void => {
    for (const piece of text.split(/([ \t\n]+)/)) {
      if (piece === '') continue;
      if (piece.trim() !== '' || piece.includes('\u00a0')) word(piece, marks);
      else if (!endsInSpace() && !parts.at(-1)?.endsWith('\n')) parts.push(' ');
    }
  };
  const read = (all: readonly Token[], marks: readonly string[]): void => {
    const children = withTagMarks(all);
    for (const [at, token] of (children as readonly MarkedToken[]).entries()) {
      switch (token.type) {
        case 'space':
        // The item says it.
        case 'checkbox':
          break;
        case 'paragraph':
        case 'text':
          if (token.tokens === undefined) words(decodeHtmlEntities(token.text), marks);
          else {
            block('paragraph');
            read(token.tokens, marks);
          }
          break;
        case 'escape':
          words(token.text, marks);
          break;
        case 'html':
          // The view has no place for how its lines are laid out.
          if (HTML_BREAK.test(token.raw)) block('break');
          else if (token.raw.trim().includes('\n')) isHeld = false;
          else words(token.raw, marks);
          break;
        case 'br':
          block('break');
          break;
        case 'strong':
        case 'em':
        case 'del':
          read(token.tokens, [...marks, token.type]);
          break;
        case 'codespan':
          word(token.text, [...marks, token.type]);
          break;
        case 'link': {
          // Behind a letter it is a link to this parser alone, unless it is in brackets.
          if (token.raw === token.text && /[a-z\d]$/i.test(children[at - 1]?.raw ?? '')) {
            words(token.text, marks);
            break;
          }
          const mark = JSON.stringify([token.type, token.href, token.title || null]);
          if (token.text.trim() === '') word(mark, marks);
          read(token.tokens, [...marks, mark]);
          break;
        }
        case 'image':
          word(JSON.stringify([token.type, token.href, token.text, token.title || null]), marks);
          break;
        case 'heading':
          block(token.type, token.depth);
          read(token.tokens, marks);
          break;
        case 'code':
          code.push(codeOf(token));
          block(token.type, token.lang || null, code.at(-1));
          break;
        case 'hr':
          block(token.type);
          break;
        case 'blockquote':
          block(token.type);
          read(token.tokens, marks);
          block('end');
          break;
        case 'list':
          // Right under a line only a list from 1 is one to other readers: `2018) b` goes on with it.
          if (
            token.ordered &&
            Number(token.start) !== 1 &&
            /^(?:paragraph|text)$/.test(children[at - 1]?.type ?? '')
          ) {
            isHeld = false;
          }
          token.items.forEach((item, index) => {
            const number = token.ordered ? Number(token.start) + index : null;
            block('item', number, item.task ? item.checked === true : null);
            read(item.tokens, marks);
            block('end');
          });
          break;
        case 'table':
          if (isHugeWritten(token) || hasTextBesideColumns(token, lex)) isHeld = false;
          block(token.type, token.align);
          for (const cell of [token.header, ...token.rows].flat()) {
            block('cell');
            read(cell.tokens, marks);
          }
          break;
        default:
          isHeld = false;
      }
    }
  };
  read(tokens, []);
  const isNested = tokens.some(({ type }) => type === 'list' || type === 'blockquote');
  if (!isHeld || (isNested && losesTab(source, code.join('\n')))) return null;
  return parts.join('').trim();
}

// ── Writing ───────────────────────────────────────────────────────────────────

/** What CommonMark takes for a tag, a comment or an instruction, which most readers then hide. */
const TAG =
  /(?<!\\)<(?:[a-z][\w-]*(?:\s+[a-z_:][\w.:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*\s*\/?|\/[a-z][\w-]*\s*|!--(?:-?|[^]*?--)|!\[CDATA\[[^]*?\]\]|![a-z][^>]*|\?[^]*?\?)>/i;

/** Markdown links these by itself and takes a backslash in one as part of the address. */
const ADDRESS = /(?:https?:\/\/|ftp:\/\/|www\.)[^\s<*]+/i;

/** What is written as one piece: these, and a formula, which many readers draw. */
const PIECE = new RegExp(
  `(${TAG.source}|${ADDRESS.source}|\\$[^\\s$<](?:[^$<\\n]*[^\\s$<])?\\$)`,
  'i',
);

/**
 * What may mean something where it stands. A `_` behind a letter opens nothing, and brackets are a link
 * only before an address: a backslash in `[^1]`, `[!NOTE]` or `x_1` would break what others read there.
 */
const MARKUP =
  /\\(?=[!-/:-@[-`{-~\n]|$)|[*`~]|(?<![\p{L}\p{N}])_|\](?=\()|&(?=#?\w+;)|<(?=[a-z/!?])/giu;

/** What of a paragraph is escaped: tags alone, everything in `MARKUP` too, or all the library escapes. */
type Escapes = 'tags' | 'markup' | 'all';

/** A run of text that already is markdown: the serialiser writes it as it stands. */
interface SourceRun extends JSONContent {
  verbatim?: true;
}

/** Every parenthesis closes one opened before it: the first that does not would end the destination. */
function hasPairedParentheses(text: string): boolean {
  let open = 0;
  for (const char of text) {
    if (char === '(') open += 1;
    if (char === ')') open -= 1;
    if (open < 0) return false;
  }
  return open === 0;
}

/** Written bare, a space or a lone parenthesis ends a destination and a backslash may be an escape. */
function destination(target: unknown): string {
  const text = String(target ?? '');
  const isBare = !/[\s<>]|\\[!-/:-@[-`{-~]/.test(text) && hasPairedParentheses(text);
  return isBare ? text : `<${text.replace(/[<>\\]/g, '\\$&')}>`;
}

const titled = (target: unknown, title: unknown): string =>
  title
    ? `${destination(target)} "${String(title).replace(/["\\]/g, '\\$&')}"`
    : destination(target);

/** How long the runs of backticks in it are, each length once: a text can hold very many of them. */
const backtickRuns = (text: string): ReadonlySet<number> =>
  new Set(text.match(/`+/g)?.map((run) => run.length));

/** Only a run at least as long as its fence ends a block. */
function blockFence(text: string): string {
  let length = 3;
  for (const run of backtickRuns(text)) length = Math.max(length, run + 1);
  return '`'.repeat(length);
}

function codeSpan(text: string): string {
  // Only a run of the very length of its fence ends a span.
  const taken = backtickRuns(text);
  let length = 1;
  while (taken.has(length)) length += 1;
  const fence = '`'.repeat(length);
  const pad = /^`|`$|^ +[^ ][^]* $/.test(text) ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

const isCode = (mark: { type: string }): boolean => mark.type === 'code';

const HARD_BREAK = '  \n';

function toRun(node: JSONContent, breaks: string): SourceRun {
  const marks = (node.marks ?? []).filter((mark) => !isCode(mark));
  const run = { type: 'text', marks };
  if (node.type === 'softBreak') return { ...run, text: breaks || '\n' };
  if (node.type === 'hardBreak') {
    return breaks ? { ...run, text: breaks } : { ...run, text: HARD_BREAK, verbatim: true };
  }
  if (node.type === 'image') {
    const { src, alt, title } = node.attrs ?? {};
    const label = String(alt ?? '').replace(/[[\]\\]/g, '\\$&');
    return { ...run, text: `![${label}](${titled(src, title)})`, verbatim: true };
  }
  const text = node.text ?? '';
  return node.marks?.some(isCode)
    ? { ...run, text: codeSpan(text), verbatim: true }
    : { ...run, text };
}

/**
 * The tree as the serialiser takes it: a paragraph as runs of text, with code, pictures and breaks
 * already written, and no space or break at its ends.
 */
function toSource(node: JSONContent): JSONContent {
  if (node.content === undefined || node.type === 'codeBlock') return node;
  if (node.type !== 'paragraph' && node.type !== 'heading') {
    return { ...node, content: withMarkers(node.content.map(toSource)) };
  }
  const runs: SourceRun[] = [];
  const joined = new Set<SourceRun>();
  const isHeading = node.type === 'heading';
  for (const child of node.content) {
    const run = toRun(child, isHeading ? '\n' : '');
    const last = runs.at(-1);
    if (last && !last.verbatim && !run.verbatim && sameMarks(last, run)) {
      last.text = `${last.text}${run.text}`;
      joined.add(last);
    } else runs.push(run);
  }
  // Once for each run and not for each line of it, which would read a long paragraph over and over.
  for (const run of joined) run.text = (run.text ?? '').replace(/[ \t]*\n[ \t]*/g, '\n');
  trimEnd(runs, 0, /^[ \t\n]+/);
  trimEnd(runs, -1, /[ \t\n]+$/);
  const written = withBreaks(runs);
  if (!isHeading) return { ...node, content: written };
  // A heading is one line of source.
  const line = (run: SourceRun): SourceRun =>
    run.verbatim ? run : { ...run, text: (run.text ?? '').replaceAll('\n', ' ') };
  return { ...node, content: written.map(line) };
}

/** A hard break is two spaces and one newline: more newlines beside it would end the paragraph. */
function withBreaks(runs: readonly SourceRun[]): SourceRun[] {
  const isBreak = (run: SourceRun | undefined): boolean => run?.text === HARD_BREAK;
  const words = runs.map((run, at): SourceRun => {
    if (isBreak(run)) return isBreak(runs[at + 1]) ? { ...run, text: '<br>' } : run;
    if (run.verbatim) return run;
    let text = run.text ?? '';
    if (isBreak(runs[at - 1])) text = text.replace(/^[ \t\n]+/, '');
    if (isBreak(runs[at + 1])) text = text.replace(/[ \t\n]+$/, '');
    // The space at the end of a bold run is written after its stars, and two at a line's end are a break.
    else if (runs[at + 1]?.text?.startsWith('\n')) text = text.replace(/[ \t]+$/, '');
    return { ...run, text };
  });
  return words.filter((run) => run.text !== '');
}

/** Take the space off one end, with every run that is nothing but space. */
function trimEnd(runs: SourceRun[], end: 0 | -1, space: RegExp): void {
  for (let run = runs.at(end); run !== undefined; run = runs.at(end)) {
    run.text = (run.text ?? '').replace(space, '');
    if (run.text !== '') return;
    if (end === 0) runs.shift();
    else runs.pop();
  }
}

const sameMarks = (a: JSONContent, b: JSONContent): boolean =>
  JSON.stringify(a.marks ?? []) === JSON.stringify(b.marks ?? []);

const isBlank = (node: JSONContent | undefined): boolean =>
  node?.type === 'paragraph' && !node.content?.length;

const TEXT: JSONContent = { type: 'paragraph', content: [{ type: 'text', text: '' }] };
const LISTS = new Set(['bulletList', 'orderedList', 'taskList']);
const ONE_PIECE = new Set(['heading', 'codeBlock']);

/** Whether a block may stand on the line right under another in a list item, and still be itself. */
function mayTouch(above: JSONContent, below: JSONContent): boolean {
  if (isBlank(above)) return true;
  if (LISTS.has(below.type ?? '')) {
    // Only a list from 1 ends a paragraph, and a bare `-` under a line makes a heading of it.
    if (Number(below.attrs?.['start'] ?? 1) !== 1 || isBlank(below.content?.[0]?.content?.[0])) {
      return false;
    }
    return above.type === 'paragraph' || ONE_PIECE.has(above.type ?? '');
  }
  if (ONE_PIECE.has(below.type ?? ''))
    return above.type === 'paragraph' || ONE_PIECE.has(above.type ?? '');
  return below.type === 'paragraph' && ONE_PIECE.has(above.type ?? '');
}

const MARKERS: Partial<Record<string, string>> = {
  bulletList: '-*+',
  taskList: '-*+',
  orderedList: '.)',
};

/** A list's marker, none of those `taken` beside it: with one marker two lists are one to markdown. */
function markerFor(block: JSONContent, taken: string): string {
  const markers = [...(MARKERS[block.type ?? ''] ?? '')];
  return markers.find((marker) => !taken.includes(marker)) ?? markers[0] ?? '';
}

/**
 * The lists of an item or a quote. Its bullets and tasks may be the author's one list, and stay one. So
 * may its tasks: with blank lines between them the parser reads each as a list of its own.
 */
function withMarkers(blocks: readonly JSONContent[]): JSONContent[] {
  let above: JSONContent | undefined;
  return blocks.map((block) => {
    if (isBlank(block)) return block;
    const isApart = block.type !== 'taskList' && above?.type === block.type;
    const marker = markerFor(block, isApart ? String(above?.['marker']) : '');
    above = { ...block, marker };
    return above;
  });
}

/** A list, with everything in an item lined up under its first line. */
function renderList(list: JSONContent, h: MarkdownRendererHelpers): string {
  const start = Number(list.attrs?.['start'] ?? 1);
  const marker = String(list['marker']);
  const items = (list.content ?? []).map((item, at) => {
    const isTask = item.type === 'taskItem';
    const bullet = `${list.type === 'orderedList' ? start + at : ''}${marker} `;
    const blocks = item.content ?? [];
    let text = '';
    blocks.forEach((block, index) => {
      const above = blocks[index - 1];
      // A task's box is text on its line, so nothing under it is under an empty one.
      const touches = above && mayTouch(isTask && isBlank(above) ? TEXT : above, block);
      if (above) text += touches ? '\n' : '\n\n';
      text += h.renderChildren([block]);
    });
    // Text that says `[ ] x` is a task only in a task list.
    if (!isTask) text = text.replace(/^\[(?=[ xX]\]\s)/, '\\[');
    const box = isTask ? `[${item.attrs?.['checked'] ? 'x' : ' '}] ` : '';
    return bullet + box + text.replace(/\n(?=.)/g, `\n${' '.repeat(bullet.length)}`);
  });
  return items.join('\n');
}

/** The cell without the empty paragraphs at its ends: each would be a line break that parts nothing. */
function withoutEdges(cell: JSONContent): JSONContent {
  const blocks = cell.content ?? [];
  const isFull = (block: JSONContent): boolean => !isBlank(block);
  return {
    ...cell,
    content: blocks.slice(blocks.findIndex(isFull), blocks.findLastIndex(isFull) + 1),
  };
}

/** Stands for a space of a cell. Unicode gives it no meaning and never will. */
const HELD_SPACE = '\uFDD0';

/** The library writes any run of spaces in a cell as one, in code and in a picture's address too. */
function renderTable(table: JSONContent, h: MarkdownRendererHelpers): string {
  const held: string[] = [];
  const renderChildren: MarkdownRendererHelpers['renderChildren'] = (nodes, separator) =>
    h.renderChildren(nodes, separator).replace(/[ \t]*\n[ \t]*|\s/g, (space) => {
      // It writes a line break as `<br>`, with the spaces around it.
      if (space.includes('\n')) return space;
      held.push(space);
      return HELD_SPACE;
    });
  const content = (table.content ?? []).map((row) => ({
    ...row,
    content: (row.content ?? []).map(withoutEdges),
  }));
  return renderTableToMarkdown({ ...table, content }, { ...h, renderChildren }).replaceAll(
    HELD_SPACE,
    () => held.shift() ?? ' ',
  );
}

/** Escape what would start a block at the start of a line, and a heading's closing hashes. */
function escapeEdges(text: string, parent: JSONContent | undefined): string {
  const starts = text
    .replace(/(^|\n)([ \t]*)(?=[-+#=|>])/g, '$1$2\\')
    .replace(/(^|\n)([ \t]*\d{1,9})(?=[.)])/g, '$1$2\\');
  return parent?.type === 'heading' ? starts.replace(/ (#+)$/, ' \\$1') : starts;
}

// ── The extensions ────────────────────────────────────────────────────────────

/** Shared by the serialiser and the link rule. */
interface Writing {
  /** The paragraph being written reads back without every escape. */
  literal: boolean;
  /** The tags that are words here and stood unescaped in the block's own text. */
  tags: ReadonlySet<string>;
}

/** The rules replaced, by extension name. */
const replaced = (
  writing: Writing,
  views: RichNodeViews | undefined,
): Record<string, Record<string, unknown>> => ({
  paragraph: {
    // The library takes a picture alone in its paragraph out of it, and writes the second of two
    // empty paragraphs as `&nbsp;`.
    parseMarkdown: (token: MarkdownToken, h: MarkdownParseHelpers) =>
      h.createNode('paragraph', undefined, h.parseInline(token.tokens ?? [])),
    renderMarkdown: (node: JSONContent, h: MarkdownRendererHelpers) =>
      h.renderChildren(node.content ?? []),
  },
  heading: {
    // An empty one would vanish from the file while its first word is still to be typed.
    renderMarkdown: (node: JSONContent, h: MarkdownRendererHelpers) =>
      `${'#'.repeat(Number(node.attrs?.['level'] ?? 1))} ${h.renderChildren(node.content ?? [])}`.trimEnd(),
  },
  bold: { parseMarkdown: marked('bold') },
  italic: { parseMarkdown: marked('italic') },
  strike: { parseMarkdown: marked('strike') },
  // The library allows no other mark on code, and markdown does: `**the \`x\` rule**`.
  code: { excludes: '' },
  link: {
    // It makes an address of every pasted word with a dot in it, `README.md` too.
    addPasteRules: () => [],
    parseMarkdown: marked('link', ({ href, title }) => ({ href, title: title || null })),
    renderMarkdown: (node: JSONContent, h: MarkdownRendererHelpers, ctx: RenderContext) => {
      const text = h.renderChildren(node.content ?? []);
      const { href, title } = node.attrs ?? {};
      const run: unknown = ctx.meta?.['markText'];
      if (writing.literal && isBareLink({ href, title }, String(run))) return text;
      return `[${text}](${titled(href, title)})`;
    },
  },
  image: views ? { addNodeView: () => views.image } : {},
  codeBlock: {
    // The library takes a fence that is further in than the text above it for no code, and drops it.
    parseMarkdown: (token: MarkdownToken, h: MarkdownParseHelpers) => {
      const text = codeOf(token);
      return h.createNode(
        'codeBlock',
        { language: token.lang || null },
        text ? [h.createTextNode(text)] : [],
      );
    },
    renderMarkdown: (node: JSONContent) => {
      const text = (node.content ?? []).map((child) => child.text ?? '').join('');
      const fence = blockFence(text);
      return `${fence}${String(node.attrs?.['language'] ?? '')}\n${text}\n${fence}`;
    },
    ...(views ? { addNodeView: () => views.codeBlock } : {}),
  },
  listItem: {
    parseMarkdown: (token: MarkdownToken, h: MarkdownParseHelpers) =>
      h.createNode('listItem', undefined, startingWithText(itemBlocks(token.tokens ?? [], h))),
  },
  taskItem: {
    parseMarkdown: (token: MarkdownToken, h: MarkdownParseHelpers) =>
      h.createNode('taskItem', { checked: token['checked'] === true }, [
        h.createNode('paragraph', undefined, h.parseInline(token.tokens ?? [])),
        ...itemBlocks(token.nestedTokens ?? [], h),
      ]),
  },
  bulletList: { renderMarkdown: renderList },
  taskList: { renderMarkdown: renderList, markdownTokenizer: TASK_TOKENIZER },
  orderedList: {
    // The library also reads `a. text` and `iv. text` as lists, which no other markdown does.
    markdownTokenizer: null,
    addAttributes: () => ({ start: { default: 1 } }),
    parseMarkdown: (token: MarkdownToken, h: MarkdownParseHelpers) =>
      token['ordered'] === true
        ? h.createNode(
            'orderedList',
            { start: Number(token['start']) },
            h.parseChildren(token.items ?? []),
          )
        : [],
    renderMarkdown: renderList,
  },
  table: { markdownTokenizer: TABLE_TOKENIZER, renderMarkdown: renderTable },
});

/** The kits, whose parts are listed here one by one, and the keymaps the two list items bring along. */
const BROUGHT_AGAIN = /^(?:starterKit|tableKit|\w+BranchingDeleteKeymap)$/;

function extensionsFor(writing: Writing, views?: RichNodeViews): AnyExtension[] {
  const changes = replaced(writing, views);
  const base = flattenExtensions([
    StarterKit.configure({
      // It would add a paragraph to the end of a document nobody edited.
      trailingNode: false,
      // `++text++` is not markdown: "C++ and G++" would lose its signs.
      underline: false,
      // A typed address stays as typed, which markdown links by itself; a click is the view's.
      link: { autolink: false, linkOnPaste: false, openOnClick: false },
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    TableKit,
    Image.configure({ inline: true, allowBase64: true }),
  ]).filter((extension) => !BROUGHT_AGAIN.test(extension.name));
  return [
    ...base.map((extension) => {
      const change = changes[extension.name];
      return change === undefined ? extension : (extension.extend(change) as AnyExtension);
    }),
    SoftBreak,
    SrcIndex,
  ];
}

/** The editor's extensions, drawn with `views`. */
export const richExtensions = (views?: RichNodeViews): AnyExtension[] =>
  extensionsFor({ literal: false, tags: new Set() }, views);

/** A codec whose nodes belong to `schema`: the editor's own, or one made from the same extensions. */
export function markdownCodec(schema: Schema = getSchema(richExtensions())): MarkdownCodec {
  const writing: Writing = { literal: false, tags: new Set() };
  // An instance of its own: every manager adds its tokenizers to the one it is given, and the shared
  // instance is the viewer's.
  const parser = new Marked({ tokenizer: TOKENIZER });
  type ManagerOptions = NonNullable<ConstructorParameters<typeof MarkdownManager>[0]>;
  const manager = new MarkdownManager({
    // The library is built against an older major of the same package; the parts it uses are the same.
    marked: parser as unknown as NonNullable<ManagerOptions['marked']>,
    extensions: extensionsFor(writing),
  });

  const parse = (text: string): ProseMirrorNode[] =>
    (manager.parse(text).content ?? [])
      .filter((node) => !isBlank(node))
      .map((node) => schema.nodeFromJSON(toTree(node)));

  // The library escapes every character that could mean something: a paragraph that says
  // `snake_case` or `[^1]` would come back full of backslashes after one edit in it. So a paragraph
  // is written with the fewest escapes that read back as the same paragraph. A tag always has one, as
  // it is words to this view alone, unless it is the author's own.
  const internals = manager as unknown as {
    encodeTextForMarkdown: (text: string, node: JSONContent, parent?: JSONContent) => string;
  };
  const escape = internals.encodeTextForMarkdown.bind(manager);
  const needed = new WeakMap<JSONContent, Escapes>();
  const escapesFor = (block: JSONContent): Escapes => {
    const known = needed.get(block);
    if (known !== undefined) return known;
    const read = (escapes: Escapes): ProseMirrorNode[] => {
      const alone = { ...block };
      needed.set(alone, escapes);
      return parse(manager.renderNodeToMarkdown(alone));
    };
    const meant = read('all');
    const fewest = (['tags', 'markup'] as const).find((few) => sameContent(read(few), meant));
    needed.set(block, fewest ?? 'all');
    return fewest ?? 'all';
  };
  internals.encodeTextForMarkdown = (text, node: SourceRun, parent) => {
    if (node.verbatim) return text;
    const escapes = parent === undefined ? 'all' : escapesFor(parent);
    writing.literal = escapes !== 'all';
    // In the brackets of a link nothing links by itself.
    const isLinked = node.marks?.some(({ type }) => type === 'link');
    const written = text.split(PIECE).map((part, at) => {
      const isPiece = at % 2 === 1;
      if (escapes === 'all') {
        return isPiece && !isLinked && !/^[<$]/.test(part) ? part : escape(part, node, parent);
      }
      if (isPiece && part.startsWith('<')) return writing.tags.has(part) ? part : `\\${part}`;
      return isPiece || escapes === 'tags' ? part : part.replace(MARKUP, '\\$&');
    });
    const line = written.join('');
    return (escapes === 'tags' ? line : escapeEdges(line, parent)).replaceAll('\u00a0', '&nbsp;');
  };

  // What the library's tokenizer for tasks misses is missing from its tokens too, so what a block says
  // is asked of a parser without it. The one for tables only keeps a `|` in code from ending a cell.
  const reader = new Marked({
    tokenizer: TOKENIZER,
    extensions: [
      {
        name: 'table',
        level: 'block',
        tokenizer(src) {
          const blockTokens = (text: string) => this.lexer.blockTokens(text) as MarkdownToken[];
          const inlineTokens = (text: string) => this.lexer.inlineTokens(text) as MarkdownToken[];
          const table = TABLE_TOKENIZER.tokenize(src, [], { blockTokens, inlineTokens });
          return table ? (table as Tokens.Table) : undefined;
        },
      },
    ],
  });
  const lex: Lex = (text) => new reader.Lexer(reader.defaults).lex(text);

  /** The tags of a text that are words to this view. */
  const tagsIn = (text: string): ReadonlySet<string> => {
    const tags = new Set<string>();
    if (!text.includes('<')) return tags;
    parser.walkTokens(lex(text), (token) => {
      if (token.type !== 'html' && (token.type !== 'text' || token.tokens)) return;
      for (const [tag] of token.raw.matchAll(new RegExp(TAG, 'gi'))) {
        if (!HTML_BREAK.test(tag)) tags.add(tag);
      }
    });
    return tags;
  };

  const serialize: MarkdownCodec['serialize'] = (node, { raw = '', taken = '' } = {}) => {
    writing.tags = tagsIn(raw);
    const tree = toSource(node.toJSON() as JSONContent);
    const marker = markerFor(tree, taken);
    return manager.renderNodeToMarkdown({ ...tree, marker }).replace(/^\n+|\n+$/g, '');
  };

  /** One edit in a block writes all of it anew: whether that says everything the author's text does. */
  const keepsAll = (raw: string, node: ProseMirrorNode): boolean => {
    const meant = meaningOf(raw, lex);
    if (meant === null) return false;
    const written = serialize(node, { raw });
    return written === raw.trimEnd() || meant === meaningOf(written, lex);
  };

  return {
    schema,
    lex: (text) => {
      // The block pass alone: what is inside a paragraph is read with the block.
      const lexer = new parser.Lexer(parser.defaults);
      return lexer.blockTokens(text, lexer.tokens);
    },
    block: (token) => {
      const [node, ...more] = parse(token.raw);
      if (node === undefined || more.length > 0) return null;
      try {
        node.check();
      } catch {
        return null;
      }
      return keepsAll(token.raw, node) ? node : null;
    },
    parse,
    serialize,
  };
}
