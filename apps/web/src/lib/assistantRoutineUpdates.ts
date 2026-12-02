import { isRoutineAssistantUpdate, type AssistantActivityUpdate } from '@ficus/shared'
import type { RenderItem } from '@ficus/client-core'

/** A transcript row routine updates can sit under, with the time it is shown at. */
export interface TimelineAnchor {
  id: string
  at: number
}

/** One coalesced chip: a task's routine updates in one timeline slot, oldest first. */
export interface RoutineUpdateGroup {
  taskId: string
  updates: AssistantActivityUpdate[]
}

/**
 * Rows of an Assistant transcript that render (inbox deliveries are hidden there), in display order,
 * each timed by its earliest merged row like the transcript's own timestamps. A live reply (streaming,
 * or done but not yet swapped to its saved rows) has no saved time yet. It started after the row
 * before it, so it takes that row's time and, coming later in display order, wins the tie: progress
 * reported since the prompt sits under the reply, not between the prompt and the reply. A live reply
 * with no shown row before it anchors nothing.
 */
export function timelineAnchors(items: readonly RenderItem[]): TimelineAnchor[] {
  const anchors: TimelineAnchor[] = []
  for (const item of items) {
    if (item.kind === 'streaming') {
      const previous = anchors[anchors.length - 1]
      if (previous) anchors.push({ id: item.id, at: previous.at })
      continue
    }
    if (item.kind !== 'persisted') continue
    if (item.message.role === 'human' && item.message.metadata?.source === 'inbox') continue
    const times = [item.message, ...(item.mergedFrom ?? [])]
      .map((message) => new Date(message.createdAt).getTime())
      .filter((time) => !Number.isNaN(time))
    if (times.length) anchors.push({ id: item.id, at: Math.min(...times) })
  }
  return anchors
}

/**
 * Place routine progress that no reply summarizes into the timeline: each update goes under the last
 * shown row at or before its time, and a task's updates in the same slot coalesce into one group.
 * Rows with the same time keep their display order, so the later one wins. Updates older than every
 * loaded row belong to unloaded history and are left out.
 */
export function routineUpdateSlots(
  anchors: readonly TimelineAnchor[],
  updates: readonly AssistantActivityUpdate[]
): Map<string, RoutineUpdateGroup[]> {
  const ordered = anchors
    .map((anchor, index) => ({ anchor, index }))
    .sort((a, b) => a.anchor.at - b.anchor.at || a.index - b.index)
    .map(({ anchor }) => anchor)
  const slots = new Map<string, RoutineUpdateGroup[]>()
  const routine = updates
    .filter((update) => !update.summarized && isRoutineAssistantUpdate(update))
    .sort((a, b) => a.sequence - b.sequence)
  for (const update of routine) {
    const at = new Date(update.createdAt).getTime()
    let anchor: TimelineAnchor | undefined
    for (const candidate of ordered) {
      if (candidate.at > at) break
      anchor = candidate
    }
    if (!anchor) continue
    const groups = slots.get(anchor.id) ?? []
    const group = groups.find((entry) => entry.taskId === update.taskId)
    if (group) group.updates.push(update)
    else groups.push({ taskId: update.taskId!, updates: [update] })
    slots.set(anchor.id, groups)
  }
  // Within a slot, a task's chip sits where its latest update would.
  for (const groups of slots.values())
    groups.sort((a, b) => a.updates[a.updates.length - 1]!.sequence - b.updates[b.updates.length - 1]!.sequence)
  return slots
}
