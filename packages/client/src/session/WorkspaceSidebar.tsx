// The desktop's vertical tab list, on the window's left edge: every tab this window shows, in strip
// order, under its group, with how many terminals wait for the owner or have finished.
//
// It takes layout width like the dock, so App holds the terminals' resize across a toggle. It is
// the drawer's tree with a mouse for its input: the same nodes and drop rules (`drawer-tree.ts`),
// and the same two commits in App. The drag is HTML5's, under a data type of its own. A tab pill's
// type mounts the panes' drop overlays, and a row dragged here moves in the list, never into a pane.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, DragEvent, MouseEvent } from 'react';
import type { AttentionState, TabGroup, TabMeta } from '@palmux/shared';
import { Button } from '../ui';
import { AttentionMark } from '../ui/AttentionMark';
import { Icon } from '../ui/icons';
import {
  accepts,
  buildNodes,
  dropAt,
  hasNode,
  isGroupValue,
  ROOT_DROP,
  type DrawerDrop,
  type DrawerNode,
} from './drawer-tree';
import { displayTitle, kindIcon, tabColorInk, tabColorValue } from './tab-meta';
import './dock.css';
import './workspace-sidebar.css';

/** The drag type of a row, tab or group: its node value. */
export const SIDEBAR_DND_TYPE = 'application/x-palmux-sidebar';

const OPEN_KEY = 'palmux-sidebar';

/** Whether this device keeps the sidebar open. It starts open. */
export function readSidebarOpen(): boolean {
  try {
    return localStorage.getItem(OPEN_KEY) !== 'closed';
  } catch {
    return true;
  }
}

export function writeSidebarOpen(open: boolean): void {
  try {
    localStorage.setItem(OPEN_KEY, open ? 'open' : 'closed');
  } catch {
    /* private mode / quota — the sidebar just forgets between reloads */
  }
}

export interface WorkspaceSidebarProps {
  /** The tabs this window shows, in strip order. */
  tabs: readonly TabMeta[];
  groups: readonly TabGroup[];
  collapsedGroups: ReadonlySet<string>;
  /** The tab each pane shows. */
  activeIds: readonly string[];
  /** The focused pane's tab. */
  current: string;
  onSelect: (id: string) => void;
  /** A drop the tree accepts; a refused one calls nothing. */
  onMoveTab: (id: string, drop: DrawerDrop) => void;
  onMoveGroup: (groupId: string, drop: DrawerDrop) => void;
  onToggleGroup: (groupId: string) => void;
  /** A right-click on a tab, with where in the window it was. */
  onTabMenu: (id: string, at: { x: number; y: number }) => void;
}

interface Drag {
  /** The dragged node. */
  key: string;
  /** Where it would land now; null over a place that refuses it. */
  drop: DrawerDrop | null;
}

/** The counted states: a terminal in one of them has something for the owner to read. */
const COUNTED: readonly AttentionState[] = ['waiting', 'done'];

const idOf = (value: string): string => value.slice(2);

const sameDrop = (a: DrawerDrop | null, b: DrawerDrop | null): boolean =>
  a?.target === b?.target && a?.position === b?.position;

/** Where a pointer at `clientY` would drop, from the rows' own boxes. A gap belongs to the row
 *  below it, and everything under the last row is the top level. */
function dropUnder(list: HTMLElement, clientY: number): DrawerDrop {
  for (const row of list.querySelectorAll<HTMLElement>('[data-row-key]')) {
    const rect = row.getBoundingClientRect();
    if (clientY > rect.bottom) continue;
    const key = row.dataset['rowKey'] ?? '';
    return dropAt(rect, clientY, key, isGroupValue(key));
  }
  return ROOT_DROP;
}

export const WorkspaceSidebar = (props: WorkspaceSidebarProps) => {
  const { tabs, groups, collapsedGroups, activeIds, current } = props;
  const { onSelect, onMoveTab, onMoveGroup, onToggleGroup, onTabMenu } = props;
  const nodes = useMemo(() => buildNodes(tabs, groups), [tabs, groups]);
  const tabById = new Map(tabs.map((tab) => [tab.id, tab]));
  const groupById = new Map(groups.map((group) => [group.id, group]));

  // The ref is what the handlers read: a browser hides a drag's data until the drop, and a drop can
  // arrive before the render its last `dragover` asked for. The state draws it.
  const dragRef = useRef<Drag | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const putDrag = (next: Drag | null) => {
    dragRef.current = next;
    setDrag(next);
  };
  // A row that leaves the list while it is dragged fires no `dragend`.
  useEffect(() => {
    if (dragRef.current === null || hasNode(nodes, dragRef.current.key)) return;
    dragRef.current = null;
    setDrag(null);
  }, [nodes]);

  const dragOver = (e: DragEvent<HTMLElement>) => {
    const live = dragRef.current;
    if (live === null || !e.dataTransfer.types.includes(SIDEBAR_DND_TYPE)) return;
    const at = dropUnder(e.currentTarget, e.clientY);
    const drop = accepts(nodes, live.key, at) ? at : null;
    if (drop !== null) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    }
    if (!sameDrop(live.drop, drop)) putDrag({ key: live.key, drop });
  };
  const dragLeave = (e: DragEvent<HTMLElement>) => {
    const live = dragRef.current;
    if (live === null || e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    putDrag({ key: live.key, drop: null });
  };
  const commit = (e: DragEvent<HTMLElement>) => {
    const live = dragRef.current;
    putDrag(null);
    if (live === null || live.drop === null) return;
    if (e.dataTransfer.getData(SIDEBAR_DND_TYPE) !== live.key) return;
    e.preventDefault();
    if (isGroupValue(live.key)) onMoveGroup(idOf(live.key), live.drop);
    else onMoveTab(idOf(live.key), live.drop);
  };
  const dragProps = (key: string) => ({
    'data-row-key': key,
    draggable: true,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      e.dataTransfer.setData(SIDEBAR_DND_TYPE, key);
      e.dataTransfer.effectAllowed = 'move';
      putDrag({ key, drop: null });
    },
    onDragEnd: () => putDrag(null),
  });

  const markOf = (key: string | null): string =>
    drag?.drop && drag.drop.target === key ? ` drop-${drag.drop.position}` : '';
  const draggedClass = (key: string): string => (drag?.key === key ? ' dragging' : '');

  const renderTab = (key: string) => {
    const tab = tabById.get(idOf(key));
    if (!tab) return null;
    const title = displayTitle(tab);
    const accent = tabColorValue(tab.color);
    return (
      <li key={key}>
        <button
          className={`ws-tab${activeIds.includes(tab.id) ? ' active' : ''}${tab.preview ? ' preview' : ''}${draggedClass(key)}${markOf(key)}`}
          // Only a coloured tab sets it: the dot falls back to a neutral without one.
          style={accent ? ({ '--tab-accent': accent } as CSSProperties) : undefined}
          title={title}
          // A preview is never a terminal, so no attention mark is hidden by the label.
          aria-label={tab.preview ? `${title}, preview` : undefined}
          aria-current={tab.id === current ? 'true' : undefined}
          data-testid={`sidebar-tab-${tab.id}`}
          onClick={() => onSelect(tab.id)}
          onContextMenu={(e: MouseEvent) => {
            e.preventDefault();
            onTabMenu(tab.id, { x: e.clientX, y: e.clientY });
          }}
          {...dragProps(key)}
        >
          <span className="ws-dot" aria-hidden="true" />
          <Icon name={kindIcon(tab.kind)} size={14} />
          <span className="ws-title">{title}</span>
          <AttentionMark attention={tab.attention} />
        </button>
      </li>
    );
  };

  const renderGroup = ({ value: key, children: members = [] }: DrawerNode) => {
    const group = groupById.get(idOf(key));
    if (!group) return null;
    const collapsed = collapsedGroups.has(group.id);
    const accent = tabColorValue(group.color);
    // Beside the header means beside the whole block, so that line is the block's.
    const mark = markOf(key);
    const inside = mark === ' drop-inside';
    return (
      <li
        key={key}
        className={`ws-group${inside ? '' : mark}`}
        style={
          accent
            ? ({
                '--group-accent': accent,
                '--group-ink': tabColorInk(group.color),
              } as CSSProperties)
            : undefined
        }
        data-testid={`sidebar-cluster-${group.id}`}
      >
        <button
          className={`ws-group-head${draggedClass(key)}${inside ? mark : ''}`}
          aria-expanded={!collapsed}
          data-testid={`sidebar-group-${group.id}`}
          onClick={() => onToggleGroup(group.id)}
          {...dragProps(key)}
        >
          <Icon name={collapsed ? 'chevron-right' : 'chevron-down'} size={12} />
          <span className="ws-title">{group.name || 'group'}</span>
          <span className="ws-group-count">{members.length}</span>
        </button>
        {!collapsed && (
          <ul className="ws-rows">{members.map((member) => renderTab(member.value))}</ul>
        )}
      </li>
    );
  };

  return (
    <aside className="workspace-sidebar" aria-label="Sidebar" data-testid="workspace-sidebar">
      <div className="dock-head">
        <span className="dock-title">Tabs</span>
        {COUNTED.map((state) => {
          const marked = tabs.filter((tab) => tab.attention?.state === state);
          const first = marked[0];
          return (
            first && (
              <Button
                key={state}
                size="sm"
                aria-label={`${marked.length} ${state}`}
                title={`Go to the first ${state} tab`}
                data-testid={`sidebar-${state}`}
                onClick={() => onSelect(first.id)}
              >
                <AttentionMark attention={{ state }} />
                {marked.length} {state}
              </Button>
            )
          );
        })}
      </div>
      {/* The drag is resolved from the pointer's height over the whole list, so a gap between two
          rows and the space under the last one are targets too. `dragenter` as well: it is all a
          browser sends the element a drag has just reached. */}
      <div
        className="ws-list"
        data-testid="sidebar-list"
        onDragEnter={dragOver}
        onDragOver={dragOver}
        onDragLeave={dragLeave}
        onDrop={commit}
      >
        <ul className="ws-rows">
          {nodes.map((node) =>
            isGroupValue(node.value) ? renderGroup(node) : renderTab(node.value),
          )}
        </ul>
        {/* Always there, so a list whose every tab is in a group still has a place outside them. */}
        <div className={`ws-root-drop${markOf(null)}`} data-testid="sidebar-root-drop">
          {drag && 'Drop here to ungroup'}
        </div>
      </div>
    </aside>
  );
};
