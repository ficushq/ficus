import {
  cancelClaimedUserMessages,
  updateClaimedMessage,
  withdrawClaimedInterrupts,
  type PendingMessageOperation,
  type PendingMessageResult,
} from '../agent/pending-message-control'
import {
  beginTransitionalOperation,
  endTransitionalOperation,
  getSession,
  isSessionHeldFor,
  removeSession,
  type ActiveSession,
} from './session-state'
import type { EventMap } from '@ficus/shared'
import { disposePrecompactionController } from '../agent/precompaction/registry'
import { eventEmitter } from '../../lib/infra/event-emitter'
import { findSessionFile, getSessionDir } from '../../lib/infra/session-files'
import { AgentSession } from '../../entities/AgentSession'
import { Agent } from '../../entities/Agent'
import { writeFileSync } from 'fs'
import { createLogger } from '../../lib/infra/logger'
import { scheduleTimeout, withDeadline, type Schedule } from '../../lib/infra/deadline'

const log = createLogger('control')

// Timeout for transitional state completion (ms)
export const TRANSITION_TIMEOUT_MS = 10000

/**
 * Handle control signals from the API (stop/abort-tool/clear-queue/compact/reset).
 * Called by the worker when it receives a message on the agent_control channel.
 *
 * For stop: sets transitional status and aborts the session.
 * The runner's onComplete (via agent_end) handles finalization.
 */
export async function handleControlSignal(
  payload: {
    action: string
    agentId: string
    message?: string
    executionId?: string
    messageId?: string
    requestId?: string
    expiresAt?: number
    operation?: PendingMessageOperation
    /** Stop from Send now: the queued interrupts open the next turn, after the interrupt notice. */
    releaseQueuedInterrupts?: boolean
  },
  /** Schedules a stop's time limits; tests pass their own clock. */
  schedule: Schedule = scheduleTimeout
): Promise<void> {
  const active = getSession(payload.agentId)

  switch (payload.action) {
    case 'update-pending-message': {
      if (
        !active ||
        active.executionId !== payload.executionId ||
        !payload.messageId ||
        !payload.requestId ||
        !payload.expiresAt ||
        !payload.operation ||
        !['cancel', 'steer', 'follow-up'].includes(payload.operation)
      )
        return
      let result: PendingMessageResult = 'unavailable'
      try {
        result = await updateClaimedMessage({
          agentId: payload.agentId,
          messageId: payload.messageId,
          executionId: active.executionId,
          operation: payload.operation,
          session: active.session,
          stillOwned: () => getSession(payload.agentId) === active,
          expiresAt: payload.expiresAt,
        })
      } catch (error) {
        log.error('Could not update pending message', error)
      }
      eventEmitter.emit('agent.queue-message-updated', {
        agentId: payload.agentId,
        executionId: active.executionId,
        messageId: payload.messageId,
        requestId: payload.requestId,
        result,
      })
      return
    }
    case 'abort-tool': {
      // Only the owner of this exact run answers; the API's timeout covers a worker that is gone.
      if (!active || (payload.executionId && active.executionId !== payload.executionId)) return
      if (payload.expiresAt && Date.now() >= payload.expiresAt) return
      // `pi.isBashRunning` says nothing here: pi sets it only for commands a person runs through pi.
      const outcome = active.abortTools?.() ?? { code: 'no_tool_running' as const }
      const tools = outcome.code === 'aborting' ? outcome.tools : []
      log.info(`abort-tool: agentId=${payload.agentId} outcome=${outcome.code} tools=${tools.join(',') || 'none'}`)
      if (payload.requestId)
        eventEmitter.emit('agent.tool-abort-answered', {
          agentId: payload.agentId,
          executionId: active.executionId,
          requestId: payload.requestId,
          code: outcome.code,
          tools,
        })
      return
    }

    case 'clear-queue': {
      // Broadcasts may only clear the live owner, never a replacement execution.
      if (
        !active ||
        (payload.executionId && active.executionId !== payload.executionId) ||
        (payload.expiresAt && Date.now() >= payload.expiresAt)
      )
        return
      const owned = true
      const correlation = { requestId: payload.requestId, executionId: payload.executionId }
      let cleared = 0
      let deleted = 0
      try {
        // Only user-sent messages are cleared: cancel the ones this session holds one at a
        // time (each waits for any concurrent per-message edit), so inbox and monitor
        // deliveries already in the SDK queue stay there. Then delete unclaimed rows.
        cleared = await cancelClaimedUserMessages({
          agentId: payload.agentId,
          executionId: active.executionId,
          session: active.session,
          stillOwned: () => getSession(payload.agentId) === active,
          expiresAt: payload.expiresAt ?? Date.now() + TRANSITION_TIMEOUT_MS,
        })
        const agent = await Agent.find(payload.agentId)
        deleted = cleared + ((await agent?.deletePendingMessages({ unclaimedOnly: true })) ?? 0)
        log.info(
          `clear-queue: agentId=${payload.agentId} owned=${owned} cleared ${cleared} from SDK queue, deleted ${deleted} from DB`
        )
        eventEmitter.emit('agent.queue-cleared', {
          agentId: payload.agentId,
          cleared,
          deleted,
          owned,
          ok: true,
          ...correlation,
        })
      } catch (error) {
        // Ack the failure rather than staying silent: a reported failure is
        // recoverable (the user retries), a silent one is not (the API waits,
        // then lies).
        log.error(`clear-queue: agentId=${payload.agentId} owned=${owned} failed`, error)
        eventEmitter.emit('agent.queue-cleared', {
          agentId: payload.agentId,
          cleared,
          deleted,
          owned,
          ok: false,
          code: 'worker_error',
          ...correlation,
        })
      }
      return
    }

    case 'stop': {
      // A delayed stop from before resume must never abort the replacement turn.
      if (active && payload.executionId && active.executionId !== payload.executionId) return
      if (!active) {
        // No active session — the execution might be orphaned (worker crashed)
        // or in a race condition where the session hasn't started yet.
        // Directly complete the transition since there's nothing to abort.
        log.warn(`stop: No active session for agent ${payload.agentId}, completing transition directly`)
        const agent = await Agent.find(payload.agentId)
        const execution = await agent?.getActiveExecution()
        if (execution?.status === 'stopping' && (!payload.executionId || execution.id === payload.executionId)) {
          await execution.stop()
          log.info(`stop: Completed stopping → stopped for agent ${payload.agentId}`)
        }
        return
      }

      // Active session found — abort it and set up a fallback timeout. The runner's settled-run handler
      // should complete the transition, but if it doesn't (e.g., SDK bug, race
      // condition), the timeout ensures we don't stay stuck in the transitional state.
      if (payload.releaseQueuedInterrupts) {
        try {
          const withdrawn = await withdrawClaimedInterrupts({
            agentId: payload.agentId,
            executionId: active.executionId,
            session: active.session,
          })
          if (withdrawn > 0) log.info(`stop: Withdrew ${withdrawn} queued interrupt(s) for agent ${payload.agentId}`)
        } catch (error) {
          // Delivery order is cosmetic next to the stop itself: abort regardless.
          log.error(`stop: Could not withdraw queued interrupts for agent ${payload.agentId}`, error)
        }
      }
      log.info(`stop: Aborting session for agent ${payload.agentId}`)
      if (active.session.pi.isBashRunning) {
        active.session.pi.abortBash()
      }
      // It waits until the session is idle, which a session with a stuck step never is.
      await withDeadline(
        `Aborting the session of agent ${payload.agentId}`,
        TRANSITION_TIMEOUT_MS,
        () => active.session.pi.abort(),
        schedule
      ).catch((error) => log.warn('stop: The session did not become idle:', error))

      // Set up fallback timeout to ensure transition completes
      schedule(() => void completeStuckStop(payload.agentId, active), TRANSITION_TIMEOUT_MS)

      return
    }

    case 'compact': {
      // Manual compaction for idle agents - creates temporary session
      // API already set status to 'compacting', we just need to do the work
      log.info(`compact: agentId=${payload.agentId}`)

      // Get agent first - if not found, nothing to do
      const agent = await Agent.find(payload.agentId)
      if (!agent) {
        log.error(`compact: Agent ${payload.agentId} not found`)
        return
      }

      beginTransitionalOperation(payload.agentId, 'compact')

      let compactionResult: 'success' | 'no-session' | 'error' = 'error'
      let errorMessage: string | undefined

      try {
        // Check if session file exists
        const sessionDir = getSessionDir(payload.agentId)
        const sessionFile = findSessionFile(sessionDir)
        if (!sessionFile) {
          log.info(`compact: No session history to compact for agent ${payload.agentId}`)
          compactionResult = 'no-session'
          return
        }

        const agentType = await agent.getAgentType()
        if (!agentType) {
          log.error(`compact: Agent type ${agent.agentTypeId} not found`)
          errorMessage = 'Agent type not found'
          return
        }

        // Create temporary session for compaction
        const session = await AgentSession.create({
          model: await agent.getEffectiveModelSpec(),
          // Use non-empty string just to avoid Pi adding its own system
          // prompt—doesn't really matter as it won't be used for compaction.
          systemPrompt: ' ',
          storage: { agentId: payload.agentId },
          // This throwaway session exists only to run one compaction; wiring the
          // background pre-compaction controller would spuriously start (and
          // immediately abort) a bake when the over-threshold session loads.
          precompaction: false,
          usage: {
            feature: 'compaction',
            attribution: () => ({ agentId: payload.agentId, squadId: agent.squadId }),
          },
        })

        // Run compaction
        await session.pi.compact(payload.message)
        // Persist a fresh usage snapshot from the now-compacted session so the UI
        // reflects the reduced context immediately. Manual compaction has no
        // settling turn to write usage the way the runner path does, so without
        // this the agent keeps displaying its stale pre-compaction usage.
        await agent.update({ sessionUsage: session.captureUsage() })
        log.info(`compact: Compaction completed for agent ${payload.agentId}`)
        compactionResult = 'success'
      } catch (error) {
        log.error(`compact: Failed for agent ${payload.agentId}:`, error)
        errorMessage = error instanceof Error ? error.message : String(error)
      } finally {
        // Add system message indicating compaction result
        let systemMessage: string
        switch (compactionResult) {
          case 'success':
            systemMessage = '[System] Context compacted successfully.'
            break
          case 'no-session':
            systemMessage = '[System] No session history to compact.'
            break
          case 'error':
            systemMessage = `[System] Compaction failed${errorMessage ? `: ${errorMessage}` : ''}`
            break
        }
        await agent.recordMessage({
          role: 'assistant',
          content: systemMessage,
          metadata: { isSystem: true },
        })

        endTransitionalOperation(payload.agentId)

        // Reset status to idle
        await agent.finishCompaction()
      }
      return
    }

    case 'reset': {
      // Reset session history for idle agents - calls newSession() with no options
      log.info(`reset: agentId=${payload.agentId}`)

      const agent = await Agent.find(payload.agentId)
      if (!agent) {
        log.error(`reset: Agent ${payload.agentId} not found`)
        return
      }

      beginTransitionalOperation(payload.agentId, 'reset')

      try {
        const agentType = await agent.getAgentType()
        if (!agentType) {
          log.error(`reset: Agent type ${agent.agentTypeId} not found`)
          await agent.recordMessage({
            role: 'assistant',
            content: '[System] Session reset failed: Agent type not found',
            metadata: { isSystem: true },
          })
          return
        }

        // Create temporary session to call newSession()
        const { pi: session } = await AgentSession.create({
          model: await agent.getEffectiveModelSpec(),
          systemPrompt: ' ',
          storage: { agentId: payload.agentId },
          // Throwaway session: never wire the background controller (it would
          // rebind the live registry controller's deps to this emptied branch).
          precompaction: false,
        })

        // Reset the session to generate a new session file format.
        const sessionFile = session.sessionManager.newSession()
        if (!sessionFile) {
          throw new Error('newSession() returned false')
        }

        // Write an empty file to the session file to create it so it gets
        // chosen by the next execution.
        const header = session.sessionManager.getHeader()
        if (!header) {
          throw new Error('header is undefined')
        }
        writeFileSync(sessionFile, JSON.stringify(header) + '\n')

        log.info(`reset: Session reset completed for agent ${payload.agentId}`)

        // Workflow assignments skip context an agent's session already holds; a reset forgets it.
        const metadata = (agent.metadata ?? {}) as Record<string, unknown>
        await agent.update({
          metadata: { ...metadata, sessionResetCount: Number(metadata.sessionResetCount ?? 0) + 1 },
        })

        // Reset context usage to zero (keep stats for historical tracking)
        if (agent.sessionUsage?.context) {
          await agent.update({
            sessionUsage: {
              ...agent.sessionUsage,
              context: {
                ...agent.sessionUsage.context,
                tokens: 0,
                percent: 0,
              },
            },
          })
        }

        // Add system message indicating reset
        await agent.recordMessage({
          role: 'assistant',
          content: '[System] Session history reset.',
          metadata: { isSystem: true },
        })
      } catch (error) {
        log.error(`reset: Failed for agent ${payload.agentId}:`, error)
        await agent.recordMessage({
          role: 'assistant',
          content: `[System] Session reset failed: ${error instanceof Error ? error.message : String(error)}`,
          metadata: { isSystem: true },
        })
      } finally {
        disposePrecompactionController(payload.agentId)
        endTransitionalOperation(payload.agentId)
        await agent.finishReset()
      }
      return
    }

    default:
      if (active) await active.session.pi.abort()
  }
}

/** Complete a stop that `active` did not settle in time. */
export async function completeStuckStop(agentId: string, active: ActiveSession): Promise<void> {
  try {
    const agent = await Agent.find(agentId)
    const execution = await agent?.getActiveExecution()
    if (!execution || execution.id !== active.executionId || execution.status !== 'stopping') return

    if (getSession(agentId)?.executionId === active.executionId) {
      log.warn(`stop: Force-removing still-active session after transition timeout for agent ${agentId}`)
      try {
        await active.stopStuckSession?.()
      } catch (error) {
        log.error(`stop: Could not finish the stuck session of agent ${agentId}:`, error)
      }
      if (getSession(agentId)?.executionId === active.executionId) removeSession(agentId)
      await execution.reload()
      if (execution.status !== 'stopping') return
    } else {
      log.warn(`stop: Fallback completing stuck transition for agent ${agentId}`)
    }
    await execution.stop()
  } catch (err) {
    log.error(`stop: Fallback transition failed for agent ${agentId}:`, err)
  }
}

/**
 * Switch this worker's live session for an agent to its configured model now
 * (`agent.model-apply-requested`). Every worker receives the request; only the one
 * holding that exact execution answers, so the API's timeout, not a false "no
 * session" from another worker, decides when nobody owns it.
 */
export async function handleModelApplyRequest(request: EventMap['agent.model-apply-requested']): Promise<void> {
  const { agentId, executionId, requestId, expiresAt } = request
  if (Date.now() >= expiresAt) return
  const ack = (result: Omit<EventMap['agent.model-applied'], 'agentId' | 'executionId' | 'requestId'>) =>
    eventEmitter.emit('agent.model-applied', { agentId, executionId, requestId, ...result })
  const active = getSession(agentId)
  if (!active || active.executionId !== executionId) {
    if (isSessionHeldFor(agentId, executionId)) ack({ ok: false, code: 'no_session' })
    return
  }
  if (!active.applyModel) {
    ack({ ok: false, code: 'no_session' })
    return
  }
  try {
    const agent = await Agent.mustFind(agentId, { eager: false })
    const result = await active.applyModel(await agent.getEffectiveModelSpec())
    ack({
      ok: true,
      code: result.switched ? 'switched' : 'unchanged',
      selectedModel: result.selected,
      ...(result.previous ? { previousModel: result.previous } : {}),
    })
    if (result.switched) eventEmitter.emit('agent.updated', { agentId: agent.id, squadId: agent.squadId })
  } catch (error) {
    log.error(`apply-model: agentId=${agentId} failed`, error)
    ack({ ok: false, code: 'error', error: error instanceof Error ? error.message : String(error) })
  }
}
