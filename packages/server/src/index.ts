// ── Entry point + CLI ──────────────────────────────────────────────────────────
//
// Thin CLI over app-config.ts. Precedence: CLI > PALMUX_* env > config.json >
// defaults; `--print-config` shows the fully resolved result.

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createShutdown, dropHandoff, linkPtyHost, listen } from './boot';
import { connectPtyHost } from './pty-host-client';
import { createServer, createSessionRegistry } from './server';
import { createUpdater } from './self-update';
import { createUpdateDeps } from './self-update-runtime';
import { releaseAllLocks } from './scm-index';
import { createGroupsStore, createTabsStore } from './tabs-store';
import { APP_VERSION } from './version';
import {
  loadOrCreateSecret,
  rotateSecret,
  configDir,
  ensureConfigGitignore,
  ensureEnvFile,
  ensureExtraKeysFile,
  ensureGitignoreLine,
  ensureSettingsSplit,
} from './config';
import { loadEnvFile } from './env-file';
import { type AppConfig, appConfigPath, ensureAppConfigFile, resolveAppConfig } from './app-config';

interface CliArgs {
  overrides: Partial<AppConfig>;
  newToken: boolean;
  printConfig: boolean;
  help: boolean;
  version: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    overrides: {},
    newToken: false,
    printConfig: false,
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--port':
      case '-p': {
        const port = Number(argv[++i]);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) args.overrides.port = port;
        break;
      }
      case '--host': {
        const host = argv[++i];
        if (host) args.overrides.host = host;
        break;
      }
      case '--no-auth':
        args.overrides.auth = false;
        break;
      case '--new-token':
        args.newToken = true;
        break;
      case '--print-config':
        args.printConfig = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      case '--version':
      case '-v':
        args.version = true;
        break;
    }
  }
  return args;
}

const HELP = `palmux — a web terminal

Usage: palmux [options]

Options:
  -p, --port <n>     Port to listen on (default 44040, env PALMUX_PORT)
      --host <addr>  Bind address (default 0.0.0.0, env PALMUX_HOST)
      --no-auth      Disable token auth (trusted networks only; env PALMUX_NO_AUTH=1)
      --new-token    Rotate the session token and exit
      --print-config Print the resolved configuration and exit
  -v, --version      Print the build version and exit
  -h, --help         Show this help

Configuration file: ~/.config/palmux/config.json (created on first run).
Every option — host, port, auth, shell, cwd, fontDirs, allowedIps (CIDR ok),
allowedOrigins (*.wildcards ok), scrollbackBytes, cookieDays — lives there.
Precedence: CLI > PALMUX_* env > config.json > defaults.
Config dir override: PALMUX_CONFIG_DIR (default ~/.config/palmux)`;

/** Directory holding the running bundle — only meaningful for a `bin/` deployment
 *  (from source, self-update is a no-op and never asks). */
const bundleDir = (): string => dirname(process.argv[1] ?? '');

/** How often a restore snapshot is taken, for the deaths that send no signal. */
const SNAPSHOT_INTERVAL_MS = 60_000;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.version) {
    console.log(APP_VERSION);
    return;
  }
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (args.newToken) {
    const token = rotateSecret();
    console.log(`New session token (all existing sessions invalidated):\n${token}`);
    return;
  }

  ensureAppConfigFile();
  // The env file feeds the process BEFORE the config resolves, so a
  // `"$NAME"` apiKey indirection works in every run mode (see env-file.ts).
  loadEnvFile(join(configDir(), 'env'));
  const cfg = resolveAppConfig(args.overrides);

  if (args.printConfig) {
    console.log(JSON.stringify(cfg, null, 2));
    console.log(`\n(config file: ${appConfigPath()})`);
    return;
  }

  const secret = loadOrCreateSecret();
  ensureExtraKeysFile(); // write a starter ~/.config/palmux/extra-keys.json if absent
  ensureConfigGitignore(); // keep per-machine state out of a dotfiles repo
  // Installs from before these existed must gain their lines.
  ensureGitignoreLine('env');
  ensureGitignoreLine('run/');
  ensureEnvFile(); // write a starter ~/.config/palmux/env (commented) if absent
  ensureSettingsSplit(); // lift a legacy themeId out of the synced settings.json

  // The shells must not inherit it.
  const successor = process.env['PALMUX_SUCCESSOR'] === '1';
  delete process.env['PALMUX_SUCCESSOR'];
  dropHandoff();
  // Without a listener Node opens its debugger on it, and whoever still sends it wants a 1.4 server
  // to hand its shells over.
  process.on('SIGUSR1', () =>
    console.log('palmux: SIGUSR1 ignored, the hand-over of shells was removed in 2.0'),
  );

  const tabsStore = createTabsStore();
  const groupsStore = createGroupsStore();
  const registry = createSessionRegistry(cfg, tabsStore, groupsStore, null);
  const app = await createServer(cfg, secret, registry);

  // Before any contact with the PTY host: a second copy ends here, and the terminals of the
  // server that has the port are untouched.
  await listen(app, { port: cfg.port, host: cfg.host }, successor);

  const host = linkPtyHost({
    registry,
    connect: () =>
      connectPtyHost({
        port: cfg.port,
        configDir: configDir(),
        scrollbackBytes: cfg.scrollbackBytes,
      }),
    onSuperseded: () => {
      console.error('palmux: pty-host taken over by another server, exiting');
      // The files are the other server's now.
      tabsStore.discard();
      groupsStore.discard();
      process.exit(1);
    },
  });

  const shutdown = createShutdown({
    registry,
    restoreSessions: cfg.restoreSessions,
    detachHost: host.detach,
    app,
    stores: [groupsStore, tabsStore],
    startSuccessor: () => {
      spawn(process.execPath, process.argv.slice(1), {
        detached: true,
        stdio: 'inherit',
        env: { ...process.env, PALMUX_SUCCESSOR: '1' },
      });
    },
    exit: (code) => process.exit(code),
  });

  const shown = cfg.host === '0.0.0.0' ? 'localhost' : cfg.host;
  console.log(`palmux listening on http://${shown}:${cfg.port}`);
  console.log(`config: ${configDir()}`);
  if (cfg.allowedIps.length) console.log(`allowed IPs: ${cfg.allowedIps.join(', ')}`);
  if (cfg.allowedOrigins.length) console.log(`allowed origins: ${cfg.allowedOrigins.join(', ')}`);
  if (!cfg.auth) {
    console.log('auth: DISABLED');
  } else {
    console.log(`auth: token required — authenticate at http://${shown}:${cfg.port}/auth`);
    console.log(`token: ${secret}`);
  }

  // Opt-in self-update. Inert unless config.json enables it AND supplies both a
  // repo and a signing key (app-config refuses the combination otherwise).
  if (cfg.selfUpdate.enabled) {
    const updater = createUpdater(
      cfg.selfUpdate,
      createUpdateDeps({
        repo: cfg.selfUpdate.repo,
        bundleDir: bundleDir(),
        notify: (stage, version) => app.broadcastUpdating(stage, version),
      }),
      { onStaged: () => shutdown('update') },
    );
    updater.start();
    console.log(
      `self-update: enabled (${cfg.selfUpdate.repo}, ${cfg.selfUpdate.channel}, every ${String(cfg.selfUpdate.intervalHours)}h)`,
    );
    updater.checkNow().then(
      (outcome) => console.log(`self-update: ${outcome}`),
      (error: unknown) => console.error(`self-update: the check failed: ${String(error)}`),
    );
  }

  // Cold-start restore snapshots. Written on the way out AND on a timer: a
  // systemd restart or a reboot gives us SIGTERM (so the shutdown capture is the
  // accurate one), but a crash or a power cut gives us nothing, and a snapshot a
  // minute stale still reopens what was running. The tick records only cwd +
  // command — a few hundred bytes; the screen buffer rides along at shutdown.
  if (cfg.restoreSessions) {
    const timer = setInterval(() => registry.snapshotForRestore(), SNAPSHOT_INTERVAL_MS);
    timer.unref(); // never hold the process open on our own account
  }

  // For the exits that do not pass through `shutdown`.
  process.on('exit', releaseAllLocks);

  process.on('SIGINT', () => shutdown('signal'));
  process.on('SIGTERM', () => shutdown('signal'));
  // SIGHUP (e.g. the terminal running the server closing, or a supervisor
  // restart) would otherwise kill the process WITHOUT emitting 'exit', dropping
  // the tabs-store's debounced write. Route it through the clean shutdown so the
  // final flush runs.
  process.on('SIGHUP', () => shutdown('signal'));
}

main().catch((err) => {
  console.error('palmux failed to start:', err);
  process.exit(1);
});
