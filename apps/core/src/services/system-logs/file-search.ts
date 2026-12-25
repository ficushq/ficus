import { createReadStream } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { lineTimestamp, selectLines } from './search'
import { type LogSearchRange, SystemLogProviderError } from './types'

const PROBE_BYTES = 64 * 1024
const BISECT_UNTIL_BYTES = 1024 * 1024
/** Lines from stdout and stderr can reach the file slightly out of order, so read a little past the end. */
const ORDER_SLACK_MS = 10_000
/** A log that shows no timestamp in this much text does not have them. */
const MAX_BYTES_WITHOUT_TIMESTAMP = 8 * 1024 * 1024

/** The first timestamp at the start of a line that begins after `offset`. */
async function timestampAfter(file: FileHandle, offset: number): Promise<string | null> {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(PROBE_BYTES), 0, PROBE_BYTES, offset)
  const text = buffer.subarray(0, bytesRead)
  for (let newline = text.indexOf(10); newline !== -1; newline = text.indexOf(10, newline + 1)) {
    const timestamp = lineTimestamp(text.subarray(newline + 1))
    if (timestamp) return timestamp
  }
  return null
}

/** Bisect to an offset at or shortly before the first line of the range, so a large file is not read from its start. */
async function findStart(file: FileHandle, size: number, since: string): Promise<number> {
  let before = 0
  let after = size
  while (after - before > BISECT_UNTIL_BYTES) {
    const middle = before + Math.floor((after - before) / 2)
    const timestamp = await timestampAfter(file, middle)
    if (timestamp !== null && timestamp < since) before = middle
    else after = middle
  }
  return before
}

/**
 * The lines of a log file whose own timestamp is in the range. Lines without a
 * timestamp (stack traces) belong to the line before them.
 */
export async function openFileRange(path: string, range: LogSearchRange): Promise<Readable> {
  const since = new Date(range.sinceMs).toISOString()
  const until = new Date(range.untilMs).toISOString()
  const stopAfter = new Date(range.untilMs + ORDER_SLACK_MS).toISOString()
  const file = await open(path, 'r')
  let size: number
  let start: number
  try {
    size = (await file.stat()).size
    start = await findStart(file, size, since)
  } finally {
    await file.close()
  }
  if (size === 0) return Readable.from([])

  const raw = createReadStream(path, { start, end: size - 1 })
  // Reported to the reader below; without a listener a file that vanishes now would end the API process.
  raw.on('error', () => {})
  let inRange: boolean | null = null
  let bytesWithoutTimestamp = 0
  const noTimestamps = () =>
    new SystemLogProviderError(
      'SEARCH_UNSUPPORTED',
      'The configured log file cannot be searched by time because its lines carry no timestamps; LOG_TIMESTAMPS must not be false.'
    )
  const lines = Readable.from(
    (async function* () {
      yield* selectLines(raw as AsyncIterable<Buffer>, (line) => {
        const timestamp = lineTimestamp(line)
        if (timestamp) {
          if (timestamp > stopAfter) return 'stop'
          inRange = timestamp >= since && timestamp <= until
        } else if (inRange === null) {
          bytesWithoutTimestamp += line.length
          if (bytesWithoutTimestamp > MAX_BYTES_WITHOUT_TIMESTAMP) throw noTimestamps()
        }
        return inRange ? line : null
      })
      if (inRange === null && bytesWithoutTimestamp > 0) throw noTimestamps()
    })()
  )
  lines.on('close', () => raw.destroy())
  return lines
}
