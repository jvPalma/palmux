// Editor pane wiring against a mocked monaco loader: content loads from
// /pane-file, edits flip the dirty indicator (and notify the tab strip), and
// Ctrl+S PUTs the buffer back and clears it. The real Monaco is exercised in
// e2e — here we verify OUR contract around it.
//
// The `filePath` source (the file browser's Edit mode) is the same editor over
// /file?path=, and its own describe block covers the three things that differ:
// the URL, the JSON envelope, and a save the server can REFUSE.

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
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
let version = 1;
let contentListeners: (() => void)[] = [];
const model = {
  getAlternativeVersionId: () => version,
  getValue: () => value,
  onDidChangeContent: (cb: () => void) => contentListeners.push(cb),
};
// `updateOptions` is real Monaco API — the pane re-applies the width-dependent
// options through it when a pane crosses the narrow threshold, so the fake needs
// it or the whole setup effect throws before any of it is wired.
const fakeEditor = {
  getModel: () => model,
  dispose: vi.fn(),
  addCommand: vi.fn(),
  updateOptions: vi.fn(),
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
  editor: { create: vi.fn(() => fakeEditor) },
  KeyMod: { CtrlCmd: 2048 },
  KeyCode: { KeyS: 49 },
};
vi.mock('./monaco-loader', () => ({ getMonaco: () => fakeMonaco }));

const simulateEdit = (next: string) => {
  value = next;
  version += 1;
  contentListeners.forEach((cb) => cb());
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  value = '';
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
    render(<EditorPane tabId={FILE} filePath={FILE} active onDirtyChange={vi.fn()} />);
    await screen.findByText('saved');
    expect(fakeEditor.setPosition).toHaveBeenCalledWith({ lineNumber: 3, column: 2 });
    expect(fakeEditor.revealPositionInCenter).toHaveBeenCalledWith({ lineNumber: 3, column: 2 });
    expect(hasGoto(FILE)).toBe(false);

    // An editor already open moves when asked again; no column means the line's start.
    requestGoto(FILE, { line: 1 });
    expect(fakeEditor.setPosition).toHaveBeenLastCalledWith({ lineNumber: 1, column: 1 });
    // Another file's request is left for that file.
    requestGoto('/other.ts', { line: 9 });
    expect(fakeEditor.setPosition).toHaveBeenCalledTimes(2);
    expect(hasGoto('/other.ts')).toBe(true);
  });

  it('a hidden editor moves its cursor and scrolls once it is laid out', async () => {
    serveFile('a\nb');
    layoutHeight = 0;
    requestGoto(FILE, { line: 2 });
    render(<EditorPane tabId={FILE} filePath={FILE} active onDirtyChange={vi.fn()} />);
    await screen.findByText('saved');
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
    fetchMock.mockImplementation(async () => ({ ok: false, status, json: async () => ({ error }) }));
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
