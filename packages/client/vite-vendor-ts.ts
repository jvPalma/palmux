// ── TypeScript that was written for another compiler ──────────────────────────
//
// The vendored image addon and the parts of xterm's `src/` it uses import interfaces as ordinary
// names (`import { IFoo, bar } from './x'`). This repository compiles with `verbatimModuleSyntax`,
// under which esbuild, Vite's transform, keeps every imported name, and a name that is only a type
// has no export to bind to: Rollup stops the build there and a browser stops the module.
//
// So those two trees are compiled here first, with that one option off, which drops the type-only
// names. Vite's own transform then sees plain JavaScript. Every other file keeps the strict option.

import { transform } from 'esbuild';
import type { Plugin } from 'vite';

const TREES = ['/src/terminal/vendor/addon-image/', '/node_modules/@xterm/xterm/src/'];

export function vendorTs(): Plugin {
  return {
    name: 'palmux-vendor-ts',
    enforce: 'pre',
    async transform(code, id) {
      const [file = ''] = id.split('?');
      if (!file.endsWith('.ts') || !TREES.some((tree) => file.includes(tree))) return null;
      const out = await transform(code, {
        loader: 'ts',
        format: 'esm',
        target: 'es2022',
        sourcemap: true,
        sourcefile: file,
        tsconfigRaw: {
          compilerOptions: { verbatimModuleSyntax: false, useDefineForClassFields: true },
        },
      });
      return { code: out.code, map: out.map };
    },
  };
}
