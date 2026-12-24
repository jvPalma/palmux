// ── The image addon's chunk ───────────────────────────────────────────────────
//
// The addon, with its decoders and the whole of Kitty's protocol, is large and no use to a page
// that shows no terminal or has inline images off. So it is a chunk of its own, asked for with the
// first terminal that draws images and kept for the ones after it.

type ImageModule = typeof import('./vendor/addon-image/ImageAddon');

let loaded: ImageModule | null = null;

/** The addon's module if it is here already, which every terminal but the first finds. */
export const loadedImageModule = (): ImageModule | null => loaded;

/** Null when the chunk cannot be loaded (a deploy replaced it): the terminal goes on without images. */
export const loadImageModule = async (): Promise<ImageModule | null> => {
  try {
    loaded = await import('./vendor/addon-image/ImageAddon');
  } catch (error) {
    console.warn('palmux: inline images are off, their code could not be loaded', error);
  }
  return loaded;
};
