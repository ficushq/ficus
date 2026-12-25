import { CommandLogProvider, type ReadCommand, type SpawnCommand } from './command-provider'
import { openCommandLog, selectLines } from './search'
import { componentPrefix } from './stream-utils'
import {
  clampTailLines,
  type LogSearchRange,
  type LogSearchSource,
  type SystemLogComponent,
  type SystemLogStreamOptions,
  SystemLogProviderError,
} from './types'

const FAILURE_MESSAGE = 'Unable to read configured Docker logs; check daemon access and container names.'

/** Docker stores a longer line in parts of this size, and `--timestamps` stamps every part. */
const DOCKER_PART_BYTES = 16 * 1024
const DOCKER_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d) /

/**
 * `docker logs` prints the container's stderr, where Core logs warnings and
 * errors, on its own stderr. Sharing one pipe keeps the order in which Docker
 * recorded the lines. Its own messages then arrive on that pipe too, and are
 * told apart by having no timestamp. The shell gets the command as arguments,
 * so nothing in it is interpreted.
 */
export function buildDockerLogsArgs(container: string, opts: SystemLogStreamOptions): string[] {
  return [
    'sh',
    '-c',
    'exec "$@" 2>&1',
    'sh',
    'docker',
    'logs',
    '--timestamps',
    '--tail',
    String(clampTailLines(opts.tailLines)),
    ...(opts.follow ? ['--follow'] : []),
    container,
  ]
}

/** Longer than any timestamp Docker writes. */
const TIMESTAMP_BYTES = 48

/** Takes Docker's timestamps off again. Unstamped lines are Docker's own and are left out, for `onMessage`. */
function containerLines(onMessage: (line: Buffer) => void) {
  let fromContainer = false
  let newLine = true
  let partLeft = 0
  let held = Buffer.alloc(0)

  // selectLines passes a very long line in pieces, so the position within a line is kept between calls.
  const take = (next: Buffer, last = false): Buffer | null => {
    const piece = held.length ? Buffer.concat([held, next]) : next
    held = Buffer.alloc(0)
    const lineEnds = piece.at(-1) === 10
    const kept: Buffer[] = []
    let at = 0
    while (at < piece.length) {
      if (partLeft === 0) {
        if (!last && !lineEnds && piece.length - at < TIMESTAMP_BYTES) {
          // The piece may end inside a timestamp; decide when the rest is here.
          held = Buffer.from(piece.subarray(at))
          break
        }
        const timestamp = DOCKER_TIMESTAMP.exec(piece.toString('latin1', at, at + TIMESTAMP_BYTES))
        if (newLine) fromContainer = timestamp !== null
        if (timestamp) at += timestamp[0].length
        partLeft = DOCKER_PART_BYTES
      }
      const end = Math.min(at + partLeft, piece.length)
      kept.push(piece.subarray(at, end))
      partLeft -= end - at
      at = end
      newLine = false
    }
    if (lineEnds) {
      newLine = true
      partLeft = 0
    }
    const content = Buffer.concat(kept)
    if (fromContainer) return content
    if (content.length) onMessage(content)
    return null
  }
  return { take: (piece: Buffer) => take(piece), finish: () => take(Buffer.alloc(0), true) }
}

const readContainerLog: ReadCommand = async (proc, emit) => {
  let messages = ''
  if (!proc.stdout) return messages
  const lines = containerLines((line) => {
    messages = (messages + line.toString('utf8')).slice(-1000)
  })
  for await (const chunk of selectLines(proc.stdout, lines.take)) emit(chunk)
  const rest = lines.finish()
  if (rest?.length) emit(rest)
  return messages
}

export function buildDockerSearchArgs(container: string, range: LogSearchRange): string[] {
  return [
    'docker',
    'logs',
    '--since',
    new Date(range.sinceMs).toISOString(),
    '--until',
    new Date(range.untilMs).toISOString(),
    container,
  ]
}

function validateContainer(container: string): string {
  if (!container.trim() || /[\0\n\r]/.test(container)) {
    throw new SystemLogProviderError('CONFIG_INVALID', 'Configured Docker container names are invalid.')
  }
  return container
}

export class DockerLogProvider extends CommandLogProvider {
  private readonly containers: Record<SystemLogComponent, string>

  constructor(
    containers: Record<SystemLogComponent, string>,
    private readonly dependencies: {
      spawn?: SpawnCommand
      reportDiagnostic?: (message: string, cause?: unknown) => void
    } = {}
  ) {
    const targets = { api: validateContainer(containers.api), worker: validateContainer(containers.worker) }
    super(
      'docker',
      (component, opts) => ({
        component,
        kind: 'container',
        argv: buildDockerLogsArgs(targets[component], opts),
        read: readContainerLog,
      }),
      dependencies.spawn,
      dependencies.reportDiagnostic,
      FAILURE_MESSAGE
    )
    this.containers = targets
  }

  async search(components: SystemLogComponent[], range: LogSearchRange): Promise<LogSearchSource[]> {
    return components.map((component) => ({
      component,
      prefix: componentPrefix(component, components),
      open: async () =>
        openCommandLog(buildDockerSearchArgs(this.containers[component], range), {
          // Core logs warnings and errors to stderr, which `docker logs` keeps apart.
          stderrIsLog: true,
          failureMessage: FAILURE_MESSAGE,
          reportDiagnostic: this.dependencies.reportDiagnostic,
        }),
    }))
  }
}
