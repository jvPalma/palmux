// A relative .md link followed in a FILE tab's Read view, through the real FileTabPane, FilePane and
// MarkdownPane. A file tab is an editor: the link used to retarget it with updateTab, so with A.md and
// B.md both open, following A's link to B put a second editor over B, and whichever saved last won.
// Now it is the host's open, from A's pane, which shows B's own tab (App.test.tsx holds that part).
// Its own file, because PaneHost.test.tsx mocks the three panes to read what they are handed.

import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabMeta } from '@palmux/shared';
import { PaneHost } from './PaneHost';

vi.mock('./WebPane', () => ({ WebPane: () => <div data-testid="mock-web" /> }));
vi.mock('./DashboardTab', () => ({ DashboardTab: () => <div data-testid="mock-dashboard" /> }));
vi.mock('./EditorPane', () => ({ EditorPane: () => <div data-testid="mock-editor" /> }));
vi.mock('../review/ReviewPane', () => ({ ReviewPane: () => <div data-testid="mock-review" /> }));
vi.mock('./markdown-render', () => ({
  renderMarkdown: () => Promise.resolve('<a href="./B.md" data-md-path="/work/B.md">to B</a>'),
}));

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => '[to B](./B.md)',
      json: async () => ({}),
    })),
  );
});
afterEach(() => vi.unstubAllGlobals());

const noop = () => {};
const none: never[] = [];
const full = { left: 0, top: 0, width: 100, height: 100 };

describe("a link in a file tab's Read view", () => {
  it('opens the target through the host from its own pane, with A.md and B.md both open, and never retargets A', async () => {
    const a: TabMeta = { id: '5', kind: 'editor', url: '/work/A.md' };
    const b: TabMeta = { id: '6', kind: 'editor', url: '/work/B.md' };
    const onOpenFile = vi.fn();
    const onFocus = vi.fn();
    const onChangeUrl = vi.fn();
    render(
      <PaneHost
        tabs={[a, b]}
        rects={{ '5': full }}
        bodyOffset={false}
        focusedId="5"
        inSplit={false}
        webApps={none}
        quickLinks={none}
        onCreate={noop}
        onUpdateQuickLinks={noop}
        onChangeUrl={onChangeUrl}
        onDirtyChange={noop}
        onFocus={onFocus}
        onOpenFile={onOpenFile}
      />,
    );
    const links = await screen.findAllByText('to B');
    // B's own Read view draws the same link: follow the one in A's.
    const inA = links.find((l) =>
      l.closest('[data-testid="file-pane"]')?.querySelector('[title="/work/A.md"]'),
    );
    expect(inA).toBeTruthy();
    fireEvent.click(inA!, { button: 0 });
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onOpenFile).toHaveBeenCalledWith('/work/B.md');
    expect(onFocus).toHaveBeenCalledWith('5');
    expect(onChangeUrl).not.toHaveBeenCalled();
  });
});
