import { execFileSync } from 'node:child_process';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import type { GlobalSetupContext } from 'vitest/node';

const NATIVE = resolve(import.meta.dirname, '../../native');
const MUSL = 'x86_64-unknown-linux-musl';
const BINARY = join(NATIVE, 'target', MUSL, 'release/palmux-pty-host');
const HOOKS_BINARY = join(NATIVE, 'target/test-hooks', MUSL, 'release/palmux-pty-host');

export default function setup({ config }: GlobalSetupContext): () => void {
  provideHostBinaries();
  const root = config.env['PALMUX_TEST_ROOT'];
  return () => {
    if (root?.startsWith(join(tmpdir(), 'pmx-test-'))) {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

/** The forked workers inherit this process's environment as it is after the setup. */
function provideHostBinaries(): void {
  const changed = newestSource();
  if (!isNewer(BINARY, changed) || !isNewer(HOOKS_BINARY, changed)) {
    const skip = buildHostBinaries();
    if (skip !== null) {
      console.warn(`pty-host binary tests skipped: ${skip.reason}`);
      // A build that was tried and failed is a defect, so its test file fails on it.
      if (skip.failed) process.env['PALMUX_PTY_HOST_BUILD_ERROR'] = skip.reason;
      return;
    }
  }
  process.env['PALMUX_PTY_HOST_BIN'] = BINARY;
  process.env['PALMUX_PTY_HOST_TEST_BIN'] = HOOKS_BINARY;
}

/** When the sources of the host last changed. */
function newestSource(): number {
  const sources = [
    'Cargo.toml',
    'Cargo.lock',
    'rust-toolchain.toml',
    'pty-host/Cargo.toml',
    ...readdirSync(join(NATIVE, 'pty-host/src')).map((name) => join('pty-host/src', name)),
  ];
  return Math.max(...sources.map((source) => statSync(join(NATIVE, source)).mtimeMs));
}

function isNewer(file: string, than: number): boolean {
  try {
    return statSync(file).mtimeMs >= than;
  } catch {
    return false;
  }
}

/** Null when both binaries were built. */
function buildHostBinaries(): { reason: string; failed: boolean } | null {
  // The test command replaces HOME, and rustup finds its toolchains under the real one.
  const { homedir } = userInfo();
  const env = {
    ...process.env,
    HOME: homedir,
    RUSTUP_HOME: process.env['RUSTUP_HOME'] ?? join(homedir, '.rustup'),
    CARGO_HOME: process.env['CARGO_HOME'] ?? join(homedir, '.cargo'),
  };
  const run = (command: string, args: string[]): string =>
    execFileSync(command, args, { cwd: NATIVE, env, encoding: 'utf8', stdio: 'pipe' });
  try {
    run('cargo', ['--version']);
    if (!run('rustup', ['target', 'list', '--installed']).split('\n').includes(MUSL)) {
      return { reason: `the ${MUSL} target is not installed`, failed: false };
    }
  } catch {
    return { reason: 'cargo or rustup is not on PATH', failed: false };
  }
  const build = ['build', '--release', '--locked', '--target', MUSL];
  try {
    run('cargo', build);
    run('cargo', [...build, '--features', 'test-hooks', '--target-dir', 'target/test-hooks']);
  } catch (error) {
    const output = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
    return { reason: `cargo build failed\n${output.slice(-2000)}`, failed: true };
  }
  return null;
}
