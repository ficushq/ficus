import { decodeHeic } from './heic'
import type { DecodedImage, ImageProcessingEnvironment } from './process'

/** Processing inside a worker: OffscreenCanvas for drawing and encoding. */
export function offscreenEnvironment(): ImageProcessingEnvironment {
  return {
    createCanvas: (width, height) => new OffscreenCanvas(width, height),
    encodeCanvas: async (canvas, mimeType, quality) => {
      try {
        return await (canvas as OffscreenCanvas).convertToBlob({ type: mimeType, quality })
      } catch {
        return null
      }
    },
    decodeHeic,
  }
}

function decodeWithElement(blob: Blob): Promise<DecodedImage> {
  const url = URL.createObjectURL(blob)
  const image = new Image()
  image.src = url
  return image.decode().then(
    () => ({
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    }),
    (error: unknown) => {
      URL.revokeObjectURL(url)
      throw error
    }
  )
}

/** Processing on the page, for browsers without OffscreenCanvas in workers: canvas elements instead. */
export function pageEnvironment(): ImageProcessingEnvironment {
  return {
    createCanvas: (width, height) => {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      return canvas
    },
    encodeCanvas: (canvas, mimeType, quality) =>
      new Promise((resolve) => {
        try {
          ;(canvas as HTMLCanvasElement).toBlob(resolve, mimeType, quality)
        } catch {
          resolve(null)
        }
      }),
    decodeHeic,
    decodeWithElement,
  }
}
