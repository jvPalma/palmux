// `/agent/*`: the chat view of the Claude Code sessions a terminal shows. It reads a session's
// transcript by byte offset, and types into the session as the owner would, so the terminal and the
// chat are two views of one conversation.
//
// Typing is the dangerous half: text sent to a pane whose Claude has just gone is a command typed
// into its shell. So every write is preceded by a check that the very Claude the owner looks at
// reads that terminal now, and anything uncertain refuses.

import { randomBytes } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RouteShorthandOptions,
} from 'fastify';
import {
  AGENT_KEYS,
  chatRecordsFromLine,
  type AgentKey,
  type AgentKeysRequest,
  type AgentRouteError,
  type AgentSendRequest,
  type AgentSessionInfo,
  type AgentSessionList,
  type ChatRecord,
  type ShownTab,
  type TranscriptPage,
} from '@palmux/shared';
import {
  openTranscript,
  paneKey,
  procStat,
  unhookedSessions,
  type AgentSession,
  type AgentSessions,
  type AgentTerminal,
  type Place,
  type ShownSession,
} from './agent-sessions';
import { claudeConfigDir } from './claude-hooks';
import { wsOriginAllowed } from './net-rules';
import type { TmuxClients } from './tmux-clients';

/** The most one request reads of a transcript, whatever the length of its lines. */
const PAGE_BYTES = 2 * 1024 * 1024;
const NEWLINE = 0x0a;

/** How long Claude gets to take a paste in: an Enter in the same read is one more line of it. */
const PASTE_SETTLE_MS = 150;
const TITLE_CHARS = 60;

const KEY_BYTES: Record<AgentKey, string> = { 1: '1', 2: '2', 3: '3', Escape: '\x1b' };

const PANE_FORMAT =
  '#{pane_pid} #{pane_tty} #{pane_in_mode} #{pane_input_off} #{synchronize-panes}';
/** tmux answers for a pane it does not have too, with the fields empty. */
const PANE_LINE = /^(\d+) \S+ (\d+) ([01]) ([01])$/;

export interface AgentRoutesOptions {
  registry: {
    /** The terminal `tab` while its shell runs. It must never start one. */
    terminal(tab: string): AgentTerminal | undefined;
    /** Whether `id` is still the terminal that was listed with `nonce`. */
    isCurrent(tab: ShownTab): boolean;
  };
  agentSessions: Pick<AgentSessions, 'ofTerminal' | 'setWorking'>;
  tmux: Pick<TmuxClients, 'panesOn' | 'panesNow' | 'command'>;
  /** The config's list, as the `/ws` upgrade reads it. */
  allowedOrigins: string[];
  projectsDir?: string;
  procRoot?: string;
}

/** Where the sessions of a terminal and their conversations come from. */
interface AgentReader {
  find(tab: string): Promise<ShownSession[]>;
  /** Null while the session has no transcript. */
  read(
    session: AgentSession,
    cursor: string | undefined,
    fileId: string | undefined,
  ): Promise<TranscriptPage | null>;
}

/** The session a request is for, the conversation in it, and the terminal it was shown in. */
type Target = Pick<AgentSendRequest, 'tab' | 'reg' | 'id'> & Pick<ShownTab, 'nonce'>;

/** Why a request is not carried out. Fastify answers with its `statusCode`. */
class Refused extends Error {
  constructor(
    readonly statusCode: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}
const notFound = (error: AgentRouteError): Refused => new Refused(404, error);
const conflict = (error: AgentRouteError): Refused => new Refused(409, error);

const required = (from: unknown, name: string): string => {
  const value =
    typeof from === 'object' && from !== null ? (from as Record<string, unknown>)[name] : undefined;
  if (typeof value !== 'string' || value === '') throw new Refused(400, `${name} is required`);
  return value;
};
const targetOf = (body: unknown): Target => {
  const target = {
    tab: required(body, 'tab'),
    reg: required(body, 'reg'),
    id: required(body, 'id'),
  };
  const { nonce } = body as Pick<ShownTab, 'nonce'>;
  return nonce === undefined ? target : { ...target, nonce };
};

/**
 * The text of a message as keys can carry it. A control character in it would be a key press, and
 * an escape could end the bracketed paste early and have the rest typed.
 */
const pasteText = (text: string): string =>
  text.replace(/\r\n?/g, '\n').replace(/(?![\n\t])\p{Cc}/gu, '');

/** `<next>`, or `<next>:<scan>` inside a line whose end is not found yet. */
const CURSOR = /^(\d+)(?::(\d+))?$/;

/** One page of an open transcript. */
async function readPage(
  handle: FileHandle,
  cursor: string | undefined,
  fileId: string | undefined,
): Promise<TranscriptPage> {
  const stat = await handle.stat({ bigint: true });
  const size = Number(stat.size);
  const file = `${stat.dev}:${stat.ino}`;
  const parts = CURSOR.exec(cursor ?? '');
  let next = Number(parts?.[1]);
  let scan = Number(parts?.[2] ?? parts?.[1]);
  // Never true of a cursor that does not parse.
  const goesOn = fileId === file && next <= scan && scan <= size;
  if (!goesOn) next = scan = 0;

  const bytes = Buffer.allocUnsafe(Math.min(PAGE_BYTES, size - scan));
  let length = 0;
  while (length < bytes.length) {
    const { bytesRead } = await handle.read(bytes, length, bytes.length - length, scan + length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  const page = bytes.subarray(0, length);
  const end = scan + length;
  const unread = length < bytes.length ? 0 : size - end;
  const records: ChatRecord[] = [];
  const answer = (at: string, more: boolean): TranscriptPage => ({
    records,
    cursor: at,
    size,
    fileId: file,
    reset: !goesOn,
    more,
  });

  const first = page.indexOf(NEWLINE);
  if (first === -1) {
    // Less than a page is a line still being written, unless its start is a page or more back.
    const oversized = scan > next || length === PAGE_BYTES;
    return oversized ? answer(`${next}:${end}`, unread > 0) : answer(String(next), false);
  }

  let last = page.lastIndexOf(NEWLINE);
  // Of what is not read yet, all could be one line still being written. With the last line of this
  // page before it, the next request moves on whatever it finds there.
  if (unread > 0 && unread < PAGE_BYTES && last > first) {
    last = page.lastIndexOf(NEWLINE, last - 1);
  }
  let from = 0;
  if (scan > next) {
    records.push({ kind: 'skipped', bytes: scan + first - next });
    from = first + 1;
  }
  while (from <= last) {
    const to = page.indexOf(NEWLINE, from);
    records.push(...chatRecordsFromLine(page.toString('utf8', from, to)));
    from = to + 1;
  }
  return answer(String(scan + from), unread > 0);
}

const errorHandler = (error: FastifyError, req: FastifyRequest, reply: FastifyReply) => {
  const status = error.statusCode ?? 500;
  if (status < 500) return reply.code(status).send({ error: error.message });
  req.log.error(error);
  return reply.code(500).send({ error: 'agent request failed' });
};

export function registerAgentRoutes(
  app: FastifyInstance,
  {
    registry,
    agentSessions,
    tmux,
    allowedOrigins,
    projectsDir = join(claudeConfigDir(), 'projects'),
    procRoot = '/proc',
  }: AgentRoutesOptions,
): void {
  /** Throws where the id is another terminal's by now than the one a request names, if it does. */
  const checkTerminal = (id: string, nonce: string | undefined): void => {
    if (nonce !== undefined && !registry.isCurrent({ id, nonce })) {
      throw new Refused(409, 'another terminal');
    }
  };

  const registered = (tab: string): AgentSession[] => {
    const terminal = registry.terminal(tab);
    return terminal ? agentSessions.ofTerminal(tab, terminal.tty) : [];
  };

  const claudeReader: AgentReader = {
    async find(tab) {
      const terminal = registry.terminal(tab);
      if (!terminal) return [];
      // Sessions can share a pane, and each has its own current one: only this terminal's counts.
      const shown = terminal.tty === undefined ? [] : tmux.panesOn(terminal.tty);
      const current = new Set(shown.filter((pane) => pane.current).map(paneKey));
      const hooked = registered(tab).map((session) => ({
        ...session,
        active: !('tmux' in session.place) || current.has(session.key),
      }));
      const unhooked = await unhookedSessions(tab, terminal, {
        tmux,
        registered: hooked.map((session) => session.key),
        projectsDir,
        procRoot,
      });
      return [...hooked, ...unhooked];
    },
    async read({ transcriptPath }, cursor, fileId) {
      const opened =
        transcriptPath === null ? null : await openTranscript(transcriptPath, projectsDir);
      if (!opened) return null;
      try {
        return await readPage(opened.handle, cursor, fileId);
      } finally {
        await opened.handle.close();
      }
    },
  };

  const infoOf = (session: ShownSession): AgentSessionInfo => {
    const { reg, sessionId, place, firstPrompt, active, cwd, attn, readOnly } = session;
    return {
      reg,
      id: sessionId,
      pane: 'tmux' in place ? place.tmux.pane : null,
      title: firstPrompt?.slice(0, TITLE_CHARS) ?? `Session ${sessionId.slice(0, 8)}`,
      active,
      cwd,
      state: attn.state,
      ...(attn.message === undefined ? {} : { message: attn.message }),
      canSend: readOnly !== true,
    };
  };

  /** The session a request names, found again at each step: another Claude can have its place. */
  const held = (target: Target): { terminal: AgentTerminal; session: AgentSession } => {
    const { tab, reg, id, nonce } = target;
    // A session of tmux outlives its terminal, and the next one can show it.
    checkTerminal(tab, nonce);
    const terminal = registry.terminal(tab);
    if (!terminal) throw conflict('session gone');
    const session = agentSessions.ofTerminal(tab, terminal.tty).find((s) => s.reg === reg);
    if (!session) throw notFound('unknown session');
    if (session.sessionId !== id) throw conflict('conversation changed');
    return { terminal, session };
  };

  /** What tmux says of a pane: its process, and why it would not hand keys to its program. */
  const paneNow = async ({ socket, pane }: { socket: string; pane: string }) => {
    const { stdout, error } = await tmux.command(socket, [
      'display',
      '-p',
      '-t',
      pane,
      PANE_FORMAT,
    ]);
    const line = error === undefined ? PANE_LINE.exec(stdout.trim()) : null;
    if (!line) throw conflict('session gone');
    const refuses: AgentRouteError | null =
      line[2] !== '0'
        ? 'pane is in copy mode'
        : line[3] === '1'
          ? 'pane input is off'
          : line[4] === '1'
            ? 'pane input is synchronized'
            : null;
    return { shell: Number(line[1]), refuses };
  };

  /** Throw unless this very Claude reads the terminal now. Every write directly follows a check. */
  const check = async (target: Target): Promise<{ terminal: AgentTerminal; place: Place }> => {
    const { place } = held(target).session;
    const pane = 'tmux' in place ? await paneNow(place.tmux) : null;
    // Read after tmux has answered, or it could have changed meanwhile.
    const { terminal, session } = held(target);
    const claude = session.claudePid === null ? null : procStat(session.claudePid, procRoot);
    const shell = procStat(pane?.shell ?? terminal.pid, procRoot);
    if (!claude || claude.start !== session.claudeStart || shell?.foreground !== claude.group) {
      throw conflict('session gone');
    }
    if (pane?.refuses) throw conflict(pane.refuses);
    return { terminal, place };
  };

  const run = async (socket: string, args: string[], input?: string): Promise<void> => {
    const { error } = await tmux.command(socket, args, input);
    if (error !== undefined) throw conflict('session gone');
  };

  const pasteInPane = async (
    target: Target,
    { socket, pane }: { socket: string; pane: string },
    text: string,
  ): Promise<void> => {
    // A name of its own: two sends at once would paste each other's text.
    const buffer = `palmux-chat-${randomBytes(8).toString('hex')}`;
    try {
      await run(socket, ['load-buffer', '-b', buffer, '-'], text);
      await check(target);
      await run(socket, ['paste-buffer', '-p', '-d', '-b', buffer, '-t', pane]);
    } catch (e) {
      await tmux.command(socket, ['delete-buffer', '-b', buffer]);
      throw e;
    }
  };

  const send = async (target: Target, text: string): Promise<void> => {
    const { terminal, place } = await check(target);
    if ('tmux' in place) await pasteInPane(target, place.tmux, text);
    // As a terminal pastes: a line break is a carriage return.
    else terminal.write(`\x1b[200~${text.replaceAll('\n', '\r')}\x1b[201~`);
    await new Promise((resolve) => setTimeout(resolve, PASTE_SETTLE_MS));
    const now = await check(target);
    if ('tmux' in place)
      await run(place.tmux.socket, ['send-keys', '-t', place.tmux.pane, 'Enter']);
    else now.terminal.write('\r');
  };

  const press = async (target: Target, key: AgentKey): Promise<void> => {
    const { terminal, place } = await check(target);
    if ('tmux' in place) await run(place.tmux.socket, ['send-keys', '-t', place.tmux.pane, key]);
    else terminal.write(KEY_BYTES[key]);
  };

  /** The last write of each place: the steps of two never mix. */
  const turns = new Map<string, Promise<void>>();
  const inTurn = (place: string, write: () => Promise<void>): Promise<void> => {
    const turn = (turns.get(place) ?? Promise.resolve()).then(write, write);
    const leave = (): void => {
      if (turns.get(place) === turn) turns.delete(place);
    };
    turns.set(place, turn);
    void turn.then(leave, leave);
    return turn;
  };

  const type = async (target: Target, write: () => Promise<void>): Promise<void> => {
    if (
      registry.terminal(target.tab) &&
      !registered(target.tab).some((s) => s.reg === target.reg)
    ) {
      const found = await claudeReader.find(target.tab);
      checkTerminal(target.tab, target.nonce);
      if (found.some((s) => s.reg === target.reg && s.readOnly)) throw conflict('read only');
    }
    const { session } = held(target);
    try {
      await inTurn(session.key, write);
    } catch (e) {
      // A closed terminal takes its pane with it, and that is what failed.
      checkTerminal(target.tab, target.nonce);
      throw e;
    }
    agentSessions.setWorking(session);
  };

  /** The cookie alone does not stop a page of a sibling site, whose requests carry it too. */
  const guard = async ({ headers }: FastifyRequest): Promise<void> => {
    const json = /^application\/json\s*(;|$)/i.test(headers['content-type'] ?? '');
    const { origin, host } = headers;
    if (!json || !origin || !wsOriginAllowed(origin, host, allowedOrigins)) {
      throw new Refused(403, 'forbidden');
    }
  };
  const reads: RouteShorthandOptions = { errorHandler };
  // Before the body is parsed: what Fastify cannot parse it would refuse with another status.
  const writes: RouteShorthandOptions = { errorHandler, onRequest: guard };

  app.get('/agent/sessions', reads, async (req): Promise<AgentSessionList> => {
    const id = required(req.query, 'tab');
    const { nonce } = req.query as { nonce?: string };
    const sessions = await claudeReader.find(id);
    // After the wait, in which the id can have become another terminal's.
    checkTerminal(id, nonce);
    return { sessions: sessions.map(infoOf) };
  });

  app.get('/agent/transcript', reads, async (req): Promise<TranscriptPage> => {
    const tab = required(req.query, 'tab');
    const reg = required(req.query, 'reg');
    const query = req.query as { session?: string; cursor?: string; file?: string };
    if (!registry.terminal(tab)) throw conflict('session gone');
    const session =
      registered(tab).find((s) => s.reg === reg) ??
      (await claudeReader.find(tab)).find((s) => s.reg === reg);
    if (!session) throw notFound('unknown session');
    // The `reg` outlives a `/clear` and a `/resume`.
    if (query.session !== undefined && query.session !== session.sessionId) {
      throw conflict('conversation changed');
    }
    const page = await claudeReader.read(session, query.cursor, query.file);
    if (!page) throw notFound('no transcript');
    return page;
  });

  app.post<{ Body: AgentSendRequest }>('/agent/send', writes, async (req, reply) => {
    const target = targetOf(req.body);
    const text = pasteText(required(req.body, 'text'));
    if (text.trim() === '') throw new Refused(400, 'text is required');
    await type(target, () => send(target, text));
    return reply.code(204).send();
  });

  app.post<{ Body: AgentKeysRequest }>('/agent/keys', writes, async (req, reply) => {
    const target = targetOf(req.body);
    const key = AGENT_KEYS.find((known) => known === req.body.key);
    if (key === undefined) throw new Refused(400, 'key is required');
    await type(target, () => press(target, key));
    return reply.code(204).send();
  });
}
