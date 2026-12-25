// Editor pane wiring against a mocked monaco loader: content loads from
// /pane-file, edits flip the dirty indicator (and notify the tab strip), and
// Ctrl+S PUTs the buffer back and clears it. The real Monaco is exercised in
// e2e — here we verify OUR contract around it.
//
// The `filePath` source (the file browser's Edit mode) is the same editor over
// /file?path=, and its own describe block covers the three things that differ:
// the URL, the JSON envelope, and a save the server can REFUSE.

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorPane } from './EditorPane';
import { FileTabPane } from './FileTabPane';
import {
  DEFAULTS,
  notifySettingsChange,
  sanitize,
  saveSettings,
  type ClientSettings,
} from '../settings/settings';
import { Icon } from '../ui/icons';
import { hasGoto, requestGoto, resetEditorGoto } from './editor-goto';
import { requestTabFocus, resetTabFocus } from '../session/tab-focus';

// ── fake monaco ───────────────────────────────────────────────────────────────
let value = '';
// Monaco's model holds a leading BOM apart from its text, as the real PieceTree does, and gives it
// back only when `getValue` is asked to preserve it.
let bom = false;
let version = 1;
let contentListeners: (() => void)[] = [];
const model = {
  getAlternativeVersionId: () => version,
  getValue: (_eol?: unknown, preserveBOM = false) => (preserveBOM && bom ? '\uFEFF' : '') + value,
  onDidChangeContent: (cb: () => void) => contentListeners.push(cb),
  // A reload from disk: Monaco applies it as an edit, so listeners hear it and the version moves.
  setValue: vi.fn((text: string) => {
    value = text;
    version += 1;
    contentListeners.forEach((cb) => cb());
  }),
};
// `updateOptions` is real Monaco API — the pane re-applies the width-dependent
// options through it when a pane crosses the narrow threshold, so the fake needs
// it or the whole setup effect throws before any of it is wired.
const fakeEditor = {
  getModel: () => model,
  dispose: vi.fn(),
  addCommand: vi.fn(),
  updateOptions: vi.fn(),
  // A reload from disk keeps the cursor, selection and scroll through these two.
  saveViewState: vi.fn(() => ({ cursor: 'kept' })),
  restoreViewState: vi.fn(),
  // The pane registers itself for the extra-keys bar and follows DOM focus.
  onDidFocusEditorText: vi.fn(),
  trigger: vi.fn(),
  focus: vi.fn(),
  // `palmux open file:line` moves the cursor, and waits for a hidden pane to be laid out.
  setPosition: vi.fn(),
  revealPositionInCenter: vi.fn(),
  getLayoutInfo: vi.fn(() => ({ height: layoutHeight })),
  onDidLayoutChange: vi.fn((cb: (info: { height: number }) => void) => {
    layoutListeners.push(cb);
    return { dispose: () => (layoutListeners = layoutListeners.filter((l) => l !== cb)) };
  }),
};
let layoutHeight = 600;
let layoutListeners: ((info: { height: number }) => void)[] = [];
const fakeMonaco = {
  editor: {
    create: vi.fn((_host: unknown, options?: { value?: string }) => {
      bom = options?.value?.startsWith('\uFEFF') ?? false;
      // The model holds the text without its BOM, as Monaco does.
      value = (options?.value ?? '').replace(/^\uFEFF/, '');
      return fakeEditor;
    }),
  },
  KeyMod: { CtrlCmd: 2048 },
  KeyCode: { KeyS: 49 },
};
vi.mock('./monaco-loader', () => ({ getMonaco: () => fakeMonaco }));
// A markdown file's formatted view needs a real buffer; its own test gives it one.
vi.mock('./RichMarkdownEditor', () => ({ RichMarkdownEditor: () => null }));

const simulateEdit = (next: string) => {
  value = next;
  version += 1;
  contentListeners.forEach((cb) => cb());
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  value = '';
  bom = false;
  version = 1;
  contentListeners = [];
  layoutHeight = 600;
  layoutListeners = [];
  resetEditorGoto();
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, text: async () => 'stored note' }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** The drawn shapes of a registered icon, to compare against what a control
 *  rendered. Rendered into a detached node so `screen` never sees it. */
const iconPaths = (name: string): string | undefined => {
  const host = document.createElement('div');
  render(<Icon name={name} />, { container: host });
  return host.querySelector('svg')?.innerHTML;
};

const renderPane = async () => {
  const onDirtyChange = vi.fn();
  render(<EditorPane tabId="6" active onDirtyChange={onDirtyChange} />);
  await screen.findByText('saved'); // loader + fetch resolved
  return { onDirtyChange };
};

describe('EditorPane', () => {
  it('loads the note via GET and creates the editor with it', async () => {
    await renderPane();
    expect(fetchMock).toHaveBeenCalledWith('/pane-file?tab=6');
    expect(fakeMonaco.editor.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ value: 'stored note', language: 'markdown', theme: 'palmux' }),
    );
  });

  // Monaco's DEFAULT stack (Menlo, Consolas, 'Courier New', monospace) resolves
  // to a proportional serif on a host with none of them, while Monaco keeps
  // positioning characters on monospace metrics — visibly letter-spaced, barely
  // readable. The terminal's own family is already a bundled monospace.
  it('renders in the terminal font, never Monaco’s default stack', async () => {
    await renderPane();
    expect(fakeMonaco.editor.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ fontFamily: DEFAULTS.fontFamily }),
    );
    expect(DEFAULTS.fontFamily).toMatch(/mono/i); // and that family IS a monospace
  });

  it('edits flip the dirty indicator and notify the strip', async () => {
    const { onDirtyChange } = await renderPane();
    // The status mark is an icon, not a ✓/● character: `check` while saved, the
    // solid `dot` once dirty. The word beside it is the accessible state.
    const state = screen.getByTestId('editor-save-state');
    expect(state.querySelector('svg')?.innerHTML).toBe(iconPaths('check'));
    simulateEdit('stored note!');
    expect(await screen.findByText('unsaved')).toBeTruthy();
    expect(state.querySelector('svg')?.innerHTML).toBe(iconPaths('dot'));
    expect(onDirtyChange).toHaveBeenCalledWith('6', true);
  });

  // ☰ is the menu icon now. Mobile has no tab strip, so this is the way to the
  // drawer: it has to keep its name (the icon is aria-hidden) and keep working.
  it('the menu button is the menu icon, named, and opens the drawer on press', async () => {
    const onMenu = vi.fn();
    render(<EditorPane tabId="6" active onDirtyChange={vi.fn()} onMenu={onMenu} />);
    await screen.findByText('saved');
    const menu = screen.getByRole('button', { name: 'Open drawer' });
    expect(menu.textContent).toBe('');
    expect(menu.querySelector('svg')?.innerHTML).toBe(iconPaths('menu'));
    fireEvent.pointerDown(menu);
    expect(onMenu).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+S PUTs the buffer, suppresses the browser dialog, and clears dirty', async () => {
    const { onDirtyChange } = await renderPane();
    simulateEdit('changed');
    const ev = new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true });
    fireEvent(window, ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(await screen.findByText('saved')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      '/pane-file?tab=6',
      expect.objectContaining({ method: 'PUT', body: 'changed' }),
    );
    expect(onDirtyChange).toHaveBeenLastCalledWith('6', false);
  });

  it('a failed save keeps the dirty state', async () => {
    await renderPane();
    fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) =>
      init?.method === 'PUT'
        ? { ok: false, status: 500, text: async () => '' }
        : { ok: true, status: 200, text: async () => '' },
    );
    simulateEdit('lost?');
    fireEvent(window, new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
    expect(await screen.findByText('unsaved')).toBeTruthy();
  });

  it('a NON-ok load shows an error and never creates an editable buffer (no clobber)', async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 404, text: async () => '' }));
    render(<EditorPane tabId="9" active onDirtyChange={vi.fn()} />);
    expect(await screen.findByText('failed to load')).toBeTruthy();
    // Critically: no Monaco editor was created, so nothing can autosave over the
    // stored note.
    expect(fakeMonaco.editor.create).not.toHaveBeenCalled();
  });
});

// ── the file source (GET/PUT /file?path=) ─────────────────────────────────────

// "Editor font size follows the terminal" (editor-pane): the editor takes the device's
// code font size, which the review shares. Until one is set it is the terminal's size
// plus the offset it always had; once set, the terminal no longer moves it.
describe('EditorPane font size', () => {
  const device = (over: Partial<ClientSettings>) =>
    saveSettings(sanitize({ ...DEFAULTS, ...over }));
  /** The size the editor was last given: at creation, else by a live update. */
  const createdSize = () =>
    (fakeMonaco.editor.create.mock.calls[0] as unknown as [unknown, { fontSize: number }])[1]
      .fontSize;
  const lastUpdate = () =>
    (fakeEditor.updateOptions.mock.calls.at(-1) as [{ fontSize?: number }] | undefined)?.[0]
      .fontSize;
  /** What a settings change on this device looks like to the pane: stored, then announced. */
  const change = (over: Partial<ClientSettings>) => {
    const next = sanitize({ ...DEFAULTS, ...over });
    saveSettings(next);
    notifySettingsChange(next);
  };

  afterEach(() => localStorage.clear());

  it('matches the terminal size plus the editor offset while no code size was ever set', async () => {
    device({ fontSize: 14 });
    await renderPane();
    // 14pt terminal: 15 in the editor, not a fixed 13.
    expect(createdSize()).toBe(15);
  });

  it('follows the terminal live until a code size is set', async () => {
    device({ fontSize: 14 });
    await renderPane();
    change({ fontSize: 18 });
    expect(lastUpdate()).toBe(19);
  });

  it('opens at the code size once one is set, whatever the terminal is', async () => {
    device({ fontSize: 20, codeFontSize: 11 });
    await renderPane();
    expect(createdSize()).toBe(11);
  });

  it('updates the open editor when the code size changes, without reopening the tab', async () => {
    device({ fontSize: 14 });
    await renderPane();
    expect(fakeMonaco.editor.create).toHaveBeenCalledTimes(1);
    const disposed = fakeEditor.dispose.mock.calls.length;
    change({ fontSize: 14, codeFontSize: 16 });
    expect(lastUpdate()).toBe(16);
    change({ fontSize: 14, codeFontSize: 9 });
    expect(lastUpdate()).toBe(9);
    // The same editor throughout: nothing was disposed or created again.
    expect(fakeMonaco.editor.create).toHaveBeenCalledTimes(1);
    expect(fakeEditor.dispose).toHaveBeenCalledTimes(disposed);
  });

  it('stays at the code size when the terminal font size changes', async () => {
    device({ fontSize: 14, codeFontSize: 11 });
    await renderPane();
    change({ fontSize: 22, codeFontSize: 11 });
    expect(lastUpdate()).toBe(11);
    change({ fontSize: 8, codeFontSize: 11 });
    expect(lastUpdate()).toBe(11);
  });

  it('goes back to following the terminal when the code size is cleared', async () => {
    device({ fontSize: 14, codeFontSize: 11 });
    await renderPane();
    change({ fontSize: 20, codeFontSize: null });
    expect(lastUpdate()).toBe(21);
  });

  it('keeps the family it follows while the size changes', async () => {
    device({ fontSize: 14 });
    await renderPane();
    change({ fontSize: 14, codeFontSize: 12 });
    expect(fakeEditor.updateOptions).toHaveBeenLastCalledWith({
      fontSize: 12,
      fontFamily: DEFAULTS.fontFamily,
      wordWrap: 'on',
    });
  });
});

describe('EditorPane word wrap', () => {
  afterEach(() => localStorage.clear());

  it('creates with wordWrap off when editorWrap is false, and updates live', async () => {
    saveSettings(sanitize({ ...DEFAULTS, editorWrap: false }));
    await renderPane();
    const opts = (
      fakeMonaco.editor.create.mock.calls[0] as unknown as [unknown, { wordWrap: string }]
    )[1];
    expect(opts.wordWrap).toBe('off');
    const next = sanitize({ ...DEFAULTS, editorWrap: true });
    saveSettings(next);
    notifySettingsChange(next);
    expect(fakeEditor.updateOptions).toHaveBeenCalledWith(
      expect.objectContaining({ wordWrap: 'on' }),
    );
  });
});

describe('EditorPane onSaved', () => {
  const ctrlS = () =>
    fireEvent(window, new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));

  it('fires after a successful save', async () => {
    const onSaved = vi.fn();
    render(<EditorPane tabId="6" active onDirtyChange={vi.fn()} onSaved={onSaved} />);
    await screen.findByText('saved');
    simulateEdit('changed');
    ctrlS();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('fires on Ctrl+S with a clean buffer, without a PUT', async () => {
    const onSaved = vi.fn();
    render(<EditorPane tabId="6" active onDirtyChange={vi.fn()} onSaved={onSaved} />);
    await screen.findByText('saved');
    ctrlS();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.some((c) => c[1]?.method === 'PUT')).toBe(false);
  });

  it('does not fire on a refused save', async () => {
    const onSaved = vi.fn();
    const onSaveError = vi.fn();
    render(
      <EditorPane
        tabId="6"
        active
        onDirtyChange={vi.fn()}
        onSaved={onSaved}
        onSaveError={onSaveError}
      />,
    );
    await screen.findByText('saved');
    fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) =>
      init?.method === 'PUT'
        ? { ok: false, status: 500, text: async () => '' }
        : { ok: true, status: 200, text: async () => '' },
    );
    simulateEdit('nope');
    ctrlS();
    await waitFor(() => expect(onSaveError).toHaveBeenCalledTimes(2));
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('does not fire when a visibilitychange flush finds a clean buffer', async () => {
    const onSaved = vi.fn();
    render(<EditorPane tabId="6" active onDirtyChange={vi.fn()} onSaved={onSaved} />);
    await screen.findByText('saved');
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    spy.mockRestore();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('fires after an autosave 2xx', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const onSaved = vi.fn();
      render(<EditorPane tabId="6" active onDirtyChange={vi.fn()} onSaved={onSaved} />);
      await screen.findByText('saved');
      simulateEdit('typed');
      await vi.advanceTimersByTimeAsync(10_000);
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('EditorPane over a file path', () => {
  const FILE = '/home/u/notes/todo.md';

  /** /file speaks JSON both ways; /pane-file speaks raw text. */
  const serveFile = (text: string) =>
    fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) =>
      init?.method === 'PUT'
        ? { ok: true, status: 200, json: async () => ({ ok: true }) }
        : { ok: true, status: 200, json: async () => ({ text, path: FILE, size: text.length }) },
    );

  it('puts the cursor where palmux open asked, once the file has loaded, and only once', async () => {
    serveFile('a\nb\nc');
    requestGoto(FILE, { line: 3, column: 2 });
    render(<FileTabPane path={FILE} focused onChangePath={vi.fn()} onDirtyChange={vi.fn()} />);
    await waitFor(() =>
      expect(fakeEditor.setPosition).toHaveBeenCalledWith({ lineNumber: 3, column: 2 }),
    );
    expect(fakeEditor.revealPositionInCenter).toHaveBeenCalledWith({ lineNumber: 3, column: 2 });
    expect(hasGoto(FILE)).toBe(false);

    // An editor already open moves when asked again; no column means the line's start.
    act(() => requestGoto(FILE, { line: 1 }));
    expect(fakeEditor.setPosition).toHaveBeenLastCalledWith({ lineNumber: 1, column: 1 });
    // Another file's request is left for that file.
    act(() => requestGoto('/other.ts', { line: 9 }));
    expect(fakeEditor.setPosition).toHaveBeenCalledTimes(2);
    expect(hasGoto('/other.ts')).toBe(true);
  });

  it('a hidden editor moves its cursor and scrolls once it is laid out', async () => {
    serveFile('a\nb');
    layoutHeight = 0;
    requestGoto(FILE, { line: 2 });
    render(<FileTabPane path={FILE} focused onChangePath={vi.fn()} onDirtyChange={vi.fn()} />);
    await waitFor(() => expect(fakeEditor.setPosition).toHaveBeenCalled());
    expect(fakeEditor.revealPositionInCenter).not.toHaveBeenCalled();
    layoutListeners.forEach((cb) => cb({ height: 0 }));
    expect(fakeEditor.revealPositionInCenter).not.toHaveBeenCalled();
    layoutListeners.forEach((cb) => cb({ height: 400 }));
    expect(fakeEditor.revealPositionInCenter).toHaveBeenCalledWith({ lineNumber: 2, column: 1 });
    expect(layoutListeners).toHaveLength(0);
  });

  it('a markdown file asked to go to a line opens in Edit, not Read', async () => {
    serveFile('# t');
    requestGoto(FILE, { line: 1 });
    render(<FileTabPane path={FILE} focused onChangePath={vi.fn()} onDirtyChange={vi.fn()} />);
    await waitFor(() =>
      expect(screen.getByTestId('file-pane-edit').getAttribute('data-active')).toBe('true'),
    );
  });

  it('a markdown file with no request opens in Read', async () => {
    serveFile('# t');
    render(<FileTabPane path={FILE} focused onChangePath={vi.fn()} onDirtyChange={vi.fn()} />);
    await waitFor(() => expect(fakeMonaco.editor.create).toHaveBeenCalled());
    expect(screen.getByTestId('file-pane-read').getAttribute('data-active')).toBe('true');
  });

  it('reads the file route and unwraps the JSON envelope', async () => {
    serveFile('on disk');
    render(<EditorPane tabId={FILE} filePath={FILE} active onDirtyChange={vi.fn()} />);
    await screen.findByText('saved');

    expect(fetchMock).toHaveBeenCalledWith(`/file?path=${encodeURIComponent(FILE)}`);
    expect(fakeMonaco.editor.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ value: 'on disk', language: 'markdown' }),
    );
  });

  // Monaco carries ONE grammar (see monaco-loader): everything else is
  // plaintext, and saying so beats handing Monaco an id it never registered.
  // Behaviour CHANGED deliberately: Monaco used to carry markdown alone, so a
  // .json read exactly like a .txt — dark background, white text — which is what
  // the Read/Edit toggle exists to avoid. It now carries ~23 monarch grammars
  // (tokenizers, not language services: no worker, no IntelliSense, +4 KB in a
  // chunk a terminal-only client never fetches).
  it('opens a file in the grammar its name implies', async () => {
    serveFile('const x = 1');
    render(<EditorPane tabId="/p/a.ts" filePath="/p/a.ts" active onDirtyChange={vi.fn()} />);
    await screen.findByText('saved');
    expect(fakeMonaco.editor.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ language: 'typescript' }),
    );
  });

  it('still falls back to plaintext for a name it does not know', async () => {
    serveFile('binary-ish');
    render(
      <EditorPane tabId="/p/a.parquet" filePath="/p/a.parquet" active onDirtyChange={vi.fn()} />,
    );
    await screen.findByText('saved');
    expect(fakeMonaco.editor.create).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ language: 'plaintext' }),
    );
  });

  // Every file tab stays mounted, and a hidden one in Edit mode used to answer Ctrl+S too: on a
  // clean buffer that reported a save, which pinned an unrelated preview.
  it('Ctrl+S belongs to the focused file tab: a hidden one in Edit mode leaves it alone', async () => {
    serveFile('on disk');
    const hidden = vi.fn();
    const shown = vi.fn();
    const hiddenTab = (
      <FileTabPane
        key="a"
        path="/p/a.ts"
        focused={false}
        onChangePath={vi.fn()}
        onDirtyChange={vi.fn()}
        onSaved={hidden}
      />
    );
    const shownTab = (
      <FileTabPane
        key="b"
        path="/p/b.ts"
        focused
        onChangePath={vi.fn()}
        onDirtyChange={vi.fn()}
        onSaved={shown}
      />
    );
    // One at a time: vitest leaves a second concurrent import of the mocked loader pending.
    const { rerender } = render(<>{hiddenTab}</>);
    await waitFor(() => expect(fakeMonaco.editor.create).toHaveBeenCalledTimes(1));
    rerender(
      <>
        {hiddenTab}
        {shownTab}
      </>,
    );
    await waitFor(() => expect(fakeMonaco.editor.create).toHaveBeenCalledTimes(2));
    fireEvent(window, new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
    expect(shown).toHaveBeenCalledTimes(1);
    expect(hidden).not.toHaveBeenCalled();
  });

  it('Ctrl+S PUTs the buffer to the file route', async () => {
    serveFile('on disk');
    const onSaveError = vi.fn();
    render(
      <EditorPane
        tabId={FILE}
        filePath={FILE}
        active
        onDirtyChange={vi.fn()}
        onSaveError={onSaveError}
      />,
    );
    await screen.findByText('saved');

    simulateEdit('edited on the phone');
    fireEvent(window, new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));
    expect(await screen.findByText('saved')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith(
      `/file?path=${encodeURIComponent(FILE)}`,
      expect.objectContaining({ method: 'PUT', body: 'edited on the phone' }),
    );
    expect(onSaveError).toHaveBeenLastCalledWith(null);
  });

  // /file hands a BOM back inside the text, and Monaco's model keeps it apart from the buffer: a
  // plain getValue() dropped it, so the first save of a BOM file rewrote it without one.
  it('saves a BOM file with its BOM, and adds none to a file without one', async () => {
    const putBytes = async (onDisk: string, edited: string): Promise<Uint8Array> => {
      fetchMock.mockClear();
      serveFile(onDisk);
      const view = render(
        <EditorPane tabId={FILE} filePath={FILE} active onDirtyChange={vi.fn()} />,
      );
      await screen.findByText('saved');
      simulateEdit(edited);
      fireEvent(
        window,
        new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }),
      );
      await screen.findByText('saved');
      const put = fetchMock.mock.calls.find(
        ([, init]) => (init as { method?: string } | undefined)?.method === 'PUT',
      );
      view.unmount();
      if (!put) throw new Error('no PUT was sent');
      return new TextEncoder().encode((put[1] as { body: string }).body);
    };
    const withBom = await putBytes('\uFEFFcafé', 'café ☕');
    expect(Array.from(withBom.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(withBom.slice(3))).toBe('café ☕');
    const plain = await putBytes('café', 'café ☕');
    expect(Array.from(plain)).toEqual(Array.from(new TextEncoder().encode('café ☕')));
  });

  // The refusal that matters: the text is still on screen and the buffer is
  // still dirty, which alone is indistinguishable from "not saved yet". The
  // host draws the reason, so it has to receive it.
  it('reports the server’s reason when a save is refused', async () => {
    serveFile('on disk');
    const onSaveError = vi.fn();
    render(
      <EditorPane
        tabId={FILE}
        filePath={FILE}
        active
        onDirtyChange={vi.fn()}
        onSaveError={onSaveError}
      />,
    );
    await screen.findByText('saved');

    fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) =>
      init?.method === 'PUT'
        ? { ok: false, status: 403, json: async () => ({ error: 'file is not writable' }) }
        : { ok: true, status: 200, json: async () => ({ text: '', path: FILE, size: 0 }) },
    );
    simulateEdit('nope');
    fireEvent(window, new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));

    await waitFor(() => expect(onSaveError).toHaveBeenLastCalledWith('file is not writable'));
    expect(screen.getByText('unsaved')).toBeTruthy();
  });

  // Both flags live in the HOST as well, and the host does not remount between
  // files — a switch after an edited (or refused) file used to open the new one
  // already captioned "unsaved" / "not writable".
  it('clears dirty and the save error when the path changes', async () => {
    serveFile('first');
    const onDirtyChange = vi.fn();
    const onSaveError = vi.fn();
    const props = { active: true, onDirtyChange, onSaveError } as const;
    const view = render(<EditorPane tabId="/p/a.md" filePath="/p/a.md" {...props} />);
    await screen.findByText('saved');
    simulateEdit('dirty now');
    expect(await screen.findByText('unsaved')).toBeTruthy();

    onDirtyChange.mockClear();
    onSaveError.mockClear();
    view.rerender(<EditorPane tabId="/p/b.md" filePath="/p/b.md" {...props} />);

    expect(onDirtyChange).toHaveBeenCalledWith('/p/b.md', false);
    expect(onSaveError).toHaveBeenCalledWith(null);
    // Let b.md finish loading here: left in flight, its editor was created during the next test.
    await waitFor(() => expect(fakeMonaco.editor.create).toHaveBeenCalledTimes(2));
  });

  it('shows the server’s reason in the BODY when a file will not load', async () => {
    fetchMock.mockImplementation(async () => ({
      ok: false,
      status: 413,
      json: async () => ({ error: 'file is 9000000 bytes; the editor limit is 52428800' }),
    }));
    render(
      <EditorPane tabId="/p/huge.log" filePath="/p/huge.log" active onDirtyChange={vi.fn()} />,
    );

    // Not the header — FilePane hides that, and an unexplained empty editor is
    // the blank surface this message exists to prevent.
    expect(await screen.findByTestId('editor-load-error')).toHaveTextContent('9000000 bytes');
    expect(fakeMonaco.editor.create).not.toHaveBeenCalled();
  });

  // FilePane swaps the editor for its "cannot show this file" panel on these two answers, and only
  // on these: a 500 or a 404 is a failure worth the editor's own message, not a file that is
  // not text.
  it.each([
    [413, 'file is 9000000 bytes; the editor limit is 52428800'],
    [415, 'binary file'],
    [415, 'not valid UTF-8 text'],
  ])('reports a %i refusal to its host as unreadable', async (status, error) => {
    fetchMock.mockImplementation(async () => ({
      ok: false,
      status,
      json: async () => ({ error }),
    }));
    const onUnreadable = vi.fn();
    render(
      <EditorPane
        tabId="/p/a.bin"
        filePath="/p/a.bin"
        active
        onDirtyChange={vi.fn()}
        onUnreadable={onUnreadable}
      />,
    );
    await waitFor(() => expect(onUnreadable).toHaveBeenCalledWith(error));
    expect(onUnreadable).toHaveBeenCalledTimes(1);
  });

  it('does not report a missing file or a server fault as unreadable', async () => {
    const onUnreadable = vi.fn();
    for (const status of [404, 500]) {
      fetchMock.mockImplementation(async () => ({
        ok: false,
        status,
        json: async () => ({ error: 'nope' }),
      }));
      const { unmount } = render(
        <EditorPane
          tabId="/p/a.txt"
          filePath="/p/a.txt"
          active
          onDirtyChange={vi.fn()}
          onUnreadable={onUnreadable}
        />,
      );
      await screen.findByTestId('editor-load-error');
      unmount();
    }
    expect(onUnreadable).not.toHaveBeenCalled();
  });

  it('does not report a tab note that fails to load', async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 415, text: async () => '' }));
    const onUnreadable = vi.fn();
    render(<EditorPane tabId="3" active onDirtyChange={vi.fn()} onUnreadable={onUnreadable} />);
    await screen.findByTestId('editor-load-error');
    expect(onUnreadable).not.toHaveBeenCalled();
  });
});

// A new editor (Ctrl+Alt+N, the chooser) or a chosen editor pill takes the keyboard once Monaco
// exists, which for a new one is after the fetch and the lazy chunk.
describe('EditorPane keyboard focus', () => {
  beforeEach(() => resetTabFocus());

  it('takes the keyboard once Monaco is ready, when its tab was asked for', async () => {
    requestTabFocus('6');
    render(<EditorPane tabId="6" active onDirtyChange={vi.fn()} />);
    await screen.findByText('saved');
    expect(fakeEditor.focus).toHaveBeenCalledTimes(1);
  });

  it('takes it at once when already loaded and shown', async () => {
    await renderPane();
    expect(fakeEditor.focus).not.toHaveBeenCalled();
    requestTabFocus('6');
    expect(fakeEditor.focus).toHaveBeenCalledTimes(1);
  });

  it('a hidden editor leaves the keyboard alone, then takes it when shown', async () => {
    requestTabFocus('6');
    const { rerender } = render(<EditorPane tabId="6" active={false} onDirtyChange={vi.fn()} />);
    await screen.findByText('saved');
    expect(fakeEditor.focus).not.toHaveBeenCalled();
    rerender(<EditorPane tabId="6" active onDirtyChange={vi.fn()} />);
    expect(fakeEditor.focus).toHaveBeenCalledTimes(1);
  });

  // A file tab passes its path as `tabId`; the request names the tab. Read view has no input.
  const serveJson = (path: string) =>
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ text: 'x', path, size: 1 }),
    }));

  it('a file tab in Read leaves the keyboard alone', async () => {
    serveJson('/p/a.md');
    requestTabFocus('9');
    render(
      <FileTabPane
        tabId="9"
        path="/p/a.md"
        focused
        onChangePath={vi.fn()}
        onDirtyChange={vi.fn()}
      />,
    );
    await waitFor(() => expect(fakeMonaco.editor.create).toHaveBeenCalled());
    expect(screen.getByTestId('file-pane-read').getAttribute('data-active')).toBe('true');
    expect(fakeEditor.focus).not.toHaveBeenCalled();
  });

  it('a file tab that opens in Edit answers to its tab id, not its path', async () => {
    serveJson('/p/a.ts');
    requestTabFocus('9');
    render(
      <FileTabPane
        tabId="9"
        path="/p/a.ts"
        focused
        onChangePath={vi.fn()}
        onDirtyChange={vi.fn()}
      />,
    );
    await waitFor(() => expect(fakeEditor.focus).toHaveBeenCalledTimes(1));
  });
});

// ── live reload: the file on disk follows into a clean buffer, and never over an edit ──────────────

describe('EditorPane live reload', () => {
  const FILE = '/home/u/notes/todo.md';
  const ctrlS = () =>
    fireEvent(window, new KeyboardEvent('keydown', { key: 's', ctrlKey: true, cancelable: true }));

  let disk: { text: string; etag: string };
  let saves: number;
  let puts: { body: string; ifMatch: string | undefined }[];
  /** A request the test holds open until it decides the answer (a poll, a PUT or a Reload's read). */
  let held: ((answer: unknown) => void)[];
  let hold: 'poll' | 'put' | 'reload' | null;
  /**
   * How a successful PUT names its version: in the body, or (a body that cannot be read) in a header,
   * which may be one that names no single strong version.
   */
  let putVersion: 'body' | 'none' | 'header' | 'weak-header' | 'list-header' | 'star-header';
  /** What a check is answered with instead of the disk, when a test decides it. */
  let pollReply: (() => unknown) | null;
  /** What a plain read (a Reload, or a check that asks for the file whole) is answered with, when a test decides it. */
  let getReply: (() => unknown) | null;

  const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
    text: async () => '',
  });
  /** A 2xx whose body a proxy or a dropped connection left unreadable. */
  const unreadable = (headers: Record<string, string>) => ({
    ...answer(null, 200, headers),
    json: async () => {
      throw new SyntaxError('Unexpected end of JSON input');
    },
  });
  const whole = () =>
    answer({ text: disk.text, path: FILE, size: disk.text.length, etag: disk.etag });
  const headersOf = (init?: { method?: string; body?: string; headers?: unknown }) =>
    (init?.headers ?? {}) as Record<string, string>;

  /** What the server does: versions, 304 for the version asked about, 412 for a stale If-Match. */
  const serve = () =>
    fetchMock.mockImplementation(
      async (
        _url: string,
        init?: { method?: string; body?: string; headers?: unknown; signal?: AbortSignal | null },
      ) => {
        const headers = headersOf(init);
        if (init?.method === 'PUT') {
          puts.push({ body: init.body ?? '', ifMatch: headers['if-match'] });
          const decide = () => {
            if (headers['if-match'] !== undefined && headers['if-match'] !== disk.etag) {
              return answer({ error: 'file changed on disk', etag: disk.etag }, 412);
            }
            saves += 1;
            disk = { text: init.body ?? '', etag: `"s${saves}"` };
            if (putVersion === 'none') return unreadable({});
            if (putVersion === 'header') return unreadable({ etag: disk.etag });
            if (putVersion === 'weak-header') return unreadable({ etag: `W/${disk.etag}` });
            if (putVersion === 'list-header') return unreadable({ etag: `${disk.etag}, "x"` });
            if (putVersion === 'star-header') return unreadable({ etag: '*' });
            return answer({ ok: true, path: FILE, size: disk.text.length, etag: disk.etag });
          };
          // The server settles the write when the request arrives; `hold` only delays the answer.
          const reply = decide();
          if (hold !== 'put') return reply;
          return new Promise((resolve) => held.push((later) => resolve(later ?? reply)));
        }
        if (headers['if-none-match'] !== undefined) {
          if (pollReply) return pollReply();
          const reply = () => (headers['if-none-match'] === disk.etag ? answer({}, 304) : whole());
          if (hold !== 'poll') return reply();
          const snapshot = reply();
          // A held check is a real request: aborting its signal ends it, as fetch does.
          return new Promise((resolve, reject) => {
            held.push((later) => resolve(later ?? snapshot));
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted.', 'AbortError')),
            );
          });
        }
        if (getReply) return getReply();
        if (hold === 'reload') {
          const snapshot = whole();
          return new Promise((resolve) => held.push((later) => resolve(later ?? snapshot)));
        }
        return whole();
      },
    );

  /** The conflicts a pane raised: the `null` it sends as a source loads is not one. */
  const raised = (fn: ReturnType<typeof vi.fn>) =>
    fn.mock.calls
      .map((c) => c[0] as { reload: () => void; overwrite: () => void; pending: boolean } | null)
      .filter(Boolean);

  const polls = () =>
    fetchMock.mock.calls.filter((c) => headersOf(c[1])['if-none-match'] !== undefined);
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  /** Mount a file editor and let it load. A watched one has made its first check by the time this returns. */
  const renderFile = async (
    extra: Partial<ComponentProps<typeof EditorPane>> = {},
    { watched = true }: { watched?: boolean } = {},
  ) => {
    const onConflict = vi.fn();
    const onDirtyChange = vi.fn();
    const onSaved = vi.fn();
    const view = render(
      <EditorPane
        tabId={FILE}
        filePath={FILE}
        active
        watching
        fileEtags
        onDirtyChange={onDirtyChange}
        onSaved={onSaved}
        onConflict={onConflict}
        {...extra}
      />,
    );
    // The header reads "saved" while the editor is still loading, so wait for the editor itself.
    await waitFor(() => expect(fakeMonaco.editor.create).toHaveBeenCalled());
    if (watched) await waitFor(() => expect(polls()).toHaveLength(1));
    else await tick(0);
    return { view, onConflict, onDirtyChange, onSaved };
  };

  // Pinned for the whole describe: an own property shadows the prototype's getter, so what an
  // earlier test did to the document cannot decide whether a check may run.
  let visibility: 'visible' | 'hidden';

  beforeEach(() => {
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    vi.useFakeTimers({ shouldAdvanceTime: true });
    disk = { text: 'v1', etag: '"e1"' };
    saves = 0;
    puts = [];
    held = [];
    hold = null;
    putVersion = 'body';
    pollReply = null;
    getReply = null;
    serve();
  });
  afterEach(() => {
    vi.useRealTimers();
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  it('shows an external change in a clean buffer, keeping the view, with no save, no dirty mark and no pin', async () => {
    const { onDirtyChange, onSaved } = await renderFile();
    // The load carries no condition; the check right after it asks about the version it read.
    expect(fetchMock.mock.calls[0]).toEqual([`/file?path=${encodeURIComponent(FILE)}`]);
    expect(polls().map((c) => headersOf(c[1])['if-none-match'])).toEqual(['"e1"']);
    expect(model.setValue).not.toHaveBeenCalled();

    disk = { text: 'v2, written by an agent', etag: '"e2"' };
    await tick(2000);
    expect(model.setValue).toHaveBeenCalledTimes(1);
    expect(model.setValue).toHaveBeenCalledWith('v2, written by an agent');
    expect(value).toBe('v2, written by an agent');
    // The view is read before the text is replaced and put back after it.
    const [saved] = fakeEditor.saveViewState.mock.invocationCallOrder;
    const [replaced] = model.setValue.mock.invocationCallOrder;
    const [restored] = fakeEditor.restoreViewState.mock.invocationCallOrder;
    expect(saved).toBeLessThan(replaced as number);
    expect(replaced).toBeLessThan(restored as number);
    expect(fakeEditor.restoreViewState).toHaveBeenCalledWith({ cursor: 'kept' });
    // Not an edit: still saved, never marked dirty, nothing written, no pin.
    expect(screen.getByText('saved')).toBeTruthy();
    expect(onDirtyChange).not.toHaveBeenCalledWith(FILE, true);
    expect(onSaved).not.toHaveBeenCalled();
    await tick(10_000);
    expect(puts).toEqual([]);
    // The next check is about the new version, and an unchanged file reloads nothing again.
    expect(headersOf(polls().at(-1)?.[1])['if-none-match']).toBe('"e2"');
    expect(model.setValue).toHaveBeenCalledTimes(1);
  });

  it('touches nothing when the version changed but the text did not', async () => {
    await renderFile();
    disk = { text: 'v1', etag: '"e2"' };
    await tick(2000);
    expect(model.setValue).not.toHaveBeenCalled();
    expect(fakeEditor.restoreViewState).not.toHaveBeenCalled();
    await tick(2000);
    expect(headersOf(polls().at(-1)?.[1])['if-none-match']).toBe('"e2"');
  });

  it('never replaces a dirty buffer: the change is a conflict, and no autosave goes out', async () => {
    const { onConflict, onSaved } = await renderFile();
    await tick(500);
    simulateEdit('my edit');
    disk = { text: 'their edit', etag: '"e2"' };
    await tick(1500); // the check fires; the autosave has not
    expect(model.setValue).not.toHaveBeenCalled();
    expect(value).toBe('my edit');
    expect(raised(onConflict)).toHaveLength(1);
    expect(raised(onConflict)[0]).toEqual({
      reload: expect.any(Function),
      overwrite: expect.any(Function),
      pending: false,
    });
    await tick(20_000);
    expect(puts).toEqual([]);
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByText('unsaved')).toBeTruthy();
  });

  it('a save refused with 412 is a conflict, and neither Ctrl+S nor autosave retries it', async () => {
    const { onConflict, onSaved } = await renderFile();
    simulateEdit('my edit');
    disk = { text: 'their edit', etag: '"e2"' };
    ctrlS();
    await waitFor(() => expect(raised(onConflict)).toHaveLength(1));
    expect(puts).toEqual([{ body: 'my edit', ifMatch: '"e1"' }]);
    expect(onSaved).not.toHaveBeenCalled();
    ctrlS();
    await tick(20_000);
    expect(puts).toHaveLength(1);
    expect(value).toBe('my edit');
    expect(screen.getByText('unsaved')).toBeTruthy();
  });

  it('Overwrite saves the buffer over the file, held to the newest version it learned', async () => {
    const { onConflict, onSaved } = await renderFile();
    simulateEdit('my edit');
    disk = { text: 'their edit', etag: '"e2"' };
    ctrlS();
    await waitFor(() => expect(raised(onConflict)).toHaveLength(1));
    // The file moves again while the choice is open: the 412 told the version, a check tells this one.
    disk = { text: 'their edit, again', etag: '"e3"' };
    await tick(2000);
    raised(onConflict)[0]?.overwrite();
    await waitFor(() => expect(onConflict).toHaveBeenLastCalledWith(null));
    expect(puts.at(-1)).toEqual({ body: 'my edit', ifMatch: '"e3"' });
    expect(disk.text).toBe('my edit');
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(screen.getByText('saved')).toBeTruthy();
  });

  it('Overwrite chosen at once holds to the version the refusal named', async () => {
    const { onConflict } = await renderFile();
    simulateEdit('my edit');
    disk = { text: 'their edit', etag: '"e2"' };
    ctrlS();
    await waitFor(() => expect(raised(onConflict)).toHaveLength(1));
    // No check has run since: the only place the pane can have learned "e2" is the 412 itself.
    expect(polls()).toHaveLength(1);
    raised(onConflict)[0]?.overwrite();
    await waitFor(() => expect(onConflict).toHaveBeenLastCalledWith(null));
    expect(puts.map((p) => p.ifMatch)).toEqual(['"e1"', '"e2"']);
    expect(disk.text).toBe('my edit');
  });

  it('Reload throws the edit away and shows the file as it is on disk', async () => {
    const { onConflict, onDirtyChange } = await renderFile();
    simulateEdit('my edit');
    disk = { text: 'their edit', etag: '"e2"' };
    ctrlS();
    await waitFor(() => expect(raised(onConflict)).toHaveLength(1));
    raised(onConflict)[0]?.reload();
    await waitFor(() => expect(onConflict).toHaveBeenLastCalledWith(null));
    expect(model.setValue).toHaveBeenCalledTimes(1);
    expect(model.setValue).toHaveBeenCalledWith('their edit');
    expect(screen.getByText('saved')).toBeTruthy();
    expect(onDirtyChange).toHaveBeenLastCalledWith(FILE, false);
    // The reload asked for the file whole, not for a 304.
    expect(headersOf(fetchMock.mock.calls.at(-1)?.[1])['if-none-match']).toBeUndefined();
    // And the next save is held to the version it read.
    simulateEdit('after');
    ctrlS();
    await waitFor(() => expect(puts.at(-1)).toEqual({ body: 'after', ifMatch: '"e2"' }));
  });

  it('a conflict ends by itself when the buffer is back to what was saved, and shows the file', async () => {
    const { onConflict } = await renderFile();
    await tick(500);
    simulateEdit('my edit');
    disk = { text: 'their edit', etag: '"e2"' };
    await tick(1500);
    expect(raised(onConflict)).toHaveLength(1);
    // The person undoes the edit: the buffer is the saved one again.
    version = 1;
    contentListeners.forEach((cb) => cb());
    await tick(2000);
    expect(model.setValue).toHaveBeenCalledTimes(1);
    expect(model.setValue).toHaveBeenCalledWith('their edit');
    expect(onConflict).toHaveBeenLastCalledWith(null);
  });

  /** Edit, have the save refused (the file moved on to "e2"), and return the conflict raised. */
  const inConflict = async () => {
    const mounted = await renderFile();
    simulateEdit('my edit');
    disk = { text: 'their edit', etag: '"e2"' };
    ctrlS();
    await waitFor(() => expect(raised(mounted.onConflict)).toHaveLength(1));
    const first = raised(mounted.onConflict)[0];
    if (!first) throw new Error('no conflict');
    return { ...mounted, first };
  };
  const last = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.at(-1)?.[0] as unknown;

  it('Reload keeps an edit typed while it read the file, and the conflict with it', async () => {
    const { onConflict, first } = await inConflict();
    hold = 'reload';
    act(() => first.reload());
    expect(last(onConflict)).toMatchObject({ pending: true });
    await waitFor(() => expect(held).toHaveLength(1));
    simulateEdit('my edit, and more');
    await act(async () => held[0]?.(undefined));
    // What Reload was asked to throw away is not what is on screen now.
    expect(model.setValue).not.toHaveBeenCalled();
    expect(value).toBe('my edit, and more');
    expect(last(onConflict)).toMatchObject({ pending: false });
    expect(puts).toHaveLength(1);
  });

  it('Overwrite does nothing while a Reload is out, and the Reload lands', async () => {
    const { onConflict, first } = await inConflict();
    hold = 'reload';
    act(() => first.reload());
    await waitFor(() => expect(held).toHaveLength(1));
    // A double click, or a conflict object the header still held.
    act(() => first.overwrite());
    act(() => first.reload());
    await tick(0);
    expect(puts).toHaveLength(1);
    expect(held).toHaveLength(1);
    hold = null;
    await act(async () => held[0]?.(undefined));
    await waitFor(() => expect(onConflict).toHaveBeenLastCalledWith(null));
    expect(value).toBe('their edit');
    expect(disk.text).toBe('their edit');
  });

  it('Reload does nothing while an Overwrite is out, and the Overwrite lands', async () => {
    const { onConflict, onSaved, first } = await inConflict();
    hold = 'put';
    act(() => first.overwrite());
    expect(last(onConflict)).toMatchObject({ pending: true });
    await waitFor(() => expect(puts).toHaveLength(2));
    const reads = fetchMock.mock.calls.length;
    act(() => first.reload());
    act(() => first.overwrite());
    await tick(0);
    expect(fetchMock.mock.calls.length).toBe(reads);
    expect(puts).toHaveLength(2);
    hold = null;
    await act(async () => held[0]?.(undefined));
    await waitFor(() => expect(onConflict).toHaveBeenLastCalledWith(null));
    expect(model.setValue).not.toHaveBeenCalled();
    expect(disk.text).toBe('my edit');
    expect(onSaved).toHaveBeenCalledTimes(1);
  });

  it('an Overwrite refused again keeps the conflict, with both actions back', async () => {
    const { onConflict, first } = await inConflict();
    disk = { text: 'their edit, again', etag: '"e3"' };
    act(() => first.overwrite());
    await waitFor(() => expect(puts).toHaveLength(2));
    await waitFor(() => expect(last(onConflict)).toMatchObject({ pending: false }));
    expect(puts[1]?.ifMatch).toBe('"e2"');
    // The refusal named "e3": the next Overwrite is held to it.
    act(() => first.overwrite());
    await waitFor(() => expect(onConflict).toHaveBeenLastCalledWith(null));
    expect(puts.map((p) => p.ifMatch)).toEqual(['"e1"', '"e2"', '"e3"']);
  });

  it('a save whose answer cannot be read keeps the old version, checks at once and adopts its own write', async () => {
    const { onConflict, onSaved } = await renderFile();
    putVersion = 'none';
    hold = 'poll';
    simulateEdit('mine');
    ctrlS();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    // The check goes out at once, about the version this pane still knows.
    await waitFor(() => expect(held).toHaveLength(1));
    expect(headersOf(polls().at(-1)?.[1])['if-none-match']).toBe('"e1"');
    // The person types on while the check is out: that save waits for it.
    simulateEdit('mine, and more');
    ctrlS();
    await tick(500);
    expect(puts).toHaveLength(1);
    hold = null;
    putVersion = 'body';
    await act(async () => held[0]?.(undefined));
    // The file holds what the save wrote: its version is this pane's own, taken quietly, and the
    // save that waited goes out held to it.
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toEqual({ body: 'mine, and more', ifMatch: '"s1"' });
    expect(raised(onConflict)).toHaveLength(0);
    expect(model.setValue).not.toHaveBeenCalled();
  });

  // Whatever the check answers, the save that waited goes out: held to the old version, the server
  // decides (a 412 at worst, which is a conflict on screen), and nothing is held for ever in silence.
  it.each([
    ['a 404', () => answer({ error: 'not found' }, 404)],
    ['a 200 with no version', () => answer({ text: 'mine', path: FILE, size: 4 })],
  ])('a save of unknown version is released by %s, held to the old one', async (_, reply) => {
    const { onSaved } = await renderFile();
    putVersion = 'none';
    pollReply = reply;
    simulateEdit('mine');
    ctrlS();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(polls()).toHaveLength(2));
    await tick(0);
    pollReply = null;
    putVersion = 'body';
    simulateEdit('mine, again');
    ctrlS();
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]?.ifMatch).toBe('"e1"');
  });

  // Hidden, no check runs on a timer and none goes out for a save that is over: the next
  // save asks itself, and one that could not be sent keeps that save waiting for the save after it.
  it('a hidden pane asks only when a save needs it, and a check that could not be sent keeps the save waiting', async () => {
    const { onConflict, onSaved } = await renderFile({ watching: false }, { watched: false });
    putVersion = 'none';
    simulateEdit('mine');
    ctrlS();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    await tick(10_000);
    expect(polls()).toHaveLength(0);
    putVersion = 'body';
    pollReply = () => {
      throw new TypeError('Failed to fetch');
    };
    simulateEdit('mine, again');
    ctrlS();
    await waitFor(() => expect(polls()).toHaveLength(1));
    await tick(0);
    expect(puts).toHaveLength(1);
    pollReply = null;
    ctrlS();
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(polls()).toHaveLength(2);
    expect(puts[1]).toEqual({ body: 'mine, again', ifMatch: '"s1"' });
    expect(raised(onConflict)).toHaveLength(0);
  });

  it('takes the version from a strong ETag header when the body cannot be read, never a weak one', async () => {
    const { onSaved } = await renderFile();
    putVersion = 'header';
    simulateEdit('mine');
    ctrlS();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    await tick(0);
    // Known from the header: nothing to reconcile.
    expect(polls()).toHaveLength(1);
    putVersion = 'weak-header';
    simulateEdit('mine, again');
    ctrlS();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
    expect(puts[1]?.ifMatch).toBe('"s1"');
    // A weak tag would never match an If-Match: the pane asks instead.
    await waitFor(() => expect(polls()).toHaveLength(2));
    expect(headersOf(polls().at(-1)?.[1])['if-none-match']).toBe('"s1"');
    simulateEdit('mine, once more');
    ctrlS();
    await waitFor(() => expect(puts).toHaveLength(3));
    expect(puts[2]?.ifMatch).toBe('"s2"');
  });

  it.each([
    ['saved', 200],
    ['refused', 412],
  ] as const)('a save %s after the pane moved files reaches nothing', async (_, status) => {
    const { view, onConflict, onSaved, onDirtyChange } = await renderFile();
    hold = 'put';
    simulateEdit('my edit');
    if (status === 412) disk = { text: 'their edit', etag: '"e2"' };
    ctrlS();
    await waitFor(() => expect(puts).toHaveLength(1));
    // An edit made while that save is out, which it would send after it.
    simulateEdit('my edit, and more');
    ctrlS();
    const OTHER = '/home/u/notes/other.md';
    view.rerender(
      <EditorPane
        tabId={OTHER}
        filePath={OTHER}
        active
        watching
        fileEtags
        onDirtyChange={onDirtyChange}
        onSaved={onSaved}
        onConflict={onConflict}
      />,
    );
    await waitFor(() => expect(fakeMonaco.editor.create).toHaveBeenCalledTimes(2));
    onDirtyChange.mockClear();
    hold = null;
    await act(async () => held[0]?.(undefined));
    await tick(5000);
    expect(raised(onConflict)).toHaveLength(0);
    expect(onSaved).not.toHaveBeenCalled();
    expect(onDirtyChange).not.toHaveBeenCalledWith(FILE, expect.anything());
    expect(puts).toHaveLength(1);
  });

  it('its own save never reloads: the answer names the file it made', async () => {
    const { onSaved } = await renderFile();
    simulateEdit('mine');
    ctrlS();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(puts).toEqual([{ body: 'mine', ifMatch: '"e1"' }]);
    await tick(2000);
    expect(headersOf(polls().at(-1)?.[1])['if-none-match']).toBe('"s1"');
    expect(model.setValue).not.toHaveBeenCalled();
    expect(screen.getByText('saved')).toBeTruthy();
  });

  it('asks nothing while the pane is hidden, and asks at once when it is shown', async () => {
    const { view } = await renderFile({ watching: false }, { watched: false });
    await tick(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the load
    view.rerender(
      <EditorPane tabId={FILE} filePath={FILE} active watching fileEtags onDirtyChange={vi.fn()} />,
    );
    await waitFor(() => expect(polls()).toHaveLength(1));
  });

  it('asks nothing while the document is hidden, and asks at once when it is visible again', async () => {
    await renderFile();
    visibility = 'hidden';
    const before = fetchMock.mock.calls.length;
    await tick(30_000);
    expect(fetchMock.mock.calls.length).toBe(before);
    visibility = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(before + 1));
  });

  it('drops a check answer that was sent before an edit began', async () => {
    const { onConflict } = await renderFile();
    hold = 'poll';
    await tick(2000); // a check is sent and waits
    expect(held).toHaveLength(1);
    simulateEdit('my edit');
    disk = { text: 'their edit', etag: '"e2"' };
    await act(async () => held[0]?.(whole()));
    expect(model.setValue).not.toHaveBeenCalled();
    expect(raised(onConflict)).toHaveLength(0);
    expect(value).toBe('my edit');
  });

  it('drops a check answer that was sent before the pane was hidden and shown again', async () => {
    const { view, onDirtyChange, onSaved, onConflict } = await renderFile();
    const at = (shown: boolean) => (
      <EditorPane
        tabId={FILE}
        filePath={FILE}
        active
        watching={shown}
        fileEtags
        onDirtyChange={onDirtyChange}
        onSaved={onSaved}
        onConflict={onConflict}
      />
    );
    hold = 'poll';
    disk = { text: 'v2', etag: '"e2"' };
    await tick(2000); // a check is sent and waits, with "v2" as its answer
    expect(held).toHaveLength(1);
    view.rerender(at(false));
    disk = { text: 'v3', etag: '"e3"' };
    view.rerender(at(true));
    await waitFor(() => expect(held).toHaveLength(2));
    // The first answer belongs to a run that is over.
    await act(async () => held[0]?.(undefined));
    expect(model.setValue).not.toHaveBeenCalled();
    await act(async () => held[1]?.(undefined));
    expect(model.setValue).toHaveBeenCalledTimes(1);
    expect(value).toBe('v3');
  });

  it('drops a check answer that arrives while a save is in flight', async () => {
    const { onConflict, onSaved } = await renderFile();
    hold = 'put';
    simulateEdit('my edit');
    ctrlS();
    await waitFor(() => expect(puts).toHaveLength(1));
    hold = 'poll';
    await tick(2000);
    expect(held).toHaveLength(2); // the PUT and the check
    // The file already holds the write the PUT is making, so the check sees a new version.
    expect(disk.etag).toBe('"s1"');
    await act(async () => held[1]?.(whole()));
    expect(raised(onConflict)).toHaveLength(0);
    expect(model.setValue).not.toHaveBeenCalled();
    hold = null;
    await act(async () => held[0]?.(undefined));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(raised(onConflict)).toHaveLength(0);
  });

  it('a failed check changes nothing on screen and does not enter the error state', async () => {
    const { onConflict } = await renderFile();
    fetchMock.mockImplementation(async () => answer({ error: 'not found' }, 404));
    await tick(2000);
    fetchMock.mockImplementation(async () => answer({ error: 'binary file' }, 415));
    await tick(2000);
    fetchMock.mockImplementation(async () => {
      throw new Error('offline');
    });
    await tick(4000);
    expect(screen.getByText('saved')).toBeTruthy();
    expect(screen.queryByText('failed to load')).toBeNull();
    expect(raised(onConflict)).toHaveLength(0);
    expect(model.setValue).not.toHaveBeenCalled();
    // It asks again afterwards, and a good answer is still taken.
    serve();
    disk = { text: 'back', etag: '"e9"' };
    await tick(10_000);
    expect(model.setValue).toHaveBeenCalledTimes(1);
    expect(model.setValue).toHaveBeenCalledWith('back');
  });

  it('a server with no versions is not polled, and a save carries no If-Match', async () => {
    fetchMock.mockImplementation(
      async (_url: string, init?: { method?: string; body?: string; headers?: unknown }) =>
        init?.method === 'PUT'
          ? (puts.push({ body: init.body ?? '', ifMatch: headersOf(init)['if-match'] }),
            answer({ ok: true }))
          : answer({ text: 'plain', path: FILE, size: 5 }),
    );
    await renderFile({ fileEtags: false }, { watched: false });
    await tick(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    simulateEdit('mine');
    ctrlS();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.ifMatch).toBeUndefined();
  });

  // LR3-01: a server with versions that names none for this load leaves nothing to hold a save to, so
  // no buffer opens: one that did would autosave over whatever another program wrote since.
  it.each([
    ['no tag', {}, {}],
    ['a weak tag in the body', { etag: 'W/"e1"' }, {}],
    ['a weak tag', {}, { etag: 'W/"e1"' }],
    ['a list', {}, { etag: '"e1", "e2"' }],
    ['a wildcard', {}, { etag: '*' }],
  ])(
    'a load that names %s, from a server with versions, opens no buffer and says why',
    async (_, named, header) => {
      fetchMock.mockImplementation(
        async (_url: string, init?: { method?: string; body?: string }) =>
          init?.method === 'PUT'
            ? (puts.push({ body: init.body ?? '', ifMatch: undefined }), answer({ ok: true }))
            : answer({ text: 'v1', path: FILE, size: 2, ...named }, 200, header),
      );
      render(
        <EditorPane
          tabId={FILE}
          filePath={FILE}
          active
          watching
          fileEtags
          onDirtyChange={vi.fn()}
        />,
      );
      expect((await screen.findByTestId('editor-load-error')).textContent).toBe(
        'the server sent no file version; reopen the tab',
      );
      expect(fakeMonaco.editor.create).not.toHaveBeenCalled();
      ctrlS();
      await tick(30_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(puts).toHaveLength(0);
    },
  );

  it('without the capability nothing is watched or conditional, even if a body names a version', async () => {
    await renderFile({ fileEtags: false }, { watched: false });
    await tick(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    simulateEdit('mine');
    ctrlS();
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.ifMatch).toBeUndefined();
  });

  // LR2-05: a check is a request of its run: the run's signal rides on the fetch and is aborted with it.
  it('a check carries the signal of its run, aborted when the pane is hidden', async () => {
    const { view } = await renderFile();
    hold = 'poll';
    await tick(2000);
    expect(held).toHaveLength(1);
    const signal = (polls().at(-1)?.[1] as { signal?: AbortSignal } | undefined)?.signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    view.rerender(
      <EditorPane
        tabId={FILE}
        filePath={FILE}
        active
        watching={false}
        fileEtags
        onDirtyChange={vi.fn()}
      />,
    );
    expect(signal?.aborted).toBe(true);
  });

  // LR2-02: every answer that becomes the version is read the same way: the body's, else ONE strong
  // tag in the header.
  it('takes the version of a load, a check and a Reload from a strong ETag header when the body names none', async () => {
    fetchMock.mockImplementationOnce(async () =>
      answer({ text: 'v1', path: FILE, size: 2 }, 200, { etag: '"e1"' }),
    );
    const { onConflict } = await renderFile();
    expect(polls().map((c) => headersOf(c[1])['if-none-match'])).toEqual(['"e1"']);
    pollReply = () => answer({ text: 'v2', path: FILE, size: 2 }, 200, { etag: '"e2"' });
    await tick(2000);
    expect(value).toBe('v2');
    pollReply = null;
    disk = { text: 'v2', etag: '"e2"' };
    await tick(2000);
    expect(headersOf(polls().at(-1)?.[1])['if-none-match']).toBe('"e2"');
    simulateEdit('my edit');
    disk = { text: 'their edit', etag: '"e3"' };
    ctrlS();
    await waitFor(() => expect(raised(onConflict)).toHaveLength(1));
    getReply = () => answer({ text: 'their edit', path: FILE, size: 10 }, 200, { etag: '"e3"' });
    act(() => raised(onConflict)[0]?.reload());
    await waitFor(() => expect(onConflict).toHaveBeenLastCalledWith(null));
    expect(value).toBe('their edit');
    getReply = null;
    simulateEdit('after');
    ctrlS();
    await waitFor(() => expect(puts.at(-1)).toEqual({ body: 'after', ifMatch: '"e3"' }));
  });

  it.each([
    ['a weak tag', 'W/"e9"'],
    ['a list', '"e9", "e8"'],
    ['a wildcard', '*'],
    ['no tag', null],
  ])(
    'a Reload whose answer names %s keeps the buffer, the conflict and the version it had',
    async (_, header) => {
      const onSaveError = vi.fn();
      const { onConflict } = await renderFile({ onSaveError });
      simulateEdit('my edit');
      disk = { text: 'their edit', etag: '"e2"' };
      ctrlS();
      await waitFor(() => expect(raised(onConflict)).toHaveLength(1));
      getReply = () =>
        answer(
          { text: 'their edit', path: FILE, size: 10 },
          200,
          header === null ? {} : { etag: header },
        );
      act(() => raised(onConflict)[0]?.reload());
      await waitFor(() => expect(last(onConflict)).toMatchObject({ pending: false }));
      expect(value).toBe('my edit');
      expect(model.setValue).not.toHaveBeenCalled();
      expect(onSaveError).toHaveBeenLastCalledWith('could not reload the file');
      getReply = null;
      // Still held to the version the refusal named.
      act(() => raised(onConflict).at(-1)?.overwrite());
      await waitFor(() => expect(onConflict).toHaveBeenLastCalledWith(null));
      expect(puts.map((p) => p.ifMatch)).toEqual(['"e1"', '"e2"']);
    },
  );

  it.each(['list-header', 'star-header'] as const)(
    'a save whose answer names no single strong version (%s) keeps the old one and asks',
    async (kind) => {
      const { onSaved } = await renderFile();
      putVersion = kind;
      simulateEdit('mine');
      ctrlS();
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(polls()).toHaveLength(2));
      expect(headersOf(polls().at(-1)?.[1])['if-none-match']).toBe('"e1"');
      putVersion = 'body';
      simulateEdit('mine, again');
      ctrlS();
      await waitFor(() => expect(puts).toHaveLength(2));
      // The check found the file holding this save's text: its version is the pane's own.
      expect(puts[1]?.ifMatch).toBe('"s1"');
    },
  );

  // A destination that vanished or stopped resolving is refused with no version to name.
  it('a 412 that names no version keeps the conflict held to the version the pane had', async () => {
    const { onConflict } = await renderFile();
    const served = fetchMock.getMockImplementation();
    fetchMock.mockImplementationOnce(async (url: string, init?: { method?: string }) =>
      init?.method === 'PUT' ? answer({ error: 'file changed on disk' }, 412) : served?.(url, init),
    );
    simulateEdit('my edit');
    ctrlS();
    await waitFor(() => expect(raised(onConflict)).toHaveLength(1));
    act(() => raised(onConflict)[0]?.overwrite());
    await waitFor(() => expect(onConflict).toHaveBeenLastCalledWith(null));
    expect(puts).toEqual([{ body: 'my edit', ifMatch: '"e1"' }]);
  });

  // LR2-04: an edit typed while an Overwrite is out.
  it('an edit typed while an Overwrite is out is saved after it lands, held to the version it made', async () => {
    const { onConflict, first } = await inConflict();
    hold = 'put';
    act(() => first.overwrite());
    await waitFor(() => expect(puts).toHaveLength(2));
    simulateEdit('my edit, and more');
    await tick(2500); // the autosave comes due while the Overwrite is out
    expect(puts).toHaveLength(2);
    hold = null;
    await act(async () => held[0]?.(undefined));
    await waitFor(() => expect(onConflict).toHaveBeenLastCalledWith(null));
    await waitFor(() => expect(puts).toHaveLength(3));
    expect(puts[2]).toEqual({ body: 'my edit, and more', ifMatch: '"s1"' });
    expect(disk.text).toBe('my edit, and more');
  });

  it.each([
    ['refused again', () => undefined],
    ['lost on the network', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])(
    'an Overwrite %s keeps autosave stopped for an edit typed while it was out',
    async (_, end) => {
      const { onConflict, first } = await inConflict();
      disk = { text: 'their edit, again', etag: '"e3"' };
      hold = 'put';
      act(() => first.overwrite());
      await waitFor(() => expect(puts).toHaveLength(2));
      simulateEdit('my edit, and more');
      await tick(2500);
      hold = null;
      await act(async () => held[0]?.(end()));
      await waitFor(() => expect(last(onConflict)).toMatchObject({ pending: false }));
      await tick(20_000);
      expect(puts).toHaveLength(2);
      expect(value).toBe('my edit, and more');
    },
  );

  // LR2-13: the header's error belongs to the conflict it was reported in.
  it('clears an error a Reload reported once the conflict ends through a check', async () => {
    const onSaveError = vi.fn();
    const { onConflict } = await renderFile({ onSaveError });
    await tick(500);
    simulateEdit('my edit');
    disk = { text: 'their edit', etag: '"e2"' };
    ctrlS();
    await waitFor(() => expect(raised(onConflict)).toHaveLength(1));
    getReply = () => answer({ error: 'server fault' }, 500);
    act(() => raised(onConflict)[0]?.reload());
    await waitFor(() => expect(onSaveError).toHaveBeenLastCalledWith('server fault'));
    getReply = null;
    // The person undoes the edit: the next check shows the file and ends the conflict.
    version = 1;
    contentListeners.forEach((cb) => cb());
    await tick(2000);
    expect(onConflict).toHaveBeenLastCalledWith(null);
    expect(value).toBe('their edit');
    expect(onSaveError).toHaveBeenLastCalledWith(null);
  });

  // LR3-04: a Reload's failure belongs to the conflict it was chosen in, as its success does.
  it.each([
    ['refused', () => answer({ error: 'server fault' }, 500)],
    ['lost on the network', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('a Reload %s after a check ended its conflict publishes nothing', async (_, end) => {
    const onSaveError = vi.fn();
    const { onConflict } = await renderFile({ onSaveError });
    await tick(500);
    simulateEdit('my edit');
    disk = { text: 'their edit', etag: '"e2"' };
    ctrlS();
    await waitFor(() => expect(raised(onConflict)).toHaveLength(1));
    hold = 'reload';
    act(() => raised(onConflict)[0]?.reload());
    await waitFor(() => expect(held).toHaveLength(1));
    hold = null;
    // The person undoes the edit while the Reload is out: the next check shows the file and ends the conflict.
    version = 1;
    contentListeners.forEach((cb) => cb());
    await tick(2000);
    expect(onConflict).toHaveBeenLastCalledWith(null);
    expect(value).toBe('their edit');
    const errors = onSaveError.mock.calls.length;
    const conflicts = onConflict.mock.calls.length;
    await act(async () => held[0]?.(end()));
    await tick(0);
    expect(onSaveError.mock.calls.length).toBe(errors);
    expect(onSaveError).toHaveBeenLastCalledWith(null);
    expect(onConflict.mock.calls.length).toBe(conflicts);
  });

  it('says so when an Overwrite is lost on the network, and gives both actions back', async () => {
    const onSaveError = vi.fn();
    const { onConflict } = await renderFile({ onSaveError });
    simulateEdit('my edit');
    disk = { text: 'their edit', etag: '"e2"' };
    ctrlS();
    await waitFor(() => expect(raised(onConflict)).toHaveLength(1));
    hold = 'put';
    act(() => raised(onConflict)[0]?.overwrite());
    await waitFor(() => expect(puts).toHaveLength(2));
    hold = null;
    await act(async () => held[0]?.(Promise.reject(new TypeError('Failed to fetch'))));
    await waitFor(() =>
      expect(onSaveError).toHaveBeenLastCalledWith('could not overwrite the file'),
    );
    expect(last(onConflict)).toMatchObject({ pending: false });
  });

  // LR2-06: the watch and a save of unknown version share one check.
  it('a save of unknown version waits for the check that is out, then asks once, never beside it', async () => {
    const { onSaved } = await renderFile();
    hold = 'poll';
    await tick(2000);
    expect(held).toHaveLength(1); // a check of the watch, sent before the save
    putVersion = 'none';
    simulateEdit('mine');
    ctrlS();
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    window.dispatchEvent(new Event('focus'));
    await tick(0);
    expect(polls()).toHaveLength(2);
    hold = null;
    putVersion = 'body';
    await act(async () => held[0]?.(undefined));
    // That check was sent before the save ended and cannot say what it wrote: one more is asked.
    await waitFor(() => expect(polls()).toHaveLength(3));
    expect(headersOf(polls().at(-1)?.[1])['if-none-match']).toBe('"e1"');
    await tick(0);
    simulateEdit('mine, again');
    ctrlS();
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]?.ifMatch).toBe('"s1"');
    expect(model.setValue).not.toHaveBeenCalled();
  });

  // The hide flush runs before the watch hears the hide: it joins the watch's check, which the hide then
  // aborts, and its own check goes out after it, hidden as the window is.
  it('a flush on hide that needs the version asks again once the watch aborts its check', async () => {
    await renderFile();
    hold = 'poll';
    await tick(2000);
    expect(held).toHaveLength(1);
    putVersion = 'none';
    simulateEdit('mine');
    ctrlS();
    await waitFor(() => expect(puts).toHaveLength(1));
    hold = null;
    putVersion = 'body';
    simulateEdit('mine, and more');
    visibility = 'hidden';
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]).toEqual({ body: 'mine, and more', ifMatch: '"s1"' });
  });

  it('a note (no file path) is out of scope: never polled, saved as before', async () => {
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      text: async () => 'stored note',
    }));
    render(<EditorPane tabId="6" active watching fileEtags onDirtyChange={vi.fn()} />);
    await screen.findByText('saved');
    await tick(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
