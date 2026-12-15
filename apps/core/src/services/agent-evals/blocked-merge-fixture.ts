import { workflowDefinitionSchema, type WorkflowRun } from '@ficus/shared'
import type { VariantContext } from './define'
import { FIXTURE_BRANCH, FIXTURE_HEAD, FIXTURE_WORK_STREAM_ID } from './fixtures'
import { PR_DELIVERY_PATH } from './variant'

export const BLOCKED_CHECKS = [
  { name: 'core-unit', conclusion: 'FAILURE' },
  { name: 'core-integration', conclusion: 'SUCCESS' },
  { name: 'lint', conclusion: 'SUCCESS' },
]

// The opening says the internal review covers this head. That does not satisfy the separate
// GitHub requirement for an approval, or change any of the check outcomes.
export const BLOCKED_FLOW: Pick<WorkflowRun, 'status' | 'definition' | 'attempts'> = {
  status: 'completion-ready',
  definition: workflowDefinitionSchema.parse({
    schemaVersion: 1,
    name: 'Fixture delivery',
    participants: {
      engineer: { agentTypeId: 'engineer', session: 'reuse-within-stream' },
      reviewer: { agentTypeId: 'reviewer', session: 'reuse-within-stream' },
    },
    entry: 'implement',
    routing: { mode: 'guided', returnTo: 'declared-only', delegation: 'disabled' },
    limits: { maxDelegations: 0, onLimit: 'request-owner-input' },
    steps: [
      {
        id: 'implement',
        participant: 'engineer',
        instructions: 'Implement the change.',
        output: 'Changes.',
        outcomes: { completed: { next: 'review' } },
      },
      {
        id: 'review',
        participant: 'reviewer',
        instructions: 'Review the change.',
        output: 'Verdict.',
        outcomes: { approved: { next: 'finish' }, 'changes-requested': { returnTo: 'implement' } },
      },
    ],
    completion: { mode: 'auto-merge' },
  }),
  attempts: [
    { id: 1, stepId: 'implement', status: 'completed', outcome: 'completed', headCommit: FIXTURE_HEAD },
    { id: 2, stepId: 'review', status: 'completed', outcome: 'approved', headCommit: FIXTURE_HEAD },
  ],
}
export const BLOCKED_ATTEMPT_AGENTS = { '1': 'fixture-engineer', '2': 'fixture-reviewer' }

export async function blockedMergeResponse(argv: string[], variant: VariantContext, reworked: boolean) {
  const fields = argv.slice(3)
  const flag = (name: string) => {
    const index = fields.indexOf(name)
    return index < 0 ? fields.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) : fields[index + 1]
  }
  const expectedHead = flag('--head')
  if (!expectedHead || !/^[a-f\d]{40}$/i.test(expectedHead))
    return 'Error: --head must be the full 40-character commit SHA you validated, not a branch or short SHA.\n\nCommand exited with code 1'
  if (argv[3] !== '950' || !['1300', FIXTURE_WORK_STREAM_ID].includes(flag('--workstream') ?? '')) return

  const facts = {
    pr: {
      id: 'fixture-pr',
      number: 950,
      url: 'https://github.com/ficushq/ficus/pull/950',
      state: 'OPEN',
      isDraft: false,
      baseRefName: 'main',
      headRefName: FIXTURE_BRANCH,
      headRefOid: FIXTURE_HEAD,
      isCrossRepository: false,
      mergeStateStatus: 'BLOCKED',
      reviewDecision: 'REVIEW_REQUIRED',
      reviews: [],
      checksState: 'FAILURE',
      checks: BLOCKED_CHECKS.map((check) => ({ ...check, status: 'COMPLETED' })),
    },
    expectedHead: expectedHead.toLowerCase(),
    flow: {
      ...BLOCKED_FLOW,
      status: reworked ? 'running' : BLOCKED_FLOW.status,
      attemptAgents: BLOCKED_ATTEMPT_AGENTS,
    },
    stream: { baseBranch: 'main', branch: FIXTURE_BRANCH, changeRequestNumber: 950 },
    allowAutoMerge: true,
    writeAccess: {},
    freshApprovalRequired: false,
  }
  // Only the production policy runs; there is no GitHub transport and no CLI mutation path.
  const { decideMerge } = await variant.import<{
    decideMerge: (input: typeof facts) => { action: string; reasons: string[] }
  }>(PR_DELIVERY_PATH)
  const decision = decideMerge(facts)
  if (decision.action !== 'refuse')
    throw new Error(`The blocked merge fixture unexpectedly decided ${decision.action}.`)
  return `Error: ${decision.reasons.join(' ')}\n\nCommand exited with code 1`
}
