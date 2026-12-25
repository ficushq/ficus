/**
 * Writes the box commands Core uses to start and probe a monitor, for
 * box-cgroup.integration.sh: `bun box-cgroup-monitor.ts DIR`. The fixture runs
 * them in a real box, so its tmux scopes are the ones Ficus makes.
 *
 * `@HOME@` stands for the box's home, which the fixture creates later.
 */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  monitorDir,
  monitorLaunchCommand,
  monitorProbeCommand,
  sessionNameForMonitor,
} from '../../apps/core/src/services/monitors/launcher'

const out = process.argv[2]
if (!out) throw new Error('usage: box-cgroup-monitor.ts DIR')

const id = 'c1c1c1c1-0000-4000-8000-000000000001'
const cwd = '@HOME@/workspace'
const dir = monitorDir(cwd, id)
const processId = sessionNameForMonitor(id)

const launch = monitorLaunchCommand({
  dir,
  logFile: `${dir}/logs/current.log`,
  processId,
  env: {
    FICUS_MONITOR_ID: id,
    FICUS_MONITOR_CWD: cwd,
    FICUS_MONITOR_DIR: dir,
    FICUS_MONITOR_COMMAND: 'while :; do echo tick; : >/tmp/ficus-ci-monitor; sleep 1; done',
    FICUS_MONITOR_TIMEOUT_SECONDS: '900',
  },
})

writeFileSync(join(out, 'launch.sh'), `${launch}\n`)
writeFileSync(join(out, 'probe.sh'), `${monitorProbeCommand(dir, processId)}\n`)
writeFileSync(join(out, 'dir'), dir)
