import type { ReactNode } from 'react'
import {
  workflowDecisionBriefSections,
  workflowHistoricalStep,
  workflowResultRevision,
  workflowReviewBriefForAttempt,
  type WorkflowAttempt,
  type WorkflowRun,
} from '@ficus/shared'
import { MarkdownContent } from './MarkdownContent'

/**
 * Read-only source provenance: a carried brief is never fresh authorization for this gate. An
 * amended source shows its revision; `beforeSource` adds content (such as what changed) above it.
 * Limits already shown above the outcomes are left out here, so they appear once.
 */
export function WorkflowDecisionBrief({
  run,
  attempt,
  beforeSource,
  preparedBy,
  limitsShownAboveOutcomes,
}: {
  run: WorkflowRun
  attempt: WorkflowAttempt
  beforeSource?: (source: WorkflowAttempt) => ReactNode
  /** Who prepared a source ("Engineer (Payments)"); without one the brief names the step that did. */
  preparedBy?: (source: WorkflowAttempt) => string | undefined
  /** The gate's approval statement, shown with the outcomes. */
  limitsShownAboveOutcomes?: string
}) {
  const brief = workflowReviewBriefForAttempt(run, attempt)
  if (brief.kind === 'legacy') return null
  return (
    <article aria-label="Decision brief" className="space-y-5 wrap-anywhere">
      <h2 className="text-lg font-semibold text-primary">Decision brief</h2>
      {brief.kind === 'none' && <p className="text-sm text-secondary">No decision brief for this gate</p>}
      {[...brief.sources, ...(brief.carriedSources ?? [])].map((source) => (
        <section key={source.id} className="space-y-4">
          {(brief.kind === 'carried-forward' || brief.carriedSources?.some((a) => a.id === source.id)) && (
            <div className="space-y-1 text-sm text-secondary">
              <p className="font-medium">Carried forward from an earlier step</p>
              <p>Prepared for an earlier step; this is not a new decision brief for this gate.</p>
            </div>
          )}
          <PreparedBy run={run} source={source} author={preparedBy?.(source)} />
          {beforeSource?.(source)}
          {workflowDecisionBriefSections(source.decisionBrief?.value, limitsShownAboveOutcomes).map(
            ({ field, label, text }) => (
              <section key={field}>
                <h3 className="mb-1 text-sm font-medium text-secondary">{label}</h3>
                <MarkdownContent variant="document" className="text-base leading-relaxed text-primary">
                  {text}
                </MarkdownContent>
              </section>
            )
          )}
        </section>
      ))}
    </article>
  )
}

/** "Prepared by Engineer (Payments)", then the step, attempt and revision as secondary text. */
function PreparedBy({ run, source, author }: { run: WorkflowRun; source: WorkflowAttempt; author?: string }) {
  const step = workflowHistoricalStep(run, source)?.name ?? source.stepId
  const detail = [
    ...(author ? [step] : []),
    `Attempt ${source.id}`,
    ...(workflowResultRevision(source) > 1 ? [`Revision ${workflowResultRevision(source)}`] : []),
  ].join(' · ')
  return (
    <p className="text-xs text-muted">
      Prepared by <span className="font-medium text-secondary">{author ?? step}</span> · {detail}
    </p>
  )
}
