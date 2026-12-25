// Client download helper: disposition parsing + fallback naming (the fetch →
// anchor flow itself is exercised live; these pin the naming contract).

import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadLiteral, fallbackName, filenameFromDisposition } from './download';

describe('filenameFromDisposition', () => {
  it('prefers the UTF-8 filename* form', () => {
    expect(
      filenameFromDisposition(
        `attachment; filename="repro__o.zip"; filename*=UTF-8''reprodu%C3%A7%C3%A3o.zip`,
        'x',
      ),
    ).toBe('reprodução.zip');
  });

  it('falls back to the quoted filename', () => {
    expect(filenameFromDisposition('attachment; filename="a.md"', 'x')).toBe('a.md');
  });

  it('falls back to the provided default on a missing/mangled header', () => {
    expect(filenameFromDisposition(null, 'files.zip')).toBe('files.zip');
    expect(filenameFromDisposition('attachment', 'files.zip')).toBe('files.zip');
    expect(filenameFromDisposition(`attachment; filename*=UTF-8''%zz`, 'files.zip')).toBe(
      'files.zip',
    );
  });
});

describe('fallbackName', () => {
  it('uses the last path segment for a plain path', () => {
    expect(fallbackName('/home/user/notes/report.md')).toBe('report.md');
  });

  it('names glob downloads files.zip', () => {
    expect(fallbackName('/home/user/notes/*.md')).toBe('files.zip');
  });

  it('never returns empty', () => {
    expect(fallbackName('/')).toBe('download');
  });
});

describe('downloadLiteral', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Stub fetch and the anchor flow; returns the names the browser was asked to save. */
  const stub = (res: Response) => {
    const fetchMock = vi.fn(async () => res);
    vi.stubGlobal('fetch', fetchMock);
    const saved: string[] = [];
    Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
      function (this: HTMLAnchorElement) {
        saved.push(this.download);
      },
    );
    return { fetchMock, saved };
  };

  it('asks the literal route, with the path encoded, and saves a marked answer under its name', async () => {
    const { fetchMock, saved } = stub(
      new Response('bytes', {
        headers: {
          'x-palmux-literal': '1',
          'content-disposition': `attachment; filename="report_1_.zip"; filename*=UTF-8''report%5B1%5D.zip`,
        },
      }),
    );
    expect(await downloadLiteral('/work/report[1].zip')).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith('/file-download?path=%2Fwork%2Freport%5B1%5D.zip');
    expect(saved).toEqual(['report[1].zip']);
  });

  // The marker checks the answer, not the name it suggests: the file the user asked for is saved
  // under its own name, whatever a proxy or an older route put in the disposition.
  it('saves a marked answer under the name of the path asked for, not the one the answer suggests', async () => {
    const { saved } = stub(
      new Response('bytes', {
        headers: {
          'x-palmux-literal': '1',
          'content-disposition': 'attachment; filename="index.html"',
        },
      }),
    );
    expect(await downloadLiteral('/work/report[1].zip')).toBeNull();
    expect(saved).toEqual(['report[1].zip']);
  });

  // An unmarked 200 is the app shell a server without the route answers, or something between the
  // two rewrote the answer. Neither says a restart would help: that advice belongs to a missing
  // `fileViewers` capability, which FilePane reads before it offers a Download at all.
  it('saves nothing from an answer without the marker, and says it could not be verified', async () => {
    const { saved } = stub(
      new Response('<!doctype html><title>palmux</title>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    );
    const error = await downloadLiteral('/work/report.zip');
    expect(error).toBe("Download failed — the server's answer could not be verified");
    expect(error).not.toMatch(/restart/i);
    expect(saved).toEqual([]);
  });

  it("reports the route's own refusal and saves nothing", async () => {
    const { saved } = stub(Response.json({ error: 'not found' }, { status: 404 }));
    expect(await downloadLiteral('/work/gone.zip')).toBe('Download failed — not found');
    expect(saved).toEqual([]);
  });

  it('reports an unreachable server', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('network'))),
    );
    expect(await downloadLiteral('/work/a.zip')).toBe('Download failed — server unreachable');
  });

  // The headers can arrive and the body still fail (the server died mid-file, the link dropped).
  // That has to come back as a message, not a rejection nobody catches, and nothing is saved.
  it('reports a body that fails after a marked answer, and saves nothing', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('first bytes'));
        controller.error(new Error('connection reset'));
      },
    });
    const { saved } = stub(new Response(body, { headers: { 'x-palmux-literal': '1' } }));
    expect(await downloadLiteral('/work/big.iso')).toBe(
      'Download failed — the transfer was interrupted',
    );
    expect(saved).toEqual([]);
  });
});
