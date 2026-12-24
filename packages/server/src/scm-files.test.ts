// The file list Quick Open searches: what git would call part of the project, and the limits.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { createFileListReader, listScmFiles } from './scm-files';
import { GIT_TIMEOUT_MS, runGit } from './scm-git';

const exec = promisify(execFile);

let home: string;
let savedHome: string | undefined;
let savedXdg: string | undefined;
const created: string[] = [];

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'palmux-scm-home-'));
  await writeFile(
    join(home, '.gitconfig'),
    '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n',
  );
  savedHome = process.env['HOME'];
  savedXdg = process.env['XDG_CONFIG_HOME'];
  process.env['HOME'] = home;
  delete process.env['XDG_CONFIG_HOME'];
});

afterAll(async () => {
  if (savedHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = savedHome;
  if (savedXdg !== undefined) process.env['XDG_CONFIG_HOME'] = savedXdg;
  await Promise.all([home, ...created].map((dir) => rm(dir, { recursive: true, force: true })));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** Puts a shell script in git's place for the rest of the test. */
async function fakeGit(script: string): Promise<void> {
  const bin = await tempDir();
  await writeFile(join(bin, 'git'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  await exec('git', args, {
    cwd,
    env: { PATH: process.env['PATH'] ?? '', HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
  });
}

async function put(dir: string, rel: string, content = 'x\n'): Promise<void> {
  await mkdir(dirname(join(dir, rel)), { recursive: true });
  await writeFile(join(dir, rel), content);
}

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'palmux-scm-files-')));
  created.push(dir);
  return dir;
}

async function makeRepo(...files: string[]): Promise<string> {
  const dir = await tempDir();
  await git(dir, 'init', '-q');
  await Promise.all(files.map((rel) => put(dir, rel)));
  return dir;
}

describe('listScmFiles', () => {
  it('lists tracked and untracked files from the top and leaves ignored ones out', async () => {
    const top = await makeRepo('src/tracked.ts');
    await put(top, '.gitignore', 'ignored.log\n');
    await git(top, 'add', '.');
    await put(top, 'src/deep/untracked.ts');
    await put(top, 'ignored.log');
    const res = await listScmFiles(top);
    expect(res).toMatchObject({ ok: true, root: top, truncated: false });
    expect(res.ok && res.files.toSorted()).toEqual([
      '.gitignore',
      'src/deep/untracked.ts',
      'src/tracked.ts',
    ]);
  });

  it('gives names as they are on disk', async () => {
    const names = ['a b.txt', 'é.txt', 'report ', '2:config.ts'];
    const res = await listScmFiles(await makeRepo(...names));
    expect(res.ok && res.files.toSorted()).toEqual(names.toSorted());
  });

  it('lists a conflicted file once', async () => {
    const top = await makeRepo('a.txt');
    await git(top, 'add', '.');
    await git(top, 'commit', '-qm', 'base');
    await git(top, 'checkout', '-qb', 'other');
    await put(top, 'a.txt', 'theirs\n');
    await git(top, 'commit', '-qam', 'theirs');
    await git(top, 'checkout', '-q', 'main');
    await put(top, 'a.txt', 'ours\n');
    await git(top, 'commit', '-qam', 'ours');
    await expect(git(top, 'merge', 'other')).rejects.toThrow();
    const res = await listScmFiles(top);
    expect(res.ok && res.files).toEqual(['a.txt']);
  });

  it('leaves out a nested repository, which is a folder', async () => {
    const top = await makeRepo('a.txt');
    await mkdir(join(top, 'vendor/inner'), { recursive: true });
    await git(join(top, 'vendor/inner'), 'init', '-q');
    await put(top, 'vendor/inner/b.txt');
    const res = await listScmFiles(top);
    expect(res.ok && res.files).toEqual(['a.txt']);
  });

  it('stops at the entry limit and says so only when a file was left out', async () => {
    const top = await makeRepo('a', 'b', 'c');
    expect(await listScmFiles(top, { maxEntries: 3 })).toMatchObject({
      files: ['a', 'b', 'c'],
      truncated: false,
    });
    await put(top, 'd');
    expect(await listScmFiles(top, { maxEntries: 3 })).toMatchObject({
      files: ['a', 'b', 'c'],
      truncated: true,
    });
  });

  it('drops the name the byte limit cut through', async () => {
    const top = await makeRepo('aaaa', 'bbbb');
    expect(await listScmFiles(top, { maxBytes: 7 })).toMatchObject({
      ok: true,
      files: ['aaaa'],
      truncated: true,
    });
  });

  it('answers a failure for a folder git cannot list', async () => {
    expect(await listScmFiles(await tempDir())).toMatchObject({
      ok: false,
      status: 500,
      error: expect.stringMatching(
        /^files: git ls-files failed \(128\): fatal: not a git repository/,
      ),
    });
  });

  it.each([
    ['entry', { maxEntries: 3 }],
    ['byte', { maxBytes: 7 }],
  ])('ends git at the %s limit instead of waiting for the rest', async (_name, limits) => {
    await fakeGit(`echo $$ > "$HOME/pid"; printf 'a\\0b\\0c\\0dd\\0'; exec sleep 60`);
    expect(await listScmFiles(home, limits)).toEqual({
      ok: true,
      root: home,
      files: ['a', 'b', 'c'],
      truncated: true,
    });
    const pid = Number(await readFile(join(home, 'pid'), 'utf8'));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow('ESRCH'));
  });

  it('gives up on a git that takes too long', async () => {
    await fakeGit('exec sleep 60');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const listing = listScmFiles(home);
      vi.advanceTimersByTime(GIT_TIMEOUT_MS);
      expect(await listing).toMatchObject({
        ok: false,
        status: 504,
        error: 'files: git timed out',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers a failure when git cannot run', async () => {
    vi.stubEnv('PATH', await tempDir());
    expect(await listScmFiles(home)).toMatchObject({
      ok: false,
      status: 500,
      error: expect.stringMatching(/^files: cannot run git \(.*ENOENT/),
    });
  });

  it('starts git exactly as the shared runner does', async () => {
    await fakeGit(`{ printf '%s\\n' "$@"; env | sort; } > "$HOME/call"`);
    vi.stubEnv('XDG_CONFIG_HOME', join(home, 'xdg'));
    vi.stubEnv('TMPDIR', home);
    vi.stubEnv('GIT_DIR', '/elsewhere');
    await listScmFiles(home);
    const own = await readFile(join(home, 'call'), 'utf8');
    await runGit(home, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    expect(own).toBe(await readFile(join(home, 'call'), 'utf8'));
    expect(own).toContain('GIT_OPTIONAL_LOCKS=0');
  });
});

describe('createFileListReader', () => {
  it('keeps whole names only, wherever the output is split', () => {
    const output = Buffer.from('a\0é/c\0partial');
    for (let at = 0; at <= output.length; at += 1) {
      const reader = createFileListReader(10, 100);
      expect(reader.push(output.subarray(0, at))).toBe(true);
      expect(reader.push(output.subarray(at))).toBe(true);
      expect(reader.files()).toEqual(['a', 'é/c']);
    }
  });
});
