// ── Source Control: a project's file names, for Quick Open ────────────────────
//
// What git counts as part of the project: the tracked files and the untracked
// ones it does not ignore.

import { spawn } from 'node:child_process';
import {
  GIT_TIMEOUT_MS,
  gitFailure,
  homeDir,
  type GitFailureReason,
  type ScmFailure,
} from './scm-git';

export const SCM_FILES_MAX_ENTRIES = 50_000;
export const SCM_FILES_MAX_BYTES = 32 * 1024 * 1024;

export type ScmFilesResult =
  | {
      ok: true;
      root: string;
      /** Relative to `root`. */
      files: string[];
      /** A limit stopped the list, so files are missing. */
      truncated: boolean;
    }
  | ScmFailure;

// `runGit` hands over git's output once git is done, and this list has to stop at a limit. So git
// is started here, in the environment and with the arguments `runGit` gives it, which are private
// to that module; `scm-files.test.ts` fails when the two differ.
const GIT_ARGS = [
  '--no-optional-locks',
  '--literal-pathspecs',
  '-c',
  'core.quotepath=false',
  '-c',
  'core.fsmonitor=false',
  'ls-files',
  '-z',
  '--cached',
  '--others',
  '--exclude-standard',
];

const gitEnv = (): Record<string, string> => {
  const xdg = process.env['XDG_CONFIG_HOME'];
  const tmp = process.env['TMPDIR'];
  return {
    PATH: process.env['PATH'] || '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDir(),
    LC_ALL: 'C',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_LITERAL_PATHSPECS: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...(xdg ? { XDG_CONFIG_HOME: xdg } : {}),
    ...(tmp ? { TMPDIR: tmp } : {}),
  };
};

/**
 * Collects the whole NUL-terminated names of an output that arrives in pieces; a name cut off at
 * the end is dropped. `push` answers false once a limit left something out.
 */
export function createFileListReader(
  maxEntries: number,
  maxBytes: number,
): { push(chunk: Buffer): boolean; files(): string[] } {
  // A set, because a conflicted file is listed once for each of its stages.
  const files = new Set<string>();
  let bytesLeft = maxBytes;
  // Bytes and not text: a chunk can end in the middle of a character.
  let partial: Buffer = Buffer.alloc(0);
  return {
    push(chunk) {
      const data = Buffer.concat([partial, chunk.subarray(0, bytesLeft)]);
      const cut = chunk.length > bytesLeft;
      bytesLeft -= Math.min(chunk.length, bytesLeft);
      let start = 0;
      for (let end = data.indexOf(0); end !== -1; end = data.indexOf(0, start)) {
        const name = data.toString('utf8', start, end);
        start = end + 1;
        // A nested repository is listed as `dir/`: a folder, with no file to open.
        if (name.endsWith('/') || files.has(name)) continue;
        if (files.size === maxEntries) return false;
        files.add(name);
      }
      partial = data.subarray(start);
      return !cut;
    },
    files: () => [...files],
  };
}

/** `top` is a work tree's canonical top, as `checkRepo` answers it. */
export function listScmFiles(
  top: string,
  limits: { maxEntries?: number; maxBytes?: number } = {},
): Promise<ScmFilesResult> {
  const reader = createFileListReader(
    limits.maxEntries ?? SCM_FILES_MAX_ENTRIES,
    limits.maxBytes ?? SCM_FILES_MAX_BYTES,
  );
  return new Promise((resolve) => {
    const child = spawn('git', ['-C', top, ...GIT_ARGS], {
      env: gitEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      // A group of its own, so that ending git ends whatever it started.
      detached: true,
    });
    let stderr = '';
    let settled = false;
    const finish = (result: ScmFilesResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const fail = (reason: GitFailureReason, message: string, code: number | null = null): void =>
      finish(
        gitFailure({ ok: false, reason, code, stdout: Buffer.alloc(0), stderr, message }, 'files'),
      );
    const kill = (): void => {
      try {
        process.kill(-(child.pid as number), 'SIGKILL');
      } catch {
        // The group is gone already, or git never started.
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => {
      kill();
      fail('timeout', `git ls-files timed out after ${GIT_TIMEOUT_MS} ms`);
    }, GIT_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled || reader.push(chunk)) return;
      kill();
      finish({ ok: true, root: top, files: reader.files(), truncated: true });
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 64 * 1024) stderr += chunk;
    });
    child.on('error', (e) => fail('spawn', e.message));
    child.on('close', (code) => {
      if (code === 0) finish({ ok: true, root: top, files: reader.files(), truncated: false });
      else fail('exit', `git ls-files failed (${code}): ${stderr.trim().split('\n')[0]}`, code);
    });
  });
}
