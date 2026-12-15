import { describe, expect, test } from 'bun:test'
import {
  agentLabelParts,
  agentSenderLabel,
  agentTypeLabel,
  agentTypeNoun,
  formatAgentLabel,
  typeFirstAgentLabel,
  typeFirstAgentLabels,
  type TypeFirstAgentLabelsAgent,
} from './agentLabel'

describe('agentLabelParts', () => {
  test('purpose leads, name is secondary', () => {
    expect(agentLabelParts({ name: 'Quartz', purpose: 'Billing migration' })).toEqual({
      primary: 'Billing migration',
      secondary: 'Quartz',
    })
  })

  test('falls back to name when no purpose', () => {
    expect(agentLabelParts({ name: 'Quartz', purpose: '' })).toEqual({ primary: 'Quartz' })
    expect(agentLabelParts({ name: 'Quartz' })).toEqual({ primary: 'Quartz' })
  })

  test('falls back to agentTypeId then "Agent"', () => {
    expect(agentLabelParts({ agentTypeId: 'consultant' })).toEqual({ primary: 'consultant' })
    expect(agentLabelParts({})).toEqual({ primary: 'Agent' })
  })

  test('drops a redundant name equal to the purpose', () => {
    expect(agentLabelParts({ name: 'Quartz', purpose: 'Quartz' })).toEqual({ primary: 'Quartz' })
  })

  test('formatAgentLabel joins with a separator', () => {
    expect(formatAgentLabel({ name: 'Quartz', purpose: 'Billing migration' })).toBe('Billing migration · Quartz')
    expect(formatAgentLabel({ name: 'Quartz' })).toBe('Quartz')
  })
})

describe('typeFirstAgentLabel', () => {
  test('leads with the type and adds what the agent works on, else its purpose', () => {
    expect(typeFirstAgentLabel({ agentTypeId: 'engineer', purpose: 'Onboarding', workingOn: '#12 · Implement' })).toBe(
      'Engineer (#12 · Implement)'
    )
    expect(typeFirstAgentLabel({ agentTypeId: 'engineer', purpose: ' Onboarding ' })).toBe('Engineer (Onboarding)')
    expect(typeFirstAgentLabel({ agentTypeId: 'general-purpose', purpose: '' })).toBe('General Purpose')
  })

  test('uses the squad’s name for the type when it is known', () => {
    expect(typeFirstAgentLabel({ agentTypeId: 'engineer', typeName: 'Builder', purpose: 'Payments' })).toBe(
      'Builder (Payments)'
    )
    expect(typeFirstAgentLabel({ agentTypeId: 'engineer', typeName: '  ' })).toBe('Engineer')
  })

  test('the built-in general type reads "General Purpose agent", never a bare "General"', () => {
    expect(agentTypeNoun({ agentTypeId: 'general' })).toBe('General Purpose agent')
    expect(agentTypeNoun({ agentTypeId: 'general', typeName: 'General Purpose' })).toBe('General Purpose agent')
    expect(agentTypeNoun({ agentTypeId: 'general', typeName: 'Helper' })).toBe('Helper agent')
    expect(agentTypeNoun({ agentTypeId: 'general', typeName: 'Helper Agent' })).toBe('Helper Agent')
    expect(typeFirstAgentLabel({ agentTypeId: 'general', purpose: 'Docs' })).toBe('General Purpose agent (Docs)')
    expect(agentSenderLabel({ agentTypeId: 'general', agentTypeName: 'General Purpose' })).toBe('General Purpose agent')
    // Other types are unchanged.
    expect(agentTypeNoun({ agentTypeId: 'engineer' })).toBe('Engineer')
  })

  test('never names the agent; an unknown type reads "Agent"', () => {
    expect(typeFirstAgentLabel({ agentTypeId: null })).toBe('Agent')
    expect(agentTypeLabel('product_lead')).toBe('Product Lead')
  })
})

describe('typeFirstAgentLabels', () => {
  const ids = (labels: Map<string, string>) => Object.fromEntries(labels)

  test('names each agent by its type; two of one type add what they work on, else purpose, else name', () => {
    const labels = typeFirstAgentLabels([
      { id: 'b-1', agentTypeId: 'engineer', typeName: 'Builder', name: 'Ada', purpose: 'Docs' },
      { id: 'b-2', agentTypeId: 'engineer', typeName: 'Builder', name: 'Quinn' },
      { id: 'b-3', agentTypeId: 'engineer', typeName: 'Builder', name: 'Rex', purpose: 'Docs', workingOn: '#12' },
      { id: 'm-1', agentTypeId: 'manager', name: 'Cascade', purpose: 'Triage' },
      { id: 'b-1', agentTypeId: 'engineer', typeName: 'Builder', name: 'Ada', purpose: 'Docs' },
    ])
    expect(ids(labels)).toEqual({
      'b-1': 'Builder (Docs)',
      'b-2': 'Builder (Quinn)',
      'b-3': 'Builder (#12)',
      'm-1': 'Manager',
    })
  })

  test('tells unnamed agents of one type apart by a short ID, or by an ordinal in input order', () => {
    const agents = [
      { id: 'aaaaaaaa-1111', agentTypeId: 'engineer', name: ' ', purpose: '' },
      { id: 'bbbbbbbb-2222', agentTypeId: 'engineer' },
      { id: 'cccccccc-3333', agentTypeId: 'engineer', purpose: 'Docs' },
      { id: 'dddddddd-4444', agentTypeId: 'engineer' },
      { id: 'eeeeeeee-5555', agentTypeId: 'general' },
      { id: 'ffffffff-6666', agentTypeId: 'general' },
    ]
    expect(ids(typeFirstAgentLabels(agents))).toEqual({
      'aaaaaaaa-1111': 'Engineer (aaaaaaaa)',
      'bbbbbbbb-2222': 'Engineer (bbbbbbbb)',
      'cccccccc-3333': 'Engineer (Docs)',
      'dddddddd-4444': 'Engineer (dddddddd)',
      'eeeeeeee-5555': 'General Purpose agent (eeeeeeee)',
      'ffffffff-6666': 'General Purpose agent (ffffffff)',
    })
    // Engineers include one with a purpose, so every unlabelled engineer is numbered; the general
    // agents have no detail at all, so the first keeps the bare type.
    expect(ids(typeFirstAgentLabels(agents, { unnamed: 'ordinal' }))).toEqual({
      'aaaaaaaa-1111': 'Engineer 1',
      'bbbbbbbb-2222': 'Engineer 2',
      'cccccccc-3333': 'Engineer (Docs)',
      'dddddddd-4444': 'Engineer 3',
      'eeeeeeee-5555': 'General Purpose agent',
      'ffffffff-6666': 'General Purpose agent 2',
    })
  })

  test('numbers every unlabelled agent once one of its type has a purpose, name or work, in input order', () => {
    const mixed = (labelled: Partial<TypeFirstAgentLabelsAgent>) =>
      ids(
        typeFirstAgentLabels(
          [
            { id: 'x', agentTypeId: 'engineer' },
            { id: 'docs', agentTypeId: 'engineer', ...labelled },
            { id: 'y', agentTypeId: 'engineer', name: '  ' },
          ],
          { unnamed: 'ordinal' }
        )
      )
    expect(mixed({ purpose: 'Docs' })).toEqual({ x: 'Engineer 1', docs: 'Engineer (Docs)', y: 'Engineer 2' })
    expect(mixed({ name: 'Ada' })).toEqual({ x: 'Engineer 1', docs: 'Engineer (Ada)', y: 'Engineer 2' })
    expect(mixed({ workingOn: '#12' })).toEqual({ x: 'Engineer 1', docs: 'Engineer (#12)', y: 'Engineer 2' })
    // One unlabelled agent beside a labelled one is still numbered.
    expect(
      ids(
        typeFirstAgentLabels(
          [
            { id: 'docs', agentTypeId: 'engineer', purpose: 'Docs' },
            { id: 'x', agentTypeId: 'engineer' },
          ],
          { unnamed: 'ordinal' }
        )
      )
    ).toEqual({ docs: 'Engineer (Docs)', x: 'Engineer 1' })
    // A whitespace-only detail is no label, so that group keeps the bare first ordinal.
    expect(mixed({ purpose: ' ', name: '' })).toEqual({ x: 'Engineer', docs: 'Engineer 2', y: 'Engineer 3' })
  })
})

describe('agentSenderLabel', () => {
  test('names an agent sender type first from its recorded metadata, and nothing else', () => {
    expect(agentSenderLabel({ name: 'Riley', agentTypeId: 'engineer', purpose: 'Fix inline PR rows' })).toBe(
      'Engineer (Fix inline PR rows)'
    )
    expect(agentSenderLabel({ name: 'Riley' }, 'engineer')).toBe('Engineer')
    // The configured type name wins over the title-cased id.
    expect(agentSenderLabel({ name: 'Ava', agentTypeId: 'system-manager', agentTypeName: 'User Assistant' })).toBe(
      'User Assistant'
    )
    expect(agentSenderLabel({ name: 'Noah' })).toBeNull()
    expect(agentSenderLabel(undefined)).toBeNull()
  })
})
