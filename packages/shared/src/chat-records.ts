// Claude Code's transcript, one JSON record a line, read into the rows the chat view draws, and the
// JSON the chat view and the server exchange about it (`/agent/*`).

import type { AttentionState, JsonObject } from './protocol';

/**
 * `uuid` is the row's key: the uuid of its line and its place in that line, because one line can
 * give several rows.
 */
export type ChatRecord =
  | { kind: 'user'; uuid: string; text: string }
  | { kind: 'assistant'; uuid: string; text: string }
  | {
      kind: 'tool';
      uuid: string;
      toolUseId: string;
      name: string;
      summary: string;
      input: JsonObject;
    }
  | { kind: 'toolResult'; toolUseId: string; text: string; isError: boolean }
  /** A line too long to read; the reader of the file makes it, not this mapping. */
  | { kind: 'skipped'; bytes: number };

/** One Claude Code session of a terminal, as `GET /agent/sessions?tab=` lists it. */
export interface AgentSessionInfo {
  /** The handle the other routes take. Another Claude in the same place has another one. */
  reg: string;
  /** Claude's id of the conversation. `/clear` and `/resume` change it under the same `reg`. */
  id: string;
  /** The tmux pane it runs in (`%7`); null when it runs in the terminal itself. */
  pane: string | null;
  title: string;
  /** It runs in the pane the terminal shows as active, or in the terminal itself. */
  active: boolean;
  cwd: string | null;
  state: AttentionState;
  message?: string;
  /** False for a session found without the hooks: it can be read, and nothing is typed into it. */
  canSend: boolean;
}

export interface AgentSessionList {
  sessions: AgentSessionInfo[];
}

/**
 * `GET /agent/transcript?tab=&reg=&session=&cursor=&file=`; the first request sends neither of the
 * last two. `session` is the conversation the records are for (`AgentSessionInfo.id`): the `reg` is
 * kept when Claude goes on to another one, and the answer is then `conversation changed`.
 */
export interface TranscriptPage {
  records: ChatRecord[];
  /** Opaque: the `cursor` of the next request. */
  cursor: string;
  size: number;
  /** The file these records are from: the `file` of the next request. */
  fileId: string;
  /** Read from the start: what earlier pages gave is of another file, or of an older one. */
  reset: boolean;
  /** Another request made now gives more. */
  more: boolean;
}

interface AgentTarget {
  tab: string;
  reg: string;
  /** The conversation the owner is looking at (`AgentSessionInfo.id`). */
  id: string;
}

/** The body of `POST /agent/send`, answered with a 204. */
export interface AgentSendRequest extends AgentTarget {
  text: string;
}

export const AGENT_KEYS = ['1', '2', '3', 'Escape'] as const;
export type AgentKey = (typeof AGENT_KEYS)[number];

/** The body of `POST /agent/keys`, answered with a 204. */
export interface AgentKeysRequest extends AgentTarget {
  key: AgentKey;
}

/** The `error` of a 404 (the first two) or a 409 of the `/agent` routes. */
export type AgentRouteError =
  | 'unknown session'
  /** The session has written no transcript yet, or not one palmux may read. */
  | 'no transcript'
  | 'session gone'
  | 'read only'
  | 'conversation changed'
  | 'pane is in copy mode'
  | 'pane input is off'
  | 'pane input is synchronized';

/** The input fields that say what a tool call is about, most telling first. */
const SUMMARY_KEYS = ['file_path', 'command', 'pattern', 'url'] as const;
const SUMMARY_MAX = 120;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function summaryOf(input: JsonObject): string {
  const value = [...SUMMARY_KEYS.map((key) => input[key]), ...Object.values(input)].find(
    (v) => typeof v === 'string',
  );
  return typeof value === 'string' ? value.slice(0, SUMMARY_MAX) : '';
}

/** A result is one string or a list of blocks, of which only the text ones can be shown. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block) =>
      isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string'
        ? [block['text']]
        : [],
    )
    .join('\n');
}

/** The elements Claude Code writes for the owner: its notes to the model and its own commands. */
const WRAPPER =
  /\s*<(command-[a-z]+|local-command-[a-z]+|bash-(?:input|stdout|stderr)|system-reminder|task-notification|user-prompt-submit-hook)(?:\s[^>]*)?>/y;

/**
 * Whether a text is nothing but such elements. Any other markup is the owner's. One expression for
 * the whole text would backtrack over every way to split a long run of them.
 */
function isWrapperOnly(text: string): boolean {
  let at = 0;
  for (;;) {
    WRAPPER.lastIndex = at;
    const open = WRAPPER.exec(text);
    if (!open) return at > 0 && text.slice(at).trim() === '';
    const close = `</${open[1]}>`;
    const end = text.indexOf(close, WRAPPER.lastIndex);
    if (end === -1) return false;
    at = end + close.length;
  }
}

function blockRecords(role: 'user' | 'assistant', uuid: string, block: unknown): ChatRecord[] {
  if (!isRecord(block)) return [];
  const { type, text, id, name, input } = block;
  if (type === 'text' && typeof text === 'string') {
    return role === 'user' && isWrapperOnly(text) ? [] : [{ kind: role, uuid, text }];
  }
  const toolUseId = block['tool_use_id'];
  if (role === 'user' && type === 'tool_result' && typeof toolUseId === 'string') {
    return [
      {
        kind: 'toolResult',
        toolUseId,
        text: resultText(block['content']),
        isError: block['is_error'] === true,
      },
    ];
  }
  if (
    role === 'assistant' &&
    type === 'tool_use' &&
    typeof id === 'string' &&
    typeof name === 'string'
  ) {
    const args = isRecord(input) ? (input as JsonObject) : {};
    return [{ kind: 'tool', uuid, toolUseId: id, name, summary: summaryOf(args), input: args }];
  }
  return [];
}

/** A string is one text block. */
function contentRecords(role: 'user' | 'assistant', uuid: string, content: unknown): ChatRecord[] {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap((block, index) => blockRecords(role, `${uuid}:${index}`, block));
}

/** Text in the owner's place that the owner did not write. */
const isFromHarness = (v: Record<string, unknown>): boolean =>
  v['isMeta'] === true || v['isCompactSummary'] === true;

/**
 * The rows of one transcript line. A line that is not a whole record reads as no rows.
 *
 * The record's own `type` decides: other types also carry a `message` with the same blocks (copies
 * of what was sent to the model), and reading those would draw every row twice.
 */
export function chatRecordsFromLine(line: string): ChatRecord[] {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isRecord(raw) || raw['isSidechain'] === true || isFromHarness(raw)) return [];
  const { type, uuid, message, attachment } = raw;
  if (typeof uuid !== 'string') return [];
  // A message sent while Claude works is written as an attachment, and as nothing else.
  if (type === 'attachment' && isRecord(attachment) && attachment['type'] === 'queued_command') {
    const mine = attachment['commandMode'] === 'prompt' && !isFromHarness(attachment);
    return mine ? contentRecords('user', uuid, attachment['prompt']) : [];
  }
  if ((type !== 'user' && type !== 'assistant') || !isRecord(message)) return [];
  return contentRecords(type, uuid, message['content']);
}
