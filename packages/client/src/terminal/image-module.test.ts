// The image addon is a chunk of its own, and a deploy can replace it under a page that is open.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.doUnmock('./vendor/addon-image/ImageAddon');
  vi.restoreAllMocks();
});

it('has the module at once for every terminal after the first', async () => {
  const { loadedImageModule, loadImageModule } = await import('./image-module');
  expect(loadedImageModule()).toBeNull();
  const module = await loadImageModule();
  expect(module?.ImageAddon).toBeTypeOf('function');
  expect(loadedImageModule()).toBe(module);
});

it('answers null for a chunk that cannot be loaded, and asks for it again the next time', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.doMock('./vendor/addon-image/ImageAddon', () => {
    throw new Error('the chunk is gone');
  });
  const { loadedImageModule, loadImageModule } = await import('./image-module');
  await expect(loadImageModule()).resolves.toBeNull();
  expect(loadedImageModule()).toBeNull();
  expect(warn).toHaveBeenCalledTimes(1);

  vi.doUnmock('./vendor/addon-image/ImageAddon');
  await expect(loadImageModule()).resolves.toMatchObject({ ImageAddon: expect.any(Function) });
});
