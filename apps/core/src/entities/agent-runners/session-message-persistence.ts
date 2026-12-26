import { randomUUID } from 'crypto'
import type { ContentBlock, SessionUsage, MessageMetadata } from '@ficus/shared'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { StreamBuffer } from '../../services/streaming/buffer'
import { collectedContent, type StreamEventCollector } from '../../services/streaming/events'
import type { Agent } from '../Agent'
import { createLogger } from '../../lib/infra/logger'
import { scheduleTimeout, withDeadline, type Schedule } from '../../lib/infra/deadline'
import { withoutDelta } from '../../services/execution/usage-delta'
import { db } from '../../db'
import { executions, messages } from '../../db/schema'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { refreshChatActivity } from '../../services/squad-activity/event-handlers'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { sessionDeliveryStreamGroup, type SessionDeliveryOwner } from '../../services/agent/pending-delivery'
import { messageEventData } from '../message-event'

const log = createLogger('runner')

/**
 * How long one save may hold up the ones behind it, and with them the end of the run. Longer than
 * the pool takes to replace a dead connection, so it only passes a save whose answer never comes.
 */
export const PERSISTENCE_TASK_DEADLINE_MS = 2 * 60_000

type PersistedMessageEvent = Extract<AgentSessionEvent, { type: 'session_message_persisted' }>

/** The saved assistant row whose tools are still running. */
interface ActiveToolMessage {
  messageId: string
  pendingToolCallIds: Set<string>
  /** Calls that returned, whether or not the session file has their result yet. */
  endedToolCallIds: Set<string>
  /** The row's own blocks, updated live by its tools' events. */
  blocks: ContentBlock[]
  streamGroupId: string
  /** Its place among the run's assistant messages: a late save must not pass for the last one. */
  sequence: number
}

export interface SessionMessagePersistenceDeps {
  executionId: string
  deliveryOwner: SessionDeliveryOwner
  agent: Pick<Agent, 'id' | 'recordMessage' | 'confirmSessionDelivery' | 'update'>
  /** Schedules each save's deadline; tests pass their own clock. */
  schedule?: Schedule
}

export interface SessionMessagePersistenceBindings {
  collector: StreamEventCollector
  buffer: StreamBuffer
  captureUsage: () => SessionUsage
}

/**
 * Owns everything about persisting a live session's messages to the DB:
 * the stream-group ids the frontend reconciles on, the per-group ledger of
 * persisted assistant row ids (enumerated on `done`), the last-persisted
 * assistant snapshot, the active tool-message lifecycle, and — critically —
 * the single serialized promise chain all persistence work runs through
 * (out-of-order DB writes are the failure mode this exists to prevent).
 *
 * The chain can lag behind the live stream, so a chained task must never read
 * or reset the collector: by then it may hold the next message. Each message's
 * blocks are taken from it synchronously, in `enqueuePersistedEvent`.
 *
 * Constructed with the runner (the collector's stream-group closure reads
 * `currentStreamGroupId`), bound to the live session pieces via `attach()`
 * at the top of `run()`.
 */
export class SessionMessagePersistence {
  private readonly streamGroupRunId = randomUUID()
  private streamGroupCounter = 1
  private userEntryId: string | undefined
  /** Persisted assistant row ids per streamGroupId, enumerated on `done`. */
  private readonly turnRowIds = new Map<string, string[]>()
  private chain: Promise<void> = Promise.resolve()
  private bindings: SessionMessagePersistenceBindings | undefined
  private lastPersistedAssistantState:
    { response: string; metadata: MessageMetadata | undefined; messageId: string | undefined } | undefined
  /** Usually one row; more only while an earlier message was saved late. */
  private readonly activeToolMessages = new Set<ActiveToolMessage>()
  /** Results that arrived before the row of their message, which was still being saved. */
  private readonly resultsBeforeRow = new Set<string>()
  private assistantSequence = 0
  /** Set once the run's open calls were marked aborted, for a row that is saved after that. */
  private abortReason: string | undefined
  /** Set by a compaction that did not end the group: the next output starts a new one. */
  private rotateBeforeNextOutput = false

  constructor(private readonly deps: SessionMessagePersistenceDeps) {}

  attach(bindings: SessionMessagePersistenceBindings): void {
    this.bindings = bindings
  }

  get currentStreamGroupId(): string {
    return this.userEntryId
      ? sessionDeliveryStreamGroup(this.deps.executionId, this.userEntryId, this.streamGroupCounter)
      : `${this.deps.executionId}:${this.streamGroupRunId}:${this.streamGroupCounter}`
  }

  rotateStreamGroup(): void {
    this.streamGroupCounter += 1
    this.rotateBeforeNextOutput = false
  }

  /**
   * Start a new stream group when the next assistant output begins, not now: a
   * compaction between turns may be the end of the run, and the run's `done`
   * must still name the group its rows belong to. If more output follows (pi
   * continues for queued or pre-settle messages), it must not extend the
   * pre-compaction group, which the chat renders as one item sorted at its
   * start — above the compaction notice, which would then sit pinned below
   * everything the agent does next.
   */
  rotateStreamGroupBeforeNextOutput(): void {
    this.rotateBeforeNextOutput = true
  }

  /** An assistant message is starting: apply a rotation deferred by {@link rotateStreamGroupBeforeNextOutput}. */
  beginAssistantOutput(): void {
    if (this.rotateBeforeNextOutput) this.rotateStreamGroup()
  }

  recordTurnRowId(messageId: string, key = this.currentStreamGroupId): void {
    const ids = this.turnRowIds.get(key) ?? []
    if (!ids.includes(messageId)) ids.push(messageId)
    this.turnRowIds.set(key, ids)
  }

  currentTurnRowIds(): string[] {
    return this.turnRowIds.get(this.currentStreamGroupId) ?? []
  }

  /**
   * Every persistence side effect goes through this one serialized chain. A task that outlasts its
   * deadline is passed over like a failed one, though it may still finish later. `retry` runs once,
   * in the same place, for a task that is safe to repeat.
   */
  protected enqueue(task: () => Promise<void>, retry?: () => Promise<void>): void {
    const report = (err: unknown) => log.error(`Failed to handle persisted session message:`, err)
    this.chain = this.chain
      .then(() => this.runBounded(task))
      .catch(async (err) => {
        report(err)
        if (retry) await this.runBounded(retry).catch(report)
      })
  }

  private runBounded(task: () => Promise<void>): Promise<void> {
    return withDeadline(
      `Saving a session message of execution ${this.deps.executionId}`,
      PERSISTENCE_TASK_DEADLINE_MS,
      task,
      this.deps.schedule ?? scheduleTimeout
    )
  }

  /**
   * Settles after every task enqueued so far has settled (never rejects —
   * each chain link is caught). The chain is strictly serialized, so awaiting
   * its current tail covers every earlier link; tasks enqueued after this
   * call (including from inside a running task) need a fresh call.
   */
  async waitForAll(): Promise<void> {
    await this.chain
  }

  /** The bound session pieces; throws if used before attach() — a runner wiring bug. */
  protected get bound(): SessionMessagePersistenceBindings {
    if (!this.bindings) throw new Error('SessionMessagePersistence used before attach()')
    return this.bindings
  }

  private lastLatestText: string | undefined

  /**
   * Commit the step's newest text as soon as a text block finishes streaming,
   * well before the step's message row lands (after its tool calls stream), so
   * the squad activity row shows it mid-step. A display-only column on the
   * execution, never a message row: session-file-first persistence, completion
   * inference and the turn ledger only ever see real messages. On the same
   * serialized chain, so it is always older than the step's own message.
   */
  enqueueLatestText(text: string): void {
    if (text === this.lastLatestText) return
    this.lastLatestText = text
    const executionId = this.deps.executionId
    this.enqueue(async () => {
      const updated = await db
        .update(executions)
        .set({ latestText: text, latestTextAt: sql`clock_timestamp()` })
        .where(and(eq(executions.id, executionId), inArray(executions.status, ['running', 'stopping'])))
        .returning({ id: executions.id })
      if (updated.length > 0) refreshChatActivity(executionId)
    })
  }

  /** Chain a persisted-session-message event through the serialized queue. */
  enqueuePersistedEvent(event: PersistedMessageEvent): void {
    const { message } = event
    let blocks: ContentBlock[] = []
    if (message.role === 'assistant') {
      blocks = this.bound.collector.takeMessage(this.getPersistedToolCalls(message))
    } else if (message.role === 'user') {
      this.bound.collector.reset()
    }
    this.enqueue(
      () => this.handleSessionMessagePersisted(event, blocks),
      // Writes the row's whole content again, so repeating it is safe. A lost save of the row itself
      // is not repeated: it may have worked, and a second one would show the message twice.
      message.role === 'toolResult' ? () => this.updatePersistedToolMessage(message.toolCallId) : undefined
    )
  }

  /**
   * A tool returned. pi puts the results of one message into the session file together, once the last
   * of its calls has ended, so this shows a finished call's result while another one still runs.
   */
  enqueueToolEnd(toolCallId: string): void {
    const save = async () => {
      const active = this.activeMessageOf(toolCallId)
      if (!active) return
      active.endedToolCallIds.add(toolCallId)
      const open = [...active.pendingToolCallIds].filter((id) => !active.endedToolCallIds.has(id))
      // With the last call, pi's own results follow at once.
      if (open.length === 0) return
      const content = collectedContent(active.blocks)
      if (content)
        await this.updateToolMessage(active, content.response, this.withoutResults(content.metadata, new Set(open)))
    }
    this.enqueue(save, save)
  }

  /** The last assistant row written this run (updated by tool-result patches too). */
  lastAssistant():
    { response: string; metadata: MessageMetadata | undefined; messageId: string | undefined } | undefined {
    return this.lastPersistedAssistantState
  }

  enqueueCompactionNotice(): void {
    const systemMessageKey = `compaction:${this.currentStreamGroupId}`
    this.enqueue(async () => {
      await this.deps.agent.recordMessage({
        role: 'assistant',
        content: '[System] Context compacted — continuing...',
        // Deliberately NOT stamped with executionId: the completion inference in
        // dead-owner recovery treats an executionId-tagged assistant row as proof
        // the turn produced its response. A compaction notice is a mid-turn system
        // marker, not a response — tagging it would falsely complete (and discard)
        // a turn that compacted and then crashed before answering.
        metadata: { source: 'compaction', systemMessageKey },
      })
    })
  }

  async persistSessionUsage(reason: string): Promise<SessionUsage> {
    // The agent row is a session-cumulative snapshot: never persist a
    // per-execution delta on it, even if the bound capture carried one.
    const sessionUsage = withoutDelta(this.bound.captureUsage())
    await this.deps.agent.update({ sessionUsage }).catch((err) => {
      log.error(`Failed to persist session usage after ${reason}:`, err)
    })
    return sessionUsage
  }

  private async handleSessionMessagePersisted(event: PersistedMessageEvent, blocks: ContentBlock[]): Promise<void> {
    const { message } = event
    if (message.role === 'user') {
      this.bound.buffer.push({ type: 'flush_agent' })
      this.userEntryId = event.entryId
      this.streamGroupCounter = 0
      this.rotateBeforeNextOutput = false
      const identity = {
        executionId: this.deps.executionId,
        streamGroupId: this.currentStreamGroupId,
      }
      if (event.deliveryId) {
        await this.deps.agent.confirmSessionDelivery(event.deliveryId, this.deps.deliveryOwner, event.entryId, identity)
      }
      await this.persistSessionUsage('user message persisted')
      return
    }

    if (message.role === 'assistant') {
      await this.persistAssistantMessage(message, blocks)
      await this.persistSessionUsage('assistant message persisted')
      return
    }

    if (message.role === 'toolResult') {
      await this.updatePersistedToolMessage(message.toolCallId)
      await this.persistSessionUsage('tool result persisted')
    }
  }

  private async persistAssistantMessage(
    message: PersistedMessageEvent['message'],
    blocks: ContentBlock[]
  ): Promise<void> {
    const toolCallIds = this.getPersistedToolCalls(message).map((call) => call.id)
    const flushed = collectedContent(blocks) ?? this.persistedAssistantFromMessage(message)
    if (!flushed) return
    // Only a message that gets a row counts: after an empty one, the row before it is still the last.
    const sequence = ++this.assistantSequence

    const aborted = 'stopReason' in message && message.stopReason === 'aborted'
    const flushedMetadata = aborted
      ? this.markToolCallsAbortedInMetadata(flushed.metadata, new Set(toolCallIds))
      : this.withoutResults(flushed.metadata, new Set(toolCallIds))
    const streamGroupId = this.currentStreamGroupId
    const metadata: MessageMetadata = {
      ...(flushedMetadata ?? {}),
      executionId: this.deps.executionId,
      streamGroupId,
    }
    const saved = await this.deps.agent.recordMessage({
      role: 'assistant',
      content: flushed.response,
      metadata,
    })
    // This may run after the deadline, with newer messages and even this one's results already handled.
    if (sequence === this.assistantSequence)
      this.lastPersistedAssistantState = { response: flushed.response, metadata, messageId: saved.id }
    this.recordTurnRowId(saved.id, streamGroupId)

    if (toolCallIds.length > 0 && !aborted) {
      const pendingToolCallIds = new Set(toolCallIds)
      this.activeToolMessages.add({
        messageId: saved.id,
        pendingToolCallIds,
        endedToolCallIds: new Set(),
        blocks,
        streamGroupId,
        sequence,
      })
      for (const id of toolCallIds) {
        if (!this.resultsBeforeRow.delete(id)) continue
        const save = () => this.updatePersistedToolMessage(id)
        this.enqueue(save, save)
      }
      const { abortReason } = this
      if (abortReason) this.enqueue(() => this.abortActiveToolMessages(abortReason))
    }
  }

  /**
   * The row is saved before its tools' results, which each follow with their own update. When the save
   * lags, the live blocks already hold streamed partial output; saved as a result, it would make an
   * unanswered call look answered (see services/fleet-alerts/overdue-tool-calls.ts).
   */
  private withoutResults(metadata: MessageMetadata | undefined, toolCallIds: Set<string>): MessageMetadata | undefined {
    if (!metadata?.content || toolCallIds.size === 0) return metadata
    return {
      ...metadata,
      content: metadata.content.map((block) =>
        block.type === 'tool_use' && toolCallIds.has(block.toolCall.toolCallId)
          ? { ...block, toolCall: { ...block.toolCall, result: '', isError: false } }
          : block
      ),
    }
  }

  private activeMessageOf(toolCallId: string): ActiveToolMessage | undefined {
    return [...this.activeToolMessages].find((row) => row.pendingToolCallIds.has(toolCallId))
  }

  private async updatePersistedToolMessage(toolCallId: string): Promise<void> {
    const active = this.activeMessageOf(toolCallId)
    if (!active) {
      this.resultsBeforeRow.add(toolCallId)
      return
    }

    const content = collectedContent(active.blocks)
    if (content) await this.updateToolMessage(active, content.response, content.metadata)

    active.pendingToolCallIds.delete(toolCallId)
    if (active.pendingToolCallIds.size === 0) this.activeToolMessages.delete(active)
  }

  /**
   * Save calls that never got a result as aborted. Runs on the chain, after the
   * rows and results already queued, so a lagging save cannot miss the abort.
   * Rejects if the save fails.
   */
  markActiveToolAborted(reason = 'Command aborted'): Promise<void> {
    const run = this.chain.then(() => {
      this.abortReason = reason
      return this.runBounded(() => this.abortActiveToolMessages(reason))
    })
    this.chain = run.catch(() => {})
    return run
  }

  private async abortActiveToolMessages(reason: string): Promise<void> {
    for (const active of [...this.activeToolMessages]) {
      const content = collectedContent(active.blocks)
      if (!content) continue

      // A call that returned keeps its own result.
      const open = new Set([...active.pendingToolCallIds].filter((id) => !active.endedToolCallIds.has(id)))
      const metadata = this.markToolCallsAbortedInMetadata(content.metadata, open, reason)
      await this.updateToolMessage(active, content.response, metadata)
      this.activeToolMessages.delete(active)
    }
  }

  private markToolCallsAbortedInMetadata(
    metadata: MessageMetadata | undefined,
    toolCallIds: Set<string>,
    reason = 'Command aborted'
  ): MessageMetadata | undefined {
    if (!metadata?.content || toolCallIds.size === 0) return metadata

    return {
      ...metadata,
      content: metadata.content.map((block) => {
        if (block.type !== 'tool_use' || !toolCallIds.has(block.toolCall.toolCallId)) return block
        return {
          ...block,
          toolCall: {
            ...block.toolCall,
            result: block.toolCall.result || reason,
            isError: true,
          },
        }
      }),
    }
  }

  /** Rewrite the active row and announce it. A row that is gone or not ours is left alone. */
  private async updateToolMessage(
    active: ActiveToolMessage,
    response: string,
    content: MessageMetadata | undefined
  ): Promise<void> {
    const metadata: MessageMetadata = {
      ...(content ?? {}),
      executionId: this.deps.executionId,
      streamGroupId: active.streamGroupId,
    }
    const updated = await db
      .update(messages)
      .set({ content: response, metadata })
      .where(and(eq(messages.id, active.messageId), eq(messages.agentId, this.deps.agent.id)))
      .returning({ id: messages.id })
    if (updated.length === 0) return

    if (active.sequence === this.assistantSequence)
      this.lastPersistedAssistantState = { response, metadata, messageId: active.messageId }
    eventEmitter.emit(
      'message.updated',
      messageEventData({ id: active.messageId, agentId: this.deps.agent.id, metadata })
    )
  }

  private getPersistedToolCalls(
    message: PersistedMessageEvent['message']
  ): Array<{ id: string; name: string; arguments: unknown }> {
    const content = 'content' in message ? message.content : undefined
    if (!Array.isArray(content)) return []
    return content.flatMap((block) => (block?.type === 'toolCall' && typeof block.id === 'string' ? [block] : []))
  }

  private persistedAssistantFromMessage(
    message: PersistedMessageEvent['message']
  ): { response: string; metadata: MessageMetadata | undefined } | null {
    const content = 'content' in message ? message.content : undefined
    if (typeof content === 'string') return content ? { response: content, metadata: undefined } : null
    if (!Array.isArray(content)) return null

    const response = content
      .filter(
        (block): block is { type: 'text'; text: string } => block?.type === 'text' && typeof block.text === 'string'
      )
      .map((block) => block.text)
      .join('')
    return response ? { response, metadata: undefined } : null
  }
}
