import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { request } from 'node:http';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { DEFAULT_APP_CONFIG, type AppConfig } from './app-config';
import { fileRawHooks, sendOpened } from './file-raw';
import { createServer, createSessionRegistry } from './server';
import { memoryTabsStore } from './tabs-store';

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'palmux-fileraw-'));
  dirs.push(d);
  return d;
};

let app: FastifyInstance;
let port: number;
let prevConfigDir: string | undefined;

beforeAll(async () => {
  prevConfigDir = process.env['PALMUX_CONFIG_DIR'];
  process.env['PALMUX_CONFIG_DIR'] = mkdtempSync(join(tmpdir(), 'palmux-filerawcfg-'));
  const cfg: AppConfig = { ...DEFAULT_APP_CONFIG, fontDirs: [], auth: false };
  app = await createServer(cfg, 'a'.repeat(64), createSessionRegistry(cfg, memoryTabsStore()));
  await app.listen({ host: '127.0.0.1', port: 0 });
  port = (app.server.address() as { port: number }).port;
});

afterAll(async () => {
  await app.close();
  if (prevConfigDir === undefined) delete process.env['PALMUX_CONFIG_DIR'];
  else process.env['PALMUX_CONFIG_DIR'] = prevConfigDir;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const get = (route: string, path: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url: `${route}?path=${encodeURIComponent(path)}`, headers });

const BODY = Buffer.from('0123456789'.repeat(10)); // 100 bytes

describe('GET /file-raw', () => {
  it('streams a pdf whole, with the full length, its type, inline, uncached and sandboxed', async () => {
    const f = join(tmp(), 'doc.pdf');
    writeFileSync(f, BODY);
    const res = await get('/file-raw', f);
    expect(res.statusCode).toBe(200);
    expect(Buffer.from(res.rawPayload).equals(BODY)).toBe(true);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-length']).toBe('100');
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['content-disposition']).toBe('inline');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toBe('sandbox');
  });

  it('answers a range with 206, the slice and its own length, uncached and sandboxed too', async () => {
    const f = join(tmp(), 'clip.mp4');
    writeFileSync(f, BODY);
    const res = await get('/file-raw', f, { range: 'bytes=10-19' });
    expect(res.statusCode).toBe(206);
    expect(res.rawPayload.toString()).toBe('0123456789');
    expect(res.headers['content-range']).toBe('bytes 10-19/100');
    expect(res.headers['content-length']).toBe('10');
    expect(res.headers['content-type']).toBe('video/mp4');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['content-security-policy']).toBe('sandbox');
    const tail = await get('/file-raw', f, { range: 'bytes=-5' });
    expect(tail.statusCode).toBe(206);
    expect(tail.headers['content-range']).toBe('bytes 95-99/100');
    const open = await get('/file-raw', f, { range: 'bytes=90-' });
    expect(open.rawPayload.toString()).toBe('0123456789');
  });

  it('answers 416 with the size for a range past the end, and a HEAD without a body', async () => {
    const f = join(tmp(), 'a.mp3');
    writeFileSync(f, BODY);
    const past = await get('/file-raw', f, { range: 'bytes=500-600' });
    expect(past.statusCode).toBe(416);
    expect(past.headers['content-range']).toBe('bytes */100');
    const head = await app.inject({
      method: 'HEAD',
      url: `/file-raw?path=${encodeURIComponent(f)}`,
    });
    expect(head.statusCode).toBe(200);
    expect(head.headers['content-length']).toBe('100');
    expect(head.headers['content-type']).toBe('audio/mpeg');
    expect(head.rawPayload.length).toBe(0);
  });

  it('answers an empty file, and refuses a range on it', async () => {
    const f = join(tmp(), 'empty.pdf');
    writeFileSync(f, '');
    const res = await get('/file-raw', f);
    expect(res.statusCode).toBe(200);
    // A size of 0 promises no length (procfs reports 0 for files with contents): the body ends at
    // the file's end, which here is at once.
    expect(res.headers['content-length']).toBeUndefined();
    expect(res.rawPayload.length).toBe(0);
    expect((await get('/file-raw', f, { range: 'bytes=0-1' })).statusCode).toBe(416);
  });

  it('refuses a name that is not viewable, for a prototype name too, as JSON', async () => {
    const d = tmp();
    for (const name of ['notes.txt', 'notes.constructor', 'notes.__proto__', 'notes.toString', 'x.heic']) {
      const f = join(d, name);
      writeFileSync(f, 'x');
      const res = await get('/file-raw', f);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({ error: 'not a viewable file' });
    }
    // The old image route reads the same list: a prototype name is not an image there either.
    const proto = join(d, 'notes.constructor');
    expect((await get('/file-image', proto)).statusCode).toBe(400);
  });

  // A page would run its script in the app's own origin, which reaches the shell.
  it('refuses a .html file', async () => {
    const f = join(tmp(), 'page.html');
    writeFileSync(f, '<script>1</script>');
    const res = await get('/file-raw', f);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'not a viewable file' });
  });

  it('answers 404, 400 and 400 for a missing file, a relative path and a directory', async () => {
    const d = tmp();
    expect((await get('/file-raw', join(d, 'gone.pdf'))).statusCode).toBe(404);
    expect(await get('/file-raw', 'rel/a.pdf').then((r) => r.json())).toEqual({
      error: 'path must be absolute',
    });
    mkdirSync(join(d, 'dir.pdf'));
    expect(await get('/file-raw', join(d, 'dir.pdf')).then((r) => r.json())).toEqual({
      error: 'path is a directory',
    });
  });

  it('answers a FIFO named like a video at once instead of waiting for a writer', async () => {
    const f = join(tmp(), 'pipe.mp4');
    execFileSync('mkfifo', [f]);
    const started = Date.now();
    const res = await get('/file-raw', f);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'not a regular file' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect((await get('/file-download', f)).statusCode).toBe(400);
  });

  it('streams the bytes it opened when the file is replaced atomically before the first byte', async () => {
    const d = tmp();
    const f = join(d, 'swap.pdf');
    writeFileSync(f, BODY);
    const next = join(d, 'next.pdf');
    writeFileSync(next, Buffer.from('replacement-that-is-much-longer-than-one-hundred-bytes'.repeat(5)));
    fileRawHooks.afterOpen = async () => {
      renameSync(next, f);
    };
    try {
      const res = await get('/file-raw', f);
      expect(res.statusCode).toBe(200);
      expect(Buffer.from(res.rawPayload).equals(BODY)).toBe(true);
      expect(res.headers['content-length']).toBe('100');
    } finally {
      delete fileRawHooks.afterOpen;
    }
  });

  it('releases the file when the client goes away mid-stream, and on HEAD and 416', async () => {
    const f = join(tmp(), 'big.mp4');
    // Large enough that the socket's buffers cannot hold it, so the stream is still open.
    writeFileSync(f, Buffer.alloc(64 * 1024 * 1024, 7));
    const holders = () =>
      readdirSync('/proc/self/fd').filter((fd) => {
        try {
          return readlinkSync(`/proc/self/fd/${fd}`) === f;
        } catch {
          return false;
        }
      }).length;
    expect(holders()).toBe(0);
    await new Promise<void>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: `/file-raw?path=${encodeURIComponent(f)}` },
        (res) => {
          res.once('data', () => {
            expect(holders()).toBe(1);
            res.destroy();
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', () => {});
      req.on('socket', () => {});
      setTimeout(() => reject(new Error('no data')), 5000).unref();
      req.end();
    });
    for (let i = 0; i < 100 && holders() > 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(holders()).toBe(0);
    await app.inject({ method: 'HEAD', url: `/file-raw?path=${encodeURIComponent(f)}` });
    await get('/file-raw', f, { range: 'bytes=999999999-' });
    expect(holders()).toBe(0);
  });
});

describe('GET /file', () => {
  it('answers a binary file with 415 and a reason the client can show, never its bytes as text', async () => {
    const f = join(tmp(), 'doc.pdf');
    writeFileSync(f, Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0, 0xff, 0xfe])]));
    const res = await get('/file', f);
    expect(res.statusCode).toBe(415);
    expect(res.json()).toEqual({ error: 'binary file' });
    const bad = join(tmp(), 'latin1.txt');
    writeFileSync(bad, Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    const res2 = await get('/file', bad);
    expect(res2.statusCode).toBe(415);
    expect(res2.json()).toEqual({ error: 'not valid UTF-8 text' });
  });
});

describe('GET /file-image', () => {
  it('sandboxes what it serves, so an svg opened as its own page cannot run script in the app', async () => {
    const f = join(tmp(), 'pic.svg');
    writeFileSync(f, '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const res = await get('/file-image', f);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toBe('sandbox');
  });
});

describe('GET /file-download', () => {
  it('serves the bracketed name literally, not the glob it would be read as, and marks the answer', async () => {
    const d = tmp();
    writeFileSync(join(d, 'report[1].zip'), 'bracketed');
    writeFileSync(join(d, 'report1.zip'), 'plain');
    const res = await get('/file-download', join(d, 'report[1].zip'));
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.toString()).toBe('bracketed');
    expect(res.headers['content-disposition']).toContain('report[1].zip');
    expect(res.headers['content-disposition']).toMatch(/^attachment;/);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-palmux-literal']).toBe('1');
    // Streamed to its end, never cut at a size: see the next two cases.
    expect(res.headers['content-length']).toBeUndefined();
    // The old route reads the bracket as a glob and answers the sibling: why this route exists.
    const globbed = await get('/download', join(d, 'report[1].zip'));
    expect(globbed.rawPayload.toString()).toBe('plain');
  });

  // A regular file can say it holds 0 bytes and still have contents (procfs). Its size is no proof of
  // EOF, so the download reads the handle to its end instead of saving an empty, "successful" file.
  it('streams a file that reports no size to its end, with no length promised', async () => {
    const res = await get('/file-download', '/proc/self/cmdline');
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-palmux-literal']).toBe('1');
    expect(res.headers['content-length']).toBeUndefined();
    expect(res.rawPayload.length).toBeGreaterThan(0);
    expect(Buffer.from(res.rawPayload).equals(readFileSync('/proc/self/cmdline'))).toBe(true);
    // A file that really is empty still answers empty.
    const empty = join(tmp(), 'empty.bin');
    writeFileSync(empty, '');
    const none = await get('/file-download', empty);
    expect(none.statusCode).toBe(200);
    expect(none.rawPayload.length).toBe(0);
  });

  // A regular file's size is a guess on procfs and sysfs: `/sys/devices/system/cpu/online` says 4096
  // bytes and ends after 5. A download that promised that length left the client waiting for bytes
  // that never come; one cut at it would truncate a file longer than it says. A download takes no
  // ranges, so it needs no length: it reads the handle to its end. /file-raw keeps both for a viewer.
  it('reads a download to its end whatever size the file reports, and promises no length', async () => {
    const f = join(tmp(), 'lies.txt');
    writeFileSync(f, 'abcde');
    const lying = Fastify();
    let reported = 0;
    lying.route({
      method: ['GET', 'HEAD'],
      url: '/dl',
      exposeHeadRoute: false,
      handler: async (req, reply) =>
        sendOpened(
          req,
          reply,
          { ok: true, handle: await open(f, 'r'), size: reported, etag: '"lies"' },
          {},
          false,
        ),
    });
    try {
      for (const size of [4096, 2]) {
        reported = size;
        // oxlint-disable-next-line no-await-in-loop -- one lie at a time, on one route
        const res = await lying.inject({ method: 'GET', url: '/dl' });
        expect(res.statusCode, `size ${size}`).toBe(200);
        expect(res.rawPayload.toString(), `size ${size}`).toBe('abcde');
        expect(res.headers['content-length'], `size ${size}`).toBeUndefined();
        // oxlint-disable-next-line no-await-in-loop -- as above
        const head = await lying.inject({ method: 'HEAD', url: '/dl' });
        expect(head.statusCode).toBe(200);
        expect(head.headers['content-length']).toBeUndefined();
      }
    } finally {
      await lying.close();
    }
  });

  it('keeps the length and the ranges of a viewer answer for an ordinary file', async () => {
    const f = join(tmp(), 'doc.pdf');
    writeFileSync(f, BODY);
    const whole = await get('/file-raw', f);
    expect(whole.headers['content-length']).toBe('100');
    const part = await get('/file-raw', f, { range: 'bytes=0-9' });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-length']).toBe('10');
  });

  it('streams any file, a directory is refused, and a missing one is a JSON 404 with no marker', async () => {
    const d = tmp();
    const f = join(d, 'archive.tar.gz');
    writeFileSync(f, BODY);
    const ok = await get('/file-download', f);
    expect(Buffer.from(ok.rawPayload).equals(BODY)).toBe(true);
    expect(ok.headers['content-type']).toBe('application/octet-stream');
    const dir = await get('/file-download', d);
    expect(dir.statusCode).toBe(400);
    expect(dir.headers['x-palmux-literal']).toBeUndefined();
    const gone = await get('/file-download', join(d, 'gone.bin'));
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toEqual({ error: 'not found' });
  });
});

// ── ETags: the version a viewer, the markdown pane and the editor hold ─────────────────────────────

const put = (path: string, body: string, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'PUT',
    url: `/file?path=${encodeURIComponent(path)}`,
    headers: { 'content-type': 'text/plain;charset=utf-8', ...headers },
    payload: body,
  });

describe('GET /file and PUT /file ETags', () => {
  it('answers the version in the header and the body, and a 304 with no body for the same one', async () => {
    const f = join(tmp(), 'a.txt');
    writeFileSync(f, 'one');
    const first = await get('/file', f);
    const etag = first.headers['etag'] as string;
    expect(etag).toMatch(/^"[0-9a-z]+-[0-9a-z]+-[0-9a-z]+-[0-9a-z]+"$/);
    expect(first.json()).toMatchObject({ text: 'one', etag });
    const same = await get('/file', f, { 'if-none-match': etag });
    expect(same.statusCode).toBe(304);
    expect(same.headers['etag']).toBe(etag);
    expect(same.rawPayload.length).toBe(0);
    // A weak tag (a compressing proxy weakens a strong one) and a list name it too.
    expect((await get('/file', f, { 'if-none-match': `W/${etag}` })).statusCode).toBe(304);
    expect((await get('/file', f, { 'if-none-match': `"x", ${etag}` })).statusCode).toBe(304);
  });

  it('answers 200 with the new version once the file is another one', async () => {
    const f = join(tmp(), 'a.txt');
    writeFileSync(f, 'one');
    const before = (await get('/file', f)).headers['etag'] as string;
    writeFileSync(f, 'one, and then some');
    const after = await get('/file', f, { 'if-none-match': before });
    expect(after.statusCode).toBe(200);
    expect(after.headers['etag']).not.toBe(before);
    expect(after.json()).toMatchObject({ text: 'one, and then some' });
  });

  it('answers the version the save wrote, which is the one the next read sees, through a link too', async () => {
    const d = tmp();
    const real = join(d, 'real.txt');
    const link = join(d, 'link.txt');
    writeFileSync(real, 'old');
    symlinkSync(real, link);
    for (const path of [real, link]) {
      // oxlint-disable-next-line no-await-in-loop -- the second save builds on the first
      const saved = await put(path, `saved through ${path.slice(-8)}`);
      expect(saved.statusCode).toBe(200);
      const etag = saved.headers['etag'] as string;
      expect(saved.json()).toMatchObject({ ok: true, etag });
      // oxlint-disable-next-line no-await-in-loop -- as above
      const read = await get('/file', path);
      expect(read.headers['etag']).toBe(etag);
      // oxlint-disable-next-line no-await-in-loop -- as above
      expect((await get('/file', path, { 'if-none-match': etag })).statusCode).toBe(304);
    }
  });

  it('saves over the version the buffer was read at, and refuses a stale one with 412 and the current version', async () => {
    const f = join(tmp(), 'a.txt');
    writeFileSync(f, 'one');
    const read = (await get('/file', f)).headers['etag'] as string;
    const first = await put(f, 'mine', { 'if-match': read });
    expect(first.statusCode).toBe(200);
    expect(readFileSync(f, 'utf8')).toBe('mine');
    // An agent edits the file; the buffer still holds the version it read.
    writeFileSync(f, 'the agent edit, longer');
    const stale = await put(f, 'mine again', { 'if-match': first.headers['etag'] as string });
    expect(stale.statusCode).toBe(412);
    const current = (await get('/file', f)).headers['etag'];
    expect(stale.json()).toEqual({ error: 'file changed on disk', etag: current });
    expect(readFileSync(f, 'utf8')).toBe('the agent edit, longer');
    // No temp file was left behind.
    expect(readdirSync(join(f, '..'))).toEqual(['a.txt']);
    // Overwrite is the same save held to the version it just learned.
    const overwrite = await put(f, 'mine again', { 'if-match': current as string });
    expect(overwrite.statusCode).toBe(200);
    expect(readFileSync(f, 'utf8')).toBe('mine again');
  });

  it('saves with no If-Match as it always did, over whatever is there', async () => {
    const f = join(tmp(), 'a.txt');
    writeFileSync(f, 'one');
    expect((await put(f, 'unconditional')).statusCode).toBe(200);
    expect(readFileSync(f, 'utf8')).toBe('unconditional');
  });

  it('compares a read weakly and a write strongly: a W/ version answers 304 and never authorises a save', async () => {
    const f = join(tmp(), 'a.txt');
    writeFileSync(f, 'one');
    const etag = (await get('/file', f)).headers['etag'] as string;
    expect((await get('/file', f, { 'if-none-match': `W/${etag}` })).statusCode).toBe(304);
    const weak = await put(f, 'mine', { 'if-match': `W/${etag}` });
    expect(weak.statusCode).toBe(412);
    expect(weak.json()).toEqual({ error: 'file changed on disk', etag });
    expect(readFileSync(f, 'utf8')).toBe('one');
  });
});

describe('GET /md-file ETags', () => {
  it('answers the version and a 304 for the same one, without reading the file', async () => {
    const f = join(tmp(), 'a.md');
    writeFileSync(f, '# one\n');
    const first = await get('/md-file', f);
    const etag = first.headers['etag'] as string;
    expect(etag).toMatch(/^"/);
    expect(first.body).toBe('# one\n');
    const same = await get('/md-file', f, { 'if-none-match': etag });
    expect(same.statusCode).toBe(304);
    expect(same.headers['etag']).toBe(etag);
    writeFileSync(f, '# one, edited\n');
    const changed = await get('/md-file', f, { 'if-none-match': etag });
    expect(changed.statusCode).toBe(200);
    expect(changed.body).toBe('# one, edited\n');
    expect(changed.headers['etag']).not.toBe(etag);
  });
});

describe('the viewers answer ETags', () => {
  it.each(['/file-raw', '/file-image'])(
    '%s: the header on GET and HEAD, a 304 for the same version',
    async (route) => {
      const f = join(tmp(), route === '/file-raw' ? 'doc.pdf' : 'pic.png');
      writeFileSync(f, BODY);
      const res = await get(route, f);
      const etag = res.headers['etag'] as string;
      expect(etag).toMatch(/^"/);
      const head = await app.inject({
        method: 'HEAD',
        url: `${route}?path=${encodeURIComponent(f)}`,
      });
      expect(head.statusCode).toBe(200);
      expect(head.headers['etag']).toBe(etag);
      const same = await get(route, f, { 'if-none-match': etag });
      expect(same.statusCode).toBe(304);
      expect(same.headers['etag']).toBe(etag);
      expect(same.rawPayload.length).toBe(0);
      const headSame = await app.inject({
        method: 'HEAD',
        url: `${route}?path=${encodeURIComponent(f)}`,
        headers: { 'if-none-match': etag },
      });
      expect(headSame.statusCode).toBe(304);
      writeFileSync(f, Buffer.concat([BODY, Buffer.from('!')]));
      const changed = await get(route, f, { 'if-none-match': etag });
      expect(changed.statusCode).toBe(200);
      expect(changed.headers['etag']).not.toBe(etag);
    },
  );

  it('closes the handle of every 304, so a poll leaks no descriptor', async () => {
    const f = join(tmp(), 'doc.pdf');
    writeFileSync(f, BODY);
    const etag = (await get('/file-raw', f)).headers['etag'] as string;
    const before = readdirSync('/proc/self/fd').length;
    for (let i = 0; i < 40; i++) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time, as a poll does
      await get('/file-raw', f, { 'if-none-match': etag });
    }
    expect(readdirSync('/proc/self/fd').length).toBeLessThanOrEqual(before + 2);
  });

  it.each(['/file-raw', '/file-image'])(
    '%s: the cache-busting v= the client appends changes nothing about the answer',
    async (route) => {
      const f = join(tmp(), route === '/file-raw' ? 'doc.pdf' : 'pic.png');
      writeFileSync(f, BODY);
      const plain = await get(route, f);
      const url = `${route}?path=${encodeURIComponent(f)}&v=${encodeURIComponent('"x1"')}`;
      const busted = await app.inject({ method: 'GET', url });
      expect(busted.statusCode).toBe(200);
      expect(busted.rawPayload.equals(plain.rawPayload)).toBe(true);
      expect(busted.headers['etag']).toBe(plain.headers['etag']);
      const head = await app.inject({ method: 'HEAD', url });
      expect(head.statusCode).toBe(200);
      expect(head.headers['etag']).toBe(plain.headers['etag']);
    },
  );

  // The precondition comes first (RFC 9110 §13.2.2): a range of the version the client already holds
  // is not worth sending, and a 304 says so for the whole file.
  it('answers a matching validator with a 304 before it looks at a range, on GET and HEAD', async () => {
    const f = join(tmp(), 'doc.pdf');
    writeFileSync(f, BODY);
    const etag = (await get('/file-raw', f)).headers['etag'] as string;
    const part = await get('/file-raw', f, { range: 'bytes=0-9', 'if-none-match': etag });
    expect(part.statusCode).toBe(304);
    expect(part.headers['etag']).toBe(etag);
    expect(part.headers['cache-control']).toBe('private, no-store');
    expect(part.rawPayload.length).toBe(0);
    const past = await get('/file-raw', f, { range: 'bytes=500-600', 'if-none-match': etag });
    expect(past.statusCode).toBe(304);
    const head = await app.inject({
      method: 'HEAD',
      url: `/file-raw?path=${encodeURIComponent(f)}`,
      headers: { range: 'bytes=0-9', 'if-none-match': etag },
    });
    expect(head.statusCode).toBe(304);
  });

  it('answers a range whose validator does not match, with the version and its own cache rules', async () => {
    const f = join(tmp(), 'doc.pdf');
    writeFileSync(f, BODY);
    const etag = (await get('/file-raw', f)).headers['etag'] as string;
    const part = await get('/file-raw', f, { range: 'bytes=0-9', 'if-none-match': '"older"' });
    expect(part.statusCode).toBe(206);
    expect(part.headers['etag']).toBe(etag);
    expect(part.rawPayload.toString()).toBe('0123456789');
    expect(part.headers['cache-control']).toBe('private, no-store');
    const img = join(tmp(), 'pic.png');
    writeFileSync(img, BODY);
    expect((await get('/file-image', img)).headers['cache-control']).toBe('private, max-age=0');
  });

  // A client resuming a download of one version must not get a slice of another spliced onto it: a
  // range is honoured only while If-Range names the file's version (RFC 9110 §13.1.5), compared
  // strongly, and otherwise the whole file is the answer, a range past the end included.
  it('honours a range only while If-Range names the version, and answers the whole file otherwise', async () => {
    const f = join(tmp(), 'doc.pdf');
    writeFileSync(f, BODY);
    const etag = (await get('/file-raw', f)).headers['etag'] as string;
    const same = await get('/file-raw', f, { range: 'bytes=0-9', 'if-range': etag });
    expect(same.statusCode).toBe(206);
    expect(same.rawPayload.toString()).toBe('0123456789');
    const stale = ['"older"', `W/${etag}`, 'Wed, 21 Oct 2015 07:28:00 GMT'];
    for (const ifRange of stale) {
      // oxlint-disable-next-line no-await-in-loop -- one request at a time
      const whole = await get('/file-raw', f, { range: 'bytes=0-9', 'if-range': ifRange });
      expect(whole.statusCode, ifRange).toBe(200);
      expect(whole.headers['content-range'], ifRange).toBeUndefined();
      expect(whole.headers['content-length'], ifRange).toBe('100');
      expect(Buffer.from(whole.rawPayload).equals(BODY), ifRange).toBe(true);
      expect(whole.headers['etag'], ifRange).toBe(etag);
      // oxlint-disable-next-line no-await-in-loop -- as above
      const past = await get('/file-raw', f, { range: 'bytes=500-600', 'if-range': ifRange });
      expect(past.statusCode, ifRange).toBe(200);
    }
    // If-None-Match still comes first: the client holds this version, whatever If-Range says.
    const held = await get('/file-raw', f, {
      range: 'bytes=0-9',
      'if-range': '"older"',
      'if-none-match': etag,
    });
    expect(held.statusCode).toBe(304);
  });

  it('sends the version and the cache rule with a 416 too', async () => {
    const f = join(tmp(), 'doc.pdf');
    writeFileSync(f, BODY);
    const etag = (await get('/file-raw', f)).headers['etag'] as string;
    const past = await get('/file-raw', f, { range: 'bytes=500-600', 'if-none-match': '"older"' });
    expect(past.statusCode).toBe(416);
    expect(past.headers['content-range']).toBe('bytes */100');
    expect(past.headers['etag']).toBe(etag);
    expect(past.headers['cache-control']).toBe('private, no-store');
    expect(past.json()).toEqual({ error: 'range not satisfiable' });
  });
});
