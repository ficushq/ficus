// Turns set aside for a person's chat on a parked work stream (services/work-streams/parked-crew.ts),
// driven through the paths parked-crew.test.ts reaches only by changing execution statuses directly:
// the sandbox-recovery endings of a chat turn, and a chat turn run by the real AgentRunner on a
// controlled pi session (normal completion, the requeue of pending messages, Send now, and the
// "Continue." prompt of a person's turn that claimed nothing).
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { and, asc, eq, inArray, like, sql } from 'drizzle-orm'
import {
  workflowDefinitionSchema,
  type MessageMetadata,
  type SessionUsage,
  type WorkflowDefinition,
} from '@ficus/shared'
import {
  db,
  agents,
  agentTypes,
  executionAdmissionReservations,
  executions,
  inbox,
  messages,
  sandboxProvisionRecoveries,
  squads,
  workStreams,
} from '../../db'
import { Agent } from '../../entities/Agent'
import { AgentSession } from '../../entities/AgentSession'
import { AgentType } from '../../entities/AgentType'
import { Execution } from '../../entities/Execution'
import { AgentRunner } from '../../entities/agent-runners/base'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { listen } from '../../lib/infra/local-events'
import { identityMiddleware } from '../../middleware/identity'
import { agentsRouter } from '../../routes/agents'
import { authHeaders, cleanupTestRbac, createTestAdmin, type TestUser } from '../../test-utils/rbac'
import { controlledPiSession } from '../../test-utils/controlled-pi-session'
import { handleControlSignal } from '../execution/control-signals'
import { attemptPickup, setBoxMigratingLockedCheckForTests } from '../execution/pickup'
import { getSession, removeSession } from '../execution/session-state'
import { attachFlow, dispatchFlow, ensureFlowDispatch, getFlow } from '../workflows/execution'
import { executionHeldByParkedStream } from './parked-crew'

const app = new Hono().use('*', identityMiddleware).route('/api/agents', agentsRouter)
const prefix = `parked-runner-${randomUUID()}`
const profile = `${prefix}-profile`
let admin: TestUser
let squadId: string
let competitorId: string

const flow = workflowDefinitionSchema.parse({
  schemaVersion: 1,
  name: 'Parked crew runner',
  participants: { worker: { agentTypeId: profile, session: 'reuse-within-stream' } },
  entry: 'build',
  routing: { mode: 'flexible', returnTo: 'earlier-steps', delegation: 'disabled' },
  limits: { maxDelegations: 0, onLimit: 'request-owner-input' },
  steps: [
    {
      id: 'build',
      participant: 'worker',
      instructions: 'Build.',
      output: 'Change.',
      outcomes: { completed: { next: 'finish' } },
    },
  ],
  completion: { mode: 'deliverable' },
}) as WorkflowDefinition

beforeAll(async () => {
  admin = await createTestAdmin({ prefix, canonicalAdmin: true })
  await db
    .insert(agentTypes)
    .values({ id: profile, name: 'Parked runner worker', model: 'anthropic:claude-sonnet-4-6', systemPrompt: 'Test.' })
  const [squad] = await db
    .insert(squads)
    .values({ name: prefix, purpose: 'Parked crew runner tests', maxConcurrentWorkStreams: 1 })
    .returning()
  squadId = squad!.id
})
beforeEach(async () => {
  await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.squadId, squadId))
  const [competitor] = await db
    .insert(workStreams)
    .values({ squadId, title: `${prefix} competitor`, status: 'active' })
    .returning()
  competitorId = competitor!.id
})
afterAll(async () => {
  const owned = await db.select({ id: agents.id }).from(agents).where(eq(agents.squadId, squadId))
  const ids = owned.map((agent) => agent.id)
  if (ids.length) {
    await db.delete(inbox).where(inArray(inbox.recipientId, ids))
    await db.delete(sandboxProvisionRecoveries).where(inArray(sandboxProvisionRecoveries.agentId, ids))
  }
  await db.delete(workStreams).where(eq(workStreams.squadId, squadId))
  await db.delete(agents).where(eq(agents.squadId, squadId))
  await cleanupTestRbac(prefix)
  await db.delete(squads).where(eq(squads.id, squadId))
  await db.delete(agentTypes).where(like(agentTypes.id, `${prefix}%`))
})

/** A started flow whose worker's assignment turn is queued, parked behind the competitor (cap 1). */
async function parkedStream() {
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, competitorId))
  const id = await db.transaction(async (tx) => {
    const [stream] = await tx.insert(workStreams).values({ squadId, title: prefix, status: 'active' }).returning()
    const run = await attachFlow(tx, stream!, { kind: 'inline', definition: flow })
    await dispatchFlow(tx, stream!, run, [])
    return stream!.id
  })
  await ensureFlowDispatch(id)
  const agentId = (await getFlow(id))!.attemptAgents['1']!
  await db.update(workStreams).set({ status: 'queued' }).where(eq(workStreams.id, id))
  await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, competitorId))
  const [queued] = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'queued')))
  return { id, agentId, held: new Execution(queued!) }
}

async function chatAsPerson(agentId: string, content: string, deliveryMode?: 'steer' | 'follow-up') {
  const response = await app.request(`/api/agents/${agentId}/message`, {
    method: 'POST',
    headers: { ...authHeaders(admin.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, ...(deliveryMode ? { deliveryMode } : {}) }),
  })
  expect(response.status).toBe(200)
}

/** The turn a person's chat opened: queued and marked as started by a person. */
async function openChatTurn(agentId: string) {
  const rows = await db
    .select()
    .from(executions)
    .where(
      and(eq(executions.agentId, agentId), eq(executions.startedByPersonChat, true), eq(executions.status, 'queued'))
    )
  expect(rows).toHaveLength(1)
  return new Execution(rows[0]!)
}

async function statusOf(executionId: string) {
  return (await Execution.mustFind(executionId)).status
}

async function currentReservationOf(agentId: string) {
  const [row] = await db
    .select()
    .from(executionAdmissionReservations)
    .where(
      and(
        eq(executionAdmissionReservations.agentId, agentId),
        sql`${executionAdmissionReservations.state} NOT IN ('released', 'revoked')`
      )
    )
  return row ?? null
}

/** Pickup's verdict, stopping a claim that passes the parked checks before a model would start. */
async function pickupVerdict(executionId: string) {
  setBoxMigratingLockedCheckForTests(async () => true)
  try {
    return await attemptPickup(await Execution.mustFind(executionId))
  } finally {
    setBoxMigratingLockedCheckForTests()
  }
}

/** The agent's queued executions other than `except`. */
async function otherQueuedTurns(agentId: string, except: string[]) {
  const rows = await db
    .select()
    .from(executions)
    .where(and(eq(executions.agentId, agentId), eq(executions.status, 'queued')))
    .orderBy(asc(executions.startedAt))
  return rows.filter((row) => !except.includes(row.id))
}

function captureQueued() {
  const seen: string[] = []
  const off = eventEmitter.on('execution.queued', (data) => {
    seen.push(data.executionId)
  })
  return { seen, off }
}

// ---------------------------------------------------------------------------
// Sandbox-recovery endings: these transitions take no agent queue lock, so the turn set aside for a
// chat turn is settled right after them (Execution.transitionTo -> restoreStrandedSetAsideExecutions).
// ---------------------------------------------------------------------------

/**
 * Run the chat turn and let it take in what the person sent, then suspend it waiting for a sandbox,
 * with the recovery leased to a worker.
 */
async function chatTurnWaitingForSandbox(chat: Execution) {
  await chat.start()
  await db
    .update(messages)
    .set({ pending: false, injectedAt: new Date() })
    .where(and(eq(messages.pending, true), sql`${messages.metadata}->>'executionId' = ${chat.id}`))
  expect(
    await chat.transitionTo({
      kind: 'waiting-sandbox',
      recovery: {
        scope: 'scope',
        sandboxKey: `${prefix}-box`,
        refusalId: randomUUID(),
        errorCode: 'SANDBOX_PROVISION_BUSY',
      },
    })
  ).toBe(true)
  // A turn waits for a sandbox after its runner's startup failed, which revoked its admission lease.
  await db
    .update(executionAdmissionReservations)
    .set({ state: 'revoked' })
    .where(eq(executionAdmissionReservations.executionId, chat.id))
  await db
    .update(sandboxProvisionRecoveries)
    .set({ status: 'leased', leaseOwner: 'worker', claimKind: 'ordinary' })
    .where(eq(sandboxProvisionRecoveries.executionId, chat.id))
  const [recovery] = await db
    .select()
    .from(sandboxProvisionRecoveries)
    .where(eq(sandboxProvisionRecoveries.executionId, chat.id))
  return recovery!.generation
}

for (const ending of ['sandbox-recovery-exhausted', 'sandbox-recovery-cancelled'] as const)
  test(`a chat turn ended by ${ending} gives the held turn back to the queue, still held`, async () => {
    const { id, agentId, held } = await parkedStream()
    await chatAsPerson(agentId, 'Is the box up yet?')
    const chat = await openChatTurn(agentId)
    expect(await statusOf(held.id)).toBe('set-aside')
    const generation = await chatTurnWaitingForSandbox(chat)
    // Waiting for a sandbox is still active: the held turn stays aside.
    expect(await statusOf(held.id)).toBe('set-aside')

    const queued = captureQueued()
    try {
      const ended = await chat.transitionTo(
        ending === 'sandbox-recovery-exhausted'
          ? { kind: ending, generation, leaseOwner: 'worker', error: 'Sandbox provisioning did not recover.' }
          : { kind: ending, generation, leaseOwner: 'worker' }
      )
      expect(ended).toBe(true)
    } finally {
      queued.off()
    }
    expect(await statusOf(chat.id)).toBe(ending === 'sandbox-recovery-exhausted' ? 'failed' : 'stopped')
    // Put back as it was: queued, unmarked, owning the agent's reservation, announced, and held by pickup.
    const back = await Execution.mustFind(held.id)
    expect(back.status).toBe('queued')
    expect(back.startedByPersonChat).toBe(false)
    expect(queued.seen).toContain(held.id)
    expect((await currentReservationOf(agentId))?.executionId).toBe(held.id)
    expect(await pickupVerdict(held.id)).toBe('work-stream-parked')
    expect((await db.select().from(workStreams).where(eq(workStreams.id, id)))[0]!.status).toBe('queued')
    await back.stop()
  })

for (const ending of ['sandbox-recovery-exhausted', 'sandbox-recovery-cancelled'] as const)
  test(`a chat turn ended by ${ending} with automatic rows waiting leaves them a held turn`, async () => {
    const { agentId, held } = await parkedStream()
    // No held turn to set aside, but the assignment's automatic row is still pending.
    await held.stop()
    await chatAsPerson(agentId, 'Hello?')
    const chat = await openChatTurn(agentId)
    const generation = await chatTurnWaitingForSandbox(chat)
    const ended = await chat.transitionTo(
      ending === 'sandbox-recovery-exhausted'
        ? { kind: ending, generation, leaseOwner: 'worker', error: 'Sandbox provisioning did not recover.' }
        : { kind: ending, generation, leaseOwner: 'worker' }
    )
    expect(ended).toBe(true)
    // The automatic row gets a turn of its own, which pickup holds until admission, as when a chat
    // turn is stopped or fails.
    const [next] = await otherQueuedTurns(agentId, [])
    expect(next).toBeDefined()
    expect(next!.startedByPersonChat).toBe(false)
    expect(await pickupVerdict(next!.id)).toBe('work-stream-parked')
    await (await Execution.mustFind(next!.id)).stop()
  })

// ---------------------------------------------------------------------------
// The real AgentRunner on a controlled pi session (no network, the model answered by the test).
// ---------------------------------------------------------------------------

type Fixture = Awaited<ReturnType<typeof controlledPiSession>>

/** The production runner with only its session factory replaced. */
class ControlledRunner extends AgentRunner {
  private readonly completed = Promise.withResolvers<void>()

  constructor(
    execution: Execution,
    agent: Agent,
    agentType: AgentType,
    private readonly fixture: Fixture
  ) {
    super(execution, agent, agentType)
  }

  protected async createSession() {
    return new AgentSession(this.fixture.session)
  }

  protected async onComplete(response: string, metadata: MessageMetadata | undefined, usage: SessionUsage) {
    try {
      await this.completeNormally(response, metadata, usage)
    } finally {
      this.completed.resolve()
    }
  }

  protected override async handleStop(response: string, metadata: MessageMetadata | undefined, usage: SessionUsage) {
    try {
      await super.handleStop(response, metadata, usage)
    } finally {
      this.completed.resolve()
    }
  }

  /** Normal or stopped settlement has finished, including everything after the terminal transition. */
  settled() {
    return this.completed.promise
  }
}

let roots: string[] = []
let fixtures: Fixture[] = []
let runnerAgentIds: string[] = []
afterEach(async () => {
  for (const fixture of fixtures) {
    await fixture.session.abort()
    fixture.session.dispose()
  }
  for (const agentId of runnerAgentIds) removeSession(agentId)
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots = []
  fixtures = []
  runnerAgentIds = []
})

/**
 * Start `turn` as pickup would (the parked checks are covered elsewhere) and run it in the real runner.
 * Resolves once the model has been asked; `fixture.requests[0]` holds what the turn opened with.
 */
async function runTurn(agentId: string, turnId: string) {
  const root = mkdtempSync(join(tmpdir(), 'parked-runner-'))
  roots.push(root)
  const fixture = await controlledPiSession(root)
  fixtures.push(fixture)
  runnerAgentIds.push(agentId)
  const execution = await Execution.mustFind(turnId)
  await execution.start()
  // Direct runner harness: no pickup transaction made a durable runner claim.
  execution.runnerClaimToken = null
  execution.runnerClaimGeneration = null
  const agent = await Agent.mustFind(agentId)
  const runner = new ControlledRunner(execution, agent, await AgentType.mustFind(profile), fixture)
  const running = runner.run()
  await fixture.waitForRequest(1)
  return { runner, fixture, running }
}

/** The text of the last user message in a model request. */
function lastUserText(fixture: Fixture, index: number) {
  const user = fixture.requests[index]!.messages.filter((message) => message.role === 'user').at(-1)
  if (typeof user?.content === 'string') return user.content
  return (user?.content ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('')
}

test('a chat turn run by the runner answers only the person and, on completion, gives the held turn back', async () => {
  const { agentId, held } = await parkedStream()
  const heldRows = await db
    .select({ content: messages.content })
    .from(messages)
    .where(and(eq(messages.pending, true), sql`${messages.metadata}->>'executionId' = ${held.id}`))
  expect(heldRows.length).toBeGreaterThan(0)
  await chatAsPerson(agentId, 'Where are you with this?')
  const chat = await openChatTurn(agentId)
  expect(await statusOf(held.id)).toBe('set-aside')

  const { runner, fixture, running } = await runTurn(agentId, chat.id)
  // The model gets the person's message, not the held assignment.
  const opening = lastUserText(fixture, 0)
  expect(opening).toContain('Where are you with this?')
  for (const row of heldRows) expect(opening).not.toContain(row.content)

  const queued = captureQueued()
  try {
    fixture.reply(0)
    await running
    await runner.settled()
  } finally {
    queued.off()
  }
  expect(fixture.requests).toHaveLength(1)
  expect(await statusOf(chat.id)).toBe('completed')
  // completeNormally ended the turn; the held turn is back, announced, and held by pickup.
  expect(await statusOf(held.id)).toBe('queued')
  expect(queued.seen).toContain(held.id)
  expect((await currentReservationOf(agentId))?.executionId).toBe(held.id)
  expect(await pickupVerdict(held.id)).toBe('work-stream-parked')
  // The held rows are still pending and unclaimed for the held turn.
  const after = await db
    .select()
    .from(messages)
    .where(and(eq(messages.pending, true), sql`${messages.metadata}->>'executionId' = ${held.id}`))
  expect(after.map((row) => row.content).sort()).toEqual(heldRows.map((row) => row.content).sort())
  expect(after.every((row) => row.injectedAt === null)).toBe(true)
  expect(getSession(agentId)).toBeUndefined()
  await (await Execution.mustFind(held.id)).stop()
})

test('a chat turn run by the runner with automatic rows it may not take in queues a held turn for them, spending no retry', async () => {
  const { agentId, held } = await parkedStream()
  // No held turn to set aside, but the assignment's automatic rows are still pending.
  await held.stop()
  const automatic = await db
    .select()
    .from(messages)
    .where(and(eq(messages.agentId, agentId), eq(messages.pending, true), eq(messages.fromPersonChat, false)))
  expect(automatic.length).toBeGreaterThan(0)
  await chatAsPerson(agentId, 'Quick one: which branch?')
  const chat = await openChatTurn(agentId)

  const { runner, fixture, running } = await runTurn(agentId, chat.id)
  const opening = lastUserText(fixture, 0)
  expect(opening).toContain('Quick one: which branch?')
  for (const row of automatic) expect(opening).not.toContain(row.content)
  fixture.reply(0)
  await running
  await runner.settled()

  // requeueIfPendingMessagesRemain took the held-from-chat branch: the chat turn completed and a turn
  // that is not a person's was queued for the rows, which pickup holds until admission.
  expect(await statusOf(chat.id)).toBe('completed')
  const [next] = await otherQueuedTurns(agentId, [])
  expect(next).toBeDefined()
  expect(next!.startedByPersonChat).toBe(false)
  expect(await pickupVerdict(next!.id)).toBe('work-stream-parked')
  // Not treated as stranded: no retry count spent and no delivery warning recorded.
  for (const row of automatic) {
    const [stored] = await db.select().from(messages).where(eq(messages.id, row.id))
    expect(stored!.pending).toBe(true)
    expect(stored!.injectedAt).toBeNull()
    expect((stored!.metadata as MessageMetadata | null)?.strandedPendingRetryCount).toBeUndefined()
  }
  const warnings = await db
    .select()
    .from(messages)
    .where(and(eq(messages.agentId, agentId), like(messages.content, '[System] Pending message delivery%')))
  expect(warnings).toHaveLength(0)
  await (await Execution.mustFind(next!.id)).stop()
})

test("a person's message stranded past the runner's live drain gets the person's own turn; the held turn stays aside until it ends", async () => {
  const { agentId, held } = await parkedStream()
  await chatAsPerson(agentId, 'Look at the logs.')
  const chat = await openChatTurn(agentId)
  const { runner, fixture, running } = await runTurn(agentId, chat.id)
  // A person's message the live drain never saw (written without the created event): still pending
  // when the turn settles, so the runner's stranded requeue runs.
  const [stranded] = await db
    .insert(messages)
    .values({
      agentId,
      role: 'human',
      content: 'And the rollback, please.',
      pending: true,
      fromPersonChat: true,
      metadata: { executionId: chat.id, deliveryMode: 'steer' },
    })
    .returning()
  fixture.reply(0)
  await running
  await runner.settled()

  expect(await statusOf(chat.id)).toBe('completed')
  // The held turn is not put back while a person's message waits for a turn of its own.
  expect(await statusOf(held.id)).toBe('set-aside')
  const [requeued] = await otherQueuedTurns(agentId, [held.id])
  expect(requeued).toBeDefined()
  expect(await executionHeldByParkedStream(requeued!.id, agentId)).toBe(false)
  expect(
    ((await db.select().from(messages).where(eq(messages.id, stranded!.id)))[0]!.metadata as MessageMetadata)
      .strandedPendingRetryCount
  ).toBe(1)

  // That turn runs in the runner, opens with the stranded message only, and gives the held turn back.
  await db.update(executions).set({ startedByPersonChat: true }).where(eq(executions.id, requeued!.id))
  const second = await runTurn(agentId, requeued!.id)
  expect(lastUserText(second.fixture, 0)).toContain('And the rollback, please.')
  expect(lastUserText(second.fixture, 0)).not.toContain('Look at the logs.')
  second.fixture.reply(0)
  await second.running
  await second.runner.settled()
  expect(await statusOf(requeued!.id)).toBe('completed')
  expect(await statusOf(held.id)).toBe('queued')
  expect(await pickupVerdict(held.id)).toBe('work-stream-parked')
  await (await Execution.mustFind(held.id)).stop()
})

test('Send now on a live chat turn stops it in the runner and starts the person turn; the held turn stays held', async () => {
  const { agentId, held } = await parkedStream()
  // The worker's control listener, as in production: Send now's stop reaches the live session.
  const unlisten = await listen('agent_control', (payload) => {
    void handleControlSignal(JSON.parse(payload))
  })
  try {
    await chatAsPerson(agentId, 'Look at the logs.')
    const chat = await openChatTurn(agentId)
    const { runner, fixture, running } = await runTurn(agentId, chat.id)
    // The person interrupts while the model works: the live drain queues it in the session.
    await chatAsPerson(agentId, 'Stop, look at the migration first.')
    await fixture.waitForQueue(1)

    const agent = await Agent.mustFind(agentId)
    expect(await agent.sendQueuedNow({ settleTimeoutMs: 10_000, pollMs: 25 })).toEqual({ ok: true, code: 'started' })
    await running
    await runner.settled()
    expect(await statusOf(chat.id)).toBe('stopped')
    // The interrupt was withdrawn from the stopped session, so the next turn opens with it.
    expect(
      fixture.session.sessionManager
        .getEntries()
        .some((entry) => entry.type === 'message' && JSON.stringify(entry.message).includes('migration first'))
    ).toBe(false)
    // The held turn is not put back while the person's interrupt waits for its turn.
    expect(await statusOf(held.id)).toBe('set-aside')
    const [answer] = await otherQueuedTurns(agentId, [held.id])
    expect(answer).toBeDefined()
    expect(await executionHeldByParkedStream(answer!.id, agentId)).toBe(false)

    // The person turn runs in the runner with the interrupt as its opening prompt, then gives the held
    // turn back to the queue.
    await db.update(executions).set({ startedByPersonChat: true }).where(eq(executions.id, answer!.id))
    const next = await runTurn(agentId, answer!.id)
    expect(lastUserText(next.fixture, 0)).toContain('Stop, look at the migration first.')
    next.fixture.reply(0)
    await next.running
    await next.runner.settled()
    expect(await statusOf(answer!.id)).toBe('completed')
    expect(await statusOf(held.id)).toBe('queued')
    expect(await pickupVerdict(held.id)).toBe('work-stream-parked')
    await (await Execution.mustFind(held.id)).stop()
  } finally {
    await unlisten()
  }
})

test("a person's turn on a parked stream that claimed nothing opens with Continue., not its own text", async () => {
  const { agentId, held } = await parkedStream()
  await held.stop()
  await db
    .update(messages)
    .set({ pending: false, injectedAt: new Date() })
    .where(and(eq(messages.agentId, agentId), eq(messages.pending, true)))
  const agent = await Agent.mustFind(agentId)
  // A person's turn whose own message was cleared before it ran: it claims nothing.
  const turn = await agent.queueExecution({ message: 'Server text that must wait for admission.', personChat: true })
  expect(turn.startedByPersonChat).toBe(true)
  await db.delete(messages).where(and(eq(messages.agentId, agentId), eq(messages.pending, true)))

  const { runner, fixture, running } = await runTurn(agentId, turn.id)
  expect(lastUserText(fixture, 0)).toBe('Continue.')
  expect(JSON.stringify(fixture.requests[0]!.messages)).not.toContain('Server text that must wait')
  fixture.reply(0)
  await running
  await runner.settled()
  expect(await statusOf(turn.id)).toBe('completed')
})

test('the same unclaimed turn on an admitted stream still opens with its own text', async () => {
  const { id, agentId, held } = await parkedStream()
  await held.stop()
  await db
    .update(messages)
    .set({ pending: false, injectedAt: new Date() })
    .where(and(eq(messages.agentId, agentId), eq(messages.pending, true)))
  // Admitted: the stream holds the slot, so the turn is not a person's turn on a parked stream.
  await db.update(workStreams).set({ status: 'done' }).where(eq(workStreams.id, competitorId))
  await db.update(workStreams).set({ status: 'active' }).where(eq(workStreams.id, id))
  const agent = await Agent.mustFind(agentId)
  const turn = await agent.queueExecution({ message: 'Server text for the admitted stream.', personChat: true })
  await db.delete(messages).where(and(eq(messages.agentId, agentId), eq(messages.pending, true)))

  const { runner, fixture, running } = await runTurn(agentId, turn.id)
  expect(lastUserText(fixture, 0)).toContain('Server text for the admitted stream.')
  fixture.reply(0)
  await running
  await runner.settled()
  expect(await statusOf(turn.id)).toBe('completed')
})
