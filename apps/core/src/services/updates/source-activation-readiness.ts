interface SourceActivationReadiness {
  /** The exact phase operation verified by the source serving credential loader. */
  operationId: string
  workerUrl: string
  apiIsReady: () => boolean
  /** The serving-only writer revalidates the protected release and phase. */
  activate: () => Promise<void>
  signal?: AbortSignal
}

function localWorkerReadiness(value: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    return null
  // Do not resolve an operator-controlled DNS destination from the boot path.
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1'
  url.pathname = '/ready'
  return url
}

async function readyIdentity(response: Response): Promise<unknown> {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel()
    return null
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let total = 0
  let text = ''
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > 4096) return null
      text += decoder.decode(chunk.value, { stream: true })
    }
    return JSON.parse(text + decoder.decode())
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
}

/**
 * One DB-free observation for the API's readiness reconciliation. A healthy
 * legacy worker may still answer /ready after admission closes: only a worker
 * with the same verified operation identity can confirm this activation.
 */
export async function confirmSourceActivationIfReady(input: SourceActivationReadiness): Promise<boolean> {
  const { operationId, workerUrl, apiIsReady, activate, signal } = input
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operationId) || signal?.aborted || !apiIsReady())
    return false
  const url = localWorkerReadiness(workerUrl)
  if (!url) return false
  const timeout = AbortSignal.timeout(2000)
  let state: { service?: unknown; ready?: unknown; instanceId?: unknown } | null
  try {
    state = (await readyIdentity(
      await fetch(url, {
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
    )) as typeof state
  } catch {
    return false
  }
  if (
    state?.service !== 'worker' ||
    state.ready !== true ||
    state.instanceId !== operationId ||
    signal?.aborted ||
    !apiIsReady()
  )
    return false
  await activate()
  return true
}
