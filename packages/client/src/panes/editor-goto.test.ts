import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasGoto, onGoto, requestGoto, resetEditorGoto, takeGoto } from './editor-goto';

afterEach(() => resetEditorGoto());

describe('editor-goto', () => {
  // A window shows a file's existing tab when it is opened under another spelling, so the editor
  // that takes the position names the file by its tab's url, not by the path the CLI was given.
  it('hands a position to the editor of the same file under another spelling', () => {
    const heard = vi.fn();
    const stop = onGoto('/work/./notes.md', heard);
    requestGoto('/work/notes.md', { line: 12 });
    expect(heard).toHaveBeenCalledTimes(1);
    expect(hasGoto('/work//notes.md')).toBe(true);
    expect(takeGoto('/work/./notes.md')).toEqual({ line: 12 });
    expect(takeGoto('/work/notes.md')).toBeUndefined();
    stop();
  });

  // Through a symlink `link/..` is not the folder `link` sits in, so the two can be two files.
  it('keeps a path with .. apart from the path it would collapse to', () => {
    const heard = vi.fn();
    const stop = onGoto('/work/notes.md', heard);
    requestGoto('/work/link/../notes.md', { line: 3 });
    expect(heard).not.toHaveBeenCalled();
    expect(takeGoto('/work/notes.md')).toBeUndefined();
    expect(takeGoto('/work/./link/../notes.md')).toEqual({ line: 3 });
    stop();
  });

  it('keeps two files whose names differ only by a trailing space apart', () => {
    requestGoto('/work/report ', { line: 1 });
    expect(takeGoto('/work/report')).toBeUndefined();
    expect(takeGoto('/work/report ')).toEqual({ line: 1 });
  });
});
