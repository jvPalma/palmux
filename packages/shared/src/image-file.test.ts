import { describe, expect, it } from 'vitest';
import { imageContentType, isImageFile, viewableContentType, viewableKind } from './image-file';

describe('isImageFile', () => {
  it('recognises image extensions, case-insensitive', () => {
    for (const p of ['a.png', 'a.JPG', 'dir/a.webp', 'a.avif', 'a.svg', 'a.jpe', 'a.jfif', 'a.apng']) {
      expect(isImageFile(p)).toBe(true);
    }
  });

  it('rejects text, dotless and dotted-nowhere names', () => {
    for (const p of ['a.md', 'a.ts', 'a.tar.gz', 'png', '.png', 'a.png.txt']) {
      expect(isImageFile(p)).toBe(false);
    }
  });

  it('does not read an Object.prototype member as an extension', () => {
    for (const p of ['notes.constructor', 'notes.__proto__', 'notes.toString', 'notes.hasOwnProperty']) {
      expect(isImageFile(p)).toBe(false);
      expect(imageContentType(p)).toBeNull();
      expect(viewableKind(p)).toBeNull();
      expect(viewableContentType(p)).toBeNull();
    }
  });

  it('does not count a pdf or a media file as an image', () => {
    for (const p of ['a.pdf', 'a.mp3', 'a.mp4']) expect(isImageFile(p)).toBe(false);
  });
});

describe('imageContentType', () => {
  it('maps every extension to its mime type', () => {
    expect(imageContentType('a.png')).toBe('image/png');
    expect(imageContentType('a.JPEG')).toBe('image/jpeg');
    expect(imageContentType('a.jfif')).toBe('image/jpeg');
    expect(imageContentType('a.apng')).toBe('image/apng');
    expect(imageContentType('a.gif')).toBe('image/gif');
    expect(imageContentType('a.svg')).toBe('image/svg+xml');
    expect(imageContentType('a.ico')).toBe('image/x-icon');
  });

  it('answers null for a non-image name', () => {
    expect(imageContentType('a.md')).toBeNull();
    expect(imageContentType('a')).toBeNull();
    expect(imageContentType('a.pdf')).toBeNull();
  });
});

describe('viewableKind', () => {
  it('names the kind of every viewable extension, case-insensitive', () => {
    expect(viewableKind('/x/a.PNG')).toBe('image');
    expect(viewableKind('/x/a.pdf')).toBe('pdf');
    for (const e of ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac', 'weba']) {
      expect(viewableKind(`a.${e}`)).toBe('audio');
    }
    for (const e of ['mp4', 'm4v', 'webm', 'ogv', 'mov']) {
      expect(viewableKind(`a.${e}`)).toBe('video');
    }
  });

  it('answers null for everything else', () => {
    for (const p of ['a.md', 'a.zip', 'a.heic', 'a', '.pdf', 'a.pdf.txt', 'a.tar.gz']) {
      expect(viewableKind(p)).toBeNull();
    }
  });

  // The kind is the extension of the FILE's name. A dotfile such as `.pdf` has none, and a dot in
  // a folder's name is no extension of the file inside it: both used to open a viewer on bytes it
  // could not show, where the editor would have opened the file.
  it('reads the extension from the last path component only', () => {
    for (const p of [
      '/work/.pdf',
      '/work/.mp3',
      '/work/.PNG',
      '/work/v1.2/README',
      '/a.pdf/notes',
    ]) {
      expect(viewableKind(p), p).toBeNull();
      expect(viewableContentType(p), p).toBeNull();
    }
    expect(viewableKind('/work/.report.pdf')).toBe('pdf');
    expect(viewableKind('/work/v1.2/clip.mp4')).toBe('video');
    expect(viewableContentType('/work/.report.pdf')).toBe('application/pdf');
  });

  it('gives each kind a content type', () => {
    expect(viewableContentType('a.pdf')).toBe('application/pdf');
    expect(viewableContentType('a.mp3')).toBe('audio/mpeg');
    expect(viewableContentType('a.mp4')).toBe('video/mp4');
    expect(viewableContentType('a.webm')).toBe('video/webm');
    expect(viewableContentType('a.txt')).toBeNull();
  });
});
