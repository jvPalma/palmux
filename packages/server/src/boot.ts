// ── boot and shutdown ─────────────────────────────────────────────────────────
//
// The steps of `index.ts` that have rules of their own: taking the port, keeping the registry
// connected to its PTY host, and ending once. They are apart because `index.ts` runs the server
// when it is imported.

import { closeSync, readlinkSync } from 'node:fs';
import type { FastifyInstance } from 'fastify';

import { ptyHostOff, type PtyHostClient, type PtyHostConnection } from './pty-host-client';
import { localPtyHost } from './pty-host-local';
import { PTY_HOST_PROTOCOL } from './pty-host-protocol';
import { releaseAllLocks } from './scm-index';
import type { SessionRegistry } from './server';
import type { GroupsStore, TabsStore } from './tabs-store';

const BIND_RETRY_MS = 200;
const BIND_LIMIT_MS = 5000;
const HOST_RETRY_MS = 1000;
const RECONCILE_RETRY_MS = 200;
/** How long a clean shutdown may take before we exit anyway (systemd's own
 *  patience is 90s, and it ends in SIGKILL for every process in the unit). */
const SHUTDOWN_GRACE_MS = 3000;
/** How often the last write of the tabs is tried again. With the grace period this has to stay
 *  under the five seconds `scripts/stop.sh` gives a server. */
const LAST_FLUSH_RETRIES = 5;
const LAST_FLUSH_RETRY_MS = 200;

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

function isPtyMaster(fd: number): boolean {
  try {
    return readlinkSync(`/proc/self/fd/${fd}`).endsWith('/ptmx');
  } catch {
    return false;
  }
}

/**
 * A 1.4 server that updates itself starts this one with its shells: their pty masters from fd 3 on,
 * their screens in the environment, where each new shell would find those of the others. Closing
 * the masters ends the shells, which held open would run on where nobody can reach them. For
 * before this process opens a pty: until then every master it has is one of those.
 */
export function dropHandoff(): void {
  if (process.env['PALMUX_HANDOFF'] === undefined) return;
  delete process.env['PALMUX_HANDOFF'];
  for (let fd = 3; isPtyMaster(fd); fd++) closeSync(fd);
}

/**
 * Takes the port, which is the lock on this server's terminals: whoever fails here has not touched
 * them. A successor waits for the server it replaces to let go of it.
 */
export async function listen(
  app: FastifyInstance,
  address: { port: number; host: string },
  successor: boolean,
): Promise<void> {
  const limit = Date.now() + BIND_LIMIT_MS;
  for (;;) {
    try {
      await app.listen(address);
      return;
    } catch (error) {
      const taken = error instanceof Error && 'code' in error && error.code === 'EADDRINUSE';
      if (!successor || !taken || Date.now() >= limit) throw error;
      await pause(BIND_RETRY_MS);
    }
  }
}

/**
 * Connects `registry` to the PTY host, and again whenever the connection is lost, until `detach`.
 * Shells run in this process only when there is no host at all: beside one that merely does not
 * answer they would double every terminal.
 */
export function linkPtyHost(options: {
  registry: SessionRegistry;
  connect: () => Promise<PtyHostConnection>;
  /** Another server has the host now, so this one must end without writing anything. */
  onSuperseded: () => void;
}): { detach(): void } {
  const { registry, connect } = options;
  let client: PtyHostClient | null = null;
  /** The pid of the host whose shells the registry had last. */
  let attached: number | undefined;
  let stopped = false;

  const runLocally = (
    why = ptyHostOff() ? 'PALMUX_PTY_HOST=off' : 'pty-host binary not found',
  ): void => {
    console.warn(`palmux: ${why}, PTYs run in-process (shells end with the server)`);
    void registry.adopt(localPtyHost());
  };

  const logAttached = ({ mode, sessions }: PtyHostClient): void => {
    const pid = mode.type === 'process' ? mode.pid : undefined;
    const shells = sessions.filter((session) => !session.exit).length;
    if (pid === attached) {
      console.info(`palmux: pty-host reconnected sessions=${shells}`);
      return;
    }
    if (attached !== undefined) console.info('palmux: pty-host gone, cold restore');
    console.info(`palmux: pty-host attached protocol=${PTY_HOST_PROTOCOL} sessions=${shells}`);
    attached = pid;
  };

  const superseded = (): void => {
    stopped = true;
    // A reconcile that still waits for a rename must not finish.
    registry.suspend();
    options.onSuperseded();
  };

  /** Settles when the connection is lost or its inventory could not be taken over. */
  const follow = async (host: PtyHostClient): Promise<void> => {
    client = host;
    const lost = new Promise<void>((done) => {
      host.onClose(() => {
        registry.suspend();
        console.info('palmux: pty-host connection lost, reconnecting');
        done();
      });
    });
    host.onSuperseded(superseded);
    if (await registry.adopt(host)) {
      logAttached(host);
      await lost;
      return;
    }
    host.detach();
    await pause(RECONCILE_RETRY_MS);
  };

  const run = async (): Promise<void> => {
    let silent = false;
    // Before a host is asked: it would send what its shells print to a server that cannot take it.
    await registry.load();
    while (!stopped) {
      const found = await connect();
      // First, because the fields of a client may be named like the other answers.
      if (found && 'detach' in found) {
        if (stopped) return found.detach();
        silent = false;
        await follow(found);
        continue;
      }
      if (stopped) return;
      if (found === null || 'notStarted' in found) {
        if (attached !== undefined) console.info('palmux: pty-host gone, cold restore');
        return runLocally(
          found ? `pty-host did not start (see ${found.notStarted.logPath})` : undefined,
        );
      }
      if ('superseded' in found) return superseded();
      if ('exited' in found) {
        client = found.exited;
        client.onSuperseded(superseded);
        void registry.adopt(client);
        runLocally();
        // The host may forget a shell only once its tab is gone from the disk.
        await registry.forgotten();
        return client.detach();
      }
      // An incompatible host was told to leave: the next try starts one of this version.
      if ('unreachable' in found) {
        if (!silent) console.warn(`palmux: pty-host ${found.unreachable.pid} is not answering`);
        silent = true;
        await pause(HOST_RETRY_MS);
      }
    }
  };
  void run();

  return {
    detach() {
      stopped = true;
      client?.detach();
    },
  };
}

/**
 * The one way out of a running server. The graceful end and its deadline finish through the same
 * last steps, which run once.
 */
export function createShutdown(options: {
  registry: SessionRegistry;
  restoreSessions: boolean;
  detachHost: () => void;
  app: { closeSockets(): void; close(): Promise<unknown> };
  /** In the order they are written. */
  stores: Pick<GroupsStore | TabsStore, 'flush'>[];
  startSuccessor: () => void;
  exit: (code: number) => void;
}): (reason: 'signal' | 'update') => void {
  const { registry, app } = options;
  let stopping = false;
  let finished = false;

  const finish = (reason: 'signal' | 'update'): void => {
    if (finished) return;
    finished = true;
    end(reason, LAST_FLUSH_RETRIES);
  };

  const end = (reason: 'signal' | 'update', retries: number): void => {
    const saved = options.stores.every((store) => store.flush());
    if (!saved && retries > 0) {
      setTimeout(() => end(reason, retries - 1), LAST_FLUSH_RETRY_MS);
      return;
    }
    // A source-control write holds git's `index.lock` for a few milliseconds. A lock still held
    // when we go would answer every later git command in that repository with "another git process
    // seems to be running". Only now, never earlier: an unlink while a write is still in flight
    // could let it rename a stranger's lock over the index.
    releaseAllLocks();
    if (!saved) {
      // No successor either: it would take over the terminals from files that are out of date.
      console.error('palmux: the tabs could not be saved, exiting without them');
      options.exit(1);
      return;
    }
    // Last, so that it reads the final tabs. A supervisor starts the next server itself.
    const supervised = process.env['INVOCATION_ID'] ?? process.env['PALMUX_SUPERVISED'];
    if (reason === 'update' && supervised === undefined) options.startSuccessor();
    options.exit(0);
  };

  return (reason) => {
    if (stopping) return;
    stopping = true;
    // Before the capture, not after: closing a server without a PTY host kills every
    // shell, and the exit handler must not mistake that for the user closing a tab
    // (which deletes the snapshot).
    registry.beginShutdown();
    const saved = options.restoreSessions ? registry.snapshotForRestore(true) : 0;
    if (saved) console.log(`restore: saved ${saved} terminal snapshot(s)`);
    // From here on nothing may close a tab: not the idle sweep, nor a kill a browser still sent.
    registry.suspend();
    // The host keeps its shells for the next server.
    options.detachHost();
    // Sockets first: Fastify's close() waits for open connections, and an
    // upgraded WebSocket is one, so a single attached browser used to hold the
    // stop open until systemd lost patience and SIGKILLed the cgroup (taking
    // every shell with it). Snapshots are already on disk by this point.
    app.closeSockets();
    // And a floor under it regardless. Whatever else is holding the event loop,
    // the snapshots are written, so exiting is strictly better than being killed.
    setTimeout(() => finish(reason), SHUTDOWN_GRACE_MS);
    void app.close().finally(() => finish(reason));
  };
}
