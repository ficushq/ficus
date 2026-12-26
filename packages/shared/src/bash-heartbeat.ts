/**
 * The heartbeat of a box's `/bash` stream: an SSE comment line the box server
 * sends on a timer for as long as the stream is open, whether or not the
 * command prints anything.
 *
 * It keeps the connection of a quiet command in use, and lets Core tell a quiet
 * command from a dead connection. It says that the box server and the
 * connection work, never that the command makes progress.
 *
 * The line carries the interval, so the reader needs no setting of its own and
 * knows from the first line that this box sends heartbeats at all. A Core that
 * predates it skips every line that is not `data: `.
 */

export const BASH_HEARTBEAT_INTERVAL_MS = 15_000

const PREFIX = ': heartbeat '
/** An announced interval outside this range is ignored rather than trusted. */
const MAX_INTERVAL_MS = 60_000

/** One heartbeat, as a complete SSE block. */
export function bashHeartbeatFrame(intervalMs: number): string {
  return `${PREFIX}${intervalMs}\n\n`
}

/** The interval a heartbeat line announces, or undefined for any other line. */
export function parseBashHeartbeat(line: string): number | undefined {
  if (!line.startsWith(PREFIX)) return undefined
  const intervalMs = Number(line.slice(PREFIX.length))
  return Number.isInteger(intervalMs) && intervalMs > 0 && intervalMs <= MAX_INTERVAL_MS ? intervalMs : undefined
}
