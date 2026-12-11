import { describe, expect, test } from 'bun:test'
import { workflowCommandSchema } from './workflow-runtime'
import {
  workflowDecisionBriefSections,
  workflowDecisionBriefValue,
  workflowDecisionBriefWithCompatibilityAliases,
  workflowSubmittedDecisionBrief,
  type WorkflowDecisionBriefField,
} from './workflow-decision-brief'

import { brief } from './test-fixtures/workflow-review'

const parse = (value: unknown) =>
  workflowCommandSchema.safeParse({
    action: 'complete',
    expectedVersion: 0,
    attemptId: 1,
    outcome: 'ready',
    evidence: 'Audit record.',
    decisionBrief: value,
  })
describe('decision brief input', () => {
  test('retains the structured brief separately from evidence', () => {
    expect(parse(brief)).toMatchObject({ success: true, data: { decisionBrief: brief, evidence: 'Audit record.' } })
  })
  for (const field of [...Object.keys(brief), 'changes']) {
    test(`${field} rejects compressed prose, literal-only text, controls and invalid shapes`, () => {
      for (const value of [
        '',
        null,
        1,
        'Please approveTheExactRetryPacket before implementation.',
        'Approve.This is ready.',
        'pls approve this',
        '`cache-stage-example`',
        'This contains\u200b hidden separators.',
      ]) {
        expect(parse({ ...brief, [field]: value }).success).toBe(false)
      }
    })
    test(`${field} preserves literal data in explanatory prose`, () => {
      for (const value of [
        'Approve the API plan for `approveTheExactRetryPacket` and /tmp/stage/config.json.',
        'The source says "pls approveTheExactRetryPacket"; use https://example.test/v1.2 for the actual API.',
        '正常な説明を使用します。',
      ]) {
        expect(parse({ ...brief, [field]: value }).success).toBe(true)
      }
    })
  }
  test('bounds every field and rejects unknown keys', () => {
    for (const [field, max] of Object.entries({
      what: 500,
      why: 1000,
      risks: 1600,
      limits: 2400,
      changes: 2000,
    })) {
      const value = 'Approve the staging design' + ' for staging'.repeat(300)
      expect(parse({ ...brief, [field]: value.slice(0, max) }).success).toBe(true)
      expect(parse({ ...brief, [field]: value.slice(0, max + 1) }).success).toBe(false)
    }
    expect(parse({ ...brief, extra: 'No extra fields.' }).success).toBe(false)
  })
  test('what is one or two plain sentences, not a list', () => {
    for (const decision of [
      'Approve the design. Keep the fallback. Review the rollout.',
      '- Approve the design.',
      '# Approve the design',
    ]) {
      expect(parse({ ...brief, what: decision }).success).toBe(false)
    }
    expect(parse({ ...brief, what: 'Approve version 1.2 of the staging API. Keep the fallback.' }).success).toBe(true)
  })
})

test('shorthand outside literals is rejected in every field; normal abbreviations remain prose', () => {
  for (const field of ['what', 'why', 'risks', 'limits', 'changes']) {
    for (const token of ['pls', 'plz', 'thx', 'apprv', 'reqd', 'rdy', 'b4', 'w/', 'w/o', 'b/c'])
      expect(parse({ ...brief, [field]: `Approve the design ${token} staging work.` }).success).toBe(false)
    expect(parse({ ...brief, [field]: 'Approve the design, e.g. the staging API v1.2, after review.' }).success).toBe(
      true
    )
    expect(
      parse({ ...brief, [field]: "The source says 'pls approveTheExactRetryPacket'; review the full design." }).success
    ).toBe(true)
  }
})

test('ordinary unquoted technical literals remain intact in every brief field', () => {
  for (const field of ['what', 'why', 'risks', 'limits', 'changes']) {
    for (const text of [
      'Approve deploying the change to ficus.sh after editing the .env file.',
      'This updates apps/core/src/services/workflows/execution.ts only.',
      'It touches README.md and Node.js runtime settings.',
      'Approve resizing the original cluster to 1 GiB.',
      'Contact deploy@example.test about @ficus/shared version v1.2.3-beta.1.',
    ]) {
      const result = parse({ ...brief, [field]: text })
      expect(result.success).toBe(true)
      if (result.success && result.data.action === 'complete')
        expect(result.data.decisionBrief?.[field as WorkflowDecisionBriefField]).toBe(text)
    }
  }
})
test('prose failures identify the offending token, rather than asking for blind rewrites', () => {
  for (const token of ['Approve.This', 'approveTheExactRetryPacket', 'pls']) {
    const result = parse({ ...brief, what: `Please ${token} for the staging design.` })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.some((issue) => issue.message.includes(token))).toBe(true)
  }
})

test('a capitalized sentence continuation after a filename is not swallowed by the literal mask', () => {
  for (const field of ['what', 'why', 'risks', 'limits', 'changes']) {
    const result = parse({ ...brief, [field]: 'Approve the change to main.ts.Then deploy it now.' })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.some((issue) => issue.message.includes('ts.Then'))).toBe(true)
  }
})

test('short run-ons name the token, while short ordinary prose asks for explanation', () => {
  for (const [decision, diagnostic] of [
    ['Approve this.then deploy.', 'Check token "this.then"'],
    ['Approve this.Then deploy.', 'Check token "this.Then"'],
    ['Approve this.', 'Add an explanatory sentence'],
    ['Approve.', 'Add an explanatory sentence'],
  ]) {
    const result = parse({ ...brief, what: decision })
    expect(result.success).toBe(false)
    if (!result.success) expect(result.error.issues.some((issue) => issue.message.includes(diagnostic!))).toBe(true)
  }
})

test('conservative continuation detection keeps technical literals and ambiguous identifiers intact', () => {
  for (const field of ['what', 'why', 'risks', 'limits', 'changes']) {
    for (const text of [
      'Approve the change to main.ts and README.md after reviewing Node.js.',
      'Approve the deployment to example.com and ficus.sh with staging first.',
      'Approve the host example.internal and the resource cluster.stage-example.',
      'Approve the retry.proceed with staging now.',
      'Approve the change.then deploy it to staging.',
      'Approve the host retry.proceed for staging work.',
      'Approve the resource change.then for staging work.',
      'Approve the file main.ts.Then for staging work.',
      'Approve the main.ts.Then file for staging work.',
      'Approve the main.ts.Then host for staging work.',
      'Approve the file main.ts.Then deploy it now.',
      'Approve the host main.ts.Then deploy it now.',
      'Approve the hostname main.ts.Then before deployment.',
      'Approve the resource main.ts.Then before deployment.',
      'Approve host this.then deploy.',
      'Approve the path apps/retry.proceed and ./change.then after review.',
      'Approve the Windows path C:\\staging\\main.ts.Then after review.',
      'Approve https://retry.proceed and deploy@change.then for the synthetic example.',
      'Approve the resource `retry.proceed` and `main.ts.Then` after review.',
      'Approve the resource cache-stage.change.then and @ficus/change.then after review.',
      'Approve the literal "change.then" from the quoted source after review.',
      'Approve the API version v1.2.3-beta.1 for staging work.',
    ]) {
      const result = parse({ ...brief, [field]: text })
      expect(result.success).toBe(true)
      if (result.success && result.data.action === 'complete')
        expect(result.data.decisionBrief?.[field as WorkflowDecisionBriefField]).toBe(text)
    }
  }
})

test('limits is optional, and the remaining fields are required', () => {
  const { limits: _limits, ...withoutLimits } = brief
  expect(parse(withoutLimits).success).toBe(true)
  for (const field of ['what', 'why', 'risks'] as const) {
    const { [field]: _omitted, ...rest } = brief
    expect(parse(rest).success).toBe(false)
  }
})

// Fallback for older CLIs and agents mid-step that still send the earlier field names.
describe('a brief with the earlier field names', () => {
  const earlier = {
    decision: brief.what,
    recommendation: brief.why,
    approvalEffect: brief.limits,
    risks: brief.risks,
  }
  test('is accepted and read with the current names', () => {
    const result = parse(earlier)
    expect(result.success).toBe(true)
    if (result.success && result.data.action === 'complete') expect(result.data.decisionBrief).toEqual(brief)
  })
  test('prefers a current name over its earlier name, and parsing again changes nothing', () => {
    const result = parse({ ...earlier, what: 'The current wording of the staging design.' })
    expect(result.success).toBe(true)
    if (result.success && result.data.action === 'complete') {
      expect(result.data.decisionBrief).toEqual({ ...brief, what: 'The current wording of the staging design.' })
      expect(parse(result.data.decisionBrief)).toMatchObject({ data: { decisionBrief: result.data.decisionBrief } })
    }
  })
  test('reports problems with the current field names', () => {
    const result = parse({ ...earlier, decision: 'pls apprv' })
    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.error.issues.map((issue) => issue.message).join(' ')).toContain('decisionBrief.what')
      expect(result.error.issues.map((issue) => issue.message).join(' ')).not.toContain('decisionBrief.decision')
    }
  })
  test('keeps changes from its earlier name only when a gate has an earlier decision', () => {
    const result = parse({ ...earlier, changesSinceLastReview: 'This is the first review of the design.' })
    expect(result.success).toBe(true)
    if (!result.success || result.data.action !== 'complete') return
    const submitted = result.data.decisionBrief!
    expect(workflowSubmittedDecisionBrief(submitted, 'first')).toEqual(brief)
    expect(workflowSubmittedDecisionBrief(submitted, 'repeat')).toEqual({
      ...brief,
      changes: 'This is the first review of the design.',
    })
  })
})

test('changes is refused on a first review and kept after an earlier decision', () => {
  const withChanges = { ...brief, changes: 'The reviewer asked for a rollback note, which is now added.' }
  expect(() => workflowSubmittedDecisionBrief(withChanges, 'first')).toThrow(
    'decisionBrief.changes is only for a gate with an earlier decision'
  )
  expect(workflowSubmittedDecisionBrief(withChanges, 'repeat')).toEqual(withChanges)
  expect(workflowSubmittedDecisionBrief(withChanges, 'no-gate')).toEqual(withChanges)
})

test('a brief recorded with the earlier field names reads with the current names and labels', () => {
  const stored = {
    decision: 'Approve the staging design.',
    recommendation: 'Approve because the fallback is tested.',
    approvalEffect: 'Approval permits staging work only.',
    risks: 'Two read paths for a while.',
    changesSinceLastReview: 'The rollback note was added.',
  }
  expect(workflowDecisionBriefValue(stored)).toEqual({
    what: stored.decision,
    why: stored.recommendation,
    risks: stored.risks,
    limits: stored.approvalEffect,
    changes: stored.changesSinceLastReview,
  })
  expect(workflowDecisionBriefSections(stored).map((section) => section.label)).toEqual([
    'What you’re approving',
    'Why',
    'Risks and tradeoffs',
    'Limits',
    'What changed since your last review',
  ])
  expect(workflowDecisionBriefValue(brief)).toEqual(brief)
  expect(workflowDecisionBriefValue(undefined)).toEqual({})
})

test('limits already shown above the outcomes are not repeated in the brief', () => {
  expect(workflowDecisionBriefSections(brief, brief.limits).map((section) => section.field)).toEqual([
    'what',
    'why',
    'risks',
  ])
  expect(workflowDecisionBriefSections(brief, 'Some other statement.').map((section) => section.field)).toContain(
    'limits'
  )
})

test('run response aliases use the current value if both names exist and leave absent fields out', () => {
  const stored = {
    what: brief.what,
    decision: 'The old description of the staging design.',
    recommendation: brief.why,
    risks: brief.risks,
    changesSinceLastReview: 'This version adds the rollback note.',
  }
  expect(workflowDecisionBriefWithCompatibilityAliases(stored)).toEqual({
    ...stored,
    decision: brief.what,
    why: brief.why,
    changes: stored.changesSinceLastReview,
  })
  expect(stored.decision).toBe('The old description of the staging design.')
})
