// Kitty graphics in the terminal, and what every protocol may keep in memory on a phone.
//
// Real xterm and the real addon through `useTerminal`, so the options under test are the ones a pane
// gets. happy-dom has no fonts and no pixels: a cell is declared to be 10×20, a decoded bitmap is an
// object with a size, and what lands on the image layer is read from the `drawImage` calls.

import type { Ref } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadImageModule } from './image-module';
import { useTerminal, type UseTerminalResult } from './useTerminal';
import { DEFAULTS } from '../settings/settings';

const FULL_CELL = { width: 10, height: 20 };
const CELL = { ...FULL_CELL };
const MB = 1_000_000;

let term: UseTerminalResult | null = null;
let sent: string[] = [];
let drawn: { x: number; y: number; width: number; height: number }[] = [];

class StubBitmap {
  constructor(
    public width: number,
    public height: number,
  ) {}
  public close(): void {}
}

class StubImageData {
  constructor(
    public data: Uint8ClampedArray,
    public width: number,
    public height: number,
  ) {}
}

const bitmapOf = async (
  source: Blob | { width: number; height: number },
  ...rest: unknown[]
): Promise<StubBitmap> => {
  const options = rest[0] as { resizeWidth?: number; resizeHeight?: number } | undefined;
  if (!(source instanceof Blob)) {
    return new StubBitmap(
      options?.resizeWidth ?? source.width,
      options?.resizeHeight ?? source.height,
    );
  }
  const header = new DataView(await source.arrayBuffer());
  return new StubBitmap(header.getUint32(16), header.getUint32(20));
};

beforeAll(loadImageModule);
beforeEach(() => {
  sent = [];
  drawn = [];
  Object.assign(CELL, FULL_CELL);
  const measureText = () => ({
    width: CELL.width,
    fontBoundingBoxAscent: CELL.height,
    fontBoundingBoxDescent: 0,
  });
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      public getContext = () => ({ font: '', measureText });
    },
  );
  vi.stubGlobal('ImageBitmap', StubBitmap);
  vi.stubGlobal('ImageData', StubImageData);
  vi.stubGlobal('createImageBitmap', bitmapOf);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
    this: HTMLCanvasElement,
    kind: string,
  ) {
    if (kind !== '2d') return null;
    return {
      canvas: this,
      font: '',
      measureText,
      clearRect: () => {},
      fillRect: () => {},
      putImageData: () => {},
      drawImage: (_image: unknown, ...at: number[]) => {
        if (!this.classList.contains('xterm-image-layer-top')) return;
        const [x = 0, y = 0, width = 0, height = 0] = at.slice(-4);
        drawn.push({ x, y, width, height });
      },
    } as unknown as CanvasRenderingContext2D;
  } as typeof HTMLCanvasElement.prototype.getContext);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  term = null;
});

const Harness = ({ mobile, fontSize = 14 }: { mobile: boolean; fontSize?: number }) => {
  const result = useTerminal({
    settings: { ...DEFAULTS, inlineImages: true, mobileMode: mobile ? 'on' : 'off', fontSize },
    onData: (data) => sent.push(data),
  });
  term = result;
  // The fit reads the host's computed size, and an empty one leaves a two-column terminal.
  return <div ref={result.ref as Ref<HTMLDivElement>} style={{ width: 1000, height: 480 }} />;
};

const write = (data: string): Promise<void> =>
  act(() => new Promise<void>((resolve) => term?.instance?.write(data, resolve)));

const line = (row: number): string | undefined =>
  term?.instance?.buffer.active.getLine(row)?.translateToString(true);

interface Decoder {
  _mem?: { buffer: ArrayBuffer } | null;
}
interface Handlers {
  kitty: {
    _pendingTransmissions: Map<number, { decoder: Decoder }>;
    _kittyStorage: {
      images: ReadonlyMap<number, { data: Blob }>;
      _physicalStorageIds: ReadonlyMap<number, { kittyId: number; placementId: number }>;
      reset(): void;
      _virtualPlacements: Map<number, Map<number, { cols: number; rows: number }>>;
    };
  };
  iip: { _dec: Decoder };
  sixel: { _dec?: { memoryUsage: number } };
}
/** The addon's three stores. Nothing public reports them, and their sum is the contract. */
interface Stores {
  _storage: {
    getUsage(): number;
    getLimit(): number;
    deleteImage(id: number): void;
    _images: Map<number, unknown>;
  };
  _handlers: { get<K extends keyof Handlers>(protocol: K): Handlers[K] };
}
const stores = (): Stores => {
  const xterm = term?.instance as unknown as
    | { _addonManager: { _addons: { instance: object }[] } }
    | undefined;
  const addon = xterm?._addonManager._addons.find(({ instance }) => '_handlers' in instance);
  return addon?.instance as Stores;
};
const kitty = () => stores()._handlers.get('kitty');

/** What each protocol holds for an image that is still arriving. */
const arriving = () => {
  const { _handlers } = stores();
  const bytes = (decoder: Decoder) => decoder._mem?.buffer.byteLength ?? 0;
  return {
    kitty: [...kitty()._pendingTransmissions.values()]
      .map(({ decoder }) => bytes(decoder))
      .reduce((total, size) => total + size, 0),
    iip: bytes(_handlers.get('iip')._dec),
    sixel: _handlers.get('sixel')._dec?.memoryUsage ?? 0,
  };
};

const held = () => {
  const { _kittyStorage } = kitty();
  const sum = (sizes: number[]) => sizes.reduce((total, size) => total + size, 0);
  return {
    decoded: stores()._storage.getUsage() * MB,
    retained: sum([..._kittyStorage.images.values()].map(({ data }) => data.size)),
    pending: sum(Object.values(arriving())),
  };
};

const base64 = (bytes: Uint8Array): string => {
  let binary = '';
  for (let at = 0; at < bytes.length; at += 8192) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
  }
  return btoa(binary);
};

/** As much of a PNG as anything here reads: the signature and the size. */
const png = (width: number, height: number): string => {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return base64(bytes);
};

const command = (keys: string, payload = ''): string => `\x1b_G${keys};${payload}\x1b\\`;
/** With no payload, and so with no `;`. */
const bare = (keys: string): string => `\x1b_G${keys}\x1b\\`;

/** A 2×2 block of placeholder cells for image 31, as tmux redraws it: text, at any position. */
const DIACRITICS = ['\u0305', '\u030d'];
const placeholders = (row: number, col: number, colour = '38;5;31'): string =>
  DIACRITICS.map(
    (down, y) =>
      `\x1b[${row + y};${col}H\x1b[${colour}m` +
      DIACRITICS.map((across) => `\u{10eeee}${down}${across}`).join('') +
      '\x1b[39m',
  ).join('');

/** The cells the drawing covers, as `row,col` from 1. */
const cellsDrawn = (): string[] => {
  const cells = new Set<string>();
  for (const { x, y, width, height } of drawn) {
    for (let top = y; top < y + height; top += CELL.height) {
      for (let left = x; left < x + width; left += CELL.width) {
        cells.add(`${Math.round(top / CELL.height) + 1},${Math.round(left / CELL.width) + 1}`);
      }
    }
  }
  return [...cells].sort();
};

describe('Kitty graphics', () => {
  it('answers a support query', async () => {
    render(<Harness mobile={false} />);
    await write(command('i=31,s=1,v=1,a=q,t=d,f=24', 'AAAA'));
    expect(sent).toEqual(['\x1b_Gi=31;OK\x1b\\']);
  });

  it('refuses to read a file, and draws nothing', async () => {
    render(<Harness mobile={false} />);
    await write(command('i=31,a=T,t=f,f=100', btoa('/etc/hostname')) + 'after');
    expect(sent).toEqual(['\x1b_Gi=31;ENOTSUP:file transmission unavailable\x1b\\']);
    expect(held()).toEqual({ decoded: 0, retained: 0, pending: 0 });
    expect(line(0)).toBe('after');
  });

  it('goes on after an image that the browser cannot decode', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    render(<Harness mobile={false} />);
    await write(command('i=31,a=T,f=100', png(10, 20)) + 'after');
    expect(sent).toEqual(['\x1b_Gi=31;EINVAL:image rendering failed\x1b\\']);
    expect(line(0)).toBe('after');
  });

  it('goes on after an iTerm2 image that the browser cannot decode', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Harness mobile={false} />);
    await write(`\x1b]1337;File=inline=1;size=33:${png(10, 20)}\x07after`);
    expect(line(0)).toBe('after');
  });

  it.each(['t', 's'])('refuses the medium t=%s', async (medium) => {
    render(<Harness mobile={false} />);
    await write(command(`i=31,a=T,t=${medium},f=100`, btoa('/tmp/tty-graphics-protocol')));
    expect(sent).toEqual(['\x1b_Gi=31;EINVAL:unsupported transmission medium\x1b\\']);
    expect(held()).toEqual({ decoded: 0, retained: 0, pending: 0 });
  });

  it('draws a virtual placement at its placeholder cells, and follows them', async () => {
    render(<Harness mobile={false} />);
    await write(command('i=31,a=T,U=1,c=2,r=2,f=100,q=2', png(20, 40)));
    expect([...kitty()._kittyStorage._virtualPlacements.get(31)!.values()]).toMatchObject([
      { cols: 2, rows: 2 },
    ]);
    expect(sent).toEqual([]);

    await write(placeholders(2, 3));
    await vi.waitFor(() => expect(cellsDrawn()).toEqual(['2,3', '2,4', '3,3', '3,4']));

    // What a tmux window switch is from here: the screen is cleared, and the text comes back.
    await write('\x1b[2J');
    drawn = [];
    await write(placeholders(5, 7));
    await vi.waitFor(() => expect(cellsDrawn()).toEqual(['5,7', '5,8', '6,7', '6,8']));
  });

  // tmux writes the first sixteen colours of the palette in their short form, whatever a program sent.
  it.each([
    [7, '37'],
    [8, '90'],
    [9, '91'],
    [15, '97'],
  ])('finds image %i by the colour tmux gives it, %s', async (id, colour) => {
    render(<Harness mobile={false} />);
    await write(command(`i=${id},a=T,U=1,c=2,r=2,f=100,q=2`, png(20, 40)));
    await write(placeholders(2, 3, colour));
    await vi.waitFor(() => expect(cellsDrawn()).toEqual(['2,3', '2,4', '3,3', '3,4']));
  });

  it.each([
    ['of a file it may delete', 'i=7,a=T,t=t,f=100', btoa('/tmp/x'), true],
    ['of shared memory', 'i=7,a=T,t=s,f=100', btoa('/x'), true],
    ['of a file for placeholder cells', 'i=7,a=T,U=1,c=2,r=2,t=t,f=100', btoa('/tmp/x'), true],
    ['of nothing', 'i=7,a=T,f=100', '', false],
  ])('does not draw the image an id had for a transfer %s', async (_name, keys, payload, told) => {
    render(<Harness mobile={false} />);
    await write(command('i=7,a=t,f=100', png(20, 40)));
    expect(sent).toEqual(['\x1b_Gi=7;OK\x1b\\']);
    sent = [];
    await write(command(keys, payload) + 'after');
    expect(sent).toEqual(told ? ['\x1b_Gi=7;EINVAL:unsupported transmission medium\x1b\\'] : []);
    expect(held().decoded).toBe(0);
    expect(kitty()._kittyStorage._virtualPlacements.size).toBe(0);
    expect(line(0)).toBe('after');
  });
});

describe('the images a program shows with and without an id', () => {
  const show = (keys: string) => write(command(`${keys},f=100,q=2`, png(10, 20)));
  const placements = () => stores()._storage._images.size;

  it('keeps the image of an id when another arrives without one', async () => {
    render(<Harness mobile={false} />);
    await show('i=1,a=T');
    await show('a=T');
    await show('a=T');
    expect(placements()).toBe(3);
    expect(kitty()._kittyStorage.images.has(1)).toBe(true);
    await write(command('a=p,i=1'));
    expect(sent).toEqual(['\x1b_Gi=1;OK\x1b\\']);
    expect(placements()).toBe(4);
  });

  it.each([
    ['its placements are deleted', 'a=d,d=i,i=7', 1],
    ['it is deleted', 'a=d,d=I,i=7', 0],
    ['another image takes its id', 'i=7,a=t,f=100,q=2', 1],
  ])('takes every placement of an image off the screen when %s', async (_name, keys, files) => {
    render(<Harness mobile={false} />);
    await show('i=7,a=T');
    await write(command('a=p,i=7,q=2') + command('a=p,i=7,q=2'));
    await show('i=8,a=T');
    expect(placements()).toBe(4);
    await write(command(keys, keys.includes('a=t') ? png(10, 20) : ''));
    expect(placements()).toBe(1);
    expect([...kitty()._kittyStorage.images.keys()].filter((id) => id === 7)).toHaveLength(files);
  });

  it('takes every placement off the screen when all are deleted', async () => {
    render(<Harness mobile={false} />);
    await show('i=7,a=T');
    await write(command('a=p,i=7,q=2') + command('a=d'));
    expect(placements()).toBe(0);
  });

  it('keeps the file of an image while one of its placements is left', async () => {
    render(<Harness mobile={false} />);
    await show('i=7,a=T');
    await write(command('a=p,i=7,q=2'));
    const [first] = stores()._storage._images.keys();
    stores()._storage.deleteImage(first!);
    await write(command('a=d,d=i,i=7'));
    expect(placements()).toBe(0);
    expect(kitty()._kittyStorage.images.has(7)).toBe(true);
  });

  /** Image 7, one cell each: placement 1 at 2,3, placement 2 at 4,6 and one with no id at 6,9. */
  const placeThree = async () => {
    const [head, tail] = [png(10, 20).slice(0, 20), png(10, 20).slice(20)];
    await write(`\x1b[2;3H${command('i=7,a=T,p=1,f=100,q=2,m=1', head)}${command('m=0', tail)}`);
    await write(`\x1b[4;6H${command('a=p,i=7,p=2,q=2')}`);
    await write(`\x1b[6;9H${command('a=p,i=7,q=2')}`);
  };
  const redrawn = (cells: string[]) => {
    drawn = [];
    term?.instance?.refresh(0, term.instance.rows - 1);
    return vi.waitFor(() => expect(cellsDrawn()).toEqual(cells));
  };

  it.each([
    ['d=i,i=7,p=1', ['4,6', '6,9']],
    ['d=I,i=7,p=2', ['2,3', '6,9']],
    ['d=i,i=7,p=3', ['2,3', '4,6', '6,9']],
    ['d=i,i=8,p=1', ['2,3', '4,6', '6,9']],
  ])('takes only the placement a deletion names off the screen (%s)', async (keys, left) => {
    render(<Harness mobile={false} />);
    await placeThree();
    await redrawn(['2,3', '4,6', '6,9']);
    await write(command(`a=d,${keys}`));
    expect(placements()).toBe(left.length);
    await redrawn(left);
    expect(kitty()._kittyStorage.images.has(7)).toBe(true);
  });

  it('moves a placement that is shown again under its id, and only that one', async () => {
    render(<Harness mobile={false} />);
    await placeThree();
    const before = held();
    await write(`\x1b[8;12H${command('a=p,i=7,p=1,q=2')}`);
    expect(placements()).toBe(3);
    expect(held()).toEqual(before);
    await redrawn(['4,6', '6,9', '8,12']);
    // With no id of its own each one is another.
    await write(`\x1b[9;1H${command('a=p,i=7,q=2')}`);
    await redrawn(['4,6', '6,9', '8,12', '9,1']);
  });

  /**
   * A cell that shows placement `id` of image 7: the colour names the image, the underline's the
   * placement. It is underlined as well, because xterm keeps no underline colour for a cell that is not.
   */
  const cellOf = (id: number, row: number, col: number): string =>
    `\x1b[${row};${col}H\x1b[4;38;5;7;58;5;${id}m\u{10eeee}\u0305\u0305\x1b[0m`;

  it('moves a placement on the screen to its placeholder cells, and only that one', async () => {
    render(<Harness mobile={false} />);
    await placeThree();
    const before = held();
    await write(command('a=p,i=7,p=1,U=1,c=1,r=1,q=2') + cellOf(1, 8, 2));
    expect(held()).toEqual(before);
    await redrawn(['4,6', '6,9', '8,2']);
  });

  it('moves a placement from its placeholder cells to the screen, and only that one', async () => {
    render(<Harness mobile={false} />);
    await show('i=7,a=t');
    await write(command('a=p,i=7,p=1,U=1,c=1,r=1,q=2') + command('a=p,i=7,p=2,U=1,c=1,r=1,q=2'));
    await write(cellOf(1, 8, 2) + cellOf(2, 9, 4));
    await redrawn(['8,2', '9,4']);
    await write(`\x1b[2;3H${command('a=p,i=7,p=1,q=2')}`);
    await redrawn(['2,3', '9,4']);
  });

  it('keeps a placement that has no id beside the one its image gets at placeholder cells', async () => {
    render(<Harness mobile={false} />);
    await placeThree();
    await write(command('a=p,i=7,U=1,c=1,r=1,q=2') + cellOf(0, 8, 2));
    await redrawn(['2,3', '4,6', '6,9', '8,2']);
    await write(`\x1b[9;1H${command('a=p,i=7,q=2')}`);
    await redrawn(['2,3', '4,6', '6,9', '8,2', '9,1']);
  });

  it('leaves a placement where it is when the one to take its place is refused', async () => {
    render(<Harness mobile={false} />);
    await placeThree();
    await write(command('a=p,i=7,p=1,U=1,c=1,r=1,x=999') + cellOf(1, 8, 2));
    await redrawn(['2,3', '4,6', '6,9']);
    await write(command('a=p,i=7,p=5,U=1,c=1,r=1,q=2') + cellOf(5, 8, 2));
    await write(`\x1b[9;1H${command('a=p,i=7,p=5,x=999')}`);
    await redrawn(['2,3', '4,6', '6,9', '8,2']);
    expect(sent).toEqual([
      '\x1b_Gi=7,p=1;EINVAL:image rendering failed\x1b\\',
      '\x1b_Gi=7,p=5;EINVAL:image rendering failed\x1b\\',
    ]);
  });

  it('forgets the file of an image with the last placement that is deleted', async () => {
    render(<Harness mobile={false} />);
    await show('i=7,a=T,p=1');
    await write(command('a=p,i=7,p=2,q=2') + command('a=d,d=I,i=7,p=1'));
    expect([placements(), kitty()._kittyStorage.images.has(7)]).toEqual([1, true]);
    await write(command('a=d,d=I,i=7,p=2'));
    expect([placements(), kitty()._kittyStorage.images.has(7)]).toEqual([0, false]);
  });

  it('keeps no record of a placement that was evicted or reset', async () => {
    render(<Harness mobile={false} />);
    await placeThree();
    const { _physicalStorageIds: records } = kitty()._kittyStorage;
    const named = () => [...records.values()].map(({ placementId }) => placementId);
    expect(named()).toEqual([1, 2, 0]);
    const [first] = stores()._storage._images.keys();
    stores()._storage.deleteImage(first!);
    expect(named()).toEqual([2, 0]);
    kitty()._kittyStorage.reset();
    expect(named()).toEqual([]);
  });
});

// What `chafa -f kitty` 1.14 prints for a 2×2 picture: the keys come in a chunk of their own and so does
// the end, neither with a `;`. Other programs send the same chunks with one.
describe('a transfer that opens and closes with no payload', () => {
  const pixels = base64(new Uint8Array(16 * 8 * 4).fill(255));

  it('is drawn', async () => {
    render(<Harness mobile={false} />);
    await write(bare('a=T,f=32,s=16,v=8,c=2,r=1,m=1') + command('m=1', pixels) + bare('m=0'));
    expect(held()).toMatchObject({ retained: 16 * 8 * 4, pending: 0 });
    await vi.waitFor(() => expect(cellsDrawn()).toEqual(['1,1', '1,2']));
  });

  it('is drawn at its placeholder cells, as it comes through tmux', async () => {
    render(<Harness mobile={false} />);
    await write(
      bare('a=T,U=1,q=2,f=32,s=16,v=8,c=2,r=1,i=31,m=1') + command('m=1', pixels) + bare('m=0'),
    );
    expect(kitty()._pendingTransmissions.size).toBe(0);
    await write(placeholders(2, 3));
    await vi.waitFor(() => expect(cellsDrawn()).toEqual(['2,3', '2,4']));
    expect(sent).toEqual([]);
  });

  describe.each([
    ['no separator', bare],
    ['a separator', (keys: string) => command(keys)],
  ])('with %s in its empty chunks', (_name, empty) => {
    const open = empty('a=T,i=7,f=24,s=1,v=1,m=1');

    it.each([
      ['all of it in the last chunk', open + command('m=0', 'AAAA')],
      [
        'empty chunks around the one with the pixel',
        open + empty('m=1') + command('m=1', 'AAAA') + empty('m=1') + empty('m=0'),
      ],
    ])('is drawn wherever the output is cut, %s', async (_what, transfer) => {
      render(<Harness mobile={false} />);
      for (let cut = 0; cut < transfer.length; cut += 1) {
        sent = [];
        await write(transfer.slice(0, cut));
        await write(transfer.slice(cut));
        expect(sent, `cut at ${cut}`).toEqual(['\x1b_Gi=7;OK\x1b\\']);
        expect(held(), `cut at ${cut}`).toEqual({ decoded: 4, retained: 3, pending: 0 });
        await write(command('a=d,d=I,i=7'));
      }
    });
  });

  it('leaves the other commands with no payload as they were', async () => {
    render(<Harness mobile={false} />);
    await write(bare('i=31,a=T,f=32,s=16,v=8') + bare('i=31,I=2,a=T,m=1') + bare('m=0'));
    await write(bare('i=31,a=T,t=f,m=1'));
    expect(sent).toEqual([
      '\x1b_Gi=31;EINVAL:unsupported action\x1b\\',
      '\x1b_Gi=31;EINVAL:cannot specify both i and I keys\x1b\\',
      '\x1b_Gi=31;EINVAL:unsupported action\x1b\\',
    ]);
    await write(bare('i=32,a=T,f=32,s=16,v=8,m=1') + bare('a=d,d=I,i=32'));
    expect(held()).toMatchObject({ decoded: 0, retained: 0 });
  });
});

// `chafa` 1.14 encodes every 512 bytes of the pixels on their own, so each chunk ends in the padding
// that ends a base64 text.
describe('a transfer whose every chunk is padded', () => {
  const noise = (length: number): Uint8Array<ArrayBuffer> => {
    const bytes = new Uint8Array(length);
    let state = 1;
    for (let at = 0; at < length; at += 1) {
      state = (state * 48271) % 2147483647;
      bytes[at] = state;
    }
    return bytes;
  };
  const transfer = (keys: string, bytes: Uint8Array, size = 512): string => {
    let out = bare(`${keys},m=1`);
    for (let at = 0; at < bytes.length; at += size) {
      out += command('m=1', base64(bytes.subarray(at, at + size)));
    }
    return out + bare('m=0');
  };
  /** A boolean, because a difference would print megabytes. */
  const isKept = async (bytes: Uint8Array): Promise<boolean> => {
    const [image] = kitty()._kittyStorage.images.values();
    if (!image) return false;
    return base64(new Uint8Array(await image.data.arrayBuffer())) === base64(bytes);
  };
  const picture = noise(48 * 24 * 4);

  it('is drawn, byte for byte', async () => {
    render(<Harness mobile={false} />);
    expect(base64(picture.subarray(0, 512))).toMatch(/^[^=]{683}=$/);
    await write(transfer('a=T,f=32,s=48,v=24,c=6,r=3', picture));
    expect(await isKept(picture)).toBe(true);
    expect(held().pending).toBe(0);
    await vi.waitFor(() => expect(cellsDrawn()).toHaveLength(6 * 3));
  });

  it('is drawn at its placeholder cells, as it comes through tmux', async () => {
    render(<Harness mobile={false} />);
    await write(transfer('a=T,U=1,q=2,f=32,s=24,v=48,c=2,r=2,i=10', picture));
    expect(await isKept(picture)).toBe(true);
    await write(placeholders(2, 3, '92'));
    await vi.waitFor(() => expect(cellsDrawn()).toEqual(['2,3', '2,4', '3,3', '3,4']));
    expect(sent).toEqual([]);
  });

  // The decoder works through long input in blocks and only finishes the end of it by itself. The
  // first size is chafa's, the second one leaves one byte over, and the last one leaves none.
  it.each([
    [512, 400],
    [100_000, 5],
    [99_999, 5],
  ])('keeps every byte of chunks of %i', async (size, count) => {
    render(<Harness mobile={false} />);
    const bytes = noise(size * count);
    await write(transfer(`i=9,a=t,f=32,s=${size / 4},v=${count}`, bytes, size));
    expect(await isKept(bytes)).toBe(true);
    expect(sent).toEqual(['\x1b_Gi=9;OK\x1b\\']);
  });

  it.each([
    ['no separator', bare],
    ['a separator', (keys: string) => command(keys)],
  ])('keeps every byte with empty chunks in between, with %s', async (_name, empty) => {
    render(<Harness mobile={false} />);
    const bytes = noise(512 * 5);
    const chunks = [0, 1, 2, 3, 4].map((at) =>
      command('m=1', base64(bytes.subarray(at * 512, (at + 1) * 512))),
    );
    await write(
      empty('i=9,a=t,f=32,s=128,v=5,m=1') + chunks.join(empty('m=1').repeat(2)) + empty('m=0'),
    );
    expect(await isKept(bytes)).toBe(true);
    expect(sent).toEqual(['\x1b_Gi=9;OK\x1b\\']);
  });

  it('stays inside the room a transfer has on a phone', async () => {
    render(<Harness mobile />);
    const chunk = command('m=1', base64(new Uint8Array(100_000)));
    await write(bare('i=9,a=T,f=32,s=1000,v=2000,m=1'));
    for (let piece = 0; piece < 59; piece += 1) {
      await write(chunk);
      expect(held().pending).toBeGreaterThanOrEqual((piece + 1) * 100_000);
      expect(held().pending).toBeLessThanOrEqual(10 * MB);
    }
    // The next one is over the size of one image, and the transfer goes with all it held.
    await write(chunk);
    expect(held().pending).toBe(0);
  });

  it('still refuses padding inside a chunk', async () => {
    render(<Harness mobile={false} />);
    await write(
      bare('i=9,a=T,f=32,s=1,v=1,m=1') + command('m=1', 'AA==AAAAAAA=') + bare('m=0') + 'after',
    );
    expect(sent).toEqual(['\x1b_Gi=9;EINVAL:invalid base64 data\x1b\\']);
    expect(held()).toEqual({ decoded: 0, retained: 0, pending: 0 });
    expect(line(0)).toBe('after');
  });
});

// What a pane does before it shows another terminal. `Terminal.reset()` alone leaves the files, their
// virtual placements and what is arriving, none of which hangs on the buffer.
describe('forgetting the images of a terminal', () => {
  const forget = () => {
    term?.instance?.reset();
    term?.clearImages();
  };

  it('leaves nothing for the placeholder cells of the next one', async () => {
    render(<Harness mobile={false} />);
    await write(command('i=31,a=T,U=1,c=2,r=2,f=100,q=2', png(20, 40)));
    await write(command('i=32,a=T,f=32,s=10,v=10,m=1,q=2', 'AAAA'));
    expect(kitty()._pendingTransmissions.size).toBe(1);
    forget();
    expect(held()).toEqual({ decoded: 0, retained: 0, pending: 0 });
    expect(kitty()._kittyStorage._virtualPlacements.size).toBe(0);

    drawn = [];
    await write(placeholders(2, 3));
    expect(cellsDrawn()).toEqual([]);
  });
});

describe('image memory on a phone', () => {
  it('drops an image over the pixel limit and keeps the terminal working', async () => {
    render(<Harness mobile />);
    await write(command('i=31,a=T,f=100', png(4000, 4000)) + 'after');
    expect(sent).toEqual(['\x1b_Gi=31;EINVAL:image rendering failed\x1b\\']);
    expect(held().decoded).toBe(0);
    expect(drawn).toEqual([]);
    expect(line(0)).toBe('after');
  });

  it('still decodes and draws a small Kitty image', async () => {
    render(<Harness mobile />);
    await write(command('i=31,a=T,f=100', png(10, 10)));
    expect(sent).toEqual(['\x1b_Gi=31;OK\x1b\\']);
    expect(held().decoded).toBe(10 * 10 * 4);
    await vi.waitFor(() => expect(cellsDrawn()).toEqual(['1,1']));
  });

  it('keeps SIXEL images just under the pixel limit inside the decoded store', async () => {
    render(<Harness mobile />);
    const [width, bands] = [2000, 199];
    const sixel = `\x1bPq"1;1;${width};${bands * 6}#0;2;100;0;0${`#0!${width}~-`.repeat(bands)}\x1b\\`;
    for (let image = 0; image < 3; image += 1) {
      await write(sixel);
      const { decoded } = held();
      expect(decoded).toBe(width * bands * 6 * 4);
      expect(decoded).toBeLessThanOrEqual(stores()._storage.getLimit() * MB);
    }
  });

  // The decoder's own limit counts what each band holds, and the image is as wide as the widest.
  it('drops a SIXEL image whose one wide band takes it over the pixel limit', async () => {
    render(<Harness mobile />);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await write(`\x1bPq#0;2;100;0;0#0!2048~-${'#0~-'.repeat(299)}\x1b\\after`);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('SIXEL: image exceeds pixel limit'));
    expect(held().decoded).toBe(0);
    expect(drawn).toEqual([]);
    expect(line(0)).toBe('after');
  });

  it('holds decoded, retained and arriving images to 30 MB together', async () => {
    const { rerender } = render(<Harness mobile />);
    const total = () => {
      const { decoded, retained, pending } = held();
      return decoded + retained + pending;
    };

    // 1000×800 RGBA is 3.2 MB, both as the file that is kept and as the pixels that are drawn, so
    // three fill a store and the rest push the oldest out.
    const pixels = base64(new Uint8Array(1000 * 800 * 4));
    for (const id of [1, 2, 3, 4, 5, 6]) {
      await write(`${command(`i=${id},a=T,f=32,s=1000,v=800,q=2`, pixels)}\r\n`);
      expect(total()).toBeLessThanOrEqual(30 * MB);
    }
    expect(held()).toEqual({ decoded: 9.6 * MB, retained: 9.6 * MB, pending: 0 });

    // A pinch to a smaller font, and every image looked at in it.
    drawn = [];
    Object.assign(CELL, { width: 9, height: 18 });
    rerender(<Harness mobile fontSize={12} />);
    act(() => term?.instance?.scrollToTop());
    for (let page = 0; page < 8; page += 1) {
      await write('');
      await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      act(() => term?.instance?.scrollPages(1));
    }
    expect(Math.max(...drawn.map(({ width }) => width))).toBe(900);
    expect(held()).toEqual({ decoded: 9.6 * MB, retained: 9.6 * MB, pending: 0 });

    // The largest file a phone accepts, in pieces, and never finished.
    const chunk = 'A'.repeat(400_000);
    for (let piece = 0; piece < 20; piece += 1) {
      await write(command(piece === 0 ? 'i=7,a=T,f=32,s=1500,v=1000,m=1,q=2' : 'm=1', chunk));
      expect(kitty()._pendingTransmissions.size).toBe(1);
      expect(held().pending).toBeGreaterThanOrEqual((piece + 1) * chunk.length);
      expect(total()).toBeLessThanOrEqual(30 * MB);
    }
    expect(held()).toMatchObject({ decoded: 9.6 * MB, retained: 9.6 * MB });
  });

  // Each protocol has a decoder of its own, and a program can leave one open in every one of them.
  describe('with images of several protocols arriving', () => {
    const osc = (data: string): string => `\x1b]1337;${data}\x07`;
    const openKitty = async (id: number): Promise<void> => {
      await write(command(`i=${id},a=T,f=32,s=1500,v=1000,m=1`, 'A'.repeat(400_000)));
      for (let piece = 1; piece < 20; piece += 1) await write(command('m=1', 'A'.repeat(400_000)));
    };
    const openIip = async (): Promise<void> => {
      await write(osc('MultipartFile=inline=1;size=6000000'));
      for (let piece = 0; piece < 20; piece += 1) {
        await write(osc(`FilePart=${'A'.repeat(400_000)}`));
      }
    };
    const total = () => Object.values(held()).reduce((sum, bytes) => sum + bytes, 0);

    beforeEach(async () => {
      render(<Harness mobile />);
      const pixels = base64(new Uint8Array(1000 * 800 * 4));
      for (const id of [1, 2, 3]) {
        await write(`${command(`i=${id},a=T,f=32,s=1000,v=800,q=2`, pixels)}\r\n`);
      }
      expect(held()).toEqual({ decoded: 9.6 * MB, retained: 9.6 * MB, pending: 0 });
    });

    it('gives the room of a Kitty transfer to the iTerm2 one that starts after it', async () => {
      await openKitty(7);
      expect(arriving()).toMatchObject({ kitty: expect.any(Number), iip: 0 });
      expect(arriving().kitty).toBeGreaterThan(8 * MB);

      await openIip();
      expect(arriving().iip).toBeGreaterThan(8 * MB);
      expect(arriving().kitty).toBe(0);
      expect(total()).toBeLessThanOrEqual(30 * MB);
      expect(sent).toEqual(['\x1b_Gi=7;ENOMEM:pending image budget exceeded\x1b\\']);
    });

    it('gives the room of an iTerm2 transfer to the Kitty one that starts after it', async () => {
      await openIip();
      await openKitty(7);
      expect(arriving().kitty).toBeGreaterThan(8 * MB);
      expect(arriving().iip).toBe(0);
      expect(total()).toBeLessThanOrEqual(30 * MB);

      // What is left of the one that lost its place draws nothing and takes nothing back.
      await write(osc(`FilePart=${png(10, 10)}`) + osc('FileEnd'));
      expect(arriving().iip).toBe(0);
      expect(held()).toMatchObject({ decoded: 9.6 * MB, retained: 9.6 * MB });
      expect(sent).toEqual([]);
    });

    it('counts a SIXEL image while it is being decoded', async () => {
      await openKitty(7);
      const [width, bands] = [2000, 199];
      await write(`\x1bPq"1;1;${width};${bands * 6}#0;2;100;0;0${`#0!${width}~-`.repeat(bands)}`);
      expect(arriving().sixel).toBeGreaterThan(9 * MB);
      expect(arriving().kitty).toBe(0);
      expect(total()).toBeLessThanOrEqual(32 * MB);
      await write('\x1b\\');
      expect(arriving().sixel).toBe(0);
    });

    it('still draws the one that starts last', async () => {
      await openKitty(7);
      await write(osc('MultipartFile=inline=1') + osc(`FilePart=${png(20, 40)}`) + osc('FileEnd'));
      expect(arriving()).toEqual({ kitty: 0, iip: 0, sixel: 0 });
      expect(held().decoded).toBe(9.6 * MB + 20 * 40 * 4);
    });
  });
});
