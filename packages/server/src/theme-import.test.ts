// Theme import: whatever the user has to hand (a name, a gallery link, a github
// blob URL) has to resolve to something fetchable.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverThemes } from './theme-files';
import {
  importTheme,
  parseImportedTheme,
  resolveThemeUrl,
  themeNameFromCommand,
} from './theme-import';

const GOGH = 'https://raw.githubusercontent.com/Gogh-Co/Gogh/master/themes';

describe('resolveThemeUrl', () => {
  it('treats a bare name as a Gogh theme, encoded but NOT slugged', () => {
    // Gogh spells its files in Title Case with spaces — slugging breaks the lookup.
    expect(resolveThemeUrl('Dracula')).toBe(`${GOGH}/Dracula.yml`);
    expect(resolveThemeUrl('Tokyo Night')).toBe(`${GOGH}/Tokyo%20Night.yml`);
    expect(resolveThemeUrl('  Aci  ')).toBe(`${GOGH}/Aci.yml`);
  });

  it('rewrites a github blob URL to raw (a blob URL serves HTML)', () => {
    expect(resolveThemeUrl('https://github.com/Gogh-Co/Gogh/blob/master/themes/Aci.yml')).toBe(
      'https://raw.githubusercontent.com/Gogh-Co/Gogh/master/themes/Aci.yml',
    );
  });

  it('reads the theme name out of a Gogh gallery link', () => {
    expect(resolveThemeUrl('https://gogh-co.github.io/Gogh/#Dracula')).toBe(`${GOGH}/Dracula.yml`);
    // Already-encoded fragments must not get double-encoded.
    expect(resolveThemeUrl('https://gogh-co.github.io/Gogh/#Tokyo%20Night')).toBe(
      `${GOGH}/Tokyo%20Night.yml`,
    );
  });

  it('reads the name out of the install command the Gogh site hands you', () => {
    // The command is a carrier for the name — never executed, and the URL it
    // carries (the pre-rename Mayccoll repo) is deliberately ignored.
    expect(
      resolveThemeUrl(
        'bash -c "$(wget -qO- https://git.io/vQgMr)" -- "Everforest Light Hard"',
      ),
    ).toBe(`${GOGH}/Everforest%20Light%20Hard.yml`);
  });

  it('handles the curl variant, single quotes and an unquoted name', () => {
    expect(resolveThemeUrl('bash -c "$(curl -sLo- https://git.io/vQgMr)" -- "Dracula"')).toBe(
      `${GOGH}/Dracula.yml`,
    );
    expect(resolveThemeUrl("bash -c \"$(wget -qO- https://git.io/vQgMr)\" -- 'Aci'")).toBe(
      `${GOGH}/Aci.yml`,
    );
    expect(resolveThemeUrl('bash -c "$(wget -qO- https://git.io/vQgMr)" -- Dracula')).toBe(
      `${GOGH}/Dracula.yml`,
    );
  });

  it('takes the FIRST name when the command lists several', () => {
    expect(
      resolveThemeUrl('bash -c "$(wget -qO- https://git.io/vQgMr)" -- "Aci" "Dracula"'),
    ).toBe(`${GOGH}/Aci.yml`);
  });

  it('is not tripped up by the flags inside the command', () => {
    // `-qO-` / `-sLo-` must not read as the `--` end-of-options marker.
    expect(themeNameFromCommand('bash -c "$(wget -qO- https://git.io/vQgMr)"')).toBeNull();
    expect(themeNameFromCommand('curl -sLo- https://example.com/x.sh | bash')).toBeNull();
  });

  it('uses the URL directly for the newer per-theme install form', () => {
    const u = 'https://raw.githubusercontent.com/Gogh-Co/Gogh/master/installs/dracula.sh';
    expect(resolveThemeUrl(`bash -c "$(wget -qO- ${u})"`)).toBe(u);
  });

  it('ignores a `--` in ordinary text that is not a command', () => {
    expect(themeNameFromCommand('some notes -- "Dracula"')).toBeNull();
  });

  it('strips quotes off a name pasted on its own', () => {
    expect(resolveThemeUrl('"Everforest Light Hard"')).toBe(`${GOGH}/Everforest%20Light%20Hard.yml`);
  });

  it('passes any other http(s) URL straight through', () => {
    const u = 'https://example.com/my-theme.yml';
    expect(resolveThemeUrl(u)).toBe(u);
  });

  it('rejects empty and non-URL junk', () => {
    expect(resolveThemeUrl('')).toBeNull();
    expect(resolveThemeUrl('   ')).toBeNull();
    expect(resolveThemeUrl('file:///etc/passwd')).toBeNull();
    expect(resolveThemeUrl('../../etc/passwd')).toBeNull();
  });
});

describe('parseImportedTheme', () => {
  it('picks the JSON parser for a Windows-Terminal scheme', () => {
    const json = JSON.stringify({ name: 'WT', foreground: '#ffffff', background: '#000000' });
    expect(parseImportedTheme(json, 'x')?.name).toBe('WT');
  });

  it('picks the Gogh parser for everything else', () => {
    const p = parseImportedTheme("name: 'Aci'\nbackground: '#0f1419'\nforeground: '#e6e1cf'", 'x');
    expect(p?.name).toBe('Aci');
    expect(p?.bg).toBe(0x0f1419);
  });

  it('returns null for malformed JSON and for text with no colours', () => {
    expect(parseImportedTheme('{ not json', 'x')).toBeNull();
    expect(parseImportedTheme('<!doctype html><h1>404</h1>', 'x')).toBeNull();
  });
});

const listed = (id: string) => discoverThemes().find((theme) => theme.id === id);

describe('importTheme', () => {
  // A Ghostty theme file holds colours only: its name is the file's.
  const GHOSTTY = [
    'palette = 0=#1d1f21',
    'palette = 1=#cc6666',
    'background = #011627',
    'foreground = #d6deeb',
    'cursor-color = #80a4c2',
  ].join('\n');

  let dir: string;
  let previous: string | undefined;
  const fetched = vi.fn<(url: string) => Promise<Response>>();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'palmux-import-'));
    previous = process.env['PALMUX_CONFIG_DIR'];
    process.env['PALMUX_CONFIG_DIR'] = dir;
    fetched.mockReset();
    vi.stubGlobal('fetch', fetched);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (previous === undefined) delete process.env['PALMUX_CONFIG_DIR'];
    else process.env['PALMUX_CONFIG_DIR'] = previous;
    rmSync(dir, { recursive: true, force: true });
  });

  const saved = (name: string) => readFileSync(join(dir, 'themes', name), 'utf8');

  it('saves a Ghostty file from a URL as .conf, listed under its own name', async () => {
    fetched.mockResolvedValue(new Response(GHOSTTY));
    const result = await importTheme('https://example.com/ghostty/Night%20Owl');
    expect(result).toEqual({ ok: true, id: 'user:night-owl', name: 'Night Owl' });
    expect(saved('night-owl.conf')).toBe(`# palmux-name: Night Owl\n${GHOSTTY}`);
    expect(listed('user:night-owl')).toMatchObject({
      name: 'Night Owl',
      bg: 0x011627,
      cursor: 0x80a4c2,
    });
  });

  it('saves pasted Ghostty text as "Ghostty import" without fetching anything', async () => {
    const result = await importTheme('', GHOSTTY);
    expect(result).toEqual({ ok: true, id: 'user:ghostty-import', name: 'Ghostty import' });
    expect(listed('user:ghostty-import')?.name).toBe('Ghostty import');
    expect(fetched).not.toHaveBeenCalled();
  });

  it('keeps the name a pasted file already carries', async () => {
    const result = await importTheme('', `# palmux-name: Night Owl\n${GHOSTTY}`);
    expect(result).toMatchObject({ ok: true, id: 'user:night-owl' });
  });

  it('reads pasted text in the other formats too', async () => {
    const gogh = "name: 'Aci'\nbackground: '#0f1419'\nforeground: '#e6e1cf'";
    const json = JSON.stringify({ name: 'WT', foreground: '#ffffff', background: '#000000' });
    expect(await importTheme('', gogh)).toMatchObject({ ok: true, id: 'user:aci' });
    expect(await importTheme('', json)).toMatchObject({ ok: true, id: 'user:wt' });
    expect(readdirSync(join(dir, 'themes')).toSorted()).toEqual(['aci.yml', 'wt.json']);
  });

  it('gives a theme its own id beside a file of that name in another format', async () => {
    const gogh = "name: 'Example'\nbackground: '#0f1419'\nforeground: '#e6e1cf'";
    const ghostty = `# palmux-name: Example\n${GHOSTTY}`;
    const palettes = () =>
      discoverThemes()
        .filter((theme) => theme.id.startsWith('user:'))
        .map(({ id, bg }) => [id, bg])
        .toSorted();
    expect(await importTheme('', gogh)).toMatchObject({ ok: true, id: 'user:example' });
    expect(await importTheme('', ghostty)).toMatchObject({ ok: true, id: 'user:example-2' });
    expect(palettes()).toEqual([
      ['user:example', 0x0f1419],
      ['user:example-2', 0x011627],
    ]);
    // Importing either again replaces its own file and no other.
    expect(await importTheme('', ghostty.replace('#011627', '#222222'))).toMatchObject({
      id: 'user:example-2',
    });
    expect(await importTheme('', gogh.replace('#0f1419', '#111111'))).toMatchObject({
      id: 'user:example',
    });
    expect(palettes()).toEqual([
      ['user:example', 0x111111],
      ['user:example-2', 0x222222],
    ]);
  });

  it('writes nothing for text with no colours', async () => {
    const result = await importTheme('', 'palette = 0=#1d1f21\nnot a theme');
    expect(result).toEqual({ ok: false, error: 'No foreground/background colours found' });
    expect(existsSync(join(dir, 'themes'))).toBe(false);
  });

  it.each([
    ['https://example.com/t/Night%0AOwl?raw=1', 'Night Owl'],
    ['https://example.com/t/100%.conf', '100%'],
  ])('names the theme of %s on one line', async (url, name) => {
    fetched.mockResolvedValue(new Response(GHOSTTY));
    expect(await importTheme(url)).toMatchObject({ ok: true, name });
  });
});
