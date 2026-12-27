import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import type { NixStoreStatus } from '@ficus/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { db } from '../../db'
import { storageHomeResults, storageScanItems, storageScanPasses, storageUsageSamples } from '../../db/schema'
import type { Machine } from '../machines/queries'
import type { SshRunner } from '../machines/ssh'
import { SshTimeoutError } from '../machines/ssh'
import { TOTAL_COMMAND } from './chunk'
import { assembleHome, databaseNow, MAX_ITEMS_PER_PASS, RETAIN_PASSES, scanMachine, type ScanContext } from './scanner'
import { fakeRemote, fixtureTree } from './scan.test-helper'
import { buildStorageSnapshot } from './view'

const machine = { id: crypto.randomUUID(), name: 'Scan test host', status: 'ready' } as Machine
const homesOf = (dirs: Map<string, number>) => [...dirs.keys()].filter((path) => path.split('/').length === 3)
const owners = (homes: string[]) =>
  homes.map((home) => ({ home, squadId: 'squad', squadName: 'Product', label: home.slice(6) }))

async function cleanup() {
  await db.delete(storageScanPasses).where(eq(storageScanPasses.machineId, machine.id))
  await db.delete(storageHomeResults).where(eq(storageHomeResults.machineId, machine.id))
  await db.delete(storageUsageSamples).where(eq(storageUsageSamples.machineId, machine.id))
}
beforeEach(cleanup)
afterEach(cleanup)

function context(runner: SshRunner, overrides: Partial<ScanContext> = {}): ScanContext {
  return {
    runner,
    deadline: Date.now() + 60_000,
    intervalMs: 3_600_000,
    requestedAt: null,
    holdsLease: async () => true,
    sleep: async () => {},
    ...overrides,
  }
}

/** Let the rest a previous run stored on the pass elapse (as time passing would). */
const rested = () => db.update(storageScanPasses).set({ resumeAt: null })
const passes = () =>
  db
    .select()
    .from(storageScanPasses)
    .where(eq(storageScanPasses.machineId, machine.id))
    .orderBy(storageScanPasses.generation)
const results = async () =>
  new Map(
    (await db.select().from(storageHomeResults).where(eq(storageHomeResults.machineId, machine.id))).map((row) => [
      row.home,
      row,
    ])
  )
async function items() {
  const ids = (await passes()).map((pass) => pass.id)
  // Ordered so assertions on several items do not depend on Postgres's arbitrary row order.
  return ids.length
    ? db
        .select()
        .from(storageScanItems)
        .where(inArray(storageScanItems.passId, ids))
        .orderBy(storageScanItems.home, storageScanItems.path)
    : []
}

describe('incremental storage scanner', () => {
  test('a tree larger than one chunk completes across multiple chunks with exact totals', async () => {
    const dirs = fixtureTree(20, 3)
    const remote = fakeRemote(dirs, { budget: 40 })
    await scanMachine({ machine, homes: homesOf(dirs) }, context(remote.runner))
    expect(remote.calls.length).toBeGreaterThan(3)
    // Paths cut off behind others in a batch were retried alone and finished without splitting.
    expect(remote.calls.some((call) => call.kind === 'measure' && call.paths.length === 1)).toBe(true)
    expect(remote.calls.some((call) => call.kind === 'list')).toBe(false)
    const [pass] = await passes()
    expect(pass).toMatchObject({ generation: 1, status: 'completed', homes: 20, usedBytes: 1000, totalBytes: 2000 })
    const saved = await results()
    for (const home of homesOf(dirs)) {
      expect(saved.get(home)).toMatchObject({ bytes: remote.total(home), status: 'available', generation: 1 })
      expect(saved.get(home)!.folder.children).toHaveLength(3)
    }
    // The queue is removed once results are materialized.
    expect(await items()).toHaveLength(0)
    // Paths travel only on stdin.
    for (const call of remote.calls) for (const path of call.paths) expect(call.command).not.toContain(path)
  })

  test('a chunk timeout retries alone, then splits into subdirectories, and still totals exactly', async () => {
    const dirs = fixtureTree(3, 6)
    // Budget below one home (1 + 6 + 36 directories): homes must be split.
    const remote = fakeRemote(dirs, { budget: 20 })
    await scanMachine({ machine, homes: homesOf(dirs) }, context(remote.runner))
    expect(remote.calls.some((call) => call.kind === 'list')).toBe(true)
    // The first home timed out with the full budget and was split; later homes were retried alone first.
    expect(remote.calls.filter((call) => call.kind === 'measure' && call.paths.length === 1).length).toBeGreaterThan(0)
    const saved = await results()
    for (const home of homesOf(dirs)) {
      expect(saved.get(home)).toMatchObject({ bytes: remote.total(home), status: 'available' })
      const child = saved.get(home)!.folder.children.find((folder) => folder.name === 'd0')!
      expect(child.bytes).toBe(remote.total(`${home}/d0`))
      expect(child.children).toHaveLength(6)
    }
    expect((await passes())[0]!.status).toBe('completed')
  })

  test('a directory that cannot be measured even after splitting fails alone and the pass terminates', async () => {
    const dirs = fixtureTree(2, 4)
    const flat = '/home/box_000000000000/d1/e1'
    // Too large for any chunk, with nothing below it to split into; listing it hangs the connection.
    const remote = fakeRemote(dirs, { budget: 6, cost: new Map([[flat, 1000]]) })
    const runner: SshRunner = {
      run: async (target, command, opts) => {
        if (command.includes('find') && String(opts?.stdin ?? '').includes(`${flat}\0`)) {
          remote.calls.push({ kind: 'list', paths: [flat], command })
          throw new SshTimeoutError('slow')
        }
        return remote.runner.run(target, command, opts)
      },
    }
    await scanMachine({ machine, homes: homesOf(dirs) }, context(runner))
    expect(remote.calls.length).toBeLessThan(50)
    // First in its batch (so it had the full time limit), then listed once: no step repeated.
    const flatCalls = remote.calls.filter((call) => call.paths.includes(flat))
    expect(flatCalls.map((call) => [call.kind, call.paths[0] === flat])).toEqual([
      ['measure', true],
      ['list', true],
    ])
    expect((await passes())[0]!.status).toBe('completed')
    const saved = await results()
    const broken = saved.get('/home/box_000000000000')!
    expect(broken.status).toBe('partial')
    expect(broken.errors).toEqual(['scan_timeout'])
    // Everything measurable is still counted; the unmeasured folder is shown, not zero.
    expect(broken.bytes).toBe(remote.total('/home/box_000000000000') - dirs.get(flat)!)
    const d1 = broken.folder.children.find((folder) => folder.name === 'd1')!
    expect(d1.status).toBe('partial')
    expect(d1.children.find((folder) => folder.name === 'e1')).toMatchObject({ bytes: null, status: 'unavailable' })
    expect(saved.get('/home/box_000000000001')).toMatchObject({ status: 'available' })
  })

  test('a hung or killed command advances its path instead of retrying it forever', async () => {
    const dirs = fixtureTree(2, 2)
    const stuck = '/home/box_000000000001/d0'
    const remote = fakeRemote(dirs, { budget: 100, cost: new Map([[stuck, 1000]]) })
    let killed = 0
    const runner: SshRunner = {
      run: async (target, command, opts) => {
        if (String(opts?.stdin ?? '').startsWith(`${stuck}\0`)) {
          remote.calls.push({ kind: command.includes('find') ? 'list' : 'measure', paths: [stuck], command })
          killed++
          return { exitCode: killed === 1 ? 137 : 125, stdout: 'Used 1B-blocks\n1000 2000\n\0', stderr: '' }
        }
        // Let the home itself time out so the stuck subdirectory is measured on its own.
        if (String(opts?.stdin ?? '') === '/home/box_000000000001\0' && command.includes('du '))
          return { exitCode: 124, stdout: 'Used 1B-blocks\n1000 2000\n\0', stderr: '' }
        return remote.runner.run(target, command, opts)
      },
    }
    await scanMachine({ machine, homes: homesOf(dirs) }, context(runner))
    expect(killed).toBeGreaterThanOrEqual(1)
    expect(killed).toBeLessThanOrEqual(3)
    expect((await passes())[0]!.status).toBe('completed')
    expect((await results()).get('/home/box_000000000001')).toMatchObject({
      status: 'partial',
      errors: ['scan_timeout'],
    })
  })

  test('a restart mid-pass resumes from the saved queue without re-measuring finished homes', async () => {
    const dirs = fixtureTree(12, 2)
    const homes = homesOf(dirs)
    const first = fakeRemote(dirs, { budget: 14 })
    const ctx = context(first.runner)
    const interrupted: SshRunner = {
      run: async (...args) => {
        // The process "dies" after two chunks: no further chunk starts.
        if (first.calls.length === 1) ctx.deadline = 0
        return first.runner.run(...args)
      },
    }
    await scanMachine(
      { machine, homes },
      {
        ...ctx,
        runner: interrupted,
        get deadline() {
          return ctx.deadline
        },
      }
    )
    const done = new Set([...(await results()).keys()])
    expect(done.size).toBeGreaterThan(0)
    expect(done.size).toBeLessThan(homes.length)
    expect((await passes())[0]!.status).toBe('running')

    const second = fakeRemote(dirs, { budget: 14 })
    await rested()
    await scanMachine({ machine, homes }, context(second.runner))
    const remeasured = second.calls.flatMap((call) => call.paths).filter((path) => done.has(path))
    expect(remeasured).toEqual([])
    const all = await passes()
    expect(all).toHaveLength(1)
    expect(all[0]!.status).toBe('completed')
    expect((await results()).size).toBe(homes.length)
  })

  test('a machine outage keeps the queue, backs off, and resumes when it is back', async () => {
    const dirs = fixtureTree(6, 2)
    const homes = homesOf(dirs)
    const remote = fakeRemote(dirs, { budget: 10 })
    remote.fail(() => ({ exitCode: 255, stdout: '', stderr: 'ssh: connect to host: Connection refused' }))
    await scanMachine({ machine, homes }, context(remote.runner))
    let [pass] = await passes()
    expect(pass).toMatchObject({ status: 'running', lastError: 'ssh_failed' })
    expect((await items()).every((item) => item.state === 'pending')).toBe(true)

    remote.fail(null)
    const calls = remote.calls.length
    await scanMachine({ machine, homes }, context(remote.runner))
    expect(remote.calls.length).toBe(calls) // Backing off.

    await db.update(storageScanPasses).set({ lastErrorAt: sql`now() - interval '10 minutes'`, resumeAt: null })
    await scanMachine({ machine, homes }, context(remote.runner))
    ;[pass] = await passes()
    expect(pass).toMatchObject({ status: 'completed', lastError: null })
    expect((await results()).size).toBe(homes.length)
    const snapshot = await buildStorageSnapshot([{ machine, owners: owners(homes) }])
    expect(JSON.stringify(snapshot)).not.toContain('Connection refused')
  })

  test('while a pass runs the view keeps last-known totals with freshness and progress', async () => {
    const dirs = fixtureTree(8, 2)
    const homes = homesOf(dirs)
    await scanMachine({ machine, homes }, context(fakeRemote(dirs, { budget: 100 }).runner))
    const second = fakeRemote(dirs, { budget: 14 })
    const ctx = context(second.runner, { requestedAt: await databaseNow() })
    const stopping: SshRunner = {
      run: async (...args) => {
        ctx.deadline = 0
        return second.runner.run(...args)
      },
    }
    await scanMachine(
      { machine, homes },
      {
        ...ctx,
        runner: stopping,
        get deadline() {
          return ctx.deadline
        },
      }
    )

    const snapshot = await buildStorageSnapshot([{ machine, owners: owners(homes) }])
    const view = snapshot.machines[0]!
    expect(snapshot.scanning).toBe(true)
    expect(view.scan).toMatchObject({ state: 'running', generation: 2, totalHomes: 8 })
    expect(view.scan!.measuredHomes).toBeGreaterThan(0)
    expect(view.scan!.measuredHomes).toBeLessThan(8)
    const folders = view.squads[0]!.folders
    expect(folders).toHaveLength(8)
    expect(folders.every((folder) => folder.bytes !== null && folder.measuredAt)).toBe(true)
    const fresh = folders.filter((folder) => folder.freshness === 'current').length
    expect(fresh).toBe(view.scan!.measuredHomes)
    expect(folders.filter((folder) => folder.freshness === 'previous')).toHaveLength(8 - fresh)
    expect(view.status).toBe('available')
    expect(view.unattributedBytes).toBe(Math.max(0, 1000 - folders.reduce((sum, folder) => sum + folder.bytes!, 0)))
  })

  test('growth is computed per home, squad and host between passes', async () => {
    const dirs = fixtureTree(2, 2)
    const homes = homesOf(dirs)
    await scanMachine({ machine, homes }, context(fakeRemote(dirs, { budget: 100, used: 1000 }).runner))
    // Age the first pass's samples by a day.
    await db
      .update(storageUsageSamples)
      .set({ measuredAt: sql`${storageUsageSamples.measuredAt} - interval '25 hours'` })
      .where(eq(storageUsageSamples.machineId, machine.id))
    const grown = new Map(dirs)
    grown.set('/home/box_000000000000/d0/e0', dirs.get('/home/box_000000000000/d0/e0')! + 12 * 1024 ** 3)
    await scanMachine(
      { machine, homes },
      context(fakeRemote(grown, { budget: 100, used: 5000 }).runner, { requestedAt: await databaseNow() })
    )
    const view = (await buildStorageSnapshot([{ machine, owners: owners(homes) }])).machines[0]!
    const home = view.squads[0]!.folders.find((folder) => folder.path === '/home/box_000000000000')!
    expect(home.growth?.bytes).toBe(12 * 1024 ** 3)
    expect(Date.now() - Date.parse(home.growth!.since)).toBeGreaterThan(24 * 3_600_000)
    expect(view.squads[0]!.growth?.bytes).toBe(12 * 1024 ** 3)
    expect(view.diskGrowth?.bytes).toBe(4000)
  })

  test('the Nix store status is reported per machine and survives a pass that could not read it', async () => {
    const dirs = fixtureTree(1, 1)
    const target = [{ machine, owners: owners(homesOf(dirs)) }]
    const nixStatus = JSON.stringify({
      version: 1,
      result: 'dry-run',
      checkedAt: 1798329600,
      storeBytes: 46,
      storePaths: 2,
      unusedBytes: 9,
      unusedPaths: 1,
      readyBytes: 0,
      lastCleanupAt: null,
      archives: 3,
      archiveBytes: 7,
    })
    const scan = async (options: { nixStatus?: string }) =>
      scanMachine(
        { machine, homes: homesOf(dirs) },
        context(fakeRemote(dirs, { budget: 100, ...options }).runner, { requestedAt: await databaseNow() })
      )
    await scan({})
    expect((await buildStorageSnapshot(target)).machines[0]).not.toHaveProperty('nixStore')
    await rested()
    await scan({ nixStatus })
    const reported: NixStoreStatus = {
      mode: 'dry-run',
      incomplete: [],
      incompleteCount: 0,
      largestUnused: [],
      mentionsComplete: false,
      result: 'dry-run',
      checkedAt: '2026-12-27T00:00:00.000Z',
      bytes: 46,
      paths: 2,
      unusedBytes: 9,
      unusedPaths: 1,
      readyBytes: 0,
      lastCleanup: null,
      boxArchives: { count: 3, bytes: 7 },
    }
    expect((await buildStorageSnapshot(target)).machines[0]!.nixStore).toEqual(reported)
    await rested()
    await scan({})
    expect(await passes()).toHaveLength(3)
    expect((await buildStorageSnapshot(target)).machines[0]!.nixStore).toEqual(reported)
  })

  test('hostile directory names are queued, measured and displayed as data', async () => {
    const home = '/home/box_aaaaaaaaaaaa'
    const names = ['$(reboot)', 'a\'b"c', 'line\nbreak', 'tab\there', '--max-depth=9']
    const dirs = new Map<string, number>([[home, 4096]])
    for (const name of names) {
      dirs.set(`${home}/${name}`, 4096)
      for (let i = 0; i < 4; i++) dirs.set(`${home}/${name}/x${i}`, 8192)
    }
    const remote = fakeRemote(dirs, { budget: 8 })
    await scanMachine({ machine, homes: [home] }, context(remote.runner))
    const saved = (await results()).get(home)!
    expect(saved.bytes).toBe(remote.total(home))
    expect(saved.folder.children.map((folder) => folder.name).sort()).toEqual([...names].sort())
    for (const call of remote.calls) for (const name of names) expect(call.command).not.toContain(name)
  })

  test('old passes, queues and history are pruned', async () => {
    const dirs = fixtureTree(2, 1)
    const homes = homesOf(dirs)
    await db.insert(storageUsageSamples).values({
      machineId: machine.id,
      subject: 'host',
      bytes: 1,
      measuredAt: new Date(Date.now() - 9 * 86_400_000),
    })
    for (let i = 0; i < RETAIN_PASSES + 3; i++)
      await scanMachine(
        { machine, homes },
        context(fakeRemote(dirs, { budget: 100 }).runner, { requestedAt: await databaseNow() })
      )
    const all = await passes()
    expect(all.length).toBeLessThanOrEqual(RETAIN_PASSES)
    expect(all.at(-1)!.generation).toBe(RETAIN_PASSES + 3)
    expect(await items()).toHaveLength(0)
    const samples = await db.select().from(storageUsageSamples).where(eq(storageUsageSamples.machineId, machine.id))
    expect(samples.every((sample) => Date.now() - sample.measuredAt.getTime() < 8 * 86_400_000)).toBe(true)
    expect((await results()).size).toBe(2)
    expect(MAX_ITEMS_PER_PASS).toBeLessThanOrEqual(20_000)
  })

  test('a worker that lost the scan lease writes nothing', async () => {
    const dirs = fixtureTree(2, 1)
    await scanMachine(
      { machine, homes: homesOf(dirs) },
      context(fakeRemote(dirs, { budget: 100 }).runner, { holdsLease: async () => false })
    )
    expect(await results()).toEqual(new Map())
    expect((await items()).every((item) => item.state === 'pending')).toBe(true)
  })
})

describe('clocks that differ', () => {
  const HOUR = 3_600_000
  const dirs = fixtureTree(1, 1)
  const homes = homesOf(dirs)
  afterEach(() => {
    setSystemTime()
  })

  /** One run. It ends after a few chunks, so a scan that repeats fails the test instead of running to the deadline. */
  async function run(overrides: Partial<ScanContext> = {}) {
    const remote = fakeRemote(dirs, { budget: 100 })
    const ctx = context(remote.runner, overrides)
    await scanMachine(
      { machine, homes },
      {
        ...ctx,
        get deadline() {
          return remote.calls.length < 5 ? ctx.deadline : 0
        },
      }
    )
    return remote.calls.length
  }
  const agePass = (values: Partial<Record<'startedAt' | 'resumeAt' | 'lastErrorAt', string>>) =>
    db
      .update(storageScanPasses)
      .set(
        Object.fromEntries(Object.entries(values).map(([column, offset]) => [column, sql`now() + ${offset}::interval`]))
      )
      .where(eq(storageScanPasses.machineId, machine.id))

  // The offset between the request's time and the database's: positive when the database is behind.
  for (const [name, offset] of [
    ['behind', HOUR],
    ['ahead of', -HOUR],
  ] as const)
    test(`one request starts one pass when the database clock is ${name} the request`, async () => {
      const requestedAt = new Date((await databaseNow()).getTime() + offset)
      for (let i = 0; i < 3; i++) await run({ intervalMs: 0, requestedAt })
      expect(await passes()).toMatchObject([{ generation: 1, status: 'completed' }])
      // A later request is still answered, once.
      const next = new Date((await passes())[0]!.startedAt.getTime() + 60_000)
      for (let i = 0; i < 3; i++) await run({ intervalMs: 0, requestedAt: next })
      expect(await passes()).toMatchObject([{ generation: 1 }, { generation: 2, status: 'completed' }])
    })

  for (const [name, offset] of [
    ['behind', 3 * HOUR],
    ['ahead of', -3 * HOUR],
  ] as const) {
    test(`scheduled passes keep their interval when the database clock is ${name} the process`, async () => {
      setSystemTime(new Date(Date.now() + offset))
      for (let i = 0; i < 3; i++) await run({ intervalMs: HOUR })
      expect(await passes()).toHaveLength(1)
      await agePass({ startedAt: '-61 minutes', resumeAt: '-1 second' })
      for (let i = 0; i < 3; i++) await run({ intervalMs: HOUR })
      expect(await passes()).toHaveLength(2)
    })

    test(`rest and back-off last as long when the database clock is ${name} the process`, async () => {
      await run()
      setSystemTime(new Date(Date.now() + offset))
      await db.update(storageScanPasses).set({ status: 'running' }).where(eq(storageScanPasses.machineId, machine.id))
      await agePass({ resumeAt: '1 minute' })
      expect(await run()).toBe(0)
      await db
        .update(storageScanPasses)
        .set({ lastError: 'ssh_failed' })
        .where(eq(storageScanPasses.machineId, machine.id))
      await agePass({ resumeAt: '-1 second', lastErrorAt: '-1 minute' })
      expect(await run()).toBe(0)
      await agePass({ lastErrorAt: '-3 minutes' })
      expect(await run()).toBe(1)
    })

    test(`measurements are stamped by the database when its clock is ${name} the process`, async () => {
      const before = await databaseNow()
      setSystemTime(new Date(Date.now() + offset))
      await run()
      const after = await databaseNow()
      const [pass] = await passes()
      const samples = await db.select().from(storageUsageSamples).where(eq(storageUsageSamples.machineId, machine.id))
      expect(samples).toHaveLength(2)
      const stamps = [
        pass!.startedAt,
        pass!.diskMeasuredAt!,
        pass!.completedAt!,
        (await results()).get(homes[0]!)!.measuredAt,
        ...samples.map((sample) => sample.measuredAt),
      ]
      for (const stamp of stamps) {
        expect(stamp.getTime()).toBeGreaterThanOrEqual(before.getTime())
        expect(stamp.getTime()).toBeLessThanOrEqual(after.getTime())
      }
    })
  }
})

describe('exact home totals', () => {
  const split = '/home/box_000000000000'
  const small = '/home/box_00000000000a'
  // One home too large for one chunk (1 + 6 + 36 directories of 4 KiB against a budget of 20), one tiny.
  const tree = () => fixtureTree(1, 6).set(small, 8192)
  // Hard links shared by its subdirectories: one du of the whole home counts them once.
  const EXACT = 30 * 4096
  const samples = (subject: string) =>
    db
      .select()
      .from(storageUsageSamples)
      .where(and(eq(storageUsageSamples.machineId, machine.id), eq(storageUsageSamples.subject, subject)))
  const view = async (homes: string[]) =>
    (await buildStorageSnapshot([{ machine, owners: owners(homes) }])).machines[0]!

  test('a split home stores one total-only du as its exact total; its folders can add up to more', async () => {
    const dirs = tree()
    const homes = homesOf(dirs)
    const remote = fakeRemote(dirs, { budget: 20, totals: new Map([[split, EXACT]]) })
    await scanMachine({ machine, homes }, context(remote.runner))
    const totals = remote.calls.filter((call) => call.kind === 'total')
    // The unsplit home was already measured by a single du.
    expect(totals.map((call) => call.paths)).toEqual([[split]])
    expect(totals[0]!.command).toBe(TOTAL_COMMAND)
    // The total runs only once the breakdown has no tree work left.
    const kinds = remote.calls.filter((call) => call.paths.length).map((call) => call.kind)
    expect(kinds.lastIndexOf('measure')).toBeLessThan(kinds.indexOf('total'))
    expect((await passes())[0]!.status).toBe('completed')

    const saved = await results()
    expect(saved.get(split)).toMatchObject({ bytes: EXACT, totalExact: true, status: 'available', errors: [] })
    const folder = saved.get(split)!.folder
    expect(folder.bytes).toBe(EXACT)
    const folderSum = folder.children.reduce((sum, child) => sum + child.bytes!, 0)
    expect(folderSum).toBe(remote.total(split) - dirs.get(split)!)
    expect(folderSum).toBeGreaterThan(EXACT)
    expect(saved.get(small)).toMatchObject({ bytes: 8192, totalExact: true, status: 'available' })
    expect((await samples(split)).map((sample) => sample.bytes)).toEqual([EXACT])

    const machineView = await view(homes)
    const squad = machineView.squads[0]!
    expect(squad.totalExact).toBe(true)
    expect(squad.bytes).toBe(EXACT + 8192)
    expect(squad.folders.find((item) => item.path === split)).toMatchObject({ bytes: EXACT, totalExact: true })
  })

  test('a total that cannot finish falls back to the folder sum, marked approximate, without a growth sample', async () => {
    const dirs = tree()
    const homes = homesOf(dirs)
    const remote = fakeRemote(dirs, { budget: 20, totalBudget: 10, totals: new Map([[split, EXACT]]) })
    await scanMachine({ machine, homes }, context(remote.runner))
    // Tried once with the full time limit, not retried.
    expect(remote.calls.filter((call) => call.kind === 'total').map((call) => call.paths)).toEqual([[split]])
    expect((await passes())[0]!.status).toBe('completed')

    const saved = await results()
    // The breakdown itself is complete: approximate, not partial.
    expect(saved.get(split)).toMatchObject({
      bytes: remote.total(split),
      totalExact: false,
      status: 'available',
      errors: [],
    })
    expect(saved.get(small)).toMatchObject({ totalExact: true })
    expect(await samples(split)).toHaveLength(0)
    expect(await samples(small)).toHaveLength(1)

    const machineView = await view(homes)
    expect(machineView.diagnostics!.reasons).not.toContain('scan_timeout')
    const squad = machineView.squads[0]!
    expect(squad.totalExact).toBe(false)
    expect(squad.folders.find((item) => item.path === split)).toMatchObject({ totalExact: false })
    expect(squad.folders.find((item) => item.path === small)).toMatchObject({ totalExact: true })
  })

  test('the rest after a chunk is stored, so an immediate next run waits it out', async () => {
    const dirs = tree()
    const homes = homesOf(dirs)
    const first = fakeRemote(dirs, { budget: 20, totals: new Map([[split, EXACT]]) })
    const ctx = context(first.runner)
    const once: SshRunner = {
      run: async (...args) => {
        ctx.deadline = 0 // One chunk, then this tick ends.
        return first.runner.run(...args)
      },
    }
    await scanMachine(
      { machine, homes },
      {
        ...ctx,
        runner: once,
        get deadline() {
          return ctx.deadline
        },
      }
    )
    expect(first.calls).toHaveLength(1)
    const [pass] = await passes()
    expect(pass!.resumeAt!.getTime()).toBeGreaterThan((await databaseNow()).getTime())

    const second = fakeRemote(dirs, { budget: 20, totals: new Map([[split, EXACT]]) })
    await scanMachine({ machine, homes }, context(second.runner))
    expect(second.calls).toEqual([]) // Still resting.

    await rested()
    await scanMachine({ machine, homes }, context(second.runner))
    expect(second.calls.length).toBeGreaterThan(0)
    expect((await passes())[0]!.status).toBe('completed')
  })

  test('a total that cannot connect stays queued, backs off, then becomes exact', async () => {
    const dirs = tree()
    const homes = homesOf(dirs)
    const remote = fakeRemote(dirs, { budget: 20, totals: new Map([[split, EXACT]]) })
    let offline = true
    const flaky: SshRunner = {
      run: async (machineArg, command, opts) =>
        offline && command === TOTAL_COMMAND
          ? { exitCode: 255, stdout: '', stderr: 'ssh: connect to host: Connection refused' }
          : remote.runner.run(machineArg, command, opts),
    }
    await scanMachine({ machine, homes }, context(flaky))
    expect((await passes())[0]).toMatchObject({ status: 'running', lastError: 'ssh_failed' })
    expect((await items()).filter((item) => item.kind === 'total')).toMatchObject([{ home: split, state: 'pending' }])
    expect((await results()).has(split)).toBe(false)

    offline = false
    const before = remote.calls.length
    await scanMachine({ machine, homes }, context(flaky))
    expect(remote.calls.length).toBe(before) // Backing off.

    await db.update(storageScanPasses).set({ lastErrorAt: sql`now() - interval '10 minutes'`, resumeAt: null })
    await scanMachine({ machine, homes }, context(flaky))
    expect((await passes())[0]!.status).toBe('completed')
    expect((await results()).get(split)).toMatchObject({ bytes: EXACT, totalExact: true })
  })

  test('a restart mid-pass keeps a finished total and does not measure it again', async () => {
    // Two split homes: their totals run last, one after the other.
    const dirs = fixtureTree(2, 6)
    const homes = homesOf(dirs)
    const other = homes.find((home) => home !== split)!
    const first = fakeRemote(dirs, { budget: 20, totals: new Map([[split, EXACT]]) })
    const ctx = context(first.runner)
    const interrupted: SshRunner = {
      run: async (...args) => {
        const result = await first.runner.run(...args)
        // The breakdown finishes, then the first total: then the process "dies".
        if (first.calls.at(-1)?.kind === 'total') ctx.deadline = 0
        return result
      },
    }
    await scanMachine(
      { machine, homes },
      {
        ...ctx,
        runner: interrupted,
        get deadline() {
          return ctx.deadline
        },
      }
    )
    const totals = first.calls.filter((call) => call.kind === 'total')
    expect(totals.map((call) => call.paths)).toEqual([[split]])
    expect((await passes())[0]!.status).toBe('running')
    expect((await items()).filter((item) => item.kind === 'total')).toMatchObject([
      { home: split, state: 'done', bytes: EXACT },
      { home: other, state: 'pending' },
    ])
    expect((await results()).get(split)).toMatchObject({ bytes: EXACT, totalExact: true })

    const second = fakeRemote(dirs, { budget: 20, totals: new Map([[split, EXACT * 2]]) })
    await rested()
    await scanMachine({ machine, homes }, context(second.runner))
    expect(second.calls.filter((call) => call.kind === 'total').map((call) => call.paths)).toEqual([[other]])
    expect((await passes())[0]!.status).toBe('completed')
    expect((await results()).get(split)).toMatchObject({ bytes: EXACT, totalExact: true })
  })

  test('growth compares exact totals only: exact, then approximate, then exact', async () => {
    const dirs = fixtureTree(1, 6)
    const homes = homesOf(dirs)
    await scanMachine(
      { machine, homes },
      context(fakeRemote(dirs, { budget: 20, totals: new Map([[split, EXACT]]) }).runner)
    )
    await db
      .update(storageUsageSamples)
      .set({ measuredAt: sql`${storageUsageSamples.measuredAt} - interval '25 hours'` })
      .where(eq(storageUsageSamples.machineId, machine.id))

    // The total-only du times out: the inflated folder sum is shown, but is not growth.
    await scanMachine(
      { machine, homes },
      context(fakeRemote(dirs, { budget: 20, totalBudget: 10, used: 1500 }).runner, {
        requestedAt: await databaseNow(),
      })
    )
    let machineView = await view(homes)
    let home = machineView.squads[0]!.folders[0]!
    expect(home).toMatchObject({ bytes: fixtureTree(1, 6).size * 4096, totalExact: false })
    expect(home.growth).toBeUndefined()
    expect(machineView.squads[0]!.growth).toBeUndefined()
    expect(machineView.diskGrowth?.bytes).toBe(500)
    expect(await samples(split)).toHaveLength(1)

    await scanMachine(
      { machine, homes },
      context(fakeRemote(dirs, { budget: 20, totals: new Map([[split, EXACT + 8192]]) }).runner, {
        requestedAt: await databaseNow(),
      })
    )
    machineView = await view(homes)
    home = machineView.squads[0]!.folders[0]!
    expect(home).toMatchObject({ bytes: EXACT + 8192, totalExact: true })
    expect(home.growth?.bytes).toBe(8192)
    expect(Date.now() - Date.parse(home.growth!.since)).toBeGreaterThan(24 * 3_600_000)
    expect(machineView.squads[0]!.growth?.bytes).toBe(8192)
  })
})

describe('home assembly', () => {
  test('split directories add their own files to their children; failures make ancestors partial', () => {
    const home = '/home/box_aaaaaaaaaaaa'
    const assembled = assembleHome(home, [
      { path: home, state: 'split', bytes: 10, details: null, error: null },
      { path: `${home}/a`, state: 'done', bytes: 100, details: { [`${home}/a/x`]: 60 }, error: null },
      { path: `${home}/b`, state: 'split', bytes: 5, details: null, error: 'permission_denied' },
      { path: `${home}/b/c`, state: 'failed', bytes: null, details: null, error: 'scan_timeout' },
      { path: `${home}/b/d`, state: 'done', bytes: 20, details: null, error: null },
    ])
    expect(assembled.bytes).toBe(135)
    expect(assembled.errors).toEqual(['permission_denied', 'scan_timeout'])
    expect([...assembled.entries]).toEqual(
      expect.arrayContaining([
        [home, 135],
        [`${home}/a`, 100],
        [`${home}/a/x`, 60],
        [`${home}/b`, 25],
      ])
    )
    expect([...assembled.partial].sort()).toEqual([home, `${home}/b`, `${home}/b/c`])
  })
})
