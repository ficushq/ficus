import '../test-utils/require-test-db'
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { readMigrationFiles } from 'drizzle-orm/migrator'
import type postgres from 'postgres'
import { MONOREPO_ROOT } from '../lib/paths'
import { createPostgresConnection, getDirectConnectionString } from './connection'
import { applyMigrations } from './migrator'

// Migration history: this file pins 0300. The envelopes below are the shapes captured before review
// dismissals were their own category (the dismissed review's text with action 'dismissed').
const migrations = readMigrationFiles({ migrationsFolder: join(MONOREPO_ROOT, 'apps/core/drizzle') })
const target = migrations.find((migration) => migration.sql.join('\n').includes("'legacy_dismissal'"))
const predecessors = target ? migrations.filter((migration) => migration.folderMillis < target.folderMillis) : []

function urlFor(name: string): string {
  const url = new URL(getDirectConnectionString())
  url.pathname = `/${name}`
  return url.toString()
}

const envelope = (action: string, projection = 'content') => ({
  output: 'pull_request.reviewed',
  version: 1,
  resourceKey: 'acme/repo#1',
  eventKey: 'k',
  occurredAt: '2026-12-15T03:19:59.000Z',
  subject: 'GitHub review: acme/repo 1',
  body: 'Reviewed. Approving.',
  url: 'https://github.com/acme/repo/pull/1#pullrequestreview-1',
  data: { repository: 'acme/repo', action, state: action === 'dismissed' ? 'dismissed' : 'approved', projection },
})

test('0300 records held legacy review dismissals once, with an audit event each, and nothing else', async () => {
  const dbName = `legacy_dismissal_mig_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
  const admin = createPostgresConnection(urlFor('postgres'), { max: 1, onnotice: () => {} })
  let client: ReturnType<typeof createPostgresConnection> | undefined
  let connection: postgres.ReservedSql | undefined
  try {
    await admin.unsafe(`CREATE DATABASE "${dbName}"`)
    client = createPostgresConnection(urlFor(dbName), { max: 1, onnotice: () => {} })
    connection = await client.reserve()
    expect(target).toBeDefined()
    await applyMigrations(connection, predecessors)
    const one = async <T>(query: string, params: unknown[] = []) =>
      ((await connection!.unsafe(query, params as never)) as unknown as T[])[0]!
    const squad = await one<{ id: string }>(`INSERT INTO squads (name, purpose) VALUES ('S', 'P') RETURNING id`)
    let native = 0
    const revision = async (
      kind: string,
      fact: unknown,
      decision = 'pending',
      releaseState = 'held',
      reason = 'unknown_editor'
    ) => {
      native++
      const object = await one<{ id: string }>(
        `INSERT INTO github_feedback_objects (squad_id, repository_id, object_kind, native_id, sequence)
         VALUES ($1, '10', $2, $3, 1) RETURNING id`,
        [squad.id, kind, String(native)]
      )
      const row = await one<{ id: string }>(
        `INSERT INTO github_feedback_revisions
           (object_id, squad_id, sequence, content_hash, envelope, byte_count, attribution, decision, release_state, reason)
         VALUES ($1, $2, 1, repeat('a', 64), $3::text::jsonb, 10, 'unknown', $4, $5, $6) RETURNING id`,
        [object.id, squad.id, JSON.stringify(fact), decision, releaseState, reason]
      )
      return row.id
    }
    const legacy = await revision('review', envelope('dismissed'))
    const legacyRetrying = await revision('review', envelope('dismissed'), 'pending', 'retry')
    const newProjection = await revision(
      'review',
      envelope('dismissed', 'dismissal'),
      'pending',
      'held',
      'untrusted_author'
    )
    const heldReview = await revision('review', envelope('submitted'))
    const obsolete = await revision('review', envelope('dismissed'), 'pending', 'obsolete')
    const comment = await revision('issue_comment', envelope('dismissed'))
    const read = (id: string) =>
      one<{ decision: string; release_state: string; reason: string; decision_version: number }>(
        `SELECT decision, release_state, reason, decision_version FROM github_feedback_revisions WHERE id = $1`,
        [id]
      )

    await applyMigrations(connection, [target!])

    for (const id of [legacy, legacyRetrying])
      expect(await read(id)).toEqual({
        decision: 'historical',
        release_state: 'retained',
        reason: 'legacy_dismissal',
        decision_version: 1,
      })
    expect(await read(newProjection)).toMatchObject({ decision: 'pending', reason: 'untrusted_author' })
    expect(await read(heldReview)).toMatchObject({ decision: 'pending', release_state: 'held' })
    expect(await read(obsolete)).toMatchObject({ decision: 'pending', release_state: 'obsolete' })
    expect(await read(comment)).toMatchObject({ decision: 'pending', release_state: 'held' })
    const audits = (await connection.unsafe(
      `SELECT squad_id, actor_key, target_kind, target_id, action, outcome, code FROM integration_audit_events ORDER BY target_id`
    )) as unknown as Array<Record<string, string>>
    expect(audits).toEqual(
      [legacy, legacyRetrying].sort().map((id) => ({
        squad_id: squad.id,
        actor_key: 'migration:0300_github_legacy_review_dismissals',
        target_kind: 'github_feedback_revision',
        target_id: id,
        action: 'github.feedback.reclassify',
        outcome: 'succeeded',
        code: 'legacy_dismissal',
      }))
    )

    // A second run finds nothing to change.
    await connection.unsafe(target!.sql.join('\n'))
    expect(await read(legacy)).toMatchObject({ decision_version: 1 })
    expect(await connection.unsafe(`SELECT id FROM integration_audit_events`)).toHaveLength(2)
  } finally {
    connection?.release()
    await client?.end()
    await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {})
    await admin.end()
  }
}, 120_000)
