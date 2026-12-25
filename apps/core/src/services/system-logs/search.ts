/**
 * One-shot search of the system logs over a time range.
 *
 * A provider opens one byte stream per target, already limited to the range.
 * The stream runs through `grep -E` when there is a pattern, and only the
 * newest matching lines are kept, so memory stays bounded however much is read.
 *
 * The pattern is matched by a separate grep process, given as one argument and
 * never through a shell. A slow pattern therefore cannot block the API's event
 * loop, and the time limit can kill it. Nothing here reads the database.
 */

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { PassThrough, Readable, Transform } from 'node:stream'
import type { LogSearch } from '@ficus/shared'
import {
  type LogSearchRange,
  type LogSearchSource,
  type SystemLogComponent,
  type SystemLogProvider,
  SystemLogProviderError,
} from './types'

/** Below the 60 seconds after which common proxies drop a silent connection. */
export const MAX_SEARCH_DURATION_MS = 45_000
/** Total output of one search, shared between its targets. */
export const MAX_SEARCH_OUTPUT_BYTES = 4 * 1024 * 1024
/** Longer lines are cut, so one runaway line cannot fill memory. */
export const MAX_SEARCH_LINE_BYTES = 64 * 1024
/** How long grep may keep working on what it already has once reading stops. */
const GREP_GRACE_MS = 2_000
const NEWLINE = 10
const CUT_MARK = Buffer.from(' [line cut]')

/** The timestamp Core's logger puts at the start of a line, dimmed when colors are on. */
// eslint-disable-next-line no-control-regex -- \x1b starts the color code
const LINE_TIMESTAMP = /^(?:\x1b\[[\d;]*m)?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)/
const LINE_TIMESTAMPS = new RegExp(LINE_TIMESTAMP.source, 'gm')

/** The logger's own timestamp of a line, or null. These strings sort in time order. */
export function lineTimestamp(line: Buffer): string | null {
  return LINE_TIMESTAMP.exec(line.toString('latin1', 0, 48))?.[1] ?? null
}

/** Keeps the newest lines within a line and a byte limit, and counts all of them. */
export class NewestLines {
  total = 0
  private readonly ring: Array<Buffer | undefined>
  private readonly prefix: Buffer
  private oldest = 0
  private count = 0
  private bytes = 0
  private partial: Buffer[] = []
  private partialBytes = 0
  private partialCut = false

  constructor(
    private readonly maxLines: number,
    private readonly maxBytes: number,
    prefix = ''
  ) {
    this.ring = new Array<Buffer | undefined>(maxLines)
    this.prefix = Buffer.from(prefix)
  }

  push(chunk: Buffer): void {
    let from = 0
    for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, from)) {
      this.append(chunk.subarray(from, end))
      this.endLine()
      from = end + 1
    }
    this.append(chunk.subarray(from))
  }

  /** The kept lines, oldest first. Ends a last line that has no newline. */
  finish(): Buffer[] {
    if (this.partialBytes > 0) this.endLine()
    return Array.from({ length: this.count }, (_, index) => this.ring[(this.oldest + index) % this.maxLines]!)
  }

  private append(part: Buffer): void {
    const room = MAX_SEARCH_LINE_BYTES - this.partialBytes
    if (part.length > room) {
      this.partialCut = true
      part = part.subarray(0, room)
    }
    if (part.length === 0) return
    // Copied, so a kept line does not hold on to the whole chunk it came from.
    this.partial.push(Buffer.from(part))
    this.partialBytes += part.length
  }

  private endLine(): void {
    const line = Buffer.concat([
      this.prefix,
      ...this.partial,
      ...(this.partialCut ? [CUT_MARK] : []),
      Buffer.from([NEWLINE]),
    ])
    this.partial = []
    this.partialBytes = 0
    this.partialCut = false
    this.total += 1
    if (this.count === this.maxLines) this.dropOldest()
    this.ring[(this.oldest + this.count) % this.maxLines] = line
    this.count += 1
    this.bytes += line.length
    while (this.bytes > this.maxBytes) this.dropOldest()
  }

  private dropOldest(): void {
    this.bytes -= this.ring[this.oldest]!.length
    this.ring[this.oldest] = undefined
    this.oldest = (this.oldest + 1) % this.maxLines
    this.count -= 1
  }
}

/** The first and last log timestamps that were read, so a gap in the log is visible to the caller. */
class ReadSpan {
  first: string | null = null
  empty = true
  private recent: Buffer[] = []

  read(chunk: Buffer): void {
    this.empty = false
    this.first ??= this.stamps(chunk).at(0) ?? null
    this.recent = [...this.recent.slice(-1), chunk]
  }

  get last(): string | null {
    return this.stamps(Buffer.concat(this.recent)).at(-1) ?? this.first
  }

  private stamps(chunk: Buffer): string[] {
    return Array.from(chunk.toString('latin1').matchAll(LINE_TIMESTAMPS), (match) => match[1]!)
  }
}

/** Pass on whole lines only, so two streams can share one destination without mixing inside a line. */
function wholeLines(): Transform {
  let rest = Buffer.alloc(0)
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      const joined = rest.length ? Buffer.concat([rest, chunk]) : chunk
      const end = joined.length > MAX_SEARCH_LINE_BYTES ? joined.length : joined.lastIndexOf(NEWLINE) + 1
      rest = Buffer.from(joined.subarray(end))
      callback(null, joined.subarray(0, end))
    },
    flush(callback) {
      callback(null, rest.length ? Buffer.concat([rest, Buffer.from([NEWLINE])]) : null)
    },
  })
}

export interface CommandLogOptions {
  /** The command copies the target's stderr to its own, as `docker logs` does, so both are log lines. */
  stderrIsLog?: boolean
  failureMessage: string
  reportDiagnostic?: (message: string, cause?: unknown) => void
}

/** Output of a fixed-argv log command. The stream fails when the command does, and destroying it kills the command. */
export function openCommandLog(argv: string[], options: CommandLogOptions): Readable {
  const output = new PassThrough()
  const child = spawn(argv[0]!, argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })
  let diagnostic = ''
  const fail = (cause: unknown) => {
    if (output.destroyed) return
    options.reportDiagnostic?.('System log search command failed.', cause)
    output.destroy(new SystemLogProviderError('STREAM_FAILED', options.failureMessage))
  }
  const pipes = options.stderrIsLog ? [child.stdout, child.stderr] : [child.stdout]
  let exitCode: number | null = null
  // The output ends once the command has exited and every line it wrote was passed on.
  let pending = pipes.length + 1
  const settle = () => {
    pending -= 1
    if (pending > 0) return
    if (exitCode === 0) output.end()
    else fail(diagnostic || `Command exited with ${exitCode}`)
  }
  for (const pipe of pipes) {
    const lines = pipe.pipe(wholeLines())
    lines.on('end', settle)
    lines.pipe(output, { end: false })
  }
  child.stderr.on('data', (chunk: Buffer) => {
    diagnostic = (diagnostic + chunk.toString('utf8')).slice(-1000)
  })
  child.on('error', fail)
  child.on('close', (code) => {
    exitCode = code
    settle()
  })
  output.on('close', () => child.kill('SIGKILL'))
  // The command can fail before anyone reads the stream. The reader still gets the error; this only
  // keeps it from being raised as an unhandled one, which would end the API process.
  output.on('error', () => {})
  return output
}

/**
 * Stream lines through `select`, which returns what to pass on of a line, null
 * to leave it out, or 'stop' to end the stream.
 */
export async function* selectLines(
  stream: AsyncIterable<Uint8Array>,
  select: (line: Buffer) => Buffer | null | 'stop'
): AsyncGenerator<Buffer> {
  let rest = Buffer.alloc(0)
  for await (const chunk of stream) {
    const data = rest.length ? Buffer.concat([rest, chunk]) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length)
    const kept: Buffer[] = []
    let from = 0
    let stopped = false
    while (from < data.length) {
      const newline = data.indexOf(NEWLINE, from)
      if (newline === -1 && data.length - from <= MAX_SEARCH_LINE_BYTES) break
      const end = newline === -1 ? data.length : newline + 1
      const selected = select(data.subarray(from, end))
      from = end
      if (selected === 'stop') {
        stopped = true
        break
      }
      if (selected) kept.push(selected)
    }
    if (kept.length) yield Buffer.concat(kept)
    if (stopped) return
    rest = Buffer.from(data.subarray(from))
  }
  if (rest.length) {
    const selected = select(rest)
    if (selected && selected !== 'stop') yield selected
  }
}

class PatternMatcher {
  readonly done: Promise<void>
  private readonly child
  private closed = false
  private failure: SystemLogProviderError | null = null

  constructor(pattern: string, onMatch: (chunk: Buffer) => void) {
    // LC_ALL=C compares bytes, which keeps grep on its linear matcher and accepts any input as text.
    this.child = spawn('grep', ['-a', '-E', '--line-buffered', '-e', pattern], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, LC_ALL: 'C' },
    })
    let stderr = ''
    this.child.stdout.on('data', onMatch)
    this.child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(0, 200)
    })
    // grep closes its input early when it rejects the pattern; the exit code below says so.
    this.child.stdin.on('error', () => {})
    this.done = new Promise((resolve) => {
      this.child.on('error', () => {
        this.failure = new SystemLogProviderError('STREAM_FAILED', 'The server cannot run grep to search the logs.')
        this.closed = true
        resolve()
      })
      // 0: matches, 1: none, null: killed at the time limit. Anything else is a refused pattern.
      this.child.on('close', (code) => {
        if (code !== null && code > 1) {
          const reason = stderr.replace(/^.*?grep: /, '').trim()
          this.failure ??= new SystemLogProviderError(
            'SEARCH_INVALID',
            `The grep pattern is not a valid extended regular expression${reason ? ` (${reason})` : ''}.`
          )
        }
        this.closed = true
        resolve()
      })
    })
  }

  /** False once grep is gone and reading more is pointless. */
  async write(chunk: Buffer, stop: AbortSignal): Promise<boolean> {
    if (!this.closed && !this.child.stdin.write(chunk)) {
      const settled = new AbortController()
      const signal = AbortSignal.any([stop, settled.signal])
      await Promise.race([once(this.child.stdin, 'drain', { signal }).catch(() => {}), this.done])
      settled.abort()
    }
    return !this.closed
  }

  async finish(): Promise<void> {
    if (!this.closed) this.child.stdin.end()
    await this.done
    if (this.failure) throw this.failure
  }

  kill(): void {
    this.child.kill('SIGKILL')
  }
}

export interface LogSearchTargetResult {
  component: SystemLogComponent
  prefix: string
  lines: Buffer[]
  /** Lines that matched, including those left out of `lines`. */
  total: number
  /** What made `lines` shorter than `total`. */
  limitedBy: 'lines' | 'size' | null
  /** No log line of the range was found at all, matching or not. */
  empty: boolean
  /** First and last log timestamps read, when the lines carry any. */
  first: string | null
  last: string | null
}

export interface LogSearchResult {
  targets: LogSearchTargetResult[]
  /** The time limit ended the search, so the newest part of the range was not read. */
  timedOut: boolean
  durationMs: number
}

export interface LogSearchLimits {
  maxDurationMs?: number
  maxOutputBytes?: number
}

/** Resolves with undefined when the signal aborts first. */
async function orStopped<T>(promise: Promise<T>, stop: AbortSignal): Promise<T | undefined> {
  if (stop.aborted) return undefined
  const settled = new AbortController()
  try {
    return await Promise.race([
      promise,
      once(stop, 'abort', { signal: settled.signal }).then(
        () => undefined,
        () => undefined
      ),
    ])
  } finally {
    settled.abort()
  }
}

async function searchTarget(
  source: LogSearchSource,
  grep: string | undefined,
  lines: NewestLines,
  span: ReadSpan,
  stop: AbortSignal
): Promise<void> {
  const opening = source.open(stop)
  const stream = await orStopped(opening, stop)
  if (!stream) {
    opening.then(
      (late) => late.destroy(),
      () => {}
    )
    return
  }
  const matcher = grep === undefined ? null : new PatternMatcher(grep, (chunk) => lines.push(chunk))
  let graceTimer: ReturnType<typeof setTimeout> | undefined
  const onStop = () => {
    stream.destroy()
    if (matcher) graceTimer = setTimeout(() => matcher.kill(), GREP_GRACE_MS)
  }
  if (stop.aborted) onStop()
  else stop.addEventListener('abort', onStop, { once: true })
  try {
    try {
      for await (const chunk of stream as AsyncIterable<Buffer>) {
        span.read(chunk)
        if (!matcher) lines.push(chunk)
        else if (!(await matcher.write(chunk, stop))) break
      }
    } catch (error) {
      // Destroying the stream at the time limit also ends the loop with an error.
      if (!stop.aborted) throw error
    }
    await matcher?.finish()
  } finally {
    stop.removeEventListener('abort', onStop)
    clearTimeout(graceTimer)
    stream.destroy()
    matcher?.kill()
  }
}

/** Run one search. Aborting `signal` stops every process it started; the result is then partial. */
export async function searchSystemLogs(
  provider: SystemLogProvider,
  components: SystemLogComponent[],
  search: LogSearch,
  tailLines: number,
  signal: AbortSignal,
  limits: LogSearchLimits = {}
): Promise<LogSearchResult> {
  if (!provider.search) {
    throw new SystemLogProviderError(
      'SEARCH_UNSUPPORTED',
      `The ${provider.name} log provider cannot search a time range or a pattern; it can only show the newest lines. ` +
        'The systemd, file, docker and k8s providers can.'
    )
  }
  const range: LogSearchRange = { sinceMs: search.sinceMs, untilMs: search.untilMs }
  const startedAt = performance.now()
  const deadline = new AbortController()
  const failed = new AbortController()
  const timer = setTimeout(() => deadline.abort(), limits.maxDurationMs ?? MAX_SEARCH_DURATION_MS)
  const stop = AbortSignal.any([signal, deadline.signal, failed.signal])
  try {
    const sources = (await orStopped(provider.search(components, range), stop)) ?? []
    const maxBytes = Math.floor((limits.maxOutputBytes ?? MAX_SEARCH_OUTPUT_BYTES) / Math.max(sources.length, 1))
    const targets = await Promise.all(
      sources.map(async (source): Promise<LogSearchTargetResult> => {
        const newest = new NewestLines(tailLines, maxBytes, source.prefix)
        const span = new ReadSpan()
        try {
          await searchTarget(source, search.grep, newest, span, stop)
        } catch (error) {
          // One failed target fails the search; stop the others instead of leaving them running.
          failed.abort()
          throw error
        }
        const lines = newest.finish()
        const limitedBy = lines.length === newest.total ? null : lines.length === tailLines ? 'lines' : 'size'
        return {
          component: source.component,
          prefix: source.prefix,
          lines,
          total: newest.total,
          limitedBy,
          empty: span.empty,
          first: span.first,
          last: span.last,
        }
      })
    )
    return { targets, timedOut: deadline.signal.aborted, durationMs: Math.round(performance.now() - startedAt) }
  } finally {
    clearTimeout(timer)
  }
}

/** The sentences a caller needs to read the output correctly: how much matched, what was left out, what was read. */
export function describeLogSearch(result: LogSearchResult, search: LogSearch, tailLines: number): string[] {
  const noun = (count: number) =>
    `${count} ${search.grep === undefined ? '' : 'matching '}${count === 1 ? 'line' : 'lines'}`
  const messages = result.targets.map((target) => {
    const name = target.prefix.trim() || `[${target.component}]`
    const read = target.first
      ? ` The log lines read run from ${target.first} to ${target.last}.`
      : target.empty && !result.timedOut
        ? ' The log has no lines at all in this range; it may not go back that far.'
        : ''
    if (target.limitedBy === null) return `${name} ${noun(target.total)}.${read}`
    const why =
      target.limitedBy === 'lines' ? `the line limit (--tail) is ${tailLines}` : 'the output size limit was reached'
    return `${name} ${noun(target.total)}; OUTPUT CUT OFF: only the newest ${target.lines.length} are shown because ${why}.${read}`
  })
  if (result.timedOut) {
    messages.push(
      `SEARCH INCOMPLETE: it was stopped at the time limit after ${Math.round(result.durationMs / 1000)} seconds. ` +
        'The newest part of the range was not searched, so the counts are too low. Search a shorter range.'
    )
  }
  return messages
}
