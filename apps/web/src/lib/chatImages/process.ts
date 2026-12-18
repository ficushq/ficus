import { chooseEncoding, targetImageSize, type ImageSurface } from './encoding'
import {
  ACCEPTED_FORMAT_MIME,
  claimedImageFormat,
  hasEmbeddedMetadata,
  isAnimatedImage,
  sniffImageFormat,
  type AcceptedImageMimeType,
  type ImageFormat,
} from './format'

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement
type AnyContext = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D

/** A decoded image, already turned the right way up. */
export interface DecodedImage {
  source: CanvasImageSource
  width: number
  height: number
  close(): void
}

/** What processing needs from where it runs: a worker with OffscreenCanvas, or the page with canvas elements. */
export interface ImageProcessingEnvironment {
  createCanvas(width: number, height: number): AnyCanvas
  encodeCanvas(canvas: AnyCanvas, mimeType: string, quality?: number): Promise<Blob | null>
  /** Decodes HEIC/HEIF to pixels with the bundled decoder, for browsers that cannot do it natively. */
  decodeHeic(bytes: Uint8Array): Promise<ImageData>
  /** Last-resort decoding through an image element, only available on the page. */
  decodeWithElement?: (blob: Blob) => Promise<DecodedImage>
}

export interface ProcessedImage {
  blob: Blob
  mimeType: AcceptedImageMimeType
  /** The format the file really was, from its bytes. */
  sourceFormat: ImageFormat
  /** Whether the upload is the file exactly as it was chosen. */
  untouched: boolean
}

/** The file could not be decoded as an image: it is damaged or a format this browser cannot read. */
export class ImageDecodeError extends Error {
  constructor(message = 'The image could not be decoded') {
    super(message)
    this.name = 'ImageDecodeError'
  }
}

async function decodeWithBitmap(blob: Blob): Promise<DecodedImage> {
  let bitmap: ImageBitmap
  try {
    // from-image is the default, named here because the rotation must follow the EXIF orientation.
    bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' })
  } catch (error) {
    // Older engines reject the options bag itself; try once more without it.
    if (!(error instanceof TypeError)) throw error
    bitmap = await createImageBitmap(blob)
  }
  return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() }
}

async function decodeImage(
  blob: Blob,
  bytes: Uint8Array,
  format: ImageFormat,
  environment: ImageProcessingEnvironment
): Promise<DecodedImage> {
  const canBitmap = typeof createImageBitmap === 'function'
  if (canBitmap) {
    try {
      return await decodeWithBitmap(blob)
    } catch {
      // Not natively decodable here; HEIC has its own decoder, other formats may still decode via an element.
    }
  }
  if (format === 'heic') {
    let pixels: ImageData
    try {
      pixels = await environment.decodeHeic(bytes)
    } catch (error) {
      // A decoder that did not load says nothing about the file, so it is not reported as unreadable.
      if (error instanceof Error && error.name === 'HeicDecoderUnavailable') throw error
      throw new ImageDecodeError(error instanceof Error ? error.message : undefined)
    }
    // The decoder has already applied the HEIF rotation and mirroring.
    if (canBitmap) {
      const bitmap = await createImageBitmap(pixels)
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() }
    }
    const canvas = environment.createCanvas(pixels.width, pixels.height)
    context2d(canvas).putImageData(pixels, 0, 0)
    return { source: canvas, width: pixels.width, height: pixels.height, close: () => releaseCanvas(canvas) }
  }
  if (environment.decodeWithElement) {
    try {
      return await environment.decodeWithElement(blob)
    } catch {
      // Fall through to the decode error below.
    }
  }
  throw new ImageDecodeError()
}

function context2d(canvas: AnyCanvas): AnyContext {
  const context = canvas.getContext('2d') as AnyContext | null
  if (!context) throw new Error('The browser could not create a 2D canvas')
  return context
}

/** Lets the browser free a canvas's pixel memory right away instead of on garbage collection. */
function releaseCanvas(canvas: AnyCanvas): void {
  canvas.width = 0
  canvas.height = 0
}

/**
 * Draws the image at its target size. A large reduction is done in halving steps, because a single
 * bilinear step skips pixels and makes fine text shimmer; each step keeps all of the detail it can.
 */
function drawScaled(environment: ImageProcessingEnvironment, image: DecodedImage, width: number, height: number) {
  let source: CanvasImageSource = image.source
  let sourceWidth = image.width
  let sourceHeight = image.height
  const intermediates: AnyCanvas[] = []
  while (sourceWidth / 2 >= width && sourceHeight / 2 >= height) {
    const stepWidth = Math.max(width, Math.floor(sourceWidth / 2))
    const stepHeight = Math.max(height, Math.floor(sourceHeight / 2))
    const step = environment.createCanvas(stepWidth, stepHeight)
    const stepContext = context2d(step)
    stepContext.imageSmoothingEnabled = true
    stepContext.imageSmoothingQuality = 'high'
    stepContext.drawImage(source, 0, 0, stepWidth, stepHeight)
    intermediates.push(step)
    source = step
    sourceWidth = stepWidth
    sourceHeight = stepHeight
  }
  const canvas = environment.createCanvas(width, height)
  const context = context2d(canvas)
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(source, 0, 0, width, height)
  intermediates.forEach(releaseCanvas)
  return { canvas, context }
}

function surfaceFor(
  environment: ImageProcessingEnvironment,
  canvas: AnyCanvas,
  context: AnyContext,
  width: number,
  height: number
): ImageSurface {
  return {
    hasAlpha() {
      const data = context.getImageData(0, 0, width, height).data
      for (let index = 3; index < data.length; index += 4) if (data[index] !== 255) return true
      return false
    },
    encode: (mimeType, quality) => environment.encodeCanvas(canvas, mimeType, quality),
  }
}

/**
 * Turns a chosen image into the upload the composer sends: converted to a format the server accepts,
 * scaled to what the model reads, re-encoded without its metadata, and as small as it can be while
 * staying legible. Animated images are left untouched so they keep every frame.
 */
export async function processImage(
  file: Blob & { name?: string },
  environment: ImageProcessingEnvironment
): Promise<ProcessedImage> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const sniffed = sniffImageFormat(bytes)
  const format = sniffed === 'unknown' ? claimedImageFormat({ name: file.name ?? '', type: file.type }) : sniffed
  const acceptedMimeType = ACCEPTED_FORMAT_MIME[format]

  if (acceptedMimeType && isAnimatedImage(format, bytes))
    return { blob: file, mimeType: acceptedMimeType, sourceFormat: format, untouched: true }

  const image = await decodeImage(file, bytes, format, environment)
  try {
    const { width, height } = targetImageSize(image.width, image.height)
    // The original competes too, even at a larger size: the provider scales it down the same way, and a
    // screenshot's original PNG is often smaller than the browser's PNG of the scaled copy.
    const originalEligible = Boolean(acceptedMimeType) && !hasEmbeddedMetadata(format, bytes)
    const { canvas, context } = drawScaled(environment, image, width, height)
    try {
      const chosen = await chooseEncoding(surfaceFor(environment, canvas, context, width, height), {
        format,
        original: originalEligible && acceptedMimeType ? { blob: file, mimeType: acceptedMimeType } : null,
        mustConvert: !acceptedMimeType,
      })
      return {
        blob: chosen.blob,
        mimeType: chosen.mimeType,
        sourceFormat: format,
        untouched: chosen.blob === file,
      }
    } finally {
      releaseCanvas(canvas)
    }
  } finally {
    image.close()
  }
}
