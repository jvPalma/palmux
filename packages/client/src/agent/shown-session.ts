// ── Which conversation each terminal's chat is on ─────────────────────────────
//
// Module state for two readers in two places: the chat, which lists the sessions and moves between
// them, and on a phone the composer bar, which App draws where the extra-keys bar was. It also
// brings the owner back to the session they were on when a terminal is shown as chat again.

import { useSyncExternalStore } from 'react';
import type { AgentSessionInfo } from '@palmux/shared';
import { conversationKey, readDraft, setDraftText } from './chat-drafts';

export interface ShownSession {
  readonly session: AgentSessionInfo;
  /** The terminal's sessions, as last listed. */
  readonly sessions: readonly AgentSessionInfo[];
  /** Those it no longer lists that only this leads back to: the one on screen, and any the owner has
   *  text for. A draft belongs to its conversation, and never goes to the one that comes next. */
  readonly kept: readonly AgentSessionInfo[];
  /** The one on screen is no longer listed. */
  readonly gone: boolean;
  /** Which terminal the list is of (`TabMeta.nonce`): what is sent from here is for that one. None once
   *  the tab is another terminal, and for a conversation no list has led to: nothing is sent from here. */
  readonly nonce?: string | undefined;
  /** The owner chose it, over the active pane's. */
  readonly picked: boolean;
}

/** Remembered while the terminal is shown again, for the chat to come back to. */
const chatByTab = new Map<string, ShownSession>();
/** The tabs whose chat has had a list since it opened. */
const listedTabs = new Set<string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

function show(tabId: string, next: ShownSession | undefined): void {
  if (next) chatByTab.set(tabId, next);
  else chatByTab.delete(tabId);
  notify();
}

const isListed = (tabId: string): boolean => listedTabs.has(tabId);

/** None before the chat's first list: what it was on last time may be long gone. */
export const readShown = (tabId: string): ShownSession | undefined =>
  isListed(tabId) ? chatByTab.get(tabId) : undefined;

export const useShownSession = (tabId: string): ShownSession | undefined =>
  useSyncExternalStore(subscribe, () => readShown(tabId));

/** Whether the terminal's sessions were listed since its chat opened. */
export const useListed = (tabId: string): boolean =>
  useSyncExternalStore(subscribe, () => isListed(tabId));

/** The chat of this terminal is off the screen. */
export function leaveChat(tabId: string): void {
  if (listedTabs.delete(tabId)) notify();
}

const sameAs =
  (one: AgentSessionInfo) =>
  (other: AgentSessionInfo): boolean =>
    conversationKey(one) === conversationKey(other);

/** Whether the owner has text in `session` that nothing else holds: unsent, refused or on its way. */
function unsettled(session: AgentSessionInfo): boolean {
  const { text, sending } = readDraft(session);
  return sending || text !== '';
}

export function pickSession(tabId: string, session: AgentSessionInfo): void {
  const shown = readShown(tabId);
  if (!shown) return;
  const kept = shown.kept.filter((old) => unsettled(old) || sameAs(session)(old));
  show(tabId, { ...shown, session, kept, gone: kept.some(sameAs(session)), picked: true });
}

function next(
  shown: ShownSession | undefined,
  sessions: readonly AgentSessionInfo[],
  opening: boolean,
): ShownSession | undefined {
  const kept = shown
    ? [...shown.kept, ...shown.sessions].filter(
        (old) => unsettled(old) && !sessions.some(sameAs(old)),
      )
    : [];
  if (shown && (!opening || shown.picked || unsettled(shown.session))) {
    const { session, picked } = shown;
    if (kept.some(sameAs(session))) return { session, sessions, kept, gone: true, picked };
    // The same Claude, whose conversation may be another one now, or the one that took its pane.
    const heir =
      sessions.find(({ reg }) => reg === session.reg) ??
      sessions.find(({ pane }) => pane === session.pane);
    if (heir) return { session: heir, sessions, kept, gone: false, picked };
    // The owner is reading it.
    if (!opening) return { session, sessions, kept: [session, ...kept], gone: true, picked };
  }
  const session = sessions.find(({ active }) => active) ?? sessions[0] ?? kept[0];
  return session && { session, sessions, kept, gone: kept.includes(session), picked: false };
}

/**
 * Take a new list of the sessions of the terminal `nonce` names. A chat that is `opening` starts on the active pane's,
 * unless the owner picked another before or left a draft in it; an open one stays where it is.
 */
export function followSessions(
  tabId: string,
  sessions: readonly AgentSessionInfo[],
  opening: boolean,
  nonce?: string,
): void {
  listedTabs.add(tabId);
  const shown = next(chatByTab.get(tabId), sessions, opening);
  show(tabId, shown && { ...shown, nonce });
}

/**
 * The tab is another terminal by now, whose sessions are not this chat's. It stays on the one it shows,
 * with what is written there.
 */
export function leaveSessions(tabId: string, opening: boolean): void {
  followSessions(tabId, [], opening);
}

/**
 * Lead back to `session`, which has text now. It had none when the terminal left it for another, so
 * nothing kept it.
 */
function keep(tabId: string, session: AgentSessionInfo): void {
  const shown = chatByTab.get(tabId);
  if (!shown) show(tabId, { session, sessions: [], kept: [session], gone: true, picked: false });
  else if (![...shown.kept, ...shown.sessions].some(sameAs(session)))
    show(tabId, { ...shown, kept: [...shown.kept, session] });
}

/**
 * The message being written in this terminal's chat, for words the owner does not type in the field
 * (dictated ones, an uploaded file's path): what it returns adds them. It stays that message when
 * another conversation is shown by the time they come. They are refused when the chat shows no
 * session to write to.
 */
export function messageOf(tabId: string): (text: string) => boolean {
  const session = readShown(tabId)?.session;
  if (!session?.canSend) return () => false;
  const target = { tab: tabId, reg: session.reg, id: session.id };
  return (text) => {
    const before = readDraft(target).text;
    const apart = before === '' || /\s$/.test(before) || /^\s/.test(text);
    setDraftText(target, before + (apart ? '' : ' ') + text, before.length);
    keep(tabId, session);
    return true;
  };
}

/** Test seam: the module holds process-wide state by design. */
export function resetShown(): void {
  chatByTab.clear();
  listedTabs.clear();
}
