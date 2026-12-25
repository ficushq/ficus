import { pm2LogTargets } from './config'
import { CommandLogProvider, type ReadCommand, type SpawnCommand } from './command-provider'
import { lineTimestamp, selectLines } from './search'
import { clampTailLines, type SystemLogComponent, type SystemLogStreamOptions } from './types'

export interface Pm2LogProviderDependencies {
  spawn?: SpawnCommand
  reportDiagnostic?: (message: string, cause?: unknown) => void
}

export function buildPm2LogsArgs(processName: string, opts: SystemLogStreamOptions): string[] {
  return [
    'pm2',
    'logs',
    processName,
    '--lines',
    String(clampTailLines(opts.tailLines)),
    '--raw',
    ...(opts.follow ? [] : ['--nostream']),
  ]
}

/** PM2's own messages, and the headings it prints around the newest lines, which name log files on the server. */
const PM2_TEXT =
  /^(?:\x1b\[[\d;]*m)*(?:\[PM2\]|\[TAILING\] Tailing last \d+ lines |\/.* last \d+ lines:(?:\x1b\[[\d;]*m)*\s*$)/ // eslint-disable-line no-control-regex -- \x1b starts a color code
/** PM2 prints the newest lines in one go; a pause this long means the live lines come next. */
const TAIL_PAUSE_MS = 250
/** A busy process may never pause. */
const TAIL_MAX_MS = 1_000

/**
 * PM2 keeps stdout and stderr in two files, prints the newest lines of one
 * after those of the other, and copies stderr lines, where Core logs warnings
 * and errors, to its own stderr. The newest lines are therefore held back, put
 * in the order of their timestamps and cut to the requested number. Live lines
 * follow as they arrive.
 */
function readPm2Logs(tailLines: number): ReadCommand {
  return async (proc, emit) => {
    interface HeldLine {
      timestamp: string
      line: Buffer
    }
    const pipes = [proc.stdout, proc.stderr].map((stream) => ({ stream, held: [] as HeldLine[] }))
    let holding = true
    let pause: ReturnType<typeof setTimeout> | undefined
    let limit: ReturnType<typeof setTimeout> | undefined
    let stderrTail = ''

    const release = () => {
      if (!holding) return
      holding = false
      clearTimeout(pause)
      clearTimeout(limit)
      // The sort is stable, so lines without a timestamp of their own stay below the line they belong to.
      const lines = pipes
        .flatMap(({ held }) => held)
        .sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0))
        .slice(-tailLines)
      if (lines.length) emit(Buffer.concat(lines.map(({ line }) => line)))
    }

    await Promise.all(
      pipes.map(async ({ stream, held }) => {
        if (!stream) return
        let timestamp = ''
        const live = selectLines(stream, (line) => {
          if (stream === proc.stderr) stderrTail = (stderrTail + line.toString('utf8')).slice(-1000)
          const text = line.toString('latin1', 0, 1024)
          if (PM2_TEXT.test(text)) return null
          if (!holding) return line
          if (!text.trim()) return null
          timestamp = lineTimestamp(line) ?? timestamp
          held.push({ timestamp, line: Buffer.from(line) })
          clearTimeout(pause)
          pause = setTimeout(release, TAIL_PAUSE_MS)
          limit ??= setTimeout(release, TAIL_MAX_MS)
          return null
        })
        for await (const chunk of live) emit(chunk)
      })
    )
    clearTimeout(pause)
    clearTimeout(limit)
    // What a failed command wrote is about the failure, not a log line.
    if ((await proc.exited) === 0) release()
    return stderrTail
  }
}

/** Streams logs for a fixed, server-configured PM2 process mapping. */
export class Pm2LogProvider extends CommandLogProvider {
  constructor(
    targets: Record<SystemLogComponent, string> = pm2LogTargets(),
    dependencies: Pm2LogProviderDependencies = {}
  ) {
    super(
      'pm2',
      (component, opts) => ({
        component,
        kind: 'process',
        argv: buildPm2LogsArgs(targets[component], opts),
        read: readPm2Logs(opts.tailLines),
      }),
      dependencies.spawn,
      dependencies.reportDiagnostic,
      'Unable to read configured PM2 logs; check PM2 availability and process names.'
    )
  }
}
