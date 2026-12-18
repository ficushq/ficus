import type { AcceptedImageMimeType, ImageFormat } from './format'

/**
 * The largest image worth sending, from the model providers' own limits (checked December 2026):
 * Claude's high-resolution tier, the largest it reads, downscales anything over 2576 px on the long edge
 * or 4784 visual tokens of 28 x 28 px (about 3.75 megapixels). OpenAI's high detail fits images in
 * 2048 px and about 2.6 megapixels. Pixels beyond this are discarded by the provider anyway, so the
 * composer discards them first and uploads far fewer bytes.
 */
export const MAX_IMAGE_LONG_EDGE = 2576
export const MAX_IMAGE_PIXELS = 4784 * 28 * 28

/** JPEG and WebP quality for photos: visually lossless for photos at a fraction of the original size. */
export const PHOTO_QUALITY = 0.85
/** Lossy quality for a lossless image too large to keep lossless: high enough that text stays crisp. */
export const GRAPHIC_LOSSY_QUALITY = 0.92
/**
 * Screenshots and other lossless images stay lossless (PNG) up to this size, so text is never blurred.
 * Only a larger one, such as a photo saved as PNG, is re-encoded lossily when that is smaller.
 */
export const LOSSLESS_BUDGET_BYTES = 1.5 * 1024 * 1024

/** The size an image is scaled to so it fits the provider limits above, never enlarged. */
export function targetImageSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(
    1,
    MAX_IMAGE_LONG_EDGE / Math.max(width, height),
    Math.sqrt(MAX_IMAGE_PIXELS / (width * height))
  )
  if (scale >= 1) return { width, height }
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) }
}

/** Formats stored without loss, where hard edges and text are the norm (screenshots, diagrams). */
const LOSSLESS_SOURCE_FORMATS = new Set<ImageFormat>(['png', 'gif', 'bmp', 'tiff', 'ico'])

export interface EncodedImage {
  blob: Blob
  mimeType: AcceptedImageMimeType
}

/** A decoded image at its target size, ready to encode. */
export interface ImageSurface {
  /** Whether any pixel is not fully opaque; JPEG would flatten those onto black. */
  hasAlpha(): boolean
  /** Encodes the pixels, or resolves null when the browser cannot write that type. */
  encode(mimeType: 'image/png' | 'image/jpeg' | 'image/webp', quality?: number): Promise<Blob | null>
}

export interface EncodingChoice {
  format: ImageFormat
  /** The untouched file, offered when the server accepts its format and it carries no EXIF or XMP metadata. */
  original: EncodedImage | null
  /** The server does not accept the format, so the upload is converted to JPEG (PNG when it has transparency). */
  mustConvert: boolean
}

function smallest(candidates: (EncodedImage | null)[]): EncodedImage | null {
  let best: EncodedImage | null = null
  for (const candidate of candidates) if (candidate && (!best || candidate.blob.size < best.blob.size)) best = candidate
  return best
}

async function encodeAs(
  surface: ImageSurface,
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp',
  quality?: number
): Promise<EncodedImage | null> {
  const blob = await surface.encode(mimeType, quality)
  // Browsers that cannot write a type (Safari and WebP) quietly return PNG instead.
  return blob && blob.type === mimeType ? { blob, mimeType } : null
}

/**
 * Picks the smallest upload that stays fully legible to the model:
 * - lossless sources (screenshots, diagrams) stay PNG, or the original, unless even that is over
 *   {@link LOSSLESS_BUDGET_BYTES}; then a high-quality JPEG or WebP is used if it is smaller;
 * - photos are re-encoded as JPEG at {@link PHOTO_QUALITY}, or WebP when smaller, except that a format the
 *   server does not accept (HEIC, AVIF and the like) is always converted to JPEG;
 * - transparent images never become JPEG;
 * - the original wins whenever it is eligible and smaller than everything else.
 */
export async function chooseEncoding(surface: ImageSurface, choice: EncodingChoice): Promise<EncodedImage> {
  const alpha = choice.format === 'jpeg' ? false : surface.hasAlpha()
  const original = choice.original

  if (LOSSLESS_SOURCE_FORMATS.has(choice.format)) {
    const png = await encodeAs(surface, 'image/png')
    const lossless = smallest([original, png])
    if (lossless && lossless.blob.size <= LOSSLESS_BUDGET_BYTES) return lossless
    const lossy = smallest([
      alpha ? null : await encodeAs(surface, 'image/jpeg', GRAPHIC_LOSSY_QUALITY),
      choice.mustConvert && !alpha ? null : await encodeAs(surface, 'image/webp', GRAPHIC_LOSSY_QUALITY),
    ])
    const best = smallest([lossless, lossy])
    if (best) return best
    throw new Error('The browser could not encode the image')
  }

  const best = smallest([
    original,
    alpha ? null : await encodeAs(surface, 'image/jpeg', PHOTO_QUALITY),
    choice.mustConvert && !alpha ? null : await encodeAs(surface, 'image/webp', PHOTO_QUALITY),
    // A transparent photo in a browser without a WebP encoder can only stay lossless.
    alpha ? await encodeAs(surface, 'image/png') : null,
  ])
  if (best) return best
  throw new Error('The browser could not encode the image')
}
