import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeConfigDir, installHooks, mergeHooks } from './claude-hooks';

const EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PermissionRequest',
  'Notification',
  'Stop',
  'SessionEnd',
];
const ENTRY = { hooks: [{ type: 'command', command: 'palmux agent-hook', timeout: 5 }] };

const dirs: string[] = [];
const fresh = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'pmx-hooks-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const json = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

describe('claudeConfigDir', () => {
  it('is CLAUDE_CONFIG_DIR when set, else ~/.claude', () => {
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: '/srv/claude' }, '/home/u')).toBe('/srv/claude');
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: '' }, '/home/u')).toBe('/home/u/.claude');
    expect(claudeConfigDir({}, '/home/u')).toBe('/home/u/.claude');
  });
});

describe('mergeHooks', () => {
  it('adds one entry to each of the six events', () => {
    expect(mergeHooks({})).toEqual({
      hooks: Object.fromEntries(EVENTS.map((event) => [event, [ENTRY]])),
    });
  });

  it('keeps every other setting and hook, and appends after them', () => {
    const mine = { matcher: 'Bash', hooks: [{ type: 'command', command: 'guard.sh' }] };
    const settings = {
      model: 'opus',
      hooks: { PreToolUse: [mine], Stop: [mine] },
      env: { A: '1' },
    };
    const before = structuredClone(settings);
    const merged = mergeHooks(settings);
    expect(merged).toMatchObject({
      model: 'opus',
      env: { A: '1' },
      hooks: { PreToolUse: [mine], Stop: [mine, ENTRY], SessionEnd: [ENTRY] },
    });
    expect(Object.keys(merged)).toEqual(['model', 'hooks', 'env']);
    expect(settings).toEqual(before);
  });

  it('answers the same object when all six are there', () => {
    const merged = mergeHooks({ model: 'opus' });
    expect(mergeHooks(merged)).toBe(merged);
  });

  it('knows its entry by the command, whatever else the owner changed in it', () => {
    const edited = {
      matcher: '*',
      hooks: [
        { type: 'command', command: 'mine.sh' },
        { type: 'command', command: 'palmux agent-hook', timeout: 30 },
      ],
    };
    const merged = mergeHooks({ hooks: { Stop: [edited] } });
    expect(merged).toMatchObject({ hooks: { Stop: [edited], SessionStart: [ENTRY] } });
    expect((merged['hooks'] as Record<string, unknown[]>)['Stop']).toHaveLength(1);
  });

  it('refuses hooks it cannot add to without losing something', () => {
    expect(() => mergeHooks({ hooks: [] })).toThrow('"hooks" is not an object');
    expect(() => mergeHooks({ hooks: { Stop: {} } })).toThrow('"hooks.Stop" is not an array');
  });
});

describe('installHooks', () => {
  it('adds the six entries and keeps the old file as the backup', async () => {
    const dir = fresh();
    const path = join(dir, 'settings.json');
    const old = '{"model":"opus","hooks":{"Stop":[{"hooks":[]}]}}';
    writeFileSync(path, old, { mode: 0o640 });
    const backup = `${path}.palmux-bak`;
    expect(await installHooks(dir)).toEqual({ ok: true, path, changed: true, backup });
    expect(json(path)).toEqual(mergeHooks(JSON.parse(old)));
    expect(readFileSync(path, 'utf8')).toMatch(/^\{\n {2}"model": "opus",\n[^]*\}\n$/);
    expect(readFileSync(backup, 'utf8')).toBe(old);
    // The file can hold keys: neither copy is readable by more than the original was.
    expect(statSync(path).mode & 0o777).toBe(0o640);
    expect(statSync(backup).mode & 0o777).toBe(0o640);
    expect(readdirSync(dir).toSorted()).toEqual(['settings.json', 'settings.json.palmux-bak']);
  });

  it('changes nothing the second time, the backup included', async () => {
    const dir = fresh();
    const path = join(dir, 'settings.json');
    writeFileSync(path, '{}');
    await installHooks(dir);
    const { ino } = statSync(path);
    expect(await installHooks(dir)).toEqual({ ok: true, path, changed: false });
    expect(statSync(path).ino).toBe(ino);
    expect(readFileSync(`${path}.palmux-bak`, 'utf8')).toBe('{}');
  });

  it('creates the settings of a Claude Code that never ran, with nothing to back up', async () => {
    const dir = join(fresh(), 'claude');
    const path = join(dir, 'settings.json');
    expect(await installHooks(dir)).toEqual({ ok: true, path, changed: true });
    expect(json(path)).toEqual(mergeHooks({}));
    expect(readdirSync(dir)).toEqual(['settings.json']);
  });

  it('writes through a symlinked settings.json and leaves the link', async () => {
    const root = fresh();
    const dir = join(root, 'claude');
    const dotfiles = join(root, 'dotfiles');
    mkdirSync(dir);
    mkdirSync(dotfiles);
    const target = join(dotfiles, 'claude.json');
    writeFileSync(target, '{"model":"opus"}');
    symlinkSync(target, join(dir, 'settings.json'));
    expect(await installHooks(dir)).toMatchObject({ ok: true, changed: true });
    expect(lstatSync(join(dir, 'settings.json')).isSymbolicLink()).toBe(true);
    expect(json(target)).toEqual(mergeHooks({ model: 'opus' }));
    // The backup belongs to Claude Code's folder, not to the repository the link points into.
    expect(readFileSync(join(dir, 'settings.json.palmux-bak'), 'utf8')).toBe('{"model":"opus"}');
    expect(readdirSync(dotfiles)).toEqual(['claude.json']);
  });

  it('refuses a link to nothing instead of replacing it', async () => {
    const dir = fresh();
    symlinkSync(join(dir, 'gone.json'), join(dir, 'settings.json'));
    expect(await installHooks(dir)).toMatchObject({ ok: false });
    expect(lstatSync(join(dir, 'settings.json')).isSymbolicLink()).toBe(true);
    expect(readdirSync(dir)).toEqual(['settings.json']);
  });

  it.each([
    ['{"model": "opus",}', /^cannot read .*settings\.json: /],
    ['[]', /settings\.json: not a JSON object$/],
    ['{"hooks": {"Stop": "x"}}', /settings\.json: "hooks\.Stop" is not an array$/],
  ])('leaves a file it cannot merge untouched: %s', async (text, error) => {
    const dir = fresh();
    const path = join(dir, 'settings.json');
    writeFileSync(path, text);
    expect(await installHooks(dir)).toEqual({ ok: false, error: expect.stringMatching(error) });
    expect(readFileSync(path, 'utf8')).toBe(text);
    expect(existsSync(`${path}.palmux-bak`)).toBe(false);
  });
});
