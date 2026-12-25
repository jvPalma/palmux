// The formatted view over the file tab's own buffer: a real TipTap editor bound to a real Monaco model,
// inside the real FileTabPane and EditorPane, against a server that versions its file. What is asserted
// is what the owner would lose otherwise: the text on screen, the text on disk, and which one a save,
// a Reload or an Overwrite takes.
//
// The read-only viewer is mocked: its sanitiser needs a full DOM, and its own test covers it. Here it
// only shows which text it was handed.

import type { Editor } from '@tiptap/core';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { NO_MODS, type KeyMods } from '../mobile/key-encoder';
import { pressEditorKey } from './editor-registry';
import { FileTabPane } from './FileTabPane';
import { lastText } from './markdown-reconcile';
import { MARKDOWN_FONT_SIZE_KEY } from '../settings/markdown-font-size';
import { hasGoto, requestGoto, resetEditorGoto } from './editor-goto';

vi.mock('./MarkdownPane', () => ({
  MarkdownPane: ({ source, embedded }: { source?: string; embedded?: boolean }) => (
    <div data-testid="mock-markdown" data-embedded={String(embedded === true)}>
      {source ?? '(read from the server)'}
    </div>
  ),
}));

// The real one, with what it was asked to look through.
vi.mock('./markdown-reconcile', async (importOriginal) => {
  const real = await importOriginal<typeof import('./markdown-reconcile')>();
  return { ...real, lastText: vi.fn(real.lastText) };
});

// The library measures text to draw, and its sanitiser needs a full DOM (see mermaid.test.ts). Here a
// drawing says which source it was made from.
const diagrams = vi.hoisted(() => ({ draw: vi.fn() }));
vi.mock('./mermaid', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./mermaid')>()),
  renderMermaid: diagrams.draw,
}));

const FILE = '/home/u/notes/README.md';
const NOTE = 'Formatted editing would change this file; edit it as source';

interface Put {
  url: string;
  body: string;
  ifMatch: string | undefined;
}

let disk: Record<string, { text: string; etag: string }>;
let puts: Put[];
let versions: number;
/** Answers of a plain read that a test holds open (a Reload). */
let held: (() => void)[] | null;

const putOnDisk = (text: string, path = FILE) => {
  versions += 1;
  disk[path] = { text, etag: `"v${versions}"` };
};

const answer = (body: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(),
  json: async () => body,
  text: async () => '',
});

const server = async (
  url: string,
  init?: { method?: string; body?: string; headers?: unknown },
) => {
  const path = new URL(url, 'http://palmux.example').searchParams.get('path') ?? '';
  const file = disk[path];
  if (!url.startsWith('/file?') || !file) return answer({ error: 'not found' }, 404);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  if (init?.method === 'PUT') {
    puts.push({ url, body: init.body ?? '', ifMatch: headers['if-match'] });
    if (headers['if-match'] !== file.etag) {
      return answer({ error: 'file changed on disk', etag: file.etag }, 412);
    }
    putOnDisk(init.body ?? '', path);
    return answer({ etag: disk[path]?.etag });
  }
  if (headers['if-none-match'] === file.etag) return answer({}, 304);
  const whole = answer({ text: file.text, path, etag: file.etag });
  if (held === null || headers['if-none-match'] !== undefined) return whole;
  return new Promise((resolve) => held?.push(() => resolve(whole)));
};

// By its name Monaco would take happy-dom for Safari, and work around that browser's clipboard.
vi.hoisted(() => {
  Object.defineProperty(navigator, 'userAgent', { value: 'Chrome/140.0.0.0', configurable: true });
});

// The source editor draws its overview ruler on a canvas, which happy-dom has none of.
const canvas = new Proxy<Record<string | symbol, unknown>>(
  { measureText: (text: string) => ({ width: text.length * 8 }) },
  { get: (target, key) => (key in target ? target[key] : () => undefined) },
);
HTMLCanvasElement.prototype.getContext = (() =>
  canvas) as unknown as typeof HTMLCanvasElement.prototype.getContext;

// Monaco and the view are chunks loaded on demand; a test's own clock must not wait for them.
beforeAll(async () => {
  const [{ getMonaco }] = await Promise.all([
    import('./monaco-loader'),
    import('./RichMarkdownEditor'),
  ]);
  getMonaco();
}, 60_000);

let visibility: 'visible' | 'hidden';

beforeEach(() => {
  visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  disk = {};
  puts = [];
  versions = 0;
  held = null;
  resetEditorGoto();
  diagrams.draw.mockReset();
  diagrams.draw.mockImplementation(async (source: string) =>
    source.includes('oops')
      ? { error: `cannot read ${source}` }
      : { svg: `<svg><text>${source}</text></svg>` },
  );
  localStorage.clear();
  vi.stubGlobal('fetch', vi.fn(server));
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(async () => {
  // Monaco rejects what it still had planned when an editor closes, and says so to nobody.
  await act(() => vi.advanceTimersByTimeAsync(500));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (document as { visibilityState?: unknown }).visibilityState;
});

const tick = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

type FileTab = Partial<ComponentProps<typeof FileTabPane>>;

const tabOf = (props: FileTab = {}) => (
  <FileTabPane
    path={FILE}
    focused
    shown
    fileEtags
    onChangePath={vi.fn()}
    onDirtyChange={vi.fn()}
    {...props}
  />
);

/** The TipTap editor behind a formatted view, which the library hangs on its element. */
const editorOf = (scope: Pick<typeof screen, 'getByTestId'> = screen): Editor =>
  (scope.getByTestId('rich-markdown') as HTMLElement & { editor: Editor }).editor;

/** Open a file and wait for its formatted view. */
const open = async (text: string, props: FileTab = {}) => {
  putOnDisk(text, props.path);
  const onDirtyChange = vi.fn();
  const onSaved = vi.fn();
  const view = render(tabOf({ onDirtyChange, onSaved, ...props }));
  await waitFor(() => expect(within(view.container).getByTestId('rich-markdown')).toBeTruthy());
  await waitFor(() => expect(screen.queryByTestId('mock-markdown')).toBeNull());
  return { view, onDirtyChange, onSaved, editor: editorOf(within(view.container)) };
};

/** Where `text` ends in the document. */
const endOf = (editor: Editor, text: string): number => {
  let found = -1;
  editor.state.doc.descendants((node, pos) => {
    const at = node.isText ? (node.text ?? '').indexOf(text) : -1;
    if (at >= 0) found = pos + at + text.length;
  });
  if (found < 0) throw new Error(`no "${text}" in the document`);
  return found;
};

/** What a person does: put the cursor behind `after` and type. */
const type = (editor: Editor, after: string, text: string) =>
  act(() => {
    editor.commands.focus(endOf(editor, after));
    editor.view.dispatch(editor.state.tr.insertText(text));
  });

/** The text of the buffer a pane's source editor holds. */
const bufferOf = async (at = -1): Promise<string> => {
  const { getMonaco } = await import('./monaco-loader');
  return getMonaco().editor.getModels().at(at)?.getValue() ?? '';
};
const modelOf = async () => {
  const { getMonaco } = await import('./monaco-loader');
  const model = getMonaco().editor.getModels().at(-1);
  if (!model) throw new Error('no buffer');
  return model;
};

const chooseView = (name: 'Read' | 'Edit') => fireEvent.click(screen.getByRole('radio', { name }));
/** The file is checked at once when the window regains focus. */
const check = async () => {
  fireEvent(window, new Event('focus'));
  await tick(0);
};

describe('opening a markdown file in Read', () => {
  it('shows an editor and writes nothing: no dirty mark, no save, however long it stays', async () => {
    const text = '# Title\n\n* a\n* b\n\n- [ ] open\n';
    const { editor, onDirtyChange, onSaved } = await open(text);
    expect(editor.isEditable).toBe(true);
    expect(editor.view.dom.querySelector('h1')?.textContent).toBe('Title');
    await tick(10_000);
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);
    expect(onSaved).not.toHaveBeenCalled();
    expect(puts).toEqual([]);
    expect(await bufferOf()).toBe(text);
  });

  it('leaves the buffer alone when it is only scrolled, clicked and focused', async () => {
    const { editor, onDirtyChange } = await open('# Title\n\ntext\n');
    act(() => {
      editor.commands.focus('end');
      editor.commands.setTextSelection(2);
      editor.commands.blur();
    });
    await tick(5000);
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);
    expect(puts).toEqual([]);
  });
});

describe('an edit in the formatted view', () => {
  it('ticks a task in the source, on that line alone', async () => {
    const { editor } = await open('* __keep__\n\n- [ ] one\n- [ ] two\n');
    const [first] = editor.view.dom.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    fireEvent.click(first!);
    await tick(300);
    expect(await bufferOf()).toBe('* __keep__\n\n- [x] one\n- [ ] two\n');
    await tick(2000);
    expect(puts.map((put) => [put.body, put.ifMatch])).toEqual([
      ['* __keep__\n\n- [x] one\n- [ ] two\n', '"v1"'],
    ]);
  });

  it('is dirty at once and saves on the file editor’s delay, with only that paragraph changed', async () => {
    const { editor, onDirtyChange, onSaved } = await open('__a__\n\nhello\n\n\n+ b\n');
    type(editor, 'hello', ' you');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(await bufferOf()).toBe('__a__\n\nhello\n\n\n+ b\n');
    await tick(1900);
    expect(puts).toEqual([]);
    await tick(500);
    expect(puts.map((put) => put.body)).toEqual(['__a__\n\nhello you\n\n\n+ b\n']);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('is clean again when it is taken back before it reached the buffer', async () => {
    const { editor, onDirtyChange } = await open('hello\n');
    type(editor, 'hello', '!');
    act(() => void editor.commands.undo());
    await tick(300);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    await tick(5000);
    expect(puts).toEqual([]);
  });

  it('keeps the document’s own line ends', async () => {
    const { editor } = await open('one\r\n\r\ntwo\r\n');
    type(editor, 'two', ' more');
    await tick(2500);
    expect(puts.map((put) => put.body)).toEqual(['one\r\n\r\ntwo more\r\n']);
  });

  it('Ctrl+S sends the last key typed, at once', async () => {
    const { editor } = await open('hello\n');
    type(editor, 'hello', '!');
    const key = new KeyboardEvent('keydown', {
      key: 's',
      ctrlKey: true,
      cancelable: true,
      bubbles: true,
    });
    fireEvent(editor.view.dom, key);
    expect(key.defaultPrevented).toBe(true);
    await tick(0);
    expect(puts.map((put) => put.body)).toEqual(['hello!\n']);
  });

  it('Ctrl+S on a clean document says so, as the source editor does', async () => {
    const { onSaved } = await open('hello\n');
    fireEvent(window, new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(puts).toEqual([]);
  });

  it('leaves Ctrl+S alone while its pane is not the focused one', async () => {
    const { onSaved } = await open('hello\n', { focused: false });
    fireEvent(window, new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('sends the last key typed when the window is hidden', async () => {
    const { editor } = await open('hello\n');
    type(editor, 'hello', '!');
    visibility = 'hidden';
    fireEvent(document, new Event('visibilitychange'));
    await tick(0);
    expect(puts.map((put) => put.body)).toEqual(['hello!\n']);
  });

  it('is in the buffer as soon as the tab is hidden', async () => {
    const { editor, view } = await open('hello\n');
    type(editor, 'hello', '!');
    view.rerender(tabOf({ shown: false }));
    expect(await bufferOf()).toBe('hello!\n');
  });
});

describe('when the file changes on disk', () => {
  it('keeps text typed a moment before, and says so', async () => {
    const { editor } = await open('hello\n');
    type(editor, 'hello', '!');
    putOnDisk('theirs\n');
    await check();
    expect(screen.getByTestId('file-pane-conflict').textContent).toContain('Changed on disk');
    expect(editor.getText()).toBe('hello!');
    await tick(5000);
    expect(await bufferOf()).toBe('hello!\n');
    expect(puts).toEqual([]);
    expect(disk[FILE]?.text).toBe('theirs\n');
  });

  it('Overwrite writes the text on screen, the last key included', async () => {
    const { editor } = await open('hello\n');
    type(editor, 'hello', '!');
    putOnDisk('theirs\n');
    await check();
    type(editor, 'hello!', '?');
    fireEvent.click(screen.getByTestId('file-pane-conflict-overwrite'));
    await tick(0);
    expect(puts.map((put) => [put.body, put.ifMatch])).toEqual([['hello!?\n', '"v2"']]);
    expect(screen.queryByTestId('file-pane-conflict')).toBeNull();
  });

  it('Reload shows the disk and drops what was typed before it was pressed', async () => {
    const { editor } = await open('hello\n');
    type(editor, 'hello', '!');
    putOnDisk('theirs\n');
    await check();
    type(editor, 'hello!', '?');
    fireEvent.click(screen.getByTestId('file-pane-conflict-reload'));
    await tick(0);
    expect(editor.getText()).toBe('theirs');
    expect(screen.queryByTestId('file-pane-conflict')).toBeNull();
    await tick(5000);
    expect(await bufferOf()).toBe('theirs\n');
    expect(puts).toEqual([]);
  });

  it('a slow Reload is not refused for what was typed before it was pressed', async () => {
    const { editor } = await open('hello\n');
    type(editor, 'hello', '!');
    putOnDisk('theirs\n');
    await check();
    held = [];
    fireEvent.click(screen.getByTestId('file-pane-conflict-reload'));
    await tick(1000);
    held.forEach((give) => give());
    await tick(0);
    expect(editor.getText()).toBe('theirs');
    expect(screen.queryByTestId('file-pane-conflict')).toBeNull();
  });

  it('a Reload answered after more typing keeps the typing and the conflict', async () => {
    const { editor } = await open('hello\n');
    type(editor, 'hello', '!');
    putOnDisk('theirs\n');
    await check();
    held = [];
    fireEvent.click(screen.getByTestId('file-pane-conflict-reload'));
    type(editor, 'hello!', '?');
    held.forEach((give) => give());
    await tick(0);
    expect(editor.getText()).toBe('hello!?');
    expect(screen.getByTestId('file-pane-conflict')).toBeTruthy();
    await tick(300);
    expect(await bufferOf()).toBe('hello!?\n');
    expect(puts).toEqual([]);
  });

  it('follows it while the view has the keyboard and nothing is unsaved, keeping the cursor', async () => {
    const { editor, onDirtyChange } = await open('one\n\ntwo words\n');
    act(() => void editor.commands.focus(endOf(editor, 'two')));
    putOnDisk('one\n\ntwo words, changed\n\nthree\n');
    await check();
    expect(editor.getText()).toContain('two words, changed');
    expect(editor.state.selection.from).toBe(endOf(editor, 'two'));
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);
    // The reload is not an edit to take back.
    act(() => void editor.commands.undo());
    expect(editor.getText()).toContain('three');
    await tick(5000);
    expect(puts).toEqual([]);
  });

  it('drops a push whose buffer has moved on, and shows the buffer', async () => {
    const { editor } = await open('hello\n');
    type(editor, 'hello', '!');
    const model = await modelOf();
    act(() => model.setValue('from elsewhere\n'));
    expect(editor.getText()).toBe('from elsewhere');
    await tick(300);
    expect(await bufferOf()).toBe('from elsewhere\n');
  });

  it('drops it also while the tab is hidden, and shows the buffer when it comes back', async () => {
    const { editor, view } = await open('hello\n');
    view.rerender(tabOf({ shown: false }));
    type(editor, 'hello', '!');
    const model = await modelOf();
    act(() => model.setValue('from elsewhere\n'));
    await tick(300);
    expect(await bufferOf()).toBe('from elsewhere\n');
    view.rerender(tabOf());
    expect(editor.getText()).toBe('from elsewhere');
  });
});

// A list in a table's cell is text in every markdown: written, the cell would say `- x`.
describe('an edit markdown has no text for', () => {
  const TEXT = '| a |\n|---|\n| x |\n\n__rest__\n';
  const REFUSED = 'markdown cannot hold this edit; undo it or edit the file as source';
  const saveState = () => screen.getByTestId('file-pane-save-state').textContent;
  /** What the header says of the edit, beside the save state or the conflict. */
  const refusal = () => screen.queryByTestId('file-pane-refusal')?.textContent ?? '';
  const listInCell = (editor: Editor) =>
    act(() => void editor.chain().focus(endOf(editor, 'x')).toggleBulletList().run());

  it('is not written: the buffer and the file keep their text, and the header says why', async () => {
    const { editor, onDirtyChange, onSaved } = await open(TEXT);
    listInCell(editor);
    await tick(300);
    expect(refusal()).toContain(REFUSED);
    expect(await bufferOf()).toBe(TEXT);
    fireEvent(window, new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
    visibility = 'hidden';
    fireEvent(document, new Event('visibilitychange'));
    visibility = 'visible';
    await tick(5000);
    expect(puts).toEqual([]);
    expect(onSaved).not.toHaveBeenCalled();
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(refusal()).toContain(REFUSED);
    expect(editor.view.dom.querySelector('td li')?.textContent).toBe('x');
  });

  it('is over when it is undone, and what is typed next is saved', async () => {
    const { editor, onDirtyChange } = await open(TEXT);
    listInCell(editor);
    await tick(300);
    act(() => void editor.commands.undo());
    await tick(300);
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(saveState()).toContain('saved');
    listInCell(editor);
    type(editor, 'rest', '!');
    await tick(300);
    expect(refusal()).toContain(REFUSED);
    act(() => void editor.chain().focus(endOf(editor, 'x')).toggleBulletList().run());
    await tick(2500);
    expect(puts.map((put) => put.body)).toEqual([TEXT.replace('__rest__', '**rest!**')]);
    expect(saveState()).toContain('saved');
  });

  /** The view on screen, and whether it still shows the edit. */
  const activeView = () =>
    screen.getByTestId('file-pane-read').dataset['active'] === 'true' ? 'Read' : 'Edit';
  const listOf = (editor: Editor) => editor.view.dom.querySelector('td li')?.textContent;
  const answerWith = (answer: boolean) => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(answer);
    onTestFinished(() => confirm.mockRestore());
    return confirm;
  };

  // Edit is asked for before the edit was tried in the buffer, in one of the two ways there are.
  describe.each([
    ['chosen in the header', () => chooseView('Edit')],
    ['opened at a line', () => act(() => requestGoto(FILE, { line: 3 }))],
  ])('when Edit is %s', (_, goToEdit) => {
    it('asks, and Cancel stays in Read with the edit and what is wrong with it', async () => {
      const { editor, onDirtyChange } = await open(TEXT);
      const confirm = answerWith(false);
      listInCell(editor);
      goToEdit();
      await tick(0);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(activeView()).toBe('Read');
      expect(refusal()).toContain(REFUSED);
      await tick(5000);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(listOf(editor)).toBe('x');
      expect(refusal()).toContain(REFUSED);
      expect(onDirtyChange).toHaveBeenLastCalledWith(true);
      expect(puts).toEqual([]);
    });

    it('asks, and OK shows the text without the edit, with nothing to save', async () => {
      const { editor, onDirtyChange } = await open(TEXT);
      answerWith(true);
      listInCell(editor);
      goToEdit();
      await tick(0);
      expect(activeView()).toBe('Edit');
      expect(saveState()).toContain('saved');
      expect(onDirtyChange).toHaveBeenLastCalledWith(false);
      await tick(5000);
      expect(await bufferOf()).toBe(TEXT);
      expect(saveState()).toContain('saved');
      expect(puts).toEqual([]);
      chooseView('Read');
      expect(listOf(editor)).toBeUndefined();
      type(editor, 'rest', '!');
      await tick(2500);
      expect(puts.map((put) => put.body)).toEqual([TEXT.replace('__rest__', '**rest!**')]);
    });
  });

  it('discarded, it leaves what the buffer had before it, which is still unsaved', async () => {
    const { editor, onDirtyChange } = await open(TEXT);
    answerWith(true);
    type(editor, 'rest', '!');
    await tick(300);
    listInCell(editor);
    chooseView('Edit');
    expect(await bufferOf()).toBe(TEXT.replace('__rest__', '**rest!**'));
    expect(saveState()).toContain('unsaved');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await tick(2500);
    expect(puts.map((put) => put.body)).toEqual([TEXT.replace('__rest__', '**rest!**')]);
  });

  // Between two keys, or once the edit was refused and more was typed: what the buffer holds by then
  // is older than what was typed before the edit.
  it.each([
    ['at once', 0],
    ['after it was refused', 300],
  ])('discarded %s, it takes along only what was typed after it', async (_, after) => {
    const { editor, onDirtyChange } = await open(TEXT);
    answerWith(true);
    type(editor, 'rest', '!');
    listInCell(editor);
    await tick(after);
    type(editor, 'rest!', ' lost');
    await tick(after);
    expect(await bufferOf()).toBe(TEXT);
    chooseView('Edit');
    const kept = TEXT.replace('__rest__', '**rest!**');
    expect(await bufferOf()).toBe(kept);
    expect(refusal()).toBe('');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    await tick(2500);
    expect(puts.map((put) => put.body)).toEqual([kept]);
    expect(saveState()).toContain('saved');
    chooseView('Read');
    expect(listOf(editor)).toBeUndefined();
    expect(editor.getText()).toContain('rest!');
    expect(editor.getText()).not.toContain('lost');
  });

  // Each key is one more document of the whole file, and a pause to try them in need not come.
  it('discarded, it leaves a long run of typing without having held every step of it', async () => {
    const { editor } = await open(TEXT);
    answerWith(true);
    vi.mocked(lastText).mockClear();
    const typed = 'y'.repeat(250);
    for (const at of typed.split('').keys()) type(editor, `rest${typed.slice(0, at)}`, 'y');
    listInCell(editor);
    type(editor, typed, ' lost');
    chooseView('Edit');
    expect(await bufferOf()).toBe(TEXT.replace('__rest__', `**rest${typed}**`));
    const held = vi.mocked(lastText).mock.calls.map(([, , docs]) => docs.length);
    expect(Math.max(...held)).toBeLessThanOrEqual(100);
  });

  it('made again after an undo, it leaves what was typed in between', async () => {
    const { editor } = await open(TEXT);
    answerWith(true);
    listInCell(editor);
    await tick(300);
    act(() => void editor.commands.undo());
    type(editor, 'rest', '!');
    listInCell(editor);
    chooseView('Edit');
    expect(await bufferOf()).toBe(TEXT.replace('__rest__', '**rest!**'));
  });

  // The autosave of the text before it came due meanwhile, and could save nothing.
  it('discarded late, it leaves text that is saved without another key', async () => {
    const { editor } = await open(TEXT);
    answerWith(true);
    type(editor, 'rest', '!');
    await tick(300);
    listInCell(editor);
    await tick(5000);
    expect(puts).toEqual([]);
    chooseView('Edit');
    expect(saveState()).toContain('unsaved');
    await tick(2500);
    expect(puts.map((put) => put.body)).toEqual([TEXT.replace('__rest__', '**rest!**')]);
    expect(saveState()).toContain('saved');
  });

  it('is kept while the tab is hidden, and the header says why at once', async () => {
    const { editor, view, onDirtyChange, onSaved } = await open(TEXT);
    listInCell(editor);
    view.rerender(tabOf({ shown: false, onDirtyChange, onSaved }));
    expect(refusal()).toContain(REFUSED);
    await tick(5000);
    view.rerender(tabOf({ onDirtyChange, onSaved }));
    expect(listOf(editor)).toBe('x');
    expect(refusal()).toContain(REFUSED);
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(puts).toEqual([]);
  });

  it.each([
    ['at once', 0],
    ['after it was refused', 300],
  ])('is not lost in silence when the buffer moves on %s', async (_, after) => {
    const { editor } = await open(TEXT);
    listInCell(editor);
    await tick(after);
    const model = await modelOf();
    act(() => model.setValue('from elsewhere\n'));
    expect(editor.getText()).toBe('from elsewhere');
    expect(refusal()).toContain(REFUSED);
    // Neither the landing it was waiting for nor the save of the new text takes the message along.
    await tick(5000);
    expect(puts.map((put) => put.body)).toEqual(['from elsewhere\n']);
    expect(refusal()).toContain(REFUSED);
    // The next edit does.
    type(editor, 'elsewhere', '!');
    await tick(300);
    expect(refusal()).toBe('');
  });

  it('is not lost in silence when that happens while the tab is hidden', async () => {
    const { editor, view } = await open(TEXT);
    listInCell(editor);
    view.rerender(tabOf({ shown: false }));
    const model = await modelOf();
    act(() => model.setValue('from elsewhere\n'));
    await tick(5000);
    view.rerender(tabOf());
    expect(editor.getText()).toBe('from elsewhere');
    expect(refusal()).toContain(REFUSED);
    // Typed in Edit, too, the next edit ends the message.
    chooseView('Edit');
    act(() => model.setValue('typed\n'));
    expect(refusal()).toBe('');
  });

  it('ends its message when the file changes on disk after the edit was lost', async () => {
    const { editor } = await open(TEXT);
    listInCell(editor);
    const model = await modelOf();
    act(() => model.setValue('from elsewhere\n'));
    await tick(2500);
    expect(refusal()).toContain(REFUSED);
    putOnDisk('theirs\n');
    await check();
    expect(editor.getText()).toBe('theirs');
    expect(saveState()).toContain('saved');
  });

  it('keeps its message when the save of what was typed before it is answered', async () => {
    const { editor } = await open(TEXT);
    let give = () => {};
    const gate = new Promise<void>((resolve) => (give = resolve));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (...request: Parameters<typeof server>) => {
        const reply = await server(...request);
        await gate;
        return reply;
      }),
    );
    type(editor, 'rest', '!');
    fireEvent(window, new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
    listInCell(editor);
    await tick(300);
    expect(refusal()).toContain(REFUSED);
    give();
    await tick(0);
    expect(puts).toHaveLength(1);
    expect(refusal()).toContain(REFUSED);
  });

  // Both are true, and each has a way out of its own: the header says the one beside the other.
  describe('while the file changed on disk too', () => {
    const conflict = () => screen.getByTestId('file-pane-conflict').textContent;
    const changeOnDisk = async () => {
      putOnDisk('theirs\n');
      await check();
    };

    it('says both when the file changes after the edit was refused', async () => {
      const { editor } = await open(TEXT);
      listInCell(editor);
      await tick(300);
      await changeOnDisk();
      expect(conflict()).toContain('Changed on disk');
      expect(refusal()).toContain(REFUSED);
      expect(listOf(editor)).toBe('x');
    });

    it('says both when the edit is refused after the file changed, and one once it is undone', async () => {
      const { editor } = await open(TEXT);
      type(editor, 'rest', '!');
      await changeOnDisk();
      expect(conflict()).toContain('Changed on disk');
      expect(refusal()).toBe('');
      listInCell(editor);
      await tick(300);
      expect(conflict()).toContain('Changed on disk');
      expect(refusal()).toContain(REFUSED);
      act(() => void editor.chain().focus(endOf(editor, 'x')).toggleBulletList().run());
      await tick(300);
      expect(conflict()).toContain('Changed on disk');
      expect(refusal()).toBe('');
      expect(puts).toEqual([]);
    });

    it('keeps the conflict when the edit is discarded for the source', async () => {
      const { editor } = await open(TEXT);
      answerWith(true);
      type(editor, 'rest', '!');
      await tick(300);
      listInCell(editor);
      await tick(300);
      await changeOnDisk();
      chooseView('Edit');
      expect(refusal()).toBe('');
      expect(conflict()).toContain('Changed on disk');
    });
  });

  it('is said beside a save of the text before it that failed', async () => {
    const { editor } = await open(TEXT);
    type(editor, 'rest', '!');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { method?: string }) =>
        init?.method === 'PUT' ? answer({ error: 'disk full' }, 500) : server(url, init),
      ),
    );
    fireEvent(window, new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
    listInCell(editor);
    await tick(300);
    expect(saveState()).toContain('disk full');
    expect(refusal()).toContain(REFUSED);
    act(() => void editor.commands.undo());
    await tick(300);
    expect(refusal()).toBe('');
    expect(saveState()).toContain('disk full');
  });

  // Typed while the blocks had an order markdown reads otherwise, and still there once it was put back.
  it('discarded, it leaves what was typed while an older edit had no text either', async () => {
    const { editor } = await open('    code\n\n__b__\n\n* a\n');
    answerWith(true);
    const [code, bold, list] = [0, 1, 2];
    const arrange = (order: readonly number[]) =>
      act(() => {
        const { doc, tr } = editor.state;
        editor.view.dispatch(
          tr.replaceWith(
            0,
            doc.content.size,
            order.map((at) => doc.child(at)),
          ),
        );
      });
    type(editor, 'b', '1');
    arrange([bold, list, code]);
    type(editor, 'b1', '2');
    arrange([2, 0, 1]);
    type(editor, 'b12', '3');
    arrange([bold, list, code]);
    chooseView('Edit');
    expect(await bufferOf()).toBe('    code\n\n**b123**\n\n* a\n');
  });

  // `palmux open a.md:3 b.md:4` asks for a position in each file and shows the last one.
  describe('with a position asked for in its file', () => {
    it('is kept in a tab that is not on screen: nothing is asked, and the position is dropped', async () => {
      const { editor, view } = await open(TEXT);
      const confirm = answerWith(true);
      listInCell(editor);
      view.rerender(tabOf({ shown: false, focused: false }));
      act(() => requestGoto(FILE, { line: 3 }));
      await tick(0);
      expect(hasGoto(FILE)).toBe(false);
      view.rerender(tabOf());
      await tick(5000);
      expect(confirm).not.toHaveBeenCalled();
      expect(activeView()).toBe('Read');
      expect(listOf(editor)).toBe('x');
      expect(refusal()).toContain(REFUSED);
    });

    it('is asked about, by the file’s name, in the tab the command brings on screen', async () => {
      const { editor, view } = await open(TEXT);
      const confirm = answerWith(false);
      listInCell(editor);
      view.rerender(tabOf({ shown: false, focused: false }));
      act(() => {
        requestGoto(FILE, { line: 3 });
        view.rerender(tabOf());
      });
      await tick(0);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(confirm.mock.calls[0]?.[0]).toContain(FILE);
      expect(activeView()).toBe('Read');
      expect(listOf(editor)).toBe('x');
    });

    it.each([
      ['before', 0, 1],
      ['after', 1, 0],
    ])('is left alone in a hidden tab %s the one on screen', async (_where, hidden, front) => {
      putOnDisk(TEXT);
      const both = (onScreen: number) => (
        <>
          {[0, 1].map((at) => (
            <div key={at} data-testid={`tab-${at}`}>
              {tabOf({ tabId: String(at), shown: at === onScreen, focused: at === onScreen })}
            </div>
          ))}
        </>
      );
      const tabAt = (at: number) => within(screen.getByTestId(`tab-${at}`));
      const inEdit = (at: number) => tabAt(at).getByTestId('file-pane-edit').dataset['active'];
      const view = render(both(hidden));
      await waitFor(() => expect(tabAt(hidden).getByTestId('rich-markdown')).toBeTruthy());
      await waitFor(() => expect(tabAt(hidden).queryByTestId('mock-markdown')).toBeNull());
      const editor = editorOf(tabAt(hidden));
      const confirm = answerWith(true);
      listInCell(editor);
      view.rerender(both(front));
      act(() => requestGoto(FILE, { line: 3 }));
      await tick(0);
      expect(confirm).not.toHaveBeenCalled();
      expect([inEdit(hidden), inEdit(front)]).toEqual(['false', 'true']);
      expect(listOf(editor)).toBe('x');
    });
  });

  it('goes with its file when the tab shows another one', async () => {
    const other = '/home/u/notes/other.md';
    const { editor, view } = await open(TEXT);
    listInCell(editor);
    await tick(300);
    expect(refusal()).toContain(REFUSED);
    putOnDisk('other\n', other);
    view.rerender(tabOf({ path: other }));
    expect(refusal()).toBe('');
  });

  it('is not what Overwrite writes, and Reload drops it though the text on disk is the buffer’s', async () => {
    const { editor, onDirtyChange } = await open(TEXT);
    listInCell(editor);
    await tick(300);
    putOnDisk(TEXT); // another version of the same text: a chmod, a rename
    await check();
    fireEvent.click(screen.getByTestId('file-pane-conflict-overwrite'));
    await tick(0);
    expect(puts).toEqual([]);
    expect(screen.getByTestId('file-pane-conflict').textContent).toContain('Changed on disk');
    expect(refusal()).toContain(REFUSED);
    fireEvent.click(screen.getByTestId('file-pane-conflict-reload'));
    await tick(0);
    expect(screen.queryByTestId('file-pane-conflict')).toBeNull();
    expect(refusal()).toBe('');
    expect(editor.view.dom.querySelector('td li')).toBeNull();
    expect(saveState()).toContain('saved');
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });
});

describe('Read and Edit are one buffer', () => {
  it('shows typed text in Edit with no save, and the dirty mark stays', async () => {
    const { editor, onDirtyChange } = await open('hello\n');
    const confirm = vi.spyOn(window, 'confirm');
    onTestFinished(() => confirm.mockRestore());
    type(editor, 'hello', '!');
    chooseView('Edit');
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByTestId('file-pane-edit').dataset['active']).toBe('true');
    expect(await bufferOf()).toBe('hello!\n');
    expect(puts).toEqual([]);
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(screen.getByTestId('file-pane-save-state').textContent).toContain('unsaved');
  });

  it('keeps the document as it is, undo included, across a look at Edit or another tab', async () => {
    const { editor, view } = await open('hello\n');
    type(editor, 'hello', '!');
    await tick(300);
    chooseView('Edit');
    chooseView('Read');
    view.rerender(tabOf({ shown: false }));
    view.rerender(tabOf());
    act(() => void editor.commands.undo());
    expect(editor.getText()).toBe('hello');
  });

  it('shows in Read what was typed in Edit', async () => {
    const { editor } = await open('hello\n');
    chooseView('Edit');
    const model = await modelOf();
    act(() => model.setValue('hello from Edit\n'));
    chooseView('Read');
    expect(editor.getText()).toBe('hello from Edit');
  });

  it('two tabs of one file each edit their own, and closing one leaves the other working', async () => {
    const one = await open('hello\n');
    const other = render(tabOf());
    await waitFor(() => expect(within(other.container).getByTestId('rich-markdown')).toBeTruthy());
    await waitFor(() => expect(screen.queryByTestId('mock-markdown')).toBeNull());
    const second = editorOf(within(other.container));
    type(one.editor, 'hello', ' one');
    type(second, 'hello', ' two');
    await tick(300);
    expect(await bufferOf(-2)).toBe('hello one\n');
    expect(await bufferOf(-1)).toBe('hello two\n');
    other.unmount();
    type(one.editor, 'hello one', '!');
    await tick(300);
    expect(await bufferOf()).toBe('hello one!\n');
  });

  it('a tab that moves to another file shows that file', async () => {
    const { view } = await open('hello\n');
    putOnDisk('another\n', '/home/u/notes/other.md');
    view.rerender(tabOf({ path: '/home/u/notes/other.md' }));
    await waitFor(() => expect(editorOf().getText()).toBe('another'));
    type(editorOf(), 'another', '!');
    await tick(2500);
    expect(puts.map((put) => [put.url, put.body])).toEqual([
      ['/file?path=%2Fhome%2Fu%2Fnotes%2Fother.md', 'another!\n'],
    ]);
  });
});

describe('a file the view cannot keep', () => {
  const FRONT = '---\ntitle: x\n---\n\n# Body\n';
  const openRefused = async (text: string) => {
    putOnDisk(text);
    const view = render(tabOf());
    await screen.findByTestId('file-pane-note');
    return view;
  };
  const readView = () => screen.getByTestId('file-pane-read');

  it('opens in Edit with the note, and Read renders the unsaved text read-only', async () => {
    await openRefused(FRONT);
    expect(screen.getByTestId('file-pane-note').textContent).toBe(NOTE);
    expect(readView().dataset['active']).toBe('false');
    expect(screen.getByRole('radio', { name: 'Edit' }).getAttribute('aria-checked')).toBe('true');

    const model = await modelOf();
    act(() => model.setValue(`${FRONT}\nunsaved\n`));
    chooseView('Read');
    expect(readView().dataset['active']).toBe('true');
    expect(screen.getByTestId('mock-markdown').textContent).toBe(`${FRONT}\nunsaved\n`);
    expect(screen.getByTestId('mock-markdown').dataset['embedded']).toBe('true');
    expect(await bufferOf()).toBe(`${FRONT}\nunsaved\n`);
    expect(puts).toEqual([]);
  });

  it('a key that reads as emphasis is not offered as a heading to edit', async () => {
    const text = '---\n\nname: &key title\n\n*key : Sample\n---\n\nBody\n';
    await openRefused(text);
    expect(screen.getByTestId('file-pane-note').textContent).toBe(NOTE);
    chooseView('Read');
    expect(screen.getByTestId('mock-markdown').textContent).toBe(text);
    expect(await bufferOf()).toBe(text);
    await tick(5000);
    expect(puts).toEqual([]);
  });

  it('an edit that leaves front matter at the top is kept, and is the last one here', async () => {
    await open('# Intro\n\n---\n\ntitle: x\n\n---\n\nBody\n');
    act(() => {
      const { doc } = editorOf().state;
      editorOf().commands.deleteRange({ from: 0, to: doc.child(0).nodeSize });
    });
    await tick(300);
    const left = '---\n\ntitle: x\n\n---\n\nBody\n';
    expect(await bufferOf()).toBe(left);
    expect(screen.getByTestId('mock-markdown').textContent).toBe(left);
    expect(screen.getByTestId('file-pane-note').textContent).toBe(NOTE);
  });

  it('goes back to the formatted view once the text allows it', async () => {
    await openRefused(FRONT);
    const model = await modelOf();
    act(() => model.setValue('# Body\n'));
    chooseView('Read');
    expect(screen.queryByTestId('file-pane-note')).toBeNull();
    expect(screen.queryByTestId('mock-markdown')).toBeNull();
    expect(editorOf().getText()).toBe('Body');
  });

  it('a clean file that gains front matter on disk leaves the formatted view for the read-only one', async () => {
    const { onDirtyChange } = await open('# Body\n');
    putOnDisk(FRONT);
    await check();
    expect(readView().dataset['active']).toBe('true');
    expect(screen.getByTestId('mock-markdown').textContent).toBe(FRONT);
    expect(screen.getByTestId('file-pane-note').textContent).toBe(NOTE);
    expect(await bufferOf()).toBe(FRONT);
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);
    await tick(5000);
    expect(puts).toEqual([]);
  });

  it('a file that passes 600 KB in Edit keeps its unsaved text and shows it read-only', async () => {
    await open('# Body\n');
    chooseView('Edit');
    const model = await modelOf();
    const big = `# Body\n\n${'word '.repeat(130_000)}\n`;
    act(() => model.setValue(big));
    chooseView('Read');
    expect(screen.getByTestId('mock-markdown').textContent === big).toBe(true);
    expect((await bufferOf()) === big).toBe(true);
  });

  // The limit is on the file, and the view reads its text without the CRs and the byte order mark.
  describe('that passes 600 KB only as it is on disk', () => {
    const fenced = (lines: number, end: string) =>
      ['```', ...Array.from({ length: lines }, () => 'x'.repeat(100)), '```', ''].join(end);
    const CRLF = fenced(6050, '\r\n');
    const LIMIT = 600 * 1024;
    const whole = fenced(6083, '\n');
    const BOM = `\uFEFF${whole}${' '.repeat(LIMIT - whole.length)}`;

    it.each([
      ['with CRLF line ends', CRLF],
      ['with a byte order mark', BOM],
    ])('is not edited there (%s)', async (_, text) => {
      await openRefused(text);
      expect(screen.getByTestId('file-pane-note').textContent).toBe(NOTE);
      expect(readView().dataset['active']).toBe('false');
    });

    it('leaves the formatted view when it grows to that on disk', async () => {
      await open('# Body\r\n');
      putOnDisk(CRLF);
      await check();
      expect(screen.getByTestId('mock-markdown')).toBeTruthy();
      expect(screen.getByTestId('file-pane-note').textContent).toBe(NOTE);
    });
  });

  // The source editor gives every line the ending most lines have, so any save changes the others.
  describe('with two kinds of line ending', () => {
    const MIXED = '# Heading\r\n\r\nold\n\n__bold__\n';
    const EVEN = '# Heading\n\nold\n\n__bold__\n';

    it.each([
      ['both', MIXED],
      ['a lone CR', 'one\rtwo\r'],
    ])('opens in Edit with the note, and writes nothing (%s)', async (_, text) => {
      await openRefused(text);
      expect(screen.getByTestId('file-pane-note').textContent).toBe(NOTE);
      expect(readView().dataset['active']).toBe('false');
      chooseView('Read');
      expect(screen.getByTestId('mock-markdown')).toBeTruthy();
      await tick(5000);
      expect(puts).toEqual([]);
    });

    it('leaves the formatted view when a clean file gains them, and is back when it loses them', async () => {
      const { editor } = await open(EVEN);
      putOnDisk(MIXED);
      await check();
      expect(screen.getByTestId('mock-markdown')).toBeTruthy();
      expect(screen.getByTestId('file-pane-note').textContent).toBe(NOTE);
      // The buffer holds this very text already.
      putOnDisk(EVEN);
      await check();
      expect(screen.queryByTestId('mock-markdown')).toBeNull();
      expect(screen.queryByTestId('file-pane-note')).toBeNull();
      type(editor, 'Heading', '!');
      await tick(2500);
      expect(puts.map((put) => put.body)).toEqual([EVEN.replace('Heading', 'Heading!')]);
    });

    it.each(['Read', 'Edit'] as const)(
      'is back once a save has given the file one kind, made with %s on screen',
      async (view) => {
        await openRefused(MIXED);
        const model = await modelOf();
        act(() => model.setValue(`${EVEN}\nmore\n`));
        chooseView('Read');
        expect(screen.getByTestId('mock-markdown')).toBeTruthy();
        chooseView(view);
        await tick(2500);
        expect(puts.map((put) => put.body)).toEqual([`${EVEN}\nmore\n`]);
        chooseView('Read');
        expect(screen.queryByTestId('mock-markdown')).toBeNull();
        expect(editorOf().getText()).toContain('more');
      },
    );
  });

  it('Ctrl+S in its Read saves the unsaved text', async () => {
    await openRefused(FRONT);
    const model = await modelOf();
    act(() => model.setValue(`${FRONT}\nunsaved\n`));
    chooseView('Read');
    fireEvent(window, new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
    await tick(0);
    expect(puts.map((put) => put.body)).toEqual([`${FRONT}\nunsaved\n`]);
  });
});

// On a phone the bar is the only keyboard with these keys, and it cannot deliver a real one.
describe('a key of the extra-keys bar', () => {
  const press = (name: string, mods: Partial<KeyMods> = {}, tabId = '1') =>
    act(() => pressEditorKey(tabId, name, { ...NO_MODS, ...mods }));

  it('goes where the cursor is, with the word typed a moment before still there', async () => {
    const { editor } = await open('hello\n\nlast\n', { tabId: '1' });
    type(editor, 'hello', ' you');
    press('/');
    expect(editor.getText({ blockSeparator: '\n' })).toBe('hello you/\nlast');
    await tick(2500);
    expect(puts.map((put) => put.body)).toEqual(['hello you/\n\nlast\n']);
  });

  it('is for the tab it names, whichever other editors are open', async () => {
    const OTHER = '/home/u/notes/other.md';
    const one = await open('one\n', { tabId: '1' });
    one.view.rerender(tabOf({ tabId: '1', focused: false, shown: false }));
    const two = await open('two\n', { tabId: '2', path: OTHER });
    type(two.editor, 'two', '');
    press('/', {}, '1');
    expect([one.editor.getText(), two.editor.getText()]).toEqual(['one', 'two']);
    press('/', {}, '2');
    expect([one.editor.getText(), two.editor.getText()]).toEqual(['one', 'two/']);
    expect(await bufferOf(-2)).toBe('one\n');
  });

  it('goes to the view on screen: the source in Edit, the document in Read', async () => {
    const { editor } = await open('hello\n', { tabId: '1' });
    chooseView('Edit');
    press('/');
    expect(await bufferOf()).toBe('/hello\n');
    chooseView('Read');
    type(editor, 'hello', '');
    press('/');
    expect(editor.getText()).toBe('/hello/');
  });

  it('changes nothing where the document is only shown', async () => {
    const FRONT = '---\ntitle: x\n---\n\n# Body\n';
    putOnDisk(FRONT);
    render(tabOf({ tabId: '1' }));
    await screen.findByTestId('file-pane-note');
    chooseView('Read');
    for (const key of ['/', 'BKSP', 'ENTER', 'DEL']) press(key);
    press('b', { ctrl: true });
    await tick(5000);
    expect(await bufferOf()).toBe(FRONT);
    expect(editorOf().getText()).toBe('');
    expect(puts).toEqual([]);
  });

  it.each([
    // The browser does these on a keyboard, the keymaps never see to them.
    ['BKSP', {}, 'helo\n\n- a\n- b\n'],
    ['DEL', {}, 'helo\n\n- a\n- b\n'],
    ['ENTER', {}, 'hel\n\nlo\n\n- a\n- b\n'],
    ['x', {}, 'helxlo\n\n- a\n- b\n'],
    // No meaning here: nothing is typed and nothing is lost.
    ['TAB', {}, null],
    ['r', { ctrl: true }, null],
    ['x', { alt: true }, null],
    ['F5', {}, null],
  ] as const)('%s %o does in a word what it does in an editor', async (key, mods, body) => {
    const TEXT = 'hello\n\n- a\n- b\n';
    const { editor } = await open(TEXT, { tabId: '1' });
    act(() => void editor.commands.setTextSelection(endOf(editor, 'hel')));
    press(key, mods);
    await tick(2500);
    expect(puts.map((put) => put.body)).toEqual(body === null ? [] : [body]);
  });

  it('erases a whole character, and a picture as one', async () => {
    const { editor } = await open('a 😀![x](x.png)b\n', { tabId: '1' });
    act(() => void editor.commands.setTextSelection(endOf(editor, 'b') - 1));
    press('BKSP');
    press('BKSP');
    await tick(2500);
    expect(puts.map((put) => put.body)).toEqual(['a b\n']);
  });

  it('Tab and Shift+Tab move an item of a list in and out', async () => {
    const { editor } = await open('- a\n- b\n', { tabId: '1' });
    act(() => void editor.commands.setTextSelection(endOf(editor, 'b')));
    press('TAB');
    expect(editor.view.dom.querySelector('li li')?.textContent).toBe('b');
    press('TAB', { shift: true });
    expect(editor.view.dom.querySelector('li li')).toBeNull();
  });

  // A browser tells of a selection once it is made; happy-dom tells in the middle, and the view then
  // takes the half it reads.
  const quietSelection = () => {
    const dispatch = document.dispatchEvent.bind(document);
    const spy = vi
      .spyOn(document, 'dispatchEvent')
      .mockImplementation((event) => event.type === 'selectionchange' || dispatch(event));
    onTestFinished(() => spy.mockRestore());
  };

  it('CTRL has its meaning of a document: all, bold, italic, undo, redo', async () => {
    quietSelection();
    const { editor } = await open('one\n\ntwo\n', { tabId: '1' });
    press('a', { ctrl: true });
    press('b', { ctrl: true });
    press('i', { ctrl: true });
    expect(editor.view.dom.querySelectorAll('p strong em, p em strong')).toHaveLength(2);
    press('z', { ctrl: true });
    press('z', { ctrl: true });
    expect(editor.view.dom.querySelector('strong, em')).toBeNull();
    press('y', { ctrl: true });
    expect(editor.view.dom.querySelectorAll('strong')).toHaveLength(2);
    press('ESC');
    expect(editor.state.selection.empty).toBe(true);
    press('HOME', { ctrl: true });
    press('x');
    press('END', { ctrl: true });
    press('y');
    expect(editor.getText({ blockSeparator: '\n' })).toBe('xone\ntwoy');
  });

  it('CTRL+C and CTRL+X are the browser’s own copy and cut of the selection', async () => {
    const execCommand = vi.fn(() => true);
    document.execCommand = execCommand;
    onTestFinished(() => void Reflect.deleteProperty(document, 'execCommand'));
    await open('one\n', { tabId: '1' });
    press('c', { ctrl: true });
    press('x', { ctrl: true });
    expect(execCommand.mock.calls).toEqual([['copy'], ['cut']]);
  });

  // happy-dom draws nothing, so it cannot move a caret; what it is asked for is a browser's to do.
  it('the arrows, Home, End and the pages move the caret, and with SHIFT the end of the selection', async () => {
    quietSelection();
    const asked: unknown[][] = [];
    const caret = document.getSelection()!;
    const end = () => (caret.rangeCount > 0 ? caret.getRangeAt(0).endOffset : 0);
    // Its focus offset is the anchor's.
    Object.defineProperty(caret, 'focusOffset', { configurable: true, get: end });
    caret.modify = (...how: unknown[]) => {
      asked.push(how);
      if (how[2] !== 'character' || !caret.focusNode) return;
      if (how[0] === 'move') caret.collapse(caret.focusNode, end() + 1);
      else caret.extend(caret.focusNode, end() + 1);
    };
    onTestFinished(() => {
      Reflect.deleteProperty(caret, 'focusOffset');
      Reflect.deleteProperty(caret, 'modify');
    });
    const { editor } = await open('hello\n', { tabId: '1' });
    act(() => void editor.commands.setTextSelection(3));
    press('RIGHT');
    expect(editor.state.selection).toMatchObject({ from: 4, to: 4 });
    press('RIGHT', { shift: true });
    press('RIGHT', { shift: true });
    expect(editor.state.selection).toMatchObject({ anchor: 4, head: 6 });
    asked.length = 0;
    for (const key of ['UP', 'DOWN', 'HOME', 'END', 'PGUP', 'PGDN']) press(key);
    press('END', { shift: true });
    expect(asked).toEqual([
      ['move', 'backward', 'line'],
      ['move', 'forward', 'line'],
      ['move', 'backward', 'lineboundary'],
      ['move', 'forward', 'lineboundary'],
      ['move', 'backward', 'line'],
      ['move', 'forward', 'line'],
      ['extend', 'forward', 'lineboundary'],
    ]);
  });
});

describe('what the viewer did, kept', () => {
  it('draws a relative picture through the file route and writes the address as authored', async () => {
    const { editor } = await open(
      'The ![logo](./img/my%20logo.png) here.\n\n![far](https://a.example/x.png)\n',
    );
    const picture = (alt: string) => editor.view.dom.querySelector(`img[alt="${alt}"]`);
    expect(picture('logo')?.getAttribute('src')).toBe(
      `/md-file?path=${encodeURIComponent('/home/u/notes/img/my logo.png')}`,
    );
    expect(picture('far')?.getAttribute('src')).toBe('https://a.example/x.png');
    type(editor, 'here', ' it is');
    await tick(2500);
    expect(puts.map((put) => put.body)).toEqual([
      'The ![logo](./img/my%20logo.png) here it is.\n\n![far](https://a.example/x.png)\n',
    ]);
  });

  it('opens a relative markdown link as the resolved file, and leaves the document as it is', async () => {
    const onChangePath = vi.fn();
    const { editor } = await open('See [setup](../docs/setup%20one.md#install).\n', {
      onChangePath,
    });
    const link = editor.view.dom.querySelector('a');
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    fireEvent(link!, click);
    expect(click.defaultPrevented).toBe(true);
    expect(onChangePath).toHaveBeenCalledWith('/home/u/docs/setup one.md');
    await tick(5000);
    expect(puts).toEqual([]);
  });

  it('opens a web link and any other file beside the app, and nothing that runs code', async () => {
    const opened = vi.fn();
    vi.stubGlobal('open', opened);
    const { editor } = await open(
      '[web](https://a.example/x) [file](./a.txt) [bad](javascript:alert(1)) [here](#part)\n',
    );
    for (const link of editor.view.dom.querySelectorAll('a')) fireEvent.click(link);
    expect(opened.mock.calls.map((call) => call[0] as string)).toEqual([
      'https://a.example/x',
      `/md-file?path=${encodeURIComponent('/home/u/notes/a.txt')}`,
    ]);
    expect(opened.mock.calls.every((call) => call[1] === '_blank')).toBe(true);
    expect(opened.mock.calls.every((call) => String(call[2]).includes('noopener'))).toBe(true);
  });

  it('takes the markdown font size and its stepper', async () => {
    localStorage.setItem(MARKDOWN_FONT_SIZE_KEY, '16');
    const { editor } = await open('text\n');
    const size = () =>
      editor.view.dom.closest<HTMLElement>('.md-scroll')?.style.getPropertyValue('--md-font-size');
    expect(size()).toBe('16px');
    fireEvent.click(screen.getByTestId('md-size-larger'));
    expect(size()).toBe('17px');
  });

  it('colours a code block with the editor’s tokens, as decoration and never as an edit', async () => {
    const { editor, onDirtyChange } = await open('```ts\nconst a = 1;\n\tlet b;\n```\n');
    const code = () => editor.view.dom.querySelector('pre > code.language-ts');
    await waitFor(() => expect(code()?.querySelector('[class*="mtk"]')).toBeTruthy());
    const words = [...(code()?.querySelectorAll('[class*="mtk"]') ?? [])].map(
      (el) => el.textContent,
    );
    expect(words).toContain('const');
    expect(code()?.textContent).toBe('const a = 1;\n\tlet b;');
    // Typed inside it, the colours are those of the text that is there now.
    type(editor, 'const a = 1;', ' // note');
    await waitFor(() =>
      expect(
        [...(code()?.querySelectorAll('[class*="mtk"]') ?? [])].map((el) => el.textContent),
      ).toContain('// note'),
    );
    expect(onDirtyChange).toHaveBeenCalledTimes(
      1 + onDirtyChange.mock.calls.filter(([d]) => !d).length,
    );
    await tick(2500);
    expect(puts.map((put) => put.body)).toEqual(['```ts\nconst a = 1; // note\n\tlet b;\n```\n']);
  });
});

describe('a diagram', () => {
  const TEXT = '__before__\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\nafter\n';
  const drawing = () => screen.queryByRole('button', { name: /diagram/i });
  const source = (editor: Editor) => editor.view.dom.querySelector<HTMLElement>('pre')!;
  const focus = async (act_: () => void) => {
    act(act_);
    await tick(50); // the library focuses on the next frame
  };

  it('is drawn in the place of its source, and writes nothing', async () => {
    const { editor, onDirtyChange } = await open(TEXT);
    await tick(0);
    expect(drawing()?.querySelector('svg')?.textContent).toBe('flowchart LR\n  A --> B');
    expect(source(editor).hidden).toBe(true);
    await tick(5000);
    expect(onDirtyChange).not.toHaveBeenCalledWith(true);
    expect(puts).toEqual([]);
  });

  it('shows its source to edit when it is clicked, and is drawn from it once focus leaves', async () => {
    const { editor } = await open(TEXT);
    await tick(0);
    fireEvent.click(drawing()!);
    // Before the focus comes: a browser puts no cursor in what is not shown.
    expect(source(editor).hidden).toBe(false);
    await tick(50);
    expect(source(editor).hidden).toBe(false);
    expect(drawing()).toBeNull();

    type(editor, 'A --> B', ' --> C');
    await tick(300);
    expect(source(editor).hidden).toBe(false);
    expect(diagrams.draw).toHaveBeenCalledTimes(1);

    await focus(() => editor.view.dom.blur());
    expect(drawing()?.querySelector('svg')?.textContent).toBe('flowchart LR\n  A --> B --> C');
    expect(source(editor).hidden).toBe(true);
    await tick(2500);
    expect(puts.map((put) => put.body)).toEqual([TEXT.replace('A --> B', 'A --> B --> C')]);
  });

  it('is drawn again when the cursor goes to another paragraph', async () => {
    const { editor } = await open(TEXT);
    await tick(0);
    await focus(() => fireEvent.click(drawing()!));
    await focus(() => void editor.commands.focus(endOf(editor, 'after')));
    expect(drawing()).not.toBeNull();
    // Nothing was changed, so what was drawn is still right.
    expect(diagrams.draw).toHaveBeenCalledTimes(1);
  });

  it('shows the source and what is wrong with it while it cannot be drawn', async () => {
    const { editor } = await open(TEXT.replace('A --> B', 'oops'));
    await tick(0);
    expect(source(editor).hidden).toBe(false);
    expect(within(editor.view.dom).getByRole('alert').textContent).toContain(
      'cannot read flowchart LR',
    );

    await focus(() => void editor.commands.focus(endOf(editor, 'oops')));
    expect(source(editor).hidden).toBe(false);
    act(() => {
      editor.view.dispatch(
        editor.state.tr.insertText('A', endOf(editor, 'LR\n  '), endOf(editor, 'oops')),
      );
    });
    await focus(() => editor.view.dom.blur());
    expect(within(editor.view.dom).queryByRole('alert')).toBeNull();
    expect(drawing()?.querySelector('svg')?.textContent).toBe('flowchart LR\n  A');
  });

  it('follows the file when it changes on disk', async () => {
    await open(TEXT);
    await tick(0);
    putOnDisk(TEXT.replace('A --> B', 'X --> Y'));
    await check();
    await tick(0);
    expect(drawing()?.querySelector('svg')?.textContent).toBe('flowchart LR\n  X --> Y');
  });

  it('keeps the last source when an older drawing is ready late', async () => {
    const answers: ((svg: string) => void)[] = [];
    diagrams.draw.mockImplementation(
      () =>
        new Promise((resolve) =>
          answers.push((text) => resolve({ svg: `<svg><text>${text}</text></svg>` })),
        ),
    );
    await open(TEXT);
    await tick(0);
    putOnDisk(TEXT.replace('A --> B', 'X --> Y'));
    await check();
    await tick(0);
    answers.at(-1)?.('new');
    await tick(0);
    answers[0]?.('old');
    await tick(0);
    expect(drawing()?.querySelector('svg')?.textContent).toBe('new');
  });
});
