import { readFile } from 'node:fs/promises'
import { systemdUserNames } from './systemd-user'
import type { SupervisorContext } from './supervisor'

const properties =
  'LoadState,ActiveState,SubState,WorkingDirectory,FragmentPath,MainPID,ControlPID,ControlGroup,KillMode,SendSIGKILL'

function isQuiescent(state: Record<string, string>) {
  return (
    state.MainPID === '0' && state.ControlPID === '0' && state.ActiveState === 'inactive' && state.SubState === 'dead'
  )
}

async function registeredUnit(context: SupervisorContext, identity: ReturnType<typeof systemdUserNames>) {
  const result = await context.runner(
    ['systemctl', '--user', 'show', identity.unit, `--property=${properties}`, '--no-pager'],
    { timeoutMs: 5000 }
  )
  if (result.code !== 0) throw new Error('Could not verify the registered source user unit')
  const state = Object.fromEntries(
    result.stdout.split(/\r?\n/).flatMap((line) => {
      const eq = line.indexOf('=')
      return eq < 1 ? [] : [[line.slice(0, eq), line.slice(eq + 1)]]
    })
  )
  if (state.LoadState === 'not-found' && !state.FragmentPath && !state.ControlGroup && isQuiescent(state)) return state
  if (
    state.LoadState !== 'loaded' ||
    state.FragmentPath !== identity.path ||
    state.WorkingDirectory !== context.root ||
    state.KillMode !== 'control-group' ||
    state.SendSIGKILL !== 'yes' ||
    (!isQuiescent(state) && !state.ControlGroup?.startsWith('/'))
  )
    throw new Error('Could not verify ownership and stop behavior of the registered source user unit')
  return state
}

/** Stop the installed Linux pair only after Core has published a durable forward startup hold. */
export async function holdRegisteredSystemdSourcePair(
  context: SupervisorContext,
  assertDurableHold: () => Promise<void>,
  readCgroups: () => Promise<string> = () => readFile('/proc/self/cgroup', 'utf8')
) {
  if (context.platform !== 'linux' || context.supervisor !== 'systemd-user')
    throw new Error('The registered source runtime does not use systemd-user')
  await assertDurableHold()
  const units = (['api', 'worker'] as const).map((component) => systemdUserNames(context, component))
  const before = await Promise.all(units.map((unit) => registeredUnit(context, unit)))
  const cgroups = (await readCgroups()).split(/\r?\n/).flatMap((line) => {
    const match = /^(?:0::|\d+:name=systemd:)(\/.*)$/.exec(line)
    return match ? [match[1]!] : []
  })
  if (
    !cgroups.length ||
    before.some(
      ({ ControlGroup }) =>
        ControlGroup && cgroups.some((group) => group === ControlGroup || group.startsWith(`${ControlGroup}/`))
    )
  ) {
    throw new Error('The source controller must run outside both runtime control groups')
  }
  for (const [index, unit] of units.entries()) {
    if (before[index]?.LoadState === 'not-found') continue
    const result = await context.runner(['systemctl', '--user', 'stop', unit.unit], { timeoutMs: 35_000 })
    if (result.code !== 0) throw new Error('Could not stop the registered source runtime')
  }
  const after = await Promise.all(units.map((unit) => registeredUnit(context, unit)))
  if (!after.every(isQuiescent)) throw new Error('A registered source runtime is still active')
  // The caller must continue using the checked durable hold. Stopping units
  // alone cannot prevent somebody from starting them again.
  await assertDurableHold()
}
