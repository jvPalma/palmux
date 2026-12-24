// What the chat view's tests share: a session as the server lists it, transcript pages, and a server
// that answers the four `/agent` routes and remembers what it was asked.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act } from '@testing-library/react';
import { vi } from 'vitest';
import {
  chatRecordsFromLine,
  type AgentSessionInfo,
  type ChatRecord,
  type TranscriptPage,
} from '@palmux/shared';

export const session = (over: Partial<AgentSessionInfo> = {}): AgentSessionInfo => ({
  reg: 'r1',
  id: 'c1',
  pane: '%1',
  title: 'List the sample files',
  active: true,
  cwd: '/home/dev/sample-project',
  state: 'working',
  canSend: true,
  ...over,
});

export const page = (
  records: ChatRecord[],
  over: Partial<TranscriptPage> = {},
): TranscriptPage => ({
  records,
  cursor: String(records.length),
  size: 100,
  fileId: '1:1',
  reset: false,
  more: false,
  ...over,
});

export const said = (text: string, uuid = text): ChatRecord => ({ kind: 'user', uuid, text });
export const replied = (text: string, uuid = text): ChatRecord => ({
  kind: 'assistant',
  uuid,
  text,
});

/** The rows of the shared transcript fixture, as the server reads it. */
export const fixtureRecords = (): ChatRecord[] =>
  readFileSync(join(__dirname, '../../../shared/src/__fixtures__/claude-transcript.jsonl'), 'utf8')
    .split('\n')
    .flatMap(chatRecordsFromLine);

export interface AgentRequest {
  path: string;
  query: Record<string, string>;
  body: Record<string, unknown> | undefined;
  signal: AbortSignal | undefined;
}

type Answer = Response | Promise<Response>;

const json = (body: unknown, status = 200): Response =>
  new Response(status === 204 ? null : JSON.stringify(body), { status });

export const refusal = (error: string, status = 409): Response => json({ error }, status);

export class FakeAgentServer {
  sessions: AgentSessionInfo[] = [session()];
  /** The next answers to a question for the sessions, in order; with none left, `sessions`. */
  lists: Answer[] = [];
  /** The next transcript answers, in order; with none left, an empty page at the tail. */
  pages: (TranscriptPage | Answer)[] = [];
  /** The next answers to a send or a key, in order; with none left, a 204. */
  writes: Answer[] = [];
  /** While set, the session list waits for it. */
  holdSessions: Promise<void> | null = null;
  readonly log: AgentRequest[] = [];

  of(path: string): AgentRequest[] {
    return this.log.filter((request) => request.path === path);
  }

  readonly fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url, 'http://palmux');
    this.log.push({
      path: u.pathname,
      query: Object.fromEntries(u.searchParams),
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined,
      signal: init?.signal ?? undefined,
    });
    switch (u.pathname) {
      case '/agent/sessions': {
        const listed = this.lists.shift() ?? json({ sessions: this.sessions });
        await this.holdSessions;
        return listed;
      }
      case '/agent/transcript': {
        const next = this.pages.shift() ?? page([], { cursor: 'tail' });
        return next instanceof Response || next instanceof Promise ? next : json(next);
      }
      default:
        return this.writes.shift() ?? new Response(null, { status: 204 });
    }
  };
}

export function startServer(): FakeAgentServer {
  const server = new FakeAgentServer();
  vi.stubGlobal('fetch', server.fetch);
  return server;
}

/** A response that arrives when told to. */
export function later(): {
  response: Promise<Response>;
  arrive: (body: unknown, status?: number) => void;
} {
  let resolve: (res: Response) => void = () => {};
  const response = new Promise<Response>((r) => {
    resolve = r;
  });
  return { response, arrive: (body, status) => resolve(json(body, status)) };
}

/** Let what is due happen, with the clock `ms` further on. For tests on fake timers. */
export const pass = (ms = 0): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

export function setDocumentVisible(visible: boolean): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (visible ? 'visible' : 'hidden'),
  });
  document.dispatchEvent(new Event('visibilitychange'));
}
