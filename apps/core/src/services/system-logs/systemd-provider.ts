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

const FAILURE_MESSAGE = 'Unable to read configured systemd logs; check journal permissions and unit names.'

export function buildJournalctlArgs(unit: string, opts: SystemLogStreamOptions): string[] {
  return [
    'journalctl',
    '--unit',
    unit,
    '--lines',
    String(clampTailLines(opts.tailLines)),
    '--output=cat',
    '--no-pager',
    ...(opts.follow ? ['--follow'] : []),
  ]
}

export function buildJournalctlSearchArgs(unit: string, range: LogSearchRange): string[] {
  const at = (ms: number) => `@${(ms / 1000).toFixed(3)}`
  return [
    'journalctl',
    '--unit',
    unit,
    `--since=${at(range.sinceMs)}`,
    `--until=${at(range.untilMs)}`,
    '--output=cat',
    '--no-pager',
    // Without it journalctl mixes "-- No entries --" and "-- Boot ... --" into the log lines.
    '--quiet',
  ]
}

function validateUnit(unit: string): string {
  if (!unit.trim() || /[\0\n\r/]/.test(unit)) {
    throw new SystemLogProviderError('CONFIG_INVALID', 'Configured systemd unit names are invalid.')
  }
  return unit
}

export class SystemdLogProvider extends CommandLogProvider {
  private readonly units: Record<SystemLogComponent, string>

  constructor(
    units: Record<SystemLogComponent, string>,
    private readonly dependencies: {
      spawn?: SpawnCommand
      reportDiagnostic?: (message: string, cause?: unknown) => void
    } = {}
  ) {
    const targets = { api: validateUnit(units.api), worker: validateUnit(units.worker) }
    super(
      'systemd',
      (component, opts) => ({ component, kind: 'unit', argv: buildJournalctlArgs(targets[component], opts) }),
      dependencies.spawn,
      dependencies.reportDiagnostic,
      FAILURE_MESSAGE
    )
    this.units = targets
  }

  async search(components: SystemLogComponent[], range: LogSearchRange): Promise<LogSearchSource[]> {
    return components.map((component) => ({
      component,
      prefix: componentPrefix(component, components),
      open: async () =>
        openCommandLog(buildJournalctlSearchArgs(this.units[component], range), {
          failureMessage: FAILURE_MESSAGE,
          reportDiagnostic: this.dependencies.reportDiagnostic,
        }),
    }))
  }
}
