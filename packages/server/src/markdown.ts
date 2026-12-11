// ── Markdown viewer backend ───────────────────────────────────────────────────
//
// Two trust levels, deliberately different:
//   • GET /md-file?path=  — read ONE file by absolute path. Same trust model as
//     /download: the PTY already grants full read to this user, so the cookie
//     gate is the boundary. Capped (2 MB) and typed for inline viewing.
//   • GET /md-list?dir=   — enumerate a directory. Browsing is a UI surface the
//     user scopes EXPLICITLY via config.json `markdownRoots`; requests outside
//     the (realpath-resolved) roots are refused, symlink escapes included.

import { readdir, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { etagMatches, openRegular } from './file-raw';
import { readCapped, type FileError } from './file-rw';

/** Inline-view read cap — markdown beyond this is pathological. */
export const MAX_MD_FILE_BYTES = 2 * 1024 * 1024;

const MD_EXTENSIONS = new Set(['.md', '.markdown', '.mdx']);

export const isMarkdownFile = (p: string): boolean => MD_EXTENSIONS.has(extname(p).toLowerCase());

/** Content types for /md-file: markdown/text inline, images for relative srcs. */
const FILE_TYPES: { [ext: string]: string } = {
  '.md': 'text/plain; charset=utf-8',
  '.markdown': 'text/plain; charset=utf-8',
  '.mdx': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

/** `If-None-Match` named the version on disk: nothing was read. */
export interface MdNotModified {
  ok: true;
  notModified: true;
  etag: string;
}

export type MdFileResult =
  | { ok: true; data: Buffer; type: string; etag: string }
  | { ok: false; status: 400 | 403 | 404 | 413; message: string };

const TOO_LARGE = {
  ok: false,
  status: 413,
  message: `file exceeds ${MAX_MD_FILE_BYTES / (1024 * 1024)} MB`,
} as const;

/**
 * The viewer's answers from before the single open, which words them its own way: anything that is
 * not a regular file, a directory included, is "not a regular file", and anything else the open
 * cannot reach is "not found". A permission refusal keeps the open's 403; it used to escape the
 * read as a 500.
 */
function viewerRefusal(e: FileError): MdFileResult {
  if (e.status === 403) return { ok: false, status: 403, message: e.message };
  if (e.message === 'path is a directory' || e.message === 'not a regular file') {
    return { ok: false, status: 400, message: 'not a regular file' };
  }
  return { ok: false, status: 404, message: 'not found' };
}

/**
 * Read a file for the viewer: absolute path, size-capped, typed by extension.
 *
 * Opened ONCE (`openRegular`, nonblocking) and read from that handle, as /file reads for the same
 * tab's editor. Checked by name and read by name again, a file that grew in between was read whole
 * past the cap, and one replaced by a FIFO held the request waiting for a writer. So the cap holds on
 * the bytes read (`readCapped`), not on a size looked up first.
 *
 * `ifNoneMatch` is the version the viewer already shows: when it names the file's, nothing is read.
 */
export async function readMdFile(path: string): Promise<MdFileResult>;
export async function readMdFile(
  path: string,
  ifNoneMatch: string | undefined,
): Promise<MdFileResult | MdNotModified>;
export async function readMdFile(
  path: string,
  ifNoneMatch?: string,
): Promise<MdFileResult | MdNotModified> {
  // Used exactly as given: `notes.md` and `notes.md ` are two files, and trimming
  // answered the second with the first. `trim()` only DETECTS a blank value, and a
  // leading space is not absolute, so it is refused rather than repaired. Not normalised
  // either: the kernel follows `link` before the `..` in `link/../notes.md`, as /file does
  // for the same tab's editor, and a lexical normalise showed Read another file than Edit.
  if (!path.trim() || !isAbsolute(path)) {
    return { ok: false, status: 400, message: 'path must be absolute' };
  }
  const opened = await openRegular(path);
  if (!opened.ok) return viewerRefusal(opened);
  const { handle, size, etag } = opened;
  if (etagMatches(ifNoneMatch, etag, 'weak')) {
    await handle.close().catch(() => {});
    return { ok: true, notModified: true, etag };
  }
  let data: Buffer | null;
  try {
    if (size > MAX_MD_FILE_BYTES) return TOO_LARGE;
    data = await readCapped(handle, MAX_MD_FILE_BYTES);
  } catch (e) {
    return {
      ok: false,
      status: 400,
      message: `cannot read: ${String((e as { code?: string }).code ?? e)}`,
    };
  } finally {
    await handle.close().catch(() => {});
  }
  if (data === null) return TOO_LARGE;
  const type = FILE_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';
  return { ok: true, data, type, etag };
}

/** True when realpath(candidate) sits inside realpath(root) (or IS it). */
async function insideRoot(candidate: string, root: string): Promise<boolean> {
  let realCandidate: string;
  let realRoot: string;
  try {
    [realCandidate, realRoot] = await Promise.all([realpath(candidate), realpath(root)]);
  } catch {
    return false; // either side missing/unreadable — refuse
  }
  return realCandidate === realRoot || realCandidate.startsWith(realRoot + sep);
}

export interface MdListing {
  /** The listed directory (absolute), or null for the roots overview. */
  dir: string | null;
  /** The configured root containing `dir` (so the UI clamps breadcrumbs to it);
   *  null in the overview. */
  root: string | null;
  /** Absolute subdirectory paths (roots themselves in the overview). */
  dirs: string[];
  /** Absolute markdown file paths. */
  files: string[];
}

export type MdListResult =
  | { ok: true; listing: MdListing }
  | { ok: false; status: 400 | 403 | 404; message: string };

/**
 * List a directory for the browser view. No `dir` → the configured roots as
 * the top level. Every real listing is confined to the roots subtree.
 */
export async function listMdDir(dir: string | undefined, roots: string[]): Promise<MdListResult> {
  if (roots.length === 0) {
    return { ok: false, status: 404, message: 'no markdownRoots configured (config.json)' };
  }
  if (dir === undefined || dir.trim() === '') {
    // The overview lists the roots that actually exist.
    const dirs: string[] = [];
    for (const r of roots) {
      try {
        if ((await stat(r)).isDirectory()) dirs.push(resolve(r));
      } catch {
        /* configured but missing — skip silently, config errors log at boot */
      }
    }
    return { ok: true, listing: { dir: null, root: null, dirs, files: [] } };
  }

  // Exactly as given, for the same reason as `readMdFile`: the confinement check below
  // must run on the very path that gets listed, or `report ` would be vouched for as
  // `report`. `trim()` above only decided "blank means the overview".
  if (!isAbsolute(dir)) return { ok: false, status: 400, message: 'dir must be absolute' };
  const target = normalize(dir);
  let containingRoot: string | null = null;
  for (const root of roots) {
    if (await insideRoot(target, root)) {
      containingRoot = resolve(root);
      break;
    }
  }
  if (containingRoot === null) {
    return { ok: false, status: 403, message: 'outside the configured markdownRoots' };
  }

  let entries;
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch {
    return { ok: false, status: 404, message: 'not found' };
  }
  const dirs: string[] = [];
  const files: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue; // dotfiles are noise in a docs browser
    const full = join(target, e.name);
    if (e.isDirectory()) dirs.push(full);
    else if (e.isFile() && isMarkdownFile(e.name)) files.push(full);
  }
  dirs.sort();
  files.sort();
  return { ok: true, listing: { dir: target, root: containingRoot, dirs, files } };
}

/** Default title for a markdown tab: the file's basename. */
export const mdTitle = (path: string): string => basename(path);
