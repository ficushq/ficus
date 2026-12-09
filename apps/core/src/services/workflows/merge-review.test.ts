import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { and, eq, inArray, like, sql } from 'drizzle-orm'
import { REVIEW_CHANGES_UPDATED_CODE, workflowPresetSchema, type WorkflowDefinition } from '@ficus/shared'
import {
  agents,
  agentTypes,
  db,
  inbox,
  squads,
  workStreamFlowRuns,
  workStreamReviewChanges,
  workStreams,
  workStreamWaits,
} from '../../db'
import { Agent } from '../../entities/Agent'
import { WorkStream } from '../../entities/WorkStream'
import { assignRole, cleanupTestRbac, createTestRole, createTestUser } from '../../test-utils/rbac'
import { ensureReviewChanges, readReviewChanges } from '../work-streams/review-changes-store'
import { listOpenWaits } from '../work-streams/waits'
import { advanceFlow, attachFlow, dispatchFlow, ensureFlowDispatch, finishFlow, getFlow, reopenFlow } from './execution'
import * as localMerge from './local-merge'
import { approveMergeReview, currentMergeApproval } from './merge-review'
import { loadWorkflowRunBrief } from './run-brief'
import { flowWaitReference } from './wait-policy'
import { listPendingActions } from '../agents/actions'
import { evaluatePendingAction } from '../agents/pending-action-policy'
import { EMPTY_USER_ATTENTION } from '../attention/resolver'
import { classifyDeliveryPresentation } from './delivery-state'

/**
 * A pull request flow that delivers by local merge needs a person to approve the exact commit
 * before finish accepts the merge. Real git in a temporary repository stands in for the squad
 * runtime; the database is real.
 */

const prefix = `merge-review-${randomUUID()}`
const agentTypeId = `${prefix}-worker`
let squadId: string
let flow: WorkflowDefinition
let reviewer: { id: string; token: string }
let outsider: { id: string; token: string }
let send: { mockRestore(): void; mock: { calls: unknown[][] } }
let stop: { mockRestore(): void }
const legacy = { type: 'legacy' } as const

let root: string
let repository: string
let setupCommit: string
let head: string
let runtime: ReturnType<typeof spyOn<typeof localMerge, 'squadRepositoryExec'>>

const exec = async (args: string[]) => {
  const child = Bun.spawn(args, {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(err)
  return out
}
const git = (...args: string[]) =>
  exec(['git', '-C', repository, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args]).then((out) =>
    out.trim()
  )
async function commitOnBranch(file: string) {
  await git('checkout', '-q', 'work/local')
  await writeFile(join(repository, file), `${file}\n`)
  await git('add', file)
  await git('commit', '-qm', file)
  const sha = await git('rev-parse', 'HEAD')
  await git('checkout', '-q', 'main')
  return sha
}

beforeAll(async () => {
  flow = workflowPresetSchema.parse(
    Bun.YAML.parse(
      await Bun.file(new URL('../../../../../config/workflows/builder-reviewer.yaml', import.meta.url)).text()
    )
  ).definition
  for (const participant of Object.values(flow.participants)) participant.agentTypeId = agentTypeId
  await db.insert(agentTypes).values({
    id: agentTypeId,
    name: 'Flow worker',
    model: 'anthropic:claude-sonnet-4-5',
    systemPrompt: 'Worker',
    extraScopes: ['workstreams:respond'],
  })
  const [squad] = await db.insert(squads).values({ name: prefix, purpose: 'Merge review fixtures' }).returning()
  squadId = squad!.id
  send = spyOn(Agent.prototype, 'sendMessage').mockResolvedValue({ success: true, status: 'queued', queued: true })
  stop = spyOn(Agent.prototype, 'tryTerminate').mockResolvedValue(undefined)
  reviewer = await createTestUser({ prefix })
  outsider = await createTestUser({ prefix })
  const reviewRole = await createTestRole({ prefix, permissions: ['workstreams:review', 'workstreams:read'] })
  await assignRole({ userId: reviewer.id, roleId: reviewRole.id, scope: 'squad', squadId })
})
afterAll(async () => {
  send?.mockRestore()
  stop?.mockRestore()
  if (squadId) {
    const owned = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
    if (owned.length)
      await db.delete(inbox).where(
        inArray(
          inbox.recipientId,
          owned.map((a) => a.id)
        )
      )
    await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
    await db.delete(agents).where(eq(agents.squadId, squadId))
    await db.delete(squads).where(eq(squads.id, squadId))
  }
  await cleanupTestRbac(prefix)
  await db.delete(agentTypes).where(eq(agentTypes.id, agentTypeId))
})

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ficus-merge-review-')))
  repository = join(root, 'repo')
  await exec(['git', 'init', '-q', '-b', 'main', repository])
  await writeFile(join(repository, 'a'), 'a\n')
  await git('add', 'a')
  await git('commit', '-qm', 'a')
  setupCommit = await git('rev-parse', 'HEAD')
  await git('branch', 'work/local')
  head = await commitOnBranch('b')
  runtime = spyOn(localMerge, 'squadRepositoryExec').mockResolvedValue({ exec, workspace: root })
  await setPolicies({})
})
afterEach(async () => {
  runtime.mockRestore()
  await rm(root, { recursive: true, force: true })
})

async function setPolicies(policies: Record<string, unknown>) {
  await db.update(squads).set({ metadata: { policies } }).where(eq(squads.id, squadId))
}

const FORMER = { 'reviewed-merge': 'pr-merge', 'auto-merge': 'pr-auto-merge', 'local-merge': 'local-merge' } as const

/**
 * A builder-reviewer stream that merges locally, at completion-ready. `stored: 'pre-rename'` writes
 * the flow run and the stream as an older Core did: the flow's mode under its former name and the
 * stream's completion as `local-merge` plus `localMergeFallback` (or, for a flow that selected
 * local-merge itself, just `local-merge`).
 */
async function readyStream(
  mode: 'reviewed-merge' | 'auto-merge' | 'local-merge' = 'reviewed-merge',
  extraGit = {},
  stored: 'current' | 'pre-rename' = 'current'
) {
  const definition = structuredClone(flow)
  // local-merge is a former name that parsing never produces, so it is outside the mode type.
  definition.completion.mode = mode as never
  const id = await db.transaction(async (tx) => {
    const [stream] = await tx.insert(workStreams).values({ squadId, title: prefix, status: 'active' }).returning()
    const run = await attachFlow(tx, stream!, { kind: 'inline', definition })
    await dispatchFlow(tx, stream!, run, [])
    return stream!.id
  })
  const resolvedAt = '2026-12-03T00:00:00.000Z'
  const preRename = stored === 'pre-rename' || mode === 'local-merge'
  if (preRename)
    await db
      .update(workStreamFlowRuns)
      .set({
        state: sql`jsonb_set(${workStreamFlowRuns.state}, '{definition,completion,mode}', ${JSON.stringify(FORMER[mode])}::jsonb)`,
      })
      .where(eq(workStreamFlowRuns.workStreamId, id))
  await db
    .update(workStreams)
    .set({
      metadata: {
        completion: !preRename
          ? { mode, merge: { method: 'local', reason: 'no-github-connection', resolvedAt } }
          : mode === 'local-merge'
            ? { mode }
            : {
                mode: 'local-merge',
                localMergeFallback: { from: FORMER[mode], reason: 'no-github-connection', resolvedAt },
              },
        git: { repository, branch: 'work/local', baseBranch: 'main', ...extraGit },
      },
    })
    .where(eq(workStreams.id, id))
  for (const outcome of ['completed', 'approved']) {
    const run = (await getFlow(id))!
    await advanceFlow(
      id,
      {
        expectedVersion: run.version,
        attemptId: run.state.activeAttemptId,
        action: 'complete',
        outcome,
        evidence: 'Done',
      },
      randomUUID(),
      legacy
    )
  }
  await ensureFlowDispatch(id)
  await ensureReviewChanges(id)
  return { id, version: (await getFlow(id))!.version }
}

const deliveryWait = async (id: string) =>
  (await listOpenWaits(db, id)).find((wait) => wait.referenceId === flowWaitReference(id, 'delivery', 0))
const approve = (id: string, version: number, headCommit = head, userId = reviewer.id) =>
  approveMergeReview(id, { version, headCommit }, { type: 'user', userId })
const wakes = (id: string) =>
  db
    .select()
    .from(inbox)
    .where(like(inbox.idempotencyKey, `flow:${id}:merge-approved:%`))
const merge = () => git('merge', '-q', '--no-edit', 'work/local')

describe('the merge review opens at completion-ready', () => {
  test('a reviewed-merge flow resolved to local merge opens the review with a Changes snapshot of the head', async () => {
    const { id } = await readyStream()
    const wait = await deliveryWait(id)
    expect(wait?.message).toContain("ready to merge into 'main' with a local merge")
    const changes = await readReviewChanges(id, wait!.id)
    expect(changes).toMatchObject({
      status: 'ready',
      head: { commit: head },
      base: { commit: setupCommit },
      open: true,
    })
    expect(changes!.files!.map((file) => file.path)).toEqual(['b'])
  })

  test('the run brief names the merge review with the head to approve and the totals, without patches', async () => {
    const { id, version } = await readyStream()
    const wait = await deliveryWait(id)
    const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, id))
    const brief = await loadWorkflowRunBrief(stream!, (await getFlow(id))!, wait!.id)
    expect(brief).toEqual({
      workStreamId: id,
      version,
      status: 'completion-ready',
      listed: true,
      steps: [
        { id: 'build', name: 'Build', state: 'done', label: null },
        { id: 'review', name: 'Review', state: 'done', label: null },
      ],
      review: {
        waitId: wait!.id,
        kind: 'merge',
        ready: true,
        headCommit: head,
        baseBranch: 'main',
        changes: { files: 1, additions: 1, deletions: 0 },
        reworkAttemptId: expect.any(Number),
      },
    })
    // The same head the approval accepts.
    await approve(id, brief.version, (brief.review as { headCommit: string }).headCommit)
    expect((await loadWorkflowRunBrief(stream!, (await getFlow(id))!, wait!.id)).review).toBeNull()
  })

  test('the Action Center shows a merge review that reviewers may decide, and the stream awaits approval', async () => {
    const { id } = await readyStream()
    const action = (await listPendingActions()).find((a) => 'workStreamId' in a.data && a.data.workStreamId === id)!
    expect(action.data).toMatchObject({ deliveryApproval: true, mergeReview: true })
    const context = { attention: EMPTY_USER_ATTENTION }
    const actionsRole = await createTestRole({ prefix, permissions: ['actions:read'] })
    await assignRole({ userId: reviewer.id, roleId: actionsRole.id, scope: 'squad', squadId })
    await assignRole({ userId: outsider.id, roleId: actionsRole.id, scope: 'squad', squadId })
    expect((await evaluatePendingAction({ type: 'user', userId: reviewer.id }, action, context)).canRespond).toBe(true)
    expect((await evaluatePendingAction({ type: 'user', userId: outsider.id }, action, context)).canRespond).toBe(false)
    const run = (await getFlow(id))!
    const stream = await WorkStream.mustFind(id)
    expect(classifyDeliveryPresentation(run.state, stream.metadata, [], {})).toEqual({
      kind: 'approval',
      mergeReview: true,
    })
    expect(classifyDeliveryPresentation(run.state, { completion: { mode: 'reviewed-merge' } }, [], {})?.kind).not.toBe(
      'approval'
    )
  })

  test('auto-merge needs the review unless allowAutoMerge is explicitly true, read live', async () => {
    await setPolicies({ allowAutoMerge: false })
    const { id } = await readyStream('auto-merge')
    expect(await deliveryWait(id)).toBeDefined()
    // Turning the policy on clears the open review on the next dispatch.
    await setPolicies({ allowAutoMerge: true })
    await ensureFlowDispatch(id)
    expect(await deliveryWait(id)).toBeUndefined()
  })

  test('auto-merge with allowAutoMerge true merges and finishes without any person', async () => {
    await setPolicies({ allowAutoMerge: true })
    const { id, version } = await readyStream('auto-merge')
    expect(await deliveryWait(id)).toBeUndefined()
    await merge()
    expect((await finishFlow(id, version, legacy)).status).toBe('done')
  })

  test('auto-merge without the policy is refused at finish exactly like reviewed-merge', async () => {
    const { id, version } = await readyStream('auto-merge')
    expect(await deliveryWait(id)).toBeDefined()
    await merge()
    await expect(finishFlow(id, version, legacy)).rejects.toThrow('a person must approve the changes first')
  })

  test('a stream already running on a flow that selected local-merge is auto-merge and merges locally', async () => {
    await setPolicies({ allowAutoMerge: true })
    const allowed = await readyStream('local-merge')
    expect(await deliveryWait(allowed.id)).toBeUndefined()
    expect((await WorkStream.mustFind(allowed.id)).completionMode).toBe('auto-merge')
    expect((await WorkStream.mustFind(allowed.id)).mergeMethod).toBe('local')
    await merge()
    expect((await finishFlow(allowed.id, allowed.version, legacy)).status).toBe('done')
  })

  test('without the policy, a stream already running on a flow that selected local-merge keeps its old behaviour: no review', async () => {
    await setPolicies({ allowAutoMerge: false })
    const { id, version } = await readyStream('local-merge')
    expect(await deliveryWait(id)).toBeUndefined()
    await merge()
    expect((await finishFlow(id, version, legacy)).status).toBe('done')
  })

  test('a new stream of a converted flow follows auto-merge: a review without the policy', async () => {
    await setPolicies({ allowAutoMerge: false })
    const { id, version } = await readyStream('auto-merge')
    expect(await deliveryWait(id)).toBeDefined()
    await merge()
    await expect(finishFlow(id, version, legacy)).rejects.toThrow('a person must approve the changes first')
  })
})

describe('a flow and stream stored with the former names behave as the current ones', () => {
  test('pr-merge stored by an older Core: the review opens, finish refuses without an approval and for an older commit', async () => {
    const { id, version } = await readyStream('reviewed-merge', {}, 'pre-rename')
    expect((await getFlow(id))!.state.definition.completion.mode).toBe('pr-merge' as never)
    const stream = await WorkStream.mustFind(id)
    expect(stream.completionMode).toBe('reviewed-merge')
    expect(stream.mergeMethod).toBe('local')
    const wait = await deliveryWait(id)
    expect(wait?.message).toContain('with a local merge')
    await merge()
    await expect(finishFlow(id, version, legacy)).rejects.toThrow('a person must approve the changes first')
    const approvedOld = head
    await approve(id, version, approvedOld)
    const newer = await commitOnBranch('later.txt')
    await merge()
    await expect(finishFlow(id, (await getFlow(id))!.version, legacy)).rejects.toThrow(
      `covers commit ${approvedOld}, but the stream's head is ${newer}`
    )
  })

  test('pr-merge stored by an older Core finishes for the approved head', async () => {
    const { id, version } = await readyStream('reviewed-merge', {}, 'pre-rename')
    await approve(id, version)
    await merge()
    expect((await finishFlow(id, (await getFlow(id))!.version, legacy)).status).toBe('done')
  })

  test('pr-auto-merge stored by an older Core: no review with allowAutoMerge, a review without it', async () => {
    await setPolicies({ allowAutoMerge: true })
    const allowed = await readyStream('auto-merge', {}, 'pre-rename')
    expect(await deliveryWait(allowed.id)).toBeUndefined()
    await merge()
    expect((await finishFlow(allowed.id, allowed.version, legacy)).status).toBe('done')
    await setPolicies({ allowAutoMerge: false })
    const { id } = await readyStream('auto-merge', {}, 'pre-rename')
    expect(await deliveryWait(id)).toBeDefined()
  })
})

describe('finish enforces the approval', () => {
  test('merged without a review: refused, the stream stays active and the review is open', async () => {
    const { id, version } = await readyStream()
    await merge()
    const refusal = await finishFlow(id, version, legacy).catch((error) => error)
    expect(refusal).toMatchObject({ status: 409 })
    expect(refusal.message).toContain('No approved review covers this stream')
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    expect(await deliveryWait(id)).toBeDefined()
  })

  test('a never-resolved pull request flow converted at finish is told to wait for the review, not to merge', async () => {
    const { id, version } = await readyStream()
    // As if created before local merge existed: no fallback recorded yet, and the squad has no GitHub account.
    await db
      .update(workStreams)
      .set({
        metadata: {
          completion: { mode: 'reviewed-merge' },
          git: { repository, branch: 'work/local', baseBranch: 'main' },
        },
      })
      .where(eq(workStreams.id, id))
    const refusal = await finishFlow(id, version, legacy).catch((error) => error)
    expect(refusal).toMatchObject({ status: 409 })
    expect(refusal.message).toContain('this squad has no GitHub account connected')
    expect(refusal.message).toContain('A review of this stream')
    expect(refusal.message).toContain('do not merge')
    expect(refusal.message).not.toContain('merge locally')
    expect(await deliveryWait(id)).toBeDefined()
  })

  test('a converted auto-merge flow that the squad lets merge itself keeps the plain instruction', async () => {
    await setPolicies({ allowAutoMerge: true })
    const { id, version } = await readyStream('auto-merge')
    await db
      .update(workStreams)
      .set({
        metadata: {
          completion: { mode: 'auto-merge' },
          git: { repository, branch: 'work/local', baseBranch: 'main' },
        },
      })
      .where(eq(workStreams.id, id))
    const refusal = await finishFlow(id, version, legacy).catch((error) => error)
    expect(refusal.message).toContain('merge locally, then finish again')
    expect(await deliveryWait(id)).toBeUndefined()
  })

  test('not merged and no review: the refusal names the review and never says merge it first', async () => {
    const { id, version } = await readyStream()
    const refusal = await finishFlow(id, version, legacy).catch((error) => error)
    expect(refusal.message).toContain('a person must approve the changes first')
    expect(refusal.message).not.toContain('merge it first')
  })

  test('approved head merged: finish completes and records the review with the verified merge', async () => {
    const { id, version } = await readyStream()
    await approve(id, version)
    await merge()
    expect((await finishFlow(id, version, legacy)).status).toBe('done')
    const stored = await WorkStream.mustFind(id)
    expect(
      (stored.metadata as { delivery: { localMerge: { review: unknown } } }).delivery.localMerge.review
    ).toMatchObject({
      headCommit: head,
      approvedByUserId: reviewer.id,
    })
  })

  test('a review on an older commit: refused naming both commits, superseded, and a new review opened', async () => {
    const { id, version } = await readyStream()
    const firstWait = (await deliveryWait(id))!
    await approve(id, version)
    const newer = await commitOnBranch('c')
    await merge()
    const refusal = await finishFlow(id, version, legacy).catch((error) => error)
    expect(refusal).toMatchObject({ status: 409 })
    expect(refusal.message).toContain(`covers commit ${head}, but the stream's head is ${newer}`)
    expect(refusal.message).not.toContain('merge them')
    expect(await currentMergeApproval(db, id)).toBeUndefined()
    const reopened = (await deliveryWait(id))!
    expect(reopened.id).not.toBe(firstWait.id)
    // A stream set up by hand records no setup commit, so once its head is in the base there is no
    // base to compare with; the new review still records the head a person can approve.
    expect(await readReviewChanges(id, reopened.id)).toMatchObject({
      status: 'unavailable',
      reason: 'base-missing',
      head: { commit: newer },
    })
    await approve(id, version, newer)
    expect((await finishFlow(id, version, legacy)).status).toBe('done')
  })

  test('a recorded git.commit other than the approved commit is refused', async () => {
    const { id, version } = await readyStream('reviewed-merge', { commit: setupCommit })
    await approve(id, version)
    await merge()
    const refusal = await finishFlow(id, version, legacy).catch((error) => error)
    expect(refusal.message).toContain(`git.commit records ${setupCommit}`)
    // The branch is still the approved commit, so the approval is kept and no new review opens.
    expect(await currentMergeApproval(db, id)).toMatchObject({ headCommit: head })
    expect(await deliveryWait(id)).toBeUndefined()
  })

  test('a pull request matched by commit rather than branch name must still merge the approved commit', async () => {
    const bindPullRequest = async (id: string) => {
      const stream = await WorkStream.mustFind(id)
      await db
        .update(workStreams)
        .set({
          metadata: {
            ...(stream.metadata as object),
            codeHost: { integration: 'github', repository: 'example/repo', changeRequest: { number: 8 } },
          },
        })
        .where(eq(workStreams.id, id))
    }
    const { codeHostingRegistry } = await import('../integrations/code-hosting')
    const adapter = codeHostingRegistry.adapterFor('github')!
    let prHead = head
    // Pushed under another branch name: finish proves the head commit is the stream's work instead.
    const lookup = spyOn(adapter, 'changeRequest').mockImplementation(
      async () =>
        ({
          merged: true,
          closed: true,
          headSha: prHead,
          headBranch: 'renamed-on-push',
          baseBranch: 'main',
        }) as never
    )
    try {
      const approved = await readyStream()
      await approve(approved.id, approved.version)
      await bindPullRequest(approved.id)
      expect((await finishFlow(approved.id, approved.version, legacy)).status).toBe('done')

      // A later commit, pushed and merged under another name, is not what the person approved.
      const later = await readyStream()
      await approve(later.id, later.version)
      prHead = await commitOnBranch('c')
      await bindPullRequest(later.id)
      const refusal = await finishFlow(later.id, later.version, legacy).catch((error) => error)
      expect(refusal).toMatchObject({ status: 409 })
      expect(refusal.message).toContain(`covers commit ${head}, but the stream's head is ${prHead}`)
      expect((await WorkStream.mustFind(later.id)).status).toBe('active')
      expect(await currentMergeApproval(db, later.id)).toBeUndefined()
    } finally {
      lookup.mockRestore()
    }
  })

  test('binding a merged pull request after the review opened does not remove the review', async () => {
    const { id, version } = await readyStream()
    expect(await deliveryWait(id)).toBeDefined()
    const stream = await WorkStream.mustFind(id)
    await db
      .update(workStreams)
      .set({
        metadata: {
          ...(stream.metadata as object),
          codeHost: { integration: 'github', repository: 'example/unrelated', changeRequest: { number: 7 } },
        },
      })
      .where(eq(workStreams.id, id))
    const { codeHostingRegistry } = await import('../integrations/code-hosting')
    const adapter = codeHostingRegistry.adapterFor('github')!
    const lookup = spyOn(adapter, 'changeRequest').mockResolvedValue({
      merged: true,
      closed: true,
      headSha: 'f'.repeat(40),
      headBranch: 'work/local',
      baseBranch: 'main',
    } as never)
    try {
      await ensureFlowDispatch(id)
      // The review stays open although the stream now delivers by pull request.
      expect(await deliveryWait(id)).toBeDefined()
      await expect(finishFlow(id, version, legacy)).rejects.toThrow('a person must approve the changes')
      expect((await WorkStream.mustFind(id)).status).toBe('active')
      // An approval for the branch head does not cover a pull request with a different head.
      await approve(id, version)
      await expect(finishFlow(id, version, legacy)).rejects.toThrow(`covers commit ${head}`)
    } finally {
      lookup.mockRestore()
    }
  })

  test('an unreadable head refuses finish and keeps the approval', async () => {
    const { id, version } = await readyStream()
    await approve(id, version)
    runtime.mockRejectedValue(new Error('runtime down'))
    await expect(finishFlow(id, version, legacy)).rejects.toThrow('could not be read in the squad runtime')
    expect(await currentMergeApproval(db, id)).toMatchObject({ headCommit: head })
  })
})

describe('approving the merge review', () => {
  test('agents, people outside the reviewers, stale versions and other heads are refused', async () => {
    const { id, version } = await readyStream()
    await expect(
      approveMergeReview(id, { version, headCommit: head }, { type: 'agent', agentId: randomUUID() } as never)
    ).rejects.toMatchObject({ status: 403 })
    await expect(approve(id, version, head, outsider.id)).rejects.toMatchObject({ status: 403 })
    await expect(approve(id, version + 1)).rejects.toThrow('Stale flow version')
    await expect(approve(id, version, setupCommit)).rejects.toMatchObject({ code: REVIEW_CHANGES_UPDATED_CODE })
    expect(await wakes(id)).toHaveLength(0)
  })

  test('a head that moved since the snapshot is refused and the snapshot refreshed', async () => {
    const { id, version } = await readyStream()
    const wait = (await deliveryWait(id))!
    const newer = await commitOnBranch('c')
    await expect(approve(id, version)).rejects.toMatchObject({ code: REVIEW_CHANGES_UPDATED_CODE })
    expect(await readReviewChanges(id, wait.id)).toMatchObject({
      head: { commit: newer },
      previousHeadCommit: head,
      revision: 1,
    })
    await approve(id, version, newer)
    expect(await currentMergeApproval(db, id)).toMatchObject({ headCommit: newer })
  })

  test('a review without a recorded head cannot be approved', async () => {
    const { id, version } = await readyStream()
    const wait = (await deliveryWait(id))!
    await db
      .update(workStreamReviewChanges)
      .set({ headCommit: null })
      .where(eq(workStreamReviewChanges.waitId, wait.id))
    await expect(approve(id, version)).rejects.toThrow('branch head could not be read')
  })

  test('approval closes the review, stores the commit, wakes the delivery participant once and keeps the version', async () => {
    const { id, version } = await readyStream()
    const wait = (await deliveryWait(id))!
    await approve(id, version)
    const [closed] = await db.select().from(workStreamWaits).where(eq(workStreamWaits.id, wait.id))
    expect(closed).toMatchObject({ resolution: 'approved', resolvedByUserId: reviewer.id })
    expect(closed!.resolutionNote).toContain(`Approved commit ${head}`)
    expect((await getFlow(id))!.version).toBe(version)
    const sent = await wakes(id)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.content).toContain(`approved commit ${head}`)
    expect(sent[0]!.content).toContain('Merge exactly this commit')
    await expect(approve(id, version)).rejects.toThrow('No merge review is open')
    expect(await wakes(id)).toHaveLength(1)
    expect(await deliveryWait(id)).toBeUndefined()
  })
})

describe('approving the merge review of a parked stream', () => {
  // Admission parks a stream as queued once its review has been open past the squad's blocked grace.
  const park = (id: string) => db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, id))
  const setCap = (cap: number | null) =>
    db.update(squads).set({ maxConcurrentWorkStreams: cap }).where(eq(squads.id, squadId))
  const deliveredWakes = () =>
    send.mock.calls.filter(([prompt]) => String(prompt).includes('Merge exactly this commit')).length
  afterEach(() => setCap(null))

  test('is accepted and recorded as for active work, and the stream is admitted and told to merge', async () => {
    const { id, version } = await readyStream()
    const wait = (await deliveryWait(id))!
    await park(id)
    const before = deliveredWakes()
    expect(await approve(id, version)).toMatchObject({ approved: true, headCommit: head, waitId: wait.id })
    const [closed] = await db.select().from(workStreamWaits).where(eq(workStreamWaits.id, wait.id))
    expect(closed).toMatchObject({ resolution: 'approved', resolvedByUserId: reviewer.id })
    expect(await currentMergeApproval(db, id)).toMatchObject({ headCommit: head, approvedByUserId: reviewer.id })
    expect((await getFlow(id))!.version).toBe(version)
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    const sent = await wakes(id)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.deliveredAt).not.toBeNull()
    expect(deliveredWakes()).toBe(before + 1)
    expect(await deliveryWait(id)).toBeUndefined()
    await merge()
    await finishFlow(id, version, legacy)
    expect((await WorkStream.mustFind(id)).status).toBe('done')
  })

  test('with no free slot the approval is kept, and the delivery participant is told to merge on admission', async () => {
    const { id, version } = await readyStream()
    await park(id)
    await setCap(0)
    const before = deliveredWakes()
    await approve(id, version)
    expect((await WorkStream.mustFind(id)).status).toBe('queued')
    expect(await currentMergeApproval(db, id)).toMatchObject({ headCommit: head })
    expect(await deliveryWait(id)).toBeUndefined()
    let sent = await wakes(id)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.deliveredAt).toBeNull()
    expect(deliveredWakes()).toBe(before)

    await setCap(null)
    const { promoteEligibleQueuedStreams } = await import('../work-streams/admission')
    const promoted = await promoteEligibleQueuedStreams(squadId)
    expect(promoted.map((stream) => stream.id)).toContain(id)
    expect((await WorkStream.mustFind(id)).status).toBe('active')
    sent = await wakes(id)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.deliveredAt).not.toBeNull()
    expect(deliveredWakes()).toBe(before + 1)
    // Admission does not reopen a review that a person already decided.
    expect(await deliveryWait(id)).toBeUndefined()
  })

  test('stale versions and other heads are still refused', async () => {
    const { id, version } = await readyStream()
    await park(id)
    await expect(approve(id, version + 1)).rejects.toThrow('Stale flow version')
    await expect(approve(id, version, setupCommit)).rejects.toMatchObject({ code: REVIEW_CHANGES_UPDATED_CODE })
    await expect(approve(id, version, head, outsider.id)).rejects.toMatchObject({ status: 403 })
    expect(await currentMergeApproval(db, id)).toBeUndefined()
    expect((await WorkStream.mustFind(id)).status).toBe('queued')
  })

  test('paused work is refused, parked or not, and so is work that ended', async () => {
    const pause = { id: randomUUID(), reason: 'Hold', pausedAt: new Date().toISOString() } as never
    for (const status of ['active', 'queued'] as const) {
      const { id, version } = await readyStream()
      await db.update(workStreams).set({ status, pause }).where(eq(workStreams.id, id))
      await expect(approve(id, version)).rejects.toMatchObject({
        status: 409,
        message: 'Work stream is paused; resume before deciding',
      })
      expect(await currentMergeApproval(db, id)).toBeUndefined()
      expect(await deliveryWait(id)).toBeDefined()
    }
    for (const status of ['done', 'canceled'] as const) {
      const { id, version } = await readyStream()
      await db.update(workStreams).set({ status }).where(eq(workStreams.id, id))
      await expect(approve(id, version)).rejects.toMatchObject({
        status: 409,
        message: 'This work has ended, so its merge cannot be approved',
      })
      expect(await currentMergeApproval(db, id)).toBeUndefined()
      expect(await wakes(id)).toHaveLength(0)
    }
  })
})

describe('the approve route', () => {
  test('takes a person session, validates the body and answers refusals with their status and code', async () => {
    const { Hono } = await import('hono')
    const { identityMiddleware } = await import('../../middleware/identity')
    const { workflowsRouter } = await import('../../routes/workflows')
    const { authHeaders } = await import('../../test-utils/rbac')
    const app = new Hono().use('*', identityMiddleware).route('/api/workflows', workflowsRouter)
    const { id, version } = await readyStream()
    const post = (token: string, body: unknown) =>
      app.request(`/api/workflows/runs/${id}/merge-review/approve`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    expect((await post(reviewer.token, { version, headCommit: 'abc' })).status).toBe(400)
    expect((await post(outsider.token, { version, headCommit: head })).status).toBe(403)
    const moved = await post(reviewer.token, { version, headCommit: setupCommit })
    expect(moved.status).toBe(409)
    expect(await moved.json()).toMatchObject({ code: REVIEW_CHANGES_UPDATED_CODE })
    // Parked by admission while the review waited: the route still takes the decision.
    await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, id))
    const approved = await post(reviewer.token, { version, headCommit: head })
    expect(approved.status).toBe(200)
    expect(await approved.json()).toMatchObject({ approved: true, headCommit: head })
    const run = await app.request(`/api/workflows/runs/${id}`, { headers: authHeaders(reviewer.token) })
    expect((await run.json()).mergeReview).toMatchObject({ required: true, approval: { headCommit: head } })
  })
})

describe('changes requested and reopening', () => {
  test('a deciding person requests changes: the work returns, the approval is superseded, and a new review opens', async () => {
    const { id, version } = await readyStream()
    const run = (await getFlow(id))!
    const reviewAttempt = run.state.attempts.at(-1)!
    await advanceFlow(
      id,
      { expectedVersion: version, attemptId: reviewAttempt.id, action: 'rework', feedback: 'Rename the file' },
      randomUUID(),
      { type: 'user', userId: reviewer.id }
    )
    const [sentBack] = await db
      .select()
      .from(workStreamWaits)
      .where(and(eq(workStreamWaits.workStreamId, id), eq(workStreamWaits.resolution, 'sent_back')))
    expect(sentBack?.resolutionNote).toBe('Rename the file')
    expect((await getFlow(id))!.state.status).toBe('running')
  })

  test('an agent refused rework while the merge review is open is told that its reviewers may request changes', async () => {
    const { id, version } = await readyStream()
    const run = (await getFlow(id))!
    const reviewAttempt = run.state.attempts.at(-1)!
    // The builder owns neither the review attempt nor delivery, so it may not send the work back.
    const builder = run.attemptAgents[String(run.state.attempts[0]!.id)]!
    expect(builder).not.toBe(run.attemptAgents[String(reviewAttempt.id)])
    await expect(
      advanceFlow(
        id,
        { expectedVersion: version, attemptId: reviewAttempt.id, action: 'rework', feedback: 'Rename the file' },
        randomUUID(),
        { type: 'agent', agentId: builder, squadId }
      )
    ).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining(
        'a delivery approver while final delivery approval is open, a reviewer of this work stream while its merge review is open (an assigned reviewer when it has any), or a flow manager can request rework.'
      ),
    })
    expect((await getFlow(id))!.version).toBe(version)
  })

  test('rework and reopening supersede an approval', async () => {
    const { id, version } = await readyStream()
    await approve(id, version)
    await db.transaction((tx) => reopenFlow(tx, id))
    expect(await currentMergeApproval(db, id)).toBeUndefined()
  })
})
