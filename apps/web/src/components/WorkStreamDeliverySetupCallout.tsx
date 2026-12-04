import { useMutation, useQuery } from '@tanstack/react-query'
import {
  mayRespondToWorkStreamWaits,
  changeRequestBindCommand,
  type WorkStream,
  type WorkStreamPresentationFacts,
} from '@ficus/shared'
import { client } from '../api/clientInstance'
import { usePermissions } from '../hooks/usePermissions'
import { useWorkflowRefresh } from '../hooks/useWorkflowRefresh'
import { actionErrorMessage } from '../lib/actionError'
import { getWsDisplayState } from '../lib/workStreamStatusPresentation'
import { queries } from '../queryOptions'
import { Badge } from './Badge'

/** What each code-host completion mode needs before the stream can complete. */
const MODE_REQUIREMENTS: Partial<Record<WorkStream['completionMode'], string>> = {
  'pr-review': 'It completes once the reviewed pull request is merged or closed.',
  'reviewed-merge': 'It completes once its delivery pull request is merged.',
  'auto-merge': 'It completes once its delivery pull request merges automatically.',
  'direct-merge': 'It completes once its commit is merged into the base branch.',
}
const LOCAL_MERGE_REQUIREMENT = 'It completes once its commit is merged into the local base branch.'

/** Branch protection can block for many reasons; signed commits are only the most common surprise. */
const PROTECTION_STEP =
  'If the rule requires signed commits, add an SSH key as a Signing Key at github.com/settings/keys and push a signed head commit. Otherwise resolve the rule on GitHub, or merge through the GitHub UI if your policy allows it.'

type SetupStream = Pick<WorkStream, 'id' | 'number' | 'squadId' | 'completionMode' | 'mergeMethod' | 'metadata'> &
  WorkStreamPresentationFacts

/**
 * Explains, in plain language, why a delivery-setup stream cannot complete:
 * the deliverable's concrete blocker plus the next human step when the
 * server's delivery facts carry one. Rendered only in the delivery_setup
 * presentation state.
 */
export function WorkStreamDeliverySetupCallout({ stream }: { stream: SetupStream }) {
  if (getWsDisplayState(stream) !== 'delivery_setup') return null
  const explanation = stream.delivery?.explanation
  const setupReason = explanation?.setupReason
  const gates = explanation?.gates
  const requirement =
    stream.mergeMethod === 'local' ? LOCAL_MERGE_REQUIREMENT : MODE_REQUIREMENTS[stream.completionMode]
  // Server-owned: every designated delivery pull request was observed merged.
  const alreadyMerged = setupReason === 'not-following-changes' && explanation?.codeHostReason === 'merged'

  const blocker =
    setupReason === 'unbound'
      ? "No delivery pull request is bound to this work stream, so the platform can't track or verify its merge."
      : alreadyMerged
        ? `${(explanation?.pullRequests?.length ?? 0) > 1 ? 'The delivery pull requests are' : 'The delivery pull request is'} already merged, but this flow's completion policy doesn't follow code-host changes, so the merge wasn't recorded automatically.`
        : setupReason === 'not-following-changes'
          ? "This flow's completion policy isn't set to follow code-host changes, so the pull request's merge can't be tracked automatically."
          : setupReason === 'branch-mismatch'
            ? "The tracked pull request doesn't match this work stream's branches."
            : setupReason === 'direct-merge-facts'
              ? 'Direct-merge delivery needs a code-host binding plus the full commit SHA and base branch in this stream\u2019s git metadata.'
              : null

  const mismatchLines =
    setupReason === 'branch-mismatch' && explanation?.branchMismatch
      ? [
          ...(explanation.branchMismatch.streamBranch && explanation.branchMismatch.pullRequestBranch
            ? [
                `Stream branch ${explanation.branchMismatch.streamBranch} — pull request head branch ${explanation.branchMismatch.pullRequestBranch}`,
              ]
            : []),
          ...(explanation.branchMismatch.streamBaseBranch && explanation.branchMismatch.pullRequestBaseBranch
            ? [
                `Stream base branch ${explanation.branchMismatch.streamBaseBranch} — pull request base branch ${explanation.branchMismatch.pullRequestBaseBranch}`,
              ]
            : []),
        ]
      : []

  const gateLines = gates
    ? [
        ...(gates.mergeState === 'blocked'
          ? [
              'GitHub reports the merge as blocked by branch protection or a ruleset (for example required signed commits, reviews or status checks).',
            ]
          : []),
        ...(gates.checksState === 'failure' ? ["Checks are failing on the pull request's head commit."] : []),
        ...(gates.checksState === 'pending' ? ["Checks are still running on the pull request's head commit."] : []),
        ...(gates.reviewDecision === 'required' || gates.pendingHumanReview === true
          ? ['A required review is still missing.']
          : []),
        ...(gates.draft === true ? ['The pull request is still a draft.'] : []),
      ]
    : []

  const blockedByProtection = gates?.mergeState === 'blocked'
  const command =
    setupReason === 'unbound' || setupReason === 'branch-mismatch'
      ? changeRequestBindCommand(String(stream.number ?? stream.id), stream.metadata)
      : null

  // The setup reason is what actually blocks completion, so it owns the next step; a protection block on the
  // tracked pull request is a supporting note unless it is the only concrete fact.
  const setupStep =
    setupReason === 'unbound'
      ? 'Bind the delivery pull request to this work stream:'
      : setupReason === 'branch-mismatch'
        ? "Rebind the pull request that carries this work stream's branch, or merge the intended one via the GitHub UI:"
        : alreadyMerged
          ? 'Check delivery to finish this work stream. Checking verifies the merge with the code host; it does not merge anything.'
          : setupReason === 'not-following-changes'
            ? 'Merge the pull request via the GitHub UI, then finish delivery from this work stream.'
            : setupReason === 'direct-merge-facts'
              ? 'Record the deliverable commit (git.commit) and base branch (git.baseBranch) with a code-host binding on this work stream.'
              : null
  const nextStep =
    setupStep ??
    (blockedByProtection
      ? PROTECTION_STEP
      : 'Check the delivery requirements on the linked pull request, then finish delivery from this work stream.')
  const protectionNote = setupStep && blockedByProtection ? PROTECTION_STEP : null

  return (
    <section aria-label="Delivery setup explanation" className="p-4 rounded-xl bg-surface-secondary space-y-3">
      <header className="flex flex-wrap items-center gap-2">
        <Badge color="danger">Delivery setup</Badge>
        <h3 className="text-sm font-medium text-primary">What is blocking completion</h3>
      </header>
      <p className="text-sm text-secondary">
        The agents finished their work, but delivery setup is incomplete, so this stream can&apos;t complete yet.
        {requirement && <> {requirement}</>}
      </p>
      {blocker && <p className="text-sm text-secondary">{blocker}</p>}
      {mismatchLines.length > 0 && (
        <ul className="text-xs text-secondary space-y-1">
          {mismatchLines.map((line) => (
            <li key={line} className="font-mono wrap-break-word">
              {line}
            </li>
          ))}
        </ul>
      )}
      {gateLines.length > 0 && (
        <ul className="text-xs text-secondary space-y-1">
          {gateLines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      <div className="rounded-lg border border-accent/40 bg-accent/5 p-3 space-y-1">
        <p className="text-xs font-medium text-primary">Next step</p>
        <p className="text-sm text-secondary">{nextStep}</p>
        {command && (
          <code className="block p-2 rounded bg-surface font-mono text-xs text-secondary break-all">{command}</code>
        )}
        {alreadyMerged && <CheckDeliveryButton stream={stream} />}
        {protectionNote && (
          <p className="text-sm text-secondary">The merge is also blocked by branch protection. {protectionNote}</p>
        )}
      </div>
    </section>
  )
}

/**
 * The person's finish action for an already-merged delivery: the same server finish the manual delivery
 * check uses, which verifies the merge live. Shown only to people who may finish the stream.
 */
function CheckDeliveryButton({ stream }: { stream: Pick<WorkStream, 'id' | 'squadId'> }) {
  const { can } = usePermissions(stream.squadId)
  const { data: run } = useQuery(queries.workflows.run(stream.id))
  const refresh = useWorkflowRefresh(stream)
  const finish = useMutation({
    mutationFn: (version: number) => client.workflows.finish(stream.id, version),
    onSuccess: refresh,
  })
  if (!run || !mayRespondToWorkStreamWaits(can)) return null
  return (
    <div className="space-y-1">
      <button
        type="button"
        className="ficus-button ficus-button-primary px-3 py-2 text-sm disabled:opacity-50"
        disabled={finish.isPending}
        onClick={() => finish.mutate(run.version)}
      >
        {finish.isPending ? 'Checking…' : 'Check delivery'}
      </button>
      {finish.error && (
        <p role="alert" className="text-sm text-status-danger-600 dark:text-status-danger-400">
          {actionErrorMessage(finish.error)}
        </p>
      )}
    </div>
  )
}
