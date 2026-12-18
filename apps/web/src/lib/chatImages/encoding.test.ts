import { describe, expect, test } from 'bun:test'
import {
  GRAPHIC_LOSSY_QUALITY,
  LOSSLESS_BUDGET_BYTES,
  MAX_IMAGE_LONG_EDGE,
  MAX_IMAGE_PIXELS,
  PHOTO_QUALITY,
  chooseEncoding,
  targetImageSize,
  type ImageSurface,
} from './encoding'

const KB = 1024
const MB = 1024 * KB

describe('targetImageSize', () => {
  test.each([
    ['a 12 MP phone photo', 4032, 3024, 2236, 1677],
    ['a Retina laptop screenshot', 2880, 1800, 2449, 1531],
    ['a larger Retina screenshot', 3456, 2234, 2408, 1557],
    ['a panorama, limited by its long edge', 10000, 500, 2576, 128],
    ['a tall phone screenshot', 1170, 2532, 1170, 2532],
    ['an image already within the limits', 1000, 800, 1000, 800],
    ['a tiny image, never enlarged', 16, 16, 16, 16],
  ])('%s: %ix%i becomes %ix%i', (_name, width, height, expectedWidth, expectedHeight) => {
    const size = targetImageSize(width, height)
    expect(size).toEqual({ width: expectedWidth, height: expectedHeight })
    expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(MAX_IMAGE_LONG_EDGE)
    expect(size.width * size.height).toBeLessThanOrEqual(MAX_IMAGE_PIXELS)
  })
})

type Encoded = 'image/png' | 'image/jpeg' | 'image/webp'

/** A surface whose encoders produce blobs of the given sizes; a missing size means the browser cannot write it. */
function surface(sizes: Partial<Record<Encoded, number>>, { alpha = false, webpFallsBackToPng = false } = {}) {
  const calls: { mimeType: Encoded; quality?: number }[] = []
  const fake: ImageSurface = {
    hasAlpha: () => alpha,
    encode: async (mimeType, quality) => {
      calls.push({ mimeType, quality })
      if (mimeType === 'image/webp' && webpFallsBackToPng) return blob(sizes['image/png'] ?? 1, 'image/png')
      const size = sizes[mimeType]
      return size === undefined ? null : blob(size, mimeType)
    },
  }
  return { fake, calls }
}

function blob(size: number, type: string) {
  return new Blob([new Uint8Array(size)], { type })
}

function original(size: number, mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp') {
  return { blob: blob(size, mimeType), mimeType }
}

describe('chooseEncoding for photos', () => {
  test('re-encodes a JPEG photo at photo quality and keeps WebP when it is smaller', async () => {
    const { fake, calls } = surface({ 'image/jpeg': 700 * KB, 'image/webp': 520 * KB })
    const chosen = await chooseEncoding(fake, { format: 'jpeg', original: null, mustConvert: false })
    expect(chosen.mimeType).toBe('image/webp')
    expect(chosen.blob.size).toBe(520 * KB)
    expect(calls).toEqual([
      { mimeType: 'image/jpeg', quality: PHOTO_QUALITY },
      { mimeType: 'image/webp', quality: PHOTO_QUALITY },
    ])
  })

  test('converts a HEIC photo to JPEG, never WebP, even when WebP would be smaller', async () => {
    const { fake, calls } = surface({ 'image/jpeg': 700 * KB, 'image/webp': 400 * KB })
    const chosen = await chooseEncoding(fake, { format: 'heic', original: null, mustConvert: true })
    expect(chosen.mimeType).toBe('image/jpeg')
    expect(calls.map((call) => call.mimeType)).toEqual(['image/jpeg'])
  })

  test('keeps the original when it is already the smallest', async () => {
    const small = original(90 * KB, 'image/jpeg')
    const { fake } = surface({ 'image/jpeg': 120 * KB, 'image/webp': 110 * KB })
    const chosen = await chooseEncoding(fake, { format: 'jpeg', original: small, mustConvert: false })
    expect(chosen).toBe(small)
  })

  test('ignores a WebP request that a browser without a WebP encoder answers with PNG', async () => {
    const { fake } = surface({ 'image/jpeg': 700 * KB, 'image/png': 200 * KB }, { webpFallsBackToPng: true })
    const chosen = await chooseEncoding(fake, { format: 'webp', original: null, mustConvert: false })
    expect(chosen.mimeType).toBe('image/jpeg')
  })

  test('never flattens a transparent photo into JPEG', async () => {
    const { fake, calls } = surface(
      { 'image/jpeg': 100 * KB, 'image/webp': 300 * KB, 'image/png': 900 * KB },
      { alpha: true }
    )
    const chosen = await chooseEncoding(fake, { format: 'avif', original: null, mustConvert: true })
    expect(chosen.mimeType).toBe('image/webp')
    expect(calls.map((call) => call.mimeType)).not.toContain('image/jpeg')
  })

  test('a JPEG source is never checked for transparency', async () => {
    let checked = false
    const { fake } = surface({ 'image/jpeg': 100 * KB })
    const chosen = await chooseEncoding(
      {
        ...fake,
        hasAlpha: () => {
          checked = true
          return true
        },
      },
      { format: 'jpeg', original: null, mustConvert: false }
    )
    expect(checked).toBe(false)
    expect(chosen.mimeType).toBe('image/jpeg')
  })
})

describe('chooseEncoding for screenshots and other lossless images', () => {
  test('keeps a screenshot lossless even when JPEG would be smaller, so text stays sharp', async () => {
    const { fake, calls } = surface({ 'image/png': 900 * KB, 'image/jpeg': 300 * KB, 'image/webp': 250 * KB })
    const chosen = await chooseEncoding(fake, { format: 'png', original: null, mustConvert: false })
    expect(chosen.mimeType).toBe('image/png')
    expect(chosen.blob.size).toBe(900 * KB)
    expect(calls.map((call) => call.mimeType)).toEqual(['image/png'])
  })

  test('keeps the original PNG when it is smaller than the re-encoded one', async () => {
    const small = original(400 * KB, 'image/png')
    const { fake } = surface({ 'image/png': 450 * KB })
    expect(await chooseEncoding(fake, { format: 'png', original: small, mustConvert: false })).toBe(small)
  })

  test('uses high-quality lossy encoding only when the lossless image is over its budget and lossy is smaller', async () => {
    const { fake, calls } = surface({
      'image/png': LOSSLESS_BUDGET_BYTES + 1,
      'image/jpeg': 600 * KB,
      'image/webp': 450 * KB,
    })
    const chosen = await chooseEncoding(fake, { format: 'png', original: null, mustConvert: false })
    expect(chosen.mimeType).toBe('image/webp')
    expect(calls.slice(1)).toEqual([
      { mimeType: 'image/jpeg', quality: GRAPHIC_LOSSY_QUALITY },
      { mimeType: 'image/webp', quality: GRAPHIC_LOSSY_QUALITY },
    ])
  })

  test('stays lossless over budget when lossy is no smaller', async () => {
    const { fake } = surface({ 'image/png': 2 * MB, 'image/jpeg': 3 * MB, 'image/webp': 3 * MB })
    expect((await chooseEncoding(fake, { format: 'png', original: null, mustConvert: false })).mimeType).toBe(
      'image/png'
    )
  })

  test('converts a BMP or TIFF to PNG, or to JPEG rather than WebP when PNG is too large', async () => {
    const fits = surface({ 'image/png': 300 * KB, 'image/jpeg': 100 * KB })
    expect((await chooseEncoding(fits.fake, { format: 'bmp', original: null, mustConvert: true })).mimeType).toBe(
      'image/png'
    )
    const large = surface({ 'image/png': 4 * MB, 'image/jpeg': 800 * KB, 'image/webp': 500 * KB })
    const chosen = await chooseEncoding(large.fake, { format: 'tiff', original: null, mustConvert: true })
    expect(chosen.mimeType).toBe('image/jpeg')
    expect(large.calls.map((call) => call.mimeType)).not.toContain('image/webp')
  })

  test('a large transparent graphic is never turned into JPEG', async () => {
    const { fake } = surface({ 'image/png': 3 * MB, 'image/jpeg': 200 * KB, 'image/webp': 900 * KB }, { alpha: true })
    expect((await chooseEncoding(fake, { format: 'png', original: null, mustConvert: false })).mimeType).toBe(
      'image/webp'
    )
  })

  test('fails when the browser can encode nothing at all', async () => {
    const { fake } = surface({})
    await expect(chooseEncoding(fake, { format: 'png', original: null, mustConvert: false })).rejects.toThrow(
      'could not encode'
    )
  })
})
