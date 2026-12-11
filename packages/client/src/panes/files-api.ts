// ── The directory listing, as one client call ─────────────────────────────────
//
// `GET /files/list` is asked from two places: the Explorer's tree and the file header's
// breadcrumbs. They share THIS fetch and nothing else, so a change to the request or to how a
// failure is read lands in both. What each does with the answer stays its own: the tree files it
// under the path the server reports and refuses a request answered under another one, and the
// breadcrumb accepts only a listing of exactly the folder it asked for.

import { normalizePin } from './explorer-pins';

/** One entry of a listing — the client-side shape of the route's contract. */
export interface FileEntry {
  name: string;
  dir: boolean;
  size: number;
  mtime: number;
  symlink: boolean;
}

export interface DirListing {
  /** The directory the server listed, `path.resolve`d: the one name it files a listing under. */
  path: string;
  parent: string | null;
  entries: FileEntry[];
}

/**
 * List a directory. `null` is the one request with no `dir`, which the server answers with its
 * HOME (the client cannot know it). A string is canonicalised with `normalizePin`, the identity
 * the server names every listing by, so `/work/./notes` asks for `/work/notes`; one that is not
 * absolute is refused here and never reaches the HOME request, which an empty `dir` must not be
 * taken for. Rejects with the server's own message, else `HTTP <status>`.
 */
export async function fetchDirListing(dir: string | null): Promise<DirListing> {
  let url = '/files/list';
  if (dir !== null) {
    const canonical = normalizePin(dir);
    if (canonical === '') throw new Error('dir must be absolute');
    url = `/files/list?dir=${encodeURIComponent(canonical)}`;
  }
  const res = await fetch(url);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as DirListing;
}
