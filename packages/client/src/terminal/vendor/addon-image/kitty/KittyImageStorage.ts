// @ts-nocheck
// Vendored from @xterm/addon-image 0.10.0-beta.335 with Orca's patch applied. Do not edit by hand: see VENDOR.md.
// Copyright (c) 2019, 2020, 2021, 2022, 2023 The xterm.js authors (https://github.com/xtermjs/xterm.js). Licensed under the MIT License.
// Orca's changes: Copyright (c) 2026 Lovecast Inc. (https://github.com/stablyai/orca). Licensed under the MIT License.
/**
 * Copyright (c) 2026 The xterm.js authors. All rights reserved.
 * @license MIT
 */

import type { IBufferLine } from 'common/buffer/Types';
import { IDisposable } from '@xterm/xterm';
import { CellData } from 'common/buffer/CellData';
import { FgFlags } from 'common/buffer/Constants';
import { ImageRenderer } from '../ImageRenderer';
import { ImageStorage } from '../ImageStorage';
import { Attributes, ITerminalExt, ImageLayer, IAddImageOpts } from '../Types';
import { decodePlaceholderLocation, IKittyImageData, IPlaceholderLocation, IVirtualPlacement, PLACEHOLDER_CHAR } from './KittyGraphicsTypes';

interface IPlaceholderCell {
  imageId: number;
  placementId: number;
  location: IPlaceholderLocation;
}

// Kitty-specific image storage controller.
//
// Wraps shared ImageStorage with kitty protocol semantics:
// - tracks transmitted image payloads by kitty image id
// - tracks kitty image id -> shared ImageStorage id mapping for displayed images
// - tracks virtual placements that U+10EEEE cells display
// - mirrors shared-storage evictions into kitty maps
// - applies protocol-level undisplayed-image eviction policy
export class KittyImageStorage implements IDisposable {
  private static readonly _maxStoredImages = 256;

  // palmux: above every id a program can name, which are 32 bits, so that an image sent with none
  // never takes the place of one that has its own.
  private static readonly _firstAnonymousId = 2 ** 32;

  private _nextImageId = KittyImageStorage._firstAnonymousId;
  private readonly _images: Map<number, IKittyImageData> = new Map();
  // palmux: every physical placement, as an image may be on the screen more than once, each with the
  // placement id a deletion names it by (0: the program gave it none).
  private readonly _kittyIdToStorageId: Map<number, Set<number>> = new Map();
  private readonly _physicalStorageIds = new Map<number, { kittyId: number, placementId: number }>();
  private readonly _virtualPlacements: Map<number, Map<number, IVirtualPlacement>> = new Map();
  private readonly _virtualStorageIds = new Map<number, { kittyId: number, placementId: number }>();

  private readonly _previousOnImageDeleted: ((storageId: number) => void) | undefined;
  private readonly _wrappedOnImageDeleted: (storageId: number) => void;
  private readonly _handleStorageImageDeleted = (storageId: number): void => {
    const virtual = this._virtualStorageIds.get(storageId);
    if (virtual) {
      this._virtualStorageIds.delete(storageId);
      const placements = this._virtualPlacements.get(virtual.kittyId);
      placements?.delete(virtual.placementId);
      if (!placements?.size) this._virtualPlacements.delete(virtual.kittyId);
    }
    const physical = this._physicalStorageIds.get(storageId);
    if (physical) {
      this._physicalStorageIds.delete(storageId);
      const placements = this._kittyIdToStorageId.get(physical.kittyId);
      placements?.delete(storageId);
      if (!placements?.size) this._kittyIdToStorageId.delete(physical.kittyId);
    }
  };
  private _addImageOpts: IAddImageOpts = { scrolling: true, layer: 'top', zIndex: 0, cursorPos: 'iip' };

  constructor(
    private readonly _storage: ImageStorage,
    private readonly _renderer: ImageRenderer
  ) {
    this._previousOnImageDeleted = this._storage.onImageDeleted;
    this._wrappedOnImageDeleted = (storageId: number) => {
      this._previousOnImageDeleted?.(storageId);
      this._handleStorageImageDeleted(storageId);
    };
    this._storage.onImageDeleted = this._wrappedOnImageDeleted;
    this._storage.onRenderLine = this._renderPlaceholderLine;
  }

  // Reserved placeholder text stays in the buffer but never draws as a glyph.
  public hidePlaceholderGlyphs(terminal: ITerminalExt): void {
    const buffer = terminal._core.buffer;
    let cell: CellData | undefined;
    const start = terminal.buffer.active.viewportY;
    for (let row = start; row < start + terminal.rows; ++row) {
      const line = buffer.lines.get(row);
      if (!line) continue;
      for (let col = 0; col < terminal.cols; ++col) {
        if (line.getFg(col) & FgFlags.INVISIBLE) continue;
        if (line.getCodePoint(col) !== PLACEHOLDER_CHAR
          && (!line.isCombined(col) || line.getString(col).codePointAt(0) !== PLACEHOLDER_CHAR)) continue;
        cell ??= new CellData();
        line.loadCell(col, cell);
        cell.fg |= FgFlags.INVISIBLE;
        line.setCell(col, cell);
      }
    }
  }

  public reset(): void {
    this._nextImageId = KittyImageStorage._firstAnonymousId;
    this._images.clear();
    this._kittyIdToStorageId.clear();
    this._physicalStorageIds.clear();
    this._virtualPlacements.clear();
    this._virtualStorageIds.clear();
  }

  public dispose(): void {
    this.reset();
    if (this._storage.onImageDeleted === this._wrappedOnImageDeleted) {
      this._storage.onImageDeleted = this._previousOnImageDeleted;
    }
    if (this._storage.onRenderLine === this._renderPlaceholderLine) {
      this._storage.onRenderLine = undefined;
    }
  }

  public storeImage(id: number | undefined, imageData: Omit<IKittyImageData, 'id'>, retainVirtual = false): number {
    const imageId = id ?? this._nextImageId++;

    if (!retainVirtual) this._deleteVirtualPlacements(imageId);
    this._deletePhysicalPlacements(imageId);

    if (!this._images.has(imageId) && this._images.size >= KittyImageStorage._maxStoredImages) {
      this._evictUndisplayedImages();
    }

    // Encoded images awaiting placement are outside ImageStorage's pixel budget.
    // Unplaced payloads are evicted first so a new upload cannot erase a visible
    // image while abandoned blobs still hold budget; placed ones go only when
    // that is not enough, because the byte cap is a hard bound. The new image is
    // always stored, so an oversized one overshoots by at most one payload
    // (itself bounded by kittySizeLimit) rather than being dropped after an OK ack.
    const byteLimit = this._storage.getLimit() * 1000000;
    this._images.delete(imageId);
    let retainedBytes = 0;
    for (const image of this._images.values()) retainedBytes += image.data.size;
    for (const evictPlaced of [false, true]) {
      for (const [oldestId, image] of this._images) {
        if (retainedBytes + imageData.data.size <= byteLimit) break;
        if ((this._kittyIdToStorageId.has(oldestId) || this._virtualPlacements.has(oldestId)) !== evictPlaced) continue;
        retainedBytes -= image.data.size;
        this.deleteById(oldestId);
      }
    }

    this._images.set(imageId, {
      ...imageData,
      id: imageId
    });
    return imageId;
  }

  public addImage(kittyId: number, placementId: number, image: HTMLCanvasElement | ImageBitmap, scrolling: boolean, layer: ImageLayer, zIndex: number): void {
    this._addImageOpts.scrolling = scrolling;
    this._addImageOpts.layer = layer;
    this._addImageOpts.zIndex = zIndex;
    // palmux: shown again under its own id, a placement moves. With no id (0) each one is another.
    if (placementId !== 0) this._deletePhysicalPlacements(kittyId, placementId);
    const storageId = this._storage.addImage(image, this._addImageOpts);
    // Read after the call, which may have evicted the last placement of this very image.
    const placements = this._kittyIdToStorageId.get(kittyId) ?? new Set();
    this._kittyIdToStorageId.set(kittyId, placements.add(storageId));
    this._physicalStorageIds.set(storageId, { kittyId, placementId });
    // palmux: a placement is on the screen or at its placeholder cells, never both.
    if (placementId !== 0) this._deleteVirtualPlacements(kittyId, placementId);
  }

  public getImage(kittyId: number): IKittyImageData | undefined {
    return this._images.get(kittyId);
  }

  // Fit prototypes at render time so each placement holds only the source pixels.
  public addVirtualPlacement(kittyId: number, placementId: number, image: HTMLCanvasElement | ImageBitmap, cols: number, rows: number): void {
    const previous = this._virtualPlacements.get(kittyId)?.get(placementId);
    if (image.width * image.height * 4 > this._storage.getLimit() * 1000000) throw new Error('virtual image exceeds storage limit');
    if (!previous && this._virtualStorageIds.size >= KittyImageStorage._maxStoredImages) throw new Error('virtual placement limit exceeded');
    if (previous) this._storage.deleteImage(previous.storageId);
    const storageId = this._storage.addUnplacedImage(image, { scrolling: false, layer: 'top', zIndex: 0, cursorPos: 'iip' });
    let placements = this._virtualPlacements.get(kittyId);
    if (!placements) {
      placements = new Map();
      this._virtualPlacements.set(kittyId, placements);
    }
    placements.set(placementId, { placementId, storageId, cols, rows });
    this._virtualStorageIds.set(storageId, { kittyId, placementId });
    // palmux: as in `addImage`.
    if (placementId !== 0) this._deletePhysicalPlacements(kittyId, placementId);
    this._renderer.refreshAll();
  }

  private _virtualPlacementFor(kittyId: number, placementId: number): IVirtualPlacement | undefined {
    const placements = this._virtualPlacements.get(kittyId);
    return placementId === 0 ? placements?.values().next().value : placements?.get(placementId);
  }

  public discardVirtualPlacements(kittyId: number, keepPlacementId?: number): void {
    this._deleteVirtualPlacements(kittyId, undefined, keepPlacementId);
  }

  private _deleteVirtualPlacements(kittyId: number, placementId?: number, keepPlacementId?: number): void {
    const placements = this._virtualPlacements.get(kittyId);
    if (!placements) return;
    for (const placement of [...placements.values()]) {
      if ((placementId === undefined || placementId === placement.placementId) && placement.placementId !== keepPlacementId) {
        this._storage.deleteImage(placement.storageId);
      }
    }
  }

  // The storage reports each one it deletes, which takes it out of the maps.
  private _deletePhysicalPlacements(kittyId: number, placementId?: number): void {
    for (const storageId of [...(this._kittyIdToStorageId.get(kittyId) ?? [])]) {
      if (placementId === undefined || placementId === this._physicalStorageIds.get(storageId)?.placementId) {
        this._storage.deleteImage(storageId);
      }
    }
  }

  public deletePlacementsById(kittyId: number, placementId?: number): void {
    this._deleteVirtualPlacements(kittyId, placementId);
    this._deletePhysicalPlacements(kittyId, placementId);
  }

  public deleteById(kittyId: number, placementId?: number): void {
    this.deletePlacementsById(kittyId, placementId);
    if (!this._virtualPlacements.has(kittyId) && !this._kittyIdToStorageId.has(kittyId)) {
      this._images.delete(kittyId);
    }
  }

  public deletePhysicalPlacements(): void {
    for (const kittyId of [...this._kittyIdToStorageId.keys()]) this._deletePhysicalPlacements(kittyId);
  }

  public deleteAll(preserveVirtual = false): void {
    if (preserveVirtual) this.deletePhysicalPlacements();
    for (const kittyId of [...this._images.keys()]) {
      if (!preserveVirtual || !this._virtualPlacements.has(kittyId)) this.deleteById(kittyId);
    }
  }

  public get images(): ReadonlyMap<number, IKittyImageData> {
    return this._images;
  }

  public get kittyIdToStorageId(): ReadonlyMap<number, ReadonlySet<number>> {
    return this._kittyIdToStorageId;
  }

  public get lastImageId(): number {
    return this._nextImageId - 1;
  }

  private _evictUndisplayedImages(): void {
    for (const [kittyId] of this._images) {
      if (this._images.size <= KittyImageStorage._maxStoredImages / 2) {
        break;
      }
      if (!this._kittyIdToStorageId.has(kittyId) && !this._virtualPlacements.has(kittyId)) {
        this._images.delete(kittyId);
        this._virtualPlacements.delete(kittyId);
      }
    }
  }

  // Omitted diacritics inherit only from a consecutive matching placeholder.
  private readonly _renderPlaceholderLine = (line: IBufferLine, row: number, cols: number): void => {
    if (this._virtualPlacements.size === 0) {
      return;
    }
    let runLength = 0;
    let previous: IPlaceholderCell | undefined;
    for (let col = 0; col <= cols; ++col) {
      const cell = col < cols ? this._placeholderCell(line, col) : undefined;
      if (runLength > 0 && cell !== undefined && previous !== undefined
        && cell.imageId === previous.imageId
        && cell.placementId === previous.placementId
        && (cell.location.row === 0 || cell.location.row === previous.location.row)
        && (cell.location.column === 0 || cell.location.column === previous.location.column + 1)
        && (cell.location.highByte === 0 || cell.location.highByte === previous.location.highByte)) {
        runLength++;
        cell.location.row = Math.max(previous.location.row, 1);
        cell.location.column = previous.location.column + 1;
        cell.location.highByte = Math.max(previous.location.highByte, 1);
      } else {
        if (runLength > 0 && previous !== undefined) {
          this._drawPlaceholderRun(previous, col - runLength, runLength, row);
        }
        runLength = 0;
        if (cell !== undefined) {
          runLength = 1;
          if (!cell.location.row) cell.location.row = 1;
          if (!cell.location.column) cell.location.column = 1;
          if (!cell.location.highByte) cell.location.highByte = 1;
        }
      }
      previous = cell ?? previous;
    }
  };

  private _placeholderCell(line: IBufferLine, col: number): IPlaceholderCell | undefined {
    if (!line.isCombined(col) && line.getCodePoint(col) !== PLACEHOLDER_CHAR) {
      return undefined;
    }
    const chars = line.getString(col);
    if (chars.codePointAt(0) !== PLACEHOLDER_CHAR) {
      return undefined;
    }

    const fg = line.getFg(col);
    const fgMode = fg & Attributes.CM_MASK;
    const imageId = fgMode === Attributes.CM_RGB
      ? fg & Attributes.RGB_MASK
      : fgMode === 0 ? 0 : fg & Attributes.PCOLOR_MASK;
    if (fgMode === 0) {
      return undefined;
    }

    // Placement IDs use underline color without an underline style.
    let placementId = 0;
    const underlineColor = line.getExtended(col)?.underlineColor ?? 0;
    if (underlineColor > 0) {
      const underlineMode = underlineColor & Attributes.CM_MASK;
      placementId = underlineMode === Attributes.CM_RGB
        ? underlineColor & Attributes.RGB_MASK
        : underlineMode === 0 ? 0 : underlineColor & Attributes.PCOLOR_MASK;
    }

    const location = decodePlaceholderLocation(chars);
    if (location.row < 0 || location.column < 0 || location.highByte < 0 || location.highByte > 256) return undefined;
    return { imageId, placementId, location };
  }

  private _drawPlaceholderRun(cell: IPlaceholderCell, startCol: number, count: number, row: number): void {
    const imageId = (cell.imageId | ((cell.location.highByte - 1) << 24)) >>> 0;
    const placement = this._virtualPlacementFor(imageId, cell.placementId);
    const spec = placement && this._storage.getImageSpec(placement.storageId);
    // `column` is 1-based and holds the last cell of the run.
    const gridRow = cell.location.row - 1;
    const gridCol = cell.location.column - count;
    if (!placement || !spec || gridRow < 0 || gridRow >= placement.rows || gridCol < 0) {
      return;
    }
    // Cells past the placement's box show nothing.
    const tiles = Math.min(count, placement.cols - gridCol);
    if (tiles <= 0) {
      return;
    }
    this._renderer.drawCellImage(spec, placement.cols, placement.rows, gridRow, gridCol, tiles, startCol, row);
  }
}
