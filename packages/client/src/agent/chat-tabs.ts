// ── Which terminals this device shows as chat ─────────────────────────────────
//
// Kept per device, each by its nonce and not by the id of its tab: ids are recycled, and a chat over the
// next terminal under the id would hide that the first has closed. The main window and the detached ones
// share the storage, so every write is one change applied to what is stored NOW: a window's whole copy
// would undo what another had changed since.

import { isTabId, type TabMeta } from '@palmux/shared';

const KEY = 'palmux-chat-tabs';
/** One that closed while no window was open stays stored, so the oldest go. */
const MAX = 1000;

/** The terminals, by `nameOf`. */
export type ChatTabs = ReadonlySet<string>;
type Terminal = Pick<TabMeta, 'id' | 'nonce'>;

/** A terminal's nonce, or its id where the server names none. */
const nameOf = ({ id, nonce }: Terminal): string => nonce ?? id;

/** The stored names, or null when storage cannot be read. */
function stored(): Set<string> | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    return null;
  }
  try {
    const names: unknown = JSON.parse(raw ?? '[]');
    return new Set(Array.isArray(names) ? names.filter((name) => typeof name === 'string') : []);
  } catch {
    return new Set();
  }
}

/** Take the change to what is stored; `held` stands in for it where nothing can be. */
function change(held: ChatTabs, edit: (names: Set<string>) => void): ChatTabs {
  const names = stored() ?? new Set(held);
  edit(names);
  const kept = [...names].slice(-MAX);
  try {
    localStorage.setItem(KEY, JSON.stringify(kept));
  } catch {
    /* private mode / quota: the choice lasts as long as the window */
  }
  return new Set(kept);
}

export const readChatTabs = (): ChatTabs => stored() ?? new Set();

export const isChatTab = (chats: ChatTabs, tab: Terminal): boolean => chats.has(nameOf(tab));

/** Show this terminal as chat, or as a terminal again. Returns the terminals to hold from now on. */
export const writeChatTab = (held: ChatTabs, tab: Terminal, on: boolean): ChatTabs =>
  change(held, (names) => void (on ? names.add(nameOf(tab)) : names.delete(nameOf(tab))));

/**
 * Take a new list of the tabs: a chat ends with its terminal, which is one that the list `before` had
 * and this one has not. One that neither has can be still to come, but not one known by its id alone:
 * the next terminal under that id would be shown as chat. Returns `held` itself when nothing changes.
 */
export function settleChatTabs(
  held: ChatTabs,
  before: readonly TabMeta[],
  listed: readonly TabMeta[],
): ChatTabs {
  const open = new Set(listed.filter(({ kind }) => kind === 'terminal').map(nameOf));
  const known = new Set(before.map(nameOf));
  const closed = [...held].filter((name) => !open.has(name) && (known.has(name) || isTabId(name)));
  return closed.length === 0
    ? held
    : change(held, (names) => closed.forEach((name) => names.delete(name)));
}

/** Hear of a change made in another window: a write in this one fires no `storage` event. */
export function onChatTabsStored(cb: (tabs: ChatTabs) => void): () => void {
  const onStorage = (e: StorageEvent): void => {
    // A cleared storage names no key.
    if (e.key === KEY || e.key === null) cb(readChatTabs());
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}
