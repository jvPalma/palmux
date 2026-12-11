// A viewer chunk that failed to load once (a dropped connection, a deploy mid-session) must be
// fetched again by the next PDF opened, without a reload: React.lazy keeps a rejected import for
// the life of the page, so every PDF after the first failure showed the panel. Its own file, because
// the import has to fail exactly once, which FilePane.test.tsx's working mock cannot do.

import { render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { FilePane } from './FilePane';

const chunk = vi.hoisted(() => ({ attempts: 0, mounts: 0 }));
vi.mock('./PdfView', () => {
  chunk.attempts += 1;
  if (chunk.attempts === 1) {
    throw new Error('Failed to fetch dynamically imported module: /assets/PdfView-old.js');
  }
  return {
    PdfView: ({ path }: { path: string }) => {
      useEffect(() => {
        chunk.mounts += 1;
      }, []);
      return <div data-testid="mock-pdf" data-path={path} />;
    },
  };
});
vi.mock('./EditorPane', () => ({ EditorPane: () => <div data-testid="mock-editor" /> }));
vi.mock('./MarkdownPane', () => ({ MarkdownPane: () => <div data-testid="mock-markdown" /> }));
vi.mock('../terminal/download', () => ({ downloadLiteral: vi.fn(async () => null) }));

const pane = (path: string, mode: 'read' | 'edit' = 'read') => (
  <FilePane path={path} mode={mode} onMode={() => {}} fileViewers shown />
);

describe('a PDF viewer chunk that failed to load', () => {
  it('is imported again by the next PDF opened, and the loaded viewer is then kept', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = render(pane('/docs/a.pdf'));
    expect((await screen.findByTestId('file-pane-panel-reason')).textContent).toBe(
      'could not show this file here',
    );
    first.unmount();

    const second = render(pane('/docs/b.pdf'));
    await waitFor(() =>
      expect(screen.getByTestId('mock-pdf').getAttribute('data-path')).toBe('/docs/b.pdf'),
    );
    expect(screen.queryByTestId('file-pane-panel')).toBeNull();
    expect(chunk.mounts).toBe(1);

    // Once loaded, the viewer is one component for every pane: a re-render must not remount it
    // (a remount reloads the document), and a second PDF does not import it again.
    second.rerender(pane('/docs/b.pdf', 'edit'));
    render(pane('/docs/c.pdf'));
    await waitFor(() => expect(screen.getAllByTestId('mock-pdf')).toHaveLength(2));
    expect(chunk.mounts).toBe(2);
    expect(chunk.attempts).toBe(2);
  });
});
