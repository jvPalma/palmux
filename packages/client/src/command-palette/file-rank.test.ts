import { describe, expect, it } from 'vitest';
import { fuzzyMatch } from './CommandPalette';
import { indexFiles, rankFiles } from './file-rank';

const rank = (files: string[], query: string, limit = 50): string[] =>
  rankFiles(indexFiles(files), query, limit);

describe('rankFiles', () => {
  it('finds a file from letters of its name', () => {
    const files = [
      'docs/kiosk/build-index.md',
      'src/App.tsx',
      'src/keybindings/keybindings.test.ts',
      'src/keybindings/keybindings.ts',
    ];
    expect(rank(files, 'kbind')[0]).toBe('src/keybindings/keybindings.ts');
  });

  it('keeps exactly the paths fuzzyMatch keeps, whatever the case', () => {
    const files = ['src/App.tsx', 'README.md', 'src/panes/FilePane.tsx', 'a/b/c.ts', 'Makefile'];
    for (const query of ['a', 'AP', 'fp', 'src/', 'pane', 'mk', 'zz', 's.x', ' ']) {
      expect(rank(files, query).toSorted(), query).toEqual(
        files.filter((file) => fuzzyMatch(query, file)).toSorted(),
      );
    }
  });

  it('puts a match in the file name over the same match in a folder', () => {
    expect(rank(['review/index.ts', 'src/deep/er/review.ts'], 'review')).toEqual([
      'src/deep/er/review.ts',
      'review/index.ts',
    ]);
  });

  it('puts a whole word over scattered letters, and the start of the name over its middle', () => {
    expect(rank(['src/p-a-n-e.ts', 'src/FilePane.tsx', 'src/pane-grid.ts'], 'pane')).toEqual([
      'src/pane-grid.ts',
      'src/FilePane.tsx',
      'src/p-a-n-e.ts',
    ]);
  });

  it('puts tighter letters over looser ones, then the shorter path', () => {
    expect(rank(['x/dock-panel-helpers.ts', 'x/drop.ts', 'x/y/drop.ts'], 'drp')).toEqual([
      'x/drop.ts',
      'x/y/drop.ts',
    ]);
  });

  it('matches across folders when the query names one', () => {
    expect(rank(['src/ui/icons.tsx', 'src/mobile/key-icons.tsx'], 'ui/ic')[0]).toBe(
      'src/ui/icons.tsx',
    );
  });

  it('keeps the listing’s order between equals, and for an empty query', () => {
    const files = ['b/one.ts', 'a/one.ts', 'c/one.ts'];
    expect(rank(files, 'one')).toEqual(files);
    expect(rank(files, '')).toEqual(files);
  });

  it('answers the best `limit`, not the first ones it meets', () => {
    const files = [
      ...Array.from({ length: 200 }, (_, i) => `lib/x${i}/target-old.ts`),
      'target.ts',
    ];
    const top = rank(files, 'target', 50);
    expect(top).toHaveLength(50);
    expect(top[0]).toBe('target.ts');
    expect(rank(files, '', 50)).toEqual(files.slice(0, 50));
  });

  // git names an untracked nested repository as one entry with a trailing slash.
  it('leaves out an entry that names a folder', () => {
    expect(rank(['vendor/inner/', 'vendor/inner.ts'], 'inner')).toEqual(['vendor/inner.ts']);
    expect(rank(['vendor/inner/', 'vendor/inner.ts'], '')).toEqual(['vendor/inner.ts']);
  });
});

// Ranking runs on every keystroke, on the thread that draws the terminals: it has to fit inside a
// frame. The best of several runs is what the code costs; a slower one is what else the machine did.
describe('at 20,000 paths', () => {
  const FRAME_MS = 16;
  const words = ['session', 'keybindings', 'review', 'settings', 'terminal', 'markdown', 'panes'];
  const files = Array.from({ length: 20_000 }, (_, i) => {
    const word = (n: number) => words[(i * n + (i >> 3)) % words.length];
    return `packages/${word(1)}/src/${word(3)}/${word(5)}-${i}/${word(2)}-panel-${i}.test.tsx`;
  });
  const index = indexFiles(files);

  it.each([
    ['one letter that nearly every path has', 's'],
    ['a word', 'keybind'],
    ['scattered letters', 'kbndpnl'],
    ['a long path', 'packages/session/src/review'],
    ['letters no path has in order', 'xpanelz'],
  ])('ranks %s within a frame', (_, query) => {
    let best = Infinity;
    for (let run = 0; run < 8; run += 1) {
      const start = performance.now();
      rankFiles(index, query, 50);
      best = Math.min(best, performance.now() - start);
    }
    expect(best).toBeLessThan(FRAME_MS);
  });
});
