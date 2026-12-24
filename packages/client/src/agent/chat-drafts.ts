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

const keyOf = ({ reg, id }: Pick<ChatTarget, 'reg' | 'id'>): string => `${reg}\0${id}`;

export const readDraft = (target: Pick<ChatTarget, 'reg' | 'id'>): ChatDraft =>
  drafts.get(keyOf(target)) ?? EMPTY;

function patch(target: ChatTarget, change: Partial<ChatDraft>): void {
  const next = { ...readDraft(target), ...change };
  if (next.text === '' && !next.sending && next.error === null) drafts.delete(keyOf(target));
  else drafts.set(keyOf(target), next);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The draft of `target`, or an empty one while there is no conversation to write to. */
export const useDraft = (target: ChatTarget | null): ChatDraft =>
  useSyncExternalStore(subscribe, () => (target ? readDraft(target) : EMPTY));

export const setDraftText = (target: ChatTarget, text: string): void =>
  patch(target, { text, error: null });

/** Send the draft. Its text goes only once the server has taken it. */
export async function sendDraft(target: ChatTarget): Promise<void> {
  const { text, sending } = readDraft(target);
  if (sending || text.trim() === '') return;
  patch(target, { sending: true, error: null });
  const result = await postAgentText(target, text);
  if (!result.ok) {
    patch(target, { sending: false, error: result.message });
    return;
  }
  // What was typed after the press is the next message, not a part of the one that went.
  const now = readDraft(target).text;
  patch(target, { sending: false, text: now.startsWith(text) ? now.slice(text.length) : now });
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
}
