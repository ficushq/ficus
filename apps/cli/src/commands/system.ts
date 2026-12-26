import { Command } from 'commander'
import {
  LOG_SEARCH_DEFAULT_RANGE_HOURS,
  LOG_SEARCH_MAX_RANGE_DAYS,
  resolveLogSearch,
  type LogSearchInput,
  type StorageSnapshot,
} from '@ficus/shared'
import { apiGet, apiPost, apiPut } from '../client'
import { config } from '../config'
import { output, outputError } from '../output'
import { streamSystemLogs, type SystemLogsComponent } from './system-logs'

export { buildSystemLogsWsRequest, buildSystemLogsWsUrl } from './system-logs'
export type { SystemLogsWsUrlOptions } from './system-logs'

function parseComponent(raw: string): SystemLogsComponent {
  if (raw === 'api' || raw === 'worker' || raw === 'all') return raw
  throw new Error(`Invalid component: ${raw}. Must be api, worker, or all.`)
}

function parseTail(raw: string): number {
  const tail = Number.parseInt(raw, 10)
  if (!Number.isFinite(tail) || tail < 1) throw new Error(`Invalid tail value: ${raw}`)
  return tail
}

/** The search options that were given, checked before connecting. Undefined for an ordinary tail. */
function parseSearch(options: LogSearchInput): LogSearchInput | undefined {
  const { since, until, grep } = options
  if (since === undefined && until === undefined && grep === undefined) return undefined
  resolveLogSearch({ since, until, grep }, Date.now())
  return { since, until, grep }
}

export function registerSystemCommands(program: Command) {
  const system = program.command('system').description('System management')

  system
    .command('storage')
    .description('Show disk usage, scan state, and last scan time (requires system:logs)')
    .option('--refresh', 'Request a background scan (rate-limited); returns scan state immediately')
    .addHelpText(
      'after',
      '\nUse --json for scripts. Read again while scanning is true to get the completed breakdown.\n' +
        'Cached results refresh after five minutes; --refresh has a one-minute cooldown.\n' +
        'Existing results remain visible during scans. Check scannedAt, error, and each machine status.'
    )
    .action(async (options: { refresh?: boolean }) => {
      try {
        const result = options.refresh
          ? await apiPost<StorageSnapshot>('/api/system/storage/refresh')
          : await apiGet<StorageSnapshot>('/api/system/storage')
        output(result, JSON.stringify(result, null, 2))
      } catch (error) {
        outputError(error as Error)
      }
    })

  system
    .command('pause-status')
    .description('Show global instance maintenance state')
    .action(async () => {
      try {
        const result = await apiGet('/api/system/pause')
        output(result)
      } catch (error) {
        outputError(error as Error)
      }
    })

  system
    .command('pause')
    .description('Pause instance execution and safely requeue active turns')
    .option('-r, --reason <reason>', 'Maintenance reason')
    .action(async (options: { reason?: string }) => {
      try {
        const result = await apiPut('/api/system/pause/admin', {
          active: true,
          ...(options.reason ? { reason: options.reason } : {}),
        })
        output(result, 'Instance maintenance pause requested')
      } catch (error) {
        outputError(error as Error)
      }
    })

  system
    .command('resume')
    .description('Release the administrator maintenance hold')
    .action(async () => {
      try {
        const result = await apiPut('/api/system/pause/admin', { active: false })
        output(result, 'Administrator maintenance hold released')
      } catch (error) {
        outputError(error as Error)
      }
    })

  // ficus system restart
  system
    .command('restart')
    .description('Restart the server process (K8s will auto-restart the pod)')
    .action(async () => {
      try {
        const result = await apiPost<{ restarting: boolean }>('/api/system/restart')
        output(result, 'Restart initiated')
      } catch (error) {
        outputError(error as Error)
      }
    })

  // ficus system logs
  system
    .command('logs')
    .description('Stream Ficus system logs (API/worker), or search a time range of them')
    .option('-c, --component <component>', 'Component: api, worker, or all', 'all')
    .option('-t, --tail <n>', 'Number of newest lines per component (at most 5000)', '500')
    .option('-f, --follow', 'Follow live logs (the default, except in a search)', true)
    .option('--no-follow', 'Disable following (one-shot tail)')
    .option(
      '--since <time>',
      'Search from this time: a duration ago (30m, 24h, 7d) or an ISO time (UTC without a zone)'
    )
    .option('--until <time>', 'Search up to this time (same formats; default: now)')
    .option('--grep <pattern>', 'Search for lines that match an extended regular expression (grep -E, case-sensitive)')
    .addHelpText(
      'after',
      '\n--since, --until and --grep search the logs on the server and exit. The whole range is searched, then the\n' +
        'newest --tail matching lines are printed. How many lines matched, and whether the output was cut off, is\n' +
        `written to stderr. Without --since, the last ${LOG_SEARCH_DEFAULT_RANGE_HOURS} hours are searched. Limits: a range of ${LOG_SEARCH_MAX_RANGE_DAYS} days, 45 seconds,\n` +
        '4 MB of output, one search at a time per caller, no back-references or {n} repeat counts in the pattern.\n' +
        'The systemd, file, Docker and Kubernetes log providers support this; pm2 does not.\n' +
        '\nExamples:\n' +
        "  ficus system logs -c api --since 24h --grep 'pool.*(freeze|stall)'\n" +
        '  ficus system logs --since 2026-12-25T08:00Z --until 2026-12-25T09:00Z -t 5000\n' +
        '\nRequires the system:logs permission. When the connection fails, the error names the reason:\n' +
        'missing credentials (401), missing system:logs (403), a server or proxy error, a proxy that\n' +
        'does not forward WebSocket upgrades, or an unreachable API. It does not work in a background monitor,\n' +
        'whose token is read-only.'
    )
    .action(
      async (options: { component: string; tail: string; follow: boolean } & LogSearchInput, command: Command) => {
        try {
          const search = parseSearch(options)
          if (search && options.follow && command.getOptionValueSource('follow') === 'cli') {
            throw new Error('--follow cannot be combined with --since, --until or --grep, which are one-shot reads.')
          }
          await streamSystemLogs({
            apiUrl: config.apiUrl,
            token: config.password || '',
            component: parseComponent(options.component),
            tail: parseTail(options.tail),
            follow: options.follow && !search,
            ...(search ? { search } : {}),
          })
        } catch (error) {
          outputError(error as Error)
        }
      }
    )
}
