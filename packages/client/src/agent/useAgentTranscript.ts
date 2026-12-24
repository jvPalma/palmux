// ── One conversation's transcript, as rows ────────────────────────────────────
//
// The server reads the file forward from the start, a page a request, so a long conversation catches
// up page after page and then asks once a second. Rows are only ever added at the end, or thrown away
// together (another conversation, another file): a row's number is therefore its identity for as long
// as `load` stays the same, and the list keys on both.

import { useRef, useState } from 'react';
import type { AgentRouteError, ChatRecord, JsonObject, TranscriptPage } from '@palmux/shared';
import { fetchTranscriptPage, type ChatTarget, type TranscriptCursor } from './agent-api';
import { usePoll } from './usePoll';

export interface ToolResult {
  text: string;
  isError: boolean;
}

export type ChatRow =
  | { kind: 'user' | 'assistant'; text: string }
  | {
      kind: 'tool';
      toolUseId: string;
      name: string;
      summary: string;
      input: JsonObject;
      result?: ToolResult;
    }
  | { kind: 'skipped' };

export interface TranscriptView {
  /** Another number for rows that replace the ones before instead of following them. */
  readonly load: number;
  readonly rows: readonly ChatRow[];
  /** At least one answer is in. */
  readonly loaded: boolean;
  /** Why the last request failed; the rows are what was read before it. */
  readonly error: string | null;
}

/** What a load has read so far, beside the rows it shows. */
interface Load {
  source: string;
  at: TranscriptCursor | null;
  rows: readonly ChatRow[];
  /** Where each tool call is, and the results that came before theirs. */
  toolAt: Map<string, number>;
  early: Map<string, ToolResult>;
  id: number;
}

/** The server's word for a conversation it has no file for. */
export const NO_TRANSCRIPT = 'no transcript' satisfies AgentRouteError;
/** And for one the Claude has left, which the next list of its sessions shows. */
const CHANGED = 'conversation changed' satisfies AgentRouteError;

let loads = 0;
const startLoad = (source: string): Load => ({
  source,
  at: null,
  rows: [],
  toolAt: new Map(),
  early: new Map(),
  id: ++loads,
});

function addRecords(load: Load, records: ChatRecord[]): void {
  if (records.length === 0) return;
  const rows = [...load.rows];
  for (const record of records) {
    switch (record.kind) {
      case 'user':
      case 'assistant':
        rows.push({ kind: record.kind, text: record.text });
        break;
      case 'skipped':
        rows.push({ kind: 'skipped' });
        break;
      case 'tool': {
        const { toolUseId, name, summary, input } = record;
        const result = load.early.get(toolUseId);
        load.toolAt.set(toolUseId, rows.length);
        rows.push({ kind: 'tool', toolUseId, name, summary, input, ...(result ? { result } : {}) });
        break;
      }
      case 'toolResult': {
        const result: ToolResult = { text: record.text, isError: record.isError };
        const index = load.toolAt.get(record.toolUseId);
        const row = index === undefined ? undefined : rows[index];
        if (index !== undefined && row?.kind === 'tool') rows[index] = { ...row, result };
        else load.early.set(record.toolUseId, result);
        break;
      }
    }
  }
  load.rows = rows;
}

const NOTHING: TranscriptView = { load: 0, rows: [], loaded: false, error: null };

/** The transcript of `target`, followed while `enabled`. Nothing while there is no target. */
export function useAgentTranscript(target: ChatTarget | null, enabled: boolean): TranscriptView {
  const source = target ? `${target.tab}\0${target.reg}\0${target.id}` : '';
  const held = useRef<Load | null>(null);
  const [view, setView] = useState<TranscriptView & { source: string }>({ ...NOTHING, source });

  const show = (load: Load, error: string | null): void =>
    setView((shown) =>
      shown.loaded && shown.load === load.id && shown.rows === load.rows && shown.error === error
        ? shown
        : { source: load.source, load: load.id, rows: load.rows, loaded: true, error },
    );

  usePoll(
    enabled && target !== null,
    async (signal) => {
      if (!target) return false;
      let load = held.current?.source === source ? held.current : startLoad(source);
      const result = await fetchTranscriptPage(target, load.at, signal);
      // The rows stay what they are, and nothing failed: this conversation is over.
      if (signal.aborted || (!result.ok && result.message === CHANGED)) return false;
      held.current = load;
      if (!result.ok) {
        // Claude writes the file with the first message; until then there is nothing to read. One that
        // was read from is another matter: it went away, or is no longer known to be this one's.
        const unwritten = result.message === NO_TRANSCRIPT && load.at === null;
        show(load, unwritten ? null : result.message);
        return false;
      }
      const page: TranscriptPage = result.value;
      if (page.reset) {
        load = startLoad(source);
        held.current = load;
      }
      load.at = { cursor: page.cursor, fileId: page.fileId };
      addRecords(load, page.records);
      show(load, null);
      return page.more;
    },
    source,
  );

  return view.source === source ? view : NOTHING;
}
