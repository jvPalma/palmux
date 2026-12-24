// `POST /cli`: the `palmux` command-line tool (`palmux-cli.ts`) talking to the server it runs
// under. Its commands:
//   download  the window showing the caller's terminal downloads the named server paths
//             (fire and forget);
//   open      the same window opens the named files as editor tabs and answers what it did;
//   git       the same window opens Source Control on the caller's repository and answers;
//   comments  the review comments of the caller's repository as the agent document (no
//             terminal and no window needed);
//   web       the same window shows a url (or a port on this host) in a web tab and answers;
//   status    the server's version and the caller's terminal, for `palmux status`;
//   wait      held until no editor tab shows the given files, for `palmux open --wait`;
//   notify    marks the place a program runs in: a tmux pane, or a terminal;
//   agent-hook  a Claude Code event and the place it happened in.
// Every reply carries `commands`, so a CLI can tell a server that predates a command.
//
// The terminal is found by its TTY, the join key the restore hints already use: the CLI
// reports its own tty, or under tmux the tty of the tmux client (`#{client_tty}`), which is
// the palmux shell's. An environment variable cannot do this inside tmux, whose server
// hands every pane the environment of whichever shell started it. Outside tmux, a program with
// no terminal on its streams names the tab its shell was started for.
//
// `open` and `git` wait for the window's `cliResult` frame, at most CLI_ANSWER_MS. The
// answer counts only when it comes on the socket the request went out on.

import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { basename, isAbsolute, resolve } from 'node:path';
import type { FastifyError, FastifyInstance, FastifyReply } from 'fastify';
import type { WebSocket } from 'ws';
import {
  CLI_COMMANDS,
  commentsMarkdown,
  encodeServerMessage,
  fileIdentity,
  HOOK_EVENTS,
  isNotifyState,
  isTabId,
  NOTIFY_STATES,
  type CliCommand,
  type CliGoto,
  type CliResultMessage,
  type NotifyState,
  type ReadSnapshot,
  type ScmStatus,
  type ServerMessage,
  type TabMeta,
  viewableKind,
} from '@palmux/shared';
import { placeKey, type AgentEvent, type AgentSessions, type Place } from './agent-sessions';
import type { Attention } from './attention';
import { expandHome, resolveDownload } from './download';
import { regularFile } from './file-rw';
import { listComments, latestRev } from './scm-comments';
import { resolveRepo } from './scm-git';
import { readSnapshot } from './scm-snapshot';
import { getStatus } from './scm-status';
import type { SessionRegistry } from './server';
import { isGen } from './tabs-store';
import type { TmuxClients } from './tmux-clients';
import { APP_VERSION } from './version';

/** How long the server waits for a window to answer `open` or `git`. */
export const CLI_ANSWER_MS = 3000;

/** How long one `wait` request holds before it answers that the files are still open. */
export const CLI_WAIT_MS = 20_000;
/** How long a `wait` with `appear` gives a file's tab to be created before it counts as closed. */
export const CLI_APPEAR_MS = 5000;
/** How often a `wait` looks at the tab list. */
const WAIT_POLL_MS = 100;

/** How a request names the palmux terminal it acts from. */
export type Caller = Exclude<Place, { tmux: unknown }>;

/** A path the server or the window refused, with the reason. */
export interface CliFailure {
  path: string;
  error: string;
}

/** `palmux open`: what the window opened and what was refused, both in argument order. */
export interface CliOpenResult {
  opened: string[];
  failed: CliFailure[];
}

/** `palmux git`: the work tree top the window now shows, and why it could not show the panel. */
export interface CliGitResult {
  repo: string;
  note?: string;
}

/** `palmux web`: the url the window now shows. */
export interface CliWebResult {
  url: string;
}

/** `palmux status`: the server's version and, when the request named one, its terminal. */
export interface CliStatusResult {
  version: string;
  /** Null: no palmux terminal is on the tty. Absent: the request named none. */
  terminal?: { id: string; window: string | null; attached: boolean } | null;
  /** Where the shells run. Absent from an older server, and while a new one looks for its host. */
  ptyHost?: { mode: 'process'; pid: number } | { mode: 'in-process' };
}

/** `wait`: the files that still have an editor tab, in request order. */
export interface CliWaitResult {
  open: string[];
}

/** `palmux comments`: the agent document, `''` when there are no comments. */
export interface CliCommentsResult {
  markdown: string;
}

export interface CliDownloadResult {
  /** Paths sent to the browser, in the order given. */
  sent: string[];
  /** Paths `GET /download` would refuse, with its reason. */
  failed: CliFailure[];
}

/** What a request resolves to; the one exit point sends it and logs it. */
interface Outcome {
  status: number;
  body: Record<string, unknown>;
  /** The tail of the log line: counts or the refusal, never file or comment text. */
  log: string;
}

const refuse = (status: number, error: string): Outcome => ({
  status,
  body: { error },
  log: error,
});

type CliRequest =
  | { cmd: 'download' | 'open'; from: Caller; paths: string[] }
  | { cmd: 'git'; from: Caller; cwd: string }
  | { cmd: 'comments'; cwd: string }
  | { cmd: 'web'; from: Caller; url: string }
  | { cmd: 'status'; from?: Caller }
  | { cmd: 'wait'; paths: string[]; appear: boolean }
  | { cmd: 'notify'; place: Place; state: NotifyState; message?: string }
  | ({ cmd: 'agent-hook' } & AgentEvent);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The terminal a request names. The tty wins, because a program can inherit another tab's id. */
function callerOf({ tty, tab, gen }: Record<string, unknown>): Caller | null {
  if (typeof tty === 'string' && tty !== '') return { tty };
  if (typeof tab !== 'string' || !isTabId(tab)) return null;
  if (gen === undefined) return { tab };
  return isGen(gen) ? { tab, gen } : null;
}

function placeOf(value: unknown): Place | null {
  if (!isRecord(value)) return null;
  const { tmux } = value;
  if (tmux === undefined) return callerOf(value);
  if (!isRecord(tmux)) return null;
  const { socket, sessionId, pane } = tmux;
  if (typeof socket !== 'string' || !isAbsolute(socket)) return null;
  if (typeof sessionId !== 'string' || !/^\$\d+$/.test(sessionId)) return null;
  if (typeof pane !== 'string' || !/^%\d+$/.test(pane)) return null;
  return { tmux: { socket, sessionId, pane } };
}

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

function parseRequest(body: Record<string, unknown>): CliRequest | string {
  const { cmd, paths, cwd, url, appear, state, message, claudePid, claudeStart, payload } = body;
  const from = callerOf(body);
  const place = placeOf(body['place']);
  switch (cmd) {
    case 'download':
    case 'open':
      if (
        from &&
        Array.isArray(paths) &&
        paths.length > 0 &&
        paths.every((p): p is string => typeof p === 'string')
      ) {
        return { cmd, from, paths };
      }
      return `expected { cmd: "${cmd}", tty | tab, paths: [...] }`;
    case 'git':
      return from && typeof cwd === 'string'
        ? { cmd, from, cwd }
        : 'expected { cmd: "git", tty | tab, cwd }';
    case 'comments':
      return typeof cwd === 'string' ? { cmd, cwd } : 'expected { cmd: "comments", cwd }';
    case 'web':
      return from && typeof url === 'string'
        ? { cmd, from, url }
        : 'expected { cmd: "web", tty | tab, url }';
    case 'status':
      if (from) return { cmd, from };
      // A shell with no terminal asks as well, and names none.
      return [body['tty'], body['tab'], body['gen']].every((field) => field === undefined)
        ? { cmd }
        : 'expected { cmd: "status", tty | tab? }';
    case 'wait':
      return Array.isArray(paths) &&
        paths.length > 0 &&
        paths.every((p): p is string => typeof p === 'string' && isAbsolute(p))
        ? { cmd, paths, appear: appear === true }
        : 'expected { cmd: "wait", paths: [absolute paths], appear? }';
    case 'notify':
      if (place && isNotifyState(state)) {
        if (message === undefined) return { cmd, place, state };
        if (typeof message === 'string') return { cmd, place, state, message };
      }
      return `expected { cmd: "notify", place, state: ${NOTIFY_STATES.join(' | ')}, message? }`;
    case 'agent-hook':
      if (place && isRecord(payload)) {
        if (claudePid === null && claudeStart === null) {
          return { cmd, place, claudePid, claudeStart, payload };
        }
        if (isCount(claudePid) && isCount(claudeStart)) {
          return { cmd, place, claudePid, claudeStart, payload };
        }
      }
      return 'expected { cmd: "agent-hook", place, claudePid, claudeStart, payload }';
    default:
      return `expected { cmd: ${CLI_COMMANDS.map((c) => `"${c}"`).join(' | ')}, ... }`;
  }
}

const noAnswer = (): Outcome => ({
  status: 504,
  body: { error: 'no palmux window answered within 3 s' },
  log: 'no answer',
});

const isCommand = (cmd: unknown): cmd is CliCommand => CLI_COMMANDS.some((known) => known === cmd);

/**
 * What `palmux web` was given, as the url a web tab stores: a port is that port on this host
 * (the window shows it through /webproxy), a host with no scheme is http. Null when the result
 * is not an http(s) url.
 */
export function webTarget(target: string): string | null {
  const port = /^\d+$/.test(target) ? Number(target) : null;
  if (port !== null) return port >= 1 && port <= 65535 ? `http://localhost:${port}/` : null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `http://${target}`;
  try {
    const url = new URL(withScheme);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** `/a/b.ts:12` or `/a/b.ts:12:5`: the path and the position, or null for no suffix. */
function splitGoto(path: string): { path: string; line: number; column?: number } | null {
  const m = /^(.+?):(\d+)(?::(\d+))?$/.exec(path);
  if (!m) return null;
  const line = Number(m[2]);
  const column = m[3] === undefined ? undefined : Number(m[3]);
  if (line < 1 || (column !== undefined && column < 1)) return null;
  return column === undefined ? { path: m[1]!, line } : { path: m[1]!, line, column };
}

// A tty comes from the request: keep control characters out of the log line.
const logText = (text: string): string => text.replace(/[\u0000-\u001f\u007f]/g, '?');

/** Where a request came from, for its log line: a tmux server by the name of its socket. */
function originOf(place: Place | null): string {
  if (!place) return 'tty=-';
  if ('tmux' in place) return `tmux=${basename(place.tmux.socket)}:${place.tmux.pane}`;
  return 'tab' in place ? `tab=${place.tab}` : `tty=${place.tty}`;
}

export function registerCliRoutes(
  app: FastifyInstance,
  deps: {
    registry: SessionRegistry;
    maxDownloadBytes: number;
    /** The editor's size cap, the one `GET /file` applies. */
    maxEditBytes: number;
    /** How long `open` and `git` wait for the window; tests shorten it. */
    answerMs?: number | undefined;
    /** How long one `wait` request holds; tests shorten it. */
    waitMs?: number | undefined;
    /** Holds what `notify` says; without it `notify` is refused. */
    attention?: Pick<Attention, 'setPlace'> | undefined;
    /** Takes the events of `agent-hook`; without it they are refused. */
    agentSessions?: Pick<AgentSessions, 'handle'> | undefined;
    /** Asked which terminals show a tmux session before `notify` marks one. */
    tmux?: Pick<TmuxClients, 'refresh'> | undefined;
  },
): void {
  const answerMs = deps.answerMs ?? CLI_ANSWER_MS;
  const waitMs = deps.waitMs ?? CLI_WAIT_MS;
  const pending = new Map<
    string,
    { ws: WebSocket; resolve: (answer: CliResultMessage | null) => void }
  >();

  app.decorate('cliAnswered', (ws: WebSocket, msg: CliResultMessage) => {
    const entry = pending.get(msg.requestId);
    // An unknown id, or an answer on another socket, is not for this request.
    if (entry && entry.ws === ws) entry.resolve(msg);
  });

  /** Send a frame to `ws` and wait for its answer; null when none came in time. */
  const ask = (
    ws: WebSocket,
    frame: (requestId: string) => ServerMessage,
  ): Promise<CliResultMessage | null> => {
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const settle = (answer: CliResultMessage | null): void => {
        clearTimeout(timer);
        pending.delete(requestId);
        resolve(answer);
      };
      const timer = setTimeout(() => settle(null), answerMs);
      pending.set(requestId, { ws, resolve: settle });
      try {
        ws.send(encodeServerMessage(frame(requestId)));
      } catch {
        settle(null);
      }
    });
  };

  const terminalWhere = (isIt: (t: TabMeta) => boolean): TabMeta | undefined =>
    deps.registry.tabs().find((t) => t.kind === 'terminal' && isIt(t));

  /**
   * The id the caller's terminal has now. A shell that was found again under another id still has the
   * old one in its environment, and that id can be another terminal's by now, so a `gen` decides.
   */
  const terminalOf = (from: Caller): string | undefined => {
    if ('tty' in from) return deps.registry.terminalOnTty(from.tty);
    const { tab, gen } = from;
    const id = terminalWhere((t) => (gen === undefined ? t.id === tab : t.nonce === gen))?.id;
    // The list has terminals with no shell too: one nobody looked at since the server started, one
    // whose shell would not start. No program runs in those.
    return id !== undefined && deps.registry.terminal(id) ? id : undefined;
  };

  /**
   * The same, for a request that waits before it acts on the terminal: what this returns is asked
   * then, and names the terminal `from` meant at the start, never one that took its id or its tty
   * since. Without a nonce to know it by, it has to be where it was.
   */
  const terminalKept = (from: Caller): (() => string | undefined) => {
    const id = terminalOf(from);
    const nonce = terminalWhere((t) => t.id === id)?.nonce;
    if (nonce !== undefined) return () => terminalWhere((t) => t.nonce === nonce)?.id;
    return () => (terminalOf(from) === id ? id : undefined);
  };

  /** Without `id` the terminal is not there; with it, no window shows it. */
  const notHere = (from: Caller, id?: string): Outcome => {
    let why = id === undefined ? '' : `no palmux window shows terminal ${id}`;
    if ('tty' in from) why = `no open palmux terminal is on ${from.tty}`;
    else if (id === undefined) why = `tab ${from.tab} is not a live terminal`;
    return refuse(409, `${why}: run this inside a palmux terminal`);
  };

  async function download(from: Caller, paths: string[]): Promise<Outcome> {
    const terminal = terminalKept(from);
    if (terminal() === undefined) return notHere(from);
    const result: CliDownloadResult = { sent: [], failed: [] };
    for (const path of paths) {
      const res = await resolveDownload(path, deps.maxDownloadBytes);
      if (res.kind === 'error') result.failed.push({ path, error: res.message });
      else result.sent.push(path);
    }
    if (result.sent.length > 0) {
      const id = terminal();
      if (id === undefined) return notHere(from);
      const ws = app.terminalSocket(id);
      if (!ws) return notHere(from, id);
      ws.send(encodeServerMessage({ type: 'download', paths: result.sent }));
    }
    return {
      status: 200,
      body: { ...result },
      log: `sent=${result.sent.length} failed=${result.failed.length}`,
    };
  }

  /** The reason a file cannot be opened in its tab, or null. */
  async function openRefusal(path: string): Promise<string | null> {
    const gate = await regularFile(path);
    if (!gate.ok) return gate.message;
    // A viewable file opens in its viewer, which streams it with ranges: the editor's cap is not its limit.
    if (viewableKind(path) !== null) return null;
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch {
      return 'not found';
    }
    return size > deps.maxEditBytes
      ? `file is ${size} bytes; the editor limit is ${deps.maxEditBytes}`
      : null;
  }

  async function open(from: Caller, given: string[]): Promise<Outcome> {
    const terminal = terminalKept(from);
    if (terminal() === undefined) return notHere(from);
    const checked: { given: string; path: string; error: string | null }[] = [];
    const goto: CliGoto[] = [];
    for (const arg of given) {
      // A tab is matched by its url, so `/a/./b.ts` would open a second editor beside the `/a/b.ts`
      // one. `resolve` is the server's file identity (the Explorer names paths the same way); a
      // relative path is kept as typed for its refusal.
      const canonical = (p: string): string => {
        const expanded = expandHome(p);
        return isAbsolute(expanded) ? resolve(expanded) : expanded;
      };
      const path = canonical(arg);
      const error = await openRefusal(path);
      // `file:line[:col]`, the form compilers and agents print, only when the name as typed is not
      // a file: a file really named `notes:12` opens as itself.
      const at = error === null ? null : splitGoto(arg);
      if (at !== null) {
        const file = canonical(at.path);
        if ((await openRefusal(file)) === null) {
          checked.push({ given: arg, path: file, error: null });
          goto.push({ ...at, path: file });
          continue;
        }
      }
      checked.push({ given: arg, path, error });
    }
    const survivors = checked.filter((c) => c.error === null).map((c) => c.path);
    const result: CliOpenResult = { opened: [], failed: [] };
    const report = (): Outcome => ({
      status: 200,
      body: { ...result },
      log: `opened=${result.opened.length} failed=${result.failed.length}`,
    });
    if (survivors.length === 0) {
      for (const c of checked) result.failed.push({ path: c.given, error: c.error ?? '' });
      return report();
    }
    const id = terminal();
    if (id === undefined) return notHere(from);
    const ws = app.terminalSocket(id);
    if (!ws) return notHere(from, id);
    const answer = await ask(ws, (requestId) => ({
      type: 'cliOpen',
      requestId,
      paths: survivors,
      ...(goto.length > 0 ? { goto } : {}),
    }));
    if (answer === null) return noAnswer();
    const reported = new Map<string, { ok: boolean; error?: string }>();
    for (const r of answer.results) if (!reported.has(r.path)) reported.set(r.path, r);
    for (const c of checked) {
      if (c.error !== null) {
        result.failed.push({ path: c.given, error: c.error });
        continue;
      }
      const r = reported.get(c.path);
      if (r === undefined) {
        result.failed.push({ path: c.given, error: 'the window did not report this path' });
      } else if (r.ok) {
        result.opened.push(c.path);
      } else {
        result.failed.push({
          path: c.given,
          error: r.error ?? 'the window could not open this file',
        });
      }
    }
    return report();
  }

  async function git(from: Caller, cwd: string): Promise<Outcome> {
    const terminal = terminalKept(from);
    const repo = await resolveRepo(cwd);
    if (!repo.ok) return refuse(400, repo.error);
    const id = terminal();
    if (id === undefined) return notHere(from);
    const ws = app.terminalSocket(id);
    if (!ws) return notHere(from, id);
    const answer = await ask(ws, (requestId) => ({ type: 'cliGit', requestId, repo: repo.top }));
    if (answer === null) return noAnswer();
    const entry = answer.results[0];
    if (entry === undefined || !entry.ok) {
      return refuse(400, entry?.error ?? 'the window did not open Source Control');
    }
    const result: CliGitResult = {
      repo: repo.top,
      ...(answer.note !== undefined ? { note: answer.note } : {}),
    };
    return { status: 200, body: { ...result }, log: `repo=${repo.top}` };
  }

  async function web(from: Caller, target: string): Promise<Outcome> {
    const url = webTarget(target);
    if (url === null) return refuse(400, `not a port or an http(s) url: ${target}`);
    const id = terminalOf(from);
    if (id === undefined) return notHere(from);
    const ws = app.terminalSocket(id);
    if (!ws) return notHere(from, id);
    const answer = await ask(ws, (requestId) => ({ type: 'cliWeb', requestId, url }));
    if (answer === null) return noAnswer();
    const entry = answer.results[0];
    if (entry === undefined || !entry.ok) {
      return refuse(400, entry?.error ?? 'the window did not open the page');
    }
    const result: CliWebResult = { url };
    return { status: 200, body: { ...result }, log: `url=${url}` };
  }

  function status(from?: Caller): Outcome {
    const result: CliStatusResult = { version: APP_VERSION };
    const host = deps.registry.hostMode();
    if (host) {
      result.ptyHost =
        host.type === 'process' ? { mode: host.type, pid: host.pid } : { mode: host.type };
    }
    if (from) {
      const id = terminalOf(from);
      if (id === undefined && 'tab' in from) return notHere(from);
      result.terminal =
        id === undefined
          ? null
          : {
              id,
              window: deps.registry.windowOf(id) ?? null,
              attached: app.terminalSocket(id) !== undefined,
            };
    }
    return { status: 200, body: { ...result }, log: `version=${APP_VERSION}` };
  }

  /**
   * Held until no editor tab, in any window, shows any of `paths`, or for `waitMs`. With
   * `appear`, a file with no tab yet is given CLI_APPEAR_MS for its tab to be created first: the
   * window answered `open` on its data socket, and its `createTab` travels on its control socket,
   * so the tab can still be on its way.
   */
  async function wait(paths: string[], appear: boolean): Promise<Outcome> {
    const started = Date.now();
    const appearUntil = appear ? started + Math.min(CLI_APPEAR_MS, waitMs) : started;
    const seen = new Set<string>();
    const stillOpen = (): string[] => {
      // Its tabs are not there yet, which says nothing about the files.
      if (!deps.registry.ready()) return paths;
      // By `fileIdentity`, the one a window matches tabs by: it shows a file's existing tab when it
      // is opened under another spelling (`…/./x` for `…/x`), so that tab is the one this file waits
      // on. A `..` is kept: after a symlink, `link/../x` is another file than `x`.
      const shown = new Set(
        deps.registry
          .tabs()
          .filter((t) => t.kind === 'editor' && t.url !== undefined)
          .map((t) => fileIdentity(t.url as string))
          .filter((id) => id !== ''),
      );
      const isShown = (p: string): boolean => shown.has(fileIdentity(p));
      for (const p of paths) if (isShown(p)) seen.add(p);
      const waiting = Date.now() < appearUntil;
      return paths.filter((p) => isShown(p) || (waiting && !seen.has(p)));
    };
    let open = stillOpen();
    while (open.length > 0 && Date.now() - started < waitMs) {
      await new Promise((r) => setTimeout(r, WAIT_POLL_MS));
      open = stillOpen();
    }
    // A path still waiting to appear when the window ends is reported only if it did appear.
    if (deps.registry.ready()) open = open.filter((p) => seen.has(p) || Date.now() < appearUntil);
    const result: CliWaitResult = { open };
    return { status: 200, body: { ...result }, log: `open=${open.length}` };
  }

  async function comments(cwd: string): Promise<Outcome> {
    const repo = await resolveRepo(cwd);
    if (!repo.ok) return refuse(400, repo.error);
    const top = repo.top;
    const list = await listComments(top);
    // A status failure is not fatal: the document is produced unmarked.
    const res = await getStatus(top);
    const status: ScmStatus | null = res.ok ? { ...res.status, commentsRev: latestRev(top) } : null;
    const read: ReadSnapshot = async (repoTop, group, req) => {
      const snap = await readSnapshot({
        top: repoTop,
        group,
        path: req.path,
        ...(req.oldPath !== undefined ? { oldPath: req.oldPath } : {}),
        algorithm: req.algorithm,
        keepToken: false,
      });
      // A rejection is how the shared code learns a read failed.
      if (!snap.ok) throw new Error(snap.error);
      return snap.snapshot;
    };
    const markdown = await commentsMarkdown(top, status, list.comments, read);
    const result: CliCommentsResult = { markdown };
    return { status: 200, body: { ...result }, log: `comments=${list.comments.length}` };
  }

  /** `place` as the server keys it, by the id its terminal has now; null when it is not here. */
  const placeNow = (place: Place): Place | null => {
    if ('tmux' in place) return place;
    const id = terminalOf(place);
    if (id === undefined) return null;
    return 'tab' in place ? { tab: id } : place;
  };
  const nowhere = (): Outcome => refuse(409, 'not in a palmux terminal');

  async function notify(given: Place, state: NotifyState, message?: string): Promise<Outcome> {
    if (!deps.attention) return refuse(501, 'this palmux server does not mark terminals');
    const place = placeNow(given);
    if (!place) return nowhere();
    // A pane nothing was known of shows nowhere until tmux is asked.
    if ('tmux' in place) await deps.tmux?.refresh(place.tmux.socket);
    deps.attention.setPlace(placeKey(place), state, message);
    return { status: 200, body: {}, log: state };
  }

  async function agentHook(event: AgentEvent): Promise<Outcome> {
    if (!deps.agentSessions) return refuse(501, 'this palmux server does not follow agents');
    const place = placeNow(event.place);
    if (!place) return nowhere();
    const { claudePid, claudeStart, payload } = event;
    const applied = await deps.agentSessions.handle({ place, claudePid, claudeStart, payload });
    const name = HOOK_EVENTS.find((known) => known === payload['hook_event_name']);
    const log = `${name ?? 'unknown event'} ${applied ? 'applied' : 'ignored'}`;
    return { status: 200, body: {}, log };
  }

  async function handle(req: CliRequest): Promise<Outcome> {
    switch (req.cmd) {
      case 'download':
        return download(req.from, req.paths);
      case 'open':
        return open(req.from, req.paths);
      case 'git':
        return git(req.from, req.cwd);
      case 'comments':
        return comments(req.cwd);
      case 'web':
        return web(req.from, req.url);
      case 'status':
        return status(req.from);
      case 'wait':
        return wait(req.paths, req.appear);
      case 'notify':
        return notify(req.place, req.state, req.message);
      case 'agent-hook':
        return agentHook(req);
    }
  }

  /** The one exit point: every reply carries `commands`, and every request logs one line. */
  const finish = (reply: FastifyReply, cmd: string, place: Place | null, out: Outcome) => {
    const origin = logText(originOf(place));
    console.info(`palmux: cli ${cmd} ${origin} -> ${out.status} ${logText(out.log)}`);
    return reply.code(out.status).send({ ...out.body, commands: CLI_COMMANDS });
  };

  // Only the CLI posts here. A browser always sends an Origin on a cross-site POST, and
  // the session cookie would ride along with it, so refuse any request that has one.
  const fromBrowser = (origin: string | undefined): Outcome | null =>
    origin === undefined ? null : refuse(403, 'the CLI endpoint does not take browser requests');

  app.post(
    '/cli',
    {
      // Fastify parses the body before the handler runs, so a body it cannot read (bad or empty
      // JSON, another content type, over the size limit) would otherwise get Fastify's own reply:
      // no `commands`, no log line, and a 400 even for a browser. Its text is never echoed, since
      // the parser's message can quote the body.
      errorHandler: (error: FastifyError, req, reply) => {
        const status = error.statusCode ?? 500;
        const out =
          fromBrowser(req.headers.origin) ??
          (status === 413
            ? refuse(413, 'the request body is too large')
            : status >= 400 && status < 500
              ? refuse(status, 'the request body is not JSON')
              : refuse(500, 'the server could not complete the command'));
        return finish(reply, '-', null, out);
      },
    },
    async (req, reply) => {
      const body = isRecord(req.body) ? req.body : {};
      const cmd = isCommand(body['cmd']) ? body['cmd'] : '-';
      const place = callerOf(body) ?? placeOf(body['place']);

      let out = fromBrowser(req.headers.origin);
      if (out === null) {
        const parsed = parseRequest(body);
        if (typeof parsed === 'string') {
          out = refuse(400, parsed);
        } else {
          try {
            out = await handle(parsed);
          } catch (error) {
            // The comment store or git failed in a way the user cannot act on: say so briefly.
            out = refuse(500, 'the server could not complete the command');
            console.warn(`palmux: cli ${cmd} failed: ${logText(String(error))}`);
          }
        }
      }
      return finish(reply, cmd, place, out);
    },
  );
}
