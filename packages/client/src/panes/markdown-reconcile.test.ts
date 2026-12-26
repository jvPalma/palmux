import { describe, expect, it } from 'vitest';
import { Fragment, Slice, type Node as ProseMirrorNode } from '@tiptap/pm/model';
import {
  lastText,
  loadMarkdown,
  MAX_BLOCKS,
  MAX_TEXT_BYTES,
  reconcile,
  type MarkdownCodec,
  type RichDocument,
} from './markdown-reconcile';
import { markdownCodec } from './rich-markdown-schema';

const codec = markdownCodec();

function load(text: string): RichDocument {
  const loaded = loadMarkdown(codec, text);
  if (loaded === null) throw new Error('the gate refused the document');
  return loaded;
}

const blocksOf = (doc: ProseMirrorNode): ProseMirrorNode[] => [...doc.children];
const docOf = (blocks: readonly ProseMirrorNode[]): ProseMirrorNode =>
  codec.schema.topNodeType.create(null, blocks);

/** The block with its text replaced and its `srcIndex` kept, as typing in it leaves it. */
const retyped = (block: ProseMirrorNode, text: string): ProseMirrorNode =>
  block.type.create(block.attrs, codec.schema.text(text));

const paragraph = (text: string): ProseMirrorNode =>
  codec.schema.nodes['paragraph']!.create(null, text === '' ? null : codec.schema.text(text));

const typesOf = (nodes: readonly ProseMirrorNode[]): string[] =>
  nodes.map((node) => node.type.name);

/** The text of the file once `words` are typed behind the first `word`. */
function typedBehind(word: string, text: string, words = '!'): string | null {
  const { doc, source } = load(text);
  let end = -1;
  doc.descendants((node, at) => {
    if (end === -1 && node.isText && node.text!.includes(word)) {
      end = at + node.text!.indexOf(word) + word.length;
    }
  });
  const typed = codec.schema.text(words, doc.resolve(end).marks());
  return reconcile(codec, source, doc.replace(end, end, new Slice(Fragment.from(typed), 0, 0)));
}

const README = `# palmux

A **web** terminal with __bold__ and *stars*, and a [link](./docs/setup.md "Setup").
A second line of the same paragraph.


Two blank lines above, and trailing spaces here  
make a hard break.

Setext title
------------

* star bullet
* another
  with a wrapped line
    * nested

1) one
2) two

- [ ] open
- [x] done

| a | b |
|---|:-:|
| 1 | \`x | y\` |

~~~ts
const a = 1;

const b = 2;
~~~

    indented code

> quoted
> > twice

![logo](./img/logo.png)
***
The end, with snake_case, a [^1] note & an &mdash; entity.
`;

describe('a document that was not edited', () => {
  it('round-trips byte for byte', () => {
    const { doc, source } = load(README);
    expect(reconcile(codec, source, doc)).toBe(README);
  });

  it.each([
    ['nothing', ''],
    ['blank lines only', '\n\n'],
    ['no final newline', '# a\n\nb'],
    ['blank lines at both ends', '\n\n# a\n\n\n\nb\n\n\n'],
    ['a heading with no blank line under it', '# a\nb\n## c\nd\n'],
  ])('round-trips %s', (_name, text) => {
    const { doc, source } = load(text);
    expect(reconcile(codec, source, doc)).toBe(text);
  });
});

describe('one edited block', () => {
  it('keeps `*` bullets and `__bold__` when another paragraph changes', () => {
    const text = '* one\n* two\n\n__bold__ and *it*\n\nedit me\n\n+ plus\n';
    const { doc, source } = load(text);
    const blocks = blocksOf(doc);
    blocks[2] = retyped(blocks[2]!, 'edited');
    expect(reconcile(codec, source, docOf(blocks))).toBe(
      '* one\n* two\n\n__bold__ and *it*\n\nedited\n\n+ plus\n',
    );
  });

  it('writes a changed block in canonical markdown', () => {
    const { doc, source } = load('* one\n* two\n\nrest\n');
    const list = blocksOf(doc)[0]!;
    const item = list.child(0);
    const changed = list.type.create(list.attrs, [
      item.type.create(item.attrs, retyped(item.child(0), 'uno')),
      list.child(1),
    ]);
    expect(reconcile(codec, source, docOf([changed, doc.child(1)]))).toBe('- uno\n- two\n\nrest\n');
  });

  it('keeps every other byte: separators, the hard-wrapped lines and the final newline', () => {
    const { doc, source } = load(README);
    for (let at = 0; at < doc.childCount; at += 1) {
      const blocks = blocksOf(doc);
      const edited = blocks[at]!;
      if (edited.type.name !== 'paragraph') continue;
      blocks[at] = retyped(edited, 'edited');
      const out = reconcile(codec, source, docOf(blocks));
      const raw = source.raws[at]!;
      expect(out).toBe(README.replace(raw, 'edited'));
    }
  });

  it('writes no more of a blank paragraph than the file had', () => {
    const { doc, source } = load('one\n\ntwo\n');
    const [one, two] = blocksOf(doc);
    expect(reconcile(codec, source, docOf([one!, paragraph(''), two!, paragraph('')]))).toBe(
      'one\n\ntwo\n',
    );
  });

  it('puts a new block between two others with blank lines around it', () => {
    const { doc, source } = load('# a\nb\n');
    const [a, b] = blocksOf(doc);
    expect(reconcile(codec, source, docOf([a!, paragraph('new'), b!]))).toBe('# a\n\nnew\n\nb\n');
  });

  it('parts a list from the line above it when its first item is emptied', () => {
    const { doc, source } = load('__intro__\n- a\n- b\n\n__end__\n');
    const [intro, list, end] = blocksOf(doc);
    const item = list!.child(0);
    const emptied = list!.type.create(list!.attrs, [
      item.type.create(null, paragraph('')),
      list!.child(1),
    ]);
    expect(reconcile(codec, source, docOf([intro!, emptied, end!]))).toBe(
      '__intro__\n\n- \n- b\n\n__end__\n',
    );
  });

  it('parts a heading that became a paragraph from the line under it', () => {
    const { doc, source } = load('# a\nb\n');
    const [a, b] = blocksOf(doc);
    const plain = codec.schema.nodes['paragraph']!.create({ srcIndex: 0 }, a!.content);
    expect(reconcile(codec, source, docOf([plain, b!]))).toBe('a\n\nb\n');
  });
});

describe('what the owner did not type inside an edited paragraph', () => {
  const editEnd = (text: string): string | null => {
    const { doc, source } = load(text);
    const block = doc.child(0);
    const next = block.copy(block.content.addToEnd(codec.schema.text(' more')));
    return reconcile(codec, source, docOf([next]));
  };

  it.each([
    ['a wrapped line', 'one\ntwo', 'one\ntwo more'],
    ['a hard break', 'one  \ntwo', 'one  \ntwo more'],
    [
      'snake_case, a footnote and an ampersand',
      'a snake_case [^1] R&D > x',
      'a snake_case [^1] R&D > x more',
    ],
    ['a bare address', 'see https://a.example/x_y now', 'see https://a.example/x_y now more'],
    ['a <br> at the end of a line', 'one<br>\ntwo', 'one  \ntwo more'],
    ['an escaped star', 'a \\*literal\\* star', 'a \\*literal\\* star more'],
    ['an image destination', '![logo](./img/logo.png) text', '![logo](./img/logo.png) text more'],
    ['a destination with a space', '[x](<./my notes.md>) text', '[x](<./my notes.md>) text more'],
    ['parentheses that close first', '[x](<foo)bar(.md>) text', '[x](<foo)bar(.md>) text more'],
    ['parentheses in pairs', '[x](./a(b(c)).md) text', '[x](./a(b(c)).md) text more'],
    ['a backslash in a destination', '[x](<a\\\\_b.md>) text', '[x](<a\\\\_b.md>) text more'],
    ['bold over a wrapped line', '**one\ntwo** three', '**one\ntwo** three more'],
    ['a tag', '<config> two', '<config> two more'],
    ['the spaces of code over a wrapped line', 'a `b  c\n   d` e', 'a `b  c d` e more'],
  ])('keeps %s', (_name, text, expected) => {
    expect(editEnd(text)).toBe(expected);
  });

  // One escape that is needed is no reason for the others, which would break what they stand in.
  it.each([
    ['a footnote', 'See the docs[^1] here.'],
    ['the kind of a note', '> [!NOTE]\n> Mind the gap here.'],
    ['a formula', 'Let $x_1$ and $\\alpha_{2}$ be here.'],
    ['names, brackets and signs', 'a snake_case [x] R&D 1 < 2 > 0 here.'],
    ['an address', 'https://a.example/x_y here.'],
  ])('keeps %s beside words that need an escape', (_name, text) => {
    expect(typedBehind('here.', `${text}\n`, ' a*b*c and [d](e)')).toBe(
      `${text} a\\*b\\*c and [d\\](e)\n`,
    );
  });

  it.each([
    '# not a heading',
    '- not a list',
    '1. not a list',
    '+ plus',
    '> not a quote',
    '***',
    'a **b',
    '    not code',
    '``` not a fence',
    '<b>not html</b>',
    '&amp; as typed',
    '[a](b)',
    'a. not a list',
    '| a | b |',
  ])('writes the typed text %j so that it reads back as the same text', (typed) => {
    const { doc, source } = load('__keep__\n\nedit\n');
    const blocks = blocksOf(doc);
    blocks[1] = retyped(blocks[1]!, typed);
    const out = reconcile(codec, source, docOf(blocks));
    expect(out).toMatch(/^__keep__\n\n/);
    const back = load(out!).doc;
    expect(back.childCount).toBe(2);
    expect(back.child(1).type.name).toBe('paragraph');
    expect(back.child(1).textContent).toBe(typed.trim());
  });

  it('fences code that holds a fence with a longer one', () => {
    const { doc, source } = load('__keep__\n\n~~~md\nx\n~~~\n');
    const blocks = blocksOf(doc);
    blocks[1] = retyped(blocks[1]!, '```ts\nx\n```');
    expect(reconcile(codec, source, docOf(blocks))).toBe(
      '__keep__\n\n````md\n```ts\nx\n```\n````\n',
    );
  });
});

describe('words that another reader takes for a tag', () => {
  it.each([
    ['a placeholder', 'Run palmux open <file> now', 'Run palmux open \\<file> now'],
    ['a type', 'Promise<User>', 'Promise\\<User>'],
    ['html as it is typed', '<b class="x">y</b><br>', '\\<b class="x">y\\</b>\\<br>'],
    ['a comment', 'a <!-- b --> c', 'a \\<!-- b --> c'],
    ['an instruction', 'a <?php b ?> <!DOCTYPE c>', 'a \\<?php b ?> \\<!DOCTYPE c>'],
    ['a tag between two signs of a formula', '$DIR/<name>$EXT', '$DIR/\\<name>$EXT'],
    ['a tag behind a backslash', 'a \\<file>', 'a \\\\\\<file>'],
    [
      'a tag among words that need every escape',
      '$a*b$ <file> $c*d$',
      '$a\\*b$ &lt;file&gt; $c\\*d$',
    ],
    ['no tag', 'a <b and 1 < 2 > 0 <- c', 'a <b and 1 < 2 > 0 <- c'],
  ])('are escaped where they are typed: %s', (_name, typed, expected) => {
    expect(typedBehind('Here:', 'Here:\n', ` ${typed}`)).toBe(`Here: ${expected}\n`);
  });

  it.each([
    ['a paragraph', 'Promise&lt;User&gt; or \\<file> end\n', 'Promise\\<User> or \\<file> end!\n'],
    ['a list', '- Promise&lt;User>\n- end\n', '- Promise\\<User>\n- end!\n'],
    ['a table', '| \\<file> | end |\n| --- | --- |\n', '| \\<file> | end! |\n| ------- | ---- |\n'],
  ])('stay escaped where something else is edited: in %s', (_name, text, expected) => {
    expect(typedBehind('end', text)).toBe(expected);
  });

  it('stay a tag where the author wrote one', () => {
    const text = '- a <config>*b*</config> <Badge type="x" /> end\n';
    expect(typedBehind('end', text, ' <file>')).toBe(text.replace('end', 'end \\<file>'));
    expect(typedBehind('end', '<config> `<file>` end\n', ' <file>')).toBe(
      '<config> `<file>` end \\<file>\n',
    );
  });
});

it('keeps an empty item at the end of a file that has no last newline', () => {
  const { doc, source } = load('- a');
  const [list] = blocksOf(doc);
  const item = codec.schema.nodes['listItem']!.create(null, paragraph(''));
  const out = reconcile(codec, source, docOf([list!.copy(list!.content.addToEnd(item))]));
  expect(out).toBe('- a\n- \n');
  expect(loadMarkdown(codec, out!)).not.toBeNull();
});

it('opens again with a quote that was left with no words', () => {
  const { doc, source } = load('a\n\n> b\n');
  const [first, quote] = blocksOf(doc);
  const out = reconcile(codec, source, docOf([first!, quote!.copy(Fragment.from(paragraph('')))]));
  expect(out).toBe('a\n\n>\n');
  expect(typesOf(load(out!).doc.children)).toEqual(['paragraph', 'blockquote']);
});

describe('two lists side by side', () => {
  const list = (type: string, item: string, ...texts: string[]) =>
    codec.schema.nodes[type]!.create(
      null,
      texts.map((text) => codec.schema.nodes[item]!.create(null, paragraph(text))),
    );
  const bullets = (...texts: string[]) => list('bulletList', 'listItem', ...texts);
  const tasks = (...texts: string[]) => list('taskList', 'taskItem', ...texts);
  /** What is written, once it is known to open as the same blocks. */
  const written = (text: string, blocks: (read: ProseMirrorNode[]) => ProseMirrorNode[]) => {
    const { doc, source } = load(text);
    const edited = blocks(blocksOf(doc));
    const out = reconcile(codec, source, docOf(edited));
    expect(typesOf(load(out!).doc.children)).toEqual(typesOf(edited));
    return out;
  };

  it('stay two when tasks come behind bullets, or before them', () => {
    expect(written('- one\n- two\n', ([one]) => [one!, tasks('call Ana')])).toBe(
      '- one\n- two\n\n* [ ] call Ana\n',
    );
    expect(written('- [ ] one\n', ([one]) => [bullets('new'), one!])).toBe('* new\n\n- [ ] one\n');
    expect(written('* one\n', ([one]) => [one!, tasks('new'), bullets('end')])).toBe(
      '* one\n\n- [ ] new\n\n* end\n',
    );
    expect(
      written('* one\n\nmiddle\n\n- end\n', ([one, , end]) => [one!, tasks('new'), end!]),
    ).toBe('* one\n\n+ [ ] new\n\n- end\n');
  });

  it('stay two when what was between them is gone', () => {
    expect(written('- one\n\nmiddle\n\n-   [ ] two\n', ([one, , two]) => [one!, two!])).toBe(
      '- one\n\n* [ ] two\n',
    );
  });

  it('stay two in an item and in a quote', () => {
    const { bulletList, listItem, blockquote } = codec.schema.nodes;
    const both = [paragraph('a'), bullets('b'), bullets('c')];
    const inItem = bulletList!.create(null, listItem!.create(null, both));
    expect(written('', () => [inItem])).toBe('- a\n  - b\n\n  * c\n');
    expect(written('', () => [blockquote!.create(null, both)])).toBe('> a\n>\n> - b\n>\n> * c\n');
  });

  it('keep one marker where they are tasks apart in an item, which are one list to other readers', () => {
    expect(typedBehind('a', '1. x\n\n   - [ ] a\n\n   - [ ] b\n\n   - [ ] c\n\n2. y\n')).toBe(
      '1. x\n   - [ ] a!\n\n   - [ ] b\n\n   - [ ] c\n2. y\n',
    );
  });

  it('stay two when one of them is edited', () => {
    expect(typedBehind('c', '1. a\n2. b\n\n1) c\n')).toBe('1. a\n2. b\n\n1) c!\n');
    expect(typedBehind('a', '1) a\n\n1. c\n')).toBe('1) a!\n\n1. c\n');
    expect(typedBehind('b', '- a\n\n* b\n')).toBe('- a\n\n* b!\n');
    expect(typedBehind('x', '- x\n  1. a\n\n  1) b\n')).toBe('- x!\n  1. a\n\n  1) b\n');
  });
});

describe('code under a line of a list or a quote', () => {
  it.each([
    [
      'in a task, further in than its text',
      '- [ ] Install:\n    ```sh\n    yarn install\n      --flag\n    ```\n- [ ] Run\n',
      '- [ ] Install:\n  ```sh\n  yarn install\n    --flag\n  ```\n- [ ] Run!\n',
    ],
    [
      'in a numbered item, one column in',
      '1. One:\n\n    ~~~js title="a b"\n    x()\n    ~~~\n\n2. Run\n',
      '1. One:\n   ```js title="a b"\n   x()\n   ```\n2. Run!\n',
    ],
    [
      'behind a tab',
      '- One:\n\t```\n\ta\n\n\tb\n\t```\n- Run\n',
      '- One:\n  ```\n  a\n\n  b\n  ```\n- Run!\n',
    ],
    ['with nothing in it', '- One:\n   ```\n   ```\n- Run\n', '- One:\n  ```\n\n  ```\n- Run!\n'],
    [
      'in a quote',
      '> One:\n>  ```sh\n>  a\n>  ```\n>\n> Run\n',
      '> One:\n>\n> ```sh\n> a\n> ```\n>\n> Run!\n',
    ],
    [
      'by its indent alone',
      '- One:\n\n      a\n        b\n\n- Run\n',
      '- One:\n  ```\n  a\n    b\n  ```\n- Run!\n',
    ],
  ])('stays %s', (_name, text, expected) => {
    expect(typedBehind('Run', text)).toBe(expected);
  });
});

describe('one edited cell', () => {
  const nodeOf = (name: string, ...content: ProseMirrorNode[]) =>
    codec.schema.nodes[name]!.create(null, content);
  /** The document with its table's rows changed. */
  const withRows = (
    doc: ProseMirrorNode,
    change: (rows: ProseMirrorNode[]) => ProseMirrorNode[],
  ) => {
    const table = doc.child(0);
    return docOf([table.type.create(table.attrs, change([...table.children]))]);
  };
  const inCell = (cell: ProseMirrorNode, text: string) =>
    cell.type.create(cell.attrs, paragraph(text));
  const typedIn = (table: ProseMirrorNode) =>
    table.replace(4, 4, new Slice(Fragment.from(codec.schema.text('!')), 0, 0));

  it('keeps every space of the others: in code, in an address and between words', () => {
    const { doc, source } = load(
      '|a|b|\n|-|-|\n|x|`echo "a  b"`|\n|y|![p](<./my  img.png>)|\n|z|two  spaces|\n',
    );
    const edited = withRows(doc, ([head, first, ...rest]) => [
      head!,
      first!.type.create(null, [inCell(first!.child(0), 'edited'), first!.child(1)]),
      ...rest,
    ]);
    const out = reconcile(codec, source, edited);
    expect(out?.split('\n').map((line) => line.split(/ *\| */)[2])).toEqual([
      'b',
      expect.stringMatching(/^-+$/),
      '`echo "a  b"`',
      '![p](<./my  img.png>)',
      'two  spaces',
      undefined,
    ]);
    expect(out).toContain('| edited |');
  });

  it('may be parted by Enter behind a code span', () => {
    const { doc, source } = load('| a |\n| --- |\n| `x` y |\n');
    const edited = withRows(doc, ([head, row]) => {
      const text = row!.child(0).child(0);
      return [
        head!,
        nodeOf('tableRow', nodeOf('tableCell', text.cut(0, 1), text.cut(1, text.content.size))),
      ];
    });
    expect(reconcile(codec, source, edited)).toBe('| a        |\n| -------- |\n| `x`<br>y |\n');
  });

  it.each([
    ['nothing behind Enter', ['milk', ''], 'milk'],
    ['nothing before it', ['', 'milk'], 'milk'],
    ['a word behind two', ['milk', '', 'eggs'], 'milk<br><br>eggs'],
    ['nothing at all', ['', ''], ''],
  ])('is written with no line break at its edges: %s', (_name, texts, expected) => {
    const { doc, source } = load('| a |\n| --- |\n| b |\n');
    const cell = nodeOf('tableCell', ...texts.map(paragraph));
    const out = reconcile(
      codec,
      source,
      withRows(doc, ([head]) => [head!, nodeOf('tableRow', cell)]),
    );
    expect(out?.split('\n').at(-2)).toBe(`| ${expected.padEnd(3)} |`);
    expect(loadMarkdown(codec, out!)).not.toBeNull();
  });

  it('may be in a row added under aligned columns', () => {
    const { doc, source } = load('| a | b |\n| :-: | --: |\n| 1 | 2 |\n');
    const cell = (text: string) => nodeOf('tableCell', paragraph(text));
    const out = reconcile(
      codec,
      source,
      withRows(doc, (rows) => [...rows, nodeOf('tableRow', cell('3'), cell(''))]),
    );
    expect(out?.split('\n').at(-2)).toMatch(/^\| 3 +\| +\|$/);
  });

  it.each([
    ['a heading', '# Next\n'],
    ['a list', '- one\n- two\n'],
  ])('keeps %s right under a table with a `|` in code', (_name, below) => {
    const { doc, source } = load(`| a | b |\n| --- | --- |\n| 1 | \`x | y\` |\n${below}`);
    const out = reconcile(codec, source, docOf([typedIn(doc.child(0)), ...doc.children.slice(1)]));
    expect(out).toBe(`| a!  | b        |\n| --- | -------- |\n| 1   | \`x \\| y\` |\n${below}`);
  });

  it('is not written when a merged cell moves the ones behind it to other columns', () => {
    const { source } = load('');
    const cell = (text: string, span?: { colspan?: number; rowspan?: number }) =>
      codec.schema.nodes['tableCell']!.create(span ?? null, paragraph(text));
    const head = (text: string) => nodeOf('tableHeader', paragraph(text));
    const write = (...rows: ProseMirrorNode[][]) =>
      reconcile(
        codec,
        source,
        docOf([nodeOf('table', ...rows.map((cells) => nodeOf('tableRow', ...cells)))]),
      );
    const heads = [head('h1'), head('h2'), head('h3')];
    expect(write(heads, [cell('wide', { colspan: 2 }), cell('last')])).toBeNull();
    expect(
      write(heads, [cell('tall', { rowspan: 2 }), cell('x'), cell('y')], [cell('z'), cell('w')]),
    ).toBeNull();
    // With nothing behind it, the columns it covers are empty ones to markdown.
    expect(write([head('h1'), head('h2')], [cell('wide', { colspan: 2 })])).toBe(
      '| h1   | h2  |\n| ---- | --- |\n| wide |     |\n',
    );
    expect(
      write([head('h1'), head('h2')], [cell('x'), cell('tall', { rowspan: 2 })], [cell('y')]),
    ).toBe('| h1  | h2   |\n| --- | ---- |\n| x   | tall |\n| y   |      |\n');
  });

  it('may be in a pasted table with no header row, a header column and a merged cell', () => {
    const { source } = load('');
    const head = (text: string) => nodeOf('tableHeader', paragraph(text));
    const cell = (text: string) => nodeOf('tableCell', paragraph(text));
    const table = (...rows: ProseMirrorNode[][]) =>
      nodeOf('table', ...rows.map((cells) => nodeOf('tableRow', ...cells)));
    expect(
      reconcile(codec, source, docOf([table([cell('a'), cell('b')], [cell('c'), cell('d')])])),
    ).toBe('|     |     |\n| --- | --- |\n| a   | b   |\n| c   | d   |\n');
    expect(
      reconcile(codec, source, docOf([table([head('a'), head('b')], [head('c')], [cell('d')])])),
    ).toBe('| a   | b   |\n| --- | --- |\n| c   |     |\n| d   |     |\n');
  });
});

describe('a block still being typed', () => {
  const node = (
    name: string,
    attrs: Record<string, unknown> | null,
    ...content: ProseMirrorNode[]
  ) => codec.schema.nodes[name]!.create(attrs, content);
  const bold = (text: string) => codec.schema.text(text, [codec.schema.marks['bold']!.create()]);
  const item = (...content: ProseMirrorNode[]) => node('listItem', null, ...content);
  const task = (checked: boolean, ...content: ProseMirrorNode[]) =>
    node('taskItem', { checked }, ...content);

  it.each([
    ['an empty heading', node('heading', { level: 2 }), '##'],
    [
      'a new list item',
      node('bulletList', null, item(paragraph('a')), item(paragraph(''))),
      '- a\n- ',
    ],
    [
      'a new nested item',
      node('bulletList', null, item(paragraph('a'), node('bulletList', null, item(paragraph(''))))),
      '- a\n\n  - ',
    ],
    [
      'a new task',
      node('taskList', null, task(true, paragraph('a')), task(false, paragraph(''))),
      '- [x] a\n- [ ] ',
    ],
    [
      'a new numbered item',
      node('orderedList', { start: 9 }, item(paragraph('a')), item(paragraph(''))),
      '9. a\n10. ',
    ],
    [
      'a line break behind a space in a heading',
      node(
        'heading',
        { level: 2 },
        codec.schema.text('a '),
        node('hardBreak', null),
        codec.schema.text('b'),
      ),
      '## a b',
    ],
    [
      'a line break in the bold part of a heading',
      node(
        'heading',
        { level: 2 },
        bold('a'),
        node('hardBreak', null).mark(bold('a').marks),
        bold('b'),
      ),
      '## **a b**',
    ],
    ['an empty quote', node('blockquote', null, paragraph('')), '>'],
    ['an empty code block', node('codeBlock', { language: 'ts' }), '```ts\n\n```'],
    [
      'a second paragraph in an item',
      node(
        'orderedList',
        { start: 1 },
        item(
          paragraph('a'),
          paragraph('b'),
          node('codeBlock', { language: null }, codec.schema.text('c')),
        ),
      ),
      '1. a\n\n   b\n   ```\n   c\n   ```',
    ],
    [
      'a list item that says it is a task',
      node('bulletList', null, item(paragraph('[ ] a'))),
      '- \\[ ] a',
    ],
    [
      'a task emptied over its numbered list',
      node(
        'taskList',
        null,
        task(false, paragraph(''), node('orderedList', { start: 3 }, item(paragraph('a')))),
      ),
      '- [ ] \n\n  3. a',
    ],
    [
      'an address beside a character that needs an escape',
      paragraph('*a* https://a.example/x_y'),
      '\\*a\\* https://a.example/x_y',
    ],
    ['a space that does not break at the end', paragraph('a\u00a0'), 'a&nbsp;'],
    [
      'a bold run that ends in spaces before a wrapped line',
      node(
        'paragraph',
        null,
        codec.schema.text('a  ', [codec.schema.marks['bold']!.create()]),
        node('softBreak', null),
        codec.schema.text('b'),
      ),
      '**a**\nb',
    ],
  ])('writes %s so that it reads back, and leaves the rest alone', (_name, block, expected) => {
    const { doc, source } = load('__keep__\n\n* end\n');
    const [keep, end] = blocksOf(doc);
    expect(reconcile(codec, source, docOf([keep!, block, end!]))).toBe(
      `__keep__\n\n${expected}\n\n* end\n`,
    );
  });

  it.each([
    ['a linked picture', '[![badge](a.svg)](https://a.example) text'],
    ['bold beside plain code', '**`a`**`(b)` text'],
    ['a code span with a backtick', '`` a`b `` text'],
    ['marks over code', '**the `x` rule** and [`y`](z.md) text'],
    ['a hard break inside bold', '**one  \ntwo** text'],
    ['two hard breaks in a row', 'one<br>  \ntwo text'],
  ])('keeps %s', (_name, text) => {
    const { doc, source } = load(text);
    const block = doc.child(0);
    const next = block.copy(block.content.addToEnd(codec.schema.text(' more')));
    expect(reconcile(codec, source, docOf([next]))).toBe(
      `${text} more`.replace('`` a`b ``', '``a`b``'),
    );
  });

  it('keeps what an item holds when another item is ticked', () => {
    const text =
      '- [ ] one\n- [ ] two:\n  ```sh\n  run\n  ```\n  then `this`\n  - nested **bold**\n';
    const { doc, source } = load(text);
    const list = doc.child(0);
    const ticked = list.type.create(list.attrs, [
      task(true, list.child(0).child(0)),
      list.child(1),
    ]);
    expect(reconcile(codec, source, docOf([ticked]))).toBe(text.replace('- [ ] one', '- [x] one'));
  });
});

describe('two blocks that serialise the same', () => {
  const text = '__same__\n\n**same**\n\n* end\n';

  it('deleting the second keeps the first as written', () => {
    const { doc, source } = load(text);
    const [first, , end] = blocksOf(doc);
    expect(reconcile(codec, source, docOf([first!, end!]))).toBe('__same__\n\n* end\n');
  });

  it('deleting the first keeps the second as written', () => {
    const { doc, source } = load(text);
    const [, second, end] = blocksOf(doc);
    expect(reconcile(codec, source, docOf([second!, end!]))).toBe('**same**\n\n* end\n');
  });
});

describe('moved, split and copied blocks', () => {
  it('a block moved below its neighbour keeps both as written', () => {
    const { doc, source } = load('__a__\n\n* b\n\nc\n');
    const [a, b, c] = blocksOf(doc);
    expect(reconcile(codec, source, docOf([b!, a!, c!]))).toBe('* b\n\n__a__\n\nc\n');
  });

  it('a block split in two is written as edited, and raw for at most one half', () => {
    const { doc, source } = load('__one__ two\n\nend\n');
    const [first, end] = blocksOf(doc);
    // Both halves keep the index the block had.
    const left = first!.copy(first!.content.cut(0, 3));
    const right = retyped(first!, 'two');
    expect(reconcile(codec, source, docOf([left, right, end!]))).toBe('**one**\n\ntwo\n\nend\n');
    // Enter at the very end: the whole block, and an empty one carrying the same index.
    expect(reconcile(codec, source, docOf([first!, first!, end!]))).toBe(
      '__one__ two\n\n**one** two\n\nend\n',
    );
  });

  it('two lists that end up side by side stay as written', () => {
    const { doc, source } = load('__x__\n\n- a\n\nmiddle\n\n- b\n');
    const [x, a, , b] = blocksOf(doc);
    expect(reconcile(codec, source, docOf([x!, a!, b!]))).toBe('__x__\n\n- a\n\n- b\n');
  });
});

describe('the proof', () => {
  // Indented code under a list is a paragraph of its last item: raw, the two would run together.
  const text = '    code\n\n__b__\n\n* a\n';

  it('finds the last text there was before the pieces read as another document', () => {
    const { doc, source } = load(text);
    const [code, bold, list] = blocksOf(doc);
    const edited = ['1', '2', '3', '4', '5'].map((key) => retyped(bold!, `b${key}`));
    const good = edited.slice(0, 3).map((block) => docOf([code!, block, list!]));
    const bad = edited.map((block) => docOf([block, list!, code!]));
    expect(lastText(codec, source, [...good, ...bad])).toBe('    code\n\nb3\n\n* a\n');
    expect(lastText(codec, source, good.slice(0, 1))).toBe('    code\n\nb1\n\n* a\n');
    expect(lastText(codec, source, bad)).toBeNull();
    expect(lastText(codec, source, [])).toBeNull();
  });

  // A block put back, or an undo, makes a document that has a text after ones that have none.
  it('finds it also when an older arrangement had none', () => {
    const { doc, source } = load(text);
    const [code, bold, list] = blocksOf(doc);
    const good = (typed: string) => docOf([code!, retyped(bold!, typed), list!]);
    const bad = (typed: string) => docOf([retyped(bold!, typed), list!, code!]);
    const history = [good('b1'), bad('b1'), bad('b2'), good('b3'), bad('b4')];
    expect(lastText(codec, source, history)).toBe('    code\n\nb3\n\n* a\n');
  });

  // Canonical markdown would say it, and would rewrite `__b__` and `* a`, which nobody edited.
  it('gives no text when the pieces read as another document', () => {
    const { doc, source } = load(text);
    const [code, bold, list] = blocksOf(doc);
    expect(reconcile(codec, source, docOf([bold!, list!, code!]))).toBeNull();
    // Back where it was, it is the file again.
    expect(reconcile(codec, source, docOf([code!, bold!, list!]))).toBe(text);
  });

  // Every key typed since is one more document whose blocks are all right and whose neighbours are not.
  it('reads the whole text once, however many edits had none', () => {
    const others = Array.from({ length: 200 }, (_, i) => `p${i}`).join('\n\n');
    const { doc, source } = load(`${text}\n# end\n\n${others}\n`);
    const [code, bold, list, ...rest] = blocksOf(doc);
    const typed = Array.from({ length: 50 }, (_, i) => retyped(bold!, `b${i}`));
    const good = docOf([code!, typed[0]!, list!, ...rest]);
    const bad = typed.map((block) => docOf([block, list!, code!, ...rest]));
    let whole = 0;
    const counting: MarkdownCodec = {
      ...codec,
      lex: (md) => {
        if (md.includes('p199')) whole += 1;
        return codec.lex(md);
      },
      parse: (md) => {
        if (md.includes('p199')) whole += 1;
        return codec.parse(md);
      },
    };
    expect(lastText(counting, source, [good, ...bad])).toContain('    code\n\nb0\n\n* a\n');
    expect(whole).toBe(1);
  });

  // The copy is written as a new block, fenced: the author's own text of it goes out once.
  it('knows a copy from the block it was made of', () => {
    const { doc, source } = load(text);
    const [code, bold, list] = blocksOf(doc);
    const copied = docOf([code!, bold!, list!, code!]);
    const written = `${text}\n\`\`\`\ncode\n\`\`\`\n`;
    expect(reconcile(codec, source, copied)).toBe(written);
    expect(lastText(codec, source, [doc, copied])).toBe(written);
  });

  it('gives no text when an edited block does not read back', () => {
    // No markdown lexer finds a block in this one's output.
    const blind: MarkdownCodec = { ...codec, lex: () => [], parse: () => [] };
    const { doc, source } = load(text);
    const blocks = blocksOf(doc);
    blocks[1] = retyped(blocks[1]!, 'edited');
    expect(reconcile(blind, source, docOf(blocks))).toBeNull();
  });
});

describe('the gate', () => {
  it.each([
    ['yaml front matter', '---\ntitle: x\n---\n\n# a\n'],
    ['yaml front matter with a list', '---\ntags:\n  - a\n---\n\n# a\n'],
    ['toml front matter', '+++\ntitle = "x"\n+++\n\n# a\n'],
    ['yaml front matter after an empty line', '---\n\ntitle: Hello\n---\n\nBody'],
    ['the same with an empty line before its end', '---\n\ntags:\n  - a\n\n---\n\n# a\n'],
    ['the same with a comment first', '---\n\n# of the site\n"title": x\n...\n\n# a\n'],
    ['a key that starts with a hyphen', '---\n\n-draft: true\n---\n\nBody'],
    ['the same after a comment', '---\n\n  # c\n\n-draft: true\n...\n\nBody'],
    ['an indented first key', '---\n\n  title: Hello\n  tags:\n---\n\nBody'],
    ['a key that reads as a numbered item', '---\n\n1. a: b\n---\n\nBody'],
    ['a key with its colon at the end of the line', '---\n\n-tags:\n- a\n---\n\nBody'],
    ['a key and its value on lines of their own', '---\n\n? title\n---\n\nBody'],
    ['yaml written as json', '---\n\n{"title":"x"}\n---\n\nBody'],
    ['the same with a tag', '---\n\n!!map {"title":"x"}\n---\n\nBody'],
    ['the same over several lines', '---\n\n{\n"tags":[\n"a"\n]\n}\n---\n\nBody'],
    ['a value that goes on at the margin', '---\n\ntags: [\na,\nb\n]\n---\n\nBody'],
    ['a quote in a value in quotes', '---\n\ntitle: "A \\"quote\\"\n*on*"\n---\n\nBody'],
    ['the same in single quotes', "---\n\ntitle: 'It''s\n*on*'\n---\n\nBody"],
    ['a backslash before the end of a value', '---\n\ntitle: "a\\\\"\n---\n\nBody'],
    ['a value in quotes behind a tag', '---\n\ntitle: !!str "a\n*b*"\n---\n\nBody'],
    ['a key in quotes with a colon in it', '---\n\n"a: \\"b": "c\n*d*"\n---\n\nBody'],
    ['a list in a list that goes on', '---\n\ntags: [[a, b],\n*c*]\n---\n\nBody'],
    ['the end of a list in quotes', '---\n\ntags: ["a]", it\'s,\n*b*]\n---\n\nBody'],
    ['the end of a list in a comment', '---\n\ntags: [a, # no ]\n*b*]\n---\n\nBody'],
    ['an item that goes on at the margin', '---\n\ntags:\n- "a\n*b*"\n---\n\nBody'],
    ['a value that quotes code', '---\n\nhelp: |\n  ```\n  a\n  ```\n---\n\nBody'],
    ['a value that is a link', '---\n\nhome: "[a](b)"\n---\n\nBody'],
    ['toml front matter after an empty line', '+++\n\n[params]\nx = 1\n+++\n\n# a\n'],
    ['a link definition', '[a][b]\n\n[b]: https://a.example\n'],
    ['an html block', '<details>\n<summary>x</summary>\ny\n</details>\n\ntext\n'],
    ['an html comment', 'a\n\n<!-- keep -->\n\nb\n'],
    ['inline html the view would drop', 'press <kbd>a</kbd> now\n'],
    ['html over several lines, whose indents would go', '<config>\n  <name>x</name>\n</config>\n'],
    ['the tabs of code in a list', '- x\n\n  ```make\n  all:\n  \tcc a.c\n  ```\n- y\n'],
    ['the tabs of code right behind the mark of a quote', '>```make\n>all:\n>\tcc a.c\n>```\n'],
    ['the tabs of code in a list that reads as a quote', '1. x\n\n       >   \tfoo\n2. y\n'],
    [
      'a fence in a list behind a tab that is not four columns wide',
      '- x\n  \t```sh\n  \tfoo\n  \t```\n- y\n',
    ],
    ['a list in a list behind a tab that is not four columns wide', '- x\n  \t- y\n'],
    ['code in a quote behind a tab that is not four columns wide', '> \t    foo\n'],
    ['a tab between two words of code in a list', '- x\n  ```\n  a\tb\n  ```\n'],
    ['the boxes of a numbered list', '1. [ ] first\n2. [x] second\n'],
    ['the boxes of a numbered list in a bullet', '- a\n  1. [ ] b\n- c\n'],
    ['a link definition in a list', '- a\n\n  [ref]: https://a.example\n\n- b\n'],
    ['a link definition in a quote', '> a\n>\n> [//]: # (note)\n'],
    ['the same over a line that goes on at the margin', '> > [a]: https://a.example\nb\n'],
    ['a link with no text', '- a [](b.md)\n- c\n'],
    ['a table right under a task', '- [ ] a\n  | x | y |\n  | --- | --- |\n  | 1 | 2 |\n- [ ] b\n'],
    [
      'an address behind a letter, which is a link in brackets only',
      'see<https://a.example> now\n',
    ],
    ['text past the last column of a table', '| a | b |\n| --- | --- |\n| 1 | 2 | 3 |\n'],
    ['the same in a list', '- x\n\n  a | b\n  --- | ---\n  1 \\| 2 | 3 | `4`\n'],
    ['a sentence in a list with a number where a line starts', '- a (Dec 6,\n  2018) b.\n- c\n'],
    ['the same with a blank line between the items', '- a (Dec 6,\n  2018) b.\n\n- c\n'],
    ['the same in a task', '- [ ] a (Dec 6,\n  2018) b.\n- [ ] c\n'],
    ['the same in a task with a blank line under it', '- [ ] a in\n  2018. b\n\n- [ ] c\n'],
    ['the same in a list in a quote', '> - a (Dec 6,\n>   2018) b.\n> - c\n'],
  ])('refuses %s', (_name, text) => {
    expect(loadMarkdown(codec, text) === null).toBe(true);
  });

  it.each([
    ['a rule that is not front matter', '---\n\n# a\n'],
    ['a rule over a line that reads like metadata', '---\n\ntitle: Hello\n\nBody\n'],
    ['a rule over a table', '---\n\n| a | b |\n| --- | --- |\n| c | d |\n'],
    ['two rules under a heading', '# a\n\n---\n\nb: c\n\n---\n\nd\n'],
    ['a placeholder in angle brackets', 'open <config> now\n'],
    ['tasks and bullets in one list', '- [ ] a\n- b\n* [x] c\n'],
    ['a picture alone in a list item', '- ![a](a.png)\n- b\n'],
    ['a <br> in a table', '| a |\n|---|\n| b<br>c |\n'],
    ['an empty cell past the last column', '| a | b |\n| --- | --- |\n| 1 | 2 | |\n'],
    ['escaped pipes in a table', '| a | b |\n| --- | --- |\n| 1 \\| 2 | `3 \\| 4` |\n'],
    ['markdown between placeholders', 'a <config>*b*</config>\n'],
    ['an empty task', '- [ ] \n- [x] a\n'],
    ['a sign behind an address that would end code', 'see \\`http://a.example` now\n'],
    ['an empty task ticked with a capital', '- [X] \n- [x] a\n'],
    ['code in a list that is a tab further in', '1. x\n\n\t```sh\n\tfoo\n\t```\n2. y\n'],
    ['code of its own with a tab on one line and spaces on another', '```\n\t}\n  }\n```\n'],
    ['blank lines of a list with a tab in them', '- x\n  \t\n- y\n'],
    ['the tabs of code in a quote', '> ```make\n> all:\n> \tcc a.c\n> ```\n'],
    [
      'a mark over the end of another',
      '- **TH*EN*** <em>the drawer</em> [**a**](b.md) <strong>c</strong> d\n',
    ],
    ['an empty quote', 'a\n\n>\n\nb\n'],
    ['an empty quote in a quote and in a list', '> >\n\n- >\n- b\n'],
    ['a sentence in a quote with a number where a line starts', '> a (Dec 6,\n> 2018) b.\n'],
    ['numbers from 5 in an item, under a blank line', '- a\n\n  5. b\n  6. c\n- d\n'],
    ['the same with a tab on the blank line', '- a\n  \t\n  5. b\n  6. c\n- d\n'],
    ['numbers from 5 under code in an item', '- a\n  ```\n  x\n  ```\n  5. b\n- c\n'],
    ['numbers from 1 in an item, under its words', '- a\n  1. b\n- c\n'],
    ['marks in marks', '**a _b_ ~~c~~ [d](e.md "f")** ***g*** `h  i`\n'],
    ['every kind of break and entity', 'a  \nb\\\nc<br>d &copy; &#35; &amp; \\* <config>\n'],
    [
      'addresses with and without brackets',
      '<https://a.example> https://b.example/x_y a@b.example\n',
    ],
  ])('takes %s', (_name, text) => {
    const { doc, source } = load(text);
    expect(reconcile(codec, source, doc)).toBe(text);
  });

  // What is between the two can be YAML that no short rule tells from text, so nothing is guessed.
  it.each([
    [
      'a comment under its directive',
      '%YAML 1.2\n# Site settings\n---\n\n    title: Hello\n\n---\n',
    ],
    ['directives', '%YAML 1.2\n%TAG ! !a\n---\n\ntitle: x\n---\n'],
    ['a no-break space before a sign in braces', '---\n\n{issue\u00a0#1: [a],\n*b*: c\n}\n---\n'],
    ['a quote behind a question mark in braces', '---\n\n{query: ?"open,\nclose: "}"\n}\n---\n'],
    ['keys as far in as code', '---\n\n    title: x\n    tags: [a]\n\n---\n'],
    ['a line separator in a key', '---\n\na\u2028b: c\n---\n'],
    ['the end of a document with a comment', '---\n\ntitle: x\n... # c\n'],
    ['the start of another', '---\n\ntitle: x\n--- # c\n'],
    ['nothing in it', '---\n---\n'],
  ])('refuses front matter with %s', (_name, yaml) => {
    expect(loadMarkdown(codec, `${yaml}\nBody\n`) === null).toBe(true);
  });

  it('refuses a rule at the top with another one below, whatever is between them', () => {
    expect(loadMarkdown(codec, '---\n\n# a\n\n---\n\n- b\n') === null).toBe(true);
  });

  it('refuses a table that its longest cell would make a huge text once written', () => {
    const rows = '| a | b |\n'.repeat(10_000);
    const text = `| a | b |\n| --- | --- |\n| ${'x'.repeat(60_000)} | b |\n${rows}`;
    expect(loadMarkdown(codec, text) === null).toBe(true);
  });

  it('refuses a text over the size limit', () => {
    const line = 'word '.repeat(20).trimEnd();
    const lines = Math.ceil(MAX_TEXT_BYTES / (line.length + 1)) + 1;
    const text = `${Array.from({ length: lines }, () => line).join('\n')}\n`;
    expect(loadMarkdown(codec, text) === null).toBe(true);
  });

  it('refuses more blocks than the limit', () => {
    const blocks = (count: number): string =>
      `${Array.from({ length: count }, () => 'a').join('\n\n')}\n`;
    expect(loadMarkdown(codec, blocks(MAX_BLOCKS + 1)) === null).toBe(true);
    expect(loadMarkdown(codec, blocks(MAX_BLOCKS)) === null).toBe(false);
  });
});

it('reconciles 4,000 blocks in under 200 ms', () => {
  const text = `${Array.from({ length: 4000 }, (_, i) => `__block__ ${i} of *many*`).join('\n\n')}\n`;
  const { doc, source } = load(text);
  const blocks = blocksOf(doc);
  blocks[2000] = retyped(blocks[2000]!, 'edited');
  const edited = docOf(blocks);
  const start = performance.now();
  const out = reconcile(codec, source, edited);
  const took = performance.now() - start;
  expect(out).toBe(text.replace('__block__ 2000 of *many*', 'edited'));
  expect(took).toBeLessThan(200);
});

it('writes a paragraph of 8,000 wrapped lines in under a second', () => {
  const lines = Array.from({ length: 8000 }, (_, i) => `line ${i} of it`);
  const { doc, source } = load(`${lines.join('\n')}\n`);
  const [block] = blocksOf(doc);
  const words = codec.schema.text(' and more');
  const edited = docOf([block!.copy(block!.content.addToEnd(words))]);
  const start = performance.now();
  const out = reconcile(codec, source, edited);
  const took = performance.now() - start;
  expect(out).toBe(`${lines.join('\n')} and more\n`);
  expect(took).toBeLessThan(1000);
});

describe('code that holds backticks', () => {
  const code = (text: string): ProseMirrorNode =>
    codec.schema.nodes['codeBlock']!.create(null, codec.schema.text(text));
  const inline = (text: string): ProseMirrorNode =>
    codec.schema.nodes['paragraph']!.create(
      null,
      codec.schema.text(text, [codec.schema.marks['code']!.create()]),
    );

  it('is fenced by one more than its longest run, and by three at least', () => {
    expect(codec.serialize(code('a `b` c'))).toBe('```\na `b` c\n```');
    expect(codec.serialize(code('````` `'))).toBe('``````\n````` `\n``````');
  });

  it('is held inline by the first length it has no run of', () => {
    expect(codec.serialize(inline('a `` b'))).toBe('`a `` b`');
    expect(codec.serialize(inline('a ` b ``` c'))).toBe('``a ` b ``` c``');
    // The reader takes one space off each end of a span that has one at both and more between them.
    expect(codec.serialize(inline(' a '))).toBe('`  a  `');
    expect(codec.serialize(inline(' a'))).toBe('` a`');
    expect(codec.serialize(inline('  '))).toBe('`  `');
  });

  it('is written in under a second whatever its runs are', () => {
    const many = '` '.repeat(100_000);
    const block = code(`${many}${'`'.repeat(100_000)}`);
    // Every length up to 800 is taken, and each is looked for among all the single ones.
    const taken = Array.from({ length: 800 }, (_, i) => '`'.repeat(i + 1)).join(' ');
    const span = inline(`${many}${taken}`);
    const spaced = inline(` ${'a'.repeat(100_000)}`);
    const start = performance.now();
    const fence = codec.serialize(block).indexOf('\n');
    const written = codec.serialize(span);
    codec.serialize(spaced);
    const took = performance.now() - start;
    expect(fence).toBe(100_001);
    expect(written.startsWith(`${'`'.repeat(801)} \``)).toBe(true);
    expect(took).toBeLessThan(1000);
  });
});
