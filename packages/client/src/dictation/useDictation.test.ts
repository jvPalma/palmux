// Dictation takes three waits (the microphone prompt, the recording, the transcription), and the owner
// goes on working through all of them. The words are for where the recording was asked for.

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useDictation } from './useDictation';

class FakeRecorder {
  static isTypeSupported = () => true;
  static made: FakeRecorder[] = [];
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor() {
    FakeRecorder.made.push(this);
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['sound']) });
    this.onstop?.();
  }
}

let allowMicrophone: () => void;
const getUserMedia = vi.fn(
  () =>
    new Promise((resolve) => {
      allowMicrophone = () => resolve({ getTracks: () => [] });
    }),
);

beforeEach(() => {
  FakeRecorder.made = [];
  getUserMedia.mockClear();
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('AudioContext', undefined);
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ text: 'hello' })));
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
});
afterEach(() => {
  Reflect.deleteProperty(navigator, 'mediaDevices');
  vi.unstubAllGlobals();
});

it('gives the words back with what the app answered when the recording was asked for', async () => {
  let onScreen = 'first';
  const onText = vi.fn();
  const { result } = renderHook(() =>
    useDictation({ begin: () => onScreen, onText, onError: () => {}, maxBytes: 0 }),
  );
  act(() => result.current.toggle());
  onScreen = 'second';
  await act(async () => allowMicrophone());
  expect(result.current.state).toBe('recording');
  await act(async () => result.current.toggle());
  expect(onText.mock.calls).toEqual([['hello', 'first']]);
});

it.each([
  ['cannot record it', true],
  ['cannot even be asked', false],
])('turns the microphone off where the browser %s', async (_name, canAsk) => {
  const stop = vi.fn();
  getUserMedia.mockResolvedValueOnce({ getTracks: () => [{ stop }] });
  vi.stubGlobal(
    'MediaRecorder',
    class {
      static isTypeSupported = () => {
        if (canAsk) return true;
        throw new Error('NotSupportedError');
      };
      constructor() {
        throw new Error('NotSupportedError');
      }
    },
  );
  const onError = vi.fn();
  const { result } = renderHook(() => useDictation({ onText: () => {}, onError, maxBytes: 0 }));
  await act(async () => result.current.toggle());
  expect(stop).toHaveBeenCalledTimes(1);
  expect(onError.mock.calls).toEqual([['Recording failed to start']]);
  expect(result.current.state).toBe('idle');
});

it('starts one recording, however often it is asked for while the microphone is', async () => {
  const { result } = renderHook(() =>
    useDictation({ onText: () => {}, onError: () => {}, maxBytes: 0 }),
  );
  act(() => result.current.toggle());
  act(() => result.current.toggle());
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  await act(async () => allowMicrophone());
  expect(FakeRecorder.made).toHaveLength(1);
  expect(result.current.state).toBe('recording');
});
