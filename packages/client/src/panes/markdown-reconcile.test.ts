import { describe, expect, it } from 'vitest';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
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
  ])('keeps %s', (_name, text, expected) => {
    expect(editEnd(text)).toBe(expected);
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
  ])('refuses %s', (_name, text) => {
    expect(loadMarkdown(codec, text) === null).toBe(true);
  });

  it.each([
    ['a rule that is not front matter', '---\n\n# a\n'],
    ['a rule over a line that reads like metadata', '---\n\ntitle: Hello\n\nBody\n'],
    ['rules around text', '---\n\n# a\n\nSee https://a.example for it\n\n---\n\n- b\n'],
    ['rules around a list', '---\n\n- a: b\n\n---\n\nc\n'],
    ['a list whose item goes on with a colon', '---\n\n- a: b\n  title: x\n---\n\nBody\n'],
    ['rules around emphasis with a colon', '---\n\n*Note: run it first.*\n\n---\n\nc\n'],
    ['the same with a space before the colon', '---\n\n**Note** : run it first.\n\n---\n\nc\n'],
    ['rules around text under emphasis', '---\n\nTo do: this\n\n**Now**: that\n\n---\n\nc\n'],
    ['rules around a word in brackets', '---\n\n[TODO]\n\n---\n\nc\n'],
    ['rules around a link and a colon', '---\n\n[Setup](./setup.md): first\n\n---\n\nc\n'],
    ['rules around text and a picture', '---\n\nSee: this\n\n![a](a.png)\n\n---\n\nc\n'],
    ['rules around text and a link', '---\n\nSee: [a](a.md)\n\nThen go on.\n\n---\n\nc\n'],
    ['rules around code and a colon', '---\n\n`a`: the first\n\n---\n\nc\n'],
    ['rules around a table with a colon', '---\n\n| a: b |\n|---|\n| c |\n\n---\n\nc\n'],
    ['rules around an entity on its own', '---\n\n&nbsp;\n\n---\n\nc\n'],
    ['rules around a nested list', '---\n\n* a: b\n  - c: d\n\n---\n\nc\n'],
    ['rules around a picture', '---\n\n![a](a.png)\n\n---\n\nc\n'],
    ['rules around a link', '---\n\n[Setup](./setup.md)\n\n---\n\n# Next\n'],
    ['rules around a link over two lines', '---\n\n[Set\nup](./setup.md): first\n\n---\n\nc\n'],
    ['rules around text in brackets', '---\n\n[x] done\n\n---\n\nc\n'],
    ['rules around a quote in a list', '---\n\n- "a\n  \\"b\\": c"\n- d\n\n---\n\nc\n'],
    ['rules around a list with an apostrophe', "---\n\n- 'Twas the night\n- b\n\n---\n\nc\n"],
    ['rules around an example of yaml', '---\n\n```yaml\ntitle: x\n```\n\n---\n\nc\n'],
    [
      'rules around a step with an example',
      '---\n\n- Add this:\n\n  ```yaml\n  title: x\n  ```\n\n---\n\nc\n',
    ],
    ['rules around text with a colon', '---\n\nNote: run it first.\n\nThen go on.\n\n---\n\nc\n'],
    ['the same with the colon further down', '---\n\nGo on.\n\nNote: it takes long.\n\n---\n\nc\n'],
    ['rules around a bold word and a colon', '---\n\n**Note**: run it first.\n\n---\n\nc\n'],
    ['rules around a quote', '---\n\n> Note: run it first.\n\n---\n\nc\n'],
    ['rules around an entity', '---\n\n&copy; us\n\n---\n\nc\n'],
    ['rules around an indented example', '---\n\n# Example\n\n    title: hello\n\n---\n\nBody\n'],
    ['the same with a tab and more lines', '---\n\n\ta:\n\t  - b\n\n  \tc: d\n---\n\nBody\n'],
    ['text under a value in quotes', '---\n\n-draft: "a\nb"\n\nPlain text.\n\n---\n\nBody\n'],
    ['text under a link over two lines', '---\n\nSee: [the\nguide](a.md)\n\nGo on.\n\n---\n\nc\n'],
    ['quotes in a text over two lines', '---\n\nNote: the "old\nway" is gone.\n\n---\n\nc\n'],
    ['two rules', '---\n\n---\n'],
    ['a placeholder in angle brackets', 'open <config> now\n'],
    ['tasks and bullets in one list', '- [ ] a\n- b\n* [x] c\n'],
    ['a picture alone in a list item', '- ![a](a.png)\n- b\n'],
    ['a <br> in a table', '| a |\n|---|\n| b<br>c |\n'],
  ])('takes %s', (_name, text) => {
    const { doc, source } = load(text);
    expect(reconcile(codec, source, doc)).toBe(text);
  });

  // The parsers of YAML disagree on what a name, a line and a space are: the widest reading counts.
  it.each([
    ['an alias as a key', 'name: &key title\n\n*key : Sample'],
    ['an alias right before its colon', 'name: &key title\n*key: Sample'],
    ['an alias with nothing after its colon', 'name: &key title\n*key :\n  - a'],
    ['an alias with an accent and a star', 'name: &é*è title\n*é*è : Sample'],
    ['an alias behind the mark of a key', 'name: &key title\n? *key\n: Sample'],
    ['an anchor over all of it', '&all\n# c\ntitle: x'],
    ['an anchor and a tag on a key', '&a !!str title: x'],
    ['an anchor that reads as an entity', '&copy; title: x'],
    ['the same on its own line', '&nbsp;\ntitle: x'],
    ['a tag further in than the keys', '  !!map\ntitle: |\n x'],
    ['a tag in angle brackets', '!<tag:yaml.org,2002:str> title: x'],
    ['a tag with no name', '! title: x'],
    ['a set', '!!set\n? a\n? b'],
    ['a merge key', 'a: &a {b: c}\n<<: *a\n<<: [*a, *a]'],
    ['a list as a key', '? - a\n  - b\n: c'],
    ['text over lines as a key', '? |\n  ```\n  a\n: b'],
    ['a key and a value under their marks', '?\n  a\n:\n  b'],
    ['a list in brackets as a key', '[a, b]: c'],
    ['the same with a bracket in quotes', '["a]b", c] : d'],
    ['a mapping in brackets as a key', '{a: b}: c'],
    ...['|', '>', '|-', '>-', '|+', '>+', '|2', '>2-', '|+2'].map((mark) => [
      `a block marked ${mark}`,
      `a: ${mark} # c\n   # b\n  *b*\n\n  \`\`\`\nc: "d\n*e*"`,
    ]),
    ['a block that quotes fences', 'a: |\n  ```\n  ```js\n  ```\nb: "c\n*d*"'],
    ['a block marked at the margin', 'title:\n|\n  a\nb: c'],
    ['comments between keys', '# *a*\ntitle: x # b\n\n#c\n  # d\ne: f'],
    ['a directive', '%YAML 1.2'],
    ['a mapping in braces', '{ title: x, tags: [a, b] } # c'],
    ['the same over lines', '{title: x,\n  *a*: b\n  }'],
    ['the end of a list in single quotes', "tags: ['a]', 'it''s',\n  b]\nc: d"],
    ['values over lines one after another', 'a: "b\n*c*"\nd: [e,\n*f*]\ng: \'h\n*i*\''],
    ['a value that is not closed', 'title: "a\n*b*'],
    ['a quote that is part of a word in brackets', 'a: [b "c, [d" ],\n*e*]'],
    ['json with brackets in its quotes', '{"a":"]}",\n"b":["}"],\n"c":1}'],
    ['a quote that is open in a text', 'a: |\n  say "b\nc: ["d",\n*e*]'],
    ['the same beside a key', 'a:\n- b: |\n    "c\n  d: "e\n*f*"'],
    ['a key far in under an anchor', '&a\n    title: x'],
    ['quotes that close and then open', 'a: "b" # "c"\nd: "e \\\\\\"\n*f*"'],
    ['keys with spaces', 'the first key: a\nthe second (key) : b'],
    ['keys in other alphabets', 'título: a\n名前: b\n😀: c'],
    ['keys of signs', '~: a\n=: b\n:c: d\n?e: f\n--g: h\n+ i: j\n<k>: l\n__m__: n'],
    ['a key that reads as a fence', '~~~: x'],
    ['a tab around the colon', 'title\t:\tx\ntags:\t"a\n*b*"'],
    ['a key that starts with a no-break space', '\u00a0title: x'],
    ['a no-break space behind a sign', '-\u00a0a: b\n\u00a0# c: d'],
    ['the end of a document with a comment', 'title: x\n... # c\n*a*'],
    ['the start of another', 'title: x\n--- # c\n*a*'],
    ['line separators in a value', 'title: a\u2028b\u2029c\u0085d'],
    ['a line separator in a key', 'a\u2028b: c'],
  ])('refuses the yaml of %s', (_name, yaml) => {
    expect(loadMarkdown(codec, `---\n\n${yaml}\n---\n\nBody\n`) === null).toBe(true);
    expect(loadMarkdown(codec, `---\n\n${yaml}\n\n...\n\nBody\n`) === null).toBe(true);
  });

  it('refuses yaml that begins with its directives', () => {
    const text = '%YAML 1.2\n%TAG ! !a\n---\n\ntitle: x\n---\n\nBody\n';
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
