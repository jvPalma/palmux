import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { request } from 'node:http';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_APP_CONFIG, type AppConfig } from './app-config';
import { fileRawHooks } from './file-raw';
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
    expect(res.headers['content-length']).toBe('0');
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
    expect(res.headers['content-length']).toBe('9');
    // The old route reads the bracket as a glob and answers the sibling: why this route exists.
    const globbed = await get('/download', join(d, 'report[1].zip'));
    expect(globbed.rawPayload.toString()).toBe('plain');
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
