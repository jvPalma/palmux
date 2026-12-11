// A PDF tab whose viewer chunk cannot load (a deploy replaced the hashed file, the network dropped)
// must fail inside its own pane. React.lazy throws the import's rejection during render, and the
// nearest boundary above a file pane used to be the one around the whole PaneHost: every editor
// beside it, unsaved text included, went with it. Its own file, because the rest of FilePane's tests
// mock ./PdfView module-wide with a working viewer.

import { fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { TabMeta } from '@palmux/shared';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { PaneHost } from './PaneHost';

vi.mock('./PdfView', () => {
  throw new Error('Failed to fetch dynamically imported module: /assets/PdfView-old.js');
});

const editors = vi.hoisted(() => ({ unmounted: [] as string[] }));
vi.mock('./EditorPane', () => ({
  EditorPane: ({ tabId }: { tabId: string }) => {
    useEffect(() => () => void editors.unmounted.push(tabId), [tabId]);
    return <textarea data-testid={`mock-editor-${tabId}`} defaultValue="" />;
  },
}));
vi.mock('./MarkdownPane', () => ({ MarkdownPane: () => <div data-testid="mock-markdown" /> }));
vi.mock('./WebPane', () => ({ WebPane: () => <div data-testid="mock-web" /> }));
vi.mock('./DashboardTab', () => ({ DashboardTab: () => <div data-testid="mock-dashboard" /> }));
vi.mock('../terminal/download', () => ({ downloadLiteral: vi.fn(async () => null) }));

const noop = () => {};
const none: never[] = [];
const full = { left: 0, top: 0, width: 100, height: 100 };

describe('a PDF viewer chunk that fails to load', () => {
  it('shows the panel in its own pane and leaves the editor beside it mounted, unsaved text and all', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const note: TabMeta = { id: '1', kind: 'editor' };
    const pdf: TabMeta = { id: '2', kind: 'editor', url: '/docs/a.pdf' };
    render(
      <ErrorBoundary label="Panes">
        <PaneHost
          tabs={[note, pdf]}
          rects={{ '1': full, '2': full }}
          bodyOffset={false}
          focusedId="1"
          inSplit={false}
          webApps={none}
          quickLinks={none}
          onCreate={noop}
          onUpdateQuickLinks={noop}
          onChangeUrl={noop}
          onDirtyChange={noop}
          onFocus={noop}
          fileViewers
        />
      </ErrorBoundary>,
    );
    fireEvent.change(screen.getByTestId('mock-editor-1'), { target: { value: 'unsaved text' } });

    expect((await screen.findByTestId('file-pane-panel-reason')).textContent).toBe(
      'could not show this file here',
    );
    expect(screen.getByTestId('file-pane-download')).toBeTruthy();
    expect(screen.queryByTestId('error-boundary')).toBeNull();
    expect((screen.getByTestId('mock-editor-1') as HTMLTextAreaElement).value).toBe('unsaved text');
    expect(editors.unmounted).toEqual([]);
  });
});
