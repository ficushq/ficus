import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { ImageDecodeError, processImage, type ImageProcessingEnvironment } from './process'

const KB = 1024

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0))
const PNG_HEAD = [0x89, ...ascii('PNG\r\n'), 0x1a, 0x0a, 0, 0, 0, 13, ...ascii('IHDR'), ...new Array(17).fill(0)]
const HEIC_HEAD = [0, 0, 0, 24, ...ascii('ftypheic'), 0, 0, 0, 0, ...ascii('mif1heic'), 0, 0, 0, 8, ...ascii('meta')]
const JPEG_EXIF = [0xff, 0xd8, 0xff, 0xe1, 0, 14, ...ascii('Exif'), 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xda, 0, 2]
const JPEG_PLAIN = [0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xda, 0, 2]
const GIF_ANIMATED = [
  ...ascii('GIF89a'),
  1,
  0,
  1,
  0,
  0,
  0,
  0,
  ...[0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 0x01, 0],
  ...[0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 0x01, 0],
  0x3b,
]

function file(head: number[], name: string, type: string, size = head.length) {
  const body = new Uint8Array(Math.max(size, head.length))
  body.set(head)
  return new File([body], name, { type })
}

interface FakeCanvas {
  width: number
  height: number
  /** The size it was created at; processing zeroes width and height to release a canvas. */
  created: [number, number]
  draws: { width: number; height: number }[]
  getContext(): unknown
}

/** A canvas stand-in that records what is drawn on it and reports opaque pixels unless told otherwise. */
function environment(options: { encodedSizes?: Record<string, number>; alpha?: boolean } = {}) {
  const canvases: FakeCanvas[] = []
  const encodes: { mimeType: string; quality?: number; width: number; height: number }[] = []
  const decodeHeic = mock(async () => ({ width: 3992, height: 2992, data: new Uint8ClampedArray(4) }) as ImageData)
  const env: ImageProcessingEnvironment = {
    createCanvas: (width, height) => {
      const canvas: FakeCanvas = {
        width,
        height,
        created: [width, height],
        draws: [],
        getContext: () => ({
          drawImage: (_source: unknown, _x: number, _y: number, w: number, h: number) =>
            canvas.draws.push({ width: w, height: h }),
          getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, options.alpha ? 128 : 255]) }),
          putImageData: () => undefined,
        }),
      }
      canvases.push(canvas)
      return canvas as unknown as OffscreenCanvas
    },
    encodeCanvas: async (canvas, mimeType, quality) => {
      encodes.push({ mimeType, quality, width: canvas.width, height: canvas.height })
      const size = (options.encodedSizes ?? { 'image/png': 300 * KB, 'image/jpeg': 200 * KB, 'image/webp': 150 * KB })[
        mimeType
      ]
      return size === undefined ? null : new Blob([new Uint8Array(size)], { type: mimeType })
    },
    decodeHeic,
  }
  return { env, canvases, encodes, decodeHeic }
}

let decodable: (blob: Blob | ImageData) => { width: number; height: number } | null
const originalCreateImageBitmap = globalThis.createImageBitmap

beforeEach(() => {
  decodable = () => ({ width: 1200, height: 800 })
  globalThis.createImageBitmap = mock(async (source: Blob | ImageData) => {
    const size = decodable(source)
    if (!size) throw new DOMException('The source image could not be decoded.', 'InvalidStateError')
    return { ...size, close: () => undefined } as ImageBitmap
  }) as unknown as typeof createImageBitmap
})

afterEach(() => {
  globalThis.createImageBitmap = originalCreateImageBitmap
})

describe('processImage', () => {
  test('converts a HEIC the browser cannot decode with the bundled decoder, to JPEG at the model size', async () => {
    // Chrome and Firefox cannot decode HEIC natively; only the decoder's pixels decode.
    decodable = (source) => (source instanceof Blob ? null : { width: 3992, height: 2992 })
    const { env, encodes, decodeHeic } = environment()
    const result = await processImage(file(HEIC_HEAD, 'IMG_0001.HEIC', '', 3 * 1024 * KB), env)
    expect(decodeHeic).toHaveBeenCalledTimes(1)
    expect(result.mimeType).toBe('image/jpeg')
    expect(result.sourceFormat).toBe('heic')
    expect(result.untouched).toBe(false)
    expect(encodes).toEqual([{ mimeType: 'image/jpeg', quality: 0.85, width: 2237, height: 1676 }])
  })

  test('uses native HEIC decoding where the browser has it (Safari) and skips the bundled decoder', async () => {
    const { env, decodeHeic } = environment()
    const result = await processImage(file(HEIC_HEAD, 'IMG_0001.HEIC', 'image/heic'), env)
    expect(decodeHeic).not.toHaveBeenCalled()
    expect(result.mimeType).toBe('image/jpeg')
  })

  test('recognises a HEIC by its bytes even when it is named and typed as a JPEG', async () => {
    const { env } = environment()
    const result = await processImage(file(HEIC_HEAD, 'photo.jpg', 'image/jpeg'), env)
    expect(result.sourceFormat).toBe('heic')
    expect(result.mimeType).toBe('image/jpeg')
  })

  test('scales a large image down in halving steps before the final draw', async () => {
    decodable = () => ({ width: 8000, height: 6000 })
    const { env, canvases } = environment()
    await processImage(file(JPEG_PLAIN, 'big.jpg', 'image/jpeg'), env)
    // 8000x6000 is drawn at 4000x3000 first, then at its 2236x1677 target.
    expect(canvases.map((canvas) => canvas.created)).toEqual([
      [4000, 3000],
      [2236, 1677],
    ])
  })

  test('keeps a small screenshot as it is when that is smallest', async () => {
    const { env } = environment({ encodedSizes: { 'image/png': 400 * KB } })
    const screenshot = file(PNG_HEAD, 'shot.png', 'image/png', 120 * KB)
    const result = await processImage(screenshot, env)
    expect(result.untouched).toBe(true)
    expect(result.blob).toBe(screenshot)
  })

  test('keeps a large screenshot as it is when its original PNG is smaller than the scaled one', async () => {
    decodable = () => ({ width: 2880, height: 1800 })
    const { env } = environment({ encodedSizes: { 'image/png': 1600 * KB, 'image/jpeg': 500 * KB } })
    const screenshot = file(PNG_HEAD, 'retina.png', 'image/png', 1300 * KB)
    const result = await processImage(screenshot, env)
    expect(result.untouched).toBe(true)
    expect(result.blob).toBe(screenshot)
  })

  test('always re-encodes a JPEG carrying EXIF, so location data and rotation do not reach the model', async () => {
    const { env } = environment({ encodedSizes: { 'image/jpeg': 200 * KB, 'image/webp': 220 * KB } })
    const withExif = await processImage(file(JPEG_EXIF, 'phone.jpg', 'image/jpeg', 100 * KB), env)
    expect(withExif.untouched).toBe(false)
    const plain = await processImage(file(JPEG_PLAIN, 'plain.jpg', 'image/jpeg', 100 * KB), env)
    expect(plain.untouched).toBe(true)
  })

  test('leaves an animated GIF untouched without decoding it', async () => {
    const { env } = environment()
    const animation = file(GIF_ANIMATED, 'party.gif', 'image/gif')
    const result = await processImage(animation, env)
    expect(result).toEqual({ blob: animation, mimeType: 'image/gif', sourceFormat: 'gif', untouched: true })
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled()
  })

  test('reports a file nothing can decode as an ImageDecodeError', async () => {
    decodable = () => null
    const { env } = environment()
    await expect(processImage(file([1, 2, 3, 4], 'broken.png', 'image/png'), env)).rejects.toBeInstanceOf(
      ImageDecodeError
    )
  })

  test('reports a HEIC the bundled decoder cannot read as an ImageDecodeError', async () => {
    decodable = () => null
    const { env, decodeHeic } = environment()
    decodeHeic.mockImplementation(async () => {
      throw new Error('Unsupported feature: Unsupported codec')
    })
    await expect(processImage(file(HEIC_HEAD, 'IMG_0002.HEIC', ''), env)).rejects.toBeInstanceOf(ImageDecodeError)
  })

  test('does not report a HEIC as unreadable when only its decoder failed to load', async () => {
    decodable = () => null
    const { env, decodeHeic } = environment()
    decodeHeic.mockImplementation(async () => {
      throw Object.assign(new Error('The HEIC decoder could not be loaded'), { name: 'HeicDecoderUnavailable' })
    })
    const attempt = processImage(file(HEIC_HEAD, 'IMG_0003.HEIC', ''), env)
    await expect(attempt).rejects.toThrow('could not be loaded')
    await expect(attempt).rejects.not.toBeInstanceOf(ImageDecodeError)
  })

  test('re-encodes a small PNG carrying EXIF instead of sending it as it is', async () => {
    const { env } = environment({ encodedSizes: { 'image/png': 400 * KB } })
    const withExif = [...PNG_HEAD, 0, 0, 0, 4, ...ascii('eXIf'), 0, 0, 0, 0, 0, 0, 0, 0]
    const result = await processImage(file(withExif, 'shot.png', 'image/png', 120 * KB), env)
    expect(result.untouched).toBe(false)
  })

  test('falls back to element decoding on the page for formats only an image element can read', async () => {
    decodable = () => null
    const { env } = environment()
    env.decodeWithElement = mock(async () => ({
      source: {} as CanvasImageSource,
      width: 640,
      height: 480,
      close: () => undefined,
    }))
    const result = await processImage(file(ascii('II*\0'), 'scan.tiff', 'image/tiff'), env)
    expect(env.decodeWithElement).toHaveBeenCalledTimes(1)
    expect(result.mimeType).toBe('image/png')
  })
})
