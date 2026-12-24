// @ts-nocheck
// Vendored from @xterm/addon-image 0.10.0-beta.335 with Orca's patch applied. Do not edit by hand: see VENDOR.md.
// Copyright (c) 2019, 2020, 2021, 2022, 2023 The xterm.js authors (https://github.com/xtermjs/xterm.js). Licensed under the MIT License.
// Orca's changes: Copyright (c) 2026 Lovecast Inc. (https://github.com/stablyai/orca). Licensed under the MIT License.
/**
 * Copyright (c) 2023 The xterm.js authors. All rights reserved.
 * @license MIT
 */

import { IAddImageOpts } from './Types';
import { ImageStorage } from './ImageStorage';

/**
 * IIP (iTerm Image Protocol) specific image storage controller.
 *
 * Wraps the shared ImageStorage with IIP protocol semantics:
 * - Always uses scrolling mode (cursor advances with image)
 */
export class IIPImageStorage {
  private _addImageOpts: IAddImageOpts = { scrolling: true, layer: 'top', zIndex: 0, cursorPos: 'iip' };
  constructor(
    private readonly _storage: ImageStorage
  ) {}

  /**
   * Add an IIP image to storage.
   * Always uses scrolling mode — cursor advances past the image.
   */
  public addImage(img: HTMLCanvasElement | ImageBitmap): void {
    this._storage.addImage(img, this._addImageOpts);
  }
}
