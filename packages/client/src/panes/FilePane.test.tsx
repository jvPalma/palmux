// FilePane branches: markdown files get a Read/Edit toggle, everything else
// edits, images, PDFs, audio and video render in a viewer with no editor at all
// — the tab that used to open a PNG as binary garbage in Monaco — and a file the
// editor cannot take gets one honest panel with a literal Download.
//
// The child panes are mocked: their own wiring is tested in EditorPane.test,
// MarkdownPane.test and PdfView.test; this file verifies FilePane's branching around them.

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FilePane } from './FilePane';
import { htmlWrapper } from './html-preview';
import { hasGoto, requestGoto, resetEditorGoto } from './editor-goto';

const download = vi.hoisted(() => vi.fn<(path: string) => Promise<string | null>>());
vi.mock('../terminal/download', () => ({ downloadLiteral: download }));

const pdfMounts = vi.hoisted(() => vi.fn<(path: string) => void>());
vi.mock('./PdfView', () => ({
  PdfView: ({
    path,
    onError,
    onDownload,
    version,
  }: {
    path: string;
    onError: (f: 'not-found' | 'password' | 'failed') => void;
    onDownload?: () => void;
    version?: string | null;
  }) => {
    pdfMounts(path);
    return (
      <div data-testid="mock-pdf" data-path={path} data-version={version ?? ''}>
        <button data-testid="mock-pdf-fail" onClick={() => onError('not-found')} />
        <button data-testid="mock-pdf-password" onClick={() => onError('password')} />
        <button data-testid="mock-pdf-download" onClick={() => onDownload?.()} />
      </div>
    );
  },
}));
// What the editor would hand the header when the file changed under an edit.
const conflict = vi.hoisted(() => ({ reload: vi.fn(), overwrite: vi.fn(), pending: false }));
// The buffer it hands over once it holds the text, and the formatted view that takes it.
const buffer = vi.hoisted(() => ({ model: () => null, land: () => true }));
const formatted = vi.hoisted(() => ({ loads: 0, fails: false }));
vi.mock('./RichMarkdownEditor', () => {
  formatted.loads += 1;
  return {
    RichMarkdownEditor: ({
      api,
      path,
      visible,
      focused,
      onKeeps,
    }: {
      api: unknown;
      path: string;
      visible: boolean;
      focused: boolean;
      onKeeps: (keeps: boolean) => void;
    }) => {
      if (formatted.fails) throw new Error('the view broke');
      return (
        <div
          data-testid="mock-rich"
          data-path={path}
          data-visible={String(visible)}
          data-focused={String(focused)}
          data-given={String(api === buffer)}
        >
          <button data-testid="mock-keeps" onClick={() => onKeeps(true)} />
          <button data-testid="mock-refuses" onClick={() => onKeeps(false)} />
        </div>
      );
    },
  };
});
vi.mock('./EditorPane', () => ({
  EditorPane: ({
    active,
    onUnreadable,
    onConflict,
    onSaveError,
    onApi,
    watching,
    fileEtags,
    goTo,
  }: {
    active: boolean;
    onUnreadable?: (reason: string) => void;
    onConflict?: (
      c: { reload: () => void; overwrite: () => void; pending: boolean } | null,
    ) => void;
    onSaveError?: (message: string | null) => void;
    onApi?: (api: unknown) => void;
    watching?: boolean;
    fileEtags?: boolean;
    goTo?: { line: number } | null;
  }) => (
    <div
      data-testid={active ? 'mock-editor' : 'mock-editor-hidden'}
      data-line={goTo?.line ?? ''}
      data-watching={String(watching)}
      data-etags={String(fileEtags)}
    >
      <button data-testid="mock-unreadable" onClick={() => onUnreadable?.('binary file')} />
      <button data-testid="mock-conflict" onClick={() => onConflict?.(conflict)} />
      <button
        data-testid="mock-conflict-pending"
        onClick={() => onConflict?.({ ...conflict, pending: true })}
      />
      <button data-testid="mock-conflict-clear" onClick={() => onConflict?.(null)} />
      <button data-testid="mock-save-error" onClick={() => onSaveError?.('HTTP 500')} />
      <button data-testid="mock-loaded" onClick={() => onApi?.(buffer)} />
    </div>
  ),
}));
vi.mock('./MarkdownPane', () => ({
  MarkdownPane: ({
    embedded,
    visible,
    fileEtags,
  }: {
    embedded?: boolean;
    visible?: boolean;
    fileEtags?: boolean;
  }) => (
    <div
      data-testid="mock-markdown"
      data-embedded={String(embedded === true)}
      data-visible={String(visible)}
      data-etags={String(fileEtags)}
    />
  ),
}));

beforeEach(() => {
  download.mockReset();
  pdfMounts.mockReset();
  conflict.reload.mockReset();
  conflict.overwrite.mockReset();
  formatted.fails = false;
  resetEditorGoto();
});
afterEach(() => vi.unstubAllGlobals());

const renderPane = (path: string, props: Partial<Parameters<typeof FilePane>[0]> = {}) =>
  render(<FilePane path={path} mode="read" onMode={() => {}} {...props} />);

describe('image files', () => {
  it('renders an <img> pointed at /file-image, and nothing else', () => {
    renderPane('/home/user/shot.png');
    const img = screen.getByTestId('file-pane-image').querySelector('img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe('/file-image?path=%2Fhome%2Fuser%2Fshot.png');
    expect(img?.getAttribute('alt')).toBe('shot.png');
    expect(screen.queryByTestId('file-pane-mode')).toBeNull();
    expect(screen.queryByTestId('file-pane-save-state')).toBeNull();
    expect(screen.queryByTestId('mock-editor')).toBeNull();
    expect(screen.queryByTestId('mock-markdown')).toBeNull();
  });

  it('applies to every image extension', () => {
    renderPane('/tmp/diagram.svg');
    expect(screen.getByTestId('file-pane-image')).toBeTruthy();
    expect(screen.queryByTestId('mock-editor')).toBeNull();
  });

  it('keeps /file-image on a server without the file viewers', () => {
    renderPane('/home/user/shot.png', { fileViewers: false });
    expect(screen.getByTestId('file-pane-image').querySelector('img')?.getAttribute('src')).toBe(
      '/file-image?path=%2Fhome%2Fuser%2Fshot.png',
    );
  });

  it('names a failed load with the panel instead of leaving an empty box', () => {
    renderPane('/home/user/shot.png', { fileViewers: true });
    fireEvent.error(screen.getByTestId('file-pane-image').querySelector('img') as HTMLElement);
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
    expect(screen.getByTestId('file-pane-panel-reason').textContent).toBe(
      'could not show this file here',
    );
    expect(screen.getByTestId('file-pane-download')).toBeTruthy();
  });

  it('starts a new path clean after a failure', () => {
    const { rerender } = renderPane('/home/user/shot.png');
    fireEvent.error(screen.getByTestId('file-pane-image').querySelector('img') as HTMLElement);
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
    rerender(<FilePane path="/home/user/other.png" mode="read" onMode={() => {}} />);
    expect(screen.queryByTestId('file-pane-panel')).toBeNull();
    expect(screen.getByTestId('file-pane-image')).toBeTruthy();
  });
});

describe('pdf files', () => {
  it('mounts the viewer only once the tab has been shown', async () => {
    const { rerender } = renderPane('/docs/a.pdf', { fileViewers: true, shown: false });
    expect(screen.getByTestId('file-pane-pdf')).toBeTruthy();
    expect(screen.queryByTestId('mock-pdf')).toBeNull();
    expect(pdfMounts).not.toHaveBeenCalled();
    expect(screen.queryByTestId('file-pane-mode')).toBeNull();
    expect(screen.queryByTestId('mock-editor')).toBeNull();

    rerender(<FilePane path="/docs/a.pdf" mode="read" onMode={() => {}} fileViewers shown />);
    await waitFor(() =>
      expect(screen.getByTestId('mock-pdf').getAttribute('data-path')).toBe('/docs/a.pdf'),
    );

    // Hidden again, it stays: the document is kept, not reloaded on every tab switch.
    rerender(
      <FilePane path="/docs/a.pdf" mode="read" onMode={() => {}} fileViewers shown={false} />,
    );
    expect(screen.getByTestId('mock-pdf')).toBeTruthy();
  });

  it('says the server needs a restart, offers no Download and makes no request without the capability', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const path of [
      '/docs/report.pdf',
      '/docs/report[1].pdf',
      '/clips/a.mp3',
      '/clips/a.mp4',
    ]) {
      const { unmount } = renderPane(path, { fileViewers: false });
      expect(screen.getByTestId('file-pane-panel-reason').textContent).toBe(
        'this needs a newer palmux server (restart it)',
      );
      expect(screen.queryByTestId('file-pane-download')).toBeNull();
      expect(screen.getByTestId('file-pane-download-hint').textContent).toMatch(
        /Restart the palmux server/,
      );
      expect(screen.queryByTestId('mock-pdf')).toBeNull();
      unmount();
    }
    expect(download).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pdfMounts).not.toHaveBeenCalled();
  });

  it('maps a viewer failure to the panel, with a Download', async () => {
    renderPane('/docs/a.pdf', { fileViewers: true });
    fireEvent.click(await screen.findByTestId('mock-pdf-fail'));
    expect(screen.getByTestId('file-pane-panel-reason').textContent).toBe('File not found');
    expect(screen.getByTestId('file-pane-download')).toBeTruthy();
  });

  it('says why a dismissed password prompt left no document', async () => {
    renderPane('/docs/a.pdf', { fileViewers: true });
    fireEvent.click(await screen.findByTestId('mock-pdf-password'));
    expect(screen.getByTestId('file-pane-panel-reason').textContent).toBe(
      'this PDF is password protected',
    );
  });

  // A preview tab moves through files: a failure belongs to the file it was reported for, and
  // coming back to that file is a new attempt (it may have been fixed, or the password is known now).
  it('tries a failed file again when the tab comes back to it from another', async () => {
    const props = { mode: 'read' as const, onMode: () => {}, fileViewers: true };
    const { rerender } = render(<FilePane path="/docs/a.pdf" {...props} />);
    fireEvent.click(await screen.findByTestId('mock-pdf-password'));
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
    rerender(<FilePane path="/docs/b.pdf" {...props} />);
    expect((await screen.findByTestId('mock-pdf')).getAttribute('data-path')).toBe('/docs/b.pdf');
    pdfMounts.mockClear();
    rerender(<FilePane path="/docs/a.pdf" {...props} />);
    expect(screen.queryByTestId('file-pane-panel')).toBeNull();
    expect(screen.getByTestId('mock-pdf').getAttribute('data-path')).toBe('/docs/a.pdf');
    expect(pdfMounts).toHaveBeenCalledWith('/docs/a.pdf');
  });

  it('downloads the file literally from a page the viewer could not draw', async () => {
    download.mockResolvedValue(null);
    renderPane('/docs/report[1].pdf', { fileViewers: true });
    fireEvent.click(await screen.findByTestId('mock-pdf-download'));
    await waitFor(() => expect(download).toHaveBeenCalledWith('/docs/report[1].pdf'));
  });
});

describe('audio and video files', () => {
  it('gives the element its source only once shown, with metadata preloading', () => {
    const { rerender } = renderPane('/clips/a.mp3', { fileViewers: true, shown: false });
    const audio = screen.getByTestId('file-pane-audio').querySelector('audio') as HTMLAudioElement;
    expect(audio.getAttribute('src')).toBeNull();
    expect(audio.getAttribute('preload')).toBe('metadata');
    expect(audio.hasAttribute('controls')).toBe(true);
    rerender(<FilePane path="/clips/a.mp3" mode="read" onMode={() => {}} fileViewers shown />);
    expect(screen.getByTestId('file-pane-audio').querySelector('audio')?.getAttribute('src')).toBe(
      '/file-raw?path=%2Fclips%2Fa.mp3',
    );
    expect(screen.queryByTestId('file-pane-mode')).toBeNull();
    expect(screen.queryByTestId('file-pane-save-state')).toBeNull();
  });

  it('renders a video with inline playback on /file-raw', () => {
    renderPane('/clips/a b.mp4', { fileViewers: true });
    const video = screen.getByTestId('file-pane-video').querySelector('video') as HTMLVideoElement;
    expect(video.getAttribute('src')).toBe('/file-raw?path=%2Fclips%2Fa%20b.mp4');
    expect(video.hasAttribute('playsinline')).toBe(true);
    expect(video.getAttribute('preload')).toBe('metadata');
  });

  it('shows the panel when the element cannot play the file', () => {
    renderPane('/clips/a.mp4', { fileViewers: true });
    fireEvent.error(screen.getByTestId('file-pane-video').querySelector('video') as HTMLElement);
    expect(screen.getByTestId('file-pane-panel-reason').textContent).toBe(
      'could not show this file here',
    );
  });
});

describe('a file the editor cannot take', () => {
  it('shows the panel with the server reason, hides the editor controls, and downloads literally', async () => {
    download.mockResolvedValue(null);
    renderPane('/work/report[1].zip', { fileViewers: true });
    expect(screen.getByTestId('file-pane-mode')).toBeTruthy();
    fireEvent.click(screen.getByTestId('mock-unreadable'));
    expect(screen.getByTestId('file-pane-panel-reason').textContent).toBe('binary file');
    expect(screen.queryByTestId('file-pane-mode')).toBeNull();
    expect(screen.queryByTestId('file-pane-save-state')).toBeNull();
    expect(screen.queryByTestId('mock-editor')).toBeNull();
    fireEvent.click(screen.getByTestId('file-pane-download'));
    await waitFor(() => expect(download).toHaveBeenCalledWith('/work/report[1].zip'));
  });

  it('toasts a failed download', async () => {
    download.mockResolvedValue('Download failed — server unreachable');
    const onToast = vi.fn();
    renderPane('/work/a.bin', { fileViewers: true, onToast });
    fireEvent.click(screen.getByTestId('mock-unreadable'));
    fireEvent.click(screen.getByTestId('file-pane-download'));
    await waitFor(() =>
      expect(onToast).toHaveBeenCalledWith('Download failed — server unreachable'),
    );
  });

  it('gives the Download back and says so when the download itself throws', async () => {
    download.mockRejectedValue(new Error('body stream failed'));
    const onToast = vi.fn();
    renderPane('/work/a.bin', { fileViewers: true, onToast });
    fireEvent.click(screen.getByTestId('mock-unreadable'));
    fireEvent.click(screen.getByTestId('file-pane-download'));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith('Download failed'));
    expect((screen.getByTestId('file-pane-download') as HTMLButtonElement).disabled).toBe(false);
  });

  it('offers no Download on a server without the literal route', () => {
    renderPane('/work/a.bin', { fileViewers: false });
    fireEvent.click(screen.getByTestId('mock-unreadable'));
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
    expect(screen.queryByTestId('file-pane-download')).toBeNull();
    expect(screen.getByTestId('file-pane-download-hint')).toBeTruthy();
  });
});

describe('palmux open file:line', () => {
  it('drops a position parked for a viewer, whether it came before the mount or after', () => {
    requestGoto('/docs/a.pdf', { line: 12 });
    renderPane('/docs/a.pdf', { fileViewers: true, shown: false });
    expect(hasGoto('/docs/a.pdf')).toBe(false);
    // The tab was already open: a later request for the same file is dropped too.
    act(() => requestGoto('/docs/a.pdf', { line: 30 }));
    expect(hasGoto('/docs/a.pdf')).toBe(false);
  });

  it('drops a position for a file that turned out to be unreadable, and for an image', () => {
    requestGoto('/work/a.bin', { line: 3 });
    renderPane('/work/a.bin', { fileViewers: true });
    fireEvent.click(screen.getByTestId('mock-unreadable'));
    act(() => requestGoto('/work/a.bin', { line: 4 }));
    expect(hasGoto('/work/a.bin')).toBe(false);
    requestGoto('/pics/a.png', { line: 3 });
    renderPane('/pics/a.png');
    expect(hasGoto('/pics/a.png')).toBe(false);
  });

  const lineOf = (view: ReturnType<typeof renderPane>) =>
    view.container.querySelector<HTMLElement>('[data-line]')?.dataset['line'];

  it('hands the position of an editor file to its editor, on screen or not', () => {
    requestGoto('/work/app.ts', { line: 3 });
    const view = renderPane('/work/app.ts', { shown: false, focused: false });
    expect(lineOf(view)).toBe('3');
    act(() => requestGoto('/work/app.ts', { line: 9 }));
    expect(lineOf(view)).toBe('9');
    expect(hasGoto('/work/app.ts')).toBe(false);
    // The position is for this file, not for the next one this tab shows.
    view.rerender(<FilePane path="/work/b.ts" mode="read" onMode={() => {}} />);
    expect(lineOf(view)).toBe('');
    view.rerender(<FilePane path="/work/app.ts" mode="read" onMode={() => {}} />);
    expect(lineOf(view)).toBe('');
  });

  it('hands it to one of several tabs of the file: the first on screen, else the first', () => {
    const tab = (id: string, shown: boolean, onMode: (mode: 'read' | 'edit') => void) => (
      <FilePane key={id} path="/docs/a.md" mode="read" onMode={onMode} tabId={id} shown={shown} />
    );
    const modes = { 1: vi.fn(), 2: vi.fn() };
    const both = (...shown: number[]) => (
      <>
        {tab('1', shown.includes(1), modes[1])}
        {tab('2', shown.includes(2), modes[2])}
      </>
    );
    const view = render(both());
    const lines = () =>
      [...view.container.querySelectorAll<HTMLElement>('[data-line]')].map(
        (editor) => editor.dataset['line'],
      );
    act(() => requestGoto('/docs/a.md', { line: 3 }));
    expect(lines()).toEqual(['3', '']);
    expect(modes[1]).toHaveBeenCalledWith('edit');
    // The command shows the second tab as it asks.
    act(() => {
      requestGoto('/docs/a.md', { line: 5 });
      view.rerender(both(2));
    });
    expect(lines()).toEqual(['3', '5']);
    expect(modes[1]).toHaveBeenCalledTimes(1);
    expect(modes[2].mock.calls).toEqual([['edit']]);
    // Each in a pane of its own: the one the command selects, the first in the strip.
    view.rerender(both(1, 2));
    act(() => requestGoto('/docs/a.md', { line: 7 }));
    expect(lines()).toEqual(['7', '5']);
  });
});

describe('markdown files', () => {
  it('keeps the Read/Edit toggle with the Read view mounted', () => {
    renderPane('/home/user/notes.md');
    expect(screen.getByTestId('file-pane-mode')).toBeTruthy();
    expect(screen.getByTestId('mock-markdown')).toBeTruthy();
  });
});

describe('other files', () => {
  it('edits without a Read view', () => {
    renderPane('/home/user/app.ts');
    expect(screen.getByTestId('file-pane-mode')).toBeTruthy();
    expect(screen.getByTestId('mock-editor')).toBeTruthy();
    expect(screen.queryByTestId('mock-markdown')).toBeNull();
  });

  it('does not read a prototype member as a viewer extension', () => {
    renderPane('/home/user/notes.constructor');
    expect(screen.getByTestId('mock-editor')).toBeTruthy();
    expect(screen.queryByTestId('file-pane-image')).toBeNull();
  });
});

// Read on a markdown file is the formatted editor over the source editor's buffer. The read-only
// viewer stands in until that is there, and stays if it cannot be.
describe('the formatted view of a markdown file', () => {
  const pane = (props: Partial<Parameters<typeof FilePane>[0]> = {}) => (
    <FilePane path="/docs/a.md" mode="read" onMode={() => {}} {...props} />
  );
  const loaded = () => fireEvent.click(screen.getByTestId('mock-loaded'));

  it('is not fetched for a tab nobody has looked at, or one that only showed Edit', async () => {
    const { rerender } = render(pane({ shown: false }));
    loaded();
    rerender(pane({ mode: 'edit' }));
    await act(async () => {});
    expect(formatted.loads).toBe(0);
    expect(screen.queryByTestId('mock-rich')).toBeNull();
    rerender(pane());
    expect((await screen.findByTestId('mock-rich')).dataset['given']).toBe('true');
    expect(formatted.loads).toBe(1);
  });

  it('takes the place of the read-only viewer once it has the text, not before', async () => {
    render(pane({ focused: true }));
    expect(screen.getByTestId('mock-markdown')).toBeTruthy();
    loaded();
    const rich = await screen.findByTestId('mock-rich');
    expect(screen.getByTestId('mock-markdown')).toBeTruthy();
    fireEvent.click(screen.getByTestId('mock-keeps'));
    expect(screen.queryByTestId('mock-markdown')).toBeNull();
    expect(rich.dataset['visible']).toBe('true');
    expect(rich.dataset['focused']).toBe('true');
    // An edit is made here now, so whether it is saved is said here too.
    expect(screen.getByTestId('file-pane-save-state').textContent).toContain('saved');
    expect(screen.queryByTestId('file-pane-note')).toBeNull();
  });

  it('leaves the read-only viewer and the editor in place when it breaks', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    formatted.fails = true;
    render(pane());
    loaded();
    await waitFor(() => expect(error).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('error-boundary')).toBeNull());
    expect(screen.getByTestId('mock-markdown').dataset['visible']).toBe('true');
    expect(screen.getByTestId('mock-editor-hidden')).toBeTruthy();
    error.mockRestore();
  });

  it('opens a file it would change in Edit with a note, once', async () => {
    const onMode = vi.fn();
    const { rerender } = render(pane({ onMode }));
    loaded();
    fireEvent.click(await screen.findByTestId('mock-refuses'));
    expect(screen.getByTestId('mock-editor')).toBeTruthy();
    expect(screen.getByTestId('file-pane-note').textContent).toBe(
      'Formatted editing would change this file; edit it as source',
    );
    // The way back to Read stays open, and a later text it would change does not close it.
    fireEvent.click(screen.getByRole('radio', { name: 'Read' }));
    expect(onMode).toHaveBeenCalledWith('read');
    expect(screen.getByTestId('mock-editor-hidden')).toBeTruthy();
    fireEvent.click(screen.getByTestId('mock-refuses'));
    expect(screen.getByTestId('mock-editor-hidden')).toBeTruthy();
    fireEvent.click(screen.getByTestId('mock-keeps'));
    expect(screen.queryByTestId('file-pane-note')).toBeNull();
    // Another file in the same tab starts from what the host asked for.
    rerender(pane({ onMode, path: '/docs/b.md' }));
    expect(screen.getByTestId('mock-editor-hidden')).toBeTruthy();
    loaded();
    fireEvent.click(await screen.findByTestId('mock-refuses'));
    expect(screen.getByTestId('mock-editor')).toBeTruthy();
  });

  it('asks again about a file the tab comes back to', async () => {
    const { rerender } = render(pane());
    loaded();
    fireEvent.click(await screen.findByTestId('mock-refuses'));
    expect(screen.getByTestId('mock-editor')).toBeTruthy();
    // Corrected on disk while the tab shows another file.
    rerender(pane({ path: '/docs/b.ts' }));
    rerender(pane());
    expect(screen.getByTestId('mock-editor-hidden')).toBeTruthy();
    loaded();
    fireEvent.click(await screen.findByTestId('mock-keeps'));
    expect(screen.getByTestId('mock-editor-hidden')).toBeTruthy();
    expect(screen.queryByTestId('file-pane-note')).toBeNull();
    // Not corrected: in Edit with the note, as the first time.
    rerender(pane({ path: '/docs/b.ts' }));
    rerender(pane());
    loaded();
    fireEvent.click(await screen.findByTestId('mock-refuses'));
    expect(screen.getByTestId('mock-editor')).toBeTruthy();
    expect(screen.getByTestId('file-pane-note')).toBeTruthy();
  });

  it('keeps the view somebody chose when the file turns out to be one it would change', async () => {
    let mode: 'read' | 'edit' = 'edit';
    const props = () => ({ mode, onMode: (next: 'read' | 'edit') => (mode = next) });
    const { rerender } = render(pane(props()));
    loaded();
    fireEvent.click(screen.getByRole('radio', { name: 'Read' }));
    rerender(pane(props()));
    fireEvent.click(await screen.findByTestId('mock-refuses'));
    expect(screen.getByTestId('mock-editor-hidden')).toBeTruthy();
    expect(screen.getByTestId('file-pane-note')).toBeTruthy();
  });
});

// The Read view is the markdown pane without a header of its own, so the size control that
// pane carries standalone is FilePane's while Read is up.
describe('the markdown size control', () => {
  it('shows with a markdown file in Read, and the embedded pane draws no header', () => {
    renderPane('/docs/a.md', { mode: 'read' });
    expect(screen.getByRole('group', { name: 'Markdown font size' })).toBeTruthy();
    expect(screen.getByTestId('mock-markdown').getAttribute('data-embedded')).toBe('true');
  });

  it('is hidden while Edit is shown: it sizes a rendered document, not the editor', () => {
    renderPane('/docs/a.md', { mode: 'edit' });
    expect(screen.queryByRole('group', { name: 'Markdown font size' })).toBeNull();
  });

  it('is absent for a file with no rendered form and for every viewer', () => {
    for (const path of ['/p/server.ts', '/p/shot.png']) {
      const { unmount } = renderPane(path, { mode: 'read', fileViewers: true });
      expect(screen.queryByRole('group', { name: 'Markdown font size' }), path).toBeNull();
      unmount();
    }
  });

  it('is absent from the panel of a file the editor refused', () => {
    renderPane('/docs/a.md', { mode: 'read' });
    fireEvent.click(screen.getByTestId('mock-unreadable'));
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'Markdown font size' })).toBeNull();
  });
});

// The header's path is the breadcrumb bar, for every kind of file the pane shows: the editor, each
// viewer and the panel that stands in for a file that cannot be shown.
describe('the path breadcrumbs', () => {
  const crumbs = () =>
    [...screen.getByTestId('file-pane-path').querySelectorAll('li')].map((li) => li.textContent);

  it('are drawn for the editor and for every viewer, whatever else the header shows', () => {
    const cases: Array<[string, Partial<Parameters<typeof FilePane>[0]>]> = [
      ['/p/q/server.ts', {}],
      ['/p/q/README.md', {}],
      ['/p/q/shot.png', {}],
      ['/p/q/doc.pdf', { fileViewers: true }],
      ['/p/q/song.mp3', { fileViewers: true }],
      ['/p/q/clip.mp4', { fileViewers: true }],
      // The panel for a viewer the server cannot serve.
      ['/p/q/doc.pdf', { fileViewers: false }],
    ];
    for (const [path, props] of cases) {
      const { unmount } = renderPane(path, props);
      expect(crumbs(), path).toEqual(['p', 'q', path.slice(path.lastIndexOf('/') + 1)]);
      expect(screen.getByTestId('file-pane-path')).toHaveAttribute('title', path);
      unmount();
    }
  });

  it('are drawn for the panel of a file the editor refused', () => {
    renderPane('/p/q/blob.bin');
    fireEvent.click(screen.getByTestId('mock-unreadable'));
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
    expect(crumbs()).toEqual(['p', 'q', 'blob.bin']);
  });

  it('are plain text until the host can open files, and menus once it can', () => {
    const { unmount } = renderPane('/p/a.md');
    expect(screen.getByTestId('file-pane-path').querySelectorAll('button')).toHaveLength(0);
    unmount();
    renderPane('/p/a.md', { onOpenFile: () => {} });
    expect(screen.getByTestId('file-pane-path').querySelectorAll('button')).toHaveLength(2);
  });

  // A tab switch hides the pane and keeps it mounted, and the crumb menu is portalled outside it:
  // left open, it stayed over the tab now shown and kept the keyboard.
  it('close an open path menu when the tab is hidden', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.startsWith('/files/list')
          ? { ok: true, status: 200, json: async () => ({ path: '/p', parent: '/', entries: [] }) }
          : { ok: false, status: 404, json: async () => ({}) },
      ),
    );
    const props = { mode: 'edit' as const, onMode: () => {}, onOpenFile: () => {} };
    const { rerender } = render(<FilePane path="/p/a.ts" {...props} shown />);
    await userEvent.click(screen.getByTestId('bc-crumb-1'));
    await screen.findByRole('menu');
    rerender(<FilePane path="/p/a.ts" {...props} shown={false} />);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
  });

  it('leave the Read view without a bar of its own: one set of crumbs for the pane', () => {
    renderPane('/p/a.md', { mode: 'read', onOpenFile: () => {} });
    expect(screen.getAllByRole('navigation', { name: 'File path' })).toHaveLength(1);
    expect(screen.getByTestId('mock-markdown').getAttribute('data-embedded')).toBe('true');
  });
});

describe('a file that changed on disk under an edit', () => {
  const edit = (props: Partial<Parameters<typeof FilePane>[0]> = {}) =>
    renderPane('/work/a.ts', { mode: 'edit', fileEtags: true, ...props });

  it('says so in the header, with Reload and Overwrite, in place of the save state', () => {
    edit();
    expect(screen.getByTestId('file-pane-save-state')).toBeTruthy();
    expect(screen.queryByTestId('file-pane-conflict')).toBeNull();
    fireEvent.click(screen.getByTestId('mock-conflict'));
    expect(screen.getByTestId('file-pane-conflict').textContent).toContain('Changed on disk');
    expect(screen.queryByTestId('file-pane-save-state')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(conflict.reload).toHaveBeenCalledTimes(1);
    expect(conflict.overwrite).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Overwrite' }));
    expect(conflict.overwrite).toHaveBeenCalledTimes(1);
  });

  it('goes back to the save state when the conflict ends', () => {
    edit();
    fireEvent.click(screen.getByTestId('mock-conflict'));
    fireEvent.click(screen.getByTestId('mock-conflict-clear'));
    expect(screen.queryByTestId('file-pane-conflict')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
    expect(screen.getByTestId('file-pane-save-state').textContent).toContain('saved');
  });

  it('shows why an Overwrite or Reload failed, beside the same two actions', () => {
    edit();
    fireEvent.click(screen.getByTestId('mock-conflict'));
    fireEvent.click(screen.getByTestId('mock-save-error'));
    expect(screen.getByTestId('file-pane-conflict').textContent).toContain('HTTP 500');
    expect(screen.getByRole('button', { name: 'Overwrite' })).toBeTruthy();
  });

  // The edit is still unsaved in the editor behind the Read view, and autosave stops in a conflict: a
  // refusal landing after the switch must be on screen, with what resolves it.
  it('shows the conflict and its two actions in Read too, for a save refused after the switch', () => {
    const view = renderPane('/docs/a.md', { mode: 'edit', fileEtags: true });
    view.rerender(<FilePane path="/docs/a.md" mode="read" onMode={() => {}} fileEtags />);
    expect(screen.getByTestId('mock-editor-hidden')).toBeTruthy();
    fireEvent.click(screen.getByTestId('mock-conflict'));
    expect(screen.getByTestId('file-pane-conflict').textContent).toContain('Changed on disk');
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(conflict.reload).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Overwrite' }));
    expect(conflict.overwrite).toHaveBeenCalledTimes(1);
    // The read-only view has nothing to save.
    fireEvent.click(screen.getByTestId('mock-conflict-clear'));
    expect(screen.queryByTestId('file-pane-conflict')).toBeNull();
    expect(screen.queryByTestId('file-pane-save-state')).toBeNull();
  });

  it('disables both actions while one of them is under way', () => {
    edit();
    fireEvent.click(screen.getByTestId('mock-conflict-pending'));
    expect(screen.getByRole('button', { name: 'Reload' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Overwrite' })).toBeDisabled();
    fireEvent.click(screen.getByTestId('mock-conflict'));
    expect(screen.getByRole('button', { name: 'Reload' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Overwrite' })).toBeEnabled();
  });

  it('tells the editor and the Read view whether to follow the disk, and when they are on screen', () => {
    const view = renderPane('/docs/a.md', { mode: 'edit', fileEtags: true, shown: true });
    expect(screen.getByTestId('mock-editor').dataset['watching']).toBe('true');
    expect(screen.getByTestId('mock-editor').dataset['etags']).toBe('true');
    // Read is not the visible view: its document is not followed.
    expect(screen.getByTestId('mock-markdown').dataset['visible']).toBe('false');
    view.rerender(<FilePane path="/docs/a.md" mode="read" onMode={() => {}} fileEtags shown />);
    expect(screen.getByTestId('mock-markdown').dataset['visible']).toBe('true');
    expect(screen.getByTestId('mock-markdown').dataset['etags']).toBe('true');
    // Read shows the editor's own buffer, so the editor goes on following the file behind it.
    expect(screen.getByTestId('mock-editor-hidden').dataset['watching']).toBe('true');
    view.rerender(
      <FilePane path="/docs/a.md" mode="read" onMode={() => {}} fileEtags shown={false} />,
    );
    expect(screen.getByTestId('mock-markdown').dataset['visible']).toBe('false');
    expect(screen.getByTestId('mock-editor-hidden').dataset['watching']).toBe('false');
  });

  it('is a plain server to an editor that is told nothing', () => {
    renderPane('/work/a.ts', { mode: 'edit' });
    expect(screen.getByTestId('mock-editor').dataset['etags']).toBe('false');
  });
});

describe('a viewer follows its file on disk', () => {
  let visibility: string;
  let etag: string;
  let fetchMock: ReturnType<typeof vi.fn>;
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  beforeEach(() => {
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    vi.useFakeTimers();
    etag = '"v1"';
    fetchMock = vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) =>
      init?.headers?.['if-none-match'] === etag
        ? { ok: false, status: 304, headers: new Headers({ etag }) }
        : { ok: true, status: 200, headers: new Headers({ etag }) },
    );
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    delete (document as { visibilityState?: unknown }).visibilityState;
  });

  const IMG = '/file-image?path=%2Fhome%2Fuser%2Fshot.png';

  it('loads an image only once a HEAD named its version, with the version in its url, and reloads it on a change', async () => {
    renderPane('/home/user/shot.png', { fileEtags: true });
    const img = () => screen.getByTestId('file-pane-image').querySelector('img');
    // Nothing is drawn before the version it would draw is known.
    expect(img()?.getAttribute('src')).toBeNull();
    await tick(0);
    expect(fetchMock).toHaveBeenCalledWith(IMG, {
      method: 'HEAD',
      signal: expect.any(AbortSignal),
    });
    expect(img()?.getAttribute('src')).toBe(`${IMG}&v=%22v1%22`);
    await tick(2000);
    expect(img()?.getAttribute('src')).toBe(`${IMG}&v=%22v1%22`);
    etag = '"v2"';
    await tick(2000);
    expect(img()?.getAttribute('src')).toBe(`${IMG}&v=%22v2%22`);
  });

  // A restored tab behind another: it loaded nothing, and the file changed before it was first shown.
  it('draws a hidden image that changed before its first showing as it is now', async () => {
    const view = renderPane('/home/user/shot.png', { fileEtags: true, shown: false });
    const img = () => screen.getByTestId('file-pane-image').querySelector('img');
    await tick(30_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(img()?.getAttribute('src')).toBeNull();
    etag = '"v2"';
    view.rerender(
      <FilePane path="/home/user/shot.png" mode="read" onMode={() => {}} fileEtags shown />,
    );
    await tick(0);
    expect(img()?.getAttribute('src')).toBe(`${IMG}&v=%22v2%22`);
    await tick(2000);
    expect(fetchMock).toHaveBeenLastCalledWith(IMG, {
      method: 'HEAD',
      signal: expect.any(AbortSignal),
      headers: { 'if-none-match': '"v2"' },
    });
  });

  it('loads the plain url when the first HEAD fails, so the viewer can say what is wrong', async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 404, headers: new Headers() }));
    renderPane('/home/user/shot.png', { fileEtags: true });
    await tick(0);
    const img = screen.getByTestId('file-pane-image').querySelector('img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(IMG);
    fireEvent.error(img);
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
  });

  it('asks nothing without the capability, while hidden, or for a file with no viewer', async () => {
    const view = renderPane('/home/user/shot.png', { fileEtags: false });
    // Without the capability the image loads at once, as it always did.
    const img = screen.getByTestId('file-pane-image').querySelector('img');
    expect(img?.getAttribute('src')).toBe(IMG);
    await tick(30_000);
    view.rerender(
      <FilePane path="/home/user/shot.png" mode="read" onMode={() => {}} fileEtags shown={false} />,
    );
    await tick(30_000);
    view.rerender(<FilePane path="/work/a.ts" mode="edit" onMode={() => {}} fileEtags shown />);
    await tick(30_000);
    expect(fetchMock).not.toHaveBeenCalled();
    // Shown at last: asked at once.
    view.rerender(
      <FilePane path="/home/user/shot.png" mode="read" onMode={() => {}} fileEtags shown />,
    );
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('opens a pdf viewer only once its version is known, and gives it each new one', async () => {
    renderPane('/docs/a.pdf', { fileViewers: true, fileEtags: true });
    expect(screen.queryByTestId('mock-pdf')).toBeNull();
    await tick(100); // the viewer is a lazy chunk, and fake time does not move by itself
    expect(fetchMock).toHaveBeenCalledWith('/file-raw?path=%2Fdocs%2Fa.pdf', {
      method: 'HEAD',
      signal: expect.any(AbortSignal),
    });
    expect(pdfMounts).toHaveBeenCalled();
    expect(screen.getByTestId('mock-pdf').dataset['version']).toBe('"v1"');
    etag = '"v2"';
    await tick(2000);
    expect(screen.getByTestId('mock-pdf').dataset['version']).toBe('"v2"');
  });

  it('loads audio at its version, reloads it only while paused, and waits for the pause while it plays', async () => {
    renderPane('/clips/a.mp3', { fileViewers: true, fileEtags: true });
    const audio = screen.getByTestId('file-pane-audio').querySelector('audio') as HTMLAudioElement;
    const RAW = '/file-raw?path=%2Fclips%2Fa.mp3';
    let paused = false;
    Object.defineProperty(audio, 'paused', { configurable: true, get: () => paused });
    expect(audio.getAttribute('src')).toBeNull();
    await tick(0);
    expect(audio.getAttribute('src')).toBe(`${RAW}&v=%22v1%22`);
    etag = '"v2"';
    await tick(2000);
    expect(audio.getAttribute('src')).toBe(`${RAW}&v=%22v1%22`); // playing: left alone
    paused = true;
    act(() => {
      audio.dispatchEvent(new Event('pause'));
    });
    expect(audio.getAttribute('src')).toBe(`${RAW}&v=%22v2%22`);
  });

  // A generator that truncates and rewrites a file in place can be caught half way: the viewer fails
  // on those bytes, and the finished file must still be shown without closing the tab.
  it('keeps checking after a viewer failed: the same version keeps the panel, a new one loads again', async () => {
    renderPane('/home/user/shot.png', { fileEtags: true });
    await tick(0);
    const img = () => screen.getByTestId('file-pane-image').querySelector('img');
    fireEvent.error(img() as HTMLImageElement);
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
    await tick(2000);
    expect(fetchMock).toHaveBeenLastCalledWith(IMG, {
      method: 'HEAD',
      signal: expect.any(AbortSignal),
      headers: { 'if-none-match': '"v1"' },
    });
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
    etag = '"v2"';
    await tick(2000);
    expect(screen.queryByTestId('file-pane-panel')).toBeNull();
    expect(img()?.getAttribute('src')).toBe(`${IMG}&v=%22v2%22`);
  });

  // The clip failed on bytes changed under it while it played: the version that waited for a pause
  // is the one to try, and only a failure of that version keeps the panel.
  it('a clip that fails while a new version waits loads that version, and keeps the panel only if it fails too', async () => {
    renderPane('/clips/a.mp3', { fileViewers: true, fileEtags: true });
    const RAW = '/file-raw?path=%2Fclips%2Fa.mp3';
    const audio = () =>
      screen.getByTestId('file-pane-audio').querySelector('audio') as HTMLAudioElement;
    await tick(0);
    Object.defineProperty(audio(), 'paused', { configurable: true, get: () => false });
    etag = '"v2"';
    await tick(2000);
    expect(audio().getAttribute('src')).toBe(`${RAW}&v=%22v1%22`);
    fireEvent.error(audio());
    expect(screen.queryByTestId('file-pane-panel')).toBeNull();
    expect(audio().getAttribute('src')).toBe(`${RAW}&v=%22v2%22`);
    fireEvent.error(audio());
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
    etag = '"v3"';
    await tick(2000);
    expect(screen.queryByTestId('file-pane-panel')).toBeNull();
    expect(audio().getAttribute('src')).toBe(`${RAW}&v=%22v3%22`);
  });

  it('opens a pdf again after it failed, once the file is another version', async () => {
    renderPane('/docs/a.pdf', { fileViewers: true, fileEtags: true });
    await tick(100);
    fireEvent.click(screen.getByTestId('mock-pdf-fail'));
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
    await tick(4000);
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
    etag = '"v2"';
    await tick(2100);
    expect(screen.queryByTestId('file-pane-panel')).toBeNull();
    expect(screen.getByTestId('mock-pdf').dataset['version']).toBe('"v2"');
  });

  it('does not check a file the server cannot show yet', async () => {
    renderPane('/docs/a.pdf', { fileViewers: false, fileEtags: true });
    await tick(30_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('file-pane-panel')).toBeTruthy();
  });
});

describe('html files', () => {
  const REPORT = '/repo/report.html';
  const answer = (text: string, etag: string): Response =>
    new Response(JSON.stringify({ text, etag }), { headers: { etag } });
  const refusal = (status: number, error: string): Response =>
    new Response(JSON.stringify({ error }), { status });
  /** `/file` answering with whatever `next` returns at the time it is asked. */
  const serve = (next: () => Response | Promise<Response>) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => next());
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };
  const frame = () => screen.getByTestId('html-preview');
  const drawn = (text: string) =>
    waitFor(() => expect(frame().getAttribute('srcdoc')).toBe(htmlWrapper(text)));
  const pane = (props: Partial<Parameters<typeof FilePane>[0]> = {}) => (
    <FilePane path={REPORT} mode="read" onMode={() => {}} {...props} />
  );

  afterEach(() => vi.useRealTimers());

  it.each([REPORT, '/repo/index.HTM'])(
    'reads %s as the wrapper, in a frame that may only run scripts',
    async (path) => {
      const fetchMock = serve(() => answer('<h1>Report</h1>', '"a"'));
      renderPane(path);
      await drawn('<h1>Report</h1>');
      expect(frame().getAttribute('sandbox')).toBe('allow-scripts');
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        `/file?path=${encodeURIComponent(path)}`,
      ]);
      expect(screen.getByTestId('file-pane-read').getAttribute('data-active')).toBe('true');
      expect(screen.getByTestId('file-pane-mode-read')).not.toBeDisabled();
      // Not a markdown document: nothing renders it as one, and nothing sizes it.
      expect(screen.queryByTestId('mock-markdown')).toBeNull();
      expect(screen.queryByRole('group', { name: 'Markdown font size' })).toBeNull();
    },
  );

  it('keeps the editor as the source view', () => {
    serve(() => answer('<p>x</p>', '"a"'));
    renderPane(REPORT, { mode: 'edit' });
    expect(screen.getByTestId('mock-editor')).toBeTruthy();
    expect(screen.getByTestId('file-pane-edit').getAttribute('data-active')).toBe('true');
    expect(screen.getByTestId('file-pane-read').getAttribute('data-active')).toBe('false');
  });

  it('asks nothing until Read is on screen', async () => {
    const fetchMock = serve(() => answer('<p>x</p>', '"a"'));
    const { rerender } = render(pane({ shown: false, fileEtags: true }));
    rerender(pane({ mode: 'edit', fileEtags: true }));
    rerender(pane({ mode: 'edit' }));
    expect(fetchMock).not.toHaveBeenCalled();
    rerender(pane());
    await drawn('<p>x</p>');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // A save made in Edit is what the next Read must show, with no ETag to ask about it.
  it('reads again each time Read comes back without ETags', async () => {
    let text = '<p>one</p>';
    const fetchMock = serve(() => new Response(JSON.stringify({ text })));
    const { rerender } = render(pane());
    await drawn(text);

    text = '<p>two</p>';
    rerender(pane({ mode: 'edit' }));
    rerender(pane());
    await drawn(text);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // A page that navigated away left the browser's own page in its frame, and this is the way back.
  it.each([true, false])(
    'draws the file in a new frame as Edit is left, whatever the text (ETags: %s)',
    async (fileEtags) => {
      const fetchMock = serve(() => answer('<p>one</p>', '"a"'));
      const { rerender } = render(pane({ fileEtags }));
      await drawn('<p>one</p>');
      const first = frame();

      rerender(pane({ fileEtags, mode: 'edit' }));
      expect(screen.queryByTestId('html-preview')).toBeNull();
      rerender(pane({ fileEtags }));
      const second = frame();
      expect(second).not.toBe(first);
      expect(second.getAttribute('srcdoc')).toBe(htmlWrapper('<p>one</p>'));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      await act(async () => {});
      expect(frame()).toBe(second);
    },
  );

  it('keeps the frame of a tab that is hidden and shown again', async () => {
    const fetchMock = serve(() => answer('<p>one</p>', '"a"'));
    const { rerender } = render(pane());
    await drawn('<p>one</p>');
    const first = frame();
    rerender(pane({ shown: false }));
    expect(frame()).toBe(first);
    rerender(pane());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(frame()).toBe(first);
  });

  it('follows the file with ETags while Read is shown', async () => {
    vi.useFakeTimers();
    let next = () => answer('<p>one</p>', '"a"');
    const fetchMock = serve(() => next());
    const { rerender } = render(pane({ fileEtags: true }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    const first = frame();

    next = () => new Response(null, { status: 304 });
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toEqual({ 'if-none-match': '"a"' });
    expect(frame()).toBe(first);

    next = () => answer('<p>two</p>', '"b"');
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(frame().getAttribute('srcdoc')).toBe(htmlWrapper('<p>two</p>'));
    // Another element: a new srcdoc on a loaded frame can add a history entry.
    expect(frame()).not.toBe(first);

    const asked = fetchMock.mock.calls.length;
    rerender(pane({ fileEtags: true, shown: false }));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(fetchMock).toHaveBeenCalledTimes(asked);
  });

  it('keeps the drawn report when a later read is refused', async () => {
    let next = () => answer('<p>one</p>', '"a"');
    const fetchMock = serve(() => next());
    const { rerender } = render(pane());
    await drawn('<p>one</p>');

    next = () => refusal(404, 'not found');
    rerender(pane({ mode: 'edit' }));
    rerender(pane());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(frame().getAttribute('srcdoc')).toBe(htmlWrapper('<p>one</p>'));
    expect(screen.queryByTestId('html-preview-error')).toBeNull();
  });

  it.each([
    ['the server’s reason', () => refusal(404, 'not found'), 'not found'],
    [
      'a dropped connection',
      () => Promise.reject(new TypeError('offline')),
      'could not read the file',
    ],
  ])('says why nothing is drawn: %s', async (_name, respond, message) => {
    serve(respond);
    renderPane(REPORT);
    expect((await screen.findByTestId('html-preview-error')).textContent).toBe(message);
    expect(screen.queryByTestId('html-preview')).toBeNull();
  });

  it('says a first read with ETags was dropped, and draws the file once a check reads it', async () => {
    vi.useFakeTimers();
    let next = (): Response | Promise<Response> => Promise.reject(new TypeError('offline'));
    serve(() => next());
    render(pane({ fileEtags: true }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(screen.getByTestId('html-preview-error').textContent).toBe('could not read the file');

    next = () => answer('<p>one</p>', '"a"');
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(frame().getAttribute('srcdoc')).toBe(htmlWrapper('<p>one</p>'));
    expect(screen.queryByTestId('html-preview-error')).toBeNull();

    next = () => Promise.reject(new TypeError('offline'));
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(frame().getAttribute('srcdoc')).toBe(htmlWrapper('<p>one</p>'));
  });

  it('draws the file the pane moved to, not a late answer about the one it left', async () => {
    let release: (res: Response) => void = () => {};
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetchMock = vi.fn(async (url: string) =>
      url.includes('report') ? held : answer('<p>other</p>', '"o"'),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(pane());
    rerender(pane({ path: '/repo/other.html' }));
    await drawn('<p>other</p>');
    await act(async () => release(answer('<p>late</p>', '"l"')));
    expect(frame().getAttribute('srcdoc')).toBe(htmlWrapper('<p>other</p>'));
  });
});
