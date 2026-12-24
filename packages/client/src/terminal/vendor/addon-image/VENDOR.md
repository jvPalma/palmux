# Vendored: `@xterm/addon-image` with Orca's Kitty placeholder support

The published addon draws SIXEL, iTerm2 IIP and direct Kitty images, but not Kitty's virtual
placements (`U=1` with U+10EEEE placeholder cells). Those are what a Kitty client sends inside tmux,
where only text survives a redraw. The published `lib/` is minified, so a source patch cannot apply to
it, and the addon's `src/` is kept here instead.

| | |
|---|---|
| Source | `src/` of the npm tarball `@xterm/addon-image@0.10.0-beta.335` |
| Tarball | https://registry.npmjs.org/@xterm/addon-image/-/addon-image-0.10.0-beta.335.tgz |
| Tarball integrity | `sha512-7iGE2455YETmJF+BePQthrC9MKdeMHZ+usY9j4G/U8l8wu7bCukgvAsWu0y1vQYW8UN1s6GQFOESqEhdvVwuew==` |
| Patch | https://raw.githubusercontent.com/stablyai/orca/9874d9b64518f097a55284d7c1ef6326aeaba4a0/config/patches/xterm-src/@xterm__addon-image@0.10.0-beta.335.src.patch |
| Patch commit | `9874d9b64518f097a55284d7c1ef6326aeaba4a0` of https://github.com/stablyai/orca |
| Patch sha256 | `3bca840c71d22bd86d5082da59c1b2568972c85c65e5a291d2b0ef200a5ac26b` |

The patch is applied whole (`patch -p1` in the unpacked `package/`). The other changes are the four-line
header on each file and the ones below, which a move to another version must carry over
(`src/terminal/kitty.test.tsx` fails without any of them, `TerminalPane.reports.test.tsx` without the
reply option):

- **`kitty/KittyGraphicsHandler.ts`: a chunk may have no payload.** `chafa -f kitty` (1.14) opens a
  transfer with `ESC _G a=T,…,m=1 ESC \` and closes it with `ESC _G m=0 ESC \`, neither with a `;`. The
  handler took both for commands of their own: the keys were dropped, the transfer stayed pending and
  nothing was drawn. An opening chunk that has the `;` and nothing after it was dropped as well. `end()`
  now treats all of them as chunks with an empty payload (`_isChunk`).
- **`ImageRenderer.ts`: no scaled copy of an image.** `_rescaleImage` kept a second canvas beside the
  original once the cells got smaller, and `ImageStorage` evicts only when an image arrives, so a smaller
  font took a phone past its limit. The method is gone, and tiles are scaled as they are drawn, which
  larger cells already did.
- **`PendingDecoder.ts` (a file of palmux's own), used by `ImageAddon.ts`,
  `kitty/KittyGraphicsHandler.ts`, `kitty/KittyGraphicsTypes.ts`, `IIPHandler.ts` and
  `SixelHandler.ts`: one budget for the images still arriving.** The Kitty handler counted its own
  unfinished transfers against `storageLimit`, and beside them the iTerm2 handler kept the decoder of a
  `MultipartFile` and the SIXEL handler the pixels of an open sequence, uncounted.
  `PendingBudget` is made in `ImageAddon.activate` and shared by the three; the Kitty and iTerm2 decoders
  are `PendingDecoder`s, which take their full capacity from it before they allocate and give it back on
  `release()`, after which they keep no memory. When there is no room the oldest transfer goes: a Kitty
  one is answered `ENOMEM:pending image budget exceeded`, as it was, and the rest of an iTerm2 one is
  ignored. A SIXEL is never the one that goes: nothing else is parsed while its sequence is open.
- **`PendingDecoder.ts`, `kitty/KittyGraphicsHandler.ts`: each chunk of a transfer may be padded.**
  `chafa -f kitty` (1.14) encodes every 512 bytes on their own, so each chunk ends in `=`, and the
  decoder takes nothing after padding: the transfer failed and nothing was drawn.
  `PendingDecoder.endPiece()` finishes such a chunk, and the next one goes on behind the decoded bytes,
  in the same memory. It writes the private state of the
  `Base64Decoder` of `xterm-wasm-parts` 0.4.1 (`_m32`, `_d`, `_inst`, `_ended`), so check it when that
  version moves. Padding inside a chunk is still an error.
- **`kitty/KittyGraphicsHandler.ts`: a refused transfer draws nothing.** `a=T` went on after
  `_handleTransmit` had stored nothing (a refused medium, an empty payload) and drew the older image of
  the same id. `_handleTransmit` says whether it stored one.
- **`SixelHandler.ts`: the size of a finished SIXEL is held to `pixelLimit`.** Without raster
  attributes the decoder grows each band on its own, and its memory limit counts those: one wide band
  over hundreds of narrow ones passed it and came out as a 14.7 MB image. It is dropped before its
  canvas and its pixels are made.
- **`kitty/KittyImageStorage.ts`: an image sent with no id gets one above 32 bits.** The counter began
  at 1 and knew nothing of the ids programs give, so such an image deleted the one with `i=1`.
- **`kitty/KittyImageStorage.ts`, `kitty/KittyGraphicsHandler.ts`: every physical placement of an image
  is remembered, with its placement id.** Only the last was, so `a=d` left the others on the screen, and
  its `p=` was dropped, so a deletion that named one placement (`a=d,d=i,i=7,p=1`) took none away.
  `_physicalStorageIds` holds the image and the placement id of each, as `_virtualStorageIds` does for
  the virtual ones, and an eviction or a reset takes the record out with the image.
- **`kitty/KittyImageStorage.ts`: a placement shown again moves.** A second `a=p,i=7,p=1` left the first
  one on the screen and in the decoded store. `addImage` takes away the one with the same placement id,
  as `addVirtualPlacement` does; placements with no id stay side by side. The two kinds share their ids:
  `p=1` shown at placeholder cells (`U=1`) takes the `p=1` on the screen away, and the other way round,
  once the new one is stored, so a refused one leaves the old one where it is.
- **`kitty/KittyGraphicsHandler.ts`, `IIPHandler.ts`: a browser with no `createImageBitmap` draws no
  image, and nothing more.** The Kitty handler had a fallback that ended in the same missing function, so
  its promise never settled, and the iTerm2 handler threw out of the parser. Either way the terminal took
  no more output. Every way to draw needs the function, so the fallback is gone: a Kitty image is answered
  `EINVAL:image rendering failed` and an iTerm2 one is dropped.
- **`Types.ts`, `kitty/KittyGraphicsHandler.ts`: `onKittyReply`.** The answers to Kitty commands go to
  this option when it is given. By default they go through xterm's `triggerDataEvent`, which sends
  nothing while `disableStdin` is set, as it is on a phone, and says nothing of which connection a
  command came from.

## Known limits

- **Image numbers (the `I` key) are not supported**, here or upstream. The key is read only to refuse a
  command that has `i` as well. An image sent with `I` alone is kept under an id the program is not told,
  so `a=p,I=…` shows nothing and `a=d,d=n` deletes nothing, both without an answer.
- **A placeholder cell names its placement only when it is underlined as well.** A program puts the
  placement id in the cell's underline colour (`SGR 58`), and the protocol asks for no underline. xterm
  keeps the extended attributes of a cell only while it has an underline style, a link or an image
  (`ExtendedAttrs.isEmpty` does not look at the colour, and `SGR 58` alone does not mark the cell), so
  the colour is gone before the cell is stored, and the addon, which reads stored cells, has nothing to
  read it from. Such a cell counts as one that names no placement and shows the image's first one still
  there. An image with one placement at placeholder cells is drawn right; one with several shows the first
  in all of them, at that one's size in cells. A program that sets an underline style too gets each its own.

## Rules

- **`readKittyFile` is never passed.** It is the one door to the host's files: with it, any program
  that prints to the terminal could name a path to read. Without it a `t=f` transmission is answered
  `ENOTSUP:file transmission unavailable`.
- **It moves with xterm.** It reaches into xterm's internals and imports values from xterm's own
  source, so it is good for the `@xterm/xterm` pinned beside it and for no other version. To move, take
  the new tarball's `src/`, a patch made for that exact version, and run `src/terminal/kitty.test.tsx`.
- `common/…` and `browser/…` are xterm's own path aliases. `vite.config.ts` points them at
  `node_modules/@xterm/xterm/src/`, and `vite-vendor-ts.ts` compiles both trees. TypeScript does not
  resolve them, hence `@ts-nocheck`.

## Licences

Both parts are under the MIT License.

### xterm.js

```text
Copyright (c) 2019, 2020, 2021, 2022, 2023 The xterm.js authors (https://github.com/xtermjs/xterm.js)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### Orca

```text
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
