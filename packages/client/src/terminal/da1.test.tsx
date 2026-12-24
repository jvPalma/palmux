// Who answers a primary device-attributes query (`CSI c`): the server, whenever it says it does.
// tmux learns that it may send images from that one reply, and a reply from the window depends on a
// window being attached and not replaying, so with a server that answers, this side must be silent
// in every state. On a server that does not, the window still has to answer.
//
// Real xterm through `useTerminal`, with the image addon loaded and not, because both of them
// register an answer of their own.

import type { Ref } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { loadImageModule } from './image-module';
import { useTerminal, type UseTerminalResult } from './useTerminal';
import { DEFAULTS } from '../settings/settings';

let term: UseTerminalResult | null = null;
let sent: string[] = [];

interface HarnessProps {
  images: boolean;
  answersDa1Ref?: { current: boolean };
}
const Harness = ({ images, answersDa1Ref }: HarnessProps) => {
  const result = useTerminal({
    settings: { ...DEFAULTS, inlineImages: images },
    onData: (data) => sent.push(data),
    ...(answersDa1Ref ? { answersDa1Ref } : {}),
  });
  term = result;
  return <div ref={result.ref as Ref<HTMLDivElement>} />;
};

const query = async (bytes: string): Promise<string[]> => {
  sent = [];
  await act(() => new Promise<void>((resolve) => term?.instance?.write(bytes, resolve)));
  return sent;
};

beforeAll(loadImageModule);
afterEach(() => {
  cleanup();
  term = null;
});

const XTERM_DA1 = '\x1b[?1;2c';
const ADDON_DA1 = '\x1b[?62;4;9;22c';

describe.each([
  ['with the image addon', true, ADDON_DA1],
  ['without it', false, XTERM_DA1],
])('a primary device-attributes query, %s', (_name, images, own) => {
  it.each(['\x1b[c', '\x1b[0c'])(
    'gets no answer here when the server answers (%j)',
    async (bytes) => {
      render(<Harness images={images} answersDa1Ref={{ current: true }} />);
      expect(await query(bytes)).toEqual([]);
    },
  );

  it.each(['\x1b[c', '\x1b[0c'])('gets one answer when the server does not (%j)', async (bytes) => {
    render(<Harness images={images} answersDa1Ref={{ current: false }} />);
    expect(await query(bytes)).toEqual([own]);
  });

  it('gets it while xterm takes no input, as on a phone', async () => {
    render(<Harness images={images} answersDa1Ref={{ current: false }} />);
    term!.instance!.options.disableStdin = true;
    expect(await query('\x1b[c')).toEqual([own]);
  });

  it('gets one answer from a caller that never says', async () => {
    render(<Harness images={images} />);
    expect(await query('\x1b[c')).toEqual([own]);
  });

  // The server says so in its first message, after the terminal exists.
  it('stops being answered here once the server says it answers', async () => {
    const answersDa1Ref = { current: false };
    render(<Harness images={images} answersDa1Ref={answersDa1Ref} />);
    expect(await query('\x1b[c')).toEqual([own]);
    answersDa1Ref.current = true;
    expect(await query('\x1b[c')).toEqual([]);
  });

  it('leaves the secondary query to xterm', async () => {
    render(<Harness images={images} answersDa1Ref={{ current: true }} />);
    const replies = await query('\x1b[>c');
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatch(/^\x1b\[>[\d;]+c$/);
  });
});

// xterm asks the newest handler first, and the addon registers one each time it is loaded.
it('stays silent while inline images are switched off and on again', async () => {
  const answersDa1Ref = { current: true };
  const view = render(<Harness images={false} answersDa1Ref={answersDa1Ref} />);
  for (const images of [true, false, true]) {
    view.rerender(<Harness images={images} answersDa1Ref={answersDa1Ref} />);
    expect(await query('\x1b[c'), `images ${images}`).toEqual([]);
  }
});
