// ── What is being written to each conversation ────────────────────────────────
//
// The draft, whether it is on its way, and why the last send or key was refused. It is module state
// and not a component's: the chat unmounts when its tab goes away or shows the terminal again, the
// phone's composer is another component in another place, and a send can finish after either is gone.
//
// A draft is keyed by the Claude (`reg`) and its conversation (`id`). `/clear` starts another
// conversation in the same Claude, and a message written for the old one must not go to the new one.

import { useSyncExternalStore } from 'react';
import type { AgentKey } from '@palmux/shared';
import { postAgentKey, postAgentText, type ChatTarget } from './agent-api';

export interface ChatDraft {
  readonly text: string;
  readonly sending: boolean;
  /** The server's reason for refusing the last send or key. */
  readonly error: string | null;
}

const EMPTY: ChatDraft = { text: '', sending: false, error: null };

const drafts = new Map<string, ChatDraft>();
const listeners = new Set<() => void>();

/** Names one conversation of one Claude: either may be replaced while it is on screen. */
export const conversationKey = ({ reg, id }: Pick<ChatTarget, 'reg' | 'id'>): string =>
  `${reg}:${id}`;

export const readDraft = (target: Pick<ChatTarget, 'reg' | 'id'>): ChatDraft =>
  drafts.get(conversationKey(target)) ?? EMPTY;

function patch(target: ChatTarget, change: Partial<ChatDraft>): void {
  const next = { ...readDraft(target), ...change };
  if (next.text === '' && !next.sending && next.error === null)
    drafts.delete(conversationKey(target));
  else drafts.set(conversationKey(target), next);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The draft of `target`, or an empty one while there is no conversation to write to. */
export const useDraft = (target: ChatTarget | null): ChatDraft =>
  useSyncExternalStore(subscribe, () => (target ? readDraft(target) : EMPTY));

/** The messages on their way, and whether the draft still begins with each as it went. */
const underway = new Map<string, { readonly text: string; stands: boolean }>();

/**
 * An edit of the draft begins at `from`. The next message can begin with the words of the one on its
 * way, so the text alone does not say whether those are still the ones that went.
 */
export function noteEdit(target: ChatTarget, from: number): void {
  const message = underway.get(conversationKey(target));
  if (message && from < message.text.length) message.stands = false;
}

/** `from`: where the edit that made this text began, or 0 when that is not known. */
export function setDraftText(target: ChatTarget, text: string, from = 0): void {
  noteEdit(target, from);
  patch(target, { text, error: null });
}

/** Send the draft. Its text goes only once the server has taken it. */
export async function sendDraft(target: ChatTarget): Promise<void> {
  const { text, sending } = readDraft(target);
  if (sending || text.trim() === '') return;
  const message = { text, stands: true };
  underway.set(conversationKey(target), message);
  patch(target, { sending: true, error: null });
  const result = await postAgentText(target, text);
  underway.delete(conversationKey(target));
  if (!result.ok) {
    patch(target, { sending: false, error: result.message });
    return;
  }
  // What was typed after the press is the next message, not a part of the one that went. All of the
  // text is, unless it is certain that it still begins with that one.
  const now = readDraft(target).text;
  patch(target, {
    sending: false,
    text: message.stands && now.startsWith(text) ? now.slice(text.length) : now,
  });
}

/** Press a key in the session. Resolves to whether the server took it. */
export async function sendKey(target: ChatTarget, key: AgentKey): Promise<boolean> {
  patch(target, { error: null });
  const result = await postAgentKey(target, key);
  if (!result.ok) patch(target, { error: result.message });
  return result.ok;
}

/** Test seam: the module holds process-wide state by design. */
export function resetDrafts(): void {
  drafts.clear();
  underway.clear();
}
