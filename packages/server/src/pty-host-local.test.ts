// What only the in-process host has to check, because node-pty reports a shell it could not start
// as one that exited. The cases both hosts share are in pty-host-client.test.ts.

import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { DEFAULT_APP_CONFIG } from './app-config';
import { localPtyHost } from './pty-host-local';
import { createSessionRegistry } from './server';
import { createHintStore, memoryRestoreStore } from './session-restore';
import { memoryGroupsStore, memoryTabsStore } from './tabs-store';

const dirs: string[] = [];
function makeDir(mode = 0o700): string {
  const dir = mkdtempSync(join(tmpdir(), 'pmx-hl-'));
  dirs.push(dir);
  chmodSync(dir, mode);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const denied = (dir: string): string => `EACCES: permission denied, access '${dir}'`;

/** How the start of a shell in `cwd` ended: the refusal, or the exit of a shell that ran. */
const start = (cwd: string, home: string): Promise<string> =>
  new Promise((done) => {
    const transport = localPtyHost().spawn({
      id: '0',
      gen: 'aaaaaaaa',
      shell: '/bin/sh',
      cwd,
      env: { PATH: '/usr/bin:/bin', HOME: home },
      cols: 80,
      rows: 24,
    });
    transport.onSpawnFailed(done);
    transport.onExit((code) => done(`exit ${code}`));
  });

// Root may enter every directory.
describe.skipIf(process.getuid?.() === 0)('a directory that exists and cannot be entered', () => {
  it('is a failed spawn as the requested directory', async () => {
    const locked = makeDir(0o600);
    expect(await start(locked, makeDir())).toBe(denied(locked));
  });

  it('is a failed spawn as the HOME a missing directory falls back to', async () => {
    const home = makeDir(0o600);
    expect(await start(join(makeDir(), 'gone'), home)).toBe(denied(home));
  });

  it('keeps the tab and its snapshot, and the next attach tries again', async () => {
    const locked = makeDir(0o600);
    const gen = 'aaaaaaaa';
    const restore = memoryRestoreStore({ '0': { at: Date.now(), cwd: locked, command: ':', gen } });
    const registry = createSessionRegistry(
      { ...DEFAULT_APP_CONFIG, fontDirs: [], shell: '/bin/sh' },
      memoryTabsStore([{ id: '0', kind: 'terminal', gen }]),
      memoryGroupsStore(),
      localPtyHost(),
      restore,
      createHintStore(makeDir()),
    );
    try {
      expect(await registry.open('0')).toEqual({ error: denied(locked) });
      expect(registry.ids()).toEqual(['0']);
      expect(restore.load('0')).toMatchObject({ cwd: locked, command: ':' });

      chmodSync(locked, 0o700);
      expect(await registry.open('0')).toHaveProperty('pty');
    } finally {
      registry.kill('0');
    }
  });
});
