// The dev server forwards to palmux only the paths a proxy key matches. Any other path gets the
// SPA shell with a 200, which reads as a broken feature and not as a missing entry.
//
// The keys are read from the config's text: importing it would add vite.config.ts to the client's
// typecheck, where its plugins meet the other copy of vite that vitest brings.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const config = readFileSync(join(__dirname, '../vite.config.ts'), 'utf8');
const block = config.slice(config.indexOf('proxy: {'), config.indexOf('build: {'));
// One key per line, a single-quoted string whose only escape is a doubled backslash.
const keys = [...block.matchAll(/^\s*'([^']+)':/gm)].map(([, key]) =>
  (key ?? '').replaceAll('\\\\', '\\'),
);

/** Vite's own rule: a key that starts with `^` is a pattern, any other one is a prefix. */
const proxied = (url: string): boolean =>
  keys.some((key) => (key.startsWith('^') ? new RegExp(key).test(url) : url.startsWith(key)));

describe('the dev proxy', () => {
  // Without this a block the pattern no longer reads would pass every "left to Vite" case.
  it('reads the keys the config lists', () => {
    expect(keys).toContain('/ws');
    expect(keys).toContain('^/file(\\?.*)?$');
  });

  it.each(['/agent/sessions', '/palmux-skill-and-mcp.txt', '/llms.txt', '/scm/files?repo=%2Fr'])(
    'sends %s to the server',
    (url) => {
      expect(proxied(url)).toBe(true);
    },
  );

  it.each(['/agentation', '/llms.txt.bak', '/palmux-skill-and-mcp.txt.bak', '/src/main.tsx'])(
    'leaves %s to Vite',
    (url) => {
      expect(proxied(url)).toBe(false);
    },
  );
});
