// ── Which terminals this device shows as chat ─────────────────────────────────
//
// Kept per device, as an array of tab ids. The main window and the detached ones share the storage,
// so every write is one change applied to what is stored NOW: a window's whole copy would undo what
// another had changed since. Ids are recycled, so a closed terminal's has to go with it.

import { isTabId } from '@palmux/shared';

const KEY = 'palmux-chat-tabs';

type ChatTabs = ReadonlySet<string>;

/** The stored ids, or null when storage cannot be read. */
function stored(): Set<string> | null {
  let raw: string | null;
  try {
    raw = localStorage.getItem(KEY);
  } catch {
    return null;
  }
  try {
    const ids: unknown = JSON.parse(raw ?? '[]');
    return new Set(Array.isArray(ids) ? ids.filter(isTabId) : []);
  } catch {
    return new Set();
  }
}

/** Take the change to what is stored; `held` stands in for it where nothing can be. */
function change(held: ChatTabs, edit: (ids: Set<string>) => void): ChatTabs {
  const ids = stored() ?? new Set(held);
  edit(ids);
  try {
    localStorage.setItem(KEY, JSON.stringify([...ids]));
  } catch {
    /* private mode / quota: the choice lasts as long as the window */
  }
  return ids;
}

export const readChatTabs = (): ChatTabs => stored() ?? new Set();

/** Show `id` as chat, or as a terminal again. Returns the set to hold from now on. */
export const writeChatTab = (held: ChatTabs, id: string, on: boolean): ChatTabs =>
  change(held, (ids) => void (on ? ids.add(id) : ids.delete(id)));

/** Forget the ids `keep` refuses. Returns `held` itself when there are none. */
export function pruneChatTabs(held: ChatTabs, keep: (id: string) => boolean): ChatTabs {
  const gone = [...held].filter((id) => !keep(id));
  if (gone.length === 0) return held;
  return change(held, (ids) => gone.forEach((id) => ids.delete(id)));
}

/** Hear of a change made in another window: a write in this one fires no `storage` event. */
export function onChatTabsStored(cb: (ids: ChatTabs) => void): () => void {
  const onStorage = (e: StorageEvent): void => {
    // A cleared storage names no key.
    if (e.key === KEY || e.key === null) cb(readChatTabs());
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}
