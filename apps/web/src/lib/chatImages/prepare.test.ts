import { describe, expect, mock, test } from 'bun:test'
import { ImageUnreadable, createWorkerRunner, prepareChatImage } from './prepare'
import type { ProcessedImage } from './process'
import type { ImageWorkerRequest, ImageWorkerResponse } from './workerProtocol'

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
    expect(prepared).toEqual({ ok: false, name: 'broken.heic', reason: 'unreadable' })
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

  test('cannot send a HEIC when this browser cannot process images at all, and says it cannot read it', async () => {
    const prepared = await prepareChatImage(file(HEIC_HEAD, 'IMG_0003.HEIC', 'image/heic'), {
      worker: null,
      page: null,
    })
    expect(prepared).toEqual({ ok: false, name: 'IMG_0003.HEIC', reason: 'unreadable' })
  })

  test('reports a HEIC whose decoder did not load as a failure worth retrying, not as unreadable', async () => {
    const decoderMissing = async () => {
      throw new Error('The HEIC decoder could not be loaded')
    }
    const prepared = await prepareChatImage(file(HEIC_HEAD, 'IMG_0004.HEIC', ''), {
      worker: decoderMissing,
      page: decoderMissing,
    })
    expect(prepared).toEqual({ ok: false, name: 'IMG_0004.HEIC', reason: 'failed' })
  })
})

/** A worker stand-in that answers each job when the test says so. */
function fakeWorker() {
  const posted: ImageWorkerRequest[] = []
  const worker = {
    onmessage: null as ((event: MessageEvent<ImageWorkerResponse>) => void) | null,
    onerror: null as ((event: Event) => void) | null,
    terminated: false,
    postMessage: (message: ImageWorkerRequest) => void posted.push(message),
    terminate() {
      worker.terminated = true
    },
    answer(id: number, result = jpeg(10)) {
      worker.onmessage?.({ data: { id, ok: true, result } } as MessageEvent<ImageWorkerResponse>)
    },
    posted,
  }
  return worker
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('createWorkerRunner', () => {
  test('sends each file to one worker and resolves with its answer', async () => {
    const workers: ReturnType<typeof fakeWorker>[] = []
    const run = createWorkerRunner(() => {
      workers.push(fakeWorker())
      return workers.at(-1)!
    })
    const first = run(file(HEIC_HEAD, 'a.heic', ''))
    const second = run(file(HEIC_HEAD, 'b.heic', ''))
    expect(workers).toHaveLength(1)
    expect(workers[0]!.posted.map((job) => job.file.name)).toEqual(['a.heic', 'b.heic'])
    workers[0]!.answer(0, jpeg(11))
    workers[0]!.answer(1, jpeg(12))
    expect((await first).blob.size).toBe(11)
    expect((await second).blob.size).toBe(12)
  })

  test('gives up on a worker that stops answering, and starts a fresh one for the next file', async () => {
    const workers: ReturnType<typeof fakeWorker>[] = []
    const run = createWorkerRunner(
      () => {
        workers.push(fakeWorker())
        return workers.at(-1)!
      },
      { stallMs: 20 }
    )
    await expect(run(file(HEIC_HEAD, 'stuck.heic', ''))).rejects.toThrow('stopped answering')
    expect(workers[0]!.terminated).toBe(true)
    const next = run(file(HEIC_HEAD, 'next.heic', ''))
    expect(workers).toHaveLength(2)
    workers[1]!.answer(1)
    expect((await next).mimeType).toBe('image/jpeg')
  })

  test('a long queue of images that keep finishing never counts as a stall', async () => {
    const worker = fakeWorker()
    const run = createWorkerRunner(() => worker, { stallMs: 40 })
    const jobs = [0, 1, 2, 3].map((index) => run(file(HEIC_HEAD, `photo-${index}.heic`, '')))
    for (const id of [0, 1, 2, 3]) {
      await wait(25)
      worker.answer(id)
    }
    expect(await Promise.all(jobs)).toHaveLength(4)
    expect(worker.terminated).toBe(false)
  })

  test('a worker that cannot start fails its jobs and is not tried again', async () => {
    const worker = fakeWorker()
    let created = 0
    const run = createWorkerRunner(() => {
      created += 1
      return worker
    })
    const job = run(file(HEIC_HEAD, 'a.heic', ''))
    worker.onerror?.(new Event('error'))
    await expect(job).rejects.toThrow('stopped')
    await expect(run(file(HEIC_HEAD, 'b.heic', ''))).rejects.toThrow('unavailable')
    expect(created).toBe(1)
  })
})
