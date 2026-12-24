// ── Formatted edits, written back into the author's source ─────────────────────
//
// The formatted view edits a document tree, and a tree has forgotten how it was written: `*` or
// `-` bullets, `__bold__`, two blank lines, a table's column widths. Serialising the whole tree
// would reformat the file on the first keystroke. So every top-level block remembers which block of
// the source it came from (`srcIndex`), and a block that was not edited is written as the very text
// it was read from. Only the edited ones are serialised.
//
// Identity is the index and never the text: `__same__` and `**same**` serialise the same, and
// deleting one of them must remove that one.
//
// Two things stand between this and a damaged file. The GATE (`loadMarkdown` answering null) refuses
// a document whose source a formatted edit could lose. The PROOF reads the result back before it is
// written, because blocks that are right alone can mean something else side by side; an edit with no
// text that passes it is not written (`reconcile` answering null).

import { Extension } from '@tiptap/core';
import type { Attrs, Node as ProseMirrorNode, Schema } from '@tiptap/pm/model';

/** Above either limit an edit would hold up typing: every save reads the whole result back. */
export const MAX_TEXT_BYTES = 600 * 1024;
export const MAX_BLOCKS = 5000;

/** Whether a file of this text, its line ends and byte order mark included, is over the size limit. */
export const isTooBig = (text: string): boolean =>
  text.length > MAX_TEXT_BYTES || new Blob([text]).size > MAX_TEXT_BYTES;

/** What this module needs of the markdown parser and serialiser (rich-markdown-schema.ts). */
export interface MarkdownCodec {
  schema: Schema;
  /** The top-level blocks of a text; their `raw` strings joined are the text. */
  lex: (text: string) => readonly { type: string; raw: string }[];
  /**
   * The one node a top-level token stands for. Null when it is not exactly one, or when the token
   * holds something the node does not (html the schema has no place for).
   */
  block: (token: { type: string; raw: string }) => ProseMirrorNode | null;
  /** The top-level nodes of a text. */
  parse: (text: string) => readonly ProseMirrorNode[];
  /** One top-level node in canonical markdown, with no newline at either end. */
  serialize: (node: ProseMirrorNode) => string;
}

export interface MarkdownSource {
  /** Each block's own text, with no newline at its end. */
  raws: readonly string[];
  /** The text before block i; the last entry is the text after the last block. */
  separators: readonly string[];
  /** Each block as it was read. */
  nodes: readonly ProseMirrorNode[];
}

export interface RichDocument {
  doc: ProseMirrorNode;
  source: MarkdownSource;
}

/** Every node type that can sit at the top level carries the index of the block it was read from. */
export const SrcIndex = Extension.create({
  name: 'srcIndex',
  addGlobalAttributes() {
    return [
      {
        types: [
          'paragraph',
          'heading',
          'bulletList',
          'orderedList',
          'taskList',
          'codeBlock',
          'blockquote',
          'table',
          'horizontalRule',
        ],
        attributes: { srcIndex: { default: null, rendered: false, parseHTML: () => null } },
      },
    ];
  },
});

/** The parser puts the blank lines around a block now in its token and now beside it. */
const EDGE_NEWLINES = /^\n+|\n+$/g;

// Read as markdown it is a rule and a heading, which count and round-trip like any others: the
// formatted view would then offer the metadata as prose to edit. YAML may have directives above it.
const FRONT_MATTER = /^(?:%.*\n\s*)*(---|\+\+\+)[ \t]*\n([\s\S]*?\n)(?:\1|\.\.\.)[ \t]*(?:\n|$)/;

/** One YAML ends a line at these and another has them in a text. */
const ODD_LINE_ENDS = /[\u0085\u2028\u2029]/;

/** Nothing, a comment (a heading here), or an anchor of what is on the lines below (an entity here). */
const SAYS_NOTHING = /^(?:&\S*[ \t]*)?(?:#.*)?$/;

/**
 * A key and its colon. An alias and a list in brackets can be one, and are emphasis and a link otherwise.
 * No other key begins with their signs, nor with those of a quote, a table, code and a picture.
 */
const YAML_KEY = /^(?:\*(?:[\w-]+|\S+\s+)|\[.*\]\s*|(?![*[>|`@]|!\[).*):(?:\s|$)/;

/**
 * What else a mapping has at its margin: an item, a marked key, the end of a document, a directive, the
 * mark of a block, a tag, and a mapping in braces.
 */
const YAML_MARK =
  /^(?:(?:[-?]|---|\.\.\.)(?:\s|$)|%|[|>][-+\d]*\s*(?:#.*)?$|(?:(?!!\[)[!&]\S*(?:\s+|$))*(?:[{#]|$))/;

/** What no mapping begins with: an item, a block, and emphasis, since an alias has its anchor above it. */
const NOT_FIRST = /^(?:-(?:[ \t]|$)|[|>]|\*.*\*)/;

/** The end of a document, which a line of any kind can follow. */
const DOCUMENT_END = /^(?:---|\.\.\.)\s/;

/** Far enough in for code, unless it goes on with the text above it. */
const CODE = /^(?: {4}| {0,3}\t)/;
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;

/** What a value can have before it on its line: the mark of an item or of a key, a tag, an anchor, a key. */
const BEFORE_VALUE = /[^\S\n]+|[-?](?=\s)|[!&]\S*|(?!["'[{#])(?:(?!\s#).)*?:(?=\s)/y;
const COLON = /[^\S\n]*:(?=\s)/y;

/**
 * One part of a value in quotes or brackets: all that is in quotes, a comment, a tag or an anchor, a sign,
 * or a word, which can have a quote inside.
 */
const PART =
  /"(?:[^"\\]|\\[\s\S])*"|'(?:[^']|'')*'(?!')|(?<=\s)#.*|!<[^\s<>]*>|[!&][^\s,[\]{}]*|[\s,:?[\]{}]|[^\s"'#,:?[\]{}](?:[^,:#[\]{}]|:(?=[^\s,[\]{}])|(?<=\S)#)*/y;

const partAt = (part: RegExp, body: string, at: number): string | undefined => {
  part.lastIndex = at;
  return part.exec(body)?.[0];
};

/** Where the quote or the bracket at `start` is closed. Null when it is not. */
function closedAt(body: string, start: number): number | null {
  let at = start;
  let depth = 0;
  do {
    const part = partAt(PART, body, at);
    if (part === undefined) return null;
    if (part === '[' || part === '{') depth += 1;
    if (part === ']' || part === '}') depth -= 1;
    at += part.length;
  } while (depth > 0);
  return at;
}

/**
 * Follow the line at `start` to where its value ends, which can be lines below. `owner` is where the
 * item or the key of that value begins, if it has one. Null for a value that is not closed.
 */
function followValue(body: string, start: number): { end: number; owner?: number } | null {
  let owner = start;
  let at = start;
  for (;;) {
    const before = partAt(BEFORE_VALUE, body, at);
    if (before !== undefined) {
      if (!/^[\s!&]/.test(before)) owner = at;
      at += before.length;
      continue;
    }
    const first = body.charAt(at);
    if (first === '\n' || first === '#') return { end: at };
    if (!/["'[{]/.test(first)) return { end: at, owner };
    const end = closedAt(body, at);
    if (end === null) return null;
    const colon = partAt(COLON, body, end);
    if (colon === undefined) return { end, owner };
    owner = at;
    at = end + colon.length;
  }
}

/**
 * Whether the text between the fences can be a YAML mapping: it begins as one, and no line at its margin
 * is one that only markdown has. The lines that a value goes on over are not looked at.
 */
function isMetadata(body: string): boolean {
  let margin = Infinity;
  let isUnderText = false;
  /** Lines further in than this are the text of the last value. */
  let valueMargin = Infinity;
  for (let at = 0; at < body.length; at = body.indexOf('\n', at) + 1) {
    const line = body.slice(at, body.indexOf('\n', at));
    if (margin === Infinity && !isUnderText && CODE.test(line)) continue;
    const text = line.replace(/^[ \t]+/, '');
    if (SAYS_NOTHING.test(text)) {
      isUnderText = text !== '' && !HEADING.test(line);
      continue;
    }
    const indent = line.length - text.length;
    if (indent > valueMargin) continue;
    if (margin === Infinity && NOT_FIRST.test(text)) return false;
    margin = Math.min(margin, indent);
    if (indent === margin && !YAML_KEY.test(text) && !YAML_MARK.test(text)) return false;
    if (DOCUMENT_END.test(text)) return true;
    const value = followValue(body, at + indent);
    if (value === null) return true;
    valueMargin = value.owner === undefined ? Infinity : value.owner - at;
    at = value.end;
  }
  return margin < Infinity;
}

/**
 * With an empty line under it `---` can be a rule too, and what is between it and the next one says
 * which. Text that can be both is taken for metadata, since a refusal costs the formatted view and a
 * mistake the metadata. `+++` never is a rule.
 */
function hasFrontMatter(text: string): boolean {
  const [, fence, body] = FRONT_MATTER.exec(text) ?? [];
  if (body === undefined) return false;
  return fence === '+++' || !body.startsWith('\n') || ODD_LINE_ENDS.test(body) || isMetadata(body);
}

/**
 * Read a document for the formatted view. Null when it cannot be edited there without losing some of
 * its source: too big, front matter, a block that is not one node of the view, or a text that an
 * untouched save would not reproduce.
 */
export function loadMarkdown(codec: MarkdownCodec, text: string): RichDocument | null {
  if (isTooBig(text)) return null;
  if (hasFrontMatter(text)) return null;
  const raws: string[] = [];
  const nodes: ProseMirrorNode[] = [];
  const separators = [''];
  for (const token of codec.lex(text)) {
    if (token.type === 'space') {
      separators[separators.length - 1] += token.raw;
      continue;
    }
    const node = nodes.length < MAX_BLOCKS ? codec.block(token) : null;
    if (node === null) return null;
    const raw = token.raw.replace(EDGE_NEWLINES, '');
    const start = token.raw.indexOf(raw);
    separators[separators.length - 1] += token.raw.slice(0, start);
    nodes.push(
      node.type.create({ ...node.attrs, srcIndex: nodes.length }, node.content, node.marks),
    );
    raws.push(raw);
    separators.push(token.raw.slice(start + raw.length));
  }
  const doc = codec.schema.topNodeType.createAndFill(null, nodes);
  const source = { raws, separators, nodes };
  return doc !== null && reconcile(codec, source, doc) === text ? { doc, source } : null;
}

/**
 * The text of an edited document: the source's own text for every block that still is what was read,
 * canonical markdown for the rest. Null when that does not read back as `doc` (a list pasted in a
 * table's cell, indented code moved under a list). The whole document in canonical markdown might, but
 * it would change blocks the owner did not touch, and nobody told.
 */
export function reconcile(
  codec: MarkdownCodec,
  source: MarkdownSource,
  doc: ProseMirrorNode,
): string | null {
  // Markdown has no empty paragraph. The one Enter leaves while the owner thinks is not in the file.
  const blocks = doc.children.filter((node) => !isBlank(node));
  const kept = keptTexts(codec, source, blocks);
  const texts = blocks.map((node, at) => kept[at] ?? codec.serialize(node));

  const before = source.raws.length === 0 ? '' : (source.separators[0] ?? '');
  const after = source.separators.at(-1) || (source.raws.length === 0 ? '\n' : '');
  if (blocks.length === 0) return source.raws.length === 0 ? (source.separators[0] ?? '') : after;
  const join = (between: (at: number) => string): string =>
    before + texts.map((text, at) => (at === 0 ? text : between(at) + text)).join('') + after;
  const reads = (text: string): boolean =>
    keepsItsPieces(codec, text, blocks, kept) || readsBackAs(codec, text, blocks);

  const close = join((at) => ownSeparator(source, blocks[at - 1], blocks[at]));
  if (reads(close)) return close;
  // A list right under a line of text ends that text until its first item is emptied. A blank line
  // around what was written keeps the two apart.
  const apart = join((at) => {
    const own = ownSeparator(source, blocks[at - 1], blocks[at]);
    const untouched = kept[at - 1] !== undefined && kept[at] !== undefined;
    return untouched || BLANK_LINE.test(own) ? own : '\n\n';
  });
  return reads(apart) ? apart : null;
}

/**
 * The newest text among an editor's documents, one after each edit and oldest first. Null when none of
 * them has one. An undo, or a block put back, makes one that has a text after others that had none, so
 * what one of them answers says nothing of the next.
 *
 * What markdown cannot write mostly is in one block, or in two that mean something else side by side.
 * Those read back alone tell, for nearly nothing, and most of them are the same in every document. Only
 * one whose every block and every pair passes is read as a whole.
 */
export function lastText(
  codec: MarkdownCodec,
  source: MarkdownSource,
  docs: readonly ProseMirrorNode[],
): string | null {
  const kept = remembered((node: ProseMirrorNode) => {
    const index = indexOf(node);
    return index !== null && isUnchanged(codec, source, index, node);
  });
  const writable = remembered(
    (node: ProseMirrorNode) =>
      kept(node) || sameContent(codec.parse(codec.serialize(node)), [node]),
  );
  const besides = remembered((above: ProseMirrorNode) =>
    remembered((below: ProseMirrorNode) => {
      // Neighbours in the source that nobody edited are written as they stand there.
      if (kept(above) && kept(below) && indexOf(below) === indexOf(above)! + 1) return true;
      const pair = codec.schema.topNodeType.create(null, [above, below]);
      return reconcile(codec, source, pair) !== null;
    }),
  );
  const blank = remembered(isBlank);
  const asNew = remembered((node: ProseMirrorNode) =>
    node.type.create({ ...node.attrs, srcIndex: null }, node.content, node.marks),
  );
  for (const doc of docs.toReversed()) {
    if (!doc.children.every(writable)) continue;
    // As `keptTexts` has it: the author's text of a block goes out once, and a copy is a new block.
    const written = new Set<number>();
    const blocks = doc.children
      .filter((node) => !blank(node))
      .map((node) => {
        const index = kept(node) ? indexOf(node) : null;
        if (index === null) return node;
        if (written.has(index)) return asNew(node);
        written.add(index);
        return node;
      });
    if (!blocks.every((node, at) => at === 0 || besides(blocks[at - 1]!)(node))) continue;
    const text = reconcile(codec, source, doc);
    if (text !== null) return text;
  }
  return null;
}

/** `answer`, worked out once for each block. */
function remembered<T>(answer: (node: ProseMirrorNode) => T): (node: ProseMirrorNode) => T {
  const answers = new Map<ProseMirrorNode, T>();
  return (node) => {
    if (!answers.has(node)) answers.set(node, answer(node));
    return answers.get(node)!;
  };
}

/** For every block that still is what was read, its own text. */
function keptTexts(
  codec: MarkdownCodec,
  source: MarkdownSource,
  blocks: readonly ProseMirrorNode[],
): (string | undefined)[] {
  const written = new Set<number>();
  return blocks.map((node) => {
    const index = indexOf(node);
    // A split or a pasted copy carries the index too; the block's text is written once.
    if (index === null || written.has(index) || !isUnchanged(codec, source, index, node)) {
      return undefined;
    }
    written.add(index);
    return source.raws[index];
  });
}

const BLANK_LINE = /\n[ \t]*\n/;

/**
 * The proof without reading all of it: the text falls into the very pieces it was put together from,
 * so a kept one means what it meant in the source and only the written ones are read back.
 */
function keepsItsPieces(
  codec: MarkdownCodec,
  text: string,
  blocks: readonly ProseMirrorNode[],
  kept: readonly (string | undefined)[],
): boolean {
  const tokens = codec.lex(text).filter((token) => token.type !== 'space');
  if (tokens.length !== blocks.length) return false;
  return tokens.every(({ raw }, at) =>
    kept[at] === undefined
      ? sameContent(codec.parse(raw), blocks.slice(at, at + 1))
      : raw.replace(EDGE_NEWLINES, '') === kept[at],
  );
}

const readsBackAs = (
  codec: MarkdownCodec,
  text: string,
  blocks: readonly ProseMirrorNode[],
): boolean => sameContent(codec.parse(text), blocks);

const indexOf = (node: ProseMirrorNode): number | null => {
  const index: unknown = node.attrs['srcIndex'];
  return typeof index === 'number' ? index : null;
};

function isUnchanged(
  codec: MarkdownCodec,
  source: MarkdownSource,
  index: number,
  node: ProseMirrorNode,
): boolean {
  const original = source.nodes[index];
  if (original === undefined) return false;
  // Nodes are shared between versions of a document, so an untouched block is the same object and
  // this costs nothing; only what an edit reached is serialised.
  return node.eq(original) || codec.serialize(node) === codec.serialize(original);
}

/** The author's own spacing between two blocks that are still neighbours, a blank line otherwise. */
function ownSeparator(
  source: MarkdownSource,
  above: ProseMirrorNode | undefined,
  below: ProseMirrorNode | undefined,
): string {
  const at = above && indexOf(above);
  const next = below && indexOf(below);
  if (typeof at !== 'number' || next !== at + 1) return '\n\n';
  return source.separators[next] ?? '\n\n';
}

// ── What two documents have to agree on ───────────────────────────────────────
//
// The proof compares what markdown can say. An editor's tree also holds what it cannot (the empty
// paragraph after Enter, a trailing space, a bold space), and those differences are no loss.

const LISTS = new Set(['bulletList', 'orderedList', 'taskList']);

/** The attributes markdown writes. The rest (a pasted cell's width, a link's `target`) it cannot. */
const WRITTEN: Partial<Record<string, readonly string[]>> = {
  heading: ['level'],
  orderedList: ['start'],
  taskItem: ['checked'],
  codeBlock: ['language'],
  image: ['src', 'alt', 'title'],
  link: ['href', 'title'],
};

const attrsOf = (type: string, attrs: Attrs): string =>
  JSON.stringify((WRITTEN[type] ?? []).map((name) => attrs[name] ?? null));

type Shape = [type: string, attrs: string, content: Shape[] | string];

/** Two runs of blocks that are the same document to markdown. */
export const sameContent = (
  a: readonly ProseMirrorNode[],
  b: readonly ProseMirrorNode[],
): boolean => JSON.stringify(shapes(a)) === JSON.stringify(shapes(b));

function shapes(nodes: readonly ProseMirrorNode[]): Shape[] {
  const out: Shape[] = [];
  for (const node of nodes) {
    if (isBlank(node)) continue;
    const next = shape(node);
    const before = out.at(-1);
    // Two lists of one kind side by side are one list to markdown, however they are spaced.
    if (before !== undefined && before[0] === next[0] && LISTS.has(next[0])) {
      before[2] = [...(before[2] as Shape[]), ...(next[2] as Shape[])];
    } else {
      out.push(next);
    }
  }
  return out;
}

function shape(node: ProseMirrorNode): Shape {
  let content: Shape[] | string;
  if (node.type.spec.code) content = node.textContent;
  // A heading is one line of source.
  else if (node.type.name === 'heading') content = inlineShape(node).replace(/[\n\v]+/g, ' ');
  else if (node.isTextblock) content = inlineShape(node);
  else if (node.type.spec['tableRole'] === 'table') content = tableShape(node);
  else content = shapes(node.children);
  return [node.type.name, attrsOf(node.type.name, node.attrs), content];
}

/**
 * A table as markdown has it: a row of headers and no other header, one alignment to a column, and as
 * many cells in every row. One pasted without them, or given a row that is not aligned yet, is written
 * with them and loses nothing.
 */
function tableShape(table: ProseMirrorNode): string {
  const rows = table.children.map((row) => row.children);
  const columns = Array.from(
    { length: Math.max(0, ...rows.map((row) => row.length)) },
    (_, at) => at,
  );
  const aligns = columns.map((at) => {
    const aligned = rows.find((row) => row[at]?.attrs['align']);
    return aligned?.[at]?.attrs['align'] as unknown;
  });
  const isHeader = (cell: ProseMirrorNode) => cell.type.spec['tableRole'] === 'header_cell';
  const written = rows[0]?.some(isHeader) ? rows : [[], ...rows];
  return JSON.stringify([aligns, written.map((row) => columns.map((at) => cellShape(row[at])))]);
}

/** A cell is one line of source, and its paragraphs are written as line breaks in it. */
const cellShape = (cell: ProseMirrorNode | undefined): string =>
  (cell?.children ?? []).map(inlineShape).filter(Boolean).join(HARD);

const isBlank = (node: ProseMirrorNode): boolean =>
  node.type.name === 'paragraph' && inlineShape(node) === '';

const HARD = '\v';
const SOFT = '\n';

/** A textblock's content as one string: words tagged with their marks, and the breaks between them. */
function inlineShape(node: ProseMirrorNode): string {
  let out = '';
  let current = '';
  const put = (marks: string, piece: string): void => {
    if (marks !== current) out += `\u0001${marks}\u0002`;
    current = marks;
    out += piece;
  };
  node.forEach((child) => {
    if (child.type.name === 'hardBreak') {
      out += HARD;
      // What follows may as well be the next paragraph of a cell, which starts with no marks. In a
      // heading it is a space.
      if (node.type.name !== 'heading') current = '';
    } else if (child.type.name === 'softBreak') out += SOFT;
    else if (!child.isText)
      put(marksOf(child), child.type.name + attrsOf(child.type.name, child.attrs));
    else if (child.marks.some((mark) => mark.type.spec.code)) put(marksOf(child), child.text ?? '');
    else {
      // The space at the edge of a bold word is written outside it, so no space carries a mark.
      for (const piece of (child.text ?? '').split(/([ \t\u00a0]+)/)) {
        if (/^[ \t\u00a0]*$/.test(piece)) out += piece;
        else put(marksOf(child), piece);
      }
    }
  });
  // `<br>` at the end of a line is one break, and the file's own newline after it says nothing more.
  return out
    .replace(/[ \t]*\n[ \t]*/g, SOFT)
    .replace(/[ \t\n]*\v[ \t\n]*/g, HARD)
    .replace(/^[ \t\n\v]+|[ \t\n\v]+$/g, '');
}

function marksOf(node: ProseMirrorNode): string {
  return node.marks
    .filter((mark) => mark.type.name !== 'link' || !isBareLink(mark.attrs, node.text))
    .map((mark) => mark.type.name + attrsOf(mark.type.name, mark.attrs))
    .sort()
    .join();
}

/**
 * An address that is its own text, in a form markdown links by itself: written bare it is a link,
 * whether or not the tree says so. `[README.md](README.md)` is not one, and stays a link.
 */
export function isBareLink(attrs: Attrs, text: string | undefined): boolean {
  const href: unknown = attrs['href'];
  if (text === undefined || attrs['title']) return false;
  if (/^(?:https?|ftp):\/\/\S+$/i.test(text)) return href === text;
  if (/^www\.\S+$/i.test(text)) return href === `http://${text}`;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) && href === `mailto:${text}`;
}
