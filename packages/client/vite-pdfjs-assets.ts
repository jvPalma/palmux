// ── pdf.js runtime assets ─────────────────────────────────────────────────────
//
// pdf.js loads more than its library and worker, and only when a document needs it: the
// character maps a CJK PDF names (`cmaps/`), the standard fonts a PDF refers to without
// embedding (`standard_fonts/`), the JPEG 2000 / JBIG2 / colour-management decoders
// (`wasm/`) and an ICC profile (`iccs/`). They are plain files, not modules, so a bundler
// cannot follow them; and they must come from palmux's OWN origin, because the cookie gate is
// what serves them and a CDN would be a second origin to trust and to be offline from.
//
// The build copies them next to the app as `/pdfjs/<dir>/` (the server's root static mount
// serves them), and the dev server answers the same URLs straight from node_modules. Nothing
// fetches any of them until a PDF asks, so a terminal-only session pays nothing.

import { createReadStream, cpSync, existsSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, normalize, sep } from 'node:path';
import type { Plugin } from 'vite';

const DIRS = ['cmaps', 'standard_fonts', 'wasm', 'iccs'];

/** The scripting engine is for PDF forms' JavaScript, which the viewer never enables. */
const skip = (name: string): boolean => name.startsWith('quickjs-eval');

const TYPES: Record<string, string> = {
  '.wasm': 'application/wasm',
  '.js': 'text/javascript',
  '.icc': 'application/octet-stream',
};

export function pdfjsAssets(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  let outDir = 'dist';
  let building = false;
  return {
    name: 'palmux-pdfjs-assets',
    configResolved(config) {
      outDir = config.build.outDir;
      // Not `apply: 'build'`: the dev server hook below is the other half. Vitest also runs this
      // config (as a serve, with a dummy outDir) and closes its server, which fires closeBundle.
      building = config.command === 'build';
    },
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        // `req.url` is the part after the mount, with its query: only the four directories are served.
        let rel: string;
        try {
          rel = normalize(decodeURIComponent((req.url ?? '').split('?')[0] ?? '')).replace(/^[/\\]+/, '');
        } catch {
          next(); // a malformed escape names nothing
          return;
        }
        const [dir] = rel.split(sep);
        const file = join(root, rel);
        if (
          !dir ||
          !DIRS.includes(dir) ||
          !file.startsWith(join(root, dir) + sep) ||
          skip(file.slice(file.lastIndexOf(sep) + 1)) ||
          !existsSync(file) ||
          !statSync(file).isFile()
        ) {
          next();
          return;
        }
        res.setHeader('content-type', TYPES[extname(file)] ?? 'application/octet-stream');
        createReadStream(file).pipe(res);
      });
    },
    // closeBundle, as precompress: the build's own output is on disk by then.
    closeBundle() {
      if (!building) return;
      for (const dir of DIRS) {
        cpSync(join(root, dir), join(outDir, 'pdfjs', dir), {
          recursive: true,
          filter: (source) => !skip(source.slice(source.lastIndexOf(sep) + 1)),
        });
      }
    },
  };
}
