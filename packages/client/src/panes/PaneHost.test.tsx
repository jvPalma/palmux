// PaneHost keeps every non-terminal tab mounted and positions it by rect. A review
// tab gets the review pane, told whether it is shown and whether its pane has
// focus, and no other kind's pane stands in for it. The pane's own behaviour
// (a hidden review issues no request) is ReviewPane.test.tsx; what only the host
// can get wrong is handing it the right signals.

import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabMeta } from '@palmux/shared';
import { PaneHost } from './PaneHost';

vi.mock('./WebPane', () => ({ WebPane: () => <div data-testid="mock-web" /> }));
vi.mock('./DashboardTab', () => ({ DashboardTab: () => <div data-testid="mock-dashboard" /> }));
vi.mock('./EditorPane', () => ({ EditorPane: () => <div data-testid="mock-editor" /> }));
// What a file or markdown pane is handed for its path menus: the host's open, and a focus of ITS pane.
const pathMenu = vi.hoisted(() => ({
  seen: [] as { kind: string; onOpenFile: unknown; onFocusPane: (() => void) | undefined }[],
}));
vi.mock('./MarkdownPane', () => ({
  MarkdownPane: (p: { onOpenFile?: unknown; onFocusPane?: () => void }) => {
    pathMenu.seen.push({ kind: 'markdown', onOpenFile: p.onOpenFile, onFocusPane: p.onFocusPane });
    return <div data-testid="mock-markdown" />;
  },
}));
vi.mock('./FileTabPane', () => ({
  FileTabPane: (p: { onOpenFile?: unknown; onFocusPane?: () => void }) => {
    pathMenu.seen.push({ kind: 'file', onOpenFile: p.onOpenFile, onFocusPane: p.onFocusPane });
    return <div data-testid="mock-file" />;
  },
}));

const reviewProps = vi.hoisted(() => ({
  seen: [] as { id: string; url: string | undefined; visible: boolean; focused: boolean }[],
}));
vi.mock('../review/ReviewPane', () => ({
  ReviewPane: (p: { tab: TabMeta; visible: boolean; focused: boolean }) => {
    reviewProps.seen.push({
      id: p.tab.id,
      url: p.tab.url,
      visible: p.visible,
      focused: p.focused,
    });
    return <div data-testid={`mock-review-${p.tab.id}`} />;
  },
}));

const rectCssSpy = vi.hoisted(() => vi.fn());
vi.mock('../session/pane-grid', async (orig) => {
  const real = await orig<typeof import('../session/pane-grid')>();
  rectCssSpy.mockImplementation(real.rectCss);
  return { ...real, rectCss: rectCssSpy };
});

const noop = () => {};
const none: never[] = [];

function renderHost(
  tabs: TabMeta[],
  rects: Record<string, { left: number; top: number; width: number; height: number }>,
  focusedId: string | null = null,
) {
  return render(
    <PaneHost
      tabs={tabs}
      rects={rects}
      bodyOffset={false}
      focusedId={focusedId}
      inSplit={false}
      webApps={none}
      quickLinks={none}
      onCreate={noop}
      onUpdateQuickLinks={noop}
      onChangeUrl={noop}
      onDirtyChange={noop}
      onFocus={noop}
    />,
  );
}

const review: TabMeta = { id: '3', kind: 'review', url: 'changes:/work/palmux' };
const full = { left: 0, top: 0, width: 100, height: 100 };

const lastSeen = (id: string) => reviewProps.seen.filter((s) => s.id === id).at(-1);

beforeEach(() => {
  pathMenu.seen.length = 0;
  reviewProps.seen.length = 0;
  rectCssSpy.mockClear();
});

describe('review tabs', () => {
  it('renders the review pane for the tab, positioned by its rect', () => {
    renderHost([review], { '3': full });
    const pane = screen.getByTestId('mock-review-3').parentElement!;
    expect(pane.classList.contains('hidden')).toBe(false);
    expect(pane.style.width).toBe('100%');
    expect(lastSeen('3')?.url).toBe('changes:/work/palmux');
    // No other kind's pane stands in for it.
    for (const id of ['mock-web', 'mock-dashboard', 'mock-editor', 'mock-markdown', 'mock-file']) {
      expect(screen.queryByTestId(id)).toBeNull();
    }
  });

  it('passes `shown` as visible: a review shown in a pane is visible, one shown in none is not', () => {
    const { rerender } = renderHost([review], { '3': full });
    expect(lastSeen('3')?.visible).toBe(true);

    rerender(
      <PaneHost
        tabs={[review]}
        rects={{}}
        bodyOffset={false}
        focusedId={null}
        inSplit={false}
        webApps={none}
        quickLinks={none}
        onCreate={noop}
        onUpdateQuickLinks={noop}
        onChangeUrl={noop}
        onDirtyChange={noop}
        onFocus={noop}
      />,
    );
    // Still mounted and hidden: the pane keeps its scroll and its loaded files.
    expect(screen.getByTestId('mock-review-3').parentElement?.classList.contains('hidden')).toBe(
      true,
    );
    expect(lastSeen('3')?.visible).toBe(false);
  });

  it('passes focus from the focused id', () => {
    renderHost(
      [review, { id: '4', kind: 'review', url: 'staged:/work/palmux' }],
      { '3': full, '4': full },
      '4',
    );
    expect(lastSeen('3')?.focused).toBe(false);
    expect(lastSeen('4')?.focused).toBe(true);
  });

  it('keeps one pane per review tab beside other kinds', () => {
    renderHost(
      [
        review,
        { id: '4', kind: 'review', url: 'staged:/work/palmux' },
        { id: '5', kind: 'web', url: 'https://a.dev' },
      ],
      {},
    );
    expect(screen.getByTestId('mock-review-3')).toBeTruthy();
    expect(screen.getByTestId('mock-review-4')).toBeTruthy();
    expect(screen.getAllByTestId('mock-web')).toHaveLength(1);
  });
});

describe('body offset', () => {
  // With strips, each rect is a pane's and the body starts below that pane's strip. The offset
  // is a `calc` over a token, which happy-dom's style parser refuses to keep, so what is pinned
  // is that the host asks `rectCss` for it; the CSS string itself is pane-grid.test.ts.
  it('starts the body below the pane strip when the rects are panes', () => {
    const pane = { left: 50, top: 0, width: 50, height: 100 };
    render(
      <PaneHost
        tabs={[review]}
        rects={{ '3': pane }}
        bodyOffset
        focusedId={null}
        inSplit
        webApps={none}
        quickLinks={none}
        onCreate={noop}
        onUpdateQuickLinks={noop}
        onChangeUrl={noop}
        onDirtyChange={noop}
        onFocus={noop}
      />,
    );
    expect(rectCssSpy).toHaveBeenCalledWith(pane, true);
    expect(screen.getByTestId('mock-review-3').parentElement!.style.left).toBe('50%');
  });

  it('uses the rect as it is without strips (the mobile layer)', () => {
    renderHost([review], { '3': full });
    expect(rectCssSpy).toHaveBeenCalledWith(full, false);
    const pane = screen.getByTestId('mock-review-3').parentElement!;
    expect(pane.style.top).toBe('0%');
    expect(pane.style.height).toBe('100%');
  });
});

describe('path menus', () => {
  const fileTab: TabMeta = { id: '6', kind: 'editor', url: '/work/a.md' };
  const mdTab: TabMeta = { id: '7', kind: 'markdown', url: '/work/b.md' };

  it('hands a file tab and a markdown tab the open of the host, and a focus of their own pane', () => {
    const onOpenFile = vi.fn();
    const onFocus = vi.fn();
    render(
      <PaneHost
        tabs={[fileTab, mdTab]}
        rects={{ '6': full, '7': full }}
        bodyOffset={false}
        focusedId={null}
        inSplit={false}
        webApps={none}
        quickLinks={none}
        onCreate={noop}
        onUpdateQuickLinks={noop}
        onChangeUrl={noop}
        onDirtyChange={noop}
        onFocus={onFocus}
        onOpenFile={onOpenFile}
      />,
    );
    const file = pathMenu.seen.find((s) => s.kind === 'file');
    const markdown = pathMenu.seen.find((s) => s.kind === 'markdown');
    expect(file?.onOpenFile).toBe(onOpenFile);
    expect(markdown?.onOpenFile).toBe(onOpenFile);
    // A menu that opens focuses the pane it is in, whichever pane that is.
    markdown?.onFocusPane?.();
    expect(onFocus).toHaveBeenLastCalledWith('7');
    file?.onFocusPane?.();
    expect(onFocus).toHaveBeenLastCalledWith('6');
  });
});
