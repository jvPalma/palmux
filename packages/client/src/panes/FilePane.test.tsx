// FilePane branches: markdown files get a Read/Edit toggle, everything else
// edits, images, PDFs, audio and video render in a viewer with no editor at all
// — the tab that used to open a PNG as binary garbage in Monaco — and a file the
// editor cannot take gets one honest panel with a literal Download.
//
// The child panes are mocked: their own wiring is tested in EditorPane.test,
// MarkdownPane.test and PdfView.test; this file verifies FilePane's branching around them.

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FilePane } from './FilePane';
import { hasGoto, requestGoto, resetEditorGoto } from './editor-goto';

const download = vi.hoisted(() => vi.fn<(path: string) => Promise<string | null>>());
vi.mock('../terminal/download', () => ({ downloadLiteral: download }));

const pdfMounts = vi.hoisted(() => vi.fn<(path: string) => void>());
vi.mock('./PdfView', () => ({
  PdfView: ({ path, onError }: { path: string; onError: (f: 'not-found' | 'password' | 'failed') => void }) => {
    pdfMounts(path);
    return (
      <div data-testid="mock-pdf" data-path={path}>
        <button data-testid="mock-pdf-fail" onClick={() => onError('not-found')} />
        <button data-testid="mock-pdf-password" onClick={() => onError('password')} />
      </div>
    );
  },
}));
vi.mock('./EditorPane', () => ({
  EditorPane: ({
    active,
    onUnreadable,
  }: {
    active: boolean;
    onUnreadable?: (reason: string) => void;
  }) => (
    <div data-testid={active ? 'mock-editor' : 'mock-editor-hidden'}>
      <button data-testid="mock-unreadable" onClick={() => onUnreadable?.('binary file')} />
    </div>
  ),
}));
vi.mock('./MarkdownPane', () => ({
  MarkdownPane: ({ embedded }: { embedded?: boolean }) => (
    <div data-testid="mock-markdown" data-embedded={String(embedded === true)} />
  ),
}));

beforeEach(() => {
  download.mockReset();
  pdfMounts.mockReset();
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
    expect(screen.getByTestId('file-pane-panel-reason').textContent).toBe('could not show this file here');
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
    await waitFor(() => expect(screen.getByTestId('mock-pdf').getAttribute('data-path')).toBe('/docs/a.pdf'));

    // Hidden again, it stays: the document is kept, not reloaded on every tab switch.
    rerender(<FilePane path="/docs/a.pdf" mode="read" onMode={() => {}} fileViewers shown={false} />);
    expect(screen.getByTestId('mock-pdf')).toBeTruthy();
  });

  it('says the server needs a restart, offers no Download and makes no request without the capability', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    for (const path of ['/docs/report.pdf', '/docs/report[1].pdf', '/clips/a.mp3', '/clips/a.mp4']) {
      const { unmount } = renderPane(path, { fileViewers: false });
      expect(screen.getByTestId('file-pane-panel-reason').textContent).toBe(
        'this needs a newer palmux server (restart it)',
      );
      expect(screen.queryByTestId('file-pane-download')).toBeNull();
      expect(screen.getByTestId('file-pane-download-hint').textContent).toMatch(/Restart the palmux server/);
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
    expect(screen.getByTestId('file-pane-panel-reason').textContent).toBe('this PDF is password protected');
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
    expect(screen.getByTestId('file-pane-panel-reason').textContent).toBe('could not show this file here');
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
    await waitFor(() => expect(onToast).toHaveBeenCalledWith('Download failed — server unreachable'));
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
    expect(hasGoto('/work/a.bin')).toBe(true); // the editor may still take it
    fireEvent.click(screen.getByTestId('mock-unreadable'));
    expect(hasGoto('/work/a.bin')).toBe(false);
    requestGoto('/pics/a.png', { line: 3 });
    renderPane('/pics/a.png');
    expect(hasGoto('/pics/a.png')).toBe(false);
  });

  it('leaves a position for an editor file alone', () => {
    requestGoto('/work/app.ts', { line: 3 });
    renderPane('/work/app.ts');
    expect(hasGoto('/work/app.ts')).toBe(true);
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

  it('leave the Read view without a bar of its own: one set of crumbs for the pane', () => {
    renderPane('/p/a.md', { mode: 'read', onOpenFile: () => {} });
    expect(screen.getAllByRole('navigation', { name: 'File path' })).toHaveLength(1);
    expect(screen.getByTestId('mock-markdown').getAttribute('data-embedded')).toBe('true');
  });
});
