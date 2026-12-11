// The editor chunk failing to load (a deploy replaced its hashed file, the network dropped) must not
// hide what the server said about the file. A 413 or 415 is the file's own answer whatever happens
// to Monaco, and it is what puts FilePane's panel up with its Download. Its own file, because
// EditorPane.test.tsx mocks ./monaco-loader module-wide with a working editor.

import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorPane } from './EditorPane';

vi.mock('./monaco-loader', () => {
  throw new Error('Failed to fetch dynamically imported module: /assets/monaco-old.js');
});

afterEach(() => vi.unstubAllGlobals());

const answer = (status: number, body: unknown) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({ ok: status === 200, status, json: async () => body })),
  );

describe('a file while the editor chunk cannot load', () => {
  it.each([
    [415, 'binary file'],
    [413, 'file is 9000000 bytes; the editor limit is 52428800'],
  ])('reports a %i refusal to its host', async (status, error) => {
    answer(status, { error });
    const onUnreadable = vi.fn();
    render(
      <EditorPane
        tabId="/p/a.bin"
        filePath="/p/a.bin"
        active
        onDirtyChange={vi.fn()}
        onUnreadable={onUnreadable}
      />,
    );
    await waitFor(() => expect(onUnreadable).toHaveBeenCalledWith(error));
    expect(onUnreadable).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId('editor-load-error')).toHaveTextContent(error);
  });

  it('still fails loud, and not as unreadable, for a text file it cannot open', async () => {
    answer(200, { text: 'hello' });
    const onUnreadable = vi.fn();
    render(
      <EditorPane
        tabId="/p/a.txt"
        filePath="/p/a.txt"
        active
        onDirtyChange={vi.fn()}
        onUnreadable={onUnreadable}
      />,
    );
    // vitest wraps the factory's throw in a message of its own, so the text is not pinned here.
    expect((await screen.findByTestId('editor-load-error')).textContent).not.toBe('');
    expect(onUnreadable).not.toHaveBeenCalled();
  });
});
