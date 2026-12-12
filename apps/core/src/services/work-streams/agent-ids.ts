export interface WorkStreamAgentBinding {
  agentIds: string[] | null
}

/** Stable crew only. An attempt actor or delivery participant is a separate fact. */
export function collectWorkStreamAgentIds(stream: WorkStreamAgentBinding): string[] {
  return [...new Set(stream.agentIds ?? [])]
}
