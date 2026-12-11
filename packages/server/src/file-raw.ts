// ── Serving one file's bytes: the viewers and the literal download ──────────────
//
// `GET /file-raw` streams a file a browser can show (pdf, image, audio, video; the
// list is shared, see image-file.ts) with Range support, and `GET /file-download`
// streams any one regular file as an attachment, with no glob. Trust model is
// /file's and /download's, stated there: absolute paths are the point and the
// session cookie is the boundary.
//
// Both open the file ONCE per request and answer from that handle. A path checked
// by name and opened again to stream lets an atomic replace (an editor saving, a
// build rewriting a PDF) land between the two, and the response would then carry
// the old size over the new bytes. A viewer's size comes from `fstat` on the handle
// and the stream is cut at it, so the length always matches what was opened. A
// download takes no ranges, so it promises no length and reads the handle to its end:
// a size is only a guess on procfs and sysfs, and a promised one left the client
// waiting for bytes that never came, or cut a file longer than it said.

import { constants, type BigIntStats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { viewableContentType } from '@palmux/shared';
import type { FileError } from './file-rw';
import { parseRange } from './transcripts';

export interface OpenedFile {
  ok: true;
  handle: FileHandle;
  size: number;
  /** The version of the file this handle holds (`etagOf`), taken from its own `fstat`. */
  etag: string;
}

const err = (status: number, message: string): FileError => ({ ok: false, status, message });

/**
 * A file's version, as a strong ETag: its inode, size, modification time and change time, the times in
 * nanoseconds. The change time is what makes it exact: a tool can rewrite a file in place at the same
 * length and put its modification time back (`utimes`), but no program can set the change time, and
 * any write moves it. A rename moves it too, so `writeTextFile` takes its answer from the saved
 * file AFTER the rename.
 */
export const etagOf = (st: BigIntStats): string =>
  `"${[st.ino, st.size, st.mtimeNs, st.ctimeNs].map((n) => n.toString(36)).join('-')}"`;

/** What an opaque tag may hold between its quotes (RFC 9110 §8.8.3 `etagc`): no space, tab, quote or control. */
const OPAQUE_TAG = /^[\x21\x23-\x7e\x80-\xff]*$/;

/**
 * The entity tags of a validator list (RFC 9110 §8.8.3): each `"…"`, with `W/` before a weak one, and a
 * comma inside quotes is part of the tag. `null` for anything that is not such a list, a member holding
 * a character no opaque tag can included.
 */
const parseTags = (header: string): { weak: boolean; tag: string }[] | null => {
  const tags: { weak: boolean; tag: string }[] = [];
  const space = (c: string | undefined) => c === ' ' || c === '\t';
  let i = 0;
  for (;;) {
    while (space(header[i]) || header[i] === ',') i += 1;
    if (i >= header.length) return tags;
    const weak = header.startsWith('W/', i);
    if (weak) i += 2;
    if (header[i] !== '"') return null;
    const end = header.indexOf('"', i + 1);
    if (end === -1 || !OPAQUE_TAG.test(header.slice(i + 1, end))) return null;
    tags.push({ weak, tag: header.slice(i, end + 1) });
    i = end + 1;
    while (space(header[i])) i += 1;
    if (i < header.length && header[i] !== ',') return null;
  }
};

/**
 * Whether an `If-None-Match` or `If-Match` value names `etag`. `*` counts only as the whole value.
 * `If-None-Match` is compared WEAKLY, so a `W/` tag (a compressing proxy weakens a strong one on its
 * way out) still answers a 304; `If-Match` STRONGLY, so a weak tag never authorises a write
 * (RFC 9110 §8.8.3.2). Anything malformed matches nothing.
 */
export const etagMatches = (
  header: string | undefined,
  etag: string,
  comparison: 'strong' | 'weak',
): boolean => {
  if (header === undefined) return false;
  if (header.trim() === '*') return true;
  const tags = parseTags(header);
  return tags?.some((t) => t.tag === etag && (comparison === 'weak' || !t.weak)) ?? false;
};

/** Test seam: runs between the open and the first byte, where a replace would land. */
export const fileRawHooks: { afterOpen?: (path: string) => Promise<void> } = {};

/**
 * Open an absolute path once and check, on that handle, that it is a regular file.
 * The caller owns the handle until it hands it to `sendOpened`.
 */
export async function openRegular(path: string): Promise<OpenedFile | FileError> {
  if (!path) return err(400, 'path is required');
  if (!isAbsolute(path)) return err(400, 'path must be absolute');
  let handle: FileHandle;
  try {
    // O_NONBLOCK: a FIFO named x.mp4 that the Explorer lists must answer at once and not wait
    // for a writer. Symlinks are followed, as /file-image always did.
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return err(404, 'not found');
    if (code === 'EACCES' || code === 'EPERM') return err(403, 'permission denied');
    return err(400, `cannot open: ${String(code ?? e)}`);
  }
  try {
    const st = await handle.stat({ bigint: true });
    // Sockets, devices and fifos: nothing here to show or to save.
    if (st.isDirectory()) {
      await handle.close();
      return err(400, 'path is a directory');
    }
    if (!st.isFile()) {
      await handle.close();
      return err(400, 'not a regular file');
    }
    await fileRawHooks.afterOpen?.(path);
    return { ok: true, handle, size: Number(st.size), etag: etagOf(st) };
  } catch (e) {
    await handle.close().catch(() => {});
    return err(400, `cannot read: ${String((e as NodeJS.ErrnoException).code ?? e)}`);
  }
}

/** Gate an absolute path for /file-raw: a viewable name first, then the regular-file gate. */
export async function openViewable(
  path: string,
): Promise<(OpenedFile & { contentType: string }) | FileError> {
  const contentType = viewableContentType(path);
  if (!contentType) return err(400, 'not a viewable file');
  const opened = await openRegular(path);
  return opened.ok ? { ...opened, contentType } : opened;
}

/**
 * Answer a request from an opened file, and close the handle on every path out.
 *
 * Fastify is not trusted to close a stream payload for us on HEAD, on a 416 or when the
 * client goes away, so each of those is handled here: the first two close the handle before
 * answering, and the stream itself is auto-closing (its end, an error and a destroy, which
 * Fastify issues when the socket closes, all release the handle).
 *
 * A size of 0 is not proof of an empty file: procfs and sysfs report 0 for files with contents
 * (`/proc/self/cmdline`). So a full answer for one promises no length and reads the handle to its
 * end; a file that really is empty ends at once. A range on it is still a 416, as nothing in it
 * can be addressed by an offset the size does not cover.
 */
export async function sendOpened(
  req: FastifyRequest,
  reply: FastifyReply,
  opened: OpenedFile,
  headers: Record<string, string>,
  ranges: boolean,
): Promise<FastifyReply> {
  const { handle, size, etag } = opened;
  // The version and the cache rule go out with every answer, a 304 and a 416 included.
  reply.header('etag', etag);
  const cacheControl = headers['cache-control'];
  if (cacheControl !== undefined) reply.header('cache-control', cacheControl);
  // A viewer asks whether the file it shows changed. The precondition comes before the range
  // (RFC 9110 §13.2.2): bytes of the version the client already holds are not worth sending.
  if (etagMatches(req.headers['if-none-match'], etag, 'weak')) {
    await handle.close();
    return reply.code(304).send();
  }
  // A range of another version than the one the client is resuming would splice two files together:
  // with `If-Range` (RFC 9110 §13.1.5) the range stands only while it names this version, compared
  // strongly (one tag, so a `W/` one or a date never matches: no Last-Modified is sent), and otherwise
  // the answer is the whole file.
  const ifRange = req.headers['if-range'];
  const rangeHeader =
    ifRange === undefined || (typeof ifRange === 'string' && ifRange.trim() === etag)
      ? req.headers.range
      : undefined;
  const range = ranges ? parseRange(rangeHeader, size) : null;
  if (range === 'unsatisfiable') {
    await handle.close();
    return reply
      .code(416)
      .header('content-range', `bytes */${size}`)
      .send({ error: 'range not satisfiable' });
  }
  for (const [name, value] of Object.entries(headers)) reply.header(name, value);
  if (ranges) reply.header('accept-ranges', 'bytes');
  if (range) {
    reply
      .code(206)
      .header('content-range', `bytes ${range.start}-${range.end}/${size}`)
      .header('content-length', String(range.end - range.start + 1));
  } else if (ranges && size > 0) {
    // The full length on a 200: pdf.js only issues range requests when it knows the size.
    reply.header('content-length', String(size));
  }
  if (req.method === 'HEAD') {
    await handle.close();
    return reply.send();
  }
  if (!range && (!ranges || size === 0)) {
    return reply.send(handle.createReadStream({ autoClose: true }));
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? size - 1;
  return reply.send(handle.createReadStream({ start, end, autoClose: true }));
}
