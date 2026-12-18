import {
  ACCEPTED_FORMAT_MIME,
  claimedImageFormat,
  IMAGE_SIGNATURE_BYTES,
  renameForMimeType,
  sniffImageFormat,
  type AcceptedImageMimeType,
} from './format'
import { pageEnvironment } from './environments'
import { ImageDecodeError, processImage, type ImageProcessingEnvironment, type ProcessedImage } from './process'
import type { ImageWorkerRequest, ImageWorkerResponse } from './workerProtocol'

/** A chosen image made ready to upload, or the file that could not be read as an image. */
export type PreparedChatImage =
  | {
      ok: true
      /** The upload: converted, scaled and compressed, or the original when that was already best. */
      file: File
      mimeType: AcceptedImageMimeType
      originalName: string
      originalSize: number
    }
  | { ok: false; name: string }

export type PrepareChatImage = (file: File) => Promise<PreparedChatImage>

/** Where processing runs. Each throws {@link ImageUnreadable} for a file that is not a readable image. */
export interface ImageProcessingRunners {
  /** Off the main thread, or null when this browser cannot draw in a worker. */
  worker: ((file: File) => Promise<ProcessedImage>) | null
  /** On the page, or null where there is no canvas (tests, very old engines). */
  page: ((file: File) => Promise<ProcessedImage>) | null
}

/** The file was read but is not an image this browser can decode. */
export class ImageUnreadable extends Error {}

const WORKER_IDLE_MS = 30_000

function workerRunner(): ((file: File) => Promise<ProcessedImage>) | null {
  if (
    typeof Worker !== 'function' ||
    typeof OffscreenCanvas !== 'function' ||
    typeof OffscreenCanvasRenderingContext2D === 'undefined' ||
    typeof OffscreenCanvas.prototype.convertToBlob !== 'function'
  )
    return null

  let worker: Worker | null = null
  let broken = false
  let nextId = 0
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  const pending = new Map<number, { resolve: (image: ProcessedImage) => void; reject: (error: Error) => void }>()

  const stopWhenIdle = () => {
    clearTimeout(idleTimer)
    if (pending.size > 0) return
    // An idle worker would keep the HEIC decoder's memory for nothing.
    idleTimer = setTimeout(() => {
      worker?.terminate()
      worker = null
    }, WORKER_IDLE_MS)
  }

  const start = (): Worker => {
    const created = new Worker(new URL('./processor.worker.ts', import.meta.url), { type: 'module' })
    created.onmessage = (event: MessageEvent<ImageWorkerResponse>) => {
      const job = pending.get(event.data.id)
      if (!job) return
      pending.delete(event.data.id)
      const response = event.data
      if (response.ok) job.resolve(response.result)
      else job.reject(response.undecodable ? new ImageUnreadable(response.message) : new Error(response.message))
      stopWhenIdle()
    }
    created.onerror = () => {
      // The worker could not start (an old engine or a failed chunk load): the page does the work instead.
      broken = true
      created.terminate()
      if (worker === created) worker = null
      for (const job of pending.values()) job.reject(new Error('The image worker stopped'))
      pending.clear()
    }
    return created
  }

  return (file) => {
    if (broken) return Promise.reject(new Error('The image worker is unavailable'))
    clearTimeout(idleTimer)
    worker ??= start()
    const id = nextId++
    return new Promise<ProcessedImage>((resolve, reject) => {
      pending.set(id, { resolve, reject })
      worker!.postMessage({ id, file } satisfies ImageWorkerRequest)
    })
  }
}

function pageRunner(): ((file: File) => Promise<ProcessedImage>) | null {
  if (typeof document === 'undefined' || typeof HTMLCanvasElement === 'undefined') return null
  // One image at a time here too: each holds a full-size decoded copy while it is drawn.
  let queue: Promise<unknown> = Promise.resolve()
  let environment: ImageProcessingEnvironment | null = null
  return (file) => {
    const run = queue.then(async () => {
      environment ??= pageEnvironment()
      try {
        return await processImage(file, environment)
      } catch (error) {
        throw error instanceof ImageDecodeError ? new ImageUnreadable(error.message) : error
      }
    })
    queue = run.catch(() => undefined)
    return run
  }
}

let defaultRunners: ImageProcessingRunners | null = null

function browserRunners(): ImageProcessingRunners {
  defaultRunners ??= { worker: workerRunner(), page: pageRunner() }
  return defaultRunners
}

async function acceptedTypeOf(file: File): Promise<AcceptedImageMimeType | undefined> {
  const head = new Uint8Array(await file.slice(0, IMAGE_SIGNATURE_BYTES).arrayBuffer())
  const sniffed = sniffImageFormat(head)
  return ACCEPTED_FORMAT_MIME[sniffed === 'unknown' ? claimedImageFormat(file) : sniffed]
}

/**
 * Prepares one chosen image for upload: in a worker where the browser can draw there, otherwise on
 * the page. A file that is not a readable image comes back as not ok, so the composer can name it.
 * If this browser cannot process images at all, an image the server already accepts goes up as it is.
 */
export async function prepareChatImage(
  file: File,
  runners: ImageProcessingRunners = browserRunners()
): Promise<PreparedChatImage> {
  const failed = { ok: false as const, name: file.name }
  let processed: ProcessedImage | null = null
  for (const runner of [runners.worker, runners.page]) {
    if (!runner) continue
    try {
      processed = await runner(file)
      break
    } catch (error) {
      if (error instanceof ImageUnreadable) return failed
      // Anything else is about where it ran, not the image: try the next place.
    }
  }

  if (!processed) {
    let mimeType: AcceptedImageMimeType | undefined
    try {
      mimeType = await acceptedTypeOf(file)
    } catch {
      return failed
    }
    return mimeType ? { ok: true, file, mimeType, originalName: file.name, originalSize: file.size } : failed
  }

  const upload = processed.untouched
    ? file
    : new File([processed.blob], renameForMimeType(file.name, processed.mimeType), { type: processed.mimeType })
  return { ok: true, file: upload, mimeType: processed.mimeType, originalName: file.name, originalSize: file.size }
}
