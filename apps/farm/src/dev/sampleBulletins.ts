import {
  SQUAD_PEOPLE_WINDOW_MS,
  SQUAD_PEOPLE_WINDOWS,
  type SquadPeopleResponse,
  type SquadPeopleWindow,
  type SquadPerson,
  type SquadPersonTimelineItem,
} from '@ficus/shared'

/*
 * What each demo squad's bulletin board shows (?demo): the people active in it,
 * what they're working on, and their timelines, in the shape Core's People API
 * returns. Mobile has none: in the demo it stands for a squad you may not read,
 * so its yard has no board.
 */

const MINUTE = 60_000
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE).toISOString()

type Row = [
  minutesAgo: number,
  kind: SquadPersonTimelineItem['kind'],
  stream?: [id: string, title: string],
  count?: number,
]

interface Note {
  userId: string
  name: string
  summary: [text: string, minutesAgo: number] | null
  rows: Row[]
}

const NOTES: Record<string, Note[]> = {
  'sq-platform': [
    {
      userId: 'demo-rosa',
      name: 'Rosa Díaz',
      summary: [
        'Rosa is chasing a slow sidebar: caching squad slugs per session so the first paint stays the same on big instances. She is also weighing whether webhook retries should back off per endpoint.',
        12,
      ],
      rows: [
        [8, 'chat', undefined, 6],
        [35, 'review_approved', ['ws-3', 'Squad settings: show the model tier']],
        [90, 'work_started', ['ws-1', 'Cache squad slugs in the sidebar']],
        [60 * 26, 'question_answered', ['ws-2', 'Retry flaky webhook deliveries']],
      ],
    },
    {
      userId: 'demo-you',
      name: 'You',
      summary: [
        'Thinking about how much of the public API needs rate limits, and what the audit log export should leave out.',
        60 * 5,
      ],
      rows: [
        [60 * 4, 'input_provided', ['ws-5', 'Audit log export']],
        [60 * 30, 'work_started', ['ws-7', 'Rate limit the public API']],
      ],
    },
  ],
  'sq-docs': [
    {
      userId: 'demo-sam',
      name: 'sam@example.com',
      summary: [
        'Sam is shaping the plugin authoring guide around one worked example, and wants the changelog reachable from every docs page.',
        40,
      ],
      rows: [
        [20, 'chat', undefined, 3],
        [60 * 3, 'review_approved', ['ws-8', 'Write the plugin authoring guide']],
        [60 * 50, 'work_started', ['ws-11', 'Link the changelog from the footer']],
      ],
    },
    {
      userId: 'demo-rosa',
      name: 'Rosa Díaz',
      summary: null,
      rows: [[60 * 70, 'question_answered', ['ws-9', 'Refresh the quick start']]],
    },
  ],
}

function person(squadId: string, note: Note, window: SquadPeopleWindow): SquadPerson | null {
  const limit = SQUAD_PEOPLE_WINDOW_MS[window] / MINUTE
  const rows = note.rows.filter(([minutes]) => minutes <= limit)
  if (!rows.length) return null
  const timeline: SquadPersonTimelineItem[] = rows.map(([minutes, kind, stream, count], k) => ({
    id: `${squadId}:${note.userId}:${k}`,
    kind,
    at: ago(minutes),
    count: count ?? 1,
    workStream: stream ? { id: stream[0], number: Number(stream[0].replace(/\D/g, '')) || 1, title: stream[1] } : null,
    agent:
      kind === 'chat' ? { id: `mgr-${squadId.slice(3)}`, agentTypeId: 'manager', name: null, purpose: null } : null,
    detail: null,
  }))
  const counts = { chats: 0, answers: 0, reviews: 0, started: 0 }
  for (const row of timeline) {
    if (row.kind === 'chat') counts.chats += row.count
    else if (row.kind === 'review_approved') counts.reviews++
    else if (row.kind === 'work_started') counts.started++
    else counts.answers++
  }
  return {
    userId: note.userId,
    name: note.name,
    look: null,
    lastActiveAt: timeline[0]!.at,
    counts,
    summary: note.summary ? { text: note.summary[0], generatedAt: ago(note.summary[1]) } : null,
    timeline,
  }
}

/** Every demo squad's bulletin in every window; null for the one you may not read. */
export function sampleBulletins(
  squadIds: readonly string[]
): Array<{ squadId: string; window: SquadPeopleWindow; bulletin: SquadPeopleResponse | null }> {
  return squadIds.flatMap((squadId) =>
    SQUAD_PEOPLE_WINDOWS.map((window) => ({
      squadId,
      window,
      bulletin: NOTES[squadId]
        ? {
            squadId,
            window,
            summariesEnabled: true,
            people: NOTES[squadId].map((note) => person(squadId, note, window)).filter((p): p is SquadPerson => !!p),
          }
        : null,
    }))
  )
}

/** The demo squads whose bulletin boards stand on the farm. */
export const SAMPLE_BOARDS: ReadonlySet<string> = new Set(Object.keys(NOTES))
