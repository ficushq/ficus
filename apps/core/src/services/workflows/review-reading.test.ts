import { afterAll, beforeAll, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { advanceWorkflowRun, type WorkflowRun } from '@ficus/shared'
import { agentTypes, agents, db, squads, workflowAttemptAttachments, workStreams, workStreamWaits } from '../../db'
import { insertReview, reviewGateRun } from '../../test-utils/review-gate'
import { assignRole, cleanupTestRbac, createTestRole, createTestUser, type TestUser } from '../../test-utils'
import { readReview, REVIEW_EVIDENCE_MAX } from './review-reading'
import { flowWaitReference } from './wait-policy'

const prefix = `review-reading-${randomUUID()}`
const brief = {
  what: 'The design for the retry change.',
  why: 'Every retry test passes.',
  limits: 'Approval permits the release.',
  risks: 'Each retried request does one extra lookup.',
}
let squadId: string
let agentId: string
let reader: TestUser
let outsider: TestUser

const atGate = (evidence?: string) => reviewGateRun(`${prefix}-type`, brief, evidence)
const review = (state: WorkflowRun | null, wait: Partial<typeof workStreamWaits.$inferInsert> = {}) =>
  insertReview({ squadId, agentId, title: `${prefix} retry change`, state, wait })

beforeAll(async () => {
  const [squad] = await db.insert(squads).values({ name: prefix, purpose: 'Review reading' }).returning()
  squadId = squad!.id
  await db.insert(agentTypes).values({ id: `${prefix}-type`, name: 'Builder', model: 'x', systemPrompt: 'Test.' })
  const [agent] = await db
    .insert(agents)
    .values({ agentTypeId: `${prefix}-type`, squadId })
    .returning({ id: agents.id })
  agentId = agent!.id
  reader = await createTestUser({ prefix: `${prefix}-reader` })
  outsider = await createTestUser({ prefix: `${prefix}-outsider` })
  const role = await createTestRole({ prefix, permissions: ['workstreams:read'] })
  await assignRole({ userId: reader.id, roleId: role.id, scope: 'squad', squadId })
})

afterAll(async () => {
  await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
  await db.delete(agents).where(inArray(agents.id, [agentId]))
  await db.delete(squads).where(eq(squads.id, squadId))
  await db.delete(agentTypes).where(eq(agentTypes.id, `${prefix}-type`))
  await cleanupTestRbac(prefix)
})

const asReader = () => ({ type: 'user' as const, userId: reader.id })

test('an open gate reads as its brief, the work it reviews and that work’s files', async () => {
  const f = await review(atGate())
  const [file] = await db
    .insert(workflowAttemptAttachments)
    .values({
      workStreamId: f.stream.id,
      attemptId: 1,
      filename: 'design.md',
      path: 'docs/design.md',
      contentType: 'text/markdown',
      byteSize: 120,
      sha256: 'b'.repeat(64),
      storagePath: `${prefix}/design.md`,
      uploadedByAgentId: agentId,
    })
    .returning()
  expect(await readReview(asReader(), f.ids)).toEqual({
    workStream: {
      id: f.stream.id,
      ref: f.stream.number ? `#${f.stream.number}` : f.stream.id.slice(0, 8),
      title: `${prefix} retry change`,
      squadId,
    },
    gate: { stepId: 'approve', name: 'Approve design', attemptId: 2, open: true },
    brief,
    sources: [
      { attemptId: 1, stepId: 'implement', revision: 1, agentId, agentType: `${prefix}-type`, evidence: 'Built.' },
    ],
    attachments: [{ id: file!.id, filename: 'design.md', contentType: 'text/markdown', size: 120, attemptId: 1 }],
  })
})

test('a gate no agent step leads into reads with the brief carried to it, and the work and files it was written for', async () => {
  const second = advanceWorkflowRun(reviewGateRun(`${prefix}-type`, brief, 'Built the retry change.', true), {
    action: 'complete',
    expectedVersion: 1,
    attemptId: 2,
    outcome: 'approved',
    evidence: '',
  })
  const f = await review(second, { flowAttemptId: 3 })
  await db
    .update(workStreamWaits)
    .set({ referenceId: flowWaitReference(f.stream.id, 'human', 3) })
    .where(eq(workStreamWaits.id, f.wait.id))
  await db.insert(workflowAttemptAttachments).values({
    workStreamId: f.stream.id,
    attemptId: 1,
    filename: 'design.md',
    path: 'docs/design.md',
    contentType: 'text/markdown',
    byteSize: 120,
    sha256: 'c'.repeat(64),
    storagePath: `${prefix}/carried-design.md`,
    uploadedByAgentId: agentId,
  })
  const reading = await readReview(asReader(), f.ids)
  expect(reading?.gate).toMatchObject({ stepId: 'release', attemptId: 3, open: true })
  expect(reading?.brief).toEqual({ ...brief, carriedForward: true })
  // Whom to ask about it, and what they attached, are the earlier step's.
  expect(reading?.sources).toMatchObject([
    { attemptId: 1, stepId: 'implement', agentId, evidence: 'Built the retry change.' },
  ])
  expect(reading?.attachments.map((file) => file.filename)).toEqual(['design.md'])
})

test('a decided gate still reads, as closed', async () => {
  const decided = advanceWorkflowRun(atGate(), {
    action: 'complete',
    expectedVersion: 1,
    attemptId: 2,
    outcome: 'approved',
    evidence: '',
  })
  const f = await review(decided, { closedAt: new Date() })
  const reading = await readReview(asReader(), f.ids)
  expect(reading?.gate).toEqual({ stepId: 'approve', name: 'Approve design', attemptId: 2, open: false })
  expect(reading?.brief).toEqual(brief)
})

// Runs recorded before the brief fields were renamed keep the earlier names; they are never rewritten.
test('a brief recorded with the earlier field names reads with the current names', async () => {
  const state = atGate()
  const { what, why, limits, risks } = brief
  state.attempts[0]!.decisionBrief!.value = {
    decision: what,
    recommendation: why,
    approvalEffect: limits,
    risks,
  } as never
  const f = await review(state)
  const reading = await readReview(asReader(), f.ids)
  expect(reading?.brief).toEqual(brief)
  expect(reading?.brief).not.toHaveProperty('decision')
})

test('long evidence is cut, and says so', async () => {
  const f = await review(atGate('x'.repeat(REVIEW_EVIDENCE_MAX + 500)))
  const evidence = (await readReview(asReader(), f.ids))!.sources[0]!.evidence
  expect(evidence).toBe(`${'x'.repeat(REVIEW_EVIDENCE_MAX)}… (cut)`)
})

test('a review the person cannot read, or that is not a flow’s review, is not found', async () => {
  const f = await review(atGate())
  expect(await readReview({ type: 'user', userId: outsider.id }, f.ids)).toBeNull()
  // A wait of another stream.
  const other = await review(atGate())
  expect(await readReview(asReader(), { workStreamId: f.stream.id, waitId: other.wait.id })).toBeNull()
  expect(await readReview(asReader(), { workStreamId: f.stream.id, waitId: randomUUID() })).toBeNull()
  // A person's own manual wait, and a stream with no flow.
  const manual = await review(atGate(), { flowAttemptId: null, resolutionHandler: null, referenceId: null })
  expect(await readReview(asReader(), manual.ids)).toBeNull()
  expect(await readReview(asReader(), (await review(null)).ids)).toBeNull()
})
