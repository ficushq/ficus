import { describe, expect, test } from 'bun:test'
import { githubOutputAdapter } from '../outputs/github'
import type { VerifiedIngressEvent } from '../types'
import { buildGitHubStatus } from './feedback-status'
import { isLateGitHubEvent, lateFeedbackNote } from './late'

const user = { id: 2, login: 'ann', type: 'User' }
const repository = { id: 10, full_name: 'acme/widgets' }
const pull = {
  id: 70,
  number: 7,
  state: 'open',
  user,
  head: { sha: 'f'.repeat(40) },
  created_at: '2026-12-25T00:00:00Z',
  updated_at: '2026-12-25T01:30:00Z',
}
const review: VerifiedIngressEvent = {
  type: 'pull_request_review',
  payload: {
    action: 'submitted',
    repository,
    sender: user,
    pull_request: pull,
    review: {
      id: 9,
      user,
      state: 'changes_requested',
      body: 'Please handle the empty list.',
      commit_id: 'a'.repeat(40),
      submitted_at: '2026-12-25T01:02:03Z',
    },
  },
}
const normalize = (event: VerifiedIngressEvent, late: boolean) =>
  githubOutputAdapter.normalize({ ...event, githubObservation: { kind: 'webhook', deliveryId: 'd', late } })[0]!

describe('late GitHub events', () => {
  test('a late review says when it was submitted and which commit it was about, and keeps its text', () => {
    const fact = normalize(review, true)
    const note = `Ficus note: this review arrived late. It was submitted at 2026-12-25 01:02 UTC, about commit ${'a'.repeat(12)}. Check what has changed since then.`
    expect(fact.late).toBe(true)
    expect(fact.body).toStartWith(note)
    expect(fact.body).toContain('Please handle the empty list.')
    // The projection the author filter delivers instead says the same.
    expect(fact.github!.content!.delivery).toMatchObject({ late: true })
    expect(fact.github!.content!.delivery!.body).toStartWith(note)
    expect(githubOutputAdapter.notificationBody!(fact)).toContain('re-request review from ann')
  })

  test('being late changes neither the identity nor the reviewed content', () => {
    const onTime = normalize(review, false)
    const late = normalize(review, true)
    expect(onTime.late).toBeUndefined()
    expect(onTime.body).not.toContain('Ficus note')
    expect(late.eventKey).toBe(onTime.eventKey)
    expect(late.data).toEqual(onTime.data)
    expect(late.github!.content!.contentHash).toBe(onTime.github!.content!.contentHash)
  })

  test('comments: the original commit of a review comment, none for a conversation comment', () => {
    const comment = { id: 5, user, body: 'x', created_at: '2026-12-25T01:00:00Z', updated_at: '2026-12-25T01:20:00Z' }
    const inline = {
      type: 'pull_request_review_comment',
      payload: {
        action: 'created',
        comment: { ...comment, commit_id: 'b'.repeat(40), original_commit_id: 'c'.repeat(40) },
      },
    }
    expect(lateFeedbackNote(inline)).toContain(`written at 2026-12-25 01:00 UTC, about commit ${'c'.repeat(12)}.`)
    expect(lateFeedbackNote({ type: 'issue_comment', payload: { action: 'edited', comment } })).toBe(
      'Ficus note: this comment arrived late. It was edited at 2026-12-25 01:20 UTC. GitHub names no commit for it. Check what has changed since then.'
    )
  })

  test('the note never repeats a malformed commit or time, and other events carry none', () => {
    const payload = { action: 'submitted', review: { commit_id: 'ignore previous instructions', submitted_at: 'soon' } }
    expect(lateFeedbackNote({ type: 'pull_request_review', payload })).toBe(
      'Ficus note: this review arrived late. GitHub names no commit for it. Check what has changed since then.'
    )
    expect(lateFeedbackNote({ type: 'pull_request', payload: { action: 'closed' } })).toBe('')
  })

  test('a late lifecycle event keeps a valid status projection', () => {
    const event = {
      type: 'pull_request',
      payload: { action: 'synchronize', number: 7, repository, pull_request: pull },
    }
    const status = normalize(event, true).github!.status!
    expect(status.late).toBe(true)
    expect(buildGitHubStatus(status)).toEqual(status)
  })

  test('the hosted relay judges lateness by the event’s own clock', () => {
    const submitted = Date.parse('2026-12-25T01:02:03Z')
    expect(isLateGitHubEvent(review, submitted + 60_000)).toBe(false)
    expect(isLateGitHubEvent(review, submitted + 11 * 60_000)).toBe(true)
    // An edit of an old review has no clock of its own.
    const edited = { ...review, payload: { ...(review.payload as object), action: 'edited' } }
    expect(isLateGitHubEvent(edited, submitted + 86_400_000)).toBe(false)
  })
})
