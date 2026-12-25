import { CommandLogProvider, type SpawnCommand } from './command-provider'
import { openCommandLog } from './search'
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

export function buildDockerLogsArgs(container: string, opts: SystemLogStreamOptions): string[] {
  return [
    'docker',
    'logs',
    '--tail',
    String(clampTailLines(opts.tailLines)),
    ...(opts.follow ? ['--follow'] : []),
    container,
  ]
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
      (component, opts) => ({ component, kind: 'container', argv: buildDockerLogsArgs(targets[component], opts) }),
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
