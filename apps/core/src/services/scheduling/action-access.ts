import type { ScheduleAction, ScheduleScopeType } from '@ficus/shared'
import { Agent } from '../../entities/Agent'
import { InboxMessage } from '../../entities/InboxMessage'
import { Squad } from '../../entities/Squad'
import { hasPermission, resolveActingUser, type Identity } from '../rbac'

interface ActionScope {
  scopeType: ScheduleScopeType
  scopeId: string
}

/** A squad agent's own authority; an agent acting for a person has that person's instead. */
async function squadAgent(identity: Identity): Promise<Agent | null> {
  if (identity.type !== 'agent' || (await resolveActingUser(identity))) return null
  return Agent.find(identity.agentId)
}

function refusal(sender: Agent | null, reason: string): string {
  const advice =
    sender && sender.agentTypeId !== 'manager'
      ? 'Ask your manager to schedule or run it instead (notify_contact or inbox).'
      : 'Ask an admin for access.'
  return `Forbidden: ${reason} ${advice}`
}

/**
 * Why `identity` may not write this action into a schedule, or null when it may. A schedule runs
 * with no caller of its own, so its author must be able to do the same thing directly: the
 * permissions of `POST /workstreams`, `POST /squads/:id/spawn` and `POST /inbox`, checked in the
 * squad where the action takes effect, plus the inbox rules on which agents may message each other.
 * The caller also authorizes a named workflow preset (`authorizeWorkflowSource`).
 */
export async function scheduleActionRefusal(
  identity: Identity,
  scope: ActionScope,
  action: ScheduleAction
): Promise<string | null> {
  return actionRefusal(identity, scope, action, await squadAgent(identity), true)
}

/**
 * Why `identity` may not make a stored action run (trigger, enable or retime it), or null when it
 * may. Someone allowed to do so wrote the action, so people and system tokens need only the
 * `schedules:*` permission they were granted. A squad agent also needs the action's permission:
 * its role carries `schedules:*` for its reminders, not to start work it may not start itself.
 */
export async function scheduleRunRefusal(
  identity: Identity,
  scope: ActionScope,
  action: ScheduleAction
): Promise<string | null> {
  const sender = await squadAgent(identity)
  return sender ? actionRefusal(identity, scope, action, sender, false) : null
}

async function actionRefusal(
  identity: Identity,
  scope: ActionScope,
  action: ScheduleAction,
  sender: Agent | null,
  writesAction: boolean
): Promise<string | null> {
  if (action.type === 'inbox_message') return messageRefusal(identity, scope, action.target, sender, writesAction)
  const [permission, effect] =
    action.type === 'spawn_agent'
      ? ['agents:create', 'creates an agent']
      : ['workstreams:create', 'creates a work stream']
  const squadId = scope.scopeType === 'squad' ? scope.scopeId : (await Agent.find(scope.scopeId))?.squadId
  if (squadId && (await hasPermission(identity, permission, squadId))) return null
  return refusal(sender, `this schedule ${effect}, which needs the ${permission} permission in its squad.`)
}

async function messageRefusal(
  identity: Identity,
  scope: ActionScope,
  target: Extract<ScheduleAction, { type: 'inbox_message' }>['target'],
  sender: Agent | null,
  writesAction: boolean
): Promise<string | null> {
  const recipientId = target.type === 'agent' ? target.agentId : (await Squad.find(scope.scopeId))?.managerAgentId
  const recipient = recipientId ? await Agent.find(recipientId) : null
  // Reference validation reports a missing recipient.
  if (!recipient) return null
  // A reminder to itself is always an agent's own business.
  if (sender?.id === recipient.id) return null

  // As for a direct send, an agent writes with its own squad's grant, and the rules below decide
  // whom it reaches. Scheduled messages are system-authored, which a token needs inbox:system for.
  const permission = identity.type === 'system' ? 'inbox:system' : 'inbox:write'
  const squadId = sender ? sender.squadId : recipient.squadId
  if (!(await hasPermission(identity, permission, squadId ?? undefined)))
    return refusal(sender, `this schedule sends an inbox message, which needs the ${permission} permission.`)

  const rule = sender && writesAction ? await InboxMessage.agentMessageRefusal(sender, recipient) : null
  return rule && refusal(sender, `inbox:write does not let you message this agent, on a schedule or directly. ${rule}.`)
}
