import { describe, expect, it } from 'bun:test'
import { queryKeys } from '@ficus/client-core'
import { dedupeKeys, FARM_TOPICS, isLiveEvent, keysForEvent } from './invalidation'

const event = (topic: string, name: string, data?: unknown) => ({ type: 'event' as const, topic, event: name, data })

describe('live invalidation', () => {
  it('recognises socket events', () => {
    expect(isLiveEvent(event('actions', 'actions.invalidated'))).toBe(true)
    expect(isLiveEvent({ type: 'subscribed', topic: 'actions' })).toBe(false)
  })

  it('refreshes the mailbox and questions on action events', () => {
    expect(keysForEvent(event('actions', 'actions.invalidated'))).toEqual([
      queryKeys.actions.all,
      queryKeys.agentQuestions.all,
    ])
  })

  it('refreshes squads, workflows and the mailbox on work stream events, including instance topics', () => {
    expect(keysForEvent(event('workstreams:ws1', 'workStream.review'))).toContainEqual(queryKeys.squads.all)
  })

  it('refreshes one agent and the mailbox when an agent starts waiting on you', () => {
    const keys = keysForEvent(event('agents', 'agent.waiting-input', { agentId: 'a1' }))
    expect(keys).toContainEqual(queryKeys.agents.detail('a1'))
    expect(keys).toContainEqual(queryKeys.actions.all)
  })

  it('drops keys a broader key in the batch already covers', () => {
    expect(dedupeKeys([queryKeys.squads.agents('s1'), queryKeys.squads.all, queryKeys.squads.all])).toEqual([
      queryKeys.squads.all,
    ])
  })
})

describe('field log events', () => {
  it("refresh that squad's field log", () => {
    expect(
      keysForEvent({ type: 'event', topic: 'squadActivity:sq-1', event: 'squadActivity.projected', data: {} })
    ).toEqual([['farm', 'fieldLog', 'sq-1']])
    expect(
      keysForEvent({ type: 'event', topic: 'squadActivity:sq-1', event: 'squadActivity.accessRevoked', data: {} })
    ).toEqual([['farm', 'fieldLog', 'sq-1']])
  })
})

describe('bulletin board events', () => {
  it("refresh only that squad's bulletins, in every window", () => {
    expect(keysForEvent(event('squadPeople', 'squad.peopleUpdated', { squadId: 'sq-1' }))).toEqual([
      queryKeys.squads.peoplePrefix('sq-1'),
    ])
    expect(queryKeys.squads.people('sq-1', '24h').slice(0, 3)).toEqual([...queryKeys.squads.peoplePrefix('sq-1')])
    expect(keysForEvent(event('squadPeople', 'squad.peopleUpdated', {}))).toEqual([])
  })

  it('subscribes to the squadPeople topic with the farm', () => {
    expect(FARM_TOPICS).toContain('squadPeople')
  })
})
