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
import { TableMap } from '@tiptap/pm/tables';

/** Above either limit an edit would hold up typing: every save reads the whole result back. */
export const MAX_TEXT_BYTES = 600 * 1024;
export const MAX_BLOCKS = 5000;

/** Whether a file of this text, its line ends and byte order mark included, is over the size limit. */
export const isTooBig = (text: string): boolean =>
  text.length > MAX_TEXT_BYTES || new Blob([text]).size > MAX_TEXT_BYTES;

/** Where a block is written. */
export interface Place {
  /** The author's text of it: a tag that stands unescaped there stays one. */
  raw?: string | undefined;
  /** The markers of the lists beside it: with the same one they would be one list. */
  taken?: string;
}

/** What this module needs of the markdown parser and serialiser (rich-markdown-schema.ts). */
export interface MarkdownCodec {
  schema: Schema;
  /** The top-level blocks of a text; their `raw` strings joined are the text. */
  lex: (text: string) => readonly { type: string; raw: string }[];
  /**
   * The one node a top-level token stands for. Null when it is not exactly one, or when the token
   * holds something the node, written out, does not (some html, a link definition, a numbered task).
   */
  block: (token: { type: string; raw: string }) => ProseMirrorNode | null;
  /** The top-level nodes of a text. */
  parse: (text: string) => readonly ProseMirrorNode[];
  /** One top-level node in canonical markdown, with no newline at either end. */
  serialize: (node: ProseMirrorNode, place?: Place) => string;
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
// formatted view would then offer the metadata as prose to edit. YAML may have directives above it, and
// a comment behind the mark that ends it.
const FRONT_MATTER =
  /^(?:%.*\n(?:[ \t]*(?:[%#].*)?\n)*)?(---|\+\+\+)[ \t]*\n(?:[\s\S]*?\n)?(?:\1|\.\.\.)(?:[ \t].*)?(?:\n|$)/;

/**
 * Whether the text begins with metadata, or with a rule that has another one below it. What is between
 * them does not say which for certain, and a refusal costs the formatted view, a mistake the metadata.
 */
export const hasFrontMatter = (text: string): boolean => FRONT_MATTER.test(text);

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
  const texts: string[] = [];
  const markerAt = (at: number): string => markerOf(blocks[at], texts[at] ?? kept[at]);
  blocks.forEach((node, at) => {
    const raw = source.raws[indexOf(node) ?? -1];
    const above = isOneList(source, blocks[at - 1], node) ? '' : markerAt(at - 1);
    const below = isOneList(source, node, blocks[at + 1]) ? '' : markerAt(at + 1);
    // Bullets and tasks under one marker are neither, and what was between these two is gone.
    const isTaken = above !== '' && above === markerAt(at) && blocks[at - 1]?.type !== node.type;
    if (isTaken) kept[at] = undefined;
    texts.push(kept[at] ?? codec.serialize(node, { raw, taken: above + below }));
  });

  const before = source.raws.length === 0 ? '' : (source.separators[0] ?? '');
  // The parser drops a space at the very end, and an empty item written there ends in one.
  const isCut = kept.at(-1) === undefined && texts.at(-1)?.endsWith(' ');
  const after = source.separators.at(-1) || (source.raws.length === 0 || isCut ? '\n' : '');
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

/** What tells a list from the one beside it. */
const markerOf = (node: ProseMirrorNode | undefined, text = ''): string =>
  (LISTS.has(node?.type.name ?? '') && /[-+*.)]/.exec(text)?.[0]) || '';

/** Whether the author wrote the two under one marker: tasks and bullets of one list are two blocks. */
function isOneList(
  source: MarkdownSource,
  above: ProseMirrorNode | undefined,
  below: ProseMirrorNode | undefined,
): boolean {
  const at = above && indexOf(above);
  if (typeof at !== 'number' || !below || indexOf(below) !== at + 1) return false;
  return markerOf(above, source.raws[at]) === markerOf(below, source.raws[at + 1]);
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
 * with them and loses nothing. A merged cell is in the first of the places it covers and the others are
 * empty: markdown has none, so what is written behind one would be read a column too early.
 */
function tableShape(table: ProseMirrorNode): string {
  const { width, height, map } = TableMap.get(table);
  const placed = new Set<number>();
  const places = map.map((at) => {
    // A row that is short has no cell there.
    if (at === 0 || placed.has(at)) return undefined;
    placed.add(at);
    return table.nodeAt(at) ?? undefined;
  });
  const rows = Array.from({ length: height }, (_, at) =>
    places.slice(at * width, (at + 1) * width),
  );
  const columns = Array.from({ length: width }, (_, at) => at);
  const aligns = columns.map((at) => {
    const aligned = rows.find((row) => row[at]?.attrs['align']);
    return aligned?.[at]?.attrs['align'] as unknown;
  });
  const isHeader = (cell: ProseMirrorNode | undefined) =>
    cell?.type.spec['tableRole'] === 'header_cell';
  const written = rows[0]?.some(isHeader) ? rows : [[], ...rows];
  return JSON.stringify([aligns, written.map((row) => columns.map((at) => cellShape(row[at])))]);
}

/** A cell is one line of source, and its paragraphs are written as line breaks in it. */
const cellShape = (cell: ProseMirrorNode | undefined): string =>
  (cell?.children ?? [])
    .map(inlineShape)
    .join(HARD)
    .replace(/^\v+|\v+$/g, '');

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
