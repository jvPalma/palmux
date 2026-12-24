// ── tmux session discovery ────────────────────────────────────────────────────
//
// Palmux stays ignorant of tmux everywhere else (session-restore just replays
// whatever was in the foreground). This module is the one deliberate exception:
// the new-tab chooser offers the tmux sessions already running on THIS host, so
// opening a terminal can go straight into one instead of typing the attach.
//
// It only ever READS the session list and builds a command string. Nothing here
// starts, kills or reconfigures a tmux server.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { quoteArgv } from './session-restore';

export interface TmuxSession {
  name: string;
  /** A client is currently attached. Picking it will DETACH that client. */
  attached: boolean;
}

export interface TmuxListing {
  /** False when tmux is not installed — the chooser hides the whole section. */
  available: boolean;
  /** Alphabetical, case-insensitive. Empty when no server is running. */
  sessions: TmuxSession[];
  /**
   * tmux ran and failed for a reason other than "no server running" (a timeout, a
   * crash). The chooser shows it with a Retry: read as an empty server, it said
   * "No tmux sessions running" over a host with 23 live ones.
   */
  error?: string;
}

/**
 * tmux forbids `.` and `:` in a session name (they are its target syntax), and
 * a control character would break out of the line we type into the shell — the
 * quoting below cannot save that, exactly as in session-restore. The name comes
 * off a query parameter, so it is untrusted twice over: validated here, quoted
 * again at the point of use.
 */
export function isTmuxSessionName(name: string): boolean {
  // Hyphens, underscores and spaces are all legal and all common
  // (JOB_RUNNER-0), so only tmux's own target punctuation and control
  // characters are excluded.
  // oxlint-disable-next-line no-control-regex
  return name.length > 0 && name.length <= 128 && !/[.:\u0000-\u001f\u007f]/.test(name);
}

/**
 * The command typed into a fresh shell to land in `session`.
 *
 * `new-session -A` is attach-or-create, so a session that disappeared between
 * the listing and the click still opens something rather than erroring; `-D`
 * makes the attach half detach whoever else is on it. Stealing is the deliberate
 * choice (verified against tmux 3.7b: client count stays 1 across the second
 * attach): tmux sizes a window to its SMALLEST client, so a parallel attach from
 * a phone would silently shrink the same session on a desktop.
 *
 * `null` means "a new session with no name" — tmux picks the next free number.
 */
export function tmuxAttachCommand(session: string | null): string {
  if (session === null) return 'tmux new-session';
  return quoteArgv(['tmux', 'new-session', '-A', '-D', '-s', session]);
}

const LIST_FORMAT = '#{session_name}\t#{?session_attached,1,0}';

/**
 * Where to look for tmux when it is not on PATH.
 *
 * This is not defensive padding — it is the difference between the feature
 * working and silently reporting "tmux is not installed". Palmux runs as a
 * systemd USER UNIT, whose PATH is systemd's minimal default
 * (/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin), not the login
 * shell's. A Homebrew tmux — the case this was caught on, with 26 live sessions
 * the server could not see — lives outside all of it.
 *
 * The command TYPED into a terminal still says plain `tmux`: that runs in the
 * user's own shell, with the user's own PATH, which is the right resolver there.
 */
const TMUX_FALLBACKS = [
  '/usr/local/bin/tmux',
  '/usr/bin/tmux',
  '/opt/homebrew/bin/tmux',
  '/home/linuxbrew/.linuxbrew/bin/tmux',
  join(homedir(), '.linuxbrew/bin/tmux'),
  join(homedir(), '.local/bin/tmux'),
];

/** Resolved once per process — a binary does not move while we run. */
let resolvedTmux: string | null | undefined;

export function tmuxBinary(): string | null {
  if (resolvedTmux !== undefined) return resolvedTmux;
  resolvedTmux = TMUX_FALLBACKS.find((p) => existsSync(p)) ?? null;
  return resolvedTmux;
}

const LIST_TIMEOUT_MS = 3000;

interface TmuxRun {
  code: number;
  stdout: string;
  stderr: string;
  missing: boolean;
  timedOut: boolean;
}

function runTmuxList(bin: string): Promise<TmuxRun> {
  return new Promise((resolve) => {
    execFile(
      bin,
      ['list-sessions', '-F', LIST_FORMAT],
      { timeout: LIST_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const failure = err as { code?: unknown; killed?: boolean } | null;
        const code = failure?.code;
        // ENOENT is the only answer that means "there is no tmux here".
        resolve({
          code: typeof code === 'number' ? code : err ? 1 : 0,
          stdout,
          stderr,
          missing: code === 'ENOENT',
          timedOut: failure?.killed === true,
        });
      },
    );
  });
}

/**
 * What tmux prints when there is simply no server: a working tmux with nothing to list. A stale
 * socket is "no server running on <path>"; no socket at all is "error connecting to <path>
 * (No such file or directory)". Any other connect error (a socket we may not open) is a failure.
 * tmux localises only LC_CTYPE and LC_TIME, so the errno text is always the C locale's.
 */
const NO_SERVER = /no server running|^error connecting to .*\(No such file or directory\)$/m;

/** Why a listing failed, in words the chooser can show. */
function listFailure(run: TmuxRun): string {
  if (run.timedOut) return `tmux did not answer within ${LIST_TIMEOUT_MS / 1000} s`;
  return run.stderr.trim().split('\n')[0] || `tmux exited with code ${run.code}`;
}

/** The tmux sessions running on this host, alphabetical. Never throws. */
export async function listTmuxSessions(): Promise<TmuxListing> {
  // PATH first: it is right whenever palmux was started from a shell, and it
  // honours a tmux the user deliberately put ahead of the system one.
  let out = await runTmuxList('tmux');
  if (out.missing) {
    const bin = tmuxBinary();
    if (!bin) return { available: false, sessions: [] };
    out = await runTmuxList(bin);
  }
  const { stdout, missing } = out;
  if (missing) return { available: false, sessions: [] };
  if (out.code !== 0 && !NO_SERVER.test(out.stderr)) {
    return { available: true, sessions: [], error: listFailure(out) };
  }
  const sessions: TmuxSession[] = [];
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const tab = line.lastIndexOf('\t');
    if (tab <= 0) continue;
    const name = line.slice(0, tab);
    // A name tmux itself allows but we could not safely type back is dropped
    // rather than offered: a row that errors on click is worse than no row.
    if (!isTmuxSessionName(name)) continue;
    sessions.push({ name, attached: line.slice(tab + 1) === '1' });
  }
  // Case-insensitive but PUNCTUATION-SIGNIFICANT. `localeCompare` at base
  // sensitivity treats `_` and `-` as ignorable, which scattered a real host's
  // names: api_gateway-0 collated as apigateway0 and landed after the
  // whole api_gateway_* group it belongs with, which reads as a bug.
  sessions.sort((a, b) => {
    const x = a.name.toLowerCase();
    const y = b.name.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  });
  return { available: true, sessions };
}
