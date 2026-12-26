import type { BashCancelReason, RestartContext } from '@ficus/shared/restart-context'
/**
 * HTTP client for the Tool Executor service.
 *
 * Replaces the gRPC client with plain HTTP + JSON.
 * - Unary RPCs → POST with JSON body/response
 * - Server streaming (bash) → POST returning SSE stream
 * - Bidirectional streaming (shell) → WebSocket
 *
 * No TLS/mTLS — pod-to-pod traffic stays within the cluster VPC.
 */

import { EventEmitter } from 'events'
import { randomUUID } from 'node:crypto'
import type { SandboxPressure, SandboxProcesses, SandboxProcessSignal, SandboxRuntimeHealth } from '@ficus/shared'
import type { ConfinedEntry, ConfinedWriteStatus } from '@ficus/shared/confined-fs'
import { parseBashHeartbeat } from '@ficus/shared/bash-heartbeat'
import { normalizeBashTimeoutSeconds } from '../../../lib/bash-contract'
import { SILENCE_CHECKS, SilenceWatch } from './silence-watch'

export type SandboxTransportKind = 'connection_refused' | 'connection_reset' | 'timeout' | 'network' | 'socket_closed'

export type SandboxTransportPhase = 'connect' | 'response'

/** A secret-safe transport failure suitable for recovery decisions. */
export class SandboxTransportError extends Error {
  readonly code = 'SANDBOX_TRANSPORT'

  constructor(
    readonly kind: SandboxTransportKind,
    readonly phase: SandboxTransportPhase,
    cause: unknown
  ) {
    super(`Sandbox transport ${kind.replaceAll('_', ' ')}`, { cause })
    this.name = 'SandboxTransportError'
  }
}

/**
 * Classify Bun and Node transport errors, including their nested `cause` chain.
 * The returned error intentionally omits endpoints and raw transport messages.
 */
export function classifySandboxTransportError(
  error: unknown,
  phase: SandboxTransportPhase = 'connect'
): SandboxTransportError | null {
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current && !seen.has(current)) {
    seen.add(current)
    const value = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown }
    if (value.name === 'AbortError') return null
    const code = typeof value.code === 'string' ? value.code.toUpperCase() : ''
    const message = typeof value.message === 'string' ? value.message.toLowerCase() : ''
    let kind: SandboxTransportKind | undefined
    if (code === 'ECONNREFUSED') kind = 'connection_refused'
    else if (code === 'ECONNRESET' || code === 'EPIPE') kind = 'connection_reset'
    else if (code === 'ETIMEDOUT' || message.includes('timed out') || message.includes('timeout')) kind = 'timeout'
    else if (message.includes('socket connection was closed unexpectedly')) kind = 'socket_closed'
    else if (
      ['ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND'].includes(code) ||
      message.includes('unable to connect') ||
      message.includes('dns lookup failed')
    )
      kind = 'network'
    if (kind) return new SandboxTransportError(kind, phase, error)
    current = value.cause
  }
  return null
}

/**
 * Error thrown by {@link SandboxClient} unary RPCs when the box server answers
 * with a non-2xx status. Carries the HTTP status so callers can distinguish
 * e.g. a 404 (route absent — stale server bundle during a rollout) from a 400
 * (path-guard rejection) or a 500 (fs failure).
 */
export class SandboxHttpError extends Error {
  readonly status: number
  readonly code?: string
  readonly phase?: string
  readonly errno?: string
  readonly filesystemClass?: string

  constructor(
    message: string,
    status: number,
    code?: string,
    phase?: string,
    errno?: string,
    filesystemClass?: string
  ) {
    super(message)
    this.name = 'SandboxHttpError'
    this.status = status
    this.code = code
    this.phase = phase
    this.errno = errno
    this.filesystemClass = filesystemClass
  }
}

/**
 * The box server predates `GET /download` (an old bundle mid-rollout). It
 * answers the route with a plain-text `Not found` / `Method not allowed`,
 * never the route's own JSON `{ error, code }`, so this is distinguishable
 * from a missing FILE (a coded 404). Callers fall back to the base64 `/read`
 * path only for files small enough to survive it.
 */
export class SandboxDownloadRouteMissingError extends Error {
  readonly code = 'SANDBOX_DOWNLOAD_ROUTE_MISSING'

  constructor(readonly status: number) {
    super('Sandbox server does not support streaming downloads (outdated sandbox bundle)')
    this.name = 'SandboxDownloadRouteMissingError'
  }
}

/** A streaming `GET /download` answer: status, headers and the unread body. */
export interface SandboxDownloadResponse {
  /** 200, or 206 for a satisfied range. */
  status: number
  headers: Headers
  /** Unread, unbuffered body; the caller must consume or cancel it. */
  body: ReadableStream<Uint8Array>
}

function boundUtf8(value: string, maxBytes = 512): string {
  let result = ''
  let bytes = 0
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8')
    if (bytes + characterBytes > maxBytes) break
    result += character
    bytes += characterBytes
  }
  return result
}

function sanitizeHttpErrorBody(body: string): string {
  return body.replace(/(authorization\s*:\s*bearer\s+)[^\s,;]+/gi, '$1[REDACTED]')
}

async function formatHttpError(resp: Response): Promise<string> {
  const body = sanitizeHttpErrorBody((await resp.text().catch(() => '')).trim())
  const detail = body ? ` ${body.slice(0, 1000)}` : resp.statusText ? ` ${resp.statusText}` : ''
  return `${resp.status}${detail}`
}

export type SandboxFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export const BASH_CANCEL_TIMEOUT_MS = 12_000
export class BashCleanupUnprovenError extends Error {
  readonly code = 'BASH_CLEANUP_UNPROVEN'
  constructor(
    message: string,
    readonly invocationId?: string,
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'BashCleanupUnprovenError'
  }
}

export class BashOutcomeUnknownError extends Error {
  readonly code = 'BASH_OUTCOME_UNKNOWN'

  constructor(
    readonly invocationId: string,
    /** `deadline`: Core stopped waiting; the box had not answered long after the command's own limit. */
    readonly failureClass: SandboxTransportKind | 'protocol_truncated' | 'deadline',
    cause?: unknown
  ) {
    super(
      failureClass === 'deadline'
        ? "Bash invocation outcome is unknown: no exit code arrived within the command's time limit"
        : 'Bash invocation outcome is unknown: the stream ended before an exit code',
      { cause }
    )
    this.name = 'BashOutcomeUnknownError'
  }
}

/** Find trusted command-loss provenance through tool/outage wrappers, never error prose. */
export function bashOutcomeUnknownForError(error: unknown): BashOutcomeUnknownError | undefined {
  const seen = new Set<Error>()
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof BashOutcomeUnknownError) return error
    seen.add(error)
    error = error.cause
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Request/Response types
// ---------------------------------------------------------------------------

export interface BashRequest {
  command: string
  invocationId?: string
  cwd?: string
  env?: Record<string, string>
  timeoutSeconds?: number
  sourceEnv?: boolean
  activateDevbox?: boolean
  /**
   * The agent this command runs for. The box routes notices about this
   * agent's own background processes back to it only, and attributes what the
   * command leaves running to it, so it can be stopped when the work ends.
   */
  owner?: string
  /** The work stream the agent's command runs for (attribution of leftovers). */
  workStreamId?: string
  /** The flow attempt the agent's command runs for (attribution of leftovers). */
  attemptId?: number
  /** The slot claims the agent holds as the command starts (attribution of leftovers). */
  slotClaimIds?: string[]
}

/** Which leftover processes to act on; every field given must match. */
export interface LeftoverProcessSelector {
  agentId?: string
  workStreamId?: string
  attemptId?: number
  /** Only commands started while this slot claim was held. */
  slotClaimId?: string
  /** With slotClaimId: claims still held; a command started under any of them is left alone. */
  heldSlotClaimIds?: string[]
}

export type LeftoverStopReason =
  'attempt-ended' | 'agent-dormant' | 'stream-finished' | 'claim-released' | 'claim-expired'

export interface LeftoverProcessGroup {
  invocationId: string
  agentId: string
  workStreamId?: string
  attemptId?: number
  slotClaimIds?: string[]
  command: string
  startedAt: string
  pids: number[]
  keptPids: number[]
}

export interface LeftoverStopResponse {
  reason: LeftoverStopReason
  stopped: Array<LeftoverProcessGroup & { killedPids: number[]; survivingPids: number[] }>
  kept: LeftoverProcessGroup[]
}

export interface BashResponse {
  stdout?: string // base64
  invocation?: {
    id: string
    generation: number
    pid: number
    pgid: number
    sid: number
    commandDigest: string
    startedAt: string
    terminalAt?: string
  }
  stderr?: string // base64
  exitCode?: number
  error?: string
}

export interface ReadRequest {
  root?: string
  path: string
  offset?: number
  limit?: number
}

export interface ReadResponse {
  verifiedRoot?: string
  content: string // base64
  totalSize: number
  isBinary: boolean
}

export interface WriteRequest {
  path: string
  content: string // base64
  createDirs?: boolean
  /** Optional octal permission string (e.g. "0600") applied AT file creation by
   *  the sandbox server, so secrets never briefly land at the umask default.
   *  Validated server-side against `^0[0-7]{3}$`. */
  mode?: string
}

export interface WriteResponse {
  bytesWritten: number
}

export interface FileIdentity {
  bytes: number
  sha256: string
}

export interface VerifiedWriteRequest {
  path: string
  content: string
  expectedOriginal: FileIdentity
  expectedResult: FileIdentity
}

export interface VerifiedWriteResponse {
  bytesWritten: number
  sha256: string
}

export interface MaterializeAttachmentRequest {
  privateRoot: string
  attachmentId: string
  storedName: string
  content: string
}

export type DeleteMaterializedAttachmentRequest = Omit<MaterializeAttachmentRequest, 'content'>

export interface MkdirRequest {
  /** Absolute path to create (recursive), validated by the box server's
   *  allow-prefix guard. Passed as structured JSON — never through a shell. */
  path: string
}

export interface MkdirResponse {
  ok: boolean
}

export interface ListRequest {
  path: string
  recursive?: boolean
  maxDepth?: number
}

export interface FileInfo {
  path: string
  isDirectory: boolean
  size: number
  modifiedAt: number
}

export interface ListResponse {
  files: FileInfo[]
}

export interface StatRequest {
  path: string
}

export interface StatResponse {
  exists: boolean
  isDirectory: boolean
  isReadable: boolean
  isWritable: boolean
  size: number
}

export interface ShellSpawn {
  cols: number
  rows: number
  cwd?: string
  useDevboxRc?: boolean
  /** Per-session env overrides (applied last, over the pod's baked env). Used to
   *  inject the live Core URL so the terminal's `ficus` CLI survives a port change. */
  env?: Record<string, string>
}

export interface ShellMessage {
  spawn?: ShellSpawn
  data?: string // base64
  resize?: { cols: number; rows: number }
  kill?: boolean
}

export interface ShellOutput {
  data?: string // base64
  exitCode?: number
  error?: string
}

export interface HealthResponse {
  /** Actual running interpreter; absent on older executor bundles. */
  bunVersion?: string
  healthy: boolean
  devboxReady: boolean
  /**
   * Whether commands still run with an activated managed toolchain. Absent on
   * older servers, which Core treats as no toolchain to fall back to.
   */
  managedToolchainActive?: boolean
  version: string
  uptimeSeconds: number
  /** Load and memory; absent from servers that predate it or off Linux. */
  pressure?: SandboxPressure
  /** Runtime diagnostics, not a native Bash admission gate; `healthy` remains executor liveness. */
  runtimeHealth?: SandboxRuntimeHealth
  runtimeContract?: {
    runtime: 'docker'
    version: 1
    executorProtocol: 1
    capabilities: Array<'bash' | 'bash-cancel' | 'command-identity' | 'socket-proxy'>
    commandIdentity: {
      user: string
      home: string
      uid: number
      gid: number
      source: 'host' | 'image'
      contractDigest: string
    }
  }
}

export interface BrowserOpenResult {
  title: string
  screenshotBase64: string
}

export interface BrowserActionResult {
  ok?: boolean
  deltaPx?: number
  screenshotBase64?: string
}

export interface BrowserScreenshotResult {
  screenshotBase64: string
}

export interface BrowserReadResult {
  text: string
}

export interface BrowserConsoleEntry {
  type: string
  text: string
}

export interface BrowserConsoleResult {
  entries: BrowserConsoleEntry[]
}

export class SandboxClientClosedError extends Error {
  readonly name = 'SandboxClientClosedError'
  readonly code = 'SANDBOX_CLIENT_CLOSED'

  constructor() {
    super('Sandbox client is closed')
  }
}

// ---------------------------------------------------------------------------
// Stream interfaces (compatible with existing consumer code)
// ---------------------------------------------------------------------------

export interface ClientReadableStream<T> extends EventEmitter {
  readonly invocationId: string
  /** When the connection last brought anything, heartbeats included (epoch ms); undefined before that. */
  lastByteAt?: number
  on(event: 'data', listener: (data: T) => void): this
  on(event: 'end', listener: () => void): this
  on(event: 'error', listener: (err: Error) => void): this
  on(event: string, listener: (...args: any[]) => void): this
  cancel(): void
  /** Close the connection of a command that already reported its exit code. Stops nothing on the box. */
  disconnect(): void
  cancelAndWait(reason: BashCancelReason, restart?: RestartContext): Promise<void>
}

export interface ClientDuplexStream<TWrite, TRead> extends EventEmitter {
  on(event: 'data', listener: (data: TRead) => void): this
  on(event: 'end', listener: () => void): this
  on(event: 'error', listener: (err: Error) => void): this
  on(event: string, listener: (...args: any[]) => void): this
  write(message: TWrite): boolean
  end(): void
  cancel(): void
}

// ---------------------------------------------------------------------------
// SandboxClient
// ---------------------------------------------------------------------------

/** Unary budget for raw-body uploads: tens of MB over an SSH-tunneled hop can
 *  legitimately outlive the default 30s unary timeout. */
const UPLOAD_TIMEOUT_MS = 5 * 60 * 1000

/**
 * How long a `/bash` connection may say nothing before the first heartbeat, or on a
 * box server that sends none. There, silence cannot be told from a dead connection,
 * so a command with a time limit gets all of it (the box must answer by then, and
 * the tool's own deadline comes first), and one without gets five minutes.
 */
const BASH_SILENCE_MARGIN_MS = 2 * 60 * 1000
const UNLIMITED_BASH_SILENCE_MS = 5 * 60 * 1000

function bashSilenceLimitMs(timeoutSeconds: number | undefined): number {
  if (timeoutSeconds === undefined) return UNLIMITED_BASH_SILENCE_MS
  return normalizeBashTimeoutSeconds(timeoutSeconds) * 1000 + BASH_SILENCE_MARGIN_MS
}

/** Error bodies of `/download` are small JSON; never read more than this. */
const DOWNLOAD_ERROR_BODY_MAX_BYTES = 16 * 1024

export class SandboxClient {
  private readonly baseUrl: string
  /** Auth headers sent on every request; empty when no token is configured. */
  private readonly authHeaders: Record<string, string>
  private closed = false
  private abortControllers = new Set<AbortController>()
  private requestControllers = new Set<AbortController>()
  private shellClosers = new Set<() => void>()
  private readonly requestFetch: SandboxFetch
  private readonly cancelFetch: SandboxFetch
  private readonly cancelTimeoutMs: number
  private readonly healthTimeoutMs: number
  private readonly unaryTimeoutMs: number
  private readonly webSocketFactory: (url: string, headers: Record<string, string>) => WebSocket

  /**
   * @param endpoint bare `host:port` (the client prepends the scheme).
   * @param authToken the box's per-box executor token (VM runtime). Sent as
   *   `Authorization: Bearer <token>` on every HTTP request and on the /shell
   *   WS upgrade. Omitted for k8s pods (no enforcement there); an old server
   *   that does not enforce simply ignores the header.
   */
  constructor(
    endpoint: string,
    authToken?: string,
    options: {
      fetch?: SandboxFetch
      cancelTimeoutMs?: number
      healthTimeoutMs?: number
      unaryTimeoutMs?: number
      webSocketFactory?: (url: string, headers: Record<string, string>) => WebSocket
    } = {}
  ) {
    this.baseUrl = `http://${endpoint}`
    this.authHeaders = authToken ? { authorization: `Bearer ${authToken}` } : {}
    this.requestFetch = options.fetch ?? fetch
    this.cancelFetch = this.requestFetch
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? BASH_CANCEL_TIMEOUT_MS
    this.healthTimeoutMs = options.healthTimeoutMs ?? 3_000
    this.unaryTimeoutMs = options.unaryTimeoutMs ?? 30_000
    this.webSocketFactory =
      options.webSocketFactory ??
      ((url, headers) =>
        Object.keys(headers).length ? new WebSocket(url, { headers } as unknown as string[]) : new WebSocket(url))
  }

  get isClosed(): boolean {
    return this.closed
  }

  /**
   * Wait for the executor to be ready.
   */
  async waitForReady(timeoutMs: number): Promise<void> {
    this.assertOpen()
    const deadline = Date.now() + timeoutMs
    const interval = 200

    while (Date.now() < deadline) {
      try {
        const resp = await this.withUnary(
          '/healthz',
          { headers: this.authHeaders },
          async (response) => response,
          2_000
        )
        if (resp.ok) return
      } catch {
        if (this.closed) throw new SandboxClientClosedError()
        // Not ready yet
      }
      await new Promise((r) => setTimeout(r, interval))
    }

    throw new Error('Failed to connect before the deadline')
  }

  /** Prove that no process from a stable invocation remains on the server. */
  async cancelBashInvocation(invocationId: string, reason: BashCancelReason, restart?: RestartContext): Promise<void> {
    let response: Response
    try {
      response = await this.cancelFetch(`${this.baseUrl}/bash/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.authHeaders },
        body: JSON.stringify({ invocationId, reason, restart }),
        signal: AbortSignal.timeout(this.cancelTimeoutMs),
      })
    } catch (error) {
      throw new BashCleanupUnprovenError('Bash cancellation cleanup did not settle before its deadline', invocationId, {
        cause: error,
      })
    }
    if (!response.ok) {
      throw new BashCleanupUnprovenError(`Bash cancellation failed: ${await formatHttpError(response)}`, invocationId)
    }
    const proof = (await response.json()) as { remainingPids?: number[] }
    if (!Array.isArray(proof.remainingPids) || proof.remainingPids.length !== 0) {
      throw new BashCleanupUnprovenError('Bash cancellation cleanup was not proven', invocationId)
    }
  }

  /**
   * Execute a bash command with streaming output.
   */
  bash(request: BashRequest): ClientReadableStream<BashResponse> {
    this.assertOpen()
    const emitter = new EventEmitter() as ClientReadableStream<BashResponse>
    const ac = new AbortController()
    const invocationId = request.invocationId ?? randomUUID()
    Object.defineProperty(emitter, 'invocationId', { value: invocationId, enumerable: true })
    let cancellation: Promise<void> | undefined
    let cancellationRequested = false
    let disconnected = false
    this.abortControllers.add(ac)

    const run = async () => {
      let terminalObserved = false
      const silence = new SilenceWatch(bashSilenceLimitMs(request.timeoutSeconds), () =>
        ac.abort(new DOMException('Sandbox bash connection timed out: nothing arrived', 'TimeoutError'))
      )
      try {
        const resp = await this.requestFetch(`${this.baseUrl}/bash`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...this.authHeaders },
          body: JSON.stringify({ ...request, invocationId }),
          signal: ac.signal,
          // Bun ends a response after 300 seconds without a byte, which cut off
          // every quiet command. `silence` watches this connection instead.
          timeout: false,
        } as RequestInit)

        if (!resp.ok || !resp.body) {
          const text = await resp.text()
          emitter.emit('error', new Error(`Bash request failed: ${resp.status} ${text}`))
          return
        }

        const reader = resp.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''

        while (true) {
          const { done, value } = await reader.read()
          if (done) break

          silence.heard()
          emitter.lastByteAt = Date.now()
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() || ''

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const data = JSON.parse(line.slice(6)) as BashResponse
              if (typeof data.exitCode === 'number') terminalObserved = true
              emitter.emit('data', data)
            } else {
              const heartbeatMs = parseBashHeartbeat(line)
              if (heartbeatMs !== undefined) silence.setLimit(heartbeatMs * SILENCE_CHECKS)
            }
          }
        }
        if (!terminalObserved && !cancellationRequested && !disconnected) {
          emitter.emit('error', new BashOutcomeUnknownError(invocationId, 'protocol_truncated'))
        }
      } catch (error) {
        const abortedForCleanup =
          (cancellationRequested || disconnected) && (error as { name?: string })?.name === 'AbortError'
        if (!abortedForCleanup) {
          const transport = classifySandboxTransportError(error, 'response')
          emitter.emit(
            'error',
            new BashOutcomeUnknownError(invocationId, transport?.kind ?? 'protocol_truncated', transport ?? error)
          )
        }
      } finally {
        silence.stop()
        this.abortControllers.delete(ac)
        // `end` remains a lifecycle notification, never proof of success.
        emitter.emit('end')
      }
    }

    run()

    emitter.cancelAndWait = (reason, restart) => {
      cancellation ??= (async () => {
        cancellationRequested = true
        // Persist the cause before disconnecting: the server's stream-cancel
        // handler otherwise wins the race and archives an unqualified loss.
        try {
          await this.cancelBashInvocation(invocationId, reason, restart)
        } finally {
          ac.abort()
          this.abortControllers.delete(ac)
        }
      })()
      return cancellation
    }

    emitter.disconnect = () => {
      disconnected = true
      ac.abort()
    }

    emitter.cancel = () => {
      void emitter.cancelAndWait('transport-loss').catch(() => {})
    }

    return emitter
  }

  async read(request: ReadRequest): Promise<ReadResponse> {
    return this.post('/read', request)
  }

  async write(request: WriteRequest, signal?: AbortSignal): Promise<WriteResponse> {
    return this.post('/write', request, signal)
  }

  /**
   * Raw-body upload — the large-file transport. Sends the bytes as
   * application/octet-stream to `/upload` (params in the query string), so
   * nothing is base64-inflated (+33%) or materialized as a multi-megabyte
   * JSON string on either side. Same path policy + atomic publication as
   * `write()`. Throws SandboxHttpError 404 on a box bundle that predates the
   * endpoint — callers that must work mid-rollout fall back to `write()`.
   */
  async upload(request: {
    path: string
    content: Uint8Array | Blob | ReadableStream<Uint8Array>
    signal?: AbortSignal
    createDirs?: boolean
    mode?: string
  }): Promise<WriteResponse> {
    const params = new URLSearchParams({ path: request.path })
    if (request.createDirs) params.set('createDirs', 'true')
    if (request.mode !== undefined) params.set('mode', request.mode)
    return this.withUnary(
      `/upload?${params.toString()}`,
      {
        method: 'POST',
        signal: request.signal,
        headers: { 'content-type': 'application/octet-stream', ...this.authHeaders },
        // The project's lib.dom BodyInit shadows Bun's (same clash as the
        // WebSocket constructor above); Bun's fetch accepts a Uint8Array body.
        body: request.content as unknown as BodyInit,
      },
      (resp) => this.consumeJsonResponse<WriteResponse>(resp),
      // Large payloads over an SSH-tunneled hop can legitimately outlive the
      // default 30s unary budget.
      UPLOAD_TIMEOUT_MS
    )
  }

  /**
   * Raw streaming download of a regular file — the large-file mirror of
   * {@link upload}. `GET /download` streams the bytes from disk; nothing is
   * base64-encoded, JSON-parsed or buffered here, and only the response
   * HEADERS are bounded by the unary timeout: the body streams until EOF
   * (or until the caller cancels it / aborts `signal`).
   *
   * `range` is forwarded verbatim (`bytes=start-[end]`); the box answers 206
   * with `Content-Range`. A box 400/404/416/500 surfaces as
   * {@link SandboxHttpError} carrying the status and the route's `code`.
   *
   * Mid-rollout: a box bundle that predates the route throws
   * {@link SandboxDownloadRouteMissingError}; callers fall back to `read()`
   * only for files small enough for the base64 envelope.
   */
  async download(request: { path: string; range?: string; signal?: AbortSignal }): Promise<SandboxDownloadResponse> {
    const params = new URLSearchParams({ path: request.path })
    return this.streamDownload(params, request.range, request.signal)
  }

  /**
   * Stream a directory as a gzip-compressed tar (`archive=tar.gz`); see {@link download}.
   * `exclude` names direct children to leave out; a box that honored them lists
   * them in the `X-Ficus-Archive-Excluded` response header, and an older bundle
   * ignores the parameter, so callers that need the exclusion must check it.
   */
  async downloadArchive(request: {
    path: string
    signal?: AbortSignal
    exclude?: string[]
  }): Promise<SandboxDownloadResponse> {
    const params = new URLSearchParams({ path: request.path, archive: 'tar.gz' })
    for (const name of request.exclude ?? []) params.append('exclude', name)
    return this.streamDownload(params, undefined, request.signal)
  }

  async writeVerified(request: VerifiedWriteRequest): Promise<VerifiedWriteResponse> {
    const uncertainResponse = () =>
      new Error(
        'Verified write response identity mismatch; candidate may have been published; success was not reported'
      )

    let response: VerifiedWriteResponse
    try {
      response = await this.post<VerifiedWriteResponse>('/write-verified', request)
    } catch (error) {
      if (error instanceof SandboxHttpError && error.status === 404) {
        throw new SandboxHttpError(
          "Sandbox executor is outdated. Restart this agent's sandbox from the agent page, or recreate the squad sandbox, then retry; the verified edit was not attempted",
          404,
          error.code,
          error.phase
        )
      }
      if (error instanceof SyntaxError) throw uncertainResponse()
      throw error
    }

    if (
      response === null ||
      typeof response !== 'object' ||
      response.bytesWritten !== request.expectedResult.bytes ||
      response.sha256 !== request.expectedResult.sha256
    ) {
      throw uncertainResponse()
    }
    return response
  }

  async materializeAttachment(request: MaterializeAttachmentRequest): Promise<WriteResponse> {
    return this.post<WriteResponse>('/materialize-attachment', request)
  }

  async deleteMaterializedAttachment(request: DeleteMaterializedAttachmentRequest): Promise<void> {
    await this.post('/delete-materialized-attachment', request)
  }

  async mkdir(request: MkdirRequest): Promise<MkdirResponse> {
    return this.post('/mkdir', request)
  }

  async list(request: ListRequest): Promise<ListResponse> {
    return this.post('/list', request)
  }

  async stat(request: StatRequest): Promise<StatResponse> {
    return this.post('/stat', request)
  }

  /**
   * Symlink-safe listing below `root` (see `@ficus/shared/confined-fs`). A box
   * bundle that predates the confined routes answers a plain 404 with no
   * `code`; callers treat that as "box needs a restart", never as not-found.
   */
  async confinedList(request: { root: string; path: string }): Promise<{ entries: ConfinedEntry[] }> {
    return this.post('/confined/list', request)
  }

  /** Symlink-safe read of a regular file below `root`; `content` is base64. */
  async confinedRead(request: {
    root: string
    path: string
    maxBytes: number
  }): Promise<{ content: string; size: number; truncated: boolean }> {
    return this.post('/confined/read', request)
  }

  /** Symlink-safe raw-body write of a regular file below `root`. */
  async confinedUpload(request: {
    root: string
    path: string
    content: Uint8Array
    overwrite?: boolean
    createDirs?: boolean
  }): Promise<{ status: ConfinedWriteStatus }> {
    const params = new URLSearchParams({ root: request.root, path: request.path })
    if (request.overwrite) params.set('overwrite', 'true')
    if (request.createDirs) params.set('createDirs', 'true')
    return this.withUnary(
      `/confined/upload?${params.toString()}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', ...this.authHeaders },
        body: request.content as unknown as BodyInit,
      },
      (resp) => this.consumeJsonResponse<{ status: ConfinedWriteStatus }>(resp),
      UPLOAD_TIMEOUT_MS
    )
  }

  /**
   * Start an interactive PTY shell session via WebSocket.
   */
  shell(): ClientDuplexStream<ShellMessage, ShellOutput> {
    this.assertOpen()
    const emitter = new EventEmitter() as ClientDuplexStream<ShellMessage, ShellOutput>
    const wsUrl = `${this.baseUrl.replace('http://', 'ws://')}/shell`

    // Bun's WebSocket client supports custom upgrade headers ({ headers } as
    // the second arg — a Bun extension; see Bun.WebSocketOptions). The server's
    // auth gate checks them before server.upgrade. The cast is needed because
    // this project's lib.dom types shadow Bun's constructor overload, which
    // only admits the standard `protocols` shape.
    const ws = this.webSocketFactory(wsUrl, this.authHeaders)
    let isOpen = false
    let closing = false
    let endEmitted = false
    const pendingMessages: ShellMessage[] = []
    const closeShell = () => {
      if (closing) return
      closing = true
      isOpen = false
      pendingMessages.length = 0
      ws.close()
    }
    this.shellClosers.add(closeShell)

    ws.onopen = () => {
      if (closing) return
      isOpen = true
      // Flush any messages that were queued before the connection opened
      for (const msg of pendingMessages) {
        ws.send(JSON.stringify(msg))
      }
      pendingMessages.length = 0
    }

    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString()) as ShellOutput
        emitter.emit('data', data)
      } catch (err: any) {
        emitter.emit('error', new Error(`Failed to parse shell output: ${err.message}`))
      }
    }

    ws.onclose = () => {
      closing = true
      isOpen = false
      pendingMessages.length = 0
      this.shellClosers.delete(closeShell)
      if (!endEmitted) {
        endEmitted = true
        emitter.emit('end')
      }
    }

    ws.onerror = (_event) => {
      emitter.emit('error', new Error('WebSocket error'))
    }

    emitter.write = (message: ShellMessage): boolean => {
      if (closing) return false
      if (isOpen) {
        ws.send(JSON.stringify(message))
      } else {
        pendingMessages.push(message)
      }
      return true
    }

    emitter.end = closeShell
    emitter.cancel = closeShell

    return emitter
  }

  /**
   * Signal that devbox is realized so the server caches its shellenv (the same
   * work the k8s entrypoint triggers by POSTing this after `devbox install`).
   * On a vm box nothing else posts it, so the manager calls this right after
   * seeding — otherwise the seeded comfort tools reach only `devbox run --`, not
   * a plain `/bash` PATH, until the next unit restart. Throws on a non-2xx.
   */
  async devboxReady(): Promise<void> {
    await this.withUnary('/devbox-ready', { method: 'POST', headers: this.authHeaders }, async (resp) => {
      if (!resp.ok) throw new Error(`Failed to signal /devbox-ready: ${await formatHttpError(resp)}`)
    })
  }

  /**
   * Refresh or clear the server's managed toolchain activation cache. With a
   * fingerprint, a server already activated for it answers from its cache.
   * Throws {@link SandboxHttpError} on a non-2xx (504 when activation timed out).
   */
  async toolchainReady(active = true, fingerprint?: string): Promise<void> {
    await this.withUnary(
      '/toolchain-ready',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders },
        body: JSON.stringify(fingerprint ? { active, fingerprint } : { active }),
      },
      async (resp) => {
        if (!resp.ok) await this.consumeJsonResponse(resp)
      }
    )
  }

  /** What the box is running: load, the box user's processes by current CPU, and its containers. */
  async listProcesses(): Promise<SandboxProcesses> {
    return this.post<SandboxProcesses>('/processes', {})
  }

  /**
   * Stop the processes agents' finished commands left running that match
   * `selector` (SIGTERM, then SIGKILL after a grace period on the box).
   */
  async stopLeftoverProcesses(
    selector: LeftoverProcessSelector,
    reason: LeftoverStopReason
  ): Promise<LeftoverStopResponse> {
    // The box waits up to 5s for SIGTERM and 2s more for SIGKILL.
    return this.post('/processes/leftovers/stop', { selector, reason }, undefined, 30_000)
  }

  /** Signal one process the box user owns; the server refuses anything else (403). */
  async signalProcess(
    pid: number,
    signal: SandboxProcessSignal,
    abortSignal?: AbortSignal,
    startTicks?: number
  ): Promise<{ pid: number; signal: SandboxProcessSignal; command: string }> {
    return this.post(
      '/processes/signal',
      { pid, signal, ...(startTicks === undefined ? {} : { startTicks }) },
      abortSignal
    )
  }

  /** Stop one of the box's containers by id or name. */
  async stopContainer(id: string, abortSignal?: AbortSignal): Promise<{ id: string }> {
    // Docker itself has a 40s budget; don't abandon a graceful stop at the default 30s.
    return this.post('/containers/stop', { id }, abortSignal, 45_000)
  }

  async health(): Promise<HealthResponse> {
    return this.withUnary(
      '/healthz',
      { headers: this.authHeaders },
      async (resp) => {
        if (!resp.ok) throw new Error(`Health check failed: ${resp.status}`)
        return resp.json()
      },
      this.healthTimeoutMs
    )
  }

  async getWatchStatus(): Promise<{
    active: boolean
    config: { include: string[]; exclude: string[]; squadId: string } | null
  }> {
    return this.withUnary('/watch', { method: 'GET', headers: this.authHeaders }, async (resp) => {
      if (!resp.ok) throw new Error(`Failed to get watch status: ${await formatHttpError(resp)}`)
      return resp.json()
    })
  }

  async startWatch(config: {
    include: string[]
    exclude: string[]
    squadId: string
  }): Promise<{ ok: boolean; fileCount?: number }> {
    return this.withUnary(
      '/watch',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.authHeaders },
        body: JSON.stringify(config),
      },
      async (resp) => {
        if (!resp.ok) throw new Error(`Failed to start watch: ${await formatHttpError(resp)}`)
        return resp.json()
      }
    )
  }

  async stopWatch(): Promise<void> {
    await this.withUnary('/watch', { method: 'DELETE', headers: this.authHeaders }, async (resp) => {
      if (!resp.ok) throw new Error(`Failed to stop watch: ${await formatHttpError(resp)}`)
    })
  }

  async rescanWatch(): Promise<{ ok: boolean; fileCount?: number }> {
    return this.withUnary('/watch/rescan', { method: 'POST', headers: this.authHeaders }, async (resp) => {
      if (!resp.ok) throw new Error(`Failed to rescan: ${await formatHttpError(resp)}`)
      return resp.json()
    })
  }

  async browserOpen(runId: string, url: string): Promise<BrowserOpenResult> {
    return this.post('/browser/open', { runId, url })
  }

  async browserClick(
    runId: string,
    opts: { selector?: string; x?: number; y?: number; returnScreenshot?: boolean }
  ): Promise<BrowserActionResult> {
    return this.post('/browser/click', { runId, ...opts })
  }

  async browserType(
    runId: string,
    opts: { text: string; selector?: string; returnScreenshot?: boolean }
  ): Promise<BrowserActionResult> {
    return this.post('/browser/type', { runId, ...opts })
  }

  async browserScroll(
    runId: string,
    opts: { direction: 'up' | 'down'; amount?: number; returnScreenshot?: boolean }
  ): Promise<BrowserActionResult> {
    return this.post('/browser/scroll', { runId, ...opts })
  }

  async browserScreenshot(runId: string): Promise<BrowserScreenshotResult> {
    return this.post('/browser/screenshot', { runId })
  }

  async browserRead(runId: string, selector?: string): Promise<BrowserReadResult> {
    return this.post('/browser/read', { runId, ...(selector ? { selector } : {}) })
  }

  async browserConsole(runId: string): Promise<BrowserConsoleResult> {
    return this.post('/browser/console', { runId })
  }

  async browserClose(runId: string): Promise<{ ok: boolean }> {
    return this.post('/browser/close', { runId })
  }

  close(): void {
    if (!this.closed) {
      this.closed = true
      for (const ac of this.abortControllers) ac.abort()
      for (const ac of this.requestControllers) ac.abort()
      for (const closeShell of this.shellClosers) closeShell()
      this.abortControllers.clear()
      this.requestControllers.clear()
      this.shellClosers.clear()
    }
  }

  // -------------------------------------------------------------------------
  // Private
  // -------------------------------------------------------------------------

  private assertOpen(): void {
    if (this.closed) throw new SandboxClientClosedError()
  }

  private async withUnary<T>(
    path: string,
    init: RequestInit,
    consume: (response: Response) => Promise<T>,
    timeoutMs = this.unaryTimeoutMs
  ): Promise<T> {
    this.assertOpen()
    const controller = new AbortController()
    this.requestControllers.add(controller)
    try {
      const signals = [controller.signal, AbortSignal.timeout(timeoutMs)]
      if (init.signal) signals.push(init.signal)
      const response = await this.requestFetch(`${this.baseUrl}${path}`, {
        ...init,
        signal: AbortSignal.any(signals),
      })
      const result = await consume(response)
      if (this.closed) throw new SandboxClientClosedError()
      return result
    } catch (error) {
      if (this.closed) throw new SandboxClientClosedError()
      throw classifySandboxTransportError(error, 'connect') ?? error
    } finally {
      this.requestControllers.delete(controller)
    }
  }

  /**
   * Issue `GET /download` and hand back the unread body. The request is
   * aborted by `close()` or the header timeout only until headers arrive;
   * after that its lifetime belongs to the body consumer (cancelling the body
   * closes the connection). The body is returned as the native fetch stream —
   * never wrapped — so it can be forwarded without being re-buffered.
   */
  private async streamDownload(
    params: URLSearchParams,
    range: string | undefined,
    signal: AbortSignal | undefined
  ): Promise<SandboxDownloadResponse> {
    this.assertOpen()
    const controller = new AbortController()
    this.requestControllers.add(controller)
    const headerTimer = setTimeout(
      () => controller.abort(new DOMException('Sandbox download headers timed out', 'TimeoutError')),
      this.unaryTimeoutMs
    )
    let response: Response
    try {
      response = await this.requestFetch(`${this.baseUrl}/download?${params.toString()}`, {
        method: 'GET',
        headers: { ...this.authHeaders, ...(range ? { range } : {}) },
        signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
      })
    } catch (error) {
      if (this.closed) throw new SandboxClientClosedError()
      if (controller.signal.aborted && !signal?.aborted) {
        throw new SandboxTransportError('timeout', 'connect', controller.signal.reason)
      }
      throw classifySandboxTransportError(error, 'connect') ?? error
    } finally {
      clearTimeout(headerTimer)
      this.requestControllers.delete(controller)
    }

    if (response.ok && response.body) {
      return { status: response.status, headers: response.headers, body: response.body }
    }
    if (response.ok) {
      // A bodiless 2xx (an empty file through some proxies): an empty stream.
      return { status: response.status, headers: response.headers, body: new Response(new Uint8Array(0)).body! }
    }
    throw await this.downloadError(response)
  }

  /** Classify a non-2xx `/download` answer (route missing vs a coded route error). */
  private async downloadError(resp: Response): Promise<Error> {
    let text = ''
    try {
      const reader = resp.body?.getReader()
      const decoder = new TextDecoder()
      let bytes = 0
      while (reader && bytes < DOWNLOAD_ERROR_BODY_MAX_BYTES) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.byteLength
        text += decoder.decode(value, { stream: true })
      }
      await reader?.cancel().catch(() => {})
    } catch {
      // Unreadable error body — classify on status alone.
    }
    let json: { error?: unknown; code?: unknown } | undefined
    try {
      json = JSON.parse(text) as { error?: unknown; code?: unknown }
    } catch {
      json = undefined
    }
    const code = typeof json?.code === 'string' ? boundUtf8(sanitizeHttpErrorBody(json.code), 128) : undefined
    // The route always answers JSON with a `code`; an old bundle answers the
    // unknown GET with plain text (405 `Method not allowed`, or 404).
    if (!code && (resp.status === 404 || resp.status === 405)) {
      return new SandboxDownloadRouteMissingError(resp.status)
    }
    const message =
      typeof json?.error === 'string' && json.error
        ? boundUtf8(sanitizeHttpErrorBody(json.error))
        : `Request failed: ${resp.status}`
    return new SandboxHttpError(message, resp.status, code)
  }

  private async post<T>(path: string, body: unknown, signal?: AbortSignal, timeoutMs?: number): Promise<T> {
    return this.withUnary(
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...this.authHeaders },
        body: JSON.stringify(body),
        signal,
      },
      (resp) => this.consumeJsonResponse<T>(resp),
      timeoutMs
    )
  }

  private async consumeJsonResponse<T>(resp: Response): Promise<T> {
    if (!resp.ok) {
      // The error body is usually `{ error }` JSON, but not always — an old
      // server bundle answers an unknown route with plain-text `Not found`
      // (404). Guard the parse so a non-JSON body surfaces as the status-coded
      // error instead of a confusing SyntaxError.
      let message = `Request failed: ${resp.status}`
      let code: string | undefined
      let phase: string | undefined
      let errno: string | undefined
      let filesystemClass: string | undefined
      try {
        const json = (await resp.json()) as {
          error?: unknown
          code?: unknown
          phase?: unknown
          errno?: unknown
          filesystemClass?: unknown
        }
        if (typeof json?.error === 'string' && json.error) {
          message = boundUtf8(sanitizeHttpErrorBody(json.error))
        }
        if (typeof json?.code === 'string') code = boundUtf8(sanitizeHttpErrorBody(json.code), 128)
        if (typeof json?.phase === 'string') phase = boundUtf8(sanitizeHttpErrorBody(json.phase), 128)
        if (['EACCES', 'EROFS', 'ENOSPC'].includes(String(json?.errno))) errno = String(json.errno)
        if (['permission-denied', 'read-only-filesystem', 'no-space'].includes(String(json?.filesystemClass))) {
          filesystemClass = String(json.filesystemClass)
        }
      } catch {
        // Non-JSON error body — keep the status-based message.
      }
      throw new SandboxHttpError(message, resp.status, code, phase, errno, filesystemClass)
    }

    return (await resp.json()) as T
  }
}
