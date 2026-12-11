import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_APP_CONFIG, type AppConfig } from './app-config';
import { fileRawHooks } from './file-raw';
import { openImage } from './image-file';
import { createServer, createSessionRegistry } from './server';
import { memoryTabsStore } from './tabs-store';

// A 1x1 png: the bytes are irrelevant to the gate, the extension is.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'palmux-image-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('openImage', () => {
  it('accepts an existing regular file with an image extension', async () => {
    const f = join(tmp(), 'shot.png');
    writeFileSync(f, PNG);
    const r = await openImage(f);
    expect(r).toMatchObject({ ok: true, contentType: 'image/png', size: PNG.length });
    if (r.ok) await r.handle.close();
  });

  it('rejects a non-image extension before touching the disk', async () => {
    const r = await openImage('/definitely/not/here.txt');
    expect(r).toMatchObject({ ok: false, status: 400, message: 'not an image file' });
  });

  it('rejects a relative path, a missing file and a directory, each distinctly', async () => {
    const d = tmp();
    expect(await openImage('rel/a.png')).toMatchObject({ ok: false, status: 400 });
    expect(await openImage(join(d, 'nope.png'))).toMatchObject({ ok: false, status: 404 });
    // A DIRECTORY that names an image passes the extension gate and is caught
    // by the regular-file gate — the same layering /file has.
    mkdirSync(join(d, 'dir.png'));
    expect(await openImage(join(d, 'dir.png'))).toMatchObject({
      ok: false,
      status: 400,
      message: 'path is a directory',
    });
  });
});

describe('GET /file-image', () => {
  let app: FastifyInstance;
  let prevConfigDir: string | undefined;

  beforeAll(async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'palmux-imagecfg-'));
    prevConfigDir = process.env['PALMUX_CONFIG_DIR'];
    process.env['PALMUX_CONFIG_DIR'] = configDir;
    const cfg: AppConfig = { ...DEFAULT_APP_CONFIG, fontDirs: [], auth: false };
    const registry = createSessionRegistry(cfg, memoryTabsStore());
    app = await createServer(cfg, 'a'.repeat(64), registry);
  });

  afterAll(async () => {
    if (prevConfigDir === undefined) delete process.env['PALMUX_CONFIG_DIR'];
    else process.env['PALMUX_CONFIG_DIR'] = prevConfigDir;
    await app.close();
  });

  it('streams the bytes with the right content type', async () => {
    const f = join(tmp(), 'pic.png');
    writeFileSync(f, PNG);
    const res = await app.inject({ method: 'GET', url: `/file-image?path=${encodeURIComponent(f)}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['cache-control']).toBe('private, max-age=0');
    expect(res.headers['content-security-policy']).toBe('sandbox');
    expect(Buffer.from(res.rawPayload).equals(PNG)).toBe(true);
  });

  // The bytes come from the handle the gate checked. Opened again by name, a FIFO swapped in between
  // would hold the request open waiting for a writer.
  it('streams the file it checked when the name is replaced by a FIFO before the bytes', async () => {
    const d = tmp();
    const f = join(d, 'pic.png');
    writeFileSync(f, PNG);
    const fifo = join(d, 'pipe');
    execFileSync('mkfifo', [fifo]);
    const reached = vi.fn();
    fileRawHooks.afterOpen = async () => {
      reached();
      renameSync(fifo, f);
    };
    try {
      const res = await app.inject({
        method: 'GET',
        url: `/file-image?path=${encodeURIComponent(f)}`,
      });
      expect(reached).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(200);
      expect(Buffer.from(res.rawPayload).equals(PNG)).toBe(true);
    } finally {
      delete fileRawHooks.afterOpen;
    }
  });

  it('answers a FIFO named like an image at once instead of waiting for a writer', async () => {
    const f = join(tmp(), 'pipe.png');
    execFileSync('mkfifo', [f]);
    const started = Date.now();
    const res = await app.inject({
      method: 'GET',
      url: `/file-image?path=${encodeURIComponent(f)}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'not a regular file' });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('answers JSON errors, not bytes, for a refused path', async () => {
    const res = await app.inject({ method: 'GET', url: '/file-image?path=%2Fetc%2Fpasswd' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'not an image file' });
    const missing = await app.inject({ method: 'GET', url: '/file-image?path=%2Fnope%2Fgone.png' });
    expect(missing.statusCode).toBe(404);
  });
});
