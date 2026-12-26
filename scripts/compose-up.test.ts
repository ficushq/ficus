import { expect, test } from 'bun:test'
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
