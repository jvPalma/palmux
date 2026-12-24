// The Claude Code hooks `palmux hooks install` adds: six entries that run `palmux agent-hook`,
// merged into the owner's own settings.json. The file is the owner's, often tracked in a dotfiles
// repository, so everything else in it stays, a file that cannot be merged is refused, and the
// write is the editor's (`writeTextFile`): atomic, through a symlink to its target, and refused
// when the file changed since it was read.

import { randomBytes } from 'node:crypto';
import { copyFile, link, mkdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HOOK_COMMAND, HOOK_ENTRY, HOOK_EVENTS } from '@palmux/shared';
import { readTextFile, writeTextFile } from './file-rw';

export { HOOK_EVENTS, type HookEvent } from '@palmux/shared';

export type HooksInstall =
  /** `changed` is false when all six were there. `backup` is absent when there was no old file. */
  { ok: true; path: string; changed: boolean; backup?: string } | { ok: false; error: string };

type Settings = Record<string, unknown>;

const isObject = (value: unknown): value is Settings =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const runsPalmux = (entry: unknown): boolean =>
  isObject(entry) &&
  Array.isArray(entry['hooks']) &&
  entry['hooks'].some((hook) => isObject(hook) && hook['command'] === HOOK_COMMAND);

/** Where Claude Code keeps its settings and transcripts. */
export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return env['CLAUDE_CONFIG_DIR'] || join(home, '.claude');
}

/**
 * `settings` with the palmux entry in each of the six events, or the SAME object when all six are
 * there. Throws when `hooks` holds something an entry cannot be appended to.
 */
export function mergeHooks(settings: Settings): Settings {
  const hooks = settings['hooks'] ?? {};
  if (!isObject(hooks)) throw new Error('"hooks" is not an object');
  const merged = { ...hooks };
  let changed = false;
  for (const event of HOOK_EVENTS) {
    const entries = hooks[event] ?? [];
    if (!Array.isArray(entries)) throw new Error(`"hooks.${event}" is not an array`);
    if (entries.some(runsPalmux)) continue;
    merged[event] = [...entries, HOOK_ENTRY];
    changed = true;
  }
  return changed ? { ...settings, hooks: merged } : settings;
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Add the hooks to `<configDir>/settings.json`, keeping the old file as `settings.json.palmux-bak`. */
export async function installHooks(configDir: string): Promise<HooksInstall> {
  const path = join(configDir, 'settings.json');
  const read = await readTextFile(path, Number.MAX_SAFE_INTEGER);
  if (!read.ok && read.status !== 404) {
    return { ok: false, error: `cannot read ${path}: ${read.message}` };
  }
  let settings: unknown;
  try {
    settings = read.ok ? JSON.parse(read.text) : {};
  } catch (error) {
    return { ok: false, error: `cannot read ${path}: ${reason(error)}` };
  }
  if (!isObject(settings)) return { ok: false, error: `${path}: not a JSON object` };
  let merged: Settings;
  try {
    merged = mergeHooks(settings);
  } catch (error) {
    return { ok: false, error: `${path}: ${reason(error)}` };
  }
  if (merged === settings) return { ok: true, path, changed: false };
  const text = `${JSON.stringify(merged, null, 2)}\n`;
  try {
    if (!read.ok) {
      await createFile(configDir, path, text);
      return { ok: true, path, changed: true };
    }
    const backup = `${path}.palmux-bak`;
    await copyFile(path, backup);
    const written = await writeTextFile(path, text, Number.MAX_SAFE_INTEGER, read.etag);
    if (!written.ok) return { ok: false, error: `cannot write ${path}: ${written.message}` };
    return { ok: true, path, changed: true, backup };
  } catch (error) {
    return { ok: false, error: `cannot write ${path}: ${reason(error)}` };
  }
}

/**
 * Create a file that must not exist yet, whole or not at all. A hard link refuses a name that is
 * taken, and a symlink to nothing is taken: a rename would replace the owner's link.
 */
async function createFile(dir: string, path: string, text: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.palmux-hooks-${randomBytes(8).toString('hex')}.tmp`);
  await writeFile(temp, text, { flag: 'wx', mode: 0o600 });
  try {
    await link(temp, path);
  } finally {
    await unlink(temp);
  }
}
