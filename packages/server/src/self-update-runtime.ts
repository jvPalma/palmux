// ── Self-update runtime deps ──────────────────────────────────────────────────
//
// The real I/O behind `self-update.ts`'s injected `UpdateDeps`: talk to the
// GitHub Releases API, download the bundle, swap it atomically, and health-check
// the result. self-update.ts owns the POLICY (what is verified, what rolls back);
// this file owns the plumbing, so the policy stays unit-testable without a
// network or a filesystem.
//
// `apiBase` is injectable for exactly one reason: it lets the whole flow be
// exercised end-to-end against a local fake release server, which is the only way
// to test this without publishing a real signed release.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { accessSync, constants, existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Release, ReleaseAsset, UpdateDeps } from './self-update';

export const GITHUB_API_BASE = 'https://api.github.com';

/** Refuse absurd downloads outright rather than filling the disk. */
const MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 30_000;
/** How long each part of a staged bundle has to print its version. */
const HEALTH_CHECK_MS = 10_000;

/** Starts the server, or the `palmux` command from the files beside it. */
const LAUNCHER = 'palmux';
/** The server never reads them, so it runs just as well without a command. */
const COMMAND_FILES = ['palmux-cli.mjs', 'palmux-cli-commands.txt', 'palmux-mcp.mjs'];

/**
 * In a bundle from before it goes live until its health-check has passed. The server can be restarted
 * in between, from this very bundle, and the next process has only the disk to learn from that the
 * previous one is still the bundle to keep. Inside the bundle, so one rename moves both.
 */
const UNPROVEN = '.unproven';
/** A bundle that was rolled back, until it is deleted: `<prefix><hex><suffix>` beside the live one. */
const WORK_PREFIX = '.palmux-update-';
const REJECTED = '.rejected';

export interface UpdateRuntimeOptions {
  repo: string;
  /** Directory holding the live bundle (the `bin/` dir). */
  bundleDir: string;
  /** The server inside the bundle, which the health-check asks for its `--version`. */
  entryName?: string;
  notify: UpdateDeps['notify'];
  apiBase?: string;
  fetchImpl?: typeof fetch;
}

interface GhAsset {
  name?: unknown;
  browser_download_url?: unknown;
}

interface GhRelease {
  tag_name?: unknown;
  prerelease?: unknown;
  draft?: unknown;
  assets?: unknown;
}

function toRelease(raw: GhRelease): Release | null {
  if (typeof raw.tag_name !== 'string' || raw.draft === true) return null;
  const assets: ReleaseAsset[] = [];
  if (Array.isArray(raw.assets)) {
    for (const a of raw.assets as GhAsset[]) {
      if (typeof a?.name === 'string' && typeof a?.browser_download_url === 'string') {
        assets.push({ name: a.name, url: a.browser_download_url });
      }
    }
  }
  return { tag: raw.tag_name, prerelease: raw.prerelease === true, assets };
}

/** Extract a `.tar.gz` with the system tar — Node ships gzip but no tar. */
async function untar(archive: string, into: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn('tar', ['-xzf', archive, '-C', into], { stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`tar exited with ${String(code)}`)),
    );
  });
}

function runVersion(command: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, PALMUX_NODE: process.execPath },
    });
    let out = '';
    // It rejects by itself: the rollback must not wait for an exit that may not come.
    const deadline = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('health-check timed out'));
    }, HEALTH_CHECK_MS);
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(deadline);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(deadline);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`health-check exited with ${String(code)}`));
    });
  });
}

/** A directory that stays behind must not turn a finished swap into a failed one. */
async function discard(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
  } catch (err) {
    console.warn(`self-update: could not remove ${dir}: ${String(err)}`);
  }
}

export function createUpdateDeps(opts: UpdateRuntimeOptions): UpdateDeps {
  const api = opts.apiBase ?? GITHUB_API_BASE;
  const doFetch = opts.fetchImpl ?? fetch;
  const entryName = opts.entryName ?? 'palmux.mjs';
  const live = opts.bundleDir;
  const parent = dirname(live);
  // Exactly ONE previous bundle is retained — that is what rollback needs, and keeping every past
  // version would silently fill the disk.
  const prev = join(parent, `${basename(live)}.prev`);
  const isUnproven = (): boolean => existsSync(join(live, UNPROVEN)) && existsSync(prev);

  /**
   * Each step only if the disk says it is still to do, so that a rollback that failed can be tried
   * again, by this process or by the one after a restart.
   */
  const rollBack = async (): Promise<void> => {
    if (isUnproven()) {
      // Moved aside whole before it is deleted: a process killed here leaves either no
      // bundle, which run.sh puts back from `prev`, or a complete one. The name is new each
      // time, so no leftover can stand in the way.
      const aside = `${WORK_PREFIX}${randomBytes(4).toString('hex')}${REJECTED}`;
      await rename(live, join(parent, aside));
    }
    if (!existsSync(live) && existsSync(prev)) await rename(prev, live);
    for (const name of await readdir(parent)) {
      if (name.startsWith(WORK_PREFIX) && name.endsWith(REJECTED))
        await discard(join(parent, name));
    }
  };

  return {
    async fetchLatestRelease(repo, channel) {
      try {
        const res = await doFetch(`${api}/repos/${repo}/releases?per_page=20`, {
          headers: { accept: 'application/vnd.github+json' },
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        const body: unknown = await res.json();
        if (!Array.isArray(body)) return null;
        // The API returns newest-first; hand back the first release the channel
        // accepts and let self-update.ts decide whether it is actually newer.
        for (const raw of body as GhRelease[]) {
          const rel = toRelease(raw);
          if (!rel) continue;
          if (channel === 'stable' && rel.prerelease) continue;
          return rel;
        }
        return null;
      } catch {
        // Network/DNS/timeout — indistinguishable from "no release" for our
        // purposes, and must never take the server down.
        return null;
      }
    },

    async download(url) {
      const res = await doFetch(url, {
        headers: { accept: 'application/octet-stream' },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`download failed: HTTP ${String(res.status)}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_BUNDLE_BYTES) throw new Error('bundle exceeds the size cap');
      return buf;
    },

    async stage(bundle) {
      // Beside the bundle, not in the OS temp dir: rename() cannot cross filesystems, and that
      // failure would only come after the live bundle had already moved aside.
      const work = await mkdtemp(join(parent, WORK_PREFIX));
      try {
        const archive = join(work, 'bundle.tar.gz');
        await writeFile(archive, bundle);
        // A directory of its own, so an unwrapped payload does not take the archive with it.
        const tree = join(work, 'tree');
        await mkdir(tree);
        await untar(archive, tree);

        // A release tarball may or may not wrap its payload in a directory; accept
        // both rather than dictating the packaging.
        const inner = join(tree, 'bin');
        const root = existsSync(join(inner, entryName)) ? inner : tree;
        if (!existsSync(join(root, entryName))) {
          throw new Error(`staged bundle has no ${entryName}`);
        }
        for (const file of [LAUNCHER, ...COMMAND_FILES]) {
          if (!existsSync(join(root, file))) throw new Error(`staged bundle has no ${file}`);
        }
        try {
          accessSync(join(root, LAUNCHER), constants.X_OK);
        } catch {
          throw new Error(`staged bundle cannot run ${LAUNCHER}`);
        }

        // `prev` is then the only bundle that works.
        if (isUnproven()) throw new Error('a rollback is unfinished');
        if (!existsSync(live)) throw new Error('no bundle is live');
        await writeFile(join(root, UNPROVEN), '');
        await rm(prev, { recursive: true, force: true });
        await rename(live, prev);
        try {
          await rename(root, live);
        } catch (err) {
          await rollBack();
          throw err;
        }
        return { accept: () => rm(join(live, UNPROVEN)), restore: rollBack };
      } finally {
        await discard(work);
      }
    },

    recover: rollBack,
    // The launcher hands `version` to the `palmux` command, which answers in a bundle whose server
    // cannot start, and the server answers in one without a command: each is asked.
    async healthCheck() {
      const command = await runVersion(join(live, LAUNCHER), 'version');
      const server = await runVersion(process.execPath, join(live, entryName), '--version');
      if (command !== `palmux ${server}`) {
        throw new Error(`the command reports ${command}, the server ${server}`);
      }
      return server;
    },
    notify: opts.notify,
    now: () => Date.now(),
  };
}
