import { describe, expect, test } from 'bun:test'
import type { WorkStream } from './types'
import {
  buildLiveActivityState,
  buildWorkInterestSnapshot,
  LIVE_ACTIVITY_TOP_LIMIT,
  WIDGET_TOP_LIMIT,
  serializeLiveActivityState,
  shouldShowLiveActivity,
  workBucket,
} from './live-activity'
import { selectWorkStreamPresentationState } from './status-presentation'
import { workStreamWaitsOnViewer, type WorkStreamViewer } from './work-stream-time'

function stream(overrides: Partial<WorkStream> = {}): WorkStream {
  return {
    id: 'ws-1',
    squadId: 'sq-1',
    title: 'Ship the widget',
    description: 'Operator-sensitive prose that must never leave the app',
    status: 'active',
    priority: 'normal',
    assigneeAgentId: 'ag-1',
    ownerAgentId: null,
    creatorAgentId: null,
    requestingUserId: null,
    updatedAt: new Date('2026-08-29T12:00:00.000Z'),
    createdAt: new Date('2026-08-29T11:00:00.000Z'),
    ...overrides,
  } as WorkStream
}

const wait = (type: string) => [{ id: 'w-1', type, message: 'secret' }] as WorkStream['openWaits']

// A user who may act on every wait: the count then equals the streams needing a person.
const actsOnAll: WorkStreamViewer = { can: () => true, identity: { type: 'user', userId: 'user-1' } }
const you = { viewerFor: () => actsOnAll }

// This table is the contract with `bucket(for:)` in targets/widget/FicusWorkWidget.swift. If Swift's
// rules change, these cases must change with them or the Live Activity and the widget will
// disagree about the same stream.
describe('workBucket mirrors the widget’s Swift case table', () => {
  test('1. an open manual/question/review wait wins over everything else', () => {
    for (const type of ['manual', 'question', 'review']) {
      expect(workBucket(stream({ openWaits: wait(type), derivedState: 'blocked' }))).toBe('needsYou')
    }
  })

  test('2. in_review / waiting_on_answer count as needs-you without an open wait row', () => {
    expect(workBucket(stream({ derivedState: 'in_review' } as Partial<WorkStream>))).toBe('needsYou')
    expect(workBucket(stream({ derivedState: 'waiting_on_answer' } as Partial<WorkStream>))).toBe('needsYou')
  })

  test('3. legacy blocked without waits retains shared manual-attention fallback', () => {
    expect(workBucket(stream({ derivedState: 'blocked' } as Partial<WorkStream>))).toBe('needsYou')
  })

  test('4. active status with nothing pending is running', () => {
    expect(workBucket(stream({ status: 'active', derivedState: undefined }))).toBe('running')
  })

  test('5. everything else is queued', () => {
    expect(workBucket(stream({ status: 'queued', derivedState: undefined }))).toBe('queued')
  })

  test('dependency waits are external while alarming idle remains blocked', () => {
    expect(workBucket(stream({ openWaits: wait('dependency'), status: 'active' }))).toBe('externalWait')
    expect(workBucket(stream({ derivedState: 'waiting_on_dependency', status: 'active' }))).toBe('externalWait')
    expect(workBucket(stream({ derivedState: 'idle', status: 'active' }))).toBe('blocked')
  })

  test('an explicit empty wait list overrides stale wait-derived state', () => {
    expect(workBucket(stream({ status: 'queued', derivedState: 'in_review', openWaits: [] }))).toBe('queued')
    expect(workBucket(stream({ status: 'active', derivedState: 'in_review', openWaits: [] }))).toBe('blocked')
  })
})

describe('buildLiveActivityState', () => {
  test('counts running and needs-you separately so the two never double-count', () => {
    const state = buildLiveActivityState(
      [
        stream({ id: 'a', status: 'active' }),
        stream({ id: 'b', status: 'active' }),
        stream({ id: 'c', openWaits: wait('review') }),
        stream({ id: 'd', status: 'queued', derivedState: undefined }),
      ],
      you
    )
    expect(state.activeCount).toBe(2)
    expect(state.needsYouCount).toBe(1)
  })

  test('orders needs-you first, then most recently updated', () => {
    const state = buildLiveActivityState([
      stream({ id: 'old-running', updatedAt: new Date('2026-08-29T10:00:00.000Z') }),
      stream({ id: 'new-running', updatedAt: new Date('2026-08-29T13:00:00.000Z') }),
      stream({ id: 'needs-you', updatedAt: new Date('2026-08-29T09:00:00.000Z'), openWaits: wait('manual') }),
    ])
    expect(state.top.map((row) => row.id)).toEqual(['needs-you', 'new-running', 'old-running'])
  })

  test('caps the top list at what the views can render', () => {
    const many = Array.from({ length: LIVE_ACTIVITY_TOP_LIMIT + 5 }, (_, index) => stream({ id: `ws-${index}` }))
    expect(buildLiveActivityState(many).top).toHaveLength(LIVE_ACTIVITY_TOP_LIMIT)
  })

  test('omits agentId when a stream is unassigned (the view falls back to a work-tab link)', () => {
    const [row] = buildLiveActivityState([stream({ assigneeAgentId: null })]).top
    expect(row!.agentId).toBeUndefined()
    expect(Object.keys(row!).sort()).toEqual(['bucket', 'id', 'squadId', 'title'])
  })
})

describe('buildWorkInterestSnapshot', () => {
  test('computes full counts before capping presentation rows', () => {
    const many = Array.from({ length: 30 }, (_, index) =>
      stream({ id: `run-${index}`, updatedAt: new Date(`2026-08-29T12:${String(index).padStart(2, '0')}:00Z`) })
    )
    many[29] = stream({
      id: 'late-review',
      updatedAt: new Date('2026-08-29T11:00:00Z'),
      derivedState: 'in_review',
      openWaits: wait('review'),
    })

    const snapshot = buildWorkInterestSnapshot(many, { now: new Date('2026-08-30T00:00:00Z'), ...you })
    expect(snapshot.totalCount).toBe(30)
    expect(snapshot.bucketCounts).toEqual({
      needsYou: 1,
      running: 29,
      blocked: 0,
      queued: 0,
      paused: 0,
      externalWait: 0,
    })
    expect(snapshot.top).toHaveLength(WIDGET_TOP_LIMIT)
    expect(snapshot.top[0]!.id).toBe('late-review')
    expect(snapshot.liveActivity.needsYouCount).toBe(1)
    expect(snapshot.liveActivity.top).toHaveLength(LIVE_ACTIVITY_TOP_LIMIT)
  })

  test('projects only safe fields and wait types', () => {
    const snapshot = buildWorkInterestSnapshot([stream({ openWaits: wait('manual') })])
    expect(snapshot.top[0]).toEqual({
      bucket: 'needsYou',
      presentationState: 'blocked',
      id: 'ws-1',
      squadId: 'sq-1',
      title: 'Ship the widget',
      status: 'active',
      assigneeAgentId: 'ag-1',
      openWaitTypes: ['manual'],
      updatedAt: '2026-08-29T12:00:00.000Z',
    })
    expect(JSON.stringify(snapshot)).not.toContain('secret')
    expect(JSON.stringify(snapshot)).not.toContain('description')
  })
})

describe('shouldShowLiveActivity', () => {
  test('shows while work is running or waiting on the user', () => {
    expect(shouldShowLiveActivity({ activeCount: 1, needsYouCount: 0, top: [] })).toBe(true)
    expect(shouldShowLiveActivity({ activeCount: 0, needsYouCount: 1, top: [] })).toBe(true)
  })

  test('ends rather than lingering as a zeroed-out card', () => {
    expect(shouldShowLiveActivity({ activeCount: 0, needsYouCount: 0, top: [] })).toBe(false)
  })
})

describe('serializeLiveActivityState — rendered outside the app sandbox', () => {
  test('never carries auth material, wait messages, or stream descriptions', () => {
    const json = serializeLiveActivityState([stream({ openWaits: wait('manual') })])
    for (const forbidden of [
      'token',
      'serverUrl',
      'Bearer',
      'description',
      'Operator-sensitive',
      'secret',
      'message',
    ]) {
      expect(json).not.toContain(forbidden)
    }
  })
})

test('widget and live activity preserve pause/delivery, safe fields and omitted-wait legacy buckets', () => {
  const snapshot = buildWorkInterestSnapshot([
    stream({
      id: 'paused',
      pause: { reason: 'private operator reason' } as WorkStream['pause'],
      openWaits: wait('manual'),
    }),
    stream({ id: 'merge', delivery: { kind: 'merge' }, openWaits: [] }),
    stream({ id: 'legacy', derivedState: 'blocked' }),
  ])
  expect(snapshot.bucketCounts).toEqual({ needsYou: 2, paused: 1, blocked: 0, queued: 0, running: 0, externalWait: 0 })
  expect(snapshot.top.find((row) => row.id === 'paused')).toMatchObject({ pause: true, bucket: 'paused' })
  expect(snapshot.top.find((row) => row.id === 'merge')).toMatchObject({
    delivery: { kind: 'merge' },
    bucket: 'needsYou',
  })
  expect(snapshot.top.find((row) => row.id === 'legacy')?.bucket).toBe('needsYou')
  expect(snapshot.liveActivity.top.find((row) => row.id === 'paused')?.bucket).toBe('paused')
  expect(JSON.stringify(snapshot)).not.toContain('private operator reason')
})

describe('manual wait actors in native projections', () => {
  const manual = (actor?: string) =>
    [
      { id: `w-${actor ?? 'legacy'}`, type: 'manual', message: 'secret', ...(actor ? { actor } : {}) },
    ] as WorkStream['openWaits']

  test('only human (or actor-less) manual waits count as needs-you; owner waits are external waits', () => {
    const snapshot = buildWorkInterestSnapshot(
      [
        stream({ id: 'human', openWaits: manual('human'), derivedState: 'blocked' }),
        stream({ id: 'legacy', openWaits: manual(), derivedState: 'blocked' }),
        stream({ id: 'owner', openWaits: manual('owner'), derivedState: 'blocked' }),
        stream({ id: 'unknown', openWaits: manual('robot'), derivedState: 'blocked' }),
      ],
      you
    )
    expect(snapshot.bucketCounts).toMatchObject({ needsYou: 3, externalWait: 1, blocked: 0 })
    expect(snapshot.liveActivity.needsYouCount).toBe(3)
    expect(Object.fromEntries(snapshot.top.map((row) => [row.id, row.bucket]))).toEqual({
      human: 'needsYou',
      legacy: 'needsYou',
      owner: 'externalWait',
      unknown: 'needsYou',
    })
    // Attention-first ordering puts only the human-actionable rows first.
    expect(
      snapshot.top
        .slice(0, 3)
        .map((row) => row.id)
        .sort()
    ).toEqual(['human', 'legacy', 'unknown'])
    // The widget row keeps its existing shape: wait types only, never the actor's message.
    expect(snapshot.top.find((row) => row.id === 'owner')?.openWaitTypes).toEqual(['manual'])
  })

  test('widget rows tell an owner wait from a manager wait as the app badge does', () => {
    const sources = [
      stream({ id: 'human', openWaits: manual('human'), derivedState: 'blocked' }),
      stream({ id: 'owner', openWaits: manual('owner'), derivedState: 'blocked' }),
      stream({ id: 'manager', openWaits: manual('manager'), derivedState: 'blocked' }),
    ]
    const snapshot = buildWorkInterestSnapshot(sources, you)
    const rows = Object.fromEntries(snapshot.top.map((row) => [row.id, row]))
    for (const [id, presentationState] of [
      ['human', 'blocked'],
      ['owner', 'waiting_on_owner'],
      ['manager', 'waiting_on_manager'],
    ] as const) {
      const source = sources.find((candidate) => candidate.id === id)!
      // The same selector as the app badge, not a second copy of its rules.
      expect(selectWorkStreamPresentationState(source)).toBe(presentationState)
      expect(rows[id]!.presentationState).toBe(presentationState)
    }
    // Both non-human waits keep the same coarse bucket and wait types older clients render.
    for (const id of ['owner', 'manager']) {
      expect(rows[id]).toMatchObject({ bucket: 'externalWait', openWaitTypes: ['manual'] })
    }
    // The Live Activity rows (and the relay schema behind them) keep their shape.
    for (const row of snapshot.liveActivity.top) expect(row).not.toHaveProperty('presentationState')
    expect(JSON.stringify(snapshot)).not.toContain('secret')
  })

  test('an owner-only wait does not keep the Live Activity visible', () => {
    const state = buildLiveActivityState([stream({ openWaits: manual('owner'), derivedState: 'blocked' })])
    expect(state).toMatchObject({ activeCount: 0, needsYouCount: 0 })
    expect(shouldShowLiveActivity(state)).toBe(false)
  })
})

test('widget summary carries only the optional authoritative slot fact, including explicit clearing', () => {
  for (const hasActiveSlotWait of [true, false, undefined]) {
    const input = stream({ derivedState: 'idle', hasActiveSlotWait })
    const summary = JSON.parse(JSON.stringify(buildWorkInterestSnapshot([input]).top[0]))
    expect(summary.hasActiveSlotWait).toBe(hasActiveSlotWait)
    expect('poolKey' in summary).toBe(false)
  }
})

test('widget summary carries the optional monitor fact, including explicit clearing, in the externalWait bucket', () => {
  for (const hasActiveMonitor of [true, false, undefined]) {
    const input = stream({ derivedState: 'idle', openWaits: [], hasActiveMonitor })
    const summary = JSON.parse(JSON.stringify(buildWorkInterestSnapshot([input]).top[0]))
    expect(summary.hasActiveMonitor).toBe(hasActiveMonitor)
    expect(summary.bucket).toBe(hasActiveMonitor ? 'externalWait' : 'blocked')
  }
})

test('delivery label reasons survive widget JSON while aggregate vocabulary and ranking stay unchanged', async () => {
  const { CODE_HOST_DELIVERY_PRESENTATION_CASES } = await import('./test-fixtures/work-stream-presentation')
  for (const row of CODE_HOST_DELIVERY_PRESENTATION_CASES) {
    const withReason = { ...stream(), ...row.facts } as WorkStream
    const withoutReason = {
      ...withReason,
      delivery: withReason.delivery && { ...withReason.delivery, explanation: undefined },
    }
    const snapshot = JSON.parse(JSON.stringify(buildWorkInterestSnapshot([withReason])))
    const coarse = buildWorkInterestSnapshot([withoutReason])
    expect(snapshot.top[0].delivery).toEqual(withReason.delivery)
    expect(snapshot.top[0].bucket).toBe(row.bucket)
    expect(snapshot.bucketCounts).toEqual(coarse.bucketCounts)
    expect(snapshot.liveActivity).toEqual(coarse.liveActivity)
  }
})

test('running delivery human actions remain counted without replacing the running bucket', () => {
  for (const kind of ['approval', 'review', 'merge'] as const) {
    const snapshot = buildWorkInterestSnapshot(
      [
        stream({
          derivedState: 'in_progress',
          openWaits: [],
          delivery: { kind },
        }),
      ],
      you
    )
    expect(snapshot.top[0]?.bucket).toBe('running')
    expect(snapshot.top[0]?.delivery).toEqual({ kind })
    expect(snapshot.liveActivity.activeCount).toBe(1)
    expect(snapshot.liveActivity.needsYouCount).toBe(1)
    expect(snapshot.bucketCounts.running).toBe(1)
    expect(snapshot.bucketCounts.needsYou).toBe(0)
  }
})

describe('the Live Activity "waiting on you" count follows the viewer rule', () => {
  const viewer = (permissions: string[], userId: string): WorkStreamViewer => ({
    can: (permission) => permissions.includes(permission),
    identity: { type: 'user', userId },
  })
  const gate = {
    id: 'gate',
    type: 'manual',
    workflowHumanGate: true,
    flowAttemptId: 2,
    resolutionHandler: 'workflow',
    workflowGateApprover: 'assigned-reviewers',
  } as NonNullable<WorkStream['openWaits']>[number]
  const question = { id: 'q', type: 'question', referenceId: 'q' } as NonNullable<WorkStream['openWaits']>[number]
  const streams = [
    stream({ id: 'gated', derivedState: 'in_review', openWaits: [gate], assignedReviewerIds: ['reviewer'] }),
    stream({ id: 'asking', derivedState: 'waiting_on_answer', openWaits: [question] }),
    stream({ id: 'merge', derivedState: 'in_review', openWaits: [question], delivery: { kind: 'merge' } }),
  ]
  const countFor = (who: WorkStreamViewer | undefined) =>
    buildLiveActivityState(streams, { viewerFor: () => who }).needsYouCount
  const activityCountFor = (who: WorkStreamViewer | undefined) =>
    streams.filter((ws) => workStreamWaitsOnViewer(ws, who)).length

  test('a reviewer outside the gate is not counted for it, only for the code-host merge', () => {
    const outsider = viewer(['workstreams:review'], 'someone-else')
    expect(countFor(outsider)).toBe(1)
    expect(countFor(outsider)).toBe(activityCountFor(outsider))
    // Every stream still needs some person, so the rows keep their needs-you bucket.
    expect(buildLiveActivityState(streams, { viewerFor: () => outsider }).top.map((row) => row.bucket)).toEqual([
      'needsYou',
      'needsYou',
      'needsYou',
    ])
  })

  test('the assigned reviewer and an answerer are counted for what they can act on', () => {
    const reviewer = viewer(['workstreams:review'], 'reviewer')
    const answerer = viewer(['agents:run'], 'answerer')
    expect(countFor(reviewer)).toBe(2)
    expect(countFor(answerer)).toBe(2)
    for (const who of [reviewer, answerer]) expect(countFor(who)).toBe(activityCountFor(who))
  })

  test('an unknown viewer (or none) is never waited on, and alone does not keep the card up', () => {
    expect(countFor(undefined)).toBe(0)
    expect(buildLiveActivityState(streams).needsYouCount).toBe(0)
    expect(shouldShowLiveActivity(buildLiveActivityState([streams[0]!], { viewerFor: () => undefined }))).toBe(false)
  })

  // Widget and Live Activity rows, keyed by id, as `needsYou` / `bucket` pairs for this viewer.
  const rowsFor = (who: WorkStreamViewer | undefined) => {
    const snapshot = buildWorkInterestSnapshot(streams, { viewerFor: () => who })
    const pairs = (rows: Array<{ id: string; bucket?: string; needsYou?: boolean }>) =>
      Object.fromEntries(rows.map((row) => [row.id, [row.needsYou, row.bucket]]))
    return { widget: pairs(snapshot.top), live: pairs(snapshot.liveActivity.top), snapshot }
  }

  test('a row says whether it waits on this user, while its bucket stays the same for everyone', () => {
    const outsider = rowsFor(viewer(['workstreams:review'], 'someone-else'))
    const reviewer = rowsFor(viewer(['workstreams:review'], 'reviewer'))
    // A gate the user cannot decide: needs-you bucket, but not waiting on this user.
    expect(outsider.widget.gated).toEqual([false, 'needsYou'])
    expect(outsider.live.gated).toEqual([false, 'needsYou'])
    // The assigned reviewer can decide it.
    expect(reviewer.widget.gated).toEqual([true, 'needsYou'])
    expect(reviewer.live.gated).toEqual([true, 'needsYou'])
  })

  test('only a review waiting on someone else gets the review label on both surfaces', () => {
    for (const who of [viewer(['workstreams:review'], 'someone-else'), viewer(['workstreams:review'], 'reviewer')]) {
      const { snapshot } = rowsFor(who)
      for (const rows of [snapshot.top, snapshot.liveActivity.top]) {
        expect(rows.filter((row) => row.waitingOnReview).map((row) => row.id)).toEqual(
          who.identity?.userId === 'reviewer' ? [] : ['gated']
        )
      }
    }
    const external = buildWorkInterestSnapshot([stream({ openWaits: wait('dependency') })], you)
    for (const row of [...external.top, ...external.liveActivity.top]) {
      expect(row.bucket).toBe('externalWait')
      expect(row).not.toHaveProperty('waitingOnReview')
    }
  })

  test('a delivery waiting on the code host waits on every viewer', () => {
    const nobody = viewer([], 'nobody')
    for (const who of [nobody, viewer(['workstreams:review'], 'someone-else'), viewer(['agents:run'], 'answerer')]) {
      const { widget, live } = rowsFor(who)
      expect(widget.merge).toEqual([true, 'needsYou'])
      expect(live.merge).toEqual([true, 'needsYou'])
    }
    // Not because the viewer may answer the question it also has open.
    expect(rowsFor(nobody).widget.asking).toEqual([false, 'needsYou'])
  })

  test('rows agree with the count for the same user', () => {
    for (const who of [viewer(['workstreams:review'], 'someone-else'), viewer(['agents:run'], 'answerer')]) {
      const { snapshot } = rowsFor(who)
      expect(snapshot.top.filter((row) => row.needsYou).length).toBe(snapshot.liveActivity.needsYouCount)
    }
  })

  test('a stream with no viewer (its decisions muted) reads false; a snapshot for no user omits the field', () => {
    expect(Object.values(rowsFor(undefined).widget).map(([needsYou]) => needsYou)).toEqual([false, false, false])
    expect(Object.values(rowsFor(undefined).live).map(([needsYou]) => needsYou)).toEqual([false, false, false])
    const anonymous = buildWorkInterestSnapshot(streams)
    expect([...anonymous.top, ...anonymous.liveActivity.top].some((row) => 'needsYou' in row)).toBe(false)
  })

  describe('rows waiting on this user rank first', () => {
    const at = (hour: number) => new Date(`2026-08-29T${String(hour).padStart(2, '0')}:00:00.000Z`)
    // Someone else's gate is the newest needs-you row. The pull request waiting on review is still
    // running, so the viewer-independent order put the gate and a busy stream above it.
    const ranked = [
      stream({ id: 'busy', updatedAt: at(13) }),
      stream({
        id: 'gated',
        updatedAt: at(14),
        derivedState: 'in_review',
        openWaits: [gate],
        assignedReviewerIds: ['reviewer'],
      }),
      stream({ id: 'pr', updatedAt: at(12), derivedState: 'in_progress', openWaits: [], delivery: { kind: 'review' } }),
      stream({
        id: 'merge',
        updatedAt: at(9),
        derivedState: 'in_review',
        openWaits: [question],
        delivery: { kind: 'merge' },
      }),
      stream({ id: 'queued', status: 'queued', updatedAt: at(15) }),
    ]
    const outsider = viewer(['workstreams:review'], 'someone-else')
    const reviewer = viewer(['workstreams:review'], 'reviewer')
    const snapshotFor = (who?: WorkStreamViewer) =>
      buildWorkInterestSnapshot(ranked, who ? { viewerFor: () => who } : {})
    const ids = (rows: Array<{ id: string }>) => rows.map(({ id }) => id)

    test('someone else’s gate never outranks a stream waiting on this user', () => {
      const snapshot = snapshotFor(outsider)
      // Before: gated, merge, queued — the pull request waiting on this user lost its row.
      expect(ids(snapshot.liveActivity.top)).toEqual(['merge', 'pr', 'gated'])
      expect(ids(snapshot.top)).toEqual(['merge', 'pr', 'gated', 'queued', 'busy'])
      const firstOther = snapshot.top.findIndex((row) => !row.needsYou)
      expect(snapshot.top.slice(firstOther).some((row) => row.needsYou)).toBe(false)
      expect(snapshot.liveActivity.top.map((row) => row.needsYou)).toEqual([true, true, false])
    })

    test('the user who may decide the gate sees it first, with the rest of their work', () => {
      expect(ids(snapshotFor(reviewer).top)).toEqual(['gated', 'merge', 'pr', 'queued', 'busy'])
    })

    test('ties keep today’s order: needs-you bucket, then most recently updated', () => {
      // Without a user nothing waits on anyone, so the order is the viewer-independent one.
      expect(ids(snapshotFor().top)).toEqual(['gated', 'merge', 'queued', 'busy', 'pr'])
      // A viewer nothing waits on keeps exactly that order.
      expect(ids(buildWorkInterestSnapshot(ranked, { viewerFor: () => undefined }).top)).toEqual(ids(snapshotFor().top))
      // For every viewer, each group keeps the viewer-independent order.
      const today = ids(snapshotFor().top)
      for (const who of [outsider, reviewer, viewer([], 'nobody'), viewer(['agents:run'], 'answerer')]) {
        const rows = snapshotFor(who).top
        const waiting = rows.filter((row) => row.needsYou).map(({ id }) => id)
        const others = rows.filter((row) => !row.needsYou).map(({ id }) => id)
        expect(ids(rows)).toEqual([...waiting, ...others])
        expect(waiting).toEqual(today.filter((id) => waiting.includes(id)))
        expect(others).toEqual(today.filter((id) => others.includes(id)))
      }
    })

    test('buckets and counts stay the same for every viewer', () => {
      const anonymous = snapshotFor()
      const bucketsById = (rows: Array<{ id: string; bucket?: string }>) =>
        Object.fromEntries(rows.map((row) => [row.id, row.bucket]))
      for (const who of [outsider, reviewer]) {
        const snapshot = snapshotFor(who)
        expect(snapshot.bucketCounts).toEqual(anonymous.bucketCounts)
        expect(snapshot.totalCount).toBe(anonymous.totalCount)
        expect(snapshot.liveActivity.activeCount).toBe(anonymous.liveActivity.activeCount)
        expect(bucketsById(snapshot.top)).toEqual(bucketsById(anonymous.top))
      }
      expect(snapshotFor(outsider).liveActivity.needsYouCount).toBe(2)
      expect(snapshotFor(reviewer).liveActivity.needsYouCount).toBe(3)
    })
  })

  test('a running stream is not waiting on anyone, and says so explicitly', () => {
    const snapshot = buildWorkInterestSnapshot([stream({ id: 'busy' })], you)
    const row = JSON.parse(JSON.stringify(snapshot.liveActivity.top[0]))
    expect(row).toMatchObject({ bucket: 'running', needsYou: false })
    expect(JSON.parse(JSON.stringify(snapshot.top[0])).needsYou).toBe(false)
  })
})

test('a widget row held by a dependency reads waiting_on_dependency and names what holds it', () => {
  const deliveryHeldBy = [{ workStreamId: 'dependency-2028', number: 2028 }]
  const snapshot = JSON.parse(
    JSON.stringify(
      buildWorkInterestSnapshot([
        stream({ status: 'queued', derivedState: 'waiting_on_dependency', openWaits: [], deliveryHeldBy }),
      ])
    )
  )
  expect(snapshot.top[0]).toMatchObject({
    bucket: 'externalWait',
    presentationState: 'waiting_on_dependency',
    deliveryHeldBy,
  })
  expect(snapshot.top[0].delivery).toBeUndefined()
  expect(snapshot.liveActivity.top[0].bucket).toBe('externalWait')
  expect(snapshot.liveActivity.needsYouCount).toBe(0)
  const unheld = buildWorkInterestSnapshot([stream({ status: 'queued', openWaits: [] })])
  expect(unheld.top[0]).not.toHaveProperty('deliveryHeldBy')
})
