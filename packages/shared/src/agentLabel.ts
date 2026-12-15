/**
 * How an agent is identified in the UI.
 *
 * An agent has a short, stable, unique-per-squad NAME (the "who") and a self-set PURPOSE (the
 * "what"). For humans the purpose leads; the name is the secondary handle that also appears in
 * inbox messages and in how agents refer to each other. Render them together so the two identity
 * systems line up instead of competing.
 */
export interface AgentLabelParts {
  /** Shown prominently: the purpose if set, else the name, else a type fallback. */
  primary: string
  /** Shown alongside `primary`: the name, but only when the purpose is what's leading. */
  secondary?: string
}

export interface AgentLabelInput {
  name?: string | null
  purpose?: string | null
  agentTypeId?: string | null
  /** Used when neither purpose nor name is set. Defaults to agentTypeId, then "Agent". */
  fallback?: string
}

export function agentLabelParts(input: AgentLabelInput): AgentLabelParts {
  const name = input.name?.trim() || undefined
  const purpose = input.purpose?.trim() || undefined
  const fallback = input.fallback?.trim() || input.agentTypeId?.trim() || 'Agent'

  if (purpose) {
    // Purpose leads; keep the name as the secondary handle (unless it's redundant with the purpose).
    return { primary: purpose, secondary: name && name !== purpose ? name : undefined }
  }
  return { primary: name ?? fallback }
}

/** An agent type as people read it: "engineer" → "Engineer", "general-purpose" → "General Purpose". */
export function agentTypeLabel(agentTypeId: string | null | undefined): string {
  const id = agentTypeId?.trim()
  if (!id) return 'Agent'
  return id
    .split(/[-_]/)
    .map((word) => (word ? word[0]!.toUpperCase() + word.slice(1) : word))
    .join(' ')
}

/** The built-in general-purpose type: not a role, so people read it as "General Purpose agent". */
export const GENERAL_AGENT_TYPE_ID = 'general'

/**
 * An agent type as a noun for one agent: its configured name (`AgentType.name`) when known, else the
 * title-cased id ("Engineer"). The built-in general type is not a role, so it reads "General Purpose
 * agent" (or "<configured name> agent"), never a bare "General".
 */
export function agentTypeNoun(input: { agentTypeId?: string | null; typeName?: string | null }): string {
  const id = input.agentTypeId?.trim()
  const named = input.typeName?.trim()
  if (id === GENERAL_AGENT_TYPE_ID) {
    const type = named || 'General Purpose'
    // A configured name that already says "agent" ("Helper Agent") is not doubled.
    return /\bagent$/i.test(type) ? type : `${type} agent`
  }
  return named || agentTypeLabel(id)
}

export interface TypeFirstAgentLabelInput {
  agentTypeId?: string | null
  /** The type's configured name (`AgentType.name`), when known; else the type id is title-cased. */
  typeName?: string | null
  purpose?: string | null
  /** What the agent is working on, such as a work stream reference and step ("#12 · Implement"). */
  workingOn?: string | null
}

/**
 * How the app refers to one agent: its type leads, because a type means more to people than a
 * name. What the agent is working on follows in parentheses, or its purpose when there is no work
 * stream: "Engineer (#12 · Implement)", "Engineer (Onboarding)", "Engineer". A name is never shown
 * alone; a surface that needs the stable handle shows it beside this label. The type reads as
 * `agentTypeNoun` gives it, so the general type is "General Purpose agent (Docs)".
 */
export function typeFirstAgentLabel(input: TypeFirstAgentLabelInput): string {
  const type = agentTypeNoun(input)
  const detail = input.workingOn?.trim() || input.purpose?.trim()
  return detail ? `${type} (${detail})` : type
}

export interface TypeFirstAgentLabelsAgent {
  id: string
  agentTypeId: string
  /** The type's configured name (`AgentType.name`), when known; else the type id is title-cased. */
  typeName?: string | null
  purpose?: string | null
  /** The agent's stable handle, used only to tell two agents of one type apart. */
  name?: string | null
  /** What the agent is working on, such as a work stream reference and step ("#12 · Implement"). */
  workingOn?: string | null
}

export interface TypeFirstAgentLabelsOptions {
  /**
   * How two agents of one type with no `workingOn`, purpose or name are told apart: a short ID
   * ("Engineer (1a2b3c4d)"), as the apps do, or an ordinal in input order for surfaces that must
   * never show a raw ID, such as the iOS widget. Ordinals read "Engineer", "Engineer 2" when none of
   * the type's agents has a detail; once one does, every unlabelled agent is numbered ("Engineer
   * (Docs)", "Engineer 1", "Engineer 2"), so a bare "Engineer" never reads as a different kind of
   * label from its numbered siblings.
   */
  unnamed?: 'short-id' | 'ordinal'
}

/**
 * Type-first labels for agents shown together, as the app's work stream rows name them: each agent
 * is its type ("Engineer"). Two agents of one type each add what they work on, else their purpose,
 * else their name, else a short ID or an ordinal (`options.unnamed`): "Engineer (#12 · Implement)",
 * "Engineer (Onboarding)", "Engineer (Quartz)". The name is only ever the last resort to tell two
 * otherwise identical agents apart. Agents are keyed by ID; a repeated ID is labelled once.
 */
export function typeFirstAgentLabels(
  agents: readonly TypeFirstAgentLabelsAgent[],
  { unnamed = 'short-id' }: TypeFirstAgentLabelsOptions = {}
): Map<string, string> {
  const unique = [...new Map(agents.map((agent) => [agent.id, agent])).values()]
  const detailOf = (agent: TypeFirstAgentLabelsAgent) =>
    agent.workingOn?.trim() || agent.purpose?.trim() || agent.name?.trim()
  const typeCounts = new Map<string, number>()
  // Types with at least one agent a detail tells apart: their unlabelled agents are all numbered.
  const typesWithDetail = new Set<string>()
  for (const agent of unique) {
    typeCounts.set(agent.agentTypeId, (typeCounts.get(agent.agentTypeId) ?? 0) + 1)
    if (detailOf(agent)) typesWithDetail.add(agent.agentTypeId)
  }
  const ordinals = new Map<string, number>()
  const labels = new Map<string, string>()
  for (const agent of unique) {
    const type = agentTypeNoun(agent)
    if ((typeCounts.get(agent.agentTypeId) ?? 0) < 2) {
      labels.set(agent.id, type)
      continue
    }
    const detail = detailOf(agent)
    if (detail) labels.set(agent.id, `${type} (${detail})`)
    else if (unnamed === 'short-id') labels.set(agent.id, `${type} (${agent.id.slice(0, 8)})`)
    else {
      const ordinal = (ordinals.get(agent.agentTypeId) ?? 0) + 1
      ordinals.set(agent.agentTypeId, ordinal)
      const bare = ordinal === 1 && !typesWithDetail.has(agent.agentTypeId)
      labels.set(agent.id, bare ? type : `${type} ${ordinal}`)
    }
  }
  return labels
}

/**
 * How people see the agent that sent a message, from the sender metadata recorded at send time:
 * type first, never its name alone. Null when the sender is not an agent. Inbox metadata carries
 * identity only, so callers pass a purpose only when they may read it. Agents' own prompts keep the
 * name-first form they address each other by.
 */
export function agentSenderLabel(sender: unknown, agentTypeId?: string | null): string | null {
  const meta = (sender ?? {}) as { agentTypeId?: unknown; agentTypeName?: unknown; purpose?: unknown }
  const typeId = typeof meta.agentTypeId === 'string' && meta.agentTypeId ? meta.agentTypeId : agentTypeId
  if (!typeId) return null
  return typeFirstAgentLabel({
    agentTypeId: typeId,
    // The type's configured name, recorded with the message when it was sent.
    typeName: typeof meta.agentTypeName === 'string' ? meta.agentTypeName : null,
    purpose: typeof meta.purpose === 'string' ? meta.purpose : null,
  })
}

/** One-line "Purpose · Name" form for compact, single-line spots. */
export function formatAgentLabel(input: AgentLabelInput): string {
  const { primary, secondary } = agentLabelParts(input)
  return secondary ? `${primary} · ${secondary}` : primary
}
