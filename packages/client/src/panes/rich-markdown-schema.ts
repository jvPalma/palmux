// ── The formatted view's document, and its two-way road to markdown ───────────
//
// One list of extensions gives the editor its schema and the serialiser its rules, so what the view
// can hold and what can be written are the same thing. The library's own rules are kept wherever
// they read and write the same markdown. The ones replaced here lost something the author wrote: a
// linked picture's link, a wrapped line, a fence inside a fence, or a plain `snake_case` that came
// back as `snake\_case`.

import {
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
import { Marked, type Tokens } from 'marked';
import { isBareLink, sameContent, SrcIndex, type MarkdownCodec } from './markdown-reconcile';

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
const TABLE_TOKENIZER: MarkdownTokenizer = {
  ...(Table.config.markdownTokenizer as MarkdownTokenizer),
  start: () => -1,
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
  return { ...node, content };
}

// ── Writing ───────────────────────────────────────────────────────────────────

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
    return { ...node, content: node.content.map(toSource) };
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

/** A list, with everything in an item lined up under its first line. */
function renderList(list: JSONContent, h: MarkdownRendererHelpers): string {
  const start = Number(list.attrs?.['start'] ?? 1);
  const items = (list.content ?? []).map((item, at) => {
    const isTask = item.type === 'taskItem';
    const bullet = list.type === 'orderedList' ? `${start + at}. ` : '- ';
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
  return renderTableToMarkdown(table, { ...h, renderChildren }).replaceAll(
    HELD_SPACE,
    () => held.shift() ?? ' ',
  );
}

/** Escape what would start a block at the start of a line, and a heading's closing hashes. */
function escapeEdges(text: string, parent: JSONContent | undefined): string {
  const starts = text
    .replace(/(^|\n)([ \t]*)(?=[-+#=|])/g, '$1$2\\')
    .replace(/(^|\n)([ \t]*\d{1,9})(?=[.)])/g, '$1$2\\');
  return parent?.type === 'heading' ? starts.replace(/ (#+)$/, ' \\$1') : starts;
}

// ── The extensions ────────────────────────────────────────────────────────────

/** Markdown links these by itself and takes a backslash in one as part of the address. */
const ADDRESS = /((?:https?:\/\/|ftp:\/\/|www\.)[^\s<*]+)/i;

/** Shared by the serialiser and the link rule: the paragraph being written needs no escapes. */
interface Writing {
  literal: boolean;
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
  extensionsFor({ literal: false }, views);

/** A codec whose nodes belong to `schema`: the editor's own, or one made from the same extensions. */
export function markdownCodec(schema: Schema = getSchema(richExtensions())): MarkdownCodec {
  const writing: Writing = { literal: false };
  // An instance of its own: every manager adds its tokenizers to the one it is given, and the shared
  // instance is the viewer's.
  const parser = new Marked({
    tokenizer: {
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
    },
  });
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
  // is written as its plain text whenever that reads back as the same paragraph.
  const internals = manager as unknown as {
    encodeTextForMarkdown: (text: string, node: JSONContent, parent?: JSONContent) => string;
  };
  const escape = internals.encodeTextForMarkdown.bind(manager);
  const plain = new WeakMap<JSONContent, boolean>();
  const readsBackPlain = (block: JSONContent): boolean => {
    const known = plain.get(block);
    if (known !== undefined) return known;
    const alone = { ...block };
    // Written plain while it is tried, and once more with the escapes to have what it should say.
    plain.set(alone, true);
    const tried = parse(manager.renderNodeToMarkdown(alone));
    const meant = { ...block };
    plain.set(meant, false);
    const same = sameContent(tried, parse(manager.renderNodeToMarkdown(meant)));
    plain.set(block, same);
    return same;
  };
  internals.encodeTextForMarkdown = (text, node: SourceRun, parent) => {
    if (node.verbatim) return text;
    writing.literal = parent !== undefined && readsBackPlain(parent);
    const written = writing.literal
      ? text
      : escapeEdges(
          text
            .split(ADDRESS)
            .map((part, at) => (at % 2 === 1 ? part : escape(part, node, parent)))
            .join(''),
          parent,
        );
    return written.replaceAll('\u00a0', '&nbsp;');
  };

  /** Html the schema has no node for is dropped or flattened when read; `<name>` stays as text. */
  const losesHtml = (raw: string, node: ProseMirrorNode): boolean => {
    if (!raw.includes('<')) return false;
    let loses = false;
    parser.walkTokens(new parser.Lexer(parser.defaults).lex(raw), (inner) => {
      if (inner.type !== 'html' || /^<br\s*\/?>\s*$/i.test(inner.raw)) return;
      if (!node.textContent.includes(inner.raw.trim())) loses = true;
    });
    return loses;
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
      return losesHtml(token.raw, node) ? null : node;
    },
    parse,
    serialize: (node) =>
      manager
        .renderNodeToMarkdown(toSource(node.toJSON() as JSONContent))
        .replace(/^\n+|\n+$/g, ''),
  };
}
