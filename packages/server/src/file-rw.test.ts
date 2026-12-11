import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  unlinkSync,
  utimesSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { appendFileSync, renameSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { etagMatches, fileRawHooks } from './file-raw';
import { fileRwHooks, readTextFile, writeTextFile } from './file-rw';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'palmux-filerw-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const CAP = 1024 * 1024;

describe('readTextFile', () => {
  it('reads a regular file', async () => {
    const d = tmp();
    const f = join(d, 'a.md');
    writeFileSync(f, '# hi\n');
    const r = await readTextFile(f, CAP);
    expect(r).toMatchObject({ ok: true, text: '# hi\n', size: 5 });
  });

  it('rejects a relative path, a missing file and a directory, each distinctly', async () => {
    const d = tmp();
    expect(await readTextFile('rel/a.md', CAP)).toMatchObject({ ok: false, status: 400 });
    expect(await readTextFile(join(d, 'nope'), CAP)).toMatchObject({ ok: false, status: 404 });
    expect(await readTextFile(d, CAP)).toMatchObject({ ok: false, status: 400 });
  });

  it('refuses a file past the cap rather than loading it', async () => {
    const d = tmp();
    const f = join(d, 'big.txt');
    writeFileSync(f, 'x'.repeat(50));
    const r = await readTextFile(f, 10);
    expect(r).toMatchObject({ ok: false, status: 413 });
  });

  it('answers 415 binary file for a NUL in the first bytes', async () => {
    const f = join(tmp(), 'a.bin');
    writeFileSync(f, Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0, 1, 2]), Buffer.from('rest')]));
    expect(await readTextFile(f, CAP)).toEqual({ ok: false, status: 415, message: 'binary file' });
  });

  it('answers 415 not valid UTF-8 for a bad byte past the first 8000, where no NUL probe reaches', async () => {
    const f = join(tmp(), 'late.txt');
    writeFileSync(f, Buffer.concat([Buffer.from('a'.repeat(9000)), Buffer.from([0xff, 0xfe]), Buffer.from('tail')]));
    expect(await readTextFile(f, CAP)).toEqual({ ok: false, status: 415, message: 'not valid UTF-8 text' });
  });

  it('reads valid multibyte text, and keeps a leading BOM in the text as readFile did', async () => {
    const text = 'ação — 日本語 😀\n';
    const plain = join(tmp(), 'u.txt');
    writeFileSync(plain, text);
    expect(await readTextFile(plain, CAP)).toMatchObject({ ok: true, text, size: Buffer.byteLength(text) });
    // A save writes this text back, so a BOM that was dropped here would be stripped from the file.
    const bom = join(tmp(), 'bom.txt');
    const body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]);
    writeFileSync(bom, body);
    const r = await readTextFile(bom, CAP);
    expect(r).toMatchObject({ ok: true, text: `\uFEFF${text}`, size: body.length });
  });

  // The cap is a resource limit, so it holds on what is READ, not on a size looked up before: a file
  // that grows after it was checked is read only as far as the cap, never whole.
  it('reads no further than the cap when the file grows after it was opened', async () => {
    const f = join(tmp(), 'grows.txt');
    writeFileSync(f, 'small');
    const probe = await open(f);
    const read = vi.spyOn(Object.getPrototypeOf(probe) as { read: () => unknown }, 'read');
    await probe.close();
    fileRawHooks.afterOpen = async () => {
      appendFileSync(f, Buffer.alloc(8 * 1024 * 1024, 0x61));
    };
    try {
      const r = await readTextFile(f, 1024 * 1024);
      expect(r).toMatchObject({ ok: false, status: 413 });
      let total = 0;
      for (const result of read.mock.results) {
        total += ((await result.value) as { bytesRead: number }).bytesRead;
      }
      // One byte past the cap is all it takes to know the file is over it.
      expect(total).toBe(1024 * 1024 + 1);
    } finally {
      delete fileRawHooks.afterOpen;
      read.mockRestore();
    }
  });

  it('reads the file it opened when the name is replaced before the read', async () => {
    const d = tmp();
    const f = join(d, 'notes.txt');
    writeFileSync(f, 'the original');
    const fifo = join(d, 'pipe');
    execFileSync('mkfifo', [fifo]);
    const reached = vi.fn();
    // Read by name, the replacement would be a FIFO with no writer, and the read would wait for ever.
    fileRawHooks.afterOpen = async () => {
      reached();
      renameSync(fifo, f);
    };
    try {
      expect(await readTextFile(f, CAP)).toMatchObject({ ok: true, text: 'the original' });
      expect(reached).toHaveBeenCalledTimes(1);
    } finally {
      delete fileRawHooks.afterOpen;
    }
  });

  it('answers a FIFO at once instead of waiting for a writer', async () => {
    const f = join(tmp(), 'pipe.txt');
    execFileSync('mkfifo', [f]);
    const started = Date.now();
    expect(await readTextFile(f, CAP)).toEqual({
      ok: false,
      status: 400,
      message: 'not a regular file',
    });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('reads a file that reports no size and still has contents, as procfs does', async () => {
    const r = await readTextFile('/proc/self/status', CAP);
    expect(r).toMatchObject({ ok: true });
    expect((r as { text: string }).text).toContain('Pid:');
  });

  it('reads an empty file as empty text', async () => {
    const f = join(tmp(), 'empty.txt');
    writeFileSync(f, '');
    expect(await readTextFile(f, CAP)).toMatchObject({ ok: true, text: '', size: 0 });
  });
});

describe('writeTextFile', () => {
  it('overwrites an existing file and reports the new size', async () => {
    const d = tmp();
    const f = join(d, 'a.txt');
    writeFileSync(f, 'old');
    expect(await writeTextFile(f, 'new content', CAP)).toMatchObject({ ok: true, size: 11 });
    expect((await readTextFile(f, CAP)) as { text: string }).toMatchObject({ text: 'new content' });
  });

  // The refusal that matters most: Edit saves over what the tree showed you and
  // nothing else. A typo in a path must not quietly conjure a new file somewhere.
  it('never CREATES a file', async () => {
    const d = tmp();
    expect(await writeTextFile(join(d, 'new.txt'), 'x', CAP)).toMatchObject({
      ok: false,
      status: 404,
    });
  });

  it('never creates a parent directory', async () => {
    const d = tmp();
    expect(await writeTextFile(join(d, 'deep', 'a.txt'), 'x', CAP)).toMatchObject({ ok: false });
  });

  it('refuses anything that is not a regular file', async () => {
    const d = tmp();
    mkdirSync(join(d, 'sub'));
    expect(await writeTextFile(join(d, 'sub'), 'x', CAP)).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it('preserves the original mode', async () => {
    const d = tmp();
    const f = join(d, 'x.sh');
    writeFileSync(f, 'old');
    chmodSync(f, 0o750);
    await writeTextFile(f, 'new', CAP);
    expect(statSync(f).mode & 0o777).toBe(0o750);
  });

  // The temp file goes in the TARGET's directory. Renaming across a filesystem
  // fails with EXDEV, so writing to the system temp dir would break for any file
  // on a different mount — which on a normal host means everything under /home.
  it('leaves no temp file behind on success', async () => {
    const d = tmp();
    const f = join(d, 'a.txt');
    writeFileSync(f, 'old');
    await writeTextFile(f, 'new', CAP);
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(d).filter((n) => n.includes('palmux-save'))).toEqual([]);
  });

  // Two dirty editors in one folder are flushed together when the window hides. A temp name made from
  // the pid and the body's length was the SAME for two equal-length saves, so one request renamed the
  // other's bytes onto its own file and the second rename found nothing.
  it('keeps two overlapping saves of equal length to two files in one folder apart', async () => {
    const d = tmp();
    const a = join(d, 'a.txt');
    const b = join(d, 'b.txt');
    for (let round = 0; round < 20; round += 1) {
      writeFileSync(a, 'old a');
      writeFileSync(b, 'old b');
      const textA = `round ${round} AAAA`;
      const textB = `round ${round} BBBB`;
      const [wroteA, wroteB] = await Promise.all([
        writeTextFile(a, textA, CAP),
        writeTextFile(b, textB, CAP),
      ]);
      expect(wroteA, `round ${round}`).toMatchObject({ ok: true });
      expect(wroteB, `round ${round}`).toMatchObject({ ok: true });
      expect(readFileSync(a, 'utf8'), `round ${round}`).toBe(textA);
      expect(readFileSync(b, 'utf8'), `round ${round}`).toBe(textB);
    }
    expect(readdirSync(d).sort()).toEqual(['a.txt', 'b.txt']);
  });

  it('refuses a body past the cap without touching the file', async () => {
    const d = tmp();
    const f = join(d, 'a.txt');
    writeFileSync(f, 'old');
    expect(await writeTextFile(f, 'x'.repeat(50), 10)).toMatchObject({ ok: false, status: 413 });
    expect((await readTextFile(f, CAP)) as { text: string }).toMatchObject({ text: 'old' });
  });

  it('follows a symlink to a regular file, because that is what an editor should do', async () => {
    const d = tmp();
    const real = join(d, 'real.txt');
    const link = join(d, 'link.txt');
    writeFileSync(real, 'old');
    symlinkSync(real, link);
    expect(await writeTextFile(link, 'via link', CAP)).toMatchObject({ ok: true });
    expect((await readTextFile(real, CAP)) as { text: string }).toMatchObject({ text: 'via link' });
  });
});

describe('ETags', () => {
  it('readTextFile reports the version of the handle it read, and reads nothing for the same one', async () => {
    const f = join(tmp(), 'a.txt');
    writeFileSync(f, 'one');
    const first = await readTextFile(f, CAP);
    expect(first).toMatchObject({ ok: true, text: 'one', etag: expect.stringMatching(/^"/) });
    const etag = (first as { etag: string }).etag;
    expect(await readTextFile(f, CAP, etag)).toEqual({ ok: true, notModified: true, etag });
    appendFileSync(f, ' more');
    expect(await readTextFile(f, CAP, etag)).toMatchObject({ ok: true, text: 'one more' });
  });

  it('closes the handle on a 304 (an open that is never closed would leak a descriptor per poll)', async () => {
    const f = join(tmp(), 'a.txt');
    writeFileSync(f, 'one');
    const etag = ((await readTextFile(f, CAP)) as { etag: string }).etag;
    const before = readdirSync('/proc/self/fd').length;
    for (let i = 0; i < 50; i++) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time, as a poll does
      await readTextFile(f, CAP, etag);
    }
    expect(readdirSync('/proc/self/fd').length).toBeLessThanOrEqual(before + 2);
  });

  it('writeTextFile answers the version the file has after the rename, which is the one the next read sees', async () => {
    const f = join(tmp(), 'a.txt');
    writeFileSync(f, 'old');
    const saved = await writeTextFile(f, 'brand new', CAP);
    expect(saved.ok).toBe(true);
    const read = await readTextFile(f, CAP);
    expect((saved as { etag: string }).etag).toBe((read as { etag: string }).etag);
  });

  it('holds a save to If-Match: the right version writes, another is a 412 with the current one and writes nothing', async () => {
    const d = tmp();
    const f = join(d, 'a.txt');
    writeFileSync(f, 'old');
    const base = ((await readTextFile(f, CAP)) as { etag: string }).etag;
    writeFileSync(f, 'edited by someone else');
    const refused = await writeTextFile(f, 'stale', CAP, base);
    const current = ((await readTextFile(f, CAP)) as { etag: string }).etag;
    expect(refused).toEqual({
      ok: false,
      status: 412,
      message: 'file changed on disk',
      etag: current,
    });
    expect(readFileSync(f, 'utf8')).toBe('edited by someone else');
    expect(readdirSync(d)).toEqual(['a.txt']);
    expect(await writeTextFile(f, 'fresh', CAP, current)).toMatchObject({ ok: true });
    expect(readFileSync(f, 'utf8')).toBe('fresh');
    // `*` matches any version of a file that exists, and no header is no condition.
    expect(await writeTextFile(f, 'star', CAP, '*')).toMatchObject({ ok: true });
    expect(await writeTextFile(f, 'bare', CAP)).toMatchObject({ ok: true });
  });

  // A sync or restore tool can rewrite a file in place, the same length, and put its old modification
  // time back. Inode, size and mtime are then all unchanged; the change time is not, because no
  // program can set it.
  it('sees an in-place rewrite of the same size whose modification time was put back', async () => {
    const f = join(tmp(), 'a.txt');
    writeFileSync(f, 'aaaa');
    utimesSync(f, 1_700_000_000, 1_700_000_000);
    const before = ((await readTextFile(f, CAP)) as { etag: string }).etag;
    await new Promise((resolve) => setTimeout(resolve, 20));
    writeFileSync(f, 'bbbb');
    utimesSync(f, 1_700_000_000, 1_700_000_000);
    const after = await readTextFile(f, CAP, before);
    expect(after).toMatchObject({ ok: true, text: 'bbbb' });
    expect((after as { etag: string }).etag).not.toBe(before);
    // And a save held to the old version is refused.
    expect(await writeTextFile(f, 'stale', CAP, before)).toMatchObject({ ok: false, status: 412 });
    expect(readFileSync(f, 'utf8')).toBe('bbbb');
  });

  // The change time is in the version, and a rename changes it: the version a save answers must be
  // taken after the rename, or palmux's own save would look like somebody else's edit.
  it('a save is followed by a 304, and a second save held to its version goes through', async () => {
    const f = join(tmp(), 'a.txt');
    writeFileSync(f, 'one');
    const read = ((await readTextFile(f, CAP)) as { etag: string }).etag;
    const first = await writeTextFile(f, 'two', CAP, read);
    expect(first).toMatchObject({ ok: true });
    const etag = (first as { etag: string }).etag;
    expect(await readTextFile(f, CAP, etag)).toEqual({ ok: true, notModified: true, etag });
    expect(await writeTextFile(f, 'three', CAP, etag)).toMatchObject({ ok: true });
    expect(readFileSync(f, 'utf8')).toBe('three');
  });
});

describe('writeTextFile, between the temp file and the rename', () => {
  afterEach(() => {
    delete fileRwHooks.beforeReplace;
  });

  // The link was resolved when the save began. Repointed while the temp file was written, the old
  // target would still be replaced, and a read of the path already shows the other file.
  it("refuses a save whose path now names another file, with that file's version, conditional or not", async () => {
    for (const conditional of [false, true]) {
      const d = tmp();
      const a = join(d, 'a.txt');
      const b = join(d, 'b.txt');
      const link = join(d, 'link.txt');
      writeFileSync(a, 'file a');
      writeFileSync(b, 'file b');
      symlinkSync(a, link);
      const read = ((await readTextFile(link, CAP)) as { etag: string }).etag;
      fileRwHooks.beforeReplace = async () => {
        unlinkSync(link);
        symlinkSync(b, link);
      };
      // oxlint-disable-next-line no-await-in-loop -- one case at a time, each in its own folder
      const res = await writeTextFile(link, 'mine', CAP, conditional ? read : undefined);
      delete fileRwHooks.beforeReplace;
      // oxlint-disable-next-line no-await-in-loop -- as above
      const now = ((await readTextFile(link, CAP)) as { etag: string }).etag;
      expect(res, String(conditional)).toEqual({
        ok: false,
        status: 412,
        message: 'file changed on disk',
        etag: now,
      });
      expect(readFileSync(a, 'utf8')).toBe('file a');
      expect(readFileSync(b, 'utf8')).toBe('file b');
      expect(readdirSync(d).sort()).toEqual(['a.txt', 'b.txt', 'link.txt']);
    }
  });

  // The temp file is the owner's alone while the text is written into it; the target's mode is put on
  // it once the text is in.
  it('writes the text into a temp file only its owner can read, and gives the file its mode back', async () => {
    const d = tmp();
    const f = join(d, 'a.txt');
    writeFileSync(f, 'old');
    chmodSync(f, 0o644);
    const modes: number[] = [];
    fileRwHooks.beforeReplace = async (temp) => {
      modes.push(statSync(temp).mode & 0o777);
    };
    expect(await writeTextFile(f, 'secret', CAP)).toMatchObject({ ok: true });
    expect(modes).toEqual([0o600]);
    expect(statSync(f).mode & 0o777).toBe(0o644);
    expect(readFileSync(f, 'utf8')).toBe('secret');
  });
});

// What is decided right before the rename is decided on one stat of the target, taken after the path
// was resolved again: whether there is still a regular file there to replace, whether it is the version
// the save was held to, and the mode the saved file gets. Until a save is accepted its temp file is its
// owner's alone, and a refused one leaves nothing behind, wherever its folder went.
describe('writeTextFile, the last look before the rename', () => {
  afterEach(() => {
    delete fileRwHooks.beforeReplace;
  });

  // A witness link keeps the temp file's inode after the save removes its name, so its final mode
  // can be read once the answer is in.
  const witness = (d: string) => {
    const at = join(d, 'witness');
    return {
      take: (temp: string) => linkSync(temp, at),
      mode: () => statSync(at).mode & 0o777,
      drop: () => unlinkSync(at),
    };
  };

  it('keeps a refused save private: the temp file never takes the mode the target had at the start', async () => {
    const d = tmp();
    const f = join(d, 'a.txt');
    writeFileSync(f, 'old');
    chmodSync(f, 0o644);
    const read = ((await readTextFile(f, CAP)) as { etag: string }).etag;
    const w = witness(d);
    fileRwHooks.beforeReplace = async (temp) => {
      w.take(temp);
      chmodSync(f, 0o600); // the owner makes it private, which is also a new version
    };
    expect(await writeTextFile(f, 'secret', CAP, read)).toMatchObject({ ok: false, status: 412 });
    expect(w.mode()).toBe(0o600);
    w.drop();
    expect(readdirSync(d)).toEqual(['a.txt']);
    expect(readFileSync(f, 'utf8')).toBe('old');
  });

  it('gives an accepted save the mode the target has at the last look, not the one it had at the start', async () => {
    const d = tmp();
    const f = join(d, 'a.txt');
    writeFileSync(f, 'old');
    chmodSync(f, 0o644);
    fileRwHooks.beforeReplace = async () => {
      chmodSync(f, 0o600);
    };
    expect(await writeTextFile(f, 'secret', CAP)).toMatchObject({ ok: true });
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(readFileSync(f, 'utf8')).toBe('secret');
  });

  it.each([false, true])(
    'never creates a file: one deleted while the text was written stays deleted (If-Match: %s)',
    async (conditional) => {
      const d = tmp();
      const f = join(d, 'a.txt');
      writeFileSync(f, 'old');
      const read = ((await readTextFile(f, CAP)) as { etag: string }).etag;
      fileRwHooks.beforeReplace = async () => unlinkSync(f);
      const res = await writeTextFile(f, 'mine', CAP, conditional ? read : undefined);
      expect(res).toEqual({ ok: false, status: 412, message: 'file changed on disk' });
      expect(readdirSync(d)).toEqual([]);
    },
  );

  it.each([false, true])(
    'removes the temp file from the folder that holds it, after that folder was renamed (If-Match: %s)',
    async (conditional) => {
      const d = tmp();
      mkdirSync(join(d, 'sub'));
      const f = join(d, 'sub', 'a.txt');
      writeFileSync(f, 'old');
      const read = ((await readTextFile(f, CAP)) as { etag: string }).etag;
      fileRwHooks.beforeReplace = async () => renameSync(join(d, 'sub'), join(d, 'moved'));
      const res = await writeTextFile(f, 'mine', CAP, conditional ? read : undefined);
      expect(res).toEqual({ ok: false, status: 412, message: 'file changed on disk' });
      expect(readdirSync(join(d, 'moved'))).toEqual(['a.txt']);
      expect(readFileSync(join(d, 'moved', 'a.txt'), 'utf8')).toBe('old');
      expect(readdirSync(d)).toEqual(['moved']);
    },
  );

  // LR3-05: a folder its owner may write into and pass through but not list (0300) holds files the owner
  // can save, and a save there needs no read of the folder. Root reads every folder, so it proves nothing.
  const unprivileged = process.getuid?.() !== 0;

  it.runIf(unprivileged).each([false, true])(
    'saves a file in a folder that can be written and searched but not read (If-Match: %s)',
    async (conditional) => {
      const d = tmp();
      const sub = join(d, 'sub');
      mkdirSync(sub);
      const f = join(sub, 'a.txt');
      writeFileSync(f, 'old');
      const read = ((await readTextFile(f, CAP)) as { etag: string }).etag;
      chmodSync(sub, 0o300);
      let res: Awaited<ReturnType<typeof writeTextFile>>;
      try {
        res = await writeTextFile(f, 'mine', CAP, conditional ? read : undefined);
      } finally {
        chmodSync(sub, 0o700);
      }
      expect(res).toMatchObject({ ok: true });
      expect(readFileSync(f, 'utf8')).toBe('mine');
      expect(readdirSync(sub)).toEqual(['a.txt']);
    },
  );

  it.runIf(unprivileged)(
    'removes the temp file of a refused save from a folder that cannot be read',
    async () => {
      const d = tmp();
      const sub = join(d, 'sub');
      mkdirSync(sub);
      const f = join(sub, 'a.txt');
      writeFileSync(f, 'old');
      const read = ((await readTextFile(f, CAP)) as { etag: string }).etag;
      fileRwHooks.beforeReplace = async () => appendFileSync(f, ', theirs');
      chmodSync(sub, 0o300);
      let res: Awaited<ReturnType<typeof writeTextFile>>;
      try {
        res = await writeTextFile(f, 'mine', CAP, read);
      } finally {
        chmodSync(sub, 0o700);
      }
      expect(res).toMatchObject({ ok: false, status: 412 });
      expect(readFileSync(f, 'utf8')).toBe('old, theirs');
      expect(readdirSync(sub)).toEqual(['a.txt']);
    },
  );

  it('never writes over what is not a regular file, with no If-Match either', async () => {
    const d = tmp();
    const f = join(d, 'a.txt');
    writeFileSync(f, 'old');
    fileRwHooks.beforeReplace = async () => {
      unlinkSync(f);
      execFileSync('mkfifo', [f]);
    };
    const res = await writeTextFile(f, 'mine', CAP);
    expect(res).toMatchObject({ ok: false, status: 412, message: 'file changed on disk' });
    expect(lstatSync(f).isFIFO()).toBe(true);
    expect(readdirSync(d)).toEqual(['a.txt']);
  });
});

describe('etagMatches', () => {
  const tag = '"abc-1"';

  it('If-None-Match is weak: a W/ tag names the same version', () => {
    expect(etagMatches(`W/${tag}`, tag, 'weak')).toBe(true);
    expect(etagMatches(tag, tag, 'weak')).toBe(true);
  });

  it('If-Match is strong: a W/ tag never matches', () => {
    expect(etagMatches(`W/${tag}`, tag, 'strong')).toBe(false);
    expect(etagMatches(`"x", W/${tag}`, tag, 'strong')).toBe(false);
    expect(etagMatches(`"x", ${tag}`, tag, 'strong')).toBe(true);
  });

  it('reads a list of quoted tags, a comma inside a tag included', () => {
    for (const comparison of ['weak', 'strong'] as const) {
      expect(etagMatches(`"a,b", ${tag}`, tag, comparison)).toBe(true);
      expect(etagMatches(`"a,b",${tag} , "c"`, tag, comparison)).toBe(true);
      // One tag whose text holds a comma and a star: neither a list nor a wildcard.
      expect(etagMatches('"x, *, y"', tag, comparison)).toBe(false);
      expect(etagMatches(`"x, ${tag.slice(1, -1)}"`, tag, comparison)).toBe(false);
    }
  });

  // An opaque tag holds no space, tab, quote or control character (RFC 9110 §8.8.3). A list with one
  // such member is malformed, and a malformed list names nothing, whatever else it holds.
  it('reads nothing from a list with a member whose characters an opaque tag cannot hold', () => {
    for (const comparison of ['weak', 'strong'] as const) {
      for (const bad of ['"a b"', '"a\tb"', '"a\u0001b"', '"a\u007fb"']) {
        expect(etagMatches(`${bad}, ${tag}`, tag, comparison), JSON.stringify(bad)).toBe(false);
        expect(etagMatches(`${tag}, ${bad}`, tag, comparison), JSON.stringify(bad)).toBe(false);
      }
      // Whitespace BETWEEN members, a comma inside a tag and a byte past ASCII stay valid.
      expect(etagMatches(`  "a,b" ,\t${tag}  `, tag, comparison)).toBe(true);
      expect(etagMatches(`"caf\u00e9", ${tag}`, tag, comparison)).toBe(true);
    }
  });

  it('takes * only as the whole value, and nothing from a malformed one', () => {
    for (const comparison of ['weak', 'strong'] as const) {
      expect(etagMatches('*', tag, comparison)).toBe(true);
      expect(etagMatches(' * ', tag, comparison)).toBe(true);
      expect(etagMatches('"x", *', tag, comparison)).toBe(false);
      expect(etagMatches(`*, ${tag}`, tag, comparison)).toBe(false);
      expect(etagMatches(tag.slice(1, -1), tag, comparison)).toBe(false);
      expect(etagMatches(`${tag} junk`, tag, comparison)).toBe(false);
      expect(etagMatches(undefined, tag, comparison)).toBe(false);
      expect(etagMatches('', tag, comparison)).toBe(false);
    }
  });
});
