// The shared directory listing call. The Explorer and the breadcrumbs both ask the server through
// it, so what it sends and what it refuses to send is held here once.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchDirListing, type DirListing } from './files-api';

let fetchMock: ReturnType<typeof vi.fn>;
const listing: DirListing = {
  path: '/work',
  parent: '/',
  entries: [{ name: 'a.md', dir: false, size: 3, mtime: 1, symlink: false }],
};
const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue(ok(listing));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('fetchDirListing', () => {
  it('asks for HOME with no dir at all when given null', async () => {
    await expect(fetchDirListing(null)).resolves.toEqual(listing);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/files/list');
  });

  it('sends an absolute dir encoded', async () => {
    await fetchDirListing('/work/a b');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/files/list?dir=%2Fwork%2Fa%20b');
  });

  it('canonicalises the dir the way the server names it', async () => {
    await fetchDirListing('/work/./notes//deep/..');
    expect(fetchMock).toHaveBeenLastCalledWith('/files/list?dir=%2Fwork%2Fnotes');
  });

  it('keeps whitespace, which is part of a name: report and "report " are two folders', async () => {
    await fetchDirListing('/work/report ');
    expect(fetchMock).toHaveBeenLastCalledWith('/files/list?dir=%2Fwork%2Freport%20');
    await fetchDirListing('/work/report');
    expect(fetchMock).toHaveBeenLastCalledWith('/files/list?dir=%2Fwork%2Freport');
  });

  it('rejects a dir that is not absolute without asking, and never as the HOME request', async () => {
    for (const dir of ['', 'work', './work', ' /work', '  ']) {
      await expect(fetchDirListing(dir), JSON.stringify(dir)).rejects.toThrow(
        'dir must be absolute',
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects with the message the server sent', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ error: 'no such folder' }),
    });
    await expect(fetchDirListing('/gone')).rejects.toThrow('no such folder');
  });

  it('falls back to the status when the body has no message', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({}) });
    await expect(fetchDirListing('/x')).rejects.toThrow('HTTP 502');
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => {
        throw new Error('not json');
      },
    });
    await expect(fetchDirListing('/x')).rejects.toThrow('HTTP 500');
  });

  it('hands back the listing as the server reported it, path included, for the caller to judge', async () => {
    fetchMock.mockResolvedValueOnce(ok({ ...listing, path: '/work/report' }));
    await expect(fetchDirListing('/work/report ')).resolves.toMatchObject({ path: '/work/report' });
  });
});
