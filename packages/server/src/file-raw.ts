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
// the old size over the new bytes. The size comes from `fstat` on the handle and
// the stream is cut at it, so the length always matches what was opened.

import { constants } from 'node:fs';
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
}

const err = (status: number, message: string): FileError => ({ ok: false, status, message });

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
    const st = await handle.stat();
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
    return { ok: true, handle, size: st.size };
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
 */
export async function sendOpened(
  req: FastifyRequest,
  reply: FastifyReply,
  opened: OpenedFile,
  headers: Record<string, string>,
  ranges: boolean,
): Promise<FastifyReply> {
  const { handle, size } = opened;
  const range = ranges ? parseRange(req.headers.range, size) : null;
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
  } else {
    // The full length on a 200: pdf.js only issues range requests when it knows the size.
    reply.header('content-length', String(size));
  }
  if (req.method === 'HEAD' || size === 0) {
    await handle.close();
    return reply.send();
  }
  const start = range?.start ?? 0;
  const end = range?.end ?? size - 1;
  return reply.send(handle.createReadStream({ start, end, autoClose: true }));
}
