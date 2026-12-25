import { expect, test } from 'bun:test'
import { DockerLogProvider, buildDockerLogsArgs, buildDockerSearchArgs } from './docker-provider'

test('builds fixed Docker argv', () => {
  expect(buildDockerLogsArgs('tau-api', { tailLines: 100, follow: true })).toEqual([
    'docker',
    'logs',
    '--tail',
    '100',
    '--follow',
    'tau-api',
  ])
})

test('omits follow for finite Docker streams', () => {
  expect(buildDockerLogsArgs('tau-worker', { tailLines: 100, follow: false })).toEqual([
    'docker',
    'logs',
    '--tail',
    '100',
    'tau-worker',
  ])
})

test('reports actionable sanitized Docker failure', async () => {
  const errors: Error[] = []
  const provider = new DockerLogProvider(
    { api: 'tau-api', worker: 'tau-worker' },
    { spawn: () => ({ stdout: null, stderr: null, exited: Promise.resolve(1), kill() {} }) }
  )
  provider.stream(
    ['api'],
    { tailLines: 1, follow: false },
    () => {},
    (error) => errors.push(error)
  )
  await Bun.sleep(0)
  await Bun.sleep(0)
  expect(errors[0].message).toContain('daemon access')
})

test('builds a time-range read without a line limit', () => {
  const range = { sinceMs: Date.parse('2026-12-24T18:00:00.250Z'), untilMs: Date.parse('2026-12-25T18:00:00Z') }
  expect(buildDockerSearchArgs('ficus-api', range)).toEqual([
    'docker',
    'logs',
    '--since',
    '2026-12-24T18:00:00.250Z',
    '--until',
    '2026-12-25T18:00:00.000Z',
    'ficus-api',
  ])
})
