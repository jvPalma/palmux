#!/usr/bin/env node
// ── palmux — self-contained runtime bundler ───────────────────────────────────
//
// Produces a ready-to-run runtime under bin/ that needs ONLY Node (>= 22) on the
// target — no yarn, no build step, no toolchain:
//
//   bin/palmux.mjs            single ESM server bundle (fastify/ws/fontkit/… inlined)
//   bin/palmux-cli.mjs        the `palmux` command, with palmux-mcp.mjs (see build-cli.mjs)
//   bin/palmux-cli-commands.txt  the first arguments that are the command's, one per line
//   bin/build/Release/pty.node  the node-pty native addon (dynamically required at boot;
//                               node-pty checks ./build/Release when bundled)
//   bin/palmux-pty-host       native PTY host (when the Rust musl target is installed)
//   bin/client/               the built web client (served via PALMUX_CLIENT_DIR)
//   bin/palmux                launcher: runs the command, or the server with PALMUX_CLIENT_DIR set
//
// Run it on a build machine of the SAME os/arch as the target (the .node is native).
//
//   node scripts/bundle.mjs [--out <dir>] [--client-out <dir>]
//
// Both outputs are emptied. A custom one must therefore be missing, empty, or
// hold the .palmux-bundle marker that an earlier run left there.

import { build } from 'esbuild';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const repo = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const clientDir = join(repo, 'packages', 'client');
const defaultBin = join(repo, 'bin');
const defaultClientDist = join(clientDir, 'dist');
const MARKER = '.palmux-bundle';
const nativeDir = join(repo, 'native');
const muslTarget = 'x86_64-unknown-linux-musl';
const ptyRoot = join(repo, 'node_modules', 'node-pty');
const nativeSrc = join(ptyRoot, 'build', 'Release', 'pty.node');

const log = (m) => console.log(`\x1b[36m[bundle]\x1b[0m ${m}`);

function contains(parent, child) {
  const rel = relative(parent, child);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

// Follow each existing link before applying the next `..`. Resolving the whole
// argument up front would turn node_modules/@palmux/client/../.. into node_modules.
function canonicalDir(path, flag) {
  const { root } = parse(path);
  const parts = path.slice(root.length).split(sep).filter((part) => part && part !== '.');
  let real = root || process.cwd();
  for (const [index, part] of parts.entries()) {
    real = join(real, part);
    let entry = lstatSync(real, { throwIfNoEntry: false });
    if (!entry) continue;
    if (entry.isSymbolicLink()) {
      if (flag && index === parts.length - 1) {
        throw new Error(`--${flag} must not be a symlink: ${path}`);
      }
      real = realpathSync.native(real);
      entry = statSync(real);
    }
    if (!entry.isDirectory()) throw new Error(`Not a directory: ${real}`);
  }
  return real;
}

function outputPath(flag, args, fallback) {
  if (args && args.length > 1) throw new Error(`Duplicate --${flag}`);
  if (args?.[0] === '') throw new Error(`--${flag} requires a directory`);
  const real = canonicalDir(args?.[0] ?? fallback, flag);
  if (real === dirname(real) || contains(real, repo)) {
    throw new Error(`--${flag} must not be a filesystem root or contain the repo: ${real}`);
  }
  // Both steps empty their output. Only the two designated build directories
  // are disposable inside the checkout, never workspaces, dependencies or .git.
  if (contains(repo, real) && real !== fallback) {
    throw new Error(`--${flag} must use its default or a directory outside the repo: ${real}`);
  }
  if (real !== fallback && existsSync(real) && readdirSync(real).length > 0) {
    if (!lstatSync(join(real, MARKER), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`--${flag} must be missing, empty, or hold ${MARKER}: ${real}`);
    }
  }
  return real;
}

function mark(dir) {
  if (dir !== defaultBin && dir !== defaultClientDist) writeFileSync(join(dir, MARKER), '');
}

function outputPaths() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string', multiple: true },
      'client-out': { type: 'string', multiple: true },
    },
  });
  const bin = outputPath('out', values.out, defaultBin);
  const clientDist = outputPath('client-out', values['client-out'], defaultClientDist);
  if (contains(bin, clientDist) || contains(clientDist, bin)) {
    throw new Error('--out and --client-out must not overlap');
  }
  const clientRoot = canonicalDir(clientDir);
  const publicDir = canonicalDir(join(clientDir, 'public'));
  for (const dir of [bin, clientDist]) {
    if (contains(dir, clientRoot) || contains(dir, publicDir) || contains(publicDir, dir)) {
      throw new Error(
        `An output must not contain the client workspace or overlap its public assets: ${dir}`,
      );
    }
  }
  return { bin, clientDist };
}

function bundlePtyHost(bin) {
  // Probe from native/ so rustup selects the pinned workspace toolchain without installing it.
  const probe = {
    cwd: nativeDir,
    env: { ...process.env, RUSTUP_AUTO_INSTALL: '0' },
    encoding: 'utf8',
  };
  const cargo = spawnSync('cargo', ['--version'], probe);
  let reason;
  if (cargo.status !== 0) {
    reason = 'Cargo unavailable for the native workspace';
  } else {
    const targets = spawnSync('rustup', ['target', 'list', '--installed'], probe);
    if (targets.status !== 0) reason = 'Rustup could not list targets for the native workspace';
    else if (!targets.stdout.split(/\s+/).includes(muslTarget))
      reason = `${muslTarget} not installed`;
  }
  if (reason) {
    console.warn(
      `[bundle] WARNING: palmux-pty-host not built (${reason}); this bundle runs PTYs in-process`,
    );
    return;
  }

  log('building palmux-pty-host…');
  const targetDir = join(nativeDir, 'target');
  execFileSync('yarn', ['build:native', '--target-dir', targetDir], {
    cwd: repo,
    stdio: 'inherit',
  });
  const host = join(bin, 'palmux-pty-host');
  cpSync(join(targetDir, muslTarget, 'release', 'palmux-pty-host'), host);
  chmodSync(host, 0o755);
}

// fonts.ts loads fontkit through createRequire, which esbuild does not follow. Left
// alone, the bundle would run only where a node_modules above it has fontkit.
const inlineFontkit = {
  name: 'inline-fontkit',
  setup({ onLoad }) {
    onLoad({ filter: /[\\/]server[\\/]src[\\/]fonts\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, 'utf8');
      const call = "createRequire(import.meta.url)('fontkit')";
      if (!source.includes(call)) throw new Error(`Cannot inline fontkit: ${path} lacks ${call}`);
      return { contents: source.replace(call, "require('fontkit')"), loader: 'ts' };
    });
  },
};

const { bin, clientDist } = outputPaths();
const { version } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
if (typeof version !== 'string' || !version)
  throw new Error('Missing version in root package.json');

// 0. Clean slate.
rmSync(bin, { recursive: true, force: true });
mkdirSync(bin, { recursive: true });
// Marked at once, so a build that fails part way can be run again.
mark(bin);

// 1. Build the web client (Vite) so bin/client is fresh.
log('building web client (vite)…');
try {
  execFileSync(
    'yarn',
    ['workspace', '@palmux/client', 'vite', 'build', '--outDir', clientDist, '--emptyOutDir'],
    {
      cwd: repo,
      stdio: 'inherit',
    },
  );
} finally {
  // Vite empties its output, so this one is marked afterwards, finished or not.
  if (existsSync(clientDist)) mark(clientDist);
}
cpSync(clientDist, join(bin, 'client'), {
  recursive: true,
  filter: (src) => basename(src) !== MARKER,
});

// 2. Bundle the server to a single ESM file. node-pty's JS is inlined; its
//    native .node is required dynamically at runtime (kept out of the bundle).
//    The banner gives the ESM bundle a `require` resolving next to the file, so
//    node-pty finds ./build/Release/pty.node.
log('bundling server (esbuild)…');
await build({
  entryPoints: [join(repo, 'packages', 'server', 'src', 'index.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  outfile: join(bin, 'palmux.mjs'),
  define: { __PALMUX_VERSION__: JSON.stringify(version) },
  plugins: [inlineFontkit],
  // ESM has no require/__dirname/__filename, but the inlined node-pty CJS needs
  // all three (require to load ./build/Release/pty.node, __dirname to resolve its
  // spawn-helper path). Recreate them relative to this bundle file.
  banner: {
    js: [
      "import{createRequire as __pcr}from'module';",
      "import{fileURLToPath as __pfu}from'url';",
      "import{dirname as __pdn}from'path';",
      'const require=__pcr(import.meta.url);',
      'const __filename=__pfu(import.meta.url);',
      'const __dirname=__pdn(__filename);',
    ].join(''),
  },
  logLevel: 'info',
});

// 3. The `palmux` command, and the words by which the launcher knows it from the server's
//    options. CLI_USAGE is TypeScript, so it is built before it is read.
log('bundling the palmux command…');
execFileSync(
  process.execPath,
  [join(repo, 'scripts', 'build-cli.mjs'), '--out', join(bin, 'palmux-cli.mjs')],
  { stdio: 'inherit' },
);
const { outputFiles } = await build({
  entryPoints: [join(repo, 'packages', 'shared', 'src', 'cli-usage.ts')],
  bundle: true,
  format: 'esm',
  write: false,
});
const { CLI_USAGE } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
);
// It lists `-v` and `-h` by their short names only. `--version` stays the server's: the updater of
// a 1.x install runs it through this launcher and takes the whole line as the version.
const words = [...CLI_USAGE.map(({ name }) => name), 'version', '--help', 'help'];
writeFileSync(join(bin, 'palmux-cli-commands.txt'), `${words.join('\n')}\n`);

// 4. Vendor the native addon where node-pty looks for it when bundled.
log('vendoring node-pty native addon…');
mkdirSync(join(bin, 'build', 'Release'), { recursive: true });
cpSync(nativeSrc, join(bin, 'build', 'Release', 'pty.node'));

// 5. Bundle the external PTY host when its toolchain is installed.
bundlePtyHost(bin);

// 6. Launcher. The hooks and an agent's MCP config start `palmux` from the PATH, so it can be
//    a link.
const launcher = `#!/usr/bin/env sh
# palmux self-contained runtime. Only needs Node >= 22 on PATH.
# A first argument that palmux-cli-commands.txt lists runs that command (\`palmux help\`), and
# anything else starts the server.
# Honors PALMUX_PORT / PALMUX_HOST / PALMUX_NO_AUTH / PALMUX_CONFIG_DIR (see README).
set -eu
DIR="$(CDPATH= cd -- "$(dirname -- "$(readlink -f -- "$0")")" && pwd)"
NODE="\${PALMUX_NODE:-node}"
if [ $# -gt 0 ] && grep -qxF -e "$1" "$DIR/palmux-cli-commands.txt"; then
  exec "$NODE" "$DIR/palmux-cli.mjs" "$@"
fi
export PALMUX_CLIENT_DIR="\${PALMUX_CLIENT_DIR:-$DIR/client}"
exec "$NODE" "$DIR/palmux.mjs" "$@"
`;
writeFileSync(join(bin, 'palmux'), launcher);
chmodSync(join(bin, 'palmux'), 0o755);

log(`done → ${bin} (launcher: ${join(bin, 'palmux')})`);
