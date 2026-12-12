import { parseLaunchdJobIdentity } from '@ficus/shared'
import { instanceNames } from './instance'
import { FICUS_LAUNCHD_PREFIX } from '@ficus/shared/node'
import { parseJlist } from './pm2'
import type { Runner } from './runner'
import type { LocalSupervisor } from './types'

export interface SourceCaller {
  root: string
  label: string
  supervisor: LocalSupervisor
  uid: number
  bunPath: string
  pid: number
}

async function registeredPids(input: SourceCaller, runner: Runner) {
  const names = instanceNames(input.label)
  const pids = new Set<number>()
  if (input.supervisor === 'pm2') {
    // This is an ownership probe, not permission to install missing tooling.
    const result = await runner(['bunx', '--no-install', 'pm2', 'jlist'], { cwd: input.root, timeoutMs: 5000 })
    if (result.code !== 0) return pids
    for (const process of parseJlist(result.stdout, names)) {
      if (process.status === 'online' && process.cwd === input.root && Number.isInteger(process.pid) && process.pid > 1)
        pids.add(process.pid)
    }
    return pids
  }
  for (const name of [names.api, names.worker]) {
    const result = await runner(
      input.supervisor === 'launchd'
        ? ['launchctl', 'print', `gui/${input.uid}/${FICUS_LAUNCHD_PREFIX}.${name}`]
        : [
            'systemctl',
            '--user',
            'show',
            `${name}.service`,
            '--property=ActiveState,SubState,MainPID,WorkingDirectory',
            '--no-pager',
          ],
      { timeoutMs: 5000 }
    )
    if (result.code !== 0) continue
    if (input.supervisor === 'launchd') {
      const identity = parseLaunchdJobIdentity(result.stdout)
      if (
        identity.program !== input.bunPath ||
        identity.workingDirectory !== input.root ||
        !/^\s*state\s*=\s*running\s*$/m.test(result.stdout)
      )
        continue
      const pid = Number(/^\s*pid\s*=\s*(\d+)\s*$/m.exec(result.stdout)?.[1])
      if (Number.isInteger(pid) && pid > 1) pids.add(pid)
    } else {
      const props = Object.fromEntries(
        result.stdout
          .split(/\r?\n/)
          .map((row) => row.split(/=(.*)/s).slice(0, 2))
          .filter((pair) => pair.length === 2)
      )
      const pid = Number(props.MainPID)
      if (
        props.ActiveState === 'active' &&
        props.SubState === 'running' &&
        props.WorkingDirectory === input.root &&
        Number.isInteger(pid) &&
        pid > 1
      )
        pids.add(pid)
    }
  }
  return pids
}

/** A Settings-triggered build must descend from the actual registered serving pair, not just find its status JSON. */
export async function verifySettingsSourceCaller(input: SourceCaller, runner: Runner): Promise<boolean> {
  const pids = await registeredPids(input, runner)
  if (!pids.size) return false
  let pid = input.pid
  const visited = new Set<number>()
  for (let depth = 0; depth < 32 && Number.isInteger(pid) && pid > 1 && !visited.has(pid); depth++) {
    visited.add(pid)
    const result = await runner(['ps', '-p', String(pid), '-o', 'ppid=', '-o', 'uid='], { timeoutMs: 5000 })
    if (result.code !== 0) return false
    const match = /^(\d+)\s+(\d+)$/.exec(result.stdout.trim())
    if (!match || Number(match[2]) !== input.uid) return false
    if (pids.has(pid) && pid !== input.pid) return true
    pid = Number(match[1])
  }
  return false
}
