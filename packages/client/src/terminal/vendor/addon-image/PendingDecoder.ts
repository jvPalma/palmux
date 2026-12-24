// @ts-nocheck
// Written for palmux, not part of the vendored addon: see VENDOR.md.

import Base64Decoder, { type DecodeStatus } from 'xterm-wasm-parts/lib/base64/Base64Decoder.wasm';
import type { IImageAddonOptions } from './Types';

/**
 * The room of images that are still arriving, one for every protocol together: `storageLimit`, as each
 * of the two stores has. The image that began last keeps its place, because one that was cut off
 * never ends and would hold the room for ever.
 */
export class PendingBudget {
  private readonly _held = new Map<object, { bytes: number; evict: () => void }>();

  constructor(private readonly _opts: IImageAddonOptions) {}

  /** Takes `bytes` for `owner`, from the oldest ones when there is no room. False when it cannot fit. */
  public reserve(owner: object, bytes: number, evict: () => void): boolean {
    this.free(owner);
    const limit = this._opts.storageLimit * 1000000;
    if (bytes > limit) return false;
    let total = bytes;
    for (const held of this._held.values()) total += held.bytes;
    for (const [oldest, held] of this._held) {
      if (total <= limit) break;
      total -= held.bytes;
      this._held.delete(oldest);
      held.evict();
    }
    this._held.set(owner, { bytes, evict });
    return true;
  }

  public free(owner: object): void {
    this._held.delete(owner);
  }
}

// Places in the state of the wasm decoder: loaded, read and decoded so far.
const LOADED = 1280;
const READ = 1281;
const DECODED = 1282;
const OK = 0 as DecodeStatus.OK;
const PADDING = 0x3D;
// What the decoder allocates beyond its data: its state, and rounding to whole wasm pages.
const OVERHEAD = 131072;

/** A base64 decoder that holds its place in the budget, and takes data in pieces that are each padded. */
export class PendingDecoder extends Base64Decoder {
  constructor(
    private readonly _budget: PendingBudget,
    maxBytes: number,
    initialBytes: number,
    private readonly _onEvicted: () => void
  ) {
    // Nothing is kept after a release: the budget no longer counts it.
    super(0, maxBytes, initialBytes);
  }

  /** Room for the most it may grow to, which is asked for before `init`. */
  public reserve(): boolean {
    return this._budget.reserve(this, this.maxBytes + OVERHEAD, () => {
      super.release();
      this._onEvicted();
    });
  }

  public override release(): void {
    this._budget.free(this);
    super.release();
  }

  /**
   * Ends a piece of the data. Padding ends a base64 text, and the decoder takes nothing after it, but
   * `chafa` (1.14) encodes every 512 bytes on their own, so each of its pieces has some.
   */
  public endPiece(): DecodeStatus {
    if (!this._inst || this._isEmpty() || this._d[this._m32[LOADED] - 1] !== PADDING) return OK;
    const status = super.end();
    // The next piece is decoded in place behind this one, from a multiple of four as the decoder needs.
    this._m32[LOADED] = this._m32[READ] = (this._m32[DECODED] + 3) & ~3;
    this._ended = false;
    return status;
  }

  public override end(): DecodeStatus {
    // Everything was decoded with the last padded piece, and the decoder calls no input an error.
    if (this._inst && this._isEmpty() && this._m32[DECODED] > 0) {
      this._ended = true;
      return OK;
    }
    return super.end();
  }

  private _isEmpty(): boolean {
    return this._m32[LOADED] === this._m32[READ];
  }
}
