// Ranks a project's paths against what was typed in Quick Open.
//
// It runs on every keystroke, over up to tens of thousands of paths, on the thread that draws the
// terminals. So the lowercase copy and the place of each file's name are worked out once per
// listing, a path costs a few `indexOf` calls, and only the best few are kept in order.

export interface FileIndex {
  paths: readonly string[];
  /** `paths`, lowercased. */
  lower: readonly string[];
  /** Where each path's file name starts. */
  nameAt: readonly number[];
}

export function indexFiles(files: readonly string[]): FileIndex {
  // git names an untracked nested repository as one entry with a trailing slash: a folder.
  const paths = files.filter((file) => !file.endsWith('/'));
  const lower = paths.map((path) => path.toLowerCase());
  return { paths, lower, nameAt: lower.map((path) => path.lastIndexOf('/') + 1) };
}

/** How many characters lie between the first and last letter matched in order from `from`, beyond
 *  the query's own, or -1 when they are not all there. The rule is `fuzzyMatch`'s. */
function looseness(query: string, text: string, from: number): number {
  let first = -1;
  let at = from - 1;
  for (let i = 0; i < query.length; i += 1) {
    at = text.indexOf(query.charAt(i), at + 1);
    if (at === -1) return -1;
    if (i === 0) first = at;
  }
  return at - first + 1 - query.length;
}

// Every part of a score stays under its own step, so the parts compare in this order: what kind of
// match it is, how good a one of its kind, how short the path.
const DETAIL_STEPS = 4096;
const LENGTH_STEPS = 8192;

/** Lower is better; -1 is no match. */
function scoreOf(query: string, path: string, nameAt: number): number {
  let kind = 0;
  const inName = path.indexOf(query, nameAt);
  let detail = inName === -1 ? -1 : inName - nameAt;
  if (detail === -1) {
    kind = 1;
    detail = looseness(query, path, nameAt);
  }
  if (detail === -1) {
    // The whole path, a run of letters before scattered ones: 0 is a run.
    kind = path.includes(query) ? 2 : 3;
    detail = kind === 2 ? 0 : looseness(query, path, 0);
  }
  if (detail === -1) return -1;
  return (
    (kind * DETAIL_STEPS + Math.min(detail, DETAIL_STEPS - 1)) * LENGTH_STEPS +
    Math.min(path.length, LENGTH_STEPS - 1)
  );
}

/** The best `limit` paths for `query`, best first; equals keep the listing's order. */
export function rankFiles(index: FileIndex, query: string, limit: number): string[] {
  if (query === '') return index.paths.slice(0, limit);
  const q = query.toLowerCase();
  const best: { at: number; score: number }[] = [];
  index.lower.forEach((path, at) => {
    const score = scoreOf(q, path, index.nameAt[at] ?? 0);
    if (score === -1) return;
    if (best.length === limit) {
      if (score >= (best[limit - 1]?.score ?? 0)) return;
      best.pop();
    }
    let slot = best.length;
    while (slot > 0 && (best[slot - 1]?.score ?? 0) > score) slot -= 1;
    best.splice(slot, 0, { at, score });
  });
  return best.map(({ at }) => index.paths[at] ?? '');
}
