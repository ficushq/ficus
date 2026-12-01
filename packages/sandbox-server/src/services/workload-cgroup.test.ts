import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeCgroupBackend } from '../test-fixtures/fake-cgroup'
import {
  LAUNCHER_LEAF_EMPTY_GRACE_MS,
  OOMD_KILL_COUNT_XATTR,
  OOMD_OMIT_XATTR,
  summarizeCommand,
  workloadKillMessage,
  WorkloadCgroups,
} from './workload-cgroup'

const UNIT = '/ficus.slice/ficus-box.slice/ficus-box-box_aaaaaaaaaaaa.slice/ficus-box-box_aaaaaaaaaaaa.service'
let root: string
let logs: string[]
const log = (message: string) => logs.push(message)

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ficus-cgroup-')))
  logs = []
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

async function setUp(options: Parameters<typeof fakeCgroupBackend>[2] = {}) {
  const backend = fakeCgroupBackend(root, `${UNIT}/supervisor`, options)
  const workloads = await WorkloadCgroups.initialize({ backend, platform: 'linux', log })
  return { backend, workloads: workloads!, unit: join(root, UNIT) }
}

describe('WorkloadCgroups.initialize', () => {
  it('enables memory and pids below the unit, omits the server from systemd-oomd and creates workload/', async () => {
    const { workloads, unit } = await setUp()
    expect(workloads).not.toBeNull()
    expect(readFileSync(join(unit, 'cgroup.subtree_control'), 'utf8')).toBe('+memory +pids')
    expect(readFileSync(join(unit, 'supervisor', `xattr.${OOMD_OMIT_XATTR}`), 'utf8')).toBe('1')
    expect(workloads.workloadDir).toBe(join(unit, 'workload'))
    expect(readFileSync(join(unit, 'workload', 'cgroup.subtree_control'), 'utf8')).toBe('+memory +pids')
    // The tmux server's leaf exists up front, already skipped by systemd-oomd.
    expect(readFileSync(join(unit, 'workload', 'tmux-server', `xattr.${OOMD_OMIT_XATTR}`), 'utf8')).toBe('1')
    expect(logs.at(-1)).toContain('Workload cgroups: on')
  })

  it('stays off when the server is not in a delegated supervisor subgroup (old unit, k8s, docker)', async () => {
    const backend = fakeCgroupBackend(root, UNIT)
    expect(await WorkloadCgroups.initialize({ backend, platform: 'linux', log })).toBeNull()
    expect(logs).toEqual(['Workload cgroups: off (the server unit is not delegated; commands share its cgroup)'])
    expect(existsSync(join(root, UNIT, 'workload'))).toBe(false)
  })

  it('does nothing off Linux', async () => {
    const backend = fakeCgroupBackend(root, `${UNIT}/supervisor`)
    expect(await WorkloadCgroups.initialize({ backend, platform: 'darwin', log })).toBeNull()
    expect(logs).toEqual([])
  })

  it('still separates workloads, loudly, when the omit mark cannot be set', async () => {
    const { workloads } = await setUp({ failSetXattr: true })
    expect(workloads).not.toBeNull()
    expect(logs.some((line) => line.includes('could not mark the server cgroup user.oomd_omit'))).toBe(true)
  })

  it('enables only the controllers the unit was delegated', async () => {
    const { unit } = await setUp({ controllers: 'cpu pids' })
    expect(readFileSync(join(unit, 'cgroup.subtree_control'), 'utf8')).toBe('+pids')
  })

  it('is fail-open when the cgroup tree cannot be written', async () => {
    const backend = fakeCgroupBackend(root, `${UNIT}/supervisor`)
    backend.mkdir = async () => {
      throw new Error('EACCES')
    }
    expect(await WorkloadCgroups.initialize({ backend, platform: 'linux', log })).toBeNull()
    expect(logs.at(-1)).toContain('workload cgroups unavailable')
  })
})

describe('WorkloadCgroups placement and kill reporting', () => {
  it('serves a current count only for launcher leaves, distinguishing unset from unreadable', async () => {
    const { workloads, backend } = await setUp()
    for (const name of ['app-1', 'monitor-2']) {
      const leaf = join(workloads.workloadDir, name)
      mkdirSync(leaf)
      expect(workloads.launcherOomdCount(name)).toBe(0)
      backend.setXattr(leaf, OOMD_KILL_COUNT_XATTR, '7\0')
      expect(workloads.launcherOomdCount(name)).toBe(7)
      backend.setXattr(leaf, OOMD_KILL_COUNT_XATTR, 'bad')
      expect(workloads.launcherOomdCount(name)).toBeUndefined()
    }
    expect(workloads.launcherOomdCount('app-1/../../supervisor')).toBeUndefined()
    backend.getXattr = () => {
      throw new Error('EACCES')
    }
    expect(workloads.launcherOomdCount('app-1')).toBeUndefined()
  })

  it('moves an invocation into its own leaf', async () => {
    const { workloads, unit } = await setUp()
    expect(await workloads.place(4242, 'abc-123', 'next dev --port 3000')).toBe(true)
    expect(readFileSync(join(unit, 'workload', 'inv-abc-123', 'cgroup.procs'), 'utf8')).toBe('4242')
  })

  it('refuses unsafe leaf names and pids without touching the tree', async () => {
    const { workloads, unit } = await setUp()
    expect(await workloads.place(4242, '../escape', 'x')).toBe(false)
    expect(await workloads.place(1, 'ok', 'x')).toBe(false)
    expect(existsSync(join(unit, 'workload', 'inv-ok'))).toBe(false)
  })

  it('reports an oomd kill of the invocation once, then never as a notice', async () => {
    const { workloads, unit } = await setUp()
    await workloads.place(4242, 'inv1', 'bun run build')
    writeFileSync(join(unit, 'workload', 'inv-inv1', `xattr.${OOMD_KILL_COUNT_XATTR}`), '1')
    const kills = await workloads.takeInvocationKills('inv1')
    expect(kills).toEqual({ oomd: 1, kernel: 0 })
    expect(workloadKillMessage(kills)).toStartWith(
      'Killed by systemd-oomd: this box was under sustained memory pressure'
    )
    expect(await workloads.takeInvocationKills('inv1')).toEqual({ oomd: 0, kernel: 0 })
    writeFileSync(join(unit, 'workload', 'inv-inv1', 'cgroup.events'), 'populated 1\nfrozen 0\n')
    expect(await workloads.takeNotices('agent-a')).toEqual([])
  })

  it('names a kernel OOM kill (the box reached MemoryMax) from memory.events', async () => {
    const { workloads, unit } = await setUp()
    await workloads.place(4242, 'inv2', 'make -j64')
    writeFileSync(join(unit, 'workload', 'inv-inv2', 'memory.events'), 'low 0\nhigh 9\nmax 3\noom 1\noom_kill 2\n')
    const kills = await workloads.takeInvocationKills('inv2')
    expect(kills).toEqual({ oomd: 0, kernel: 2 })
    expect(workloadKillMessage(kills)).toBe(
      'Killed by the kernel OOM killer: this box reached its memory limit and 2 processes of this command were ' +
        'stopped. Run it again with less memory, and stop dev servers and test databases you no longer need.'
    )
  })

  it('announces a later kill of a finished command (a background dev server) once, to its owner only', async () => {
    const { workloads, unit } = await setUp()
    await workloads.place(4242, 'bg', 'nohup next dev --port 34562 > dev.log 2>&1 &', 'agent-a')
    expect(await workloads.takeInvocationKills('bg')).toEqual({ oomd: 0, kernel: 0 })
    const leaf = join(unit, 'workload', 'inv-bg')
    writeFileSync(join(leaf, 'cgroup.events'), 'populated 1\n')
    expect(await workloads.takeNotices('agent-a')).toEqual([])
    writeFileSync(join(leaf, `xattr.${OOMD_KILL_COUNT_XATTR}`), '1')
    writeFileSync(join(leaf, 'cgroup.events'), 'populated 0\n')
    // Another agent sharing the squad box, and Core's own unowned commands, hear nothing.
    expect(await workloads.takeNotices('agent-b')).toEqual([])
    expect(await workloads.takeNotices()).toEqual([])
    expect(existsSync(leaf)).toBe(false)
    expect(await workloads.takeNotices('agent-a')).toEqual([
      '[ficus] systemd-oomd killed the processes started by an earlier command of yours in this box ' +
        '(`nohup next dev --port 34562 > dev.log 2>&1 &`) because the box was under sustained memory pressure. ' +
        'Restart it only if you still need it.',
    ])
    expect(await workloads.takeNotices('agent-a')).toEqual([])
  })

  it('never announces a kill of a command that had no owner', async () => {
    const { workloads, unit } = await setUp()
    await workloads.place(4242, 'core', 'tail -F app.log')
    await workloads.takeInvocationKills('core')
    writeFileSync(join(unit, 'workload', 'inv-core', `xattr.${OOMD_KILL_COUNT_XATTR}`), '1')
    expect(await workloads.takeNotices()).toEqual([])
    expect(await workloads.takeNotices('agent-a')).toEqual([])
  })

  it('removes empty app and monitor leaves only after their launchers had time to read them, never the tmux server leaf', async () => {
    let now = 1_000_000
    const backend = fakeCgroupBackend(root, `${UNIT}/supervisor`)
    const workloads = (await WorkloadCgroups.initialize({ backend, platform: 'linux', log, now: () => now }))!
    const unit = join(root, UNIT)
    for (const name of ['app-1', 'monitor-2']) {
      mkdirSync(join(unit, 'workload', name))
      writeFileSync(join(unit, 'workload', name, 'cgroup.events'), 'populated 0\n')
    }
    mkdirSync(join(unit, 'workload', 'app-busy'))
    writeFileSync(join(unit, 'workload', 'app-busy', 'cgroup.events'), 'populated 1\n')
    writeFileSync(join(unit, 'workload', 'tmux-server', 'cgroup.events'), 'populated 0\n')
    // Just emptied: the launcher is about to read why its command ended.
    await workloads.takeNotices('agent-a')
    now += LAUNCHER_LEAF_EMPTY_GRACE_MS - 1
    await workloads.takeNotices('agent-a')
    expect(existsSync(join(unit, 'workload', 'app-1'))).toBe(true)
    expect(existsSync(join(unit, 'workload', 'monitor-2'))).toBe(true)
    // Still empty a minute later: its launcher is gone.
    now += 1
    await workloads.takeNotices('agent-a')
    expect(existsSync(join(unit, 'workload', 'app-1'))).toBe(false)
    expect(existsSync(join(unit, 'workload', 'monitor-2'))).toBe(false)
    expect(existsSync(join(unit, 'workload', 'app-busy'))).toBe(true)
    expect(existsSync(join(unit, 'workload', 'tmux-server'))).toBe(true)
  })

  it('restarts the wait when a launcher leaf fills again', async () => {
    let now = 1_000_000
    const backend = fakeCgroupBackend(root, `${UNIT}/supervisor`)
    const workloads = (await WorkloadCgroups.initialize({ backend, platform: 'linux', log, now: () => now }))!
    const leaf = join(root, UNIT, 'workload', 'app-1')
    mkdirSync(leaf)
    writeFileSync(join(leaf, 'cgroup.events'), 'populated 0\n')
    await workloads.takeNotices()
    writeFileSync(join(leaf, 'cgroup.events'), 'populated 1\n')
    now += LAUNCHER_LEAF_EMPTY_GRACE_MS
    await workloads.takeNotices()
    writeFileSync(join(leaf, 'cgroup.events'), 'populated 0\n')
    now += 1
    await workloads.takeNotices()
    expect(existsSync(leaf)).toBe(true)
  })

  it('leaves a running attached invocation to report its own kill', async () => {
    const { workloads, unit } = await setUp()
    await workloads.place(4242, 'live', 'next build')
    writeFileSync(join(unit, 'workload', 'inv-live', `xattr.${OOMD_KILL_COUNT_XATTR}`), '1')
    expect(await workloads.takeNotices('agent-a')).toEqual([])
    expect((await workloads.takeInvocationKills('live')).oomd).toBe(1)
  })

  it('counts processes across workload leaves (tmux and apps included) for the idle-exit census', async () => {
    const { workloads, unit } = await setUp()
    await workloads.place(10, 'a', 'x')
    await workloads.place(11, 'b', 'y')
    writeFileSync(join(unit, 'workload', 'inv-a', 'cgroup.procs'), '10\n12\n')
    writeFileSync(join(unit, 'workload', 'tmux-server', 'cgroup.procs'), '20\n')
    mkdirSync(join(unit, 'workload', 'app-x'))
    writeFileSync(join(unit, 'workload', 'app-x', 'cgroup.procs'), '30\n')
    expect(await workloads.countProcesses()).toBe(5)
  })
})

describe('summarizeCommand', () => {
  it('keeps one bounded line', () => {
    expect(summarizeCommand('  cd app &&\n  next dev  ')).toBe('cd app &&')
    expect(summarizeCommand('a'.repeat(300))).toHaveLength(120)
  })
})
