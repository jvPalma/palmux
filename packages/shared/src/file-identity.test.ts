import { describe, expect, it } from 'vitest';
import { fileIdentity } from './file-identity';

describe('fileIdentity', () => {
  it('collapses doubled slashes, dot segments and a trailing slash', () => {
    expect(fileIdentity('/work/./notes.md')).toBe('/work/notes.md');
    expect(fileIdentity('//work//notes.md')).toBe('/work/notes.md');
    expect(fileIdentity('/work/notes.md/')).toBe('/work/notes.md');
    expect(fileIdentity('/')).toBe('/');
  });

  // `/work/link/..` is `/work` only when `link` is not a symlink. Through one to `/srv/project/sub`
  // it is `/srv/project`, so the two spellings can name two different files.
  it('keeps a .. segment, which a symlink before it can send anywhere', () => {
    expect(fileIdentity('/work/link/../notes.md')).toBe('/work/link/../notes.md');
    expect(fileIdentity('/work/./link//../notes.md')).toBe('/work/link/../notes.md');
    expect(fileIdentity('/work/link/../notes.md')).not.toBe(fileIdentity('/work/notes.md'));
  });

  it('keeps whitespace, which is part of a name', () => {
    expect(fileIdentity('/work/report /x.md')).toBe('/work/report /x.md');
    expect(fileIdentity('/work/report /x.md')).not.toBe(fileIdentity('/work/report/x.md'));
  });

  it('names nothing for a path that is not absolute', () => {
    for (const path of ['', 'notes.md', ' /work/notes.md', './notes.md']) {
      expect(fileIdentity(path), JSON.stringify(path)).toBe('');
    }
  });

  it('is idempotent', () => {
    for (const path of ['/a/./b', '/a/../b/', '//a//b/.', '/a /. /b', '/../a']) {
      expect(fileIdentity(fileIdentity(path))).toBe(fileIdentity(path));
    }
  });
});
