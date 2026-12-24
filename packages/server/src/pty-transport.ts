// ── PTY transport ─────────────────────────────────────────────────────────────
//
// The narrow surface PtySession needs from a pty, so that a shell of the PTY host
// and one of this process look the same to it. Here is the one of this process.

import { spawn as ptySpawn } from 'node-pty';

export interface PtyTransport {
  readonly pid: number;
  /** Each listener registration returns the way to stop listening. */
  onData(cb: (data: string) => void): () => void;
  onExit(cb: (exitCode: number, signal: number | null) => void): () => void;
  /** Only a transport whose host parses titles itself reports them. */
  onTitle?(cb: (title: string) => void): () => void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}

export function spawnTransport(
  shell: string,
  args: string[],
  opts: { cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv },
): PtyTransport {
  const p = ptySpawn(shell, args, {
    name: 'xterm-256color',
    cols: opts.cols,
    rows: opts.rows,
    cwd: opts.cwd,
    env: opts.env,
  });
  return {
    pid: p.pid,
    onData: (cb) => {
      const listener = p.onData(cb);
      return () => listener.dispose();
    },
    onExit: (cb) => {
      const listener = p.onExit(({ exitCode, signal }) => cb(exitCode, signal ?? null));
      return () => listener.dispose();
    },
    write: (d) => p.write(d),
    resize: (c, r) => p.resize(c, r),
    kill: (s) => p.kill(s),
  };
}
