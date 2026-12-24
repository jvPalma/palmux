import { homedir, tmpdir, userInfo } from 'node:os';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { configDir } from './config';

// A registry built with its default stores sweeps the config directory at boot, so
// a worker that saw the owner's would delete saved terminals.
describe('test isolation', () => {
  const root = process.env['PALMUX_TEST_ROOT'] ?? '';
  const inside = (path: string): boolean => root !== '' && path.startsWith(root + sep);

  it('runs every worker in a fresh temporary directory', () => {
    expect(root.startsWith(join(tmpdir(), 'pmx-test-'))).toBe(true);
    expect(inside(homedir())).toBe(true);
    expect(inside(configDir())).toBe(true);
    // userInfo() reads the password database, which no environment variable moves.
    expect(homedir()).not.toBe(userInfo().homedir);
    expect(process.env['PALMUX_PTY_HOST']).toBe('off');
  });

  it('stays inside it when a suite drops its own PALMUX_CONFIG_DIR', () => {
    const own = process.env['PALMUX_CONFIG_DIR'];
    delete process.env['PALMUX_CONFIG_DIR'];
    try {
      expect(inside(configDir())).toBe(true);
    } finally {
      if (own !== undefined) process.env['PALMUX_CONFIG_DIR'] = own;
    }
  });
});
