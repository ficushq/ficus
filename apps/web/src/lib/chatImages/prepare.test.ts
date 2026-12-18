import { describe, expect, mock, test } from 'bun:test'
import { ImageUnreadable, prepareChatImage } from './prepare'
import type { ProcessedImage } from './process'

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0))
const PNG_HEAD = [0x89, ...ascii('PNG\r\n'), 0x1a, 0x0a]
const HEIC_HEAD = [0, 0, 0, 24, ...ascii('ftypheic'), 0, 0, 0, 0, ...ascii('mif1heic')]

function file(head: number[], name: string, type: string, size = 64) {
  const body = new Uint8Array(size)
  body.set(head)
  return new File([body], name, { type })
}

function jpeg(size: number): ProcessedImage {
  return {
    blob: new Blob([new Uint8Array(size)], { type: 'image/jpeg' }),
    mimeType: 'image/jpeg',
    sourceFormat: 'heic',
    untouched: false,
  }
}

describe('prepareChatImage', () => {
  test('returns the processed upload as a file named for its new format', async () => {
    const photo = file(HEIC_HEAD, 'IMG_0001.HEIC', '', 3000)
    const worker = mock(async () => jpeg(800))
    const page = mock(async () => jpeg(900))

    const prepared = await prepareChatImage(photo, { worker, page })

    expect(page).not.toHaveBeenCalled()
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    expect(prepared.file.name).toBe('IMG_0001.jpg')
    expect(prepared.file.type).toBe('image/jpeg')
    expect(prepared.file.size).toBe(800)
    expect(prepared.mimeType).toBe('image/jpeg')
    expect(prepared).toMatchObject({ originalName: 'IMG_0001.HEIC', originalSize: 3000 })
  })

  test('keeps the very same file when processing found nothing smaller', async () => {
    const screenshot = file(PNG_HEAD, 'shot.png', 'image/png')
    const prepared = await prepareChatImage(screenshot, {
      worker: async (input) => ({ blob: input, mimeType: 'image/png', sourceFormat: 'png', untouched: true }),
      page: null,
    })
    expect(prepared.ok && prepared.file).toBe(screenshot)
  })

  test('names a file the worker could not read as an image, without trying again on the page', async () => {
    const page = mock(async () => jpeg(1))
    const prepared = await prepareChatImage(file([1, 2, 3], 'broken.heic', ''), {
      worker: async () => {
        throw new ImageUnreadable('Unsupported codec')
      },
      page,
    })
    expect(prepared).toEqual({ ok: false, name: 'broken.heic' })
    expect(page).not.toHaveBeenCalled()
  })

  test('processes on the page when the worker cannot run', async () => {
    const prepared = await prepareChatImage(file(HEIC_HEAD, 'IMG_0002.HEIC', ''), {
      worker: async () => {
        throw new Error('The image worker stopped')
      },
      page: async () => jpeg(500),
    })
    expect(prepared.ok && prepared.file.size).toBe(500)
  })

  test('sends an accepted image as it is when this browser cannot process images at all', async () => {
    // A PNG reported with no type still goes up as a PNG, recognised by its bytes.
    const screenshot = file(PNG_HEAD, 'shot', '')
    const prepared = await prepareChatImage(screenshot, { worker: null, page: null })
    expect(prepared).toEqual({
      ok: true,
      file: screenshot,
      mimeType: 'image/png',
      originalName: 'shot',
      originalSize: screenshot.size,
    })
  })

  test('cannot send a HEIC when this browser cannot process images at all, and says so', async () => {
    const prepared = await prepareChatImage(file(HEIC_HEAD, 'IMG_0003.HEIC', 'image/heic'), {
      worker: null,
      page: async () => {
        throw new Error('The browser could not create a 2D canvas')
      },
    })
    expect(prepared).toEqual({ ok: false, name: 'IMG_0003.HEIC' })
  })
})
