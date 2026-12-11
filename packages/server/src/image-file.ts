// ── Serving an image to a file tab ───────────────────────────────────────────
//
// A file tab whose url is an image renders an <img>; this is what the img asks
// for. Trust model is /download's and /file's, stated there: absolute paths
// are the point, the session cookie is the boundary. On top of /file's regular-
// file gate sits the extension allowlist from shared — a text file served as an
// image is the exact garbage the viewer exists to avoid, and the two sides must
// agree on what an image IS, which is why the list lives in shared.
//
// The file is opened once and its bytes come from the handle the gate checked
// (`openRegular`, see file-raw.ts): checked by name and opened again to stream, a
// FIFO swapped in between held the request waiting for a writer.

import { imageContentType } from '@palmux/shared';
import { openRegular, type OpenedFile } from './file-raw';
import type { FileError } from './file-rw';

/**
 * Gate an absolute path for /file-image: must name an image, exist, and be a regular file. The
 * caller owns the handle until it hands it to `sendOpened`.
 */
export async function openImage(
  path: string,
): Promise<(OpenedFile & { contentType: string }) | FileError> {
  const contentType = imageContentType(path);
  if (!contentType) return { ok: false, status: 400, message: 'not an image file' };
  const opened = await openRegular(path);
  return opened.ok ? { ...opened, contentType } : opened;
}
