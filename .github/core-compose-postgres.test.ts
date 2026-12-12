import { describe, expect, test } from 'bun:test'

interface Compose {
  services: {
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
