import { useQuery } from '@tanstack/react-query'
import type { PresenceFocus } from '@ficus/shared'
import { DEFAULT_SQUAD_PEOPLE_WINDOW, farmPersonInitials } from '@ficus/shared'
import { farmQueries } from '../../api/queries'
import { ChatBubblesIcon } from '../../icons'
import { useMultiplayer } from '../../multiplayer/MultiplayerProvider'
import { agentLabel } from '../agentLabels'
import { findPlot } from '../find'
import type { Selection } from '../selection'
import { useFarmCard } from './context'

/** What someone's focus looks like in words: the thing they're at is named, and linked when it's on the farm. */
function describe(
  focus: PresenceFocus | null,
  env: ReturnType<typeof useFarmCard>
): { before: string; name?: string; after?: string; goTo: Selection | null; talkTo?: string } {
  if (!focus) return { before: 'Around the farm', goTo: null }
  switch (focus.kind) {
    case 'agent': {
      const agent = env.agentsById.get(focus.agentId)
      return agent
        ? {
            before: 'Talking to ',
            name: agentLabel(agent).primary,
            goTo: { kind: 'robot', agentId: focus.agentId },
            talkTo: focus.agentId,
          }
        : { before: 'Talking to a robot', goTo: null }
    }
    case 'workstream': {
      const plot = findPlot(env.layout, focus.workstreamId)
      return plot
        ? { before: 'At ', name: plot.stream.title, goTo: { kind: 'plot', streamId: focus.workstreamId } }
        : { before: 'At a plant', goTo: null }
    }
    case 'squad': {
      const squad = env.squadsById.get(focus.squadId)
      return squad
        ? { before: 'In the ', name: squad.name, after: ' yard', goTo: { kind: 'yard', squadId: focus.squadId } }
        : { before: 'In a yard', goTo: null }
    }
  }
}

/** The squad whose yard someone's focus puts them in (its sign, a plant, a robot of it), if any. */
export function yardSquadOf(focus: PresenceFocus | null, env: ReturnType<typeof useFarmCard>): string | null {
  if (!focus) return null
  switch (focus.kind) {
    case 'squad':
      return focus.squadId
    case 'workstream':
      return findPlot(env.layout, focus.workstreamId)?.stream.squadId ?? null
    case 'agent':
      return env.agentsById.get(focus.agentId)?.squadId ?? null
  }
}

/**
 * Their note from the bulletin board of the yard they're in (the board's default window), when that yard has a
 * board you can read and they have a summary there.
 */
function YardSummary({ userId, squadId }: { userId: string; squadId: string }) {
  const env = useFarmCard()
  const yard = env.layout.yards.find((y) => y.squad.id === squadId)
  const bulletin = useQuery({
    ...farmQueries.squadPeople(squadId, DEFAULT_SQUAD_PEOPLE_WINDOW),
    enabled: !!yard?.board,
  })
  const summary = bulletin.data?.people.find((p) => p.userId === userId)?.summary
  if (!yard?.board || !summary) return null
  return (
    <div className="g-person-summary">
      <p className="g-bulletin-meta">On the {yard.squad.name} bulletin board</p>
      <p className="g-card-text g-bulletin-summary">{summary.text}</p>
      <button type="button" className="g-link g-bulletin-toggle" onClick={() => env.flyTo({ kind: 'board', squadId })}>
        Open the board
      </button>
    </div>
  )
}

/** Someone on the farm: what they're at (a link there), and ways to message or wave at them. */
export function PersonCard({ userId }: { userId: string }) {
  const env = useFarmCard()
  const { people, me, focus, wave, enabled, canChat } = useMultiplayer()
  const isMe = me?.userId === userId
  const person = people.find((p) => p.userId === userId)
  const name = isMe ? (me?.name ?? 'You') : (person?.name ?? 'Someone')
  const theirFocus = isMe ? focus : (person?.focus ?? null)
  const doing = describe(theirFocus, env)
  const yardSquadId = person || isMe ? yardSquadOf(theirFocus, env) : null
  return (
    <>
      <p className="g-eyebrow">{isMe ? 'You' : 'On the farm'}</p>
      <div className="g-person-card-head">
        <span className="g-person-initials" aria-hidden="true">
          {farmPersonInitials(name)}
        </span>
        <h2 className="g-card-title">{name}</h2>
      </div>
      <p className="g-card-text">
        {person || isMe ? (
          <>
            {doing.before}
            {doing.name &&
              (doing.goTo ? (
                <button
                  type="button"
                  className="g-inline-link"
                  title={`Show ${doing.name} on the farm`}
                  onClick={() => env.flyTo(doing.goTo!)}
                >
                  {doing.name}
                </button>
              ) : (
                doing.name
              ))}
            {doing.after}
            {/* Talk to the same robot yourself, straight to its chat. */}
            {doing.talkTo && (
              <button type="button" className="g-crew-talk g-person-talk" onClick={() => env.openChat(doing.talkTo!)}>
                Talk
              </button>
            )}
          </>
        ) : (
          'Just left the farm'
        )}
      </p>
      {yardSquadId && <YardSummary userId={userId} squadId={yardSquadId} />}
      <div className="g-card-actions">
        {!isMe && canChat && (
          <button
            type="button"
            className="g-button g-button-primary g-person-dm"
            title={`Open a private chat with ${name}`}
            onClick={() => env.messagePerson(userId)}
          >
            <ChatBubblesIcon />
            Message privately
          </button>
        )}
        {!isMe && person && enabled && canChat && (
          <button type="button" className="g-button" onClick={() => wave(userId)}>
            <span aria-hidden="true">👋</span> Wave
          </button>
        )}
        {isMe && (
          <button type="button" className="g-button g-button-primary" onClick={env.changeLook}>
            Change your look
          </button>
        )}
      </div>
    </>
  )
}
