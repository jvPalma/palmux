import { describe, expect, it } from 'vitest';
import fixtures from './__fixtures__/pty-host-frames.json';
import {
  chunkRing,
  type ControlMsg,
  decodeControl,
  decodeData,
  encodeControl,
  encodeData,
  encodeFrame,
  FrameDecoder,
  type HostSession,
  PTY_HOST_PROTOCOL,
} from './pty-host-protocol.js';

type ValidFixture =
  | { kind: number; control: unknown }
  | { kind: number; id: string; gen: string; bytesHex: string };

const MIB = 1024 * 1024;
const GEN = '0123abcd';

function decodeOne(wire: Buffer) {
  const decoder = new FrameDecoder();
  const [frame, extra] = decoder.push(wire);
  decoder.finish();
  if (!frame || extra) throw new Error('Expected exactly one frame');
  return frame;
}

function header(length: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(length);
  return bytes;
}

describe('PTY host protocol vectors', () => {
  it.each(fixtures.valid)('round trips $name byte for byte', ({ hex, expected }) => {
    const wire = Buffer.from(hex, 'hex');
    const frame = decodeOne(wire);
    const vector: ValidFixture = expected;
    expect(frame.kind).toBe(vector.kind);
    if (frame.kind === 1 && 'control' in vector) {
      const control = decodeControl(frame.payload);
      expect(control).toEqual(vector.control);
      expect(encodeControl(control)).toEqual(wire);
    } else if (frame.kind !== 1 && 'bytesHex' in vector) {
      const data = decodeData(frame.kind, frame.payload);
      expect(data).toEqual({
        id: vector.id,
        gen: vector.gen,
        bytes: Buffer.from(vector.bytesHex, 'hex'),
      });
      expect(encodeData(frame.kind, data.id, data.gen, data.bytes)).toEqual(wire);
    } else {
      throw new Error('Unexpected fixture kind');
    }
  });

  it.each(fixtures.invalid)('rejects $name', ({ hex, layer, error }) => {
    const wire = Buffer.from(hex, 'hex');
    if (layer === 'frame') {
      const decoder = new FrameDecoder();
      expect(() => {
        decoder.push(wire);
        decoder.finish();
      }).toThrow(error);
      // A valid kind arriving later must never use a rejected length to allocate a payload.
      expect(() => decoder.push(Buffer.from([1]))).toThrow(error);
      expect(() => decoder.finish()).toThrow(error);
    } else {
      const frame = decodeOne(wire);
      expect(() =>
        layer === 'control' ? decodeControl(frame.payload) : decodeData(frame.kind, frame.payload),
      ).toThrow(error);
    }
  });

  it.each(
    fixtures.invalid.filter(
      ({ error }) => error === 'exit status' || error === 'renameFailed.error',
    ),
  )('refuses to encode $name', ({ hex, error }) => {
    const { payload } = decodeOne(Buffer.from(hex, 'hex'));
    const message: unknown = JSON.parse(payload.toString('utf8'));
    expect(() => encodeControl(message as ControlMsg)).toThrow(error);
  });
});

function roundTrip(message: ControlMsg) {
  expect(decodeControl(decodeOne(encodeControl(message)).payload)).toEqual(message);
}

function expectRejected(message: ControlMsg, field: string) {
  // Feed the decoder independently: the encoder must refuse to produce this payload.
  const payload = Buffer.from(JSON.stringify(message));
  expect.soft(() => encodeControl(message)).toThrow(field);
  expect.soft(() => decodeControl(payload)).toThrow(field);
}

describe('control field domains', () => {
  const key = { id: '1', gen: GEN };
  const resize = { type: 'resize', ...key, cols: 80, rows: 24 } as const;
  const spawn = {
    ...resize,
    type: 'spawn',
    shell: 'sh',
    cwd: '/',
    env: {},
    restoreRingBytes: 0,
  } as const;

  function welcome(fields: Partial<HostSession>): ControlMsg {
    const session: HostSession = {
      ...key,
      pid: 1,
      cols: 80,
      rows: 24,
      ringBytes: 0,
      trimmed: false,
      modes: [],
      title: '',
      closing: false,
      ...fields,
    };
    return { type: 'welcome', protocol: 1, scrollbackBytes: 0, sessions: [session] };
  }

  const fields: [string, number, number, (n: number) => ControlMsg[]][] = [
    ['cols', 0, 65535, (cols) => [{ ...spawn, cols }, { ...resize, cols }, welcome({ cols })]],
    ['rows', 0, 65535, (rows) => [{ ...spawn, rows }, { ...resize, rows }, welcome({ rows })]],
    ['mode number', 0, 65535, (n) => [welcome({ modes: [[n, true]] })]],
    [
      'pid',
      0,
      4294967295,
      (pid) => [{ type: 'spawned', ...key, pid, cwdFallback: false }, welcome({ pid })],
    ],
    ['ringBytes', 0, Number.MAX_SAFE_INTEGER, (ringBytes) => [welcome({ ringBytes })]],
    [
      'restoreRingBytes',
      0,
      Number.MAX_SAFE_INTEGER,
      (restoreRingBytes) => [{ ...spawn, restoreRingBytes }],
    ],
    [
      'scrollbackBytes',
      0,
      Number.MAX_SAFE_INTEGER,
      (scrollbackBytes) => [{ type: 'welcome', protocol: 1, scrollbackBytes, sessions: [] }],
    ],
    [
      'code',
      -2147483648,
      2147483647,
      (code) => [
        { type: 'exit', ...key, code, signal: null },
        welcome({ exit: { code, signal: null } }),
      ],
    ],
  ];

  it.each(fields)('round trips both limits of %s', (_, min, max, messages) => {
    for (const value of [min, max]) {
      for (const message of messages(value)) roundTrip(message);
    }
  });

  it.each(fields)(
    'rejects fractional and out-of-range %s on encode and decode',
    (field, min, max, messages) => {
      for (const value of [min - 1, max + 1, 0.5]) {
        for (const message of messages(value)) expectRejected(message, field);
      }
    },
  );

  it('preserves finite protocol mismatches for negotiation in either direction', () => {
    roundTrip({ type: 'hello', token: 'test', protocol: 1.5 });
    roundTrip({ type: 'welcome', protocol: 1.5, sessions: [] });
  });

  it.each(['SIGTERM', 'SIGUSR1', 'SIGWINCH', 'SIG1', 'SIG40', 'SIG64'])(
    'round trips %s in exit and welcome',
    (signal) => {
      roundTrip({ type: 'exit', ...key, code: null, signal });
      roundTrip(welcome({ exit: { code: null, signal } }));
    },
  );

  it.each([
    ' ',
    'SIGTERM ',
    'sigterm',
    'SIGUNKNOWN',
    'constructor',
    '__proto__',
    'SIG0',
    'SIG01',
    'SIG040',
    'SIG+1',
    'SIG-1',
    'SIG1.5',
    'SIG40\n',
    'SIG65',
    'SIG100',
  ])('rejects signal %j in exit and welcome on encode and decode', (signal) => {
    expectRejected({ type: 'exit', ...key, code: null, signal }, 'exit status');
    expectRejected(welcome({ exit: { code: null, signal } }), 'exit status');
  });

  const hello = {
    type: 'hello',
    token: 'test',
    protocol: 1,
    owner: '0123456789abcdef',
    reconnect: true,
  } as const;

  it('needs owner and reconnect in this protocol only', () => {
    roundTrip(hello);
    roundTrip({ type: 'hello', token: 'test', protocol: 2 });
    expectRejected({ type: 'hello', token: 'test', protocol: 1 }, 'owner');
    expectRejected({ type: 'hello', token: 'test', protocol: 1, owner: hello.owner }, 'reconnect');
  });

  it.each([
    '',
    '0123456789abcde',
    '0123456789abcdef0',
    '0123456789ABCDEF',
    '0123456789abcdeg',
    '0123456789abcdef\n',
    null,
  ])('rejects the owner %j, in a foreign hello too', (owner) => {
    for (const protocol of [1, 2]) {
      expectRejected({ ...hello, protocol, owner } as ControlMsg, 'owner');
    }
  });

  it.each(['\x00', '\t', '\n', '\r', '\x1b', '\x7f'])(
    'refuses a restore command holding %j',
    (char) => {
      expectRejected({ ...spawn, restoreCommand: `tmux${char}` }, 'restoreCommand');
    },
  );

  it('keeps any other text in a restore command', () => {
    roundTrip({ ...spawn, restoreCommand: "vim 'my notes' café \u0085" });
  });
});

describe('frame codec', () => {
  it('reports the current protocol version', () => {
    expect(PTY_HOST_PROTOCOL).toBe(1);
  });

  it('decodes consecutive frames split one byte at a time', () => {
    const decoder = new FrameDecoder();
    const first = encodeFrame(2, Buffer.from([0xff, 0x00, 0x80]));
    const second = encodeFrame(1, Buffer.from('{"type":"ready"}'));
    const wire = Buffer.concat([first, second]);
    for (let i = 0; i < wire.length; i++) {
      const frames = decoder.push(wire.subarray(i, i + 1));
      if (i === first.length - 1) {
        expect(frames).toEqual([{ kind: 2, payload: Buffer.from([0xff, 0x00, 0x80]) }]);
      } else if (i === wire.length - 1) {
        expect(frames).toEqual([{ kind: 1, payload: Buffer.from('{"type":"ready"}') }]);
      } else {
        expect(frames).toEqual([]);
      }
    }
    decoder.finish();
  });

  it('decodes two frames from one chunk, including a kind-only frame', () => {
    const decoder = new FrameDecoder();
    expect(decoder.push(Buffer.from('00000001010000000202ff', 'hex'))).toEqual([
      { kind: 1, payload: Buffer.alloc(0) },
      { kind: 2, payload: Buffer.from([0xff]) },
    ]);
    decoder.finish();
  });

  it('accepts an 8 MiB body and rejects a body one byte larger on both sides', () => {
    const payload = Buffer.alloc(8 * MIB - 1, 0xa5);
    const wire = encodeFrame(2, payload);
    expect(wire.readUInt32BE(0)).toBe(8 * MIB);
    const frame = decodeOne(wire);
    expect(frame.kind).toBe(2);
    expect(frame.payload.equals(payload)).toBe(true);
    expect(() => encodeFrame(2, Buffer.alloc(8 * MIB))).toThrow('frame length');
    expect(() => new FrameDecoder().push(header(8 * MIB + 1))).toThrow('frame length');
  });

  it('rejects unsupported kinds and a zero body length as soon as they are known', () => {
    expect(() => encodeFrame(4, Buffer.alloc(0))).toThrow('frame kind');
    expect(() =>
      new FrameDecoder().push(Buffer.concat([header(8 * MIB), Buffer.from([4])])),
    ).toThrow('frame kind');
    expect(() => new FrameDecoder().push(header(0))).toThrow('frame length');
  });
});

describe('session identity and raw ring bytes', () => {
  it('counts UTF-8 bytes and preserves boundary identities without normalizing', () => {
    const id = '🦀'.repeat(63) + '€';
    const frame = decodeOne(encodeData(2, id, GEN, Buffer.alloc(0)));
    expect(frame.payload[0]).toBe(255);
    expect(decodeData(frame.kind, frame.payload).id).toBe(id);
    expect(() => encodeData(2, `${id}x`, GEN, Buffer.alloc(0))).toThrow('id');
    for (const exact of ['x', '﻿', 'a\u0000 ', ' é﻿']) {
      const decoded = decodeOne(encodeData(2, exact, GEN, Buffer.alloc(0)));
      expect(decodeData(decoded.kind, decoded.payload).id).toBe(exact);
    }
  });

  it.each(['', '\ud800', '\udfff', 'abc\ud800x'])('rejects a malformed source id %j', (id) => {
    expect(() => encodeData(2, id, GEN, Buffer.alloc(0))).toThrow('id');
    expect(() => encodeControl({ type: 'forget', id, gen: GEN })).toThrow('id');
  });

  it.each(['0123abc', '0123ABCD', '0123abcé', '0123abcd\n'])(
    'rejects a malformed generation %j',
    (gen) => {
      expect(() => encodeData(3, '1', gen, Buffer.alloc(0))).toThrow('generation');
      expect(() => encodeControl({ type: 'close', id: '1', gen })).toThrow('generation');
    },
  );

  it('does not interpret a control frame as binary data', () => {
    const { payload } = decodeOne(encodeData(2, '0', GEN, Buffer.alloc(0)));
    expect(() => decodeData(1, payload)).toThrow('data kind');
  });

  it('puts control fields in wire order regardless of caller property order', () => {
    const { payload } = decodeOne(encodeControl({ newId: '4', gen: GEN, id: '3', type: 'rename' }));
    expect(payload.toString()).toBe('{"type":"rename","id":"3","gen":"0123abcd","newId":"4"}');
  });

  it('validates identities inside welcome inventory entries', () => {
    const payload = Buffer.from(
      '{"type":"welcome","protocol":1,"scrollbackBytes":0,"sessions":[{"id":"a","gen":"0123abcZ"}]}',
    );
    expect(() => decodeControl(payload)).toThrow('generation');
  });

  it('caps raw ring bytes at 1 MiB on encode and decode', () => {
    const raw = Buffer.alloc(MIB + 1, 0xff);
    const frame = decodeOne(encodeData(3, '0', GEN, raw.subarray(0, MIB)));
    expect(decodeData(frame.kind, frame.payload).bytes.length).toBe(MIB);
    expect(() => encodeData(3, '0', GEN, raw)).toThrow('ring chunk');
    const oversized = decodeOne(encodeData(2, '0', GEN, raw));
    expect(() => decodeData(3, oversized.payload)).toThrow('ring chunk');
  });

  it('makes no frames for an empty ring', () => {
    expect([...chunkRing('0', GEN, Buffer.alloc(0))]).toEqual([]);
  });

  it('reassembles a 3 MiB ring byte for byte from three chunks', () => {
    const ring = Buffer.alloc(3 * MIB);
    for (let i = 0; i < ring.length; i++) ring[i] = (i ^ (i >>> 13) ^ (i >>> 20)) & 0xff;
    const chunks = [...chunkRing('0', GEN, ring)].map((wire) => {
      const frame = decodeOne(wire);
      expect(frame.kind).toBe(3);
      const data = decodeData(frame.kind, frame.payload);
      expect(data.id).toBe('0');
      expect(data.gen).toBe(GEN);
      expect(data.bytes.length).toBe(MIB);
      return data.bytes;
    });
    expect(chunks).toHaveLength(3);
    expect(Buffer.concat(chunks).equals(ring)).toBe(true);
  });
});
