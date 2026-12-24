#!/usr/bin/env node
// Builds the `palmux` command so that Node runs it with no tsx and no node_modules:
//
//   node scripts/build-cli.mjs --out <dir>/palmux-cli.mjs
//
// @palmux/shared is TypeScript that Node cannot load, so all but node-pty, which the CLI never
// loads, is bundled in. Claude Code runs the command on every event, and the MCP SDK is far larger
// than the rest of it, so the MCP server is a file of its own beside it, palmux-mcp.mjs.

import { build } from 'esbuild';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(repo, 'packages', 'server', 'src');

const { values } = parseArgs({ options: { out: { type: 'string' } } });
if (!values.out) throw new Error('usage: node scripts/build-cli.mjs --out <file>');
const out = resolve(values.out);
const outDir = dirname(out);

const { version } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
if (typeof version !== 'string' || !version)
  throw new Error('Missing version in root package.json');

const mcpApart = {
  name: 'mcp-apart',
  setup({ onResolve }) {
    onResolve({ filter: /^\.\/palmux-mcp$/ }, () => ({ path: './palmux-mcp.mjs', external: true }));
  },
};

mkdirSync(outDir, { recursive: true });
// Beside the output, so that a rename puts each file there whole: a hook can run at any moment.
const work = mkdtempSync(join(outDir, '.build-cli-'));
try {
  const started = statSync(work).mtime;
  await build({
    entryPoints: { cli: join(src, 'palmux-cli-main.ts'), mcp: join(src, 'palmux-mcp.ts') },
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    external: ['node-pty'],
    outdir: work,
    outExtension: { '.js': '.mjs' },
    define: { __PALMUX_VERSION__: JSON.stringify(version) },
    plugins: [mcpApart],
    // ESM has no require, and the CommonJS packages in the bundle call it for Node's own modules.
    banner: {
      js: "import{createRequire as __pcr}from'module';const require=__pcr(import.meta.url);",
    },
    logLevel: 'warning',
  });
  // scripts/palmux compares the sources with this time, and one may have changed since it was read.
  utimesSync(join(work, 'cli.mjs'), started, started);
  // The command goes last: once it is there, so is what it loads.
  renameSync(join(work, 'mcp.mjs'), join(outDir, 'palmux-mcp.mjs'));
  renameSync(join(work, 'cli.mjs'), out);
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(`\x1b[36m[build-cli]\x1b[0m ${out}`);
