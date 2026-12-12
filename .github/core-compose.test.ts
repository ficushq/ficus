import { describe, expect, test } from 'bun:test'
import { apiBindHost } from '../apps/core/src/lib/infra/bind-host'

interface Compose {
  services: {
    'ficus-api': { environment: Record<string, string | undefined>; ports: string[] }
    'ficus-worker': { ports?: string[]; healthcheck?: { test: string[] } }
    postgres: { build?: { context: string; dockerfile: string }; image?: string; volumes: string[] }
  }
  volumes: Record<string, unknown>
}

const fixture = new URL('../docker-compose.core.yml', import.meta.url)
const compose = Bun.YAML.parse(await Bun.file(fixture).text()) as Compose

describe('Core Compose database', () => {
  test('builds the vector-enabled PostgreSQL image without moving the existing data volume', async () => {
    const postgres = compose.services.postgres
    expect(postgres.volumes).toEqual(['postgres-data:/var/lib/postgresql/data'])
    expect(Object.hasOwn(compose.volumes, 'postgres-data')).toBe(true)
    expect(postgres.image).toBeUndefined()
    expect(postgres.build).toEqual({ context: './docker/postgres', dockerfile: 'Dockerfile' })
    const dockerfile = await Bun.file(
      new URL(`${postgres.build!.context}/${postgres.build!.dockerfile}`, fixture)
    ).text()
    expect(dockerfile).toContain('FROM postgres:16-alpine AS vector-build')
    expect(dockerfile).toMatch(/^FROM postgres:16-alpine$/m)
  })
})

test('the published Compose API is reachable at the container address without publishing the worker', () => {
  const api = compose.services['ficus-api']
  expect(api.ports).toContain('3000:3000')
  expect(apiBindHost(api.environment, false)).toBe('0.0.0.0')
  expect(compose.services['ficus-worker'].ports).toBeUndefined()
})

async function exerciseHealthCommand(command: string[], portKey: string, path: string) {
  let status = 200
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => new Response(null, { status: new URL(request.url).pathname === path ? status : 404 }),
  })
  try {
    expect(command.slice(0, 2)).toEqual(['bun', '-e'])
    const probe = () =>
      Bun.spawn([process.execPath, ...command.slice(1)], {
        env: { [portKey]: String(server.port) },
        stdout: 'ignore',
        stderr: 'ignore',
      }).exited
    expect(await probe()).toBe(0)
    status = 503
    expect(await probe()).toBe(1)
  } finally {
    await server.stop(true)
  }
}

test('the Core image health command uses the configured API port and endpoint without a shell', async () => {
  const dockerfile = await Bun.file(new URL('../Dockerfile', import.meta.url)).text()
  const command = /^HEALTHCHECK[^\n]*\\\n\s+CMD (\[.*])$/m.exec(dockerfile)?.[1]
  expect(command).toBeDefined()
  await exerciseHealthCommand(JSON.parse(command!), 'PORT', '/health')
})

test('the Compose worker checks its actual readiness instead of inheriting the API health command', async () => {
  const probe = compose.services['ficus-worker'].healthcheck?.test
  expect(probe?.[0]).toBe('CMD')
  await exerciseHealthCommand(probe!.slice(1), 'WORKER_PORT', '/ready')
})
