import {
  CODE_HOST_DELIVERY_PRESENTATION_CASES,
  WORK_STREAM_PRESENTATION_CASES,
} from './test-fixtures/work-stream-presentation'
import { describe, expect, test } from 'bun:test'
import type {
  AgentStatus,
  ExecutionStatus,
  SandboxRuntimeState,
  WorkStreamDerivedState,
  WorkStreamStatus,
  WorkStreamWait,
} from './types'
import { WAIT_PHRASES } from './pending-action-wording'
import {
  codeHostDeliveryLabel,
  AGENT_STATUS_ROLE,
  MANUAL_WAIT_ACTOR_STATE,
  EXECUTION_STATUS_ROLE,
  SANDBOX_STATUS_ROLE,
  SUBAGENT_STATUS_ROLE,
  WORK_STREAM_STATUS_ROLE,
  selectSandboxPresentationState,
  selectWorkStreamPresentationState,
  workStreamNeedsHumanAttention,
  workStreamDeliveryLabel,
  workStreamDeliveryShortLabel,
  workStreamMergeHoldLabel,
  workStreamDeliveryHoldLabel,
  workStreamDeliveryContextLabels,
  workStreamSecondaryDeliveryLabel,
  type WorkStreamMergeHold,
  workStreamSlotWaitLabel,
  type AgentPresentationState,
  type SandboxPresentationState,
  type StatusRole,
  type SubagentPresentationState,
  type WorkStreamPresentationState,
} from './status-presentation'

function expectExactMap<State extends string>(
  map: Record<State, StatusRole>,
  cases: ReadonlyArray<readonly [State, StatusRole]>
) {
  for (const [state, role] of cases) expect(map[state]).toBe(role)
  expect(Object.keys(map).sort()).toEqual(cases.map(([state]) => state).sort())
}

describe('status role mappings', () => {
  test('maps every agent presentation state', () => {
    const cases: Array<[AgentPresentationState, StatusRole]> = [
      ['active', 'progress'],
      ['idle', 'neutral'],
      ['waiting-input', 'humanWait'],
      ['compacting', 'attention'],
      ['resetting', 'attention'],
      ['dormant', 'neutral'],
      ['terminated', 'neutral'],
      ['offline', 'neutral'],
    ]
    const currentStates: AgentStatus[] = [
      'idle',
      'active',
      'waiting-input',
      'compacting',
      'resetting',
      'dormant',
      'terminated',
    ]
    expect(currentStates.every((state) => state in AGENT_STATUS_ROLE)).toBe(true)
    expectExactMap(AGENT_STATUS_ROLE, cases)
  })

  test('maps every work-stream presentation state', () => {
    const cases: Array<[WorkStreamPresentationState, StatusRole]> = [
      ['queued', 'queue'],
      ['active', 'progress'],
      ['in_progress', 'progress'],
      ['in_review', 'review'],
      ['waiting_on_answer', 'humanWait'],
      ['waiting_on_dependency', 'externalWait'],
      ['blocked', 'attention'],
      ['idle', 'neutral'],
      ['execution_failed', 'danger'],
      ['delivery_approval', 'review'],
      ['delivery_review', 'review'],
      ['delivery_merge', 'review'],
      ['delivery_external', 'externalWait'],
      ['waiting_on_owner', 'externalWait'],
      ['waiting_on_manager', 'externalWait'],
      ['waiting_for_slot', 'queue'],
      ['monitoring', 'externalWait'],
      ['delivery_setup', 'attention'],
      ['delivery_failure', 'danger'],
      ['paused', 'neutral'],
      ['done', 'success'],
      ['canceled', 'neutral'],
    ]
    const storedStates: WorkStreamStatus[] = ['queued', 'active', 'done', 'canceled']
    const derivedStates: WorkStreamDerivedState[] = [
      'in_progress',
      'in_review',
      'waiting_on_answer',
      'waiting_on_dependency',
      'blocked',
      'idle',
      'execution_failed',
      'paused',
      'queued',
      'done',
      'canceled',
    ]
    expect([...storedStates, ...derivedStates].every((state) => state in WORK_STREAM_STATUS_ROLE)).toBe(true)
    expectExactMap(WORK_STREAM_STATUS_ROLE, cases)
  })

  test('maps every execution state', () => {
    const cases: Array<[ExecutionStatus, StatusRole]> = [
      ['queued', 'queue'],
      ['waiting-maintenance', 'externalWait'],
      ['waiting-sandbox', 'externalWait'],
      ['running', 'progress'],
      ['stopping', 'attention'],
      ['stopped', 'neutral'],
      ['completed', 'success'],
      ['failed', 'danger'],
      ['set-aside', 'queue'],
    ]
    expectExactMap(EXECUTION_STATUS_ROLE, cases)
  })

  test('maps every subagent presentation state', () => {
    const cases: Array<[SubagentPresentationState, StatusRole]> = [
      ['queued', 'queue'],
      ['running', 'progress'],
      ['idle', 'neutral'],
      ['stopped', 'neutral'],
      ['done', 'success'],
      ['failed', 'danger'],
    ]
    expectExactMap(SUBAGENT_STATUS_ROLE, cases)
  })

  test('maps every sandbox presentation state', () => {
    const cases: Array<[SandboxPresentationState, StatusRole]> = [
      ['idle', 'neutral'],
      ['not_found', 'neutral'],
      ['pending', 'attention'],
      ['starting', 'attention'],
      ['running', 'success'],
      ['succeeded', 'neutral'],
      ['failed', 'danger'],
      ['terminating', 'attention'],
      ['unknown', 'neutral'],
      ['installing_packages', 'progress'],
      ['running_setup', 'progress'],
      ['degraded', 'attention'],
    ]
    const runtimeStates: SandboxRuntimeState[] = [
      'not_found',
      'pending',
      'starting',
      'running',
      'succeeded',
      'failed',
      'terminating',
      'unknown',
    ]
    expect(runtimeStates.every((state) => state in SANDBOX_STATUS_ROLE)).toBe(true)
    expectExactMap(SANDBOX_STATUS_ROLE, cases)
  })
})

function wait(type: WorkStreamWait['type']): Pick<WorkStreamWait, 'type'> {
  return { type }
}

function stream(
  overrides: {
    status?: WorkStreamStatus
    derivedState?: WorkStreamDerivedState
    openWaits?: Array<Pick<WorkStreamWait, 'type' | 'resolutionHandler' | 'flowAttemptId'>>
  } = {}
) {
  return { status: 'active' as const, ...overrides }
}

describe('selectWorkStreamPresentationState', () => {
  test('terminal stored status wins over stale waits and derived state', () => {
    expect(
      selectWorkStreamPresentationState(
        stream({ status: 'done', derivedState: 'in_review', openWaits: [wait('question')] })
      )
    ).toBe('done')
    expect(selectWorkStreamPresentationState(stream({ status: 'canceled', openWaits: [wait('review')] }))).toBe(
      'canceled'
    )
  })

  test('explicit waits use review, question, dependency, manual precedence', () => {
    expect(
      selectWorkStreamPresentationState(
        stream({ status: 'queued', openWaits: [wait('manual'), wait('dependency'), wait('question'), wait('review')] })
      )
    ).toBe('in_review')
    expect(selectWorkStreamPresentationState(stream({ openWaits: [wait('manual'), wait('dependency')] }))).toBe(
      'waiting_on_dependency'
    )
  })

  test('awaiting_delivery presents as the code-host wait even without a delivery fact', () => {
    for (const openWaits of [[], undefined])
      expect(selectWorkStreamPresentationState(stream({ derivedState: 'awaiting_delivery', openWaits }))).toBe(
        'delivery_external'
      )
    // Real waits and running work keep their precedence over the delivery wait.
    expect(
      selectWorkStreamPresentationState(stream({ derivedState: 'awaiting_delivery', openWaits: [wait('dependency')] }))
    ).toBe('waiting_on_dependency')
    // The typed fact stays authoritative over the derived name.
    expect(
      selectWorkStreamPresentationState({
        ...stream({ derivedState: 'awaiting_delivery', openWaits: [] }),
        delivery: { kind: 'merge' },
      })
    ).toBe('delivery_merge')
    expect(workStreamNeedsHumanAttention(stream({ derivedState: 'awaiting_delivery', openWaits: [] }))).toBe(false)
  })

  test('a workflow human-approval gate presents as review, not blocked', () => {
    const gate = { type: 'manual' as const, resolutionHandler: 'workflow' as const, flowAttemptId: 2 }
    expect(selectWorkStreamPresentationState(stream({ openWaits: [gate] }))).toBe('in_review')
    expect(selectWorkStreamPresentationState(stream({ openWaits: [wait('dependency'), gate] }))).toBe(
      'waiting_on_dependency'
    )
    expect(workStreamNeedsHumanAttention(stream({ openWaits: [gate] }))).toBe(true)
    // Whole-stream workflow waits (attempt limits) and ordinary manual waits still block.
    const limit = { type: 'manual' as const, resolutionHandler: 'workflow' as const, flowAttemptId: null }
    expect(selectWorkStreamPresentationState(stream({ openWaits: [limit] }))).toBe('blocked')
    expect(selectWorkStreamPresentationState(stream({ openWaits: [{ type: 'manual', flowAttemptId: 2 }] }))).toBe(
      'blocked'
    )
  })

  test('an explicit empty wait list overrides stale wait-derived state', () => {
    expect(
      selectWorkStreamPresentationState(stream({ status: 'queued', derivedState: 'blocked', openWaits: [] }))
    ).toBe('queued')
    expect(
      selectWorkStreamPresentationState(stream({ status: 'active', derivedState: 'in_review', openWaits: [] }))
    ).toBe('idle')
    expect(
      selectWorkStreamPresentationState(stream({ status: 'active', derivedState: 'in_progress', openWaits: [] }))
    ).toBe('in_progress')
    expect(
      selectWorkStreamPresentationState(stream({ status: 'active', derivedState: 'execution_failed', openWaits: [] }))
    ).toBe('execution_failed')
  })

  test('omitted waits use compatibility state and raw active remains explicit', () => {
    expect(selectWorkStreamPresentationState(stream({ derivedState: 'waiting_on_answer' }))).toBe('waiting_on_answer')
    expect(selectWorkStreamPresentationState(stream())).toBe('active')
  })
})

describe('workStreamNeedsHumanAttention', () => {
  test('uses authoritative waits when present', () => {
    expect(workStreamNeedsHumanAttention(stream({ openWaits: [wait('manual')] }))).toBe(true)
    expect(workStreamNeedsHumanAttention(stream({ openWaits: [wait('question')] }))).toBe(true)
    expect(workStreamNeedsHumanAttention(stream({ openWaits: [wait('review')] }))).toBe(true)
    expect(workStreamNeedsHumanAttention(stream({ derivedState: 'blocked', openWaits: [wait('dependency')] }))).toBe(
      false
    )
    expect(workStreamNeedsHumanAttention(stream({ derivedState: 'in_review', openWaits: [] }))).toBe(false)
  })

  test('supports payloads that omit open waits', () => {
    expect(workStreamNeedsHumanAttention(stream({ derivedState: 'in_review' }))).toBe(true)
    expect(workStreamNeedsHumanAttention(stream({ derivedState: 'waiting_on_answer' }))).toBe(true)
    expect(workStreamNeedsHumanAttention(stream({ derivedState: 'blocked' }))).toBe(true)
    expect(workStreamNeedsHumanAttention(stream({ derivedState: 'waiting_on_dependency' }))).toBe(false)
  })
})

describe('selectSandboxPresentationState', () => {
  test('projects runtime, readiness, and toolchain facts without choosing colors', () => {
    expect(selectSandboxPresentationState({ status: 'starting' })).toBe('starting')
    expect(selectSandboxPresentationState({ status: 'running', devboxReady: false })).toBe('installing_packages')
    expect(selectSandboxPresentationState({ status: 'running', toolchain: { status: 'running_setup' } })).toBe(
      'running_setup'
    )
    expect(selectSandboxPresentationState({ status: 'running', readiness: 'ready_degraded' })).toBe('degraded')
    expect(selectSandboxPresentationState({ status: 'running', toolchain: { status: 'failed' } })).toBe('failed')
    expect(selectSandboxPresentationState({ status: 'running', devboxReady: true })).toBe('running')
  })
})

describe('manual wait actors', () => {
  const manual = (actor?: string, extra: Partial<WorkStreamWait> = {}) => ({
    type: 'manual' as const,
    ...(actor ? { actor } : {}),
    ...extra,
  })

  test('each actor selects its own state; only human needs attention', () => {
    expect(MANUAL_WAIT_ACTOR_STATE).toEqual({
      human: 'blocked',
      owner: 'waiting_on_owner',
      manager: 'waiting_on_manager',
    })
    for (const [actor, state, attention] of [
      [undefined, 'blocked', true],
      ['human', 'blocked', true],
      ['owner', 'waiting_on_owner', false],
      ['manager', 'waiting_on_manager', false],
      ['robot', 'blocked', true],
    ] as const) {
      const facts = { status: 'active' as const, openWaits: [manual(actor)] }
      expect({ actor, state: selectWorkStreamPresentationState(facts) }).toEqual({ actor, state })
      expect({ actor, attention: workStreamNeedsHumanAttention(facts) }).toEqual({ actor, attention })
    }
  })

  test('wait-type precedence is unchanged: a dependency still outranks an owner or human manual wait', () => {
    for (const actor of ['human', 'owner']) {
      expect(
        selectWorkStreamPresentationState({ status: 'active', openWaits: [manual(actor), { type: 'dependency' }] })
      ).toBe('waiting_on_dependency')
    }
  })

  test('a workflow human-approval gate is review whatever its actor', () => {
    const gate = manual('owner', { resolutionHandler: 'workflow', flowAttemptId: 3 })
    expect(selectWorkStreamPresentationState({ status: 'active', openWaits: [gate] })).toBe('in_review')
    expect(workStreamNeedsHumanAttention({ status: 'active', openWaits: [gate] })).toBe(true)
  })

  test('the delivery approval wait is still excluded before the remaining manual waits pick an actor', () => {
    const facts = {
      status: 'active' as const,
      delivery: { kind: 'approval' as const, approvalWaitId: 'approval' },
      openWaits: [
        { ...manual(undefined, { resolutionHandler: 'workflow' }), id: 'approval' },
        { ...manual('owner'), id: 'hold' },
      ],
    }
    expect(selectWorkStreamPresentationState(facts)).toBe('waiting_on_owner')
    expect(workStreamNeedsHumanAttention(facts)).toBe(false)
    // Only the approval wait: approval presentation, still human attention.
    const approvalOnly = { ...facts, openWaits: [facts.openWaits[0]!] }
    expect(selectWorkStreamPresentationState(approvalOnly)).toBe('delivery_approval')
    expect(workStreamNeedsHumanAttention(approvalOnly)).toBe(true)
  })

  test('legacy payloads without waits keep the historical blocked attention fallback', () => {
    expect(workStreamNeedsHumanAttention({ status: 'active', derivedState: 'blocked' })).toBe(true)
  })
})

describe('slot wait presentation', () => {
  test('only replaces otherwise idle, with an explicit live server fact', () => {
    const idle = { status: 'active' as const, derivedState: 'idle' as const, openWaits: [] }
    expect(selectWorkStreamPresentationState({ ...idle, hasActiveSlotWait: true })).toBe('waiting_for_slot')
    for (const value of [undefined, false])
      expect(selectWorkStreamPresentationState({ ...idle, hasActiveSlotWait: value })).toBe('idle')
    for (const derivedState of ['in_progress', 'execution_failed'] as const)
      expect(selectWorkStreamPresentationState({ ...idle, derivedState, hasActiveSlotWait: true })).toBe(derivedState)
    for (const status of ['queued', 'done', 'canceled'] as const)
      expect(selectWorkStreamPresentationState({ ...idle, status, hasActiveSlotWait: true })).toBe(status)
    expect(selectWorkStreamPresentationState({ ...idle, pause: {}, hasActiveSlotWait: true })).toBe('paused')
    expect(
      selectWorkStreamPresentationState({ ...idle, delivery: { kind: 'external' }, hasActiveSlotWait: true })
    ).toBe('delivery_external')
    expect(
      selectWorkStreamPresentationState({ ...idle, openWaits: [{ type: 'manual' }], hasActiveSlotWait: true })
    ).toBe('blocked')
    expect(selectWorkStreamPresentationState({ status: 'active', derivedState: 'idle', hasActiveSlotWait: true })).toBe(
      'waiting_for_slot'
    )
  })

  test('names the pool, the queue position and a busy host when the server sends them', () => {
    const slotWait = {
      poolKey: 'heavy-work',
      attemptId: 1,
      position: 2,
      queuedCount: 5,
      queuedAt: '2026-11-20T21:00:00.000Z',
    }
    expect(workStreamSlotWaitLabel({ ...slotWait, hostBusy: true })).toBe(
      'Waiting for heavy-work slot (position 2 of 5, host busy)'
    )
    expect(workStreamSlotWaitLabel({ ...slotWait, hostBusy: false })).toBe(
      'Waiting for heavy-work slot (position 2 of 5)'
    )
    expect(workStreamSlotWaitLabel({ ...slotWait, position: 1, queuedCount: 1 })).toBe(
      'Waiting for heavy-work slot (position 1)'
    )
    // An older server sends only the boolean.
    expect(workStreamSlotWaitLabel(undefined)).toBe('Waiting for slot')
    expect(selectWorkStreamPresentationState({ status: 'active', derivedState: 'idle', openWaits: [], slotWait })).toBe(
      'waiting_for_slot'
    )
  })
})

describe('monitor presentation', () => {
  const idle = { status: 'active' as const, derivedState: 'idle' as const, openWaits: [] }

  test('an otherwise idle stream with a live monitor presents as monitoring, without needing attention', () => {
    expect(selectWorkStreamPresentationState({ ...idle, hasActiveMonitor: true })).toBe('monitoring')
    expect(workStreamNeedsHumanAttention({ ...idle, hasActiveMonitor: true })).toBe(false)
    // Payloads that omit waits follow the same rule.
    expect(selectWorkStreamPresentationState({ status: 'active', derivedState: 'idle', hasActiveMonitor: true })).toBe(
      'monitoring'
    )
  })

  test('absent or false never implies monitoring', () => {
    for (const value of [undefined, false])
      expect(selectWorkStreamPresentationState({ ...idle, hasActiveMonitor: value })).toBe('idle')
  })

  test('a proven slot wait outranks a live monitor', () => {
    expect(selectWorkStreamPresentationState({ ...idle, hasActiveSlotWait: true, hasActiveMonitor: true })).toBe(
      'waiting_for_slot'
    )
    expect(
      selectWorkStreamPresentationState({
        status: 'active',
        derivedState: 'idle',
        hasActiveSlotWait: true,
        hasActiveMonitor: true,
      })
    ).toBe('waiting_for_slot')
  })

  test('every other state keeps precedence', () => {
    for (const derivedState of ['in_progress', 'execution_failed'] as const)
      expect(selectWorkStreamPresentationState({ ...idle, derivedState, hasActiveMonitor: true })).toBe(derivedState)
    for (const status of ['queued', 'done', 'canceled'] as const)
      expect(selectWorkStreamPresentationState({ ...idle, status, hasActiveMonitor: true })).toBe(status)
    expect(selectWorkStreamPresentationState({ ...idle, pause: {}, hasActiveMonitor: true })).toBe('paused')
    for (const kind of ['approval', 'review', 'merge', 'external', 'setup', 'failure'] as const)
      expect(selectWorkStreamPresentationState({ ...idle, delivery: { kind }, hasActiveMonitor: true })).toBe(
        `delivery_${kind}`
      )
    for (const [type, state] of [
      ['review', 'in_review'],
      ['question', 'waiting_on_answer'],
      ['dependency', 'waiting_on_dependency'],
      ['manual', 'blocked'],
    ] as const)
      expect(selectWorkStreamPresentationState({ ...idle, openWaits: [{ type }], hasActiveMonitor: true })).toBe(state)
  })
})

test('slot context cannot mask any existing non-idle state in the shared matrix', () => {
  for (const row of WORK_STREAM_PRESENTATION_CASES) {
    expect(selectWorkStreamPresentationState({ ...row.facts, hasActiveSlotWait: true })).toBe(
      row.state === 'idle' || row.state === 'monitoring' ? 'waiting_for_slot' : row.state
    )
  }
})

test('monitor context cannot mask any existing non-idle state in the shared matrix', () => {
  for (const row of WORK_STREAM_PRESENTATION_CASES) {
    expect(selectWorkStreamPresentationState({ ...row.facts, hasActiveMonitor: true })).toBe(
      row.state === 'idle' ? 'monitoring' : row.state
    )
  }
})

for (const row of CODE_HOST_DELIVERY_PRESENTATION_CASES)
  test(`code-host wire matrix: ${row.name}`, () => {
    expect(selectWorkStreamPresentationState(row.facts)).toBe(row.state)
    expect(WORK_STREAM_STATUS_ROLE[row.state]).toBe(row.role)
    expect(workStreamNeedsHumanAttention(row.facts)).toBe(row.attention)
    expect(workStreamSecondaryDeliveryLabel(row.facts)).toBe(row.secondaryLabel ?? null)
    if (row.state === 'delivery_external' || row.state === 'delivery_failure') {
      expect(
        codeHostDeliveryLabel(row.facts.delivery) ??
          (row.state === 'delivery_external' ? 'Awaiting Code Host' : 'Delivery Changes Required')
      ).toBe(row.label)
    }
  })

describe('deferred sandbox assets presentation', () => {
  test('explicit deferred refresh is idle but old and active payloads retain their states', () => {
    expect(selectSandboxPresentationState({ status: 'starting', assetsRefreshPending: true })).toBe('idle')
    expect(selectSandboxPresentationState({ status: 'starting', readiness: 'pending' })).toBe('starting')
    expect(selectSandboxPresentationState({ status: 'starting', readiness: 'reconciling' })).toBe('starting')
    expect(selectSandboxPresentationState({ status: 'running', readiness: 'ready_degraded' })).toBe('degraded')
    expect(selectSandboxPresentationState({ status: 'running', devboxReady: true })).toBe('running')
    // Terminal status still wins over a stale decoration.
    expect(selectSandboxPresentationState({ status: 'failed', assetsRefreshPending: true })).toBe('failed')
  })
})

describe('deferred refresh with managed toolchain work', () => {
  test.each([
    ['installing', 'installing_packages'],
    ['running_setup', 'running_setup'],
    ['failed', 'failed'],
  ] as const)('keeps explicit %s toolchain work visible', (toolchain, expected) => {
    expect(
      selectSandboxPresentationState({
        status: 'starting',
        assetsRefreshPending: true,
        toolchain: { status: toolchain },
      })
    ).toBe(expected)
  })
})

describe('workStreamDeliveryShortLabel', () => {
  test('every delivery label has a one- or two-word form for narrow rows', () => {
    const short = workStreamDeliveryShortLabel
    expect(short({ kind: 'approval', mergeReview: true })).toBe('Review')
    expect(short({ kind: 'approval' })).toBe('Approve')
    expect(short({ kind: 'review' })).toBe('Review')
    expect(short({ kind: 'merge' })).toBe('Merge')
    expect(short({ kind: 'external' })).toBe('Code host')
    expect(short({ kind: 'external', explanation: { codeHostReason: 'ci-pending' } })).toBe('CI running')
    expect(short({ kind: 'external', explanation: { codeHostReason: 'draft' } })).toBe('Draft')
    expect(short({ kind: 'external', explanation: { codeHostReason: 'awaiting-merge' } })).toBe('Merging')
    expect(short({ kind: 'external', explanation: { codeHostReason: 'merged' } })).toBe('Finishing')
    expect(short({ kind: 'setup' })).toBe('Setup')
    expect(short({ kind: 'setup', explanation: { codeHostReason: 'merged' } })).toBe('Merged')
    expect(short({ kind: 'failure' })).toBe('Changes')
    expect(short({ kind: 'failure', explanation: { codeHostReason: 'ci-failed' } })).toBe('CI failed')
    expect(short({ kind: 'failure', explanation: { codeHostReason: 'merge-conflict' } })).toBe('Conflicts')
    expect(short({ kind: 'failure', explanation: { codeHostReason: 'changes-requested' } })).toBe('Changes')
    expect(short({ kind: 'failure', explanation: { codeHostReason: 'closed' } })).toBe('PR closed')
  })

  test("a reason that does not belong to the kind keeps the kind's short label; nothing and unknown kinds have none", () => {
    const short = workStreamDeliveryShortLabel
    expect(short({ kind: 'merge', explanation: { codeHostReason: 'ci-failed' } })).toBe('Merge')
    expect(short(undefined)).toBeNull()
    expect(short({ kind: 'future' as never })).toBeNull()
  })

  test('there is a short label exactly when there is a full one', () => {
    for (const kind of ['approval', 'review', 'merge', 'external', 'setup', 'failure'] as const) {
      expect(workStreamDeliveryShortLabel({ kind }) === null).toBe(workStreamDeliveryLabel({ kind }) === null)
    }
  })
})

describe('workStreamDeliveryLabel', () => {
  test('a merge review says Review Before Merge, in the words Needs you uses; other approvals keep Approve Delivery', () => {
    expect(workStreamDeliveryLabel({ kind: 'approval', mergeReview: true })).toBe('Review Before Merge')
    expect(workStreamDeliveryLabel({ kind: 'approval', mergeReview: true })!.toLowerCase()).toBe(
      WAIT_PHRASES.reviewBeforeMerge
    )
    expect(workStreamDeliveryLabel({ kind: 'approval' })).toBe('Approve Delivery')
    expect(workStreamDeliveryLabel({ kind: 'approval', approvalWaitId: 'w' })).toBe('Approve Delivery')
  })

  test('other kinds keep their code-host refinement or generic label; nothing and unknown kinds have none', () => {
    expect(workStreamDeliveryLabel({ kind: 'merge', mergeReview: true })).toBe('Merge Pull Request')
    expect(workStreamDeliveryLabel({ kind: 'failure', explanation: { codeHostReason: 'ci-failed' } })).toBe('CI failed')
    expect(workStreamDeliveryLabel({ kind: 'external' })).toBe('Awaiting Code Host')
    expect(workStreamDeliveryLabel(undefined)).toBeNull()
    expect(workStreamDeliveryLabel({ kind: 'future' as never })).toBeNull()
  })

  test('the running secondary label names a merge review the same way', () => {
    const running = { status: 'active' as const, derivedState: 'in_progress' as const, openWaits: [] }
    expect(workStreamSecondaryDeliveryLabel({ ...running, delivery: { kind: 'approval', mergeReview: true } })).toBe(
      'Review Before Merge'
    )
    expect(workStreamSecondaryDeliveryLabel({ ...running, delivery: { kind: 'approval' } })).toBe('Approve Delivery')
  })
})

describe('a merged stream held open from outside its crew', () => {
  const merged = (heldBy: WorkStreamMergeHold[]) =>
    ({ kind: 'external', explanation: { codeHostReason: 'merged', heldBy } }) as const

  test('names who holds it, each once, instead of saying it is finalizing', () => {
    expect(workStreamDeliveryLabel(merged([{ waitId: 'a', by: 'person', name: 'Noah' }]))).toBe('Merged; held by Noah')
    expect(
      codeHostDeliveryLabel(
        merged([
          { waitId: 'a', by: 'person', name: 'Noah' },
          { waitId: 'b', by: 'person', name: 'Noah' },
          { waitId: 'c', by: 'manager' },
          { waitId: 'd', by: 'dependency', name: '#1870' },
        ])
      )
    ).toBe('Merged; held by Noah, the manager and #1870')
    expect(
      workStreamMergeHoldLabel(
        merged([
          { waitId: 'a', by: 'person' },
          { waitId: 'b', by: 'operator' },
          { waitId: 'c', by: 'agent', name: 'Cascade' },
          { waitId: 'd', by: 'agent' },
          { waitId: 'e', by: 'dependency' },
          { waitId: 'f', by: 'system' },
        ])
      )
    ).toBe('Merged; held by a person, an operator, Cascade, an agent, a dependency and a system hold')
    expect(workStreamDeliveryShortLabel(merged([{ waitId: 'a', by: 'manager' }]))).toBe('Held')
  })

  test('names the holds whatever kind the delivery shows, and nothing changes without them', () => {
    expect(
      workStreamMergeHoldLabel({ kind: 'external', explanation: { heldBy: [{ waitId: 'a', by: 'manager' }] } })
    ).toBe('Merged; held by the manager')
    expect(workStreamDeliveryLabel(merged([]))).toBe('PR merged — finalizing delivery')
    expect(workStreamMergeHoldLabel(merged([]))).toBeNull()
    expect(workStreamMergeHoldLabel(undefined)).toBeNull()
  })

  test('once a hold closed without an approval, it says the delivery participant decides', () => {
    const decided = { kind: 'external', explanation: { codeHostReason: 'merged', mergeDecided: true } } as const
    expect(workStreamDeliveryLabel(decided)).toBe('Merged; delivery participant decides')
    expect(workStreamDeliveryShortLabel(decided)).toBe('Decide')
    // An open hold still names who holds it.
    expect(
      workStreamMergeHoldLabel({
        ...decided,
        explanation: { ...decided.explanation, heldBy: [{ waitId: 'a', by: 'manager' }] },
      })
    ).toBe('Merged; held by the manager')
  })

  test('the wait keeps the primary status, and the holds show beside it', () => {
    const facts = {
      status: 'queued' as const,
      derivedState: 'blocked' as const,
      openWaits: [{ id: 'a', type: 'manual' as const, actor: 'owner' as const }],
      delivery: merged([{ waitId: 'a', by: 'manager' }]),
    }
    expect(selectWorkStreamPresentationState(facts)).toBe('waiting_on_owner')
    expect(workStreamSecondaryDeliveryLabel(facts)).toBe('Merged; held by the manager')
    // Without the holds, a waiting stream shows no delivery label beside its wait, as before.
    expect(workStreamSecondaryDeliveryLabel({ ...facts, delivery: merged([]) })).toBeNull()
  })
})

describe('running delivery precedence boundaries', () => {
  for (const kind of ['approval', 'review', 'merge', 'external', 'setup', 'failure'] as const) {
    test(`${kind} never replaces a genuine blocker, pause, terminal or execution failure`, () => {
      const facts = {
        status: 'active' as const,
        derivedState: 'in_progress' as const,
        delivery: { kind },
        openWaits: [],
      }
      for (const [type, state] of [
        ['review', 'in_review'],
        ['question', 'waiting_on_answer'],
        ['dependency', 'waiting_on_dependency'],
        ['manual', 'blocked'],
      ] as const) {
        const blocked = { ...facts, openWaits: [{ type }] }
        expect(selectWorkStreamPresentationState(blocked)).toBe(state)
        expect(workStreamSecondaryDeliveryLabel(blocked)).toBeNull()
      }
      for (const override of [{ pause: true }, { status: 'done' as const }, { status: 'canceled' as const }]) {
        const stopped = { ...facts, ...override }
        expect(selectWorkStreamPresentationState(stopped)).toBe(override.status ?? 'paused')
        expect(workStreamNeedsHumanAttention(stopped)).toBe(false)
        expect(workStreamSecondaryDeliveryLabel(stopped)).toBeNull()
      }
      expect(selectWorkStreamPresentationState({ ...facts, derivedState: 'execution_failed' })).toBe('execution_failed')
      expect(
        selectWorkStreamPresentationState({
          ...facts,
          derivedState: 'idle',
          hasActiveSlotWait: true,
          hasActiveMonitor: true,
        })
      ).toBe(`delivery_${kind}`)
      // Queue semantics are unchanged: a delivery refinement does not imply execution.
      expect(selectWorkStreamPresentationState({ ...facts, status: 'queued' })).toBe(`delivery_${kind}`)
      expect(selectWorkStreamPresentationState({ ...facts, hasActiveSlotWait: true, hasActiveMonitor: true })).toBe(
        'in_progress'
      )
    })
  }
  test('unknown delivery kinds do not invent secondary context or human actions', () => {
    const facts = {
      status: 'active' as const,
      derivedState: 'in_progress' as const,
      delivery: { kind: 'future' as never },
    }
    expect(workStreamSecondaryDeliveryLabel(facts)).toBeNull()
    expect(workStreamNeedsHumanAttention(facts)).toBe(false)
  })
})

describe('already-merged delivery setup label', () => {
  test('a setup presentation with a merged pull request says to finish, not to merge', () => {
    expect(
      codeHostDeliveryLabel({
        kind: 'setup',
        explanation: {
          setupReason: 'not-following-changes',
          codeHostReason: 'merged',
          pullRequests: [{ number: 56, state: 'merged' }],
        },
      })
    ).toBe('PR already merged — finish delivery')
    expect(
      codeHostDeliveryLabel({
        kind: 'setup',
        explanation: {
          setupReason: 'not-following-changes',
          codeHostReason: 'merged',
          pullRequests: [
            { number: 1, state: 'merged' },
            { number: 2, state: 'merged' },
          ],
        },
      })
    ).toBe('PRs already merged — finish delivery')
    // Without a server-owned merged reason the generic setup label stays.
    expect(codeHostDeliveryLabel({ kind: 'setup', explanation: { setupReason: 'not-following-changes' } })).toBeNull()
  })
})

describe('a delivery a dependency holds', () => {
  const held = [{ workStreamId: 'dependency-2028', number: 2028 }]
  const changesRequested = { kind: 'failure', explanation: { codeHostReason: 'changes-requested' } } as const

  test('names the dependencies it waits on, once each, and fails soft without numbers', () => {
    expect(workStreamDeliveryHoldLabel(undefined)).toBeNull()
    expect(workStreamDeliveryHoldLabel([])).toBeNull()
    expect(workStreamDeliveryHoldLabel(held)).toBe('Waiting on #2028')
    expect(
      workStreamDeliveryHoldLabel([
        { workStreamId: 'a', number: 1 },
        { workStreamId: 'b', number: 2 },
        { workStreamId: 'c', number: 3 },
      ])
    ).toBe('Waiting on #1, #2 and #3')
    expect(workStreamDeliveryHoldLabel([{ workStreamId: 'a', number: 1 }, { workStreamId: 'b' }])).toBe(
      'Waiting on Dependency'
    )
  })

  test('waits on its dependency, not on the code host, as Core sends it (no delivery fact)', () => {
    expect(selectWorkStreamPresentationState({ status: 'queued', openWaits: [], deliveryHeldBy: held })).toBe(
      'waiting_on_dependency'
    )
    expect(selectWorkStreamPresentationState({ status: 'active', openWaits: [], deliveryHeldBy: held })).toBe(
      'waiting_on_dependency'
    )
    // Older payload shape without waits: the hold still wins over a code-host derived state.
    expect(
      selectWorkStreamPresentationState({ status: 'active', derivedState: 'awaiting_delivery', deliveryHeldBy: held })
    ).toBe('waiting_on_dependency')
    expect(
      selectWorkStreamPresentationState({ status: 'active', delivery: changesRequested, deliveryHeldBy: held })
    ).toBe('waiting_on_dependency')
  })

  test("changes requested on the stream's own head, with nothing holding it, reads as before", () => {
    expect(selectWorkStreamPresentationState({ status: 'active', openWaits: [], delivery: changesRequested })).toBe(
      'delivery_failure'
    )
    expect(codeHostDeliveryLabel(changesRequested)).toBe('Changes requested')
    expect(
      selectWorkStreamPresentationState({
        status: 'active',
        openWaits: [],
        delivery: changesRequested,
        deliveryHeldBy: [],
      })
    ).toBe('delivery_failure')
  })

  test('pause, explicit waits, failures and live work keep their precedence', () => {
    const base = { status: 'active' as const, openWaits: [], deliveryHeldBy: held, delivery: changesRequested }
    expect(selectWorkStreamPresentationState({ ...base, pause: { id: 'pause' } })).toBe('paused')
    expect(selectWorkStreamPresentationState({ ...base, openWaits: [{ type: 'question' }] })).toBe('waiting_on_answer')
    expect(selectWorkStreamPresentationState({ ...base, derivedState: 'execution_failed' })).toBe('execution_failed')
    expect(selectWorkStreamPresentationState({ ...base, derivedState: 'in_progress' })).toBe('in_progress')
    expect(workStreamSecondaryDeliveryLabel({ ...base, derivedState: 'in_progress' })).toBe('Waiting on #2028')
    // Idle and waiting rows already say it in the primary status.
    expect(workStreamSecondaryDeliveryLabel(base)).toBeNull()
    expect(workStreamNeedsHumanAttention(base)).toBe(false)
  })

  test('Activity cards (and the Ficus Paper rows that read them) name the hold, in full and in a word', () => {
    expect(workStreamDeliveryContextLabels({ deliveryHeldBy: held })).toEqual({
      label: 'Waiting on #2028',
      shortLabel: 'Dependency',
    })
    expect(workStreamDeliveryContextLabels({ delivery: changesRequested })).toEqual({
      label: 'Changes requested',
      shortLabel: 'Changes',
    })
    expect(workStreamDeliveryContextLabels({})).toEqual({ label: null, shortLabel: null })
  })

  test("a delivery approval is a person's gate, not a code-host state, and keeps its label", () => {
    expect(
      selectWorkStreamPresentationState({
        status: 'active',
        openWaits: [{ id: 'approve', type: 'manual' }],
        delivery: { kind: 'approval', approvalWaitId: 'approve' },
        deliveryHeldBy: held,
      })
    ).toBe('delivery_approval')
  })
})
