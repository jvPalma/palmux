// ── Which file an absolute path names, as far as its spelling can tell ──────
//
// Two editor tabs on one file are two buffers, and whichever saves last wins, so an open, a
// `palmux open --wait` and a parked `file:line` all compare paths by this. It may only merge
// spellings that are the same file on EVERY filesystem: `//`, a `.` segment and a trailing slash.
// A `..` segment stays, because the kernel follows a symlink before it: with `link` pointing at
// `/srv/p/sub`, `/work/link/../notes.md` is `/srv/p/notes.md`, and /file opens it that way.
// Collapsed by name (the Explorer's `normalizePin`, which mirrors the server's `path.resolve`), it
// was taken for `/work/notes.md` and that tab's editor was shown, and saved, in its place.
// Whitespace is part of a name and is kept. Not absolute: `''`, which names nothing.

export function fileIdentity(path: string): string {
  if (!path.startsWith('/')) return '';
  return `/${path
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/')}`;
}
