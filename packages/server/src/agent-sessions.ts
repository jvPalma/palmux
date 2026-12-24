// The Claude Code sessions palmux knows about, fed by the `palmux agent-hook` events.
//
// A session is keyed by where it runs (a tmux pane, or the terminal itself), never by the tab that
// shows it: tmux moves a terminal between sessions, and a session can run with no terminal showing
// it. The entry belongs to one Claude PROCESS, named by its pid and start time, because hooks are
// separate processes and arrive late: an event of a Claude that is gone must not touch its
// successor in the same pane. Nothing is persisted; after a restart the next event of each Claude
// creates its entry again.
//
// A Claude started without the hooks has no entry. The chat can still find it through /proc and
// read its transcript, but only by a guess (`unhookedSessions`), so nothing is ever typed into it.

import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { readdir, readlink, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { AttentionState } from '@palmux/shared';
import type { Attn } from './attention';
import { HOOK_EVENTS, type HookEvent } from './claude-hooks';
import { openRegular, type OpenedFile } from './file-raw';
import { argvOf, foregroundPid } from './session-restore';
import {
  every,
  tmuxSocketOf,
  type Every,
  type PaneRef,
  type TmuxClients,
  type TmuxPane,
} from './tmux-clients';

/** Where a program runs, as `palmux agent-hook` and `palmux notify` report it. */
export type Place =
  | { tmux: PaneRef & { sessionId: string } }
  | { tab: string; gen?: string }
  | { tty: string };

export const paneKey = ({ socket, pane }: PaneRef): string => `tmux:${socket}:${pane}`;

/** The pane a `placeKey` names, or null when it names a terminal. A socket path may hold a colon. */
export function paneOfKey(key: string): PaneRef | null {
  const m = /^tmux:(.+):(%\d+)$/.exec(key);
  return m ? { socket: m[1]!, pane: m[2]! } : null;
}

export function placeKey(place: Place): string {
  if ('tmux' in place) return paneKey(place.tmux);
  return 'tab' in place ? `tab:${place.tab}` : `tty:${place.tty}`;
}

export interface AgentSession {
  /** The handle of this entry, minted anew for another Claude in the same place. */
  readonly reg: string;
  readonly key: string;
  place: Place;
  /** Claude's id of the conversation; `/clear` and `/resume` change it. */
  sessionId: string;
  /** Null when the hook found no Claude above it; such an entry has no process to check. */
  readonly claudePid: number | null;
  readonly claudeStart: number | null;
  /** As the hook gave it. The file may not exist yet: `openTranscript` on every read. */
  transcriptPath: string | null;
  cwd: string | null;
  firstPrompt: string | null;
  /** What this Claude is doing. Whether somebody has looked is `attention.ts`'s to know. */
  attn: Omit<Attn, 'acked'>;
  lastEventAt: number;
  /** Found without the hooks: its transcript is a guess, so nothing may be typed into it. */
  readonly readOnly?: true;
}

/** A session as one terminal shows it. */
export interface ShownSession extends AgentSession {
  /** In the active pane of the terminal's tmux session, or in the terminal itself. */
  active: boolean;
}

/** A terminal whose shell runs. */
export interface AgentTerminal {
  /** Its shell. */
  pid: number;
  /** `pts/7`; absent until the shell has opened it. */
  tty?: string | undefined;
  write(data: string): void;
}

export interface AgentEvent {
  /** A `tab` must be the terminal's current id: it is the key. */
  place: Place;
  claudePid: number | null;
  claudeStart: number | null;
  /** The JSON Claude Code gave the hook on stdin. */
  payload: Record<string, unknown>;
}

export interface AgentSessionsOptions {
  tmux: Pick<TmuxClients, 'refresh' | 'pane' | 'panesOn'>;
  /** The shell of a terminal named by its tab or tty. */
  shellPid: (place: Exclude<Place, { tmux: unknown }>) => number | undefined;
  /** A session entered the state `session.attn` now holds, through a hook event or the chat. */
  onState: (session: AgentSession, event: HookEvent | 'chat') => void;
  onRemoved: (session: AgentSession) => void;
  procRoot?: string;
  every?: Every;
  now?: () => number;
}

export interface AgentSessions {
  /** Apply one hook event. False when it was ignored as unknown, stale or not of this place. */
  handle(event: AgentEvent): Promise<boolean>;
  /** The sessions a terminal displays: its own, and those of the tmux session its tty shows now. */
  ofTerminal(tab: string, tty?: string): AgentSession[];
  /**
   * The chat typed into this session. No hook reports an answered question, and the one that
   * reports a prompt comes later.
   */
  setWorking(session: AgentSession): void;
  /** The tmux panes that hold a session, for the tmux poll. */
  panes(): PaneRef[];
  /** Drop the sessions of panes that are gone. */
  evictPanes(panes: PaneRef[]): void;
  /** Drop the sessions that ran directly in a terminal whose record is removed. */
  forgetTerminal(tab: string, tty?: string): void;
}

const LIVENESS_MS = 2000;

export interface ProcStat {
  ppid: number;
  /** Its process group. */
  group: number;
  /** The process group that reads from its terminal now; -1 without one. */
  foreground: number;
  /** Pids are recycled, so only the pair of pid and start time names a process. */
  start: number;
}

/**
 * Fields 4, 5, 8 and 22 of `/proc/<pid>/stat`, or null when the process is gone. A zombie is gone:
 * it has exited, and only its parent has not asked how.
 */
export function procStat(pid: number, procRoot = '/proc'): ProcStat | null {
  let line: string;
  try {
    line = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8');
  } catch {
    return null;
  }
  // From field 3 on: the name before it may hold spaces and parentheses.
  const fields = line.slice(line.lastIndexOf(')') + 2).split(' ');
  if (fields[0] === 'Z' || fields[0] === 'X') return null;
  return {
    ppid: Number(fields[1]),
    group: Number(fields[2]),
    foreground: Number(fields[5]),
    start: Number(fields[19]),
  };
}

/** More levels than any real process tree has: /proc can change between two reads and form a loop. */
const MAX_ANCESTORS = 64;

function descendsFrom(pid: number, ancestor: number, procRoot: string): boolean {
  let at = pid;
  for (let depth = 0; depth < MAX_ANCESTORS && at > 0; depth += 1) {
    if (at === ancestor) return true;
    at = procStat(at, procRoot)?.ppid ?? 0;
  }
  return false;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

const isHookEvent = (name: unknown): name is HookEvent =>
  HOOK_EVENTS.some((known) => known === name);

/** The state an event puts its session in, or null when it says nothing about it. */
function stateAfter(
  event: Exclude<HookEvent, 'SessionEnd'>,
  payload: Record<string, unknown>,
): { state: AttentionState; message?: string } | null {
  switch (event) {
    case 'SessionStart':
      return { state: 'none' };
    case 'UserPromptSubmit':
      return { state: 'working' };
    case 'PermissionRequest':
      return { state: 'waiting', message: `Permission: ${text(payload['tool_name']) ?? 'a tool'}` };
    case 'Notification': {
      const type = payload['notification_type'];
      if (type !== 'permission_prompt' && type !== 'idle_prompt') return null;
      const message = text(payload['message']);
      return { state: 'waiting', ...(message === null ? {} : { message }) };
    }
    case 'Stop':
      return { state: 'done' };
  }
}

export function createAgentSessions({
  tmux,
  shellPid,
  onState,
  onRemoved,
  procRoot = '/proc',
  every: repeat = every,
  now = Date.now,
}: AgentSessionsOptions): AgentSessions {
  const entries = new Map<string, AgentSession>();
  let stopTimer: (() => void) | null = null;

  const isAlive = (pid: number, start: number | null): boolean =>
    procStat(pid, procRoot)?.start === start;

  const remove = (session: AgentSession): void => {
    entries.delete(session.key);
    if (entries.size === 0) {
      stopTimer?.();
      stopTimer = null;
    }
    onRemoved(session);
  };

  const removeKey = (key: string): void => {
    const session = entries.get(key);
    if (session) remove(session);
  };

  const evictDead = (): void => {
    for (const session of entries.values()) {
      const { claudePid, claudeStart } = session;
      if (claudePid !== null && !isAlive(claudePid, claudeStart)) remove(session);
    }
  };

  /** Whether a live process runs in this place, and not merely says so. */
  const runsIn = (place: Place, pid: number): boolean => {
    const root = 'tmux' in place ? tmux.pane(place.tmux)?.pid : shellPid(place);
    return root !== undefined && descendsFrom(pid, root, procRoot);
  };

  return {
    async handle({ place, claudePid, claudeStart, payload }) {
      const event = payload['hook_event_name'];
      const sessionId = text(payload['session_id']);
      if (!isHookEvent(event) || sessionId === null) return false;
      // The pane's process, and which terminals show it, as they are for this event.
      if ('tmux' in place) {
        await tmux.refresh(place.tmux.socket);
        // Its entry went with the pane, and the last hooks of what ran there must not bring it back.
        if (!tmux.pane(place.tmux)) return false;
      }
      // An event can come before the next check: neither a late one of a Claude that has exited nor
      // the entry it left may decide anything here.
      evictDead();
      if (claudePid !== null && !isAlive(claudePid, claudeStart)) return false;

      const key = placeKey(place);
      const held = entries.get(key);
      const ours = held?.claudePid === claudePid && held.claudeStart === claudeStart ? held : null;
      if (event === 'SessionEnd') {
        if (ours?.sessionId !== sessionId) return false;
        remove(ours);
        return true;
      }

      let session: AgentSession;
      if (ours) {
        session = ours;
        if (session.sessionId !== sessionId) {
          // Any other event with another id is a late one of the previous conversation.
          if (event !== 'SessionStart' && event !== 'UserPromptSubmit') return false;
          session.sessionId = sessionId;
          session.transcriptPath = null;
          session.firstPrompt = null;
        }
      } else {
        // Another Claude takes a held place only when it is known to run there and started later.
        // The one it replaced can still be alive (suspended, or running the new one as its child),
        // and its late events must not take the place back.
        if (
          held &&
          (claudePid === null ||
            claudeStart === null ||
            claudeStart <= (held.claudeStart ?? -1) ||
            !runsIn(place, claudePid))
        ) {
          return false;
        }
        session = {
          reg: randomBytes(8).toString('hex'),
          key,
          place,
          sessionId,
          claudePid,
          claudeStart,
          transcriptPath: null,
          cwd: null,
          firstPrompt: null,
          attn: { state: 'none', since: now() },
          lastEventAt: now(),
        };
        entries.set(key, session);
        stopTimer ??= repeat(LIVENESS_MS, evictDead);
        if (held) onRemoved(held);
      }

      session.place = place;
      session.lastEventAt = now();
      session.transcriptPath = text(payload['transcript_path']) ?? session.transcriptPath;
      session.cwd = text(payload['cwd']) ?? session.cwd;
      if (event === 'UserPromptSubmit') session.firstPrompt ??= text(payload['prompt']);

      const next = stateAfter(event, payload);
      // A repeat is no change, except a permission: answering one fires no hook, so the next
      // question arrives while the state still says `waiting`.
      if (next && (next.state !== session.attn.state || event === 'PermissionRequest')) {
        session.attn = { ...next, since: now() };
        onState(session, event);
      }
      return true;
    },

    ofTerminal(tab, tty) {
      const keys = [`tab:${tab}`];
      if (tty !== undefined) keys.push(`tty:${tty}`, ...tmux.panesOn(tty).map(paneKey));
      return keys.flatMap((key) => entries.get(key) ?? []);
    },

    setWorking(session) {
      if (entries.get(session.key) !== session || session.attn.state === 'working') return;
      session.attn = { state: 'working', since: now() };
      onState(session, 'chat');
    },

    panes: () =>
      [...entries.values()].flatMap(({ place }) => ('tmux' in place ? [place.tmux] : [])),

    evictPanes(panes) {
      for (const pane of panes) removeKey(paneKey(pane));
    },

    forgetTerminal(tab, tty) {
      removeKey(`tab:${tab}`);
      if (tty !== undefined) removeKey(`tty:${tty}`);
    },
  };
}

/** Every process's name. /proc has no index by name, so this reads each one. */
function processNames(procRoot: string): Map<number, string> {
  const names = new Map<number, string>();
  for (const entry of readdirSync(procRoot)) {
    const pid = Number(entry);
    if (!Number.isInteger(pid)) continue;
    try {
      names.set(pid, readFileSync(join(procRoot, entry, 'comm'), 'utf8').trimEnd());
    } catch {
      // It ended meanwhile.
    }
  }
  return names;
}

function cwdOf(pid: number, procRoot: string): string | null {
  try {
    return readlinkSync(join(procRoot, String(pid), 'cwd'));
  } catch {
    // It ended, or it is another user's.
    return null;
  }
}

/** The environment a process was started with. Empty when it ended, or is another user's. */
function envOf(pid: number, procRoot: string): NodeJS.ProcessEnv {
  try {
    const vars = readFileSync(join(procRoot, String(pid), 'environ'), 'utf8').split('\0');
    return Object.fromEntries(
      vars.map((entry) => {
        const [name = '', ...value] = entry.split('=');
        return [name, value.join('=')];
      }),
    );
  } catch {
    return {};
  }
}

/** The folder in `projects` Claude Code names after a working directory. */
const projectOf = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/** The `.jsonl` file of a folder written last, or null when it has none. */
async function newestTranscript(dir: string): Promise<string | null> {
  const files = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const dated = await Promise.all(
    files
      .filter((f) => f.isFile() && f.name.endsWith('.jsonl'))
      .map(async ({ name }) => {
        const path = join(dir, name);
        return {
          path,
          at: await stat(path).then(
            (s) => s.mtimeMs,
            () => 0,
          ),
        };
      }),
  );
  return dated.toSorted((a, b) => b.at - a.at)[0]?.path ?? null;
}

export interface UnhookedOptions {
  tmux: Pick<TmuxClients, 'panesOn' | 'panesNow'>;
  /** The places (`AgentSession.key`) whose session the hooks have registered. */
  registered: readonly string[];
  projectsDir: string;
  procRoot?: string;
}

/**
 * The Claudes a terminal shows that no hook has reported, for reading only: its foreground program,
 * or what runs under the panes of the tmux session it shows. Nothing says which transcript is
 * whose, so it is the newest one of the folder the Claude works in, and there is none to offer when
 * two Claudes share that folder.
 */
export async function unhookedSessions(
  tab: string,
  { pid, tty }: Pick<AgentTerminal, 'pid' | 'tty'>,
  { tmux, registered, projectsDir, procRoot = '/proc' }: UnhookedOptions,
): Promise<ShownSession[]> {
  const leader = foregroundPid(pid, procRoot);
  if (leader === null) return [];
  const names = processNames(procRoot);
  const claudes = [...names.keys()].filter((p) => names.get(p) === 'claude');
  if (claudes.length === 0) return [];

  /** The panes of the tmux client in the foreground, which a wrapper may have started. */
  const panesShown = async (): Promise<TmuxPane[]> => {
    if (tty === undefined) return [];
    const polled = tmux.panesOn(tty);
    if (polled.length > 0) return polled;
    const client = [...names.keys()].find(
      (p) => names.get(p)!.startsWith('tmux') && procStat(p, procRoot)?.group === leader,
    );
    if (client === undefined) return [];
    const argv = argvOf(client, procRoot);
    return argv === null ? [] : tmux.panesNow(tmuxSocketOf(argv, envOf(client, procRoot)), tty);
  };

  const found: { claude: number; place: Place; active: boolean }[] = [];
  if (names.get(leader) === 'claude') {
    const taken = registered.includes(`tab:${tab}`) || registered.includes(`tty:${tty}`);
    if (!taken) found.push({ claude: leader, place: { tab }, active: true });
  } else {
    const panes = (await panesShown()).filter((p) => !registered.includes(paneKey(p)));
    for (const claude of claudes) {
      const pane = panes.find((p) => descendsFrom(claude, p.pid, procRoot));
      if (!pane) continue;
      const { socket, sessionId, current } = pane;
      const place = { tmux: { socket, sessionId, pane: pane.pane } };
      found.push({ claude, place, active: current });
    }
  }

  const projects = claudes.map((p) => projectOf(cwdOf(p, procRoot) ?? ''));
  const sessions = found.map(async ({ claude, place, active }): Promise<ShownSession[]> => {
    const cwd = cwdOf(claude, procRoot);
    const start = procStat(claude, procRoot)?.start;
    if (cwd === null || start === undefined) return [];
    const project = projectOf(cwd);
    if (projects.filter((p) => p === project).length > 1) return [];
    const transcriptPath = await newestTranscript(join(projectsDir, project));
    if (transcriptPath === null) return [];
    const key = placeKey(place);
    return [
      {
        // Nothing is held between two requests, so the same Claude has to get the same handle.
        reg: createHash('sha256').update(`${key}:${claude}:${start}`).digest('hex').slice(0, 16),
        key,
        place,
        sessionId: basename(transcriptPath, '.jsonl'),
        claudePid: claude,
        claudeStart: start,
        transcriptPath,
        cwd,
        firstPrompt: null,
        attn: { state: 'none', since: 0 },
        lastEventAt: 0,
        readOnly: true,
        active,
      },
    ];
  });
  return (await Promise.all(sessions)).flat();
}

/**
 * Open a session's transcript for one read, or null while there is none: Claude Code creates the
 * file some time after the session starts. The path comes from a hook, so the file actually opened
 * must be a regular `.jsonl` under Claude's projects folder, whatever links led to it. The caller
 * owns the handle.
 */
export async function openTranscript(
  path: string,
  projectsDir: string,
): Promise<OpenedFile | null> {
  const opened = await openRegular(path);
  if (!opened.ok) return null;
  try {
    const [file, root] = await Promise.all([
      readlink(`/proc/self/fd/${opened.handle.fd}`),
      realpath(projectsDir),
    ]);
    if (file.endsWith('.jsonl') && file.startsWith(`${root}/`)) return opened;
  } catch {
    // Without /proc or a projects folder nothing proves where the file is.
  }
  await opened.handle.close();
  return null;
}
