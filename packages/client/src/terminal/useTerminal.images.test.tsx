// The image addon arrives after the terminal exists, and its parsers have to be in before the first
// byte of output: a picture the parser does not know is dropped, and tmux asks what the terminal can
// draw as soon as it attaches. So the terminal is handed over only then.
import type { Ref } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useTerminal, type UseTerminalResult } from './useTerminal';
import { DEFAULTS } from '../settings/settings';

type ImageModule = typeof import('./vendor/addon-image/ImageAddon');
const chunk = vi.hoisted(() => ({
  loaded: null as unknown,
  arrive: (_module: unknown) => {},
  asked: 0,
}));
vi.mock('./image-module', () => ({
  loadedImageModule: () => chunk.loaded,
  loadImageModule: () => {
    chunk.asked += 1;
    return new Promise((resolve) => {
      chunk.arrive = resolve;
    });
  },
}));

let real: ImageModule;
let latest: UseTerminalResult | null = null;
let replies: string[] = [];
const Harness = ({ images }: { images: boolean }) => {
  const result = useTerminal({
    settings: { ...DEFAULTS, inlineImages: images },
    onData: () => {},
    onReply: (reply) => replies.push(reply),
  });
  latest = result;
  return <div ref={result.ref as Ref<HTMLDivElement>} />;
};
/** Compared here, because a failed comparison of two terminals prints both, and runs out of memory. */
const shows = (instance: unknown): boolean => latest?.instance === instance;
const arrive = (module: ImageModule | null) => act(async () => chunk.arrive(module));
const da1 = async (): Promise<string[]> => {
  replies = [];
  await act(() => new Promise<void>((resolve) => latest!.instance!.write('\x1b[c', resolve)));
  return replies;
};
const WITH_IMAGES = ['\x1b[?62;4;9;22c'];
const WITHOUT = ['\x1b[?1;2c'];

beforeEach(async () => {
  chunk.loaded = null;
  chunk.asked = 0;
  real = await import('./vendor/addon-image/ImageAddon');
});
afterEach(() => {
  cleanup();
  latest = null;
});

it('hands the terminal over once the image addon is in it', async () => {
  render(<Harness images />);
  expect(shows(null)).toBe(true);
  await arrive(real);
  expect(await da1()).toEqual(WITH_IMAGES);
});

it('hands it over at once where the addon was loaded before', async () => {
  chunk.loaded = real;
  render(<Harness images />);
  expect(await da1()).toEqual(WITH_IMAGES);
  expect(chunk.asked).toBe(0);
});

it('hands it over with no images, and promises none, when the addon cannot be loaded', async () => {
  render(<Harness images />);
  await arrive(null);
  expect(await da1()).toEqual(WITHOUT);
});

it('neither waits for the addon nor asks for it with inline images off', async () => {
  render(<Harness images={false} />);
  expect(await da1()).toEqual(WITHOUT);
  expect(chunk.asked).toBe(0);
});

it('keeps the terminal while the addon that a setting asked for is on its way', async () => {
  const view = render(<Harness images={false} />);
  const instance = latest?.instance;
  expect(shows(null)).toBe(false);
  view.rerender(<Harness images />);
  expect(shows(instance)).toBe(true);
  expect(await da1()).toEqual(WITHOUT);
  await arrive(real);
  expect(shows(instance)).toBe(true);
  expect(await da1()).toEqual(WITH_IMAGES);
});

it('stops waiting when inline images are turned off, and drops the addon that comes after', async () => {
  const view = render(<Harness images />);
  view.rerender(<Harness images={false} />);
  expect(await da1()).toEqual(WITHOUT);
  await arrive(real);
  expect(await da1()).toEqual(WITHOUT);
});

it('leaves a terminal that is gone alone when the addon arrives', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const view = render(<Harness images />);
  view.unmount();
  await arrive(real);
  expect(error).not.toHaveBeenCalled();
  error.mockRestore();
});
