import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

// A registry built with its default stores reads, writes and sweeps the config
// directory, so no worker may see the owner's. The path stays short because a Unix
// socket path under it must fit in 108 bytes.
const root = mkdtempSync(join(tmpdir(), 'pmx-test-'));
const home = join(root, 'home');
const configDir = join(root, 'cfg');
mkdirSync(home);
mkdirSync(configDir, { mode: 0o700 });
// A test shell that is zsh opens the new-user menu in a home with no startup file.
writeFileSync(join(home, '.zshrc'), '');

export default defineConfig({
  test: {
    globalSetup: ['./vitest.global-setup.ts'],
    // A forked worker starts with this environment; a worker thread could not
    // change what os.homedir() reads.
    pool: 'forks',
    env: {
      HOME: home,
      PALMUX_CONFIG_DIR: configDir,
      PALMUX_PTY_HOST: 'off',
      PALMUX_TEST_ROOT: root,
    },
  },
});
