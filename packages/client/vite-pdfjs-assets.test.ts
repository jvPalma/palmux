// What the pdf.js asset plugin copies into a build and what its dev middleware will serve.
// The plugin runs at build time and in the dev server only, so the hooks are called by hand.

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Plugin, ResolvedConfig, ViteDevServer } from 'vite';
import { pdfjsAssets } from './vite-pdfjs-assets';

const dirs: string[] = [];
const outDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'palmux-pdfjs-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Hook = (this: unknown, ...args: never[]) => unknown;
const call = (plugin: Plugin, name: 'configResolved' | 'closeBundle', ...args: unknown[]) => {
  const hook = plugin[name] as Hook | { handler: Hook };
  const fn = typeof hook === 'function' ? hook : hook.handler;
  return (fn as (...a: unknown[]) => unknown).apply({}, args);
};

describe('the build', () => {
  it('copies the four asset directories to <outDir>/pdfjs/ and leaves the form-script engine out', () => {
    const out = outDir();
    const plugin = pdfjsAssets();
    call(plugin, 'configResolved', { command: 'build', build: { outDir: out } } as ResolvedConfig);
    call(plugin, 'closeBundle');
    for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) {
      expect(readdirSync(join(out, 'pdfjs', dir)).length, dir).toBeGreaterThan(0);
    }
    // The CJK character map and the JPEG 2000 decoder are the two a document asks for by name.
    expect(existsSync(join(out, 'pdfjs/cmaps/UniJIS-UCS2-H.bcmap'))).toBe(true);
    expect(existsSync(join(out, 'pdfjs/wasm/openjpeg.wasm'))).toBe(true);
    expect(readdirSync(join(out, 'pdfjs/wasm')).filter((n) => n.startsWith('quickjs-eval'))).toEqual([]);
  });
});

describe('outside a build', () => {
  // Vitest resolves this config as a serve with an outDir of its own and closes its server, which
  // fires closeBundle: that once left a pdfjs/ tree in the package directory on every test run.
  it('copies nothing when the config is a serve', () => {
    const out = outDir();
    const plugin = pdfjsAssets();
    call(plugin, 'configResolved', { command: 'serve', build: { outDir: out } } as ResolvedConfig);
    call(plugin, 'closeBundle');
    expect(existsSync(join(out, 'pdfjs'))).toBe(false);
  });
});

describe('the dev server', () => {
  const serve = () => {
    let middleware: ((req: unknown, res: unknown, next: () => void) => void) | undefined;
    const plugin = pdfjsAssets();
    const configureServer = plugin.configureServer as (server: ViteDevServer) => void;
    configureServer({
      middlewares: {
        use: (mount: string, fn: typeof middleware) => {
          expect(mount).toBe('/pdfjs');
          middleware = fn;
        },
      },
    } as unknown as ViteDevServer);
    return (url: string) => {
      const next = vi.fn();
      const headers: Record<string, string> = {};
      const res = Object.assign(new PassThrough(), {
        setHeader: (name: string, value: string) => {
          headers[name.toLowerCase()] = value;
        },
      });
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      middleware?.({ url }, res, next);
      return new Promise<{ served: boolean; headers: Record<string, string>; body: Buffer }>(
        (resolve) => {
          // A served file ends the response; anything else calls next() and leaves it open.
          res.on('end', () => resolve({ served: true, headers, body: Buffer.concat(chunks) }));
          if (next.mock.calls.length) resolve({ served: false, headers, body: Buffer.alloc(0) });
        },
      );
    };
  };

  it('serves a character map and the wasm decoder with their types', async () => {
    const get = serve();
    const map = await get('/cmaps/UniJIS-UCS2-H.bcmap');
    expect(map.served).toBe(true);
    expect(map.headers['content-type']).toBe('application/octet-stream');
    expect(map.body.length).toBeGreaterThan(100);
    const wasm = await get('/wasm/openjpeg.wasm?v=1');
    expect(wasm.served).toBe(true);
    expect(wasm.headers['content-type']).toBe('application/wasm');
    expect(wasm.body.subarray(0, 4)).toEqual(Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  });

  it.each([
    ['/../package.json'],
    ['/%2e%2e/package.json'],
    ['/cmaps/../../package.json'],
    ['/build/pdf.mjs'],
    ['/wasm/quickjs-eval.wasm'],
    ['/cmaps/nope.bcmap'],
    ['/cmaps'],
    ['/%'],
    [''],
  ])('does not serve %s', async (url) => {
    const get = serve();
    expect((await get(url)).served).toBe(false);
  });
});
