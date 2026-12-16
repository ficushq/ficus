import { apiGet } from './client'
import { ApiRequestError } from './client-errors'

/** Server error code for a direct send refused because the recipient agent is dormant. */
export const AGENT_DORMANT_CODE = 'AGENT_DORMANT'

export const WAKE_OPTION_DESCRIPTION =
  'Send even if the agent is dormant (its work is finished): wakes it and restarts its sandbox'

/**
 * Turn the server's AGENT_DORMANT refusal into an actionable CLI message; any other error is
 * returned unchanged. The agent's name comes from a normal permission-checked read, so the
 * message shows nothing the caller could not already see; without access it shows the id only.
 */
export async function explainDormantRecipient(error: unknown, agentId: string): Promise<unknown> {
  if (!(error instanceof ApiRequestError) || error.code !== AGENT_DORMANT_CODE) return error
  const agent = await apiGet<{ id?: string; metadata?: { name?: string } | null }>(
    `/api/agents/${encodeURIComponent(agentId)}`
  ).catch(() => null)
  const shortId = (agent?.id ?? agentId).slice(0, 8)
  const name = agent?.metadata?.name
  return new Error(
    `Agent ${shortId}${name ? ` (${name})` : ''} is dormant. Its work is finished; sending will wake it and ` +
      'restart its sandbox. Re-run with --wake to send anyway.'
  )
}

/** Server error code for `squad unspawn` of an agent that is already dormant. */
export const AGENT_ALREADY_DORMANT_CODE = 'AGENT_ALREADY_DORMANT'

/** The next step for a dormant agent that delete and unspawn refuse: remove it and its box now. */
export function removeDormantHint(agentId: string): string {
  return (
    `To remove it and its box now instead of waiting for dormant retention, preview with ` +
    `ficus agent remove-dormant ${agentId} --dry-run, then run it without --dry-run (requires system:cleanup).`
  )
}

/**
 * `squad unspawn` of a dormant agent: the server refuses with AGENT_ALREADY_DORMANT. Say what that
 * means and point at remove-dormant; any other error is returned unchanged.
 */
export function explainUnspawnDormant(error: unknown, agentId: string): unknown {
  if (!(error instanceof ApiRequestError) || error.code !== AGENT_ALREADY_DORMANT_CODE) return error
  return new Error(
    `Agent ${agentId.slice(0, 8)} is already dormant: its compute is stopped and its box is kept until dormant ` +
      `retention removes it. ${removeDormantHint(agentId)}`
  )
}

/**
 * `agent delete` refuses squad agents. When the refused agent is dormant, add the remove-dormant
 * step to the server's reason; any other error (or an agent that is not dormant) is unchanged.
 * The status comes from a normal permission-checked read, so nothing new is revealed.
 */
export async function explainDeleteDormant(error: unknown, agentId: string): Promise<unknown> {
  if (!(error instanceof ApiRequestError) || error.status !== 400) return error
  const agent = await apiGet<{ id?: string; status?: string }>(`/api/agents/${encodeURIComponent(agentId)}`).catch(
    () => null
  )
  if (agent?.status !== 'dormant') return error
  const id = agent.id ?? agentId
  return new Error(`${error.message}. Agent ${id.slice(0, 8)} is dormant. ${removeDormantHint(id)}`)
}
