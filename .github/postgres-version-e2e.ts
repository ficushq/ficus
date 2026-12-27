// Proves with real containers that no way of starting Ficus's PostgreSQL opens
// an empty database beside existing data. Run: bun .github/postgres-version-e2e.ts
// Every container and volume is its own and removed at the end; nothing touches
// an install on this machine.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensurePostgresContainer, postgresImage, waitForPostgres } from '../apps/cli/src/local-server/postgres'
import { defaultRunner } from '../apps/cli/src/local-server/runner'

const root = join(import.meta.dir, '..')
const name = `ficus-pg-version-e2e-${process.pid}`
const volumes = { 18: `${name}-18`, 19: `${name}-19`, both: `${name}-both` }
const work = mkdtempSync(join(tmpdir(), `${name}-`))
const composeFile = join(work, 'compose.json')
const compose = ['docker', 'compose', '-p', name, '-f', composeFile]

async function run(command: string[], env: Record<string, string> = {}) {
  const result = await defaultRunner(command, { env, cwd: root })
  assert.equal(result.code, 0, `${command.join(' ')}\n${result.stderr || result.stdout}`)
  return result.stdout.trim()
}
const sql = (query: string) => run(['docker', 'exec', name, 'psql', '-U', 'postgres', '-d', 'ficus', '-tAc', query])
const ready = () => waitForPostgres(defaultRunner, name, { intervalMs: 1000 })
const remove = () => defaultRunner(['docker', 'rm', '-f', name])
const start = (volume: string, image?: string) =>
  ensurePostgresContainer(defaultRunner, { container: name, volume, port: 0, image, restart: 'no' })

async function check(title: string, body: () => Promise<void>) {
  await body()
  await remove()
  console.log(`ok - ${title}`)
}
async function assertData(major: number) {
  await ready()
  assert.equal(await sql('SELECT note FROM kept'), `written by ${major}`)
  assert.match(await sql('SHOW server_version'), new RegExp(`^${major}\\.`))
}

try {
  for (const major of [18, 19] as const) {
    const volume = volumes[major]
    await check(`CLI: data of PostgreSQL ${major} is opened by PostgreSQL ${major} again`, async () => {
      await start(volume, postgresImage(major))
      await ready()
      await sql(`CREATE TABLE kept AS SELECT 'written by ${major}'::text AS note`)
      await run(['docker', 'stop', name])
      await remove()
      await start(volume)
      await assertData(major)
      await run(['docker', 'stop', name])
    })
    const toolkit = `source scripts/setup/lib.sh; as_root() { "$@"; }; volume_postgres_major ${volume}; echo "$VOLUME_POSTGRES_MAJOR"`
    assert.equal(await run(['bash', '-c', toolkit]), String(major))
    console.log(`ok - setup toolkit: finds PostgreSQL ${major}`)
  }

  await check('CLI: explains a container that runs another version than its data', async () => {
    await start(volumes[18], postgresImage(19))
    await assert.rejects(
      waitForPostgres(defaultRunner, name, { attempts: 5, intervalMs: 1000 }),
      /runs PostgreSQL 19, but its volume \S+ holds PostgreSQL 18 data/
    )
  })

  // The shipped file, with only the names and the port replaced.
  const config = JSON.parse(
    await run(['docker', 'compose', 'config', '--format', 'json'], { FICUS_POSTGRES_IMAGE: '' })
  )
  const { postgres, 'postgres-version-check': versionCheck } = config.services
  assert.equal(postgres.container_name, 'postgres-ficus')
  const composeUp = (volume: string, major: number) => {
    const image = postgresImage(major)
    const services = {
      postgres: { ...postgres, image, container_name: name, ports: [] },
      'postgres-version-check': { ...versionCheck, image },
    }
    // `$` was already unescaped by `config`, so escape it for the second read.
    const definition = { services, volumes: { 'postgres-data': { name: volume, external: true } } }
    writeFileSync(composeFile, JSON.stringify(definition).replaceAll('$$', '$').replaceAll('$', '$$$$'))
    return defaultRunner([...compose, 'up', '-d', 'postgres'])
  }
  for (const [data, image] of [
    [18, 19],
    [19, 18],
  ] as const) {
    await check(`compose: PostgreSQL ${image} is not started on data of PostgreSQL ${data}`, async () => {
      assert.notEqual((await composeUp(volumes[data], image)).code, 0)
      assert.equal(await run(['docker', 'inspect', '-f', '{{.State.Status}}', name]), 'created')
      const logs = await defaultRunner([...compose, 'logs', 'postgres-version-check'])
      assert.match(logs.stdout + logs.stderr, new RegExp(`runs PostgreSQL ${image}, .* holds PostgreSQL ${data} data`))
      const matching = await composeUp(volumes[data], data)
      assert.equal(matching.code, 0, matching.stderr)
      await assertData(data)
    })
  }

  await check('two databases in one volume: nothing is started', async () => {
    const mounts = [18, 19].flatMap((major) => ['-v', `${volumes[major as 18 | 19]}:/from/${major}:ro`])
    const copy = 'cp -a /from/18/18 /from/19/19 /to/'
    await run(['docker', 'run', '--rm', ...mounts, '-v', `${volumes.both}:/to`, postgresImage(18), 'sh', '-c', copy])
    await assert.rejects(start(volumes.both), /PostgreSQL 18 in 18\/docker, PostgreSQL 19 in 19\/docker/)
    assert.notEqual((await defaultRunner(['docker', 'inspect', name])).code, 0)
    assert.notEqual((await composeUp(volumes.both, 18)).code, 0)
  })
  console.log('postgres-version-e2e: passed')
} finally {
  await defaultRunner([...compose, 'down', '--remove-orphans'])
  await remove()
  await defaultRunner(['docker', 'volume', 'rm', '-f', ...Object.values(volumes)])
  rmSync(work, { recursive: true, force: true })
}
