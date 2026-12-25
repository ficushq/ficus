import { eq, inArray } from 'drizzle-orm'
import { RECOVERY_MANAGER_CYCLES, workStreamTitle, type RecoveryAction } from '@ficus/shared'
import { db, users, workStreams } from '../../db'
import { createLogger } from '../../lib/infra/logger'
import type { DbHandle } from '../work-streams/waits'
import { recoverySummary } from './policy'
import { recoveryRecipients } from './recipients'
import type { RecoveryRecord } from './store'

const log = createLogger('recovery-decision')

/** Who may decide a held record now, and what they may choose. Describes `decideRecovery`; grants nothing. */
export interface RecoveryDecisionView {
  target: 'manager' | 'owner'
  managerAgentId: string | null
  ownerUserIds: string[]
  squadId?: string
  /** Prose naming the decider. */
  decidedBy: string
  actions: RecoveryAction[]
  /** A stream hold no current attempt owns: Stop retires it, Continue is refused. */
  unbound: boolean
}

/** `owned`: whether a current attempt (or a standalone agent) still owns the record. */
export async function recoveryDecisionView(
  record: RecoveryRecord,
  owned: boolean,
  executor: DbHandle = db
): Promise<RecoveryDecisionView> {
  const audience = await recoveryRecipients(record, executor)
  const { target, managerAgentId, ownerUserIds, squadId } = audience
  const unbound = record.workStreamId !== null && !owned
  const waiting = ['waiting-manager', 'waiting-owner'].includes(record.state.state)
  const actions: RecoveryAction[] = []
  if (owned && (target === 'owner' || record.state.managerCycles < RECOVERY_MANAGER_CYCLES)) actions.push('continue')
  if (unbound || waiting) actions.push('stop')
  if (target === 'manager' && record.state.state === 'waiting-manager') actions.push('forward')
  return {
    target,
    managerAgentId,
    ownerUserIds,
    squadId,
    decidedBy:
      target === 'manager' ? `the squad manager (agent ${managerAgentId})` : await people(ownerUserIds, executor),
    actions,
    unbound,
  }
}

async function people(userIds: string[], executor: DbHandle): Promise<string> {
  if (!userIds.length) return 'an authorized person, but no eligible one could be found'
  const rows = await executor
    .select({ id: users.id, name: users.displayName })
    .from(users)
    .where(inArray(users.id, userIds))
  const names = userIds.map((id) => rows.find((row) => row.id === id)?.name || `user ${id}`)
  const listed = names.slice(0, 3).join(', ')
  const more = names.length > 3 ? ` and ${names.length - 3} more` : ''
  return names.length === 1 ? `a person: ${listed}` : `one of these people: ${listed}${more}`
}

const ACTION_TEXT: Record<RecoveryAction, string> = {
  continue: 'Continue',
  stop: 'Stop',
  forward: 'forward to the owner',
}

/** The one sentence every surface uses to say who decides and what they may choose. */
export function recoveryDecisionText(view: RecoveryDecisionView): string {
  const actions = view.actions.map((action) => ACTION_TEXT[action])
  const choice = actions.length > 1 ? `${actions.slice(0, -1).join(', ')} or ${actions.at(-1)}` : actions[0]
  const only = view.target === 'owner' ? ' No agent can decide it, including the squad manager.' : ''
  const stopOnly = view.unbound ? ' No current flow attempt owns this hold; Stop retires it and keeps its counts.' : ''
  return `It is decided by ${view.decidedBy}. Accepted now: ${choice ?? 'nothing'}.${only}${stopOnly}`
}

/**
 * Tell the squad manager and the stream's owner agent, once each, that a stream hold opened or that
 * someone else must now decide it. The manager who decides gets the decision request instead. A
 * hold recorded before its wait opens is announced right away, and again with the wait to decide:
 * nothing guarantees that the held agent runs again soon. A new wait or a new decider is a new
 * notice; later failures on the same hold are not. The notice carries facts only; `decideRecovery`
 * alone authorizes.
 */
export async function sendRecoveryHoldNotices(
  record: RecoveryRecord,
  view: RecoveryDecisionView,
  { managerAsked }: { managerAsked: boolean }
): Promise<void> {
  if (!record.workStreamId) return
  const [stream] = await db.select().from(workStreams).where(eq(workStreams.id, record.workStreamId))
  if (!stream || ['done', 'canceled'].includes(stream.status)) return
  const { Squad } = await import('../../entities/Squad')
  const manager = (await Squad.find(stream.squadId))?.managerAgentId
  const recipients = new Set([manager, stream.ownerAgentId].filter((id): id is string => Boolean(id)))
  // The held agent has the refusal itself, and cannot act on a notice.
  recipients.delete(record.agentId)
  if (managerAsked && manager) recipients.delete(manager)
  const scope = !record.waitId
    ? `Its wait is not open yet: it opens when the agent's next call or run is refused, and the hold can be decided from then on. Until then, \`ficus workstream flow ${stream.id}\` shows the hold while the agent has current work in the stream.`
    : view.unbound || record.flowAttemptId == null
      ? 'It holds the whole work stream, including its other participants.'
      : `It holds flow attempt ${record.flowAttemptId}.`
  const { InboxMessage } = await import('../../entities/InboxMessage')
  for (const recipientId of recipients) {
    try {
      await InboxMessage.sendOnce(
        {
          recipientType: 'agent',
          recipientId,
          senderType: 'system',
          wakeEligible: true,
          subject: `Recovery hold on work stream ${workStreamTitle(stream)}`,
          content: [
            `Agent ${record.agentId} is held in work stream ${workStreamTitle(stream)} (${stream.id}) by recovery ${record.id}, version ${record.version}${record.waitId ? `, through wait ${record.waitId}` : ''}. ${scope}`,
            recoverySummary(record.state, { unbound: view.unbound }).text,
            recoveryDecisionText(view),
            ...(record.waitId && view.target === 'manager' && recipientId === manager
              ? [
                  `You decide it: \`ficus workstream resolve-input ${stream.id} ${record.waitId}\` with the action and expectedVersion ${record.version}.`,
                ]
              : []),
            'This notice grants no authority: it does not let its reader decide the hold unless named above, or bypass it through another agent.',
          ].join('\n\n'),
          metadata: {
            source: 'recovery-hold-opened',
            recoveryId: record.id,
            agentId: record.agentId,
            squadId: stream.squadId,
            workStreamId: stream.id,
            workStreamNumber: stream.number,
            waitId: record.waitId,
            decidedBy: view.target,
          },
        },
        `recovery-hold:${record.id}:${record.waitId ?? 'unopened'}:${view.target}:${recipientId}`
      )
    } catch (error) {
      // One unavailable recipient must not silence the others or the decision itself.
      log.error(`Could not notify agent ${recipientId} of recovery hold ${record.id}`, error)
    }
  }
}
