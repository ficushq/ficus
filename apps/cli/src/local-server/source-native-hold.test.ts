import { describe, expect, test } from 'bun:test'
import { holdRegisteredSystemdSourcePair } from './source-native-hold'
import type { SupervisorContext } from './supervisor'

const root = '/home/fixture/installed source'
const home = '/home/fixture'
function scenario(fault?: 'foreign' | 'still-running' | 'caller-in-worker' | 'no-hold') {
  const events: string[] = []
  const stopped = new Set<string>()
  const context: SupervisorContext = {
    root,
    home,
    label: 'case',
    supervisor: 'systemd-user',
    bunPath: '/bin/bun',
    pathEnv: '/usr/bin',
    platform: 'linux',
    arch: 'x64',
    uid: 1000,
    username: 'fixture',
    which: () => null,
    log: () => {},
    runner: async (cmd) => {
      const unit = cmd[3]!
      const api = unit === 'ficus-case-api.service'
      events.push(`${cmd[2]}:${api ? 'api' : 'worker'}`)
      if (cmd[2] === 'stop') {
        stopped.add(unit)
        return { code: 0, stdout: '', stderr: '' }
      }
      const active = !stopped.has(unit) || (fault === 'still-running' && !api)
      return {
        code: 0,
        stdout: [
          `FragmentPath=${home}/.config/systemd/user/${unit}`,
          `WorkingDirectory=${fault === 'foreign' && !api ? '/foreign' : root}`,
          'LoadState=loaded',
          `ActiveState=${active ? 'active' : 'inactive'}`,
          `SubState=${active ? 'running' : 'dead'}`,
          `MainPID=${active ? (api ? 301 : 302) : 0}`,
          'ControlPID=0',
          'KillMode=control-group',
          'SendSIGKILL=yes',
          `ControlGroup=${active ? `/user.slice/services/${unit}` : ''}`,
        ].join('\n'),
        stderr: '',
      }
    },
  }
  const readCgroups = async () =>
    fault === 'caller-in-worker'
      ? '0::/user.slice/services/ficus-case-worker.service/its-child\n'
      : '0::/user.slice/coordinator.service\n'
  const assertDurableHold = async () => {
    events.push('hold')
    if (fault === 'no-hold') throw new Error('no durable forward hold')
  }
  return { events, run: () => holdRegisteredSystemdSourcePair(context, assertDurableHold, readCgroups) }
}

describe('forward source systemd hold', () => {
  test('stops both owned units from outside their control groups and verifies they are inactive', async () => {
    const subject = scenario()
    await subject.run()
    expect(subject.events).toEqual([
      'hold',
      'show:api',
      'show:worker',
      'stop:api',
      'stop:worker',
      'show:api',
      'show:worker',
      'hold',
    ])
  })

  test('does not stop a foreign service, kill its own controller, or act without the durable hold', async () => {
    for (const fault of ['foreign', 'caller-in-worker', 'no-hold'] as const) {
      const subject = scenario(fault)
      await expect(subject.run()).rejects.toThrow()
      expect(subject.events.some((event) => event.startsWith('stop:'))).toBe(false)
    }
  })

  test('does not return control to the migrator when an old worker still runs', async () => {
    const subject = scenario('still-running')
    await expect(subject.run()).rejects.toThrow('source runtime is still active')
  })
})
