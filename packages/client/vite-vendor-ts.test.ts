// What the vendor plugin hands to Vite: a file whose type-only imports are gone, for the two
// source trees that import interfaces by plain name, and nothing for any other file.

import { join } from 'node:path';
import type { Plugin } from 'vite';
import { describe, expect, it } from 'vitest';
import { vendorTs } from './vite-vendor-ts';

const VENDOR = join(__dirname, 'src/terminal/vendor/addon-image/Sample.ts');
const XTERM = join(__dirname, '../../node_modules/@xterm/xterm/src/common/Sample.ts');

const transform = async (code: string, id: string): Promise<string | null> => {
  const hook = vendorTs().transform as NonNullable<Extract<Plugin['transform'], Function>>;
  const out = (await hook.call({} as never, code, id)) as { code: string } | null;
  return out && out.code;
};

const SAMPLE = `import { IFoo, bar } from './x';
import { IOnly } from './types';
export class Sample implements IOnly {
  constructor(private readonly _foo: IFoo) {}
  public run(): number { return bar(this._foo); }
}
`;

describe('vendorTs', () => {
  it.each([
    ['the vendored addon', VENDOR],
    ["xterm's own source", XTERM],
    ['an id carrying a query', `${VENDOR}?v=1`],
  ])('drops the names that are only types from %s', async (_name, id) => {
    const code = await transform(SAMPLE, id);
    expect(code).toMatch(/import \{ bar \} from ["']\.\/x["']/);
    expect(code).not.toContain('IFoo');
    expect(code).not.toContain('./types');
  });

  it('compiles a const enum to an object another file can import', async () => {
    const code = await transform('export const enum Flags { A = 1, B = 2 }', XTERM);
    expect(code).toMatch(/export var Flags|export \{\s*Flags/);
  });

  it.each([
    [join(__dirname, 'src/terminal/useTerminal.ts')],
    [join(__dirname, '../../node_modules/@xterm/xterm/lib/xterm.mjs')],
    [join(__dirname, 'src/terminal/vendor/addon-image/VENDOR.md')],
  ])('leaves %s to Vite', async (id) => {
    expect(await transform(SAMPLE, id)).toBeNull();
  });

  it('runs before Vite compiles the file itself', () => {
    expect(vendorTs().enforce).toBe('pre');
  });
});
