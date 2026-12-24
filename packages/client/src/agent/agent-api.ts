// ── The chat view's requests ──────────────────────────────────────────────────
//
// Each answers a union instead of throwing, as scm-api.ts does: a refusal is a normal outcome (the
// pane is in copy mode, Claude has exited) and its reason has to reach the owner as the server gave it.

import type {
  AgentKey,
  AgentKeysRequest,
  AgentSendRequest,
  AgentSessionInfo,
  AgentSessionList,
  TranscriptPage,
} from '@palmux/shared';

export type AgentResult<T> = { ok: true; value: T } | { ok: false; message: string };

/** What a message or a key is meant for: a conversation, of a Claude, in a terminal. */
export interface ChatTarget extends Omit<AgentSendRequest, 'text'> {
  /** Which terminal `tab` was (`TabMeta.nonce`). A write is refused once the id is another one's: that
   *  one can show the same tmux pane, with the same Claude in it. */
  nonce?: string | undefined;
}

/** Where the next transcript page starts: what the last one answered, unread. */
export type TranscriptCursor = Pick<TranscriptPage, 'cursor' | 'fileId'>;

const UNREACHABLE = { ok: false, message: 'Cannot reach palmux' } as const;
const UNEXPECTED = { ok: false, message: 'Unexpected answer from the server' } as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

async function refusal(res: Response): Promise<{ ok: false; message: string }> {
  const body: unknown = await res.json().catch(() => null);
  const reason = isRecord(body) ? body['error'] : undefined;
  const message = typeof reason === 'string' && reason !== '' ? reason : `HTTP ${res.status}`;
  return { ok: false, message };
}

async function getJson<T>(
  url: string,
  parse: (raw: unknown) => T | null,
  signal?: AbortSignal,
): Promise<AgentResult<T>> {
  let res: Response;
  try {
    res = await fetch(url, { credentials: 'same-origin', ...(signal ? { signal } : {}) });
  } catch {
    return UNREACHABLE;
  }
  if (!res.ok) return refusal(res);
  const value = parse(await res.json().catch(() => null));
  return value === null ? UNEXPECTED : { ok: true, value };
}

/** Only the route's own 204 counts: a login page in its place is a 200, and nothing was typed. */
async function postJson(url: string, body: unknown): Promise<AgentResult<null>> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return UNREACHABLE;
  }
  if (!res.ok) return refusal(res);
  return res.status === 204 ? { ok: true, value: null } : UNEXPECTED;
}

/** The server's word for a tab that is not the terminal it was asked about. */
export const ANOTHER_TERMINAL = 'another terminal';

/**
 * The Claude sessions of the terminal `nonce` names (`TabMeta.nonce`) in `tab`. The server refuses with
 * `ANOTHER_TERMINAL` once the id is not that terminal's.
 */
export function fetchAgentSessions(
  tab: string,
  nonce: string,
  signal?: AbortSignal,
): Promise<AgentResult<AgentSessionInfo[]>> {
  return getJson(
    `/agent/sessions?${new URLSearchParams({ tab, nonce })}`,
    (raw) =>
      isRecord(raw) && Array.isArray(raw['sessions'])
        ? (raw as unknown as AgentSessionList).sessions
        : null,
    signal,
  );
}

/**
 * One page, from `at`, or from the start of the transcript when there is none yet. It names the
 * conversation it is for: the server refuses it once the Claude is in another.
 */
export function fetchTranscriptPage(
  { tab, reg, id }: ChatTarget,
  at: TranscriptCursor | null,
  signal?: AbortSignal,
): Promise<AgentResult<TranscriptPage>> {
  const query = new URLSearchParams({
    tab,
    reg,
    session: id,
    ...(at ? { cursor: at.cursor, file: at.fileId } : {}),
  });
  return getJson(
    `/agent/transcript?${query}`,
    (raw) =>
      isRecord(raw) && Array.isArray(raw['records']) && typeof raw['cursor'] === 'string'
        ? (raw as unknown as TranscriptPage)
        : null,
    signal,
  );
}

export function postAgentText(target: ChatTarget, text: string): Promise<AgentResult<null>> {
  const body: AgentSendRequest = { ...target, text };
  return postJson('/agent/send', body);
}

export function postAgentKey(target: ChatTarget, key: AgentKey): Promise<AgentResult<null>> {
  const body: AgentKeysRequest = { ...target, key };
  return postJson('/agent/keys', body);
}
