// ── in-process PTYs ───────────────────────────────────────────────────────────
//
// The `PtyHostClient` interface over node-pty, for a server without a host binary. Its shells
// end with the server.

import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';

import {
  encodeSpawn,
  failedSpawn,
  heldEvent,
  keyOf,
  SessionChannel,
  type PtyHostClient,
  type SessionExit,
  type SessionKey,
  type SpawnRequest,
} from './pty-host-client';
import { spawnTransport, type PtyTransport } from './pty-transport';

/** How long a shell has after SIGHUP before SIGKILL. */
const KILL_AFTER_MS = 3000;

type Local = {
  key: SessionKey;
  channel: SessionChannel;
  pty: PtyTransport;
  closing: boolean;
  exited: boolean;
};

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Whether `shell` names a program, found the way `execvp` finds it from `cwd`. */
function isProgram(shell: string, cwd: string, path = '/usr/bin:/bin'): boolean {
  const folders = shell.includes('/') ? [cwd] : path.split(delimiter);
  return folders.some((folder) => {
    const file = resolve(cwd, folder, shell);
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  });
}

export function localPtyHost(): PtyHostClient {
  const sessions = new Map<string, Local>();
  const exits = heldEvent<[SessionKey, SessionExit]>();

  /** node-pty reports a missing shell or directory only as an exit, which would close the tab. */
  function start(request: SpawnRequest): { pty: PtyTransport; cwdFallback: boolean } {
    const { shell, env } = request;
    const home = env['HOME'];
    const cwd = isDirectory(request.cwd) ? request.cwd : home && isDirectory(home) ? home : '/';
    // Being a directory is not enough: without search permission the shell cannot start in it.
    accessSync(cwd, constants.X_OK);
    if (!isProgram(shell, cwd, env['PATH'])) throw new Error(`no such shell: ${shell}`);
    const size = { cols: Math.max(1, request.cols), rows: Math.max(1, request.rows) };
    const pty = spawnTransport(shell, ['-l'], { ...size, cwd, env });
    return { pty, cwdFallback: cwd !== request.cwd };
  }

  function spawn(request: SpawnRequest): SessionChannel {
    if (sessions.has(keyOf(request))) return failedSpawn('id in use');
    let started: ReturnType<typeof start>;
    try {
      // Only for its checks: what a host process refuses is refused here too.
      encodeSpawn(request);
      started = start(request);
    } catch (error) {
      return failedSpawn(error);
    }
    const { pty, cwdFallback } = started;
    const channel = new SessionChannel(
      {
        // A shell that ignores SIGHUP lives on until the SIGKILL, and must not run what was
        // typed or restored meanwhile.
        write: (data) => {
          if (!session.closing) pty.write(data);
        },
        resize: (cols, rows) => pty.resize(cols, rows),
        kill: (signal) => pty.kill(signal),
      },
      { titles: false, restoreCommand: request.restoreCommand },
    );
    const session: Local = {
      key: { id: request.id, gen: request.gen },
      channel,
      pty,
      closing: false,
      exited: false,
    };
    sessions.set(keyOf(request), session);
    channel.started({ pid: pty.pid, fresh: true, cwdFallback });
    pty.onData((data) => channel.deliver({ type: 'data', data }));
    pty.onExit((exitCode, signal) => {
      session.exited = true;
      // node-pty says 0 for no signal.
      const exit = { exitCode, signal: signal || null };
      channel.deliver({ type: 'exit', exit });
      exits.emit({ ...session.key }, exit);
    });
    return channel;
  }

  return {
    mode: { type: 'in-process' },
    hostScrollbackBytes: Infinity,
    sessions: [],
    spawn,
    transport: (key) => sessions.get(keyOf(key))?.channel,
    ring: () => undefined,
    close(key) {
      const session = sessions.get(keyOf(key));
      if (!session || session.closing || session.exited) return;
      session.closing = true;
      session.pty.kill();
      const force = setTimeout(() => {
        if (!session.exited) session.pty.kill('SIGKILL');
      }, KILL_AFTER_MS);
      force.unref();
    },
    forget(key) {
      if (sessions.get(keyOf(key))?.exited) sessions.delete(keyOf(key));
    },
    rename(key, newId) {
      const session = sessions.get(keyOf(key));
      if (!session || session.closing || session.exited) {
        return Promise.resolve({ ok: false, error: 'source not live' });
      }
      if ([...sessions.values()].some((other) => other.key.id === newId)) {
        return Promise.resolve({ ok: false, error: 'id in use' });
      }
      sessions.delete(keyOf(key));
      session.key = { id: newId, gen: key.gen };
      sessions.set(keyOf(session.key), session);
      return Promise.resolve({ ok: true });
    },
    onSessionExit: (cb) => exits.on(cb),
    onClose: () => () => {},
    onSuperseded: () => () => {},
    detach: () => {},
  };
}
