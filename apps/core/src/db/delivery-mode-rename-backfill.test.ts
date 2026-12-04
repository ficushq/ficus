import { expect, test } from 'bun:test'
import { upgradeFlowDeliveryModes, upgradeStreamCompletion } from './delivery-mode-rename-backfill'

// Former names are the fixtures of this migration: they are what it exists to rewrite.

test('flow JSON: every completion mode in a former spelling becomes the current one, prose stays', () => {
  const definition = {
    schemaVersion: 1,
    steps: [{ id: 'build', instructions: 'Open a pr-merge pull request. Never use local-merge.' }],
    completion: { mode: 'pr-merge', followChanges: true },
  }
  expect(upgradeFlowDeliveryModes(definition)).toEqual({
    ...definition,
    completion: { mode: 'reviewed-merge', followChanges: true },
  })
  const customizations = [
    { op: 'set-completion', completion: { mode: 'pr-auto-merge' } },
    { op: 'set-completion', completion: { mode: 'local-merge' } },
    { op: 'set-completion', completion: { mode: 'direct-merge' } },
  ]
  expect(upgradeFlowDeliveryModes(customizations)).toEqual([
    { op: 'set-completion', completion: { mode: 'auto-merge' } },
    { op: 'set-completion', completion: { mode: 'auto-merge' } },
    { op: 'set-completion', completion: { mode: 'direct-merge' } },
  ])
  // A held-back merge base and a run's recorded revisions are found wherever they nest.
  expect(upgradeFlowDeliveryModes({ base: { definition: { completion: { mode: 'pr-merge' } } } })).toEqual({
    base: { definition: { completion: { mode: 'reviewed-merge' } } },
  })
  // A legacy stream-create action (schedules) names the mode as completionMode.
  expect(upgradeFlowDeliveryModes({ kind: 'create', completionMode: 'pr-auto-merge' })).toEqual({
    kind: 'create',
    completionMode: 'auto-merge',
  })
  // A key that merely mentions a mode, and non-object values, stay as they are.
  for (const value of [null, 'pr-merge', 3, { mode: 'pr-merge' }, { completion: 'pr-merge' }])
    expect(upgradeFlowDeliveryModes(value)).toEqual(value)
})

test('stream completion: the three stored shapes, every other key kept', () => {
  const resolvedAt = '2026-12-02T00:00:00.000Z'
  expect(upgradeStreamCompletion({ completion: { mode: 'pr-merge' }, other: true })).toEqual({
    completion: { mode: 'reviewed-merge' },
    other: true,
  })
  // A stream that merged locally keeps its flow's mode, and the record moves to completion.merge.
  expect(
    upgradeStreamCompletion({
      completion: {
        mode: 'local-merge',
        completedAt: '2026-12-03T00:00:00.000Z',
        localMergeFallback: { from: 'pr-auto-merge', reason: 'no-code-host-remote', resolvedAt },
      },
      git: { branch: 'b' },
    })
  ).toEqual({
    completion: {
      mode: 'auto-merge',
      completedAt: '2026-12-03T00:00:00.000Z',
      merge: { method: 'local', reason: 'no-code-host-remote', resolvedAt },
    },
    git: { branch: 'b' },
  })
  // A stream whose flow selected local-merge itself is an auto-merge stream that merges locally.
  expect(upgradeStreamCompletion({ completion: { mode: 'local-merge', completedAt: 'x' } })).toEqual({
    completion: {
      mode: 'auto-merge',
      completedAt: 'x',
      merge: { method: 'local', reason: 'flow-selected-local-merge', resolvedAt: '' },
    },
  })
  // A malformed record is left for the readers, which treat it as no local merge.
  const malformed = { completion: { mode: 'local-merge', localMergeFallback: { from: 'pr-merge', reason: 'other' } } }
  expect(upgradeStreamCompletion(malformed)).toBe(malformed)
  // Current shapes and other metadata are unchanged, so a second run finds nothing.
  for (const value of [
    { completion: { mode: 'reviewed-merge', merge: { method: 'local', reason: 'no-github-connection', resolvedAt } } },
    { completion: { mode: 'deliverable' } },
    { nextSteps: 'pr-merge' },
    null,
  ])
    expect(upgradeStreamCompletion(value)).toBe(value)
})
