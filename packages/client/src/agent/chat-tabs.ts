// ── Which terminals this device shows as chat ─────────────────────────────────
//
// Kept per device, as an array of tabs, each with the nonce of its terminal: ids are recycled, and a
// chat over the next terminal under the id would hide that the first has closed. The main window and the
// detached ones share the storage, so every write is one change applied to what is stored NOW: a
// window's whole copy would undo what another had changed since.

import { isTabId, type TabMeta } from '@palmux/shared';

const KEY = 'palmux-chat-tabs';

/** By tab id, the terminal's nonce: undefined while nothing has said which terminal it is. */
export type ChatTabs = ReadonlyMap<string, string | undefined>;

/** What is stored of one tab: its id alone while its terminal has no name. */
function parseChat(raw: unknown): Array<[id: string, nonce: string | undefined]> {
  if (isTabId(raw)) return [[raw, undefined]];
  const { id, nonce } = (raw ?? {}) as { id?: unknown; nonce?: unknown };
  return isTabId(id) && typeof nonce === 'string' ? [[id, nonce]] : [];
}

/** The stored tabs, or null when storage cannot be read. */
function stored(): Map<string, string | undefined> | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    return null;
  }
  try {
    const tabs: unknown = JSON.parse(raw ?? '[]');
    return new Map(Array.isArray(tabs) ? tabs.flatMap(parseChat) : []);
  } catch {
    return new Map();
  }
}

/** Take the change to what is stored; `held` stands in for it where nothing can be. */
function change(held: ChatTabs, edit: (tabs: Map<string, string | undefined>) => void): ChatTabs {
  const tabs = stored() ?? new Map(held);
  edit(tabs);
  const entries = [...tabs].map(([id, nonce]) => (nonce === undefined ? id : { id, nonce }));
  try {
    localStorage.setItem(KEY, JSON.stringify(entries));
  } catch {
    /* private mode / quota: the choice lasts as long as the window */
  }
  return tabs;
}

export const readChatTabs = (): ChatTabs => stored() ?? new Map();

/** Whether `tab` is shown as chat. What another window stored can be about the terminal that had the id
 *  before, or the one that has it by now: with both named, only its own counts. */
export function isChatTab(chats: ChatTabs, { id, nonce }: Pick<TabMeta, 'id' | 'nonce'>): boolean {
  const kept = chats.get(id);
  return chats.has(id) && (kept === undefined || nonce === undefined || kept === nonce);
}

/** Show this terminal as chat, or as a terminal again. Returns the tabs to hold from now on. */
export const writeChatTab = (
  held: ChatTabs,
  { id, nonce }: Pick<TabMeta, 'id' | 'nonce'>,
  on: boolean,
): ChatTabs => change(held, (tabs) => void (on ? tabs.set(id, nonce) : tabs.delete(id)));

/**
 * Take a new list of the tabs: a chat ends with its terminal, also when another one has the id by now,
 * and one of a terminal nothing had named is the listed one's from here on. `isPending`: this window
 * asked for a terminal under the id, which the list does not have yet. A list that names no terminals
 * (an older server) says only whether there is one. Returns `held` itself when nothing changes.
 */
export function settleChatTabs(
  held: ChatTabs,
  listed: readonly TabMeta[],
  isPending: (id: string) => boolean,
): ChatTabs {
  const terminals = new Map(
    listed.filter(({ kind }) => kind === 'terminal').map(({ id, nonce }) => [id, nonce]),
  );
  /** The nonce it goes on with, or null when it is over. */
  const settled = (id: string, nonce: string | undefined): string | undefined | null => {
    if (!terminals.has(id)) return isPending(id) ? nonce : null;
    const now = terminals.get(id);
    if (nonce === undefined || now === undefined) return nonce ?? now;
    return nonce === now ? nonce : null;
  };
  const changed = [...held].filter(([id, nonce]) => settled(id, nonce) !== nonce);
  if (changed.length === 0) return held;
  return change(held, (tabs) => {
    for (const [id, nonce] of changed) {
      // Another window may have chosen again since, for the terminal that is there now.
      if (!tabs.has(id) || tabs.get(id) !== nonce) continue;
      const next = settled(id, nonce);
      if (next === null) tabs.delete(id);
      else tabs.set(id, next);
    }
  });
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
