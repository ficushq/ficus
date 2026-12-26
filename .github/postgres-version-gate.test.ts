import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// PostgreSQL cannot open the data of another major version, and the tag
// `paradedb/paradedb:latest` moved from 18 to 19 on 23 December 2026 without a
// change here. `.postgres-version` decides which major version new installs get.
// The CLI, the setup toolkit and the Compose files run where they cannot read
// that file, so each carries a copy; this gate fails when a copy differs.

const root = join(import.meta.dir, '..')
const read = (file: string) => readFileSync(join(root, file), 'utf8')
const major = read('.postgres-version').trim()

/** Files that name the image, with how many times each does. */
const IMAGE_COPIES: Record<string, number> = {
  'docker-compose.yml': 2,
  'docker-compose.test.yml': 1,
  'docs/wiki/setup.md': 3,
}

const EXPLAIN_MOVING_TAG = ['.github/postgres-version-gate.test.ts', 'docs/upgrade/postgres-major-version.md']

export function imageTags(source: string): string[] {
  return [...source.matchAll(/paradedb\/paradedb(?::([\w.-]+)|@\S+)?/g)].map((match) => match[1] ?? '')
}

describe('PostgreSQL version pin', () => {
  test('the version file names one major version', () => {
    expect(major).toMatch(/^\d+$/)
  })

  test('the CLI and the setup toolkit give new installs that version', () => {
    expect(read('apps/cli/src/local-server/postgres.ts')).toContain(`export const POSTGRES_MAJOR = ${major}\n`)
    expect(read('scripts/setup/lib.sh')).toContain(`\nPOSTGRES_MAJOR=${major}\n`)
  })

  test('every written-out image tag names that version', () => {
    for (const [file, count] of Object.entries(IMAGE_COPIES))
      expect({ file, tags: imageTags(read(file)) }).toEqual({ file, tags: Array(count).fill(`latest-pg${major}`) })
  })

  test('CI tests the shipped version, and PostgreSQL 19 in local-setup', () => {
    const jobs = (Bun.YAML.parse(read('.github/workflows/ci.yml')) as any).jobs as Record<string, any>
    const tags = Object.entries(jobs).flatMap(([job, { steps = [] }]) =>
      steps.flatMap((step: any) => imageTags(step.run ?? '').map((tag) => `${job}: ${tag}`))
    )
    expect(tags).toEqual([
      `test-core: latest-pg${major}`,
      `subprocess-shards: latest-pg${major}`,
      'local-setup: latest-pg19',
    ])
  })

  test('no tracked file uses a tag that moves between major versions', () => {
    const listed = Bun.spawnSync(['git', 'grep', '-lI', 'paradedb/paradedb'], { cwd: root })
    expect(listed.exitCode).toBe(0)
    const floating = listed.stdout
      .toString()
      .trim()
      .split('\n')
      // History records what was run then; the other two explain the moving tag.
      .filter((file) => !file.startsWith('docs/history/') && !EXPLAIN_MOVING_TAG.includes(file))
      .filter((file) => imageTags(read(file)).some((tag) => tag === 'latest'))
    expect(floating).toEqual([])
    expect(imageTags('image: paradedb/paradedb:latest\n')).toEqual(['latest'])
  })
})
