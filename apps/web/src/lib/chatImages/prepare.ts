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

/**
 * A chosen image made ready to upload, or why it could not be: `unreadable` when the file is not an image
 * this browser can decode, `failed` when preparing it did not work (the HEIC decoder did not load, or the
 * worker stopped answering), which may well succeed on another try.
 */
export type PreparedChatImage =
  | {
      ok: true
      /** The upload: converted, scaled and compressed, or the original when that was already best. */
      file: File
      mimeType: AcceptedImageMimeType
      originalName: string
      originalSize: number
    }
  | { ok: false; name: string; reason: 'unreadable' | 'failed' }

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

/** The part of a Worker the runner uses, so tests can stand one in. */
export interface ImageWorkerLike {
  onmessage: ((event: MessageEvent<ImageWorkerResponse>) => void) | null
  onerror: ((event: Event) => void) | null
  postMessage(message: ImageWorkerRequest): void
  terminate(): void
}

const WORKER_IDLE_MS = 30_000
/**
 * How long the worker may go without finishing a job while it has one. A 12 MP HEIC takes about two
 * seconds on a laptop, so a minute only passes when the worker is stuck; its jobs then go to the page.
 */
export const WORKER_STALL_MS = 60_000

/** Runs jobs on a worker created on first use, stopped when idle, and replaced when it stalls or dies. */
export function createWorkerRunner(
  createWorker: () => ImageWorkerLike,
  { idleMs = WORKER_IDLE_MS, stallMs = WORKER_STALL_MS } = {}
): (file: File) => Promise<ProcessedImage> {
  let worker: ImageWorkerLike | null = null
  let broken = false
  let nextId = 0
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let stallTimer: ReturnType<typeof setTimeout> | undefined
  const pending = new Map<number, { resolve: (image: ProcessedImage) => void; reject: (error: Error) => void }>()

  /** Stops the worker and fails its jobs, so each goes to the page instead. */
  const abandon = (reason: string) => {
    clearTimeout(stallTimer)
    worker?.terminate()
    worker = null
    for (const job of pending.values()) job.reject(new Error(reason))
    pending.clear()
  }

  // Each finished job restarts the watch, so a long queue of images never counts as a stall.
  const watch = () => {
    clearTimeout(stallTimer)
    clearTimeout(idleTimer)
    if (pending.size > 0) {
      stallTimer = setTimeout(() => abandon('The image worker stopped answering'), stallMs)
      return
    }
    // An idle worker would keep the HEIC decoder's memory for nothing.
    idleTimer = setTimeout(() => {
      worker?.terminate()
      worker = null
    }, idleMs)
  }

  const start = (): ImageWorkerLike => {
    const created = createWorker()
    created.onmessage = (event) => {
      const response = event.data
      const job = pending.get(response.id)
      if (!job) return
      pending.delete(response.id)
      if (response.ok) job.resolve(response.result)
      else job.reject(response.undecodable ? new ImageUnreadable(response.message) : new Error(response.message))
      watch()
    }
    created.onerror = () => {
      // The worker could not start (an old engine or a failed chunk load): the page does the work instead.
      broken = true
      abandon('The image worker stopped')
    }
    return created
  }

  return (file) => {
    if (broken) return Promise.reject(new Error('The image worker is unavailable'))
    worker ??= start()
    const id = nextId++
    const running = worker
    clearTimeout(idleTimer)
    return new Promise<ProcessedImage>((resolve, reject) => {
      pending.set(id, { resolve, reject })
      // Only the first job arms the watch; later ones queue behind it and must not push it back.
      if (pending.size === 1) watch()
      running.postMessage({ id, file })
    })
  }
}

function workerRunner(): ((file: File) => Promise<ProcessedImage>) | null {
  if (
    typeof Worker !== 'function' ||
    typeof OffscreenCanvas !== 'function' ||
    typeof OffscreenCanvasRenderingContext2D === 'undefined' ||
    typeof OffscreenCanvas.prototype.convertToBlob !== 'function'
  )
    return null
  return createWorkerRunner(
    () => new Worker(new URL('./processor.worker.ts', import.meta.url), { type: 'module' }) as ImageWorkerLike
  )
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
  const unreadable = { ok: false as const, name: file.name, reason: 'unreadable' as const }
  let processed: ProcessedImage | null = null
  let attempted = false
  for (const runner of [runners.worker, runners.page]) {
    if (!runner) continue
    attempted = true
    try {
      processed = await runner(file)
      break
    } catch (error) {
      if (error instanceof ImageUnreadable) return unreadable
      // Anything else is about where it ran, not the image: try the next place.
    }
  }

  if (!processed) {
    let mimeType: AcceptedImageMimeType | undefined
    try {
      mimeType = await acceptedTypeOf(file)
    } catch {
      return unreadable
    }
    if (mimeType) return { ok: true, file, mimeType, originalName: file.name, originalSize: file.size }
    // Processing ran and failed for a reason other than the file: another try may work. A browser that
    // cannot process images at all can never convert this format, so that is reported as unreadable.
    return attempted ? { ok: false, name: file.name, reason: 'failed' } : unreadable
  }

  const upload = processed.untouched
    ? file
    : new File([processed.blob], renameForMimeType(file.name, processed.mimeType), { type: processed.mimeType })
  return { ok: true, file: upload, mimeType: processed.mimeType, originalName: file.name, originalSize: file.size }
}
