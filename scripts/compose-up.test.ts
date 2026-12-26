import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { recordingRunner } from '../apps/cli/src/local-server/runner'
import { composeUp } from './compose-up'

const up = (calls: ReturnType<typeof recordingRunner>['calls']) => calls.filter((call) => call.command[1] === 'compose')

test('passes compose the image matching the data in the volume', async () => {
  const { runner, calls } = recordingRunner({ 'docker run --rm': { stdout: '19/docker 19\n' } })
  await composeUp(runner, ['postgres'], {})
  expect(up(calls).map((call) => call.command)).toEqual([['docker', 'compose', 'up', '-d', 'postgres']])
  expect(up(calls)[0].options.env).toEqual({ FICUS_POSTGRES_IMAGE: 'paradedb/paradedb:latest-pg19' })
})

test('leaves a new volume to the default in docker-compose.yml', async () => {
  const { runner, calls } = recordingRunner({ 'docker volume inspect': { code: 1, stderr: 'no such volume' } })
  await composeUp(runner, [], {})
  expect(up(calls)[0].options.env).toEqual({})
})

test('keeps an image the operator chose; the compose check still guards it', async () => {
  const { runner, calls } = recordingRunner()
  await composeUp(runner, [], { FICUS_POSTGRES_IMAGE: 'example/postgres:18' })
  expect(calls).toHaveLength(1)
  expect(calls[0].options.env).toEqual({ FICUS_POSTGRES_IMAGE: 'example/postgres:18' })
})

test('starts nothing when the volume holds two databases', async () => {
  const { runner, calls } = recordingRunner({ 'docker run --rm': { stdout: '18/docker 18\n19/docker 19\n' } })
  await expect(composeUp(runner, [], {})).rejects.toThrow(/Do not delete the volume/)
  expect(up(calls)).toEqual([])
})

/** Runs the check service's own script on a directory holding `databases` (`<directory>: <major>`). */
function versionCheck(databases: Record<string, string>, env: Record<string, string>) {
  const compose = Bun.YAML.parse(readFileSync(join(import.meta.dir, '../docker-compose.yml'), 'utf8')) as any
  const [shell, flags, script] = compose.services['postgres-version-check'].entrypoint as string[]
  const volume = mkdtempSync(join(tmpdir(), 'ficus-version-check-'))
  try {
    for (const [directory, major] of Object.entries(databases)) {
      const file = join(volume, directory, 'PG_VERSION')
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, `${major}\n`)
    }
    const source = script.replaceAll('$$', '$').replace('cd /volume\n', `cd '${volume}'\n`)
    const result = Bun.spawnSync([shell, flags, source], { env: { PATH: process.env.PATH ?? '', ...env } })
    return { ok: result.exitCode === 0, message: result.stderr.toString() }
  } finally {
    rmSync(volume, { recursive: true, force: true })
  }
}

test('the compose check passes a new volume and matching data', () => {
  const passed = { ok: true, message: '' }
  expect(versionCheck({}, { PG_MAJOR: '18' })).toEqual(passed)
  expect(versionCheck({}, {})).toEqual(passed)
  expect(versionCheck({ '18/docker': '18' }, { PG_MAJOR: '18' })).toEqual(passed)
  expect(versionCheck({ data: '17', '18/docker': '18' }, { PG_MAJOR: '18' })).toEqual(passed)
})

test('the compose check explains why it refuses', () => {
  const refused = (databases: Record<string, string>, env: Record<string, string>) => {
    const { ok, message } = versionCheck(databases, env)
    expect(ok).toBe(false)
    return message
  }
  expect(refused({ '19/docker': '19' }, { PG_MAJOR: '18' })).toContain('holds PostgreSQL 19 data in 19/docker')
  expect(refused({ '18/docker': '18', '19/docker': '19' }, { PG_MAJOR: '18' })).toContain('PostgreSQL 19 data')
  expect(refused({ data: '17' }, { PG_MAJOR: '18' })).toContain('PostgreSQL 17 data in data')
  expect(refused({ '18/docker': '18' }, {})).toContain('does not report its version (PG_MAJOR)')
})
