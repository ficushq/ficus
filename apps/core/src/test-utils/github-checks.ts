import type { IntegrationOutputFact } from '@ficus/shared'
import { githubOutputAdapter } from '../services/integrations/outputs/github'
import type { ChecksNotice } from '../services/integrations/github/checks-report'
import { PULL_REQUEST_CHECKS_EVENT } from '../services/integrations/github/pr-checks'

/** The fact Ficus's checks poll publishes for one commit, built through the real normalization. */
export function checksFact(
  repository: string,
  number: number,
  state: ChecksNotice['state'],
  options: {
    headSha?: string
    observedAt?: string
    draft?: boolean
    action?: ChecksNotice['action']
    notice?: Partial<ChecksNotice>
    repositoryId?: number
  } = {}
): IntegrationOutputFact {
  const failure = { name: 'test', workflow: 'CI', conclusion: 'failure', url: 'https://github.com/acme/widgets/runs/1' }
  const failed = state === 'failure' ? 1 : 0
  return githubOutputAdapter.normalize({
    type: PULL_REQUEST_CHECKS_EVENT,
    githubObservation: { kind: 'poll' },
    payload: {
      observedAt: options.observedAt ?? new Date().toISOString(),
      repository: { id: options.repositoryId ?? 10, full_name: repository },
      pullRequest: {
        number,
        headSha: options.headSha ?? 'a'.repeat(40),
        draft: options.draft ?? false,
        inMergeQueue: false,
        author: { login: 'octocat', type: 'User' },
      },
      notice: {
        action: options.action ?? 'finished',
        state,
        key: crypto.randomUUID(),
        running: 0,
        passed: 3,
        skipped: 0,
        failed,
        stopped: 0,
        listed: failed ? [failure] : [],
        missing: [],
        unfinished: [],
        requiredKnown: true,
        ...options.notice,
      } satisfies ChecksNotice,
    },
  })[0]!
}
