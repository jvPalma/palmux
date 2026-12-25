// What a detached window's tabs are, beside their ids. The server lends the ids of closed tabs again,
// so a window that was away for longer than its lease can find another tab under one it held, and
// taking that one would pull it out of the window that works in it.
//
// In `sessionStorage`, as the window's layout: a reload takes its tabs back too. Nothing here throws.

import type { TabMeta } from '@palmux/shared';

const keyFor = (wid: string): string => `palmux-window-tabs:${wid}`;

const identityOf = ({ kind, url, nonce }: TabMeta): string[] =>
  kind === 'terminal' ? [kind, nonce ?? ''] : [kind, url ?? ''];

/** Remember the tabs the window holds. Best-effort. */
export function writeOwnedTabs(wid: string, tabs: readonly TabMeta[]): void {
  try {
    const owned = Object.fromEntries(tabs.map((tab) => [tab.id, identityOf(tab)]));
    sessionStorage.setItem(keyFor(wid), JSON.stringify(owned));
  } catch {
    /* storage unavailable: the window goes by the ids of its layout */
  }
}

/**
 * The id the window held a tab under, which for a new terminal can be another than the server gave it.
 * Undefined for a tab it did not hold. With nothing remembered every tab is known by its id. A terminal
 * that had no name then (a server before 2.0) can have been given one since.
 */
export function readOwnedTabs(wid: string): (tab: TabMeta) => string | undefined {
  let owned: unknown = null;
  try {
    owned = JSON.parse(sessionStorage.getItem(keyFor(wid)) ?? 'null');
  } catch {
    /* unusable, or storage unavailable: as with nothing remembered */
  }
  if (typeof owned !== 'object' || owned === null) return (tab) => tab.id;
  const held = Object.entries(owned) as Array<[string, unknown]>;
  return (tab) => {
    const [kind, name] = identityOf(tab);
    const isNamed = kind === 'terminal' && name !== '';
    return held.find(([id, was]) => {
      if (!Array.isArray(was) || was[0] !== kind) return false;
      if (was[1] === name && (isNamed || id === tab.id)) return true;
      return isNamed && was[1] === '' && id === tab.id;
    })?.[0];
  };
}
