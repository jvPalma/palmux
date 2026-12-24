import { constants } from 'node:os';

export const PTY_HOST_PROTOCOL = 1;

const MAX_FRAME_LENGTH = 8 * 1024 * 1024;
const MAX_RING_CHUNK = 1024 * 1024;
const GEN_LENGTH = 8;

export type DataKind = 2 | 3;
export type FrameKind = 1 | DataKind;
export type Frame = { kind: FrameKind; payload: Buffer };

type SessionIdentity = { id: string; gen: string };
type Size = { cols: number; rows: number };
type ExitStatus = { code: number; signal: null } | { code: null; signal: string };

export type HostSession = SessionIdentity &
  Size & {
    pid: number;
    ringBytes: number;
    trimmed: boolean;
    modes: [number, boolean][];
    title: string;
    closing: boolean;
    exit?: ExitStatus;
  };

export type ServerMsg =
  | {
      type: 'hello';
      token: string;
      protocol: typeof PTY_HOST_PROTOCOL;
      owner: string;
      reconnect: boolean;
    }
  | (SessionIdentity &
      Size & {
        type: 'spawn';
        shell: string;
        cwd: string;
        env: Record<string, string>;
        restoreRingBytes: number;
        restoreCommand?: string;
      })
  | (SessionIdentity & Size & { type: 'resize' })
  | (SessionIdentity & { type: 'close' })
  | (SessionIdentity & { type: 'forget' })
  | (SessionIdentity & { type: 'rename'; newId: string })
  | { type: 'shutdown' };

export type HostMsg =
  | { type: 'welcome'; protocol: number; scrollbackBytes?: number; sessions: HostSession[] }
  | (SessionIdentity & { type: 'ringEnd' })
  | { type: 'ready' }
  | (SessionIdentity & { type: 'spawned'; pid: number; cwdFallback: boolean })
  | (SessionIdentity & { type: 'spawnFailed'; error: string })
  | (SessionIdentity & ExitStatus & { type: 'exit' })
  | (SessionIdentity & { type: 'title'; title: string })
  | { type: 'superseded' }
  | (SessionIdentity & { type: 'renamed'; newId: string })
  | (SessionIdentity & {
      type: 'renameFailed';
      newId: string;
      error: 'source not live' | 'id in use';
    });

// A reader must let the handshake distinguish a foreign version from a malformed hello,
// so the fields of this protocol are optional in the type and required by the codec.
export type ControlMsg =
  | Exclude<ServerMsg, { type: 'hello' }>
  | HostMsg
  | { type: 'hello'; token: string; protocol: number; owner?: string; reconnect?: boolean };

function checkFrameLength(length: number): void {
  if (length < 1 || length > MAX_FRAME_LENGTH)
    throw new Error(`Invalid PTY host frame length: ${length}`);
}

function isFrameKind(kind: number | undefined): kind is FrameKind {
  return kind === 1 || kind === 2 || kind === 3;
}

function frameBuffer(kind: number, payloadLength: number): Buffer {
  const length = payloadLength + 1;
  checkFrameLength(length);
  if (!isFrameKind(kind)) throw new Error(`Invalid PTY host frame kind: ${kind}`);
  const wire = Buffer.allocUnsafe(4 + length);
  wire.writeUInt32BE(length, 0);
  wire[4] = kind;
  return wire;
}

export function encodeFrame(kind: number, payload: Buffer): Buffer {
  const wire = frameBuffer(kind, payload.length);
  payload.copy(wire, 5);
  return wire;
}

/** A decoder owns at most one incomplete frame. A framing error is terminal. */
export class FrameDecoder {
  private readonly header = Buffer.alloc(4);
  private headerUsed = 0;
  private pending: (Frame & { used: number }) | undefined;
  private failure: Error | undefined;

  push(chunk: Buffer): Frame[] {
    if (this.failure) throw this.failure;
    try {
      return this.readFrames(chunk);
    } catch (error) {
      if (error instanceof Error) this.failure = error;
      throw error;
    }
  }

  private readFrames(chunk: Buffer): Frame[] {
    const frames: Frame[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      if (this.headerUsed < 4) {
        const end = Math.min(chunk.length, offset + 4 - this.headerUsed);
        this.headerUsed += chunk.copy(this.header, this.headerUsed, offset, end);
        offset = end;
        if (this.headerUsed < 4) break;
        checkFrameLength(this.header.readUInt32BE(0));
        if (offset === chunk.length) break;
      }

      if (!this.pending) {
        const kind = chunk[offset++];
        if (!isFrameKind(kind)) throw new Error(`Invalid PTY host frame kind: ${kind}`);
        this.pending = {
          kind,
          payload: Buffer.allocUnsafe(this.header.readUInt32BE(0) - 1),
          used: 0,
        };
      }

      const pending = this.pending;
      const end = Math.min(chunk.length, offset + pending.payload.length - pending.used);
      pending.used += chunk.copy(pending.payload, pending.used, offset, end);
      offset = end;
      if (pending.used === pending.payload.length) {
        frames.push({ kind: pending.kind, payload: pending.payload });
        this.pending = undefined;
        this.headerUsed = 0;
      }
    }
    return frames;
  }

  finish(): void {
    if (this.failure) throw this.failure;
    if (this.headerUsed !== 0) {
      this.pending = undefined;
      this.failure = new Error('PTY host stream ended with a truncated frame');
      throw this.failure;
    }
  }
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeUtf8(bytes: Buffer, field: string): string {
  try {
    return utf8.decode(bytes);
  } catch (cause) {
    throw new Error(`Invalid UTF-8 in PTY host ${field}`, { cause });
  }
}

function idBytes(id: unknown, field = 'id'): Buffer {
  if (typeof id === 'string' && id.length >= 1 && id.length <= 255) {
    const bytes = Buffer.from(id, 'utf8');
    // Node replaces lone UTF-16 surrogates on encode. Never send that altered identity.
    if (bytes.length <= 255 && bytes.toString('utf8') === id) return bytes;
  }
  throw new Error(`Invalid PTY host ${field}: expected 1–255 UTF-8 bytes`);
}

function generation(gen: unknown): string {
  if (typeof gen !== 'string' || gen.length !== GEN_LENGTH || /[^0-9a-f]/.test(gen)) {
    throw new Error('Invalid PTY host generation: expected eight lowercase ASCII hex bytes');
  }
  return gen;
}

function checkDataLength(kind: number, bytesLength: number): void {
  if (kind !== 2 && kind !== 3) throw new Error(`Invalid PTY host data kind: ${kind}`);
  if (kind === 3 && bytesLength > MAX_RING_CHUNK)
    throw new Error('PTY host ring chunk exceeds 1 MiB');
}

export function encodeData(kind: DataKind, id: string, gen: string, bytes: Buffer): Buffer {
  checkDataLength(kind, bytes.length);
  const idBuffer = idBytes(id);
  generation(gen);
  const wire = frameBuffer(kind, 1 + idBuffer.length + GEN_LENGTH + bytes.length);
  wire[5] = idBuffer.length;
  idBuffer.copy(wire, 6);
  wire.write(gen, 6 + idBuffer.length, GEN_LENGTH, 'ascii');
  bytes.copy(wire, 6 + idBuffer.length + GEN_LENGTH);
  return wire;
}

export function decodeData(kind: number, payload: Buffer): SessionIdentity & { bytes: Buffer } {
  checkFrameLength(payload.length + 1);
  const idLength = payload[0];
  if (!idLength || payload.length < 1 + idLength)
    throw new Error('Missing or truncated PTY host id');
  const genStart = 1 + idLength;
  const bytesStart = genStart + GEN_LENGTH;
  if (payload.length < bytesStart) throw new Error('Truncated PTY host generation');
  checkDataLength(kind, payload.length - bytesStart);
  const id = decodeUtf8(payload.subarray(1, genStart), 'id');
  const gen = generation(payload.toString('latin1', genStart, bytesStart));
  return { id, gen, bytes: payload.subarray(bytesStart) };
}

export function* chunkRing(id: string, gen: string, bytes: Buffer): Generator<Buffer> {
  for (let offset = 0; offset < bytes.length; offset += MAX_RING_CHUNK) {
    yield encodeData(3, id, gen, bytes.subarray(offset, offset + MAX_RING_CHUNK));
  }
}

type Fields = Record<string, unknown>;

function invalidField(field: string): never {
  throw new Error(`Invalid PTY host control field: ${field}`);
}

function object(value: unknown, field: string): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalidField(field);
  return value as Fields;
}

function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) return invalidField(field);
  return value;
}

function text(value: unknown, field: string): string {
  return typeof value === 'string' ? value : invalidField(field);
}

function number(value: unknown, field: string): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : invalidField(field);
}

function integer(value: unknown, field: string, min: number, max: number): number {
  const n = number(value, field);
  return Number.isInteger(n) && n >= min && n <= max ? n : invalidField(field);
}

function bool(value: unknown, field: string): boolean {
  return typeof value === 'boolean' ? value : invalidField(field);
}

function ownerId(value: unknown): string {
  return typeof value === 'string' && /^[0-9a-f]{16}$/.test(value) ? value : invalidField('owner');
}

// The host types it into a shell, where a control character ends or rewrites the line.
function commandLine(value: unknown): string {
  const line = text(value, 'restoreCommand');
  return /[\x00-\x1f\x7f]/.test(line) ? invalidField('restoreCommand') : line;
}

function readId(value: unknown, field = 'id'): string {
  idBytes(value, field);
  return value as string;
}

function identity(msg: Fields): SessionIdentity {
  return { id: readId(msg.id), gen: generation(msg.gen) };
}

function size(msg: Fields): Size {
  return { cols: integer(msg.cols, 'cols', 0, 0xffff), rows: integer(msg.rows, 'rows', 0, 0xffff) };
}

function isSignal(signal: string): boolean {
  if (Object.hasOwn(constants.signals, signal)) return true;
  // The host uses SIG<n> for unnamed signals. Linux signal numbers run from 1 to 64.
  const match = /^SIG([1-9][0-9]?)$/.exec(signal);
  return match !== null && Number(match[1]) <= 64;
}

function exitStatus(msg: Fields): ExitStatus {
  const { code, signal } = msg;
  if (signal === null && code !== null) {
    return { code: integer(code, 'code', -0x8000_0000, 0x7fff_ffff), signal: null };
  }
  if (code === null && typeof signal === 'string' && isSignal(signal)) return { code, signal };
  return invalidField('exit status');
}

function session(value: unknown): HostSession {
  const msg = object(value, 'session');
  return {
    ...identity(msg),
    pid: integer(msg.pid, 'pid', 0, 0xffff_ffff),
    ...size(msg),
    ringBytes: integer(msg.ringBytes, 'ringBytes', 0, Number.MAX_SAFE_INTEGER),
    trimmed: bool(msg.trimmed, 'trimmed'),
    modes: list(msg.modes, 'modes').map((mode) => {
      if (!Array.isArray(mode) || mode.length !== 2) return invalidField('mode');
      return [integer(mode[0], 'mode number', 0, 0xffff), bool(mode[1], 'mode enabled')];
    }),
    title: text(msg.title, 'title'),
    closing: bool(msg.closing, 'closing'),
    ...(msg.exit === undefined ? {} : { exit: exitStatus(object(msg.exit, 'exit')) }),
  };
}

// Construct only the D1 fields in wire order, on both sides of the JSON boundary.
function controlMessage(value: unknown): ControlMsg {
  const msg = object(value, 'message');
  const { type } = msg;
  switch (type) {
    case 'hello': {
      const protocol = number(msg.protocol, 'protocol');
      const current = protocol === PTY_HOST_PROTOCOL;
      return {
        type,
        token: text(msg.token, 'token'),
        protocol,
        ...(current || msg.owner !== undefined ? { owner: ownerId(msg.owner) } : {}),
        ...(current || msg.reconnect !== undefined
          ? { reconnect: bool(msg.reconnect, 'reconnect') }
          : {}),
      };
    }
    case 'spawn':
      return {
        type,
        ...identity(msg),
        shell: text(msg.shell, 'shell'),
        cwd: text(msg.cwd, 'cwd'),
        env: Object.fromEntries(
          Object.entries(object(msg.env, 'env')).map(([key, val]) => [key, text(val, 'env value')]),
        ),
        ...size(msg),
        restoreRingBytes: integer(
          msg.restoreRingBytes,
          'restoreRingBytes',
          0,
          Number.MAX_SAFE_INTEGER,
        ),
        ...(msg.restoreCommand === undefined
          ? {}
          : { restoreCommand: commandLine(msg.restoreCommand) }),
      };
    case 'resize':
      return { type, ...identity(msg), ...size(msg) };
    case 'close':
    case 'forget':
    case 'ringEnd':
      return { type, ...identity(msg) };
    case 'rename':
    case 'renamed':
      return { type, ...identity(msg), newId: readId(msg.newId, 'newId') };
    case 'renameFailed': {
      const { error } = msg;
      if (error !== 'source not live' && error !== 'id in use') {
        return invalidField('renameFailed.error');
      }
      return { type, ...identity(msg), newId: readId(msg.newId, 'newId'), error };
    }
    case 'welcome': {
      const protocol = number(msg.protocol, 'protocol');
      return {
        type,
        protocol,
        ...(protocol === PTY_HOST_PROTOCOL || msg.scrollbackBytes !== undefined
          ? {
              scrollbackBytes: integer(
                msg.scrollbackBytes,
                'scrollbackBytes',
                0,
                Number.MAX_SAFE_INTEGER,
              ),
            }
          : {}),
        sessions: list(msg.sessions, 'sessions').map(session),
      };
    }
    case 'spawned':
      return {
        type,
        ...identity(msg),
        pid: integer(msg.pid, 'pid', 0, 0xffff_ffff),
        cwdFallback: bool(msg.cwdFallback, 'cwdFallback'),
      };
    case 'spawnFailed':
      return { type, ...identity(msg), error: text(msg.error, 'error') };
    case 'exit':
      return { type, ...identity(msg), ...exitStatus(msg) };
    case 'title':
      return { type, ...identity(msg), title: text(msg.title, 'title') };
    case 'shutdown':
    case 'ready':
    case 'superseded':
      return { type };
    default:
      throw new Error('Invalid PTY host control type');
  }
}

export function encodeControl(message: ControlMsg): Buffer {
  const json = JSON.stringify(controlMessage(message));
  const wire = frameBuffer(1, Buffer.byteLength(json));
  wire.write(json, 5, 'utf8');
  return wire;
}

export function decodeControl(payload: Buffer): ControlMsg {
  checkFrameLength(payload.length + 1);
  const json = decodeUtf8(payload, 'control JSON');
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (cause) {
    throw new Error('Invalid PTY host control JSON', { cause });
  }
  return controlMessage(value);
}
