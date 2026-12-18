/**
 * Prepares chat images off the main thread, so decoding a large photo never freezes the composer.
 * Jobs run one at a time: each holds a full-size decoded image, and a few in parallel would hold
 * hundreds of megabytes for no gain.
 */
import { offscreenEnvironment } from './environments'
import { ImageDecodeError, processImage } from './process'
import type { ImageWorkerRequest, ImageWorkerResponse } from './workerProtocol'

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<ImageWorkerRequest>) => void) | null
  postMessage(message: ImageWorkerResponse): void
}

const environment = offscreenEnvironment()
let queue: Promise<void> = Promise.resolve()

scope.onmessage = (event) => {
  const { id, file } = event.data
  queue = queue.then(async () => {
    try {
      const result = await processImage(file, environment)
      scope.postMessage({ id, ok: true, result })
    } catch (error) {
      scope.postMessage({
        id,
        ok: false,
        undecodable: error instanceof ImageDecodeError,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  })
}
