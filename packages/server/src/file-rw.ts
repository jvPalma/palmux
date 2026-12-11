// ── Reading and writing an arbitrary file ─────────────────────────────────────
//
// The file browser's Edit mode needs this and nothing else provides it:
// `/pane-file` is bound to an editor TAB and refuses an absolute path, `/md-file`
// is read-only, and `/upload` only ever writes into a temp directory. So "Edit"
// had no way to save the file the tree opened.
//
// Trust model is `/download`'s, stated there and unchanged here: absolute paths
// are the point, the session cookie is the boundary, and the shell behind that
// cookie can already read and write anything the user can. What this module adds
// on top is not a jail — it is the set of refusals that stop a MISTAKE being
// unrecoverable, since a bad write is silent in a way a bad shell command is not:
//
//   * it never CREATES a file, and never creates a parent directory. You can only
//     save over something the tree already showed you.
//   * it refuses anything that is not a regular file, so a typo cannot stream a
//     text buffer into /dev/sda or block forever on a fifo.
//   * it writes atomically into the target's own directory and gives the saved
//     file the target's mode, so an interrupted save cannot truncate the original.

import { randomBytes } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, open, realpath, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import { isAbsolute, dirname, join } from 'node:path';
import { etagMatches, etagOf, openRegular } from './file-raw';
import { procPath, walkHooks } from './scm-snapshot';

export interface FileError {
  ok: false;
  status: number;
  message: string;
  /** On a 412: the version the file has now, so the client can hold the next save to it. */
  etag?: string;
}
export interface FileRead {
  ok: true;
  text: string;
  path: string;
  /** Bytes on disk, so the client can tell "empty file" from "not loaded". */
  size: number;
  /** The version read (`etagOf`), from the handle the text came from. */
  etag: string;
}
/** `If-None-Match` named the version on disk: nothing was read. */
export interface FileNotModified {
  ok: true;
  notModified: true;
  etag: string;
}
export interface FileWritten {
  ok: true;
  path: string;
  size: number;
  /** The version now on disk: the saved file's, taken from its handle after the rename. */
  etag: string;
}

/** Test seam: runs once the text is in the temp file, before anything decides whether it is kept. */
export const fileRwHooks: { beforeReplace?: (temp: string) => Promise<void> } = {};

const err = (status: number, message: string): FileError => ({ ok: false, status, message });

/** Shared gate: absolute, exists, and is a regular file. */
export async function regularFile(path: string): Promise<FileError | { ok: true; mode: number }> {
  if (!path) return err(400, 'path is required');
  if (!isAbsolute(path)) return err(400, 'path must be absolute');
  let st;
  try {
    st = await stat(path);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOENT') return err(404, 'not found');
    if (code === 'EACCES' || code === 'EPERM') return err(403, 'permission denied');
    return err(400, `cannot stat: ${String(code ?? e)}`);
  }
  if (st.isDirectory()) return err(400, 'path is a directory');
  // Sockets, devices, fifos: a text editor has no business here, and a write
  // would either corrupt something or hang.
  if (!st.isFile()) return err(400, 'not a regular file');
  return { ok: true, mode: st.mode };
}

/** The bytes inspected for a NUL, which is git's own `FIRST_FEW_BYTES`. */
const BINARY_PROBE_BYTES = 8000;

/** One read's worth. Never sized from the cap, which is `MAX_SAFE_INTEGER` when no limit is set. */
const READ_CHUNK_BYTES = 256 * 1024;

/**
 * Read an opened file to its end in chunks, or answer `null` once it is over `maxBytes`. The size
 * `fstat` reported is no length (procfs says 0 for a file with contents, and a file can grow while it
 * is read), so the cap holds on the bytes actually read, and the read stops one byte past it.
 */
export async function readCapped(handle: FileHandle, maxBytes: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    // Never past one byte over the cap: that byte is enough to know the file is over it.
    const want = Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total);
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(want), 0, want, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) return null;
    chunks.push(buffer.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Read a file as UTF-8 text. `maxBytes` guards the editor against a huge file.
 *
 * What is not text is refused with 415 and not decoded: the editor's autosave writes its buffer
 * back, so a lossy decode would rewrite every invalid byte of a binary file as U+FFFD on the
 * first keystroke. A NUL in the first bytes is "binary file"; the strict decode catches the rest
 * ("not valid UTF-8 text"), wherever in the file the bad byte is. A leading BOM stays in the text
 * (`ignoreBOM`), as `readFile(…, 'utf8')` always returned it, so a save writes it back.
 *
 * The file is opened ONCE (`O_NONBLOCK`, `openRegular`) and checked and read from that handle. Read
 * again by name, a file replaced after the check (a FIFO waits for a writer for ever) or grown past
 * the cap (a whole log allocated before the 413) would be read in its place. The size `fstat`
 * reports refuses a big file early, but it is no length: procfs reports 0 for a file with contents,
 * and a file can grow while it is read. So the read runs to EOF in chunks and stops one byte past
 * the cap.
 *
 * `ifNoneMatch` is the version the caller already holds: when it names the file's, nothing is read.
 */
export async function readTextFile(path: string, maxBytes: number): Promise<FileRead | FileError>;
export async function readTextFile(
  path: string,
  maxBytes: number,
  ifNoneMatch: string | undefined,
): Promise<FileRead | FileNotModified | FileError>;
export async function readTextFile(
  path: string,
  maxBytes: number,
  ifNoneMatch?: string,
): Promise<FileRead | FileNotModified | FileError> {
  const opened = await openRegular(path);
  if (!opened.ok) return opened;
  const { handle, size, etag } = opened;
  if (etagMatches(ifNoneMatch, etag, 'weak')) {
    await handle.close().catch(() => {});
    return { ok: true, notModified: true, etag };
  }
  let bytes: Buffer;
  try {
    if (size > maxBytes) return err(413, `file is ${size} bytes; the editor limit is ${maxBytes}`);
    const read = await readCapped(handle, maxBytes);
    if (read === null) {
      return err(413, `file is over ${maxBytes} bytes; the editor limit is ${maxBytes}`);
    }
    bytes = read;
  } catch (e) {
    return err(400, `cannot read: ${String((e as { code?: string }).code ?? e)}`);
  } finally {
    await handle.close().catch(() => {});
  }
  if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) return err(415, 'binary file');
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { ok: true, text, path, size: bytes.length, etag };
  } catch {
    return err(415, 'not valid UTF-8 text');
  }
}

/**
 * Overwrite an EXISTING regular file, atomically.
 *
 * The temp file is created in the target's own directory, because a rename
 * across filesystems fails with EXDEV — writing to the system temp dir and
 * renaming would break for any file on a different mount, which on this kind of
 * host means anything under a separate /home. It is reached through that directory's
 * descriptor (`/proc/self/fd`, as the Source Control writer does), so a folder renamed while
 * the text is written still has its temp file removed; a host without `/proc`, or a folder its owner
 * may write into and search but not read (0300), reaches it by its path.
 *
 * The temp file is created readable by its owner alone (0600), and stays so until the save is
 * accepted: a save of a private file must not be readable by others while it is written, nor while
 * it is refused.
 *
 * Right before the rename the path is resolved again: a link repointed while the temp file was being
 * written names another file now, and replacing the one it named when the save began would change a
 * file the path no longer shows. A path that names nothing now (deleted, or in a folder that moved) is
 * refused the same way, conditional or not: a save never creates a file. Each is a 412 with the
 * version of what the path names now, when it names something.
 *
 * Then ONE stat of the target decides the rest: it must still be a regular file (a rename over a fifo
 * or a socket would replace it), it must be the version `ifMatch` names when one is given, and its mode
 * is the one the saved file gets. `ifMatch` is the version the editor's buffer was read at: when the
 * file is another version by then, nothing is renamed and the answer is a 412 that carries the version
 * found, so an agent's edit is never rewritten by a stale buffer. No lock exists across processes, so
 * a write that lands between that stat and the rename is still overwritten: the window is two syscalls
 * wide, and it is the one race this leaves.
 *
 * The version answered is taken from the temp file's handle AFTER the rename, which moves the change
 * time the version includes: taken before, palmux's own save would read as somebody else's edit.
 */
export async function writeTextFile(
  path: string,
  text: string,
  maxBytes: number,
  ifMatch?: string,
): Promise<FileWritten | FileError> {
  const gate = await regularFile(path);
  if (!gate.ok) return gate;
  // Resolve the symlink FIRST. A rename replaces the NAME it lands on, so
  // renaming over a link deletes the link and leaves a regular file in its place
  // — one save would silently detach a dotfile from the repo it is linked out of.
  // Editing a link must edit its target.
  let target = path;
  try {
    target = await realpath(path);
  } catch {
    /* unresolvable: fall back to the literal path, which regularFile already stat'd */
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > maxBytes) return err(413, `body is ${bytes} bytes; the limit is ${maxBytes}`);
  try {
    await access(target, constants.W_OK);
  } catch {
    return err(403, 'file is not writable');
  }
  // A folder its owner may write into and pass through but not read (0300) cannot be opened for a
  // descriptor; a save there reaches its temp file by its path, as on a host without `/proc`.
  let dir: FileHandle | null = null;
  try {
    dir = await open(dirname(target), constants.O_RDONLY | constants.O_DIRECTORY);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code !== 'EACCES' && code !== 'EPERM')
      return err(400, `cannot write: ${String(code ?? e)}`);
  }
  // The temp name is this request's alone: random, and created exclusively (`wx`). A name made from
  // the pid and the body's length was shared by two equal-length saves in one folder (two editors
  // flushed together when the window hides), so one rename carried the other's bytes onto its file.
  // Only a file this request created is ever removed: an `EEXIST` means the name was someone else's.
  const tmp = inDirectory(dir, dirname(target), `.palmux-save-${randomBytes(8).toString('hex')}.tmp`);
  let handle: FileHandle | undefined;
  let created = false;
  let renamed = false;
  // A refusal found right before the rename: the temp file goes, the answer is this.
  const refuse = async (refusal: FileError): Promise<FileError> => {
    await handle?.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    return refusal;
  };
  try {
    handle = await open(tmp, 'wx', 0o600);
    created = true;
    await handle.writeFile(text, 'utf8');
    await fileRwHooks.beforeReplace?.(tmp);
    const now = await realpath(path).catch(() => null);
    const st = now === target ? await stat(target, { bigint: true }).catch(() => null) : null;
    if (st === null || !st.isFile()) {
      // The path names another file than the one this save would replace, or nothing a save may
      // replace.
      const found = st ?? (await stat(path, { bigint: true }).catch(() => null));
      return await refuse({
        ok: false,
        status: 412,
        message: 'file changed on disk',
        ...(found === null ? {} : { etag: etagOf(found) }),
      });
    }
    const current = etagOf(st);
    if (ifMatch !== undefined && !etagMatches(ifMatch, current, 'strong')) {
      return await refuse({ ok: false, status: 412, message: 'file changed on disk', etag: current });
    }
    // Accepted: the saved file takes the mode the target has now, and is private until this line.
    await handle.chmod(Number(st.mode) & 0o777);
    await rename(tmp, target);
    renamed = true;
    // The handle is the saved file now. Nothing touches it after this stat, so this is the version
    // the next read sees.
    const etag = etagOf(await handle.stat({ bigint: true }));
    await handle.close();
    handle = undefined;
    return { ok: true, path, size: bytes, etag };
  } catch (e) {
    await handle?.close().catch(() => {});
    if (created && !renamed) await unlink(tmp).catch(() => {});
    return err(400, `cannot write: ${String((e as { code?: string }).code ?? e)}`);
  } finally {
    await dir?.close().catch(() => {});
  }
}

/**
 * `name` inside the directory `dir` holds, wherever it is by now; by its path where `/proc` is missing
 * or the directory could not be opened (`null`).
 */
const inDirectory = (dir: FileHandle | null, dirPath: string, name: string): string =>
  dir !== null && existsSync(walkHooks.procFdDir) ? procPath(dir, name) : join(dirPath, name);
