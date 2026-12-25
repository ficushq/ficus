import { createReadStream } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { lineTimestamp, selectLines } from './search'
import { type LogSearchRange, SystemLogProviderError } from './types'

const PROBE_BYTES = 64 * 1024
/** The file is looked at in this many places, but not closer together than the minimum. */
const MAX_SAMPLES = 256
const MIN_SAMPLE_DISTANCE = 256 * 1024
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

/**
 * The part of the file to read for the range, so a large file is not read from
 * its start. Timestamps mostly increase, but not where the server's clock was
 * set back: times then occur twice, and a search that expects sorted lines
 * misses one of the two places. So the part covers every sample in the range
 * and every step back between two samples. The margin covers lines slightly
 * out of order and steps back too short to show in the samples.
 */
export async function findPart(
  file: FileHandle,
  size: number,
  since: string,
  until: string
): Promise<{ start: number; end: number }> {
  const distance = Math.max(MIN_SAMPLE_DISTANCE, Math.ceil(size / MAX_SAMPLES))
  let start = size
  let end = 0
  let previous = { offset: 0, timestamp: '' }
  const include = (from: number, to: number) => {
    start = Math.min(start, from)
    end = Math.max(end, to)
  }
  for (let offset = 0; offset < size; offset += distance) {
    const timestamp = await timestampAfter(file, offset)
    if (timestamp === null) continue
    const mayHoldRange = previous.timestamp <= until && timestamp >= since
    if (mayHoldRange || timestamp < previous.timestamp) include(previous.offset, offset)
    previous = { offset, timestamp }
  }
  if (previous.timestamp <= until) include(previous.offset, size)
  const margin = 3 * distance
  return { start: Math.max(start - margin, 0), end: Math.min(end + margin, size) }
}

/**
 * The lines of a log file whose own timestamp is in the range. Lines without a
 * timestamp (stack traces) belong to the line before them.
 */
export async function openFileRange(path: string, range: LogSearchRange): Promise<Readable> {
  const since = new Date(range.sinceMs).toISOString()
  const until = new Date(range.untilMs).toISOString()
  const file = await open(path, 'r')
  let part: { start: number; end: number }
  try {
    const { size } = await file.stat()
    if (size === 0) return Readable.from([])
    part = await findPart(file, size, since, until)
  } finally {
    await file.close()
  }

  const raw = createReadStream(path, { start: part.start, end: part.end - 1 })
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
