// ── Server-file download ──────────────────────────────────────────────────────
//
// Client side of GET /download?path=…: fetch (so HTTP errors surface as a toast
// instead of a downloaded error page), then hand the blob to the browser's
// download flow via a temporary anchor. A glob or directory arrives as a ZIP —
// the server decides; we just honor its Content-Disposition filename.

/** Extract the filename from a Content-Disposition header (RFC 6266-lite). */
export function filenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      /* malformed encoding — fall through */
    }
  }
  const plain = /filename="([^"]+)"/i.exec(header);
  return plain?.[1] ?? fallback;
}

/** A plausible default name when the server sent no disposition. */
export function fallbackName(pattern: string): string {
  const last = pattern.split('/').filter(Boolean).pop() ?? 'download';
  return /[*?[\]{}]/.test(last) ? 'files.zip' : last;
}

/**
 * Download an absolute path or glob from the server. Resolves to null on
 * success, or a short user-facing error message.
 */
export async function downloadFromServer(pattern: string): Promise<string | null> {
  let res: Response;
  try {
    res = await fetch(`/download?path=${encodeURIComponent(pattern)}`);
  } catch {
    return 'Download failed — server unreachable';
  }
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 120);
    return body || `Download failed (${res.status})`;
  }
  await saveResponse(
    res,
    filenameFromDisposition(res.headers.get('content-disposition'), fallbackName(pattern)),
  );
  return null;
}

/** Hand a response body to the browser's download flow under `name`. */
async function saveResponse(res: Response, name: string): Promise<void> {
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Let the click's navigation grab the blob before the URL is torn down.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Download ONE file by its literal absolute path, from `GET /file-download`. `/download` reads its
 * path as a glob, so `report[1].zip` fetched `report1.zip`; this route never does.
 *
 * A server without the route answers the path with the app shell (200, text/html), and saving
 * that as "the file" would be silent corruption. So the response is saved only when it carries
 * `x-palmux-literal`; the `ready` capability decides what the pane offers, this decides what is
 * written. Resolves to null on success, or a short user-facing error message.
 */
export async function downloadLiteral(path: string): Promise<string | null> {
  let res: Response;
  try {
    res = await fetch(`/file-download?path=${encodeURIComponent(path)}`);
  } catch {
    return 'Download failed — server unreachable';
  }
  if (!res.ok) {
    // The route's own refusals are JSON `{ error }`.
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    return typeof body?.error === 'string'
      ? `Download failed — ${body.error}`
      : `Download failed (${res.status})`;
  }
  // Unmarked, the answer is not the route's: an app shell, or something between the two rewrote
  // it. A restart is advised only from the missing `fileViewers` capability, which the pane reads
  // before it offers this at all.
  if (res.headers.get('x-palmux-literal') !== '1') {
    void res.body?.cancel().catch(() => {});
    return "Download failed — the server's answer could not be verified";
  }
  // Saved under the name of the file asked for, as it is (fallbackName would read `report[1].zip`
  // as a glob): the marker vouches for the bytes, not for a name the answer suggests.
  try {
    await saveResponse(res, path.split('/').filter(Boolean).pop() ?? 'download');
  } catch {
    // The headers arrived and the body did not (the server died mid-file, the link dropped). The
    // blob is never made, so nothing partial is saved.
    return 'Download failed — the transfer was interrupted';
  }
  return null;
}
