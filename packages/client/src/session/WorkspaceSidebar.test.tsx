// The desktop's tab list: what it draws, and what a click or a drag hands to App. The drop rules are
// `drawer-tree.ts`'s and are tested there; here the question is which row and edge a pointer names.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { parse } from 'postcss';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TabGroup, TabMeta } from '@palmux/shared';
import { TAB_DND_TYPE } from './SessionTabs';
import {
  readSidebarOpen,
  SIDEBAR_DND_TYPE,
  WorkspaceSidebar,
  writeSidebarOpen,
  type WorkspaceSidebarProps,
} from './WorkspaceSidebar';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

const GROUP: TabGroup = { id: 'gaaaaa', name: 'api', color: 'blue' };
// Strip order, which is not id order.
const TABS: TabMeta[] = [
  { id: '3', kind: 'terminal', title: 'zsh' },
  { id: '0', kind: 'terminal', title: 'server', groupId: GROUP.id },
  { id: '2', kind: 'web', url: 'http://localhost:5173/', groupId: GROUP.id },
  { id: '1', kind: 'editor', url: '/work/app/notes.md', color: 'red' },
];

const show = (over: Partial<WorkspaceSidebarProps> = {}) => {
  const props: WorkspaceSidebarProps = {
    tabs: TABS,
    groups: [GROUP],
    collapsedGroups: new Set(),
    activeIds: ['3'],
    current: '3',
    onSelect: vi.fn(),
    onMoveTab: vi.fn(),
    onMoveGroup: vi.fn(),
    onToggleGroup: vi.fn(),
    onTabMenu: vi.fn(),
    ...over,
  };
  const view = render(<WorkspaceSidebar {...props} />);
  return { props, view };
};

const row = (id: string) => screen.getByTestId(`sidebar-tab-${id}`);
const header = () => screen.getByTestId(`sidebar-group-${GROUP.id}`);
const keys = () =>
  [...screen.getByTestId('sidebar-list').querySelectorAll<HTMLElement>('[data-row-key]')].map(
    (el) => el.dataset['rowKey'],
  );

describe('the rows', () => {
  it('lists the tabs in strip order, each group’s under its header', () => {
    show();
    expect(screen.getByRole('complementary', { name: 'Sidebar' })).toBeInTheDocument();
    expect(keys()).toEqual(['t:3', 'g:gaaaaa', 't:0', 't:2', 't:1']);
    expect(row('3')).toHaveTextContent('zsh');
    expect(row('2')).toHaveTextContent('localhost');
    expect(header()).toHaveTextContent('api');
    expect(
      within(screen.getByTestId(`sidebar-cluster-${GROUP.id}`)).getAllByTestId(/^sidebar-tab-/),
    ).toEqual([row('0'), row('2')]);
  });

  // App hands over what this window shows, but the group list is the server's whole one.
  it('draws no header for a group whose tabs are all in another window', () => {
    show({ tabs: TABS.filter((t) => t.groupId === undefined) });
    expect(keys()).toEqual(['t:3', 't:1']);
  });

  it('shows the kind icon on every row, a terminal’s too, and the tab’s colour as a dot', () => {
    show();
    for (const { id } of TABS) expect(row(id).querySelector('svg'), id).not.toBeNull();
    expect(row('1').style.getPropertyValue('--tab-accent')).toBe('var(--tab-c-red)');
    expect(row('3').style.getPropertyValue('--tab-accent')).toBe('');
  });

  it('puts the attention mark, with its message, in the row’s name', () => {
    show({
      tabs: [
        { id: '3', kind: 'terminal', title: 'zsh' },
        {
          id: '0',
          kind: 'terminal',
          title: 'claude',
          attention: { state: 'waiting', message: 'Permission: Bash' },
        },
      ],
    });
    expect(row('0')).toHaveAccessibleName('claude Waiting: Permission: Bash');
    expect(within(row('3')).queryByTestId('attention-mark')).toBeNull();
  });

  it('names a preview tab as one', () => {
    show({ tabs: [{ id: '1', kind: 'editor', url: '/work/a.ts', preview: true }] });
    expect(row('1')).toHaveAccessibleName('a.ts, preview');
  });

  it('marks what each pane shows, and says which one has the focus', () => {
    show({ activeIds: ['0', '1'], current: '1' });
    const on = TABS.filter(({ id }) => row(id).classList.contains('active')).map(({ id }) => id);
    expect(on).toEqual(['0', '1']);
    expect(row('1')).toHaveAttribute('aria-current', 'true');
    expect(row('0')).not.toHaveAttribute('aria-current');
  });

  it('selects the tab a click or a key names', async () => {
    const { props } = show();
    await userEvent.click(row('2'));
    expect(props.onSelect).toHaveBeenLastCalledWith('2');
    row('1').focus();
    await userEvent.keyboard('{Enter}');
    expect(props.onSelect).toHaveBeenLastCalledWith('1');
    expect(props.onSelect).toHaveBeenCalledTimes(2);
  });

  it('opens the tab menu at the pointer, instead of the browser’s', () => {
    const { props } = show();
    const event = createEvent.contextMenu(row('2'), { clientX: 40, clientY: 90 });
    fireEvent(row('2'), event);
    expect(event.defaultPrevented).toBe(true);
    expect(props.onTabMenu).toHaveBeenCalledWith('2', { x: 40, y: 90 });
  });
});

describe('a group', () => {
  it('folds: the header stays with its count, the members go', () => {
    show({ collapsedGroups: new Set([GROUP.id]) });
    expect(keys()).toEqual(['t:3', 'g:gaaaaa', 't:1']);
    expect(header()).toHaveAttribute('aria-expanded', 'false');
    expect(header()).toHaveTextContent('2');
  });

  it('asks App to fold or unfold it, and selects nothing', async () => {
    const { props } = show();
    expect(header()).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(header());
    expect(props.onToggleGroup).toHaveBeenCalledWith(GROUP.id);
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it('wears its colour, or the accent when it has none', () => {
    show();
    const cluster = screen.getByTestId(`sidebar-cluster-${GROUP.id}`);
    expect(cluster.style.getPropertyValue('--group-accent')).toBe('var(--tab-c-blue)');
    expect(cluster.style.getPropertyValue('--group-ink')).toBe('var(--tab-c-blue-ink)');
    cleanup();
    show({ groups: [{ id: GROUP.id, color: '' }] });
    expect(
      screen.getByTestId(`sidebar-cluster-${GROUP.id}`).style.getPropertyValue('--group-accent'),
    ).toBe('');
    expect(header()).toHaveTextContent('group');
  });
});

describe('the attention counts', () => {
  const marked = (states: [string, NonNullable<TabMeta['attention']>['state']][]): TabMeta[] =>
    states.map(([id, state]) => ({ id, kind: 'terminal', title: `t${id}`, attention: { state } }));

  it('says how many tabs wait and how many are done, and a click goes to the first in strip order', async () => {
    const { props } = show({
      groups: [],
      tabs: marked([
        ['5', 'working'],
        ['4', 'waiting'],
        ['1', 'done'],
        ['2', 'waiting'],
      ]),
    });
    const waiting = screen.getByRole('button', { name: '2 waiting' });
    expect(waiting).toBe(screen.getByTestId('sidebar-waiting'));
    await userEvent.click(waiting);
    expect(props.onSelect).toHaveBeenLastCalledWith('4');
    await userEvent.click(screen.getByRole('button', { name: '1 done' }));
    expect(props.onSelect).toHaveBeenLastCalledWith('1');
  });

  it('reaches a waiting tab inside a folded group', async () => {
    const { props } = show({
      collapsedGroups: new Set([GROUP.id]),
      tabs: TABS.map((t) => (t.id === '0' ? { ...t, attention: { state: 'waiting' } } : t)),
    });
    await userEvent.click(screen.getByTestId('sidebar-waiting'));
    expect(props.onSelect).toHaveBeenCalledWith('0');
  });

  it('draws no count for a state no tab is in: a bell and working are not counted', () => {
    show({
      groups: [],
      tabs: marked([
        ['1', 'bell'],
        ['2', 'working'],
        ['3', 'none'],
      ]),
    });
    expect(screen.queryByTestId('sidebar-waiting')).toBeNull();
    expect(screen.queryByTestId('sidebar-done')).toBeNull();
  });
});

// ── Drag ─────────────────────────────────────────────────────────────────────
//
// Every row is 24px on a 30px pitch, so there are gaps between them, and the list goes on below the
// last one.

const ROW_H = 24;
const PITCH = 30;

const layOutRows = () =>
  vi
    .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockImplementation(function (this: HTMLElement) {
      const at = keys().indexOf(this.dataset['rowKey']);
      const top = at === -1 ? 0 : at * PITCH;
      const height = at === -1 ? 600 : ROW_H;
      return new DOMRect(0, top, 240, height);
    });

/** A drag's data store, as the browser keeps it: readable on the drop, only its types before. */
const dataStore = (initial: Record<string, string> = {}) => {
  const data = new Map(Object.entries(initial));
  return {
    get types() {
      return [...data.keys()];
    },
    setData: (type: string, value: string) => void data.set(type, value),
    getData: (type: string) => data.get(type) ?? '',
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
  };
};
type Store = ReturnType<typeof dataStore>;

/** happy-dom drops the coordinates of a DragEvent's init, so they are set on the event. */
const fireDrag = (
  type: 'dragstart' | 'dragenter' | 'dragover' | 'dragleave' | 'drop' | 'dragend',
  target: Element,
  dataTransfer: Store,
  clientY = 0,
  relatedTarget: Element | null = null,
): Event => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { dataTransfer, clientX: 20, clientY, relatedTarget });
  fireEvent(target, event);
  return event;
};

const list = () => screen.getByTestId('sidebar-list');
/** A pointer over the row at `key`, `part` of the way down it. */
const yIn = (key: string, part: number) => keys().indexOf(key) * PITCH + part * ROW_H;

const drag = (key: string): Store => {
  layOutRows();
  const store = dataStore();
  const source = list().querySelector(`[data-row-key="${key}"]`);
  if (!source) throw new Error(`no row ${key}`);
  fireDrag('dragstart', source, store);
  return store;
};

describe('dragging a row', () => {
  it('carries its own type, so no pane opens a drop overlay for it', () => {
    show();
    const store = drag('t:3');
    expect(store.types).toEqual([SIDEBAR_DND_TYPE]);
    expect(store.types).not.toContain(TAB_DND_TYPE);
    expect(store.effectAllowed).toBe('move');
  });

  it('onto the middle of a group header joins the group', () => {
    const { props } = show();
    const store = drag('t:3');
    const over = fireDrag('dragover', header(), store, yIn('g:gaaaaa', 0.5));
    expect(over.defaultPrevented).toBe(true);
    expect(store.dropEffect).toBe('move');
    expect(header()).toHaveClass('drop-inside');
    fireDrag('drop', header(), store, yIn('g:gaaaaa', 0.5));
    expect(props.onMoveTab).toHaveBeenCalledTimes(1);
    expect(props.onMoveTab).toHaveBeenCalledWith('3', { target: 'g:gaaaaa', position: 'inside' });
    expect(props.onMoveGroup).not.toHaveBeenCalled();
    expect(header()).not.toHaveClass('drop-inside');
  });

  it('onto a row’s half lands before or after it, with the line on that edge', () => {
    const { props } = show();
    const store = drag('t:3');
    fireDrag('dragover', row('1'), store, yIn('t:1', 0.75));
    expect(row('1')).toHaveClass('drop-after');
    fireDrag('dragover', row('0'), store, yIn('t:0', 0.25));
    expect(row('1')).not.toHaveClass('drop-after');
    expect(row('0')).toHaveClass('drop-before');
    fireDrag('drop', row('0'), store, yIn('t:0', 0.25));
    expect(props.onMoveTab).toHaveBeenCalledWith('3', { target: 't:0', position: 'before' });
  });

  it('accepts the first `dragenter`, which is all a browser sends the row it just reached', () => {
    show();
    const store = drag('t:3');
    expect(fireDrag('dragenter', row('1'), store, yIn('t:1', 0.75)).defaultPrevented).toBe(true);
    expect(row('1')).toHaveClass('drop-after');
  });

  it('beside a group header lands beside the whole block, and the line is the block’s', () => {
    const { props } = show();
    const store = drag('t:1');
    const cluster = screen.getByTestId(`sidebar-cluster-${GROUP.id}`);
    fireDrag('dragover', header(), store, yIn('g:gaaaaa', 0.1));
    expect(cluster).toHaveClass('drop-before');
    expect(header()).not.toHaveClass('drop-inside');
    fireDrag('drop', header(), store, yIn('g:gaaaaa', 0.1));
    expect(props.onMoveTab).toHaveBeenCalledWith('1', { target: 'g:gaaaaa', position: 'before' });
  });

  it('below the last row leaves the group for the end of the list', () => {
    const { props } = show();
    const store = drag('t:0');
    expect(screen.getByTestId('sidebar-root-drop')).toHaveTextContent('Drop here to ungroup');
    fireDrag('dragover', list(), store, 500);
    expect(screen.getByTestId('sidebar-root-drop')).toHaveClass('drop-inside');
    fireDrag('drop', list(), store, 500);
    expect(props.onMoveTab).toHaveBeenCalledWith('0', { target: null, position: 'inside' });
    expect(screen.getByTestId('sidebar-root-drop')).toHaveTextContent('');
  });

  it('moves a whole group by its header', () => {
    const { props } = show();
    const store = drag('g:gaaaaa');
    fireDrag('dragover', row('1'), store, yIn('t:1', 0.75));
    fireDrag('drop', row('1'), store, yIn('t:1', 0.75));
    expect(props.onMoveGroup).toHaveBeenCalledWith(GROUP.id, { target: 't:1', position: 'after' });
    expect(props.onMoveTab).not.toHaveBeenCalled();
  });

  it.each<[string, string, string, number]>([
    ['a tab on itself', 't:3', 't:3', 0.25],
    ['a tab where it already is', 't:3', 'g:gaaaaa', 0.1],
    ['a group into its own member', 'g:gaaaaa', 't:2', 0.75],
  ])('refuses %s: no line, no drop cursor, and nothing is sent', (_, from, to, part) => {
    const { props } = show();
    const store = drag(from);
    const target = to === 'g:gaaaaa' ? header() : row(to.slice(2));
    const over = fireDrag('dragover', target, store, yIn(to, part));
    expect(over.defaultPrevented).toBe(false);
    expect(list().querySelector('.drop-before, .drop-after, .drop-inside')).toBeNull();
    fireDrag('drop', target, store, yIn(to, part));
    expect(props.onMoveTab).not.toHaveBeenCalled();
    expect(props.onMoveGroup).not.toHaveBeenCalled();
  });

  it('forgets the last place once the pointer leaves the list', () => {
    const { props } = show();
    const store = drag('t:3');
    fireDrag('dragover', row('1'), store, yIn('t:1', 0.75));
    fireDrag('dragleave', list(), store, 0, document.body);
    expect(list().querySelector('.drop-after')).toBeNull();
    fireDrag('drop', list(), store, yIn('t:1', 0.75));
    expect(props.onMoveTab).not.toHaveBeenCalled();
  });

  it('ends when it is let go of elsewhere', () => {
    show();
    const store = drag('t:3');
    expect(row('3')).toHaveClass('dragging');
    fireDrag('dragend', row('3'), store);
    expect(row('3')).not.toHaveClass('dragging');
    expect(screen.getByTestId('sidebar-root-drop')).toHaveTextContent('');
  });

  // A row that unmounts mid-drag fires no `dragend`.
  it('ends when a broadcast takes the dragged tab away', () => {
    const { props, view } = show();
    const store = drag('t:3');
    view.rerender(<WorkspaceSidebar {...props} tabs={TABS.filter((t) => t.id !== '3')} />);
    expect(screen.getByTestId('sidebar-root-drop')).toHaveTextContent('');
    const over = fireDrag('dragover', row('1'), store, yIn('t:1', 0.75));
    expect(over.defaultPrevented).toBe(false);
  });

  // Another window's sidebar, a tab pill and a file all reach this list's handlers.
  it.each([
    ['a row of another window’s sidebar', { [SIDEBAR_DND_TYPE]: 't:9' }],
    ['a tab pill', { [TAB_DND_TYPE]: '3' }],
    ['a file', { Files: '' }],
  ])('ignores %s', (_, data) => {
    const { props } = show();
    layOutRows();
    const store = dataStore(data);
    expect(fireDrag('dragover', row('1'), store, yIn('t:1', 0.75)).defaultPrevented).toBe(false);
    fireDrag('drop', row('1'), store, yIn('t:1', 0.75));
    expect(props.onMoveTab).not.toHaveBeenCalled();
    expect(list().querySelector('.drop-after')).toBeNull();
  });
});

describe('whether it is open', () => {
  it('is open until the device says otherwise, and remembers both answers', () => {
    expect(readSidebarOpen()).toBe(true);
    writeSidebarOpen(false);
    expect(localStorage.getItem('palmux-sidebar')).toBe('closed');
    expect(readSidebarOpen()).toBe(false);
    writeSidebarOpen(true);
    expect(localStorage.getItem('palmux-sidebar')).toBe('open');
    expect(readSidebarOpen()).toBe(true);
  });

  it('reads anything else as open', () => {
    localStorage.setItem('palmux-sidebar', 'sideways');
    expect(readSidebarOpen()).toBe(true);
  });

  it('survives storage that refuses', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(readSidebarOpen()).toBe(true);
    expect(() => writeSidebarOpen(false)).not.toThrow();
  });
});

// happy-dom has no layout, so the sizes are read from the sheet.
describe('workspace-sidebar.css', () => {
  const declsOf = (file: string, selector: string): Map<string, string> => {
    const found = new Map<string, string>();
    parse(readFileSync(join(__dirname, file), 'utf8')).walkRules((rule) => {
      if (!rule.selectors.includes(selector)) return;
      rule.walkDecls((d) => void found.set(d.prop, d.value));
    });
    return found;
  };
  const own = (selector: string) => declsOf('workspace-sidebar.css', selector);

  it('takes 240px of the row the panes are in, and never animates it', () => {
    expect(own('.workspace-sidebar').get('flex')).toBe('0 0 240px');
    expect(own('.workspace-sidebar').get('min-width')).toBe('0');
    expect(readFileSync(join(__dirname, 'workspace-sidebar.css'), 'utf8')).not.toMatch(
      /@keyframes|animation|transition:[^;]*(?:width|flex|all)/,
    );
  });

  it('draws 24px rows', () => {
    const root = declsOf('../index.css', ':root');
    expect(own('.ws-tab').get('height')).toBe('var(--ctl-h)');
    expect(own('.ws-group-head').get('height')).toBe('var(--ctl-h)');
    expect(root.get('--ctl-h')).toBe('24px');
  });

  it('is the strip’s own pill: the same tokens, the same values', () => {
    const strip = declsOf('../index.css', '.session-tabs');
    const tokens = ['border', 'fill', 'ring', 'text', 'hover'].map((name) => `--pill-${name}`);
    for (const token of [...tokens, '--cluster-pad']) {
      expect(strip.get(token), token).toBeTruthy();
      expect(own('.workspace-sidebar').get(token), token).toBe(strip.get(token));
    }
  });
});
