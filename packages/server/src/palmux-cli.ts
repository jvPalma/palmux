// The `palmux` command-line tool, run from a shell inside a palmux terminal (see
// `scripts/palmux`). It talks to the palmux server on this machine over `POST /cli`
// (`cli-api.ts`), which finds the terminal it runs in and reaches the browser window
// showing it. What it can do is `CLI_USAGE`.
//
// Claude Code runs it on every event (`agent-hook`), so what only one command needs is
// imported by that command.

import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isatty } from 'node:tty';
import { promisify } from 'node:util';
import {
  AGENT_SKILL,
  CLAUDE_HOOKS,
  isNotifyState,
  renderCliUsage,
  type CliCommand,
} from '@palmux/shared';
import type { AgentEvent, Place } from './agent-sessions';
import { appConfigPath, resolveAppConfig } from './app-config';
import { SESSION_COOKIE } from './auth';
import type {
  Caller,
  CliCommentsResult,
  CliDownloadResult,
  CliFailure,
  CliGitResult,
  CliOpenResult,
  CliStatusResult,
  CliWaitResult,
  CliWebResult,
} from './cli-api';
import { configDir } from './config';

export const USAGE = renderCliUsage();

/** `/dev/pts/16` → `pts/16`, the form the server names a terminal's tty by; null for anything else. */
export function ttyName(device: string): string | null {
  const m = /^\/dev\/(pts\/\d+|tty[A-Za-z0-9]+)$/.exec(device.trim());
  return m ? m[1]! : null;
}

const linkOfFd = (fd: number): string => readlinkSync(`/proc/self/fd/${fd}`);

function streamTty(readFd: (fd: number) => string): Caller | null {
  for (const fd of [0, 1, 2]) {
    try {
      const tty = ttyName(readFd(fd));
      if (tty) return { tty };
    } catch {
      /* not open */
    }
  }
  return null;
}

/** What `buildShellEnv` told the shell. The id can be an old one, which `gen` makes up for. */
function envTab(env: NodeJS.ProcessEnv): Caller | null {
  const tab = env['PALMUX_TAB_ID'];
  const gen = env['PALMUX_TAB_GEN'];
  return tab ? { tab, ...(gen ? { gen } : {}) } : null;
}

/**
 * The palmux terminal whose window a command acts on. Under tmux the process is on a tmux
 * pane's tty, so it asks tmux which client is looking at this session: that client is the
 * one running in the palmux terminal. A program can inherit the variables of another
 * terminal than the one it is on, so they count only when no stream is a terminal, not even one
 * that does not say which (`/dev/tty`), and never inside tmux, whose server hands every pane the
 * variables of the shell that started it.
 */
export function callerTerminal(
  env: NodeJS.ProcessEnv,
  run: (cmd: string, args: string[]) => string = (cmd, args) =>
    execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
  readFd: (fd: number) => string = linkOfFd,
  isTty: (fd: number) => boolean = isatty,
): Caller | null {
  if (env['TMUX']) {
    try {
      const tty = ttyName(run('tmux', ['display-message', '-p', '#{client_tty}']));
      return tty ? { tty } : null;
    } catch {
      return null;
    }
  }
  return streamTty(readFd) ?? ([0, 1, 2].some(isTty) ? null : envTab(env));
}

/** What one tmux command prints. Rejects when it fails or does not answer. */
export async function askTmux(args: string[], signal?: AbortSignal): Promise<string> {
  const { tmuxBinary } = await import('./tmux');
  const { stdout } = await promisify(execFile)(tmuxBinary() ?? 'tmux', args, {
    timeout: 3000,
    killSignal: 'SIGKILL',
    ...(signal ? { signal } : {}),
  });
  return stdout;
}

/**
 * Where a program runs, for the state it reports: a tmux pane whether a client shows it or not,
 * else the terminal its shell was started for.
 */
export async function callerPlace(
  env: NodeJS.ProcessEnv,
  run: (args: string[]) => Promise<string> = askTmux,
  readFd: (fd: number) => string = linkOfFd,
): Promise<Place | null> {
  if (!env['TMUX']) return envTab(env) ?? streamTty(readFd);
  // The path, the pid of the server and a session. The path can hold commas.
  const socket = /^(.+),\d+,\d+$/.exec(env['TMUX'])?.[1];
  const pane = env['TMUX_PANE'];
  if (!socket || !pane) return null;
  const ask = ['-S', socket, 'display-message', '-p', '-t', pane, '#{session_id}'];
  const sessionId = (await run(ask).catch(() => '')).trim();
  return sessionId ? { tmux: { socket, sessionId, pane } } : null;
}

type ClaudeProcess = Pick<AgentEvent, 'claudePid' | 'claudeStart'>;

/** How many parents of a hook are looked at: a shell or two stand between it and Claude Code. */
const CLAUDE_LEVELS = 8;

/** The Claude Code that `pid` runs under, with its start time, because pids are recycled. */
export function claudeAbove(pid = process.pid, procRoot = '/proc'): ClaudeProcess {
  let at = pid;
  for (let level = 0; level <= CLAUDE_LEVELS; level += 1) {
    let stat: string;
    try {
      stat = readFileSync(join(procRoot, String(at), 'stat'), 'utf8');
    } catch {
      break;
    }
    // `pid (name) state ppid …`, and the name may hold spaces and parentheses.
    const end = stat.lastIndexOf(')');
    const fields = stat.slice(end + 2).split(' ');
    if (stat.slice(stat.indexOf('(') + 1, end) === 'claude') {
      return { claudePid: at, claudeStart: Number(fields[19]) };
    }
    at = Number(fields[1]);
  }
  return { claudePid: null, claudeStart: null };
}

/** A path as the server reads it: absolute, or `~`/`~/…` (its home); anything else is under `cwd`. */
export function serverPath(cwd: string, arg: string): string {
  if (arg.startsWith('/') || arg === '~' || arg.startsWith('~/')) return arg;
  return resolve(cwd, arg);
}

/** How a command finds where it runs. */
export interface Callers {
  caller: () => Caller | null;
  place: () => Promise<Place | null>;
}

export interface CliDeps extends Callers {
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** The Claude Code this process runs under. */
  claude: () => ClaudeProcess;
  /** All of stdin. */
  input: () => Promise<string>;
  /** POST the body to the local server's `/cli`; resolves to the status and the raw body. */
  post: (body: object) => Promise<{ status: number; text: string }>;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Raw stdout, no newline added. */
  write: (text: string) => void;
  /** The checkout's version; a function so a run that does not print it never pays for the git call behind it. */
  version: () => Promise<string>;
  /** Where `post` goes, for `palmux status`. */
  address: string;
  sleep: (ms: number) => Promise<void>;
}

/** How many times `open --wait` retries an unreachable server, a second apart (a restart). */
const WAIT_RETRIES = 60;
const WAIT_RETRY_MS = 1000;

const HELP_FLAGS = new Set(['-h', '--help']);

/**
 * Split the arguments at `--`: options before it, every argument after it a literal operand.
 * `valued` is the option whose next argument is its value; without one it is an option like any
 * other.
 */
function splitOptions(
  args: string[],
  valued?: string,
): { options: string[]; operands: string[]; value: string | undefined } {
  const options: string[] = [];
  const operands: string[] = [];
  let value: string | undefined;
  let literal = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (literal) operands.push(arg);
    else if (arg === '--') literal = true;
    else if (arg === valued && i + 1 < args.length) {
      i += 1;
      value = args[i];
    } else if (arg.startsWith('-') && arg !== '-') options.push(arg);
    else operands.push(arg);
  }
  return { options, operands, value };
}

/** What a command prints and where: `write` is stdout with no newline added. */
export interface CliLine {
  to: 'out' | 'err' | 'write';
  text: string;
}

/** How a command ended. One refused path makes it a failure, although the others went. */
export interface CliOutcome {
  ok: boolean;
  lines: CliLine[];
  exitCode: number;
}

type Failed = CliOutcome & { ok: false };

const out = (text: string): CliLine => ({ to: 'out', text });
const err = (text: string): CliLine => ({ to: 'err', text });
const done = (lines: CliLine[]): CliOutcome => ({ ok: true, lines, exitCode: 0 });
const failed = (lines: CliLine[], exitCode = 1): Failed => ({ ok: false, lines, exitCode });
const failure = (message: string): Failed => failed([err(`palmux: ${message}`)]);
const wrongUsage = (): Failed => failed([err(USAGE)], 2);

export interface RequestBody {
  cmd: CliCommand;
  [field: string]: unknown;
}
export type BuiltRequest = { ok: true; body: RequestBody } | Failed;

/**
 * The `/cli` body of a command, or why there is none. `args` are its operands, with the options
 * already taken out (the text of `notify` is its second), and relative paths among them are read
 * from `cwd`.
 */
export async function buildRequest(
  cmd: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  { caller, place }: Callers = {
    caller: () => callerTerminal(env),
    place: () => callerPlace(env),
  },
): Promise<BuiltRequest> {
  /** The body of a command that acts on the window showing the caller's terminal. */
  const onWindow = (name: CliCommand, fields: object): BuiltRequest => {
    const terminal = caller();
    if (terminal) return { ok: true, body: { cmd: name, ...terminal, ...fields } };
    return failure(`this shell has no terminal; run palmux ${name} inside a palmux terminal`);
  };
  switch (cmd) {
    case 'download':
    case 'open':
      if (args.length === 0) return wrongUsage();
      return onWindow(cmd, { paths: args.map((arg) => serverPath(cwd, arg)) });
    case 'web':
      return args.length === 1 ? onWindow(cmd, { url: args[0] }) : wrongUsage();
    case 'git':
      return args.length === 0 ? onWindow(cmd, { cwd }) : wrongUsage();
    case 'comments':
      return args.length === 0 ? { ok: true, body: { cmd, cwd } } : wrongUsage();
    case 'status':
      return args.length === 0 ? { ok: true, body: { cmd, ...caller() } } : wrongUsage();
    case 'notify': {
      const [state, message] = args;
      if (!isNotifyState(state) || args.length > 2) return wrongUsage();
      const where = await place();
      if (!where) return failure('not in a palmux terminal');
      return {
        ok: true,
        body: { cmd, place: where, state, ...(message ? { message } : {}) },
      };
    }
    default:
      return wrongUsage();
  }
}

/** What the server answered, as received, or why it could not be asked. */
export type CliReply = { status: number; text: string } | { unreachable: string };

export async function request(deps: Pick<CliDeps, 'post'>, body: object): Promise<CliReply> {
  try {
    return await deps.post(body);
  } catch (e) {
    return { unreachable: (e as Error).message };
  }
}

function readReply(
  cmd: CliCommand,
  reply: CliReply,
): { ok: true; body: Record<string, unknown> } | Failed {
  if ('unreachable' in reply) {
    return failure(`cannot reach the palmux server (${reply.unreachable})`);
  }
  const predates = failure(`this palmux server predates \`palmux ${cmd}\`; restart it`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.text);
  } catch {
    // The SPA shell or a 404 page: a server started before `/cli` existed.
    return predates;
  }
  const body: Record<string, unknown> =
    typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const commands = body['commands'];
  // Without `commands`, a download reply comes from an older server that knows download only.
  if (Array.isArray(commands) ? !commands.includes(cmd) : cmd !== 'download') return predates;
  if (reply.status !== 200) {
    const error = body['error'];
    return failure(typeof error === 'string' ? error : `server answered ${reply.status}`);
  }
  return { ok: true, body };
}

/** What `status` says beside the server's answer: this checkout, and what was asked where. */
export interface StatusContext {
  version: string;
  address: string;
  asked: RequestBody;
}

/** What a command says about the reply to it. Only `status` reads `mine`, and says more with it. */
export function interpretReply(cmd: CliCommand, reply: CliReply, mine?: StatusContext): CliOutcome {
  const read = readReply(cmd, reply);
  if (!read.ok) return read;
  const paths = (verb: string, handled: string[]): CliOutcome => {
    const refused = (read.body['failed'] as CliFailure[] | undefined) ?? [];
    const lines = [
      ...handled.map((path) => out(`${verb} ${path}`)),
      ...refused.map(({ path, error }) => err(`palmux: ${path}: ${error}`)),
    ];
    return refused.length > 0 ? failed(lines) : done(lines);
  };
  switch (cmd) {
    case 'download':
      return paths('downloading', (read.body as unknown as CliDownloadResult).sent);
    case 'open':
      return paths('opened', (read.body as unknown as CliOpenResult).opened);
    case 'web':
      return done([out(`opened ${(read.body as unknown as CliWebResult).url}`)]);
    case 'git': {
      const { repo, note } = read.body as unknown as CliGitResult;
      return done([out(`Source Control: ${repo}`), ...(note ? [err(`palmux: ${note}`)] : [])]);
    }
    case 'comments': {
      const { markdown } = read.body as unknown as CliCommentsResult;
      return done(markdown === '' ? [] : [{ to: 'write', text: markdown }]);
    }
    case 'status':
      return describeStatus(read.body as unknown as CliStatusResult, mine);
    case 'wait':
    case 'notify':
    case 'agent-hook':
      return done([]);
  }
}

/**
 * Whether two versions can be the same build. What `yarn build:cli` and `yarn bundle` make names no
 * commit, so then the releases are all there is to compare.
 */
function sameBuild(a: string, b: string): boolean {
  if (a.includes('+') && b.includes('+')) return a === b;
  return a.split('+')[0] === b.split('+')[0];
}

function describeTerminal(terminal: CliStatusResult['terminal']): string {
  if (!terminal) return 'not a palmux terminal';
  const where = terminal.window ? `in detached window ${terminal.window}` : 'in the main window';
  return `terminal ${terminal.id}, ${terminal.attached ? `shown ${where}` : `${where}, not shown now`}`;
}

function describeStatus(
  { version, terminal, ptyHost }: CliStatusResult,
  mine?: StatusContext,
): CliOutcome {
  const lines = [out(`server  ${version}${mine ? ` at ${mine.address}` : ''}`)];
  if (ptyHost) {
    lines.push(
      out(`pty-host  ${ptyHost.mode === 'process' ? `pid ${ptyHost.pid}` : ptyHost.mode}`),
    );
  }
  const tty = mine?.asked['tty'];
  const tab = mine?.asked['tab'];
  if (tty) lines.push(out(`tty     ${tty}: ${describeTerminal(terminal)}`));
  else if (tab) lines.push(out(`tab     ${tab}: ${describeTerminal(terminal)}`));
  else if (mine || terminal === undefined) {
    lines.push(out('tty     none: this shell has no terminal'));
  } else lines.push(out(describeTerminal(terminal)));
  if (mine && !sameBuild(version, mine.version)) {
    lines.push(
      err('palmux: the server runs another build than this checkout; restart it to update it'),
    );
  }
  return done(lines);
}

/**
 * `open --wait`: ask until no editor tab shows any of `paths`. The first request gives a tab that
 * is still being created time to appear. A server that cannot be reached is asked again for a
 * minute, because its tabs survive a restart.
 */
async function waitClosed(deps: CliDeps, paths: string[]): Promise<CliOutcome> {
  let open = paths;
  let first = true;
  let misses = 0;
  while (open.length > 0) {
    const reply = await request(
      deps,
      first ? { cmd: 'wait', paths: open, appear: true } : { cmd: 'wait', paths: open },
    );
    const read = readReply('wait', reply);
    if (!read.ok) {
      misses += 1;
      if (!('unreachable' in reply) || misses > WAIT_RETRIES) return read;
      await deps.sleep(WAIT_RETRY_MS);
      continue;
    }
    misses = 0;
    first = false;
    const still = (read.body as unknown as CliWaitResult).open;
    open = Array.isArray(still) ? open.filter((p) => still.includes(p)) : [];
  }
  return done([]);
}

/** The fields of a hook event the server reads. Others can hold a whole file. */
const HOOK_FIELDS = [
  'hook_event_name',
  'session_id',
  'transcript_path',
  'cwd',
  'message',
  'notification_type',
  'tool_name',
  'prompt',
];
/** Longer than any path; a longer prompt only names the session. */
const HOOK_FIELD_MAX = 4096;

/** Tell the server about the Claude Code event on stdin. */
async function agentHook(deps: CliDeps): Promise<void> {
  const [text, place] = await Promise.all([deps.input(), deps.place()]);
  if (!place) return;
  const given = Object(JSON.parse(text)) as Record<string, unknown>;
  const payload: Record<string, string> = {};
  for (const field of HOOK_FIELDS) {
    const value = given[field];
    if (typeof value === 'string') payload[field] = value.slice(0, HOOK_FIELD_MAX);
  }
  await deps.post({ cmd: 'agent-hook', place, ...deps.claude(), payload });
}

/** The commands that ask no server themselves; null for any other. */
async function runLocal(
  cmd: string,
  operands: string[],
  deps: CliDeps,
): Promise<CliOutcome | null> {
  const [action] = operands;
  switch (cmd) {
    case 'hooks': {
      if (operands.length !== 1) return wrongUsage();
      if (action === 'print') return done([out(JSON.stringify(CLAUDE_HOOKS, null, 2))]);
      if (action !== 'install') return wrongUsage();
      const { claudeConfigDir, installHooks } = await import('./claude-hooks');
      const installed = await installHooks(claudeConfigDir(deps.env));
      if (!installed.ok) return failure(installed.error);
      const { path, changed, backup } = installed;
      if (!changed) return done([out(`the hooks are already installed in ${path}`)]);
      return done([
        out(`added the hooks to ${path}`),
        ...(backup ? [out(`the old file is ${backup}`)] : []),
      ]);
    }
    case 'skill':
      return action === undefined ? done([{ to: 'write', text: AGENT_SKILL }]) : wrongUsage();
    case 'mcp': {
      if (action !== undefined) return wrongUsage();
      const { serveMcp } = await import('./palmux-mcp');
      await serveMcp(deps, await deps.version());
      return done([]);
    }
    default:
      return null;
  }
}

/** The options of a command; `--message` is one only while its text is missing. */
const OPTIONS = new Map([
  ['open', ['-w', '--wait']],
  ['notify', ['--message']],
]);

/** Run one invocation; resolves to the exit status. */
export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const [cmd, ...args] = argv;
  if (cmd === undefined || cmd === 'help' || HELP_FLAGS.has(cmd)) {
    deps.out(USAGE);
    return 0;
  }
  if (cmd === '-v' || cmd === '--version' || cmd === 'version') {
    deps.out(`palmux ${await deps.version()}`);
    return 0;
  }
  const print = ({ lines, exitCode }: CliOutcome): number => {
    for (const { to, text } of lines) deps[to](text);
    return exitCode;
  };
  const isNotify = cmd === 'notify';
  const { options, operands, value } = splitOptions(args, isNotify ? '--message' : undefined);
  if (options.some((option) => HELP_FLAGS.has(option))) {
    deps.out(USAGE);
    return 0;
  }
  if (cmd === 'agent-hook') {
    // Claude Code would show a failure to its user, and takes an exit 2 as an order to stop.
    await agentHook(deps).catch(() => {});
    return 0;
  }
  const unknown = options.find((option) => !OPTIONS.get(cmd)?.includes(option));
  if (unknown !== undefined) {
    deps.err(`palmux: unknown option '${unknown}'`);
    return print(wrongUsage());
  }
  if (isNotify && (options.length > 0 || operands.length !== 1)) return print(wrongUsage());
  const local = await runLocal(cmd, operands, deps);
  if (local) return print(local);
  const given = value === undefined ? operands : [...operands, value];
  const built = await buildRequest(cmd, given, deps.cwd, deps.env, deps);
  if (!built.ok) return print(built);
  const { body } = built;
  if (body.cmd === 'status') {
    const version = await deps.version();
    // Said before the server is asked, which can fail.
    deps.out(`palmux  ${version}`);
    const mine = { version, address: deps.address, asked: body };
    return print(interpretReply(body.cmd, await request(deps, body), mine));
  }
  const reply = await request(deps, body);
  const status = print(interpretReply(body.cmd, reply));
  // The only option `open` has asks to wait.
  const read = options.length > 0 ? readReply(body.cmd, reply) : null;
  if (!read?.ok) return status;
  const opened = [...new Set((read.body as unknown as CliOpenResult).opened)];
  if (opened.length === 0) return status;
  if (!(read.body['commands'] as string[]).includes('wait')) {
    return print(failure('this palmux server predates `palmux open --wait`; restart it'));
  }
  return print(await waitClosed(deps, opened)) || status;
}

/** POST to the palmux server this machine's config names, with its session cookie. */
export function serverAddress(): string {
  const cfg = resolveAppConfig();
  const wildcard = cfg.host === '' || cfg.host === '0.0.0.0' || cfg.host === '::';
  const host = wildcard ? '127.0.0.1' : cfg.host.includes(':') ? `[${cfg.host}]` : cfg.host;
  return `http://${host}:${cfg.port}`;
}

/** Each file is absent, or is a file that gives all it has. A pipe would keep who reads it. */
const READ_ALL =
  'for f; do [ ! -e "$f" ] || { [ -f "$f" ] && cat "$f" >/dev/null; } || exit 1; done';

/**
 * Whether what `serverAddress` and `localPost` read can be read now. They read synchronously, which
 * no deadline interrupts, and a thread stuck in a read holds the exit of its process as well. So
 * another process reads first: one that is stuck (a pipe, a disk that went away) can be left behind.
 */
export async function configAnswers(signal: AbortSignal): Promise<boolean> {
  const files = [appConfigPath(), join(configDir(), 'secret')];
  try {
    await promisify(execFile)('sh', ['-c', READ_ALL, 'sh', ...files], {
      signal,
      killSignal: 'SIGKILL',
    });
    return true;
  } catch {
    return false;
  }
}

export function localPost(address = serverAddress(), signal?: AbortSignal): CliDeps['post'] {
  const cfg = resolveAppConfig();
  return async (body) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (cfg.auth) {
      const secret = readFileSync(join(configDir(), 'secret'), 'utf8').trim();
      headers['cookie'] = `${SESSION_COOKIE}=${secret}`;
    }
    const res = await fetch(`${address}/cli`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      ...(signal ? { signal } : {}),
    });
    return { status: res.status, text: await res.text() };
  };
}
