import { useId, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
  mayDecideWorkflowGate,
  mayRespondToWorkStreamWaits,
  workflowReworkAttempt,
  type WorkStream,
} from '@ficus/shared'
import { isHttpResponseError, type WorkflowRunDetail } from '@ficus/client-core'
import { client } from '../api/clientInstance'
import { usePermissions } from '../hooks/usePermissions'
import { useWorkflowRefresh } from '../hooks/useWorkflowRefresh'
import { actionErrorMessage } from '../lib/actionError'
import { reviewDocuments } from '../lib/workflowAttachments'
import { queries } from '../queryOptions'
import { MarkdownContent } from './MarkdownContent'
import { Modal } from './Modal'
import { ReviewChanges, reviewChangesTabLabel, useReviewChanges } from './ReviewChanges'
import { AttachmentView, CHANGES_TAB, HANDOFF_TAB, ReviewTabs } from './WorkflowReviewAttachments'

/** The server's refusal when the head moved since the screen was opened. */
const UPDATED_MESSAGE = 'The changes were updated since you opened this review'
const short = (sha: string) => sha.slice(0, 7)

/** The open final delivery wait of a completion-ready run: the merge review or the review-approval wait. */
export function openDeliveryWaitId(run: Pick<WorkflowRunDetail, 'openWaits' | 'mergeReview'>): string | undefined {
  if (run.mergeReview?.waitId) return run.mergeReview.waitId
  return run.openWaits?.find(
    (wait) => wait.type === 'manual' && wait.resolutionHandler === 'workflow' && wait.flowAttemptId == null
  )?.id
}

/**
 * The review screen for a final delivery decision: the delivering attempt's handoff, the Changes Core
 * computed from the stream's branch, and that attempt's attached files, beside the decision.
 *
 * - A merge review (a human-merged flow delivering by local merge) approves the exact head commit the
 *   screen shows; the delivering agent then merges it. Request changes returns the work.
 * - A review-approval flow approves and completes (finish), or sends the work back.
 */
export function DeliveryReviewModal({
  stream,
  run,
  waitId,
  isOpen,
  onClose,
}: {
  stream: WorkStream
  run: WorkflowRunDetail
  waitId: string
  isOpen: boolean
  onClose: () => void
}) {
  const merge = !!run.mergeReview?.required
  const attempt = workflowReworkAttempt(run.state)
  const { data: detail } = useQuery({
    ...queries.squads.workStreamDetail(stream.id),
    enabled: isOpen && stream.assetAttachments === undefined,
    retry: false,
  })
  const files = reviewDocuments(
    run,
    attempt ? [attempt.id] : [],
    stream.assetAttachments ?? detail?.assetAttachments ?? []
  )
  const { data: changes, refetch } = useReviewChanges(stream.id, isOpen ? waitId : undefined)
  const [tab, setTab] = useState(HANDOFF_TAB)
  const tabsId = useId()
  const openFile = files.find((file) => file.id === tab)
  const selected = openFile?.id ?? (tab === CHANGES_TAB && changes ? CHANGES_TAB : HANDOFF_TAB)
  const evidence = attempt?.evidence?.trim()
  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={merge ? 'Review before merge' : 'Approve delivery'}
      size="workspace"
      noChildPadding
      closeOnEscape
      footer={
        merge ? (
          <MergeDecision
            stream={stream}
            run={run}
            changes={changes}
            onChangesUpdated={() => void refetch()}
            onDone={onClose}
          />
        ) : (
          <ApprovalDecision stream={stream} run={run} onDone={onClose} />
        )
      }
    >
      <ReviewTabs
        idPrefix={tabsId}
        attachments={files}
        primary={{ id: HANDOFF_TAB, label: 'Handoff' }}
        {...(changes ? { changes: { label: reviewChangesTabLabel(changes) } } : {})}
        selected={selected}
        onSelect={setTab}
      />
      <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-tab-${selected}`}>
        {openFile ? (
          <div className="mx-auto w-full max-w-[72ch] px-5 pb-16 pt-6 sm:px-8 sm:pt-8">
            <AttachmentView key={openFile.id} workStreamId={stream.id} attachment={openFile} />
          </div>
        ) : selected === CHANGES_TAB ? (
          <div className="w-full px-5 pb-16 pt-6 sm:px-8 sm:pt-8">
            <ReviewChanges workStreamId={stream.id} waitId={waitId} />
          </div>
        ) : (
          <div className="mx-auto w-full max-w-[72ch] px-5 pb-16 pt-6 sm:px-8 sm:pt-8">
            {evidence ? (
              <MarkdownContent variant="document" className="text-sm text-primary">
                {evidence}
              </MarkdownContent>
            ) : (
              <p className="text-sm text-muted">The delivering step left no handoff.</p>
            )}
          </div>
        )}
      </div>
    </Modal>
  )
}

function useRework(stream: WorkStream, run: WorkflowRunDetail, onDone: () => void) {
  const refresh = useWorkflowRefresh(stream)
  const attempt = workflowReworkAttempt(run.state)
  return useMutation({
    mutationFn: (feedback: string) =>
      client.workflows.advance(
        stream.id,
        { action: 'rework', expectedVersion: run.version, attemptId: attempt!.id, feedback },
        crypto.randomUUID()
      ),
    onSuccess: () => {
      refresh()
      onDone()
    },
  })
}

/** Approve the merge of the exact head the screen shows, or request changes. */
function MergeDecision({
  stream,
  run,
  changes,
  onChangesUpdated,
  onDone,
}: {
  stream: WorkStream
  run: WorkflowRunDetail
  changes: import('@ficus/shared').ReviewChanges | null | undefined
  onChangesUpdated: () => void
  onDone: () => void
}) {
  const { can, identity } = usePermissions(stream.squadId)
  const refresh = useWorkflowRefresh(stream)
  const [notes, setNotes] = useState('')
  // Approving without a diff on screen takes an explicit acknowledgement.
  const [withoutDiff, setWithoutDiff] = useState(false)
  const head = changes?.head?.commit
  const diffShown = changes?.status === 'ready'
  // The head this person has looked at. A later head needs an explicit acknowledgement first.
  const [seenHead, setSeenHead] = useState<string | undefined>(head)
  if (head && !seenHead) setSeenHead(head)
  const updated = !!head && !!seenHead && head !== seenHead
  const rework = useRework(stream, run, onDone)
  const approve = useMutation({
    mutationFn: () =>
      client.workflows.approveMergeReview(stream.id, {
        version: run.version,
        headCommit: head!,
        ...(notes.trim() ? { note: notes.trim() } : {}),
      }),
    onError: (error) => {
      if (isHttpResponseError(error, 409) && error.message.includes(UPDATED_MESSAGE)) onChangesUpdated()
    },
    onSuccess: () => {
      refresh()
      onDone()
    },
  })
  const canDecide = mayDecideWorkflowGate(identity, can('workstreams:review'), stream.assignedReviewerIds, {
    kind: 'human-approval',
    approver: 'assigned-reviewers',
  })
  const base = changes?.base?.branch ?? 'the base branch'
  const pending = approve.isPending || rework.isPending
  const failure = approve.error ?? rework.error
  if (!canDecide)
    return (
      <p className="text-sm text-muted">
        Only a reviewer of this work stream can decide this merge: an assigned reviewer when it has any.
      </p>
    )
  return (
    <div className="space-y-3">
      <p className="text-sm text-secondary">
        {head
          ? `Approving lets the delivering agent merge commit ${short(head)} into ${base} in the local repository. Nothing is pushed.`
          : 'The branch head could not be read, so this merge cannot be approved yet.'}
      </p>
      {updated && (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg bg-surface-secondary px-3 py-2">
          <p className="text-sm text-secondary">The changes were updated since you opened this review.</p>
          <button
            type="button"
            className="ficus-button ficus-button-secondary rounded-md px-2 py-1 text-xs"
            onClick={() => setSeenHead(head)}
          >
            I have reviewed the updated changes
          </button>
        </div>
      )}
      {head && !diffShown && (
        <label className="flex items-start gap-2 text-sm text-secondary">
          <input
            type="checkbox"
            checked={withoutDiff}
            onChange={(event) => setWithoutDiff(event.target.checked)}
            className="mt-0.5"
          />
          <span>The changes are not shown, so I am approving commit {short(head)} without seeing its diff.</span>
        </label>
      )}
      <label className="block text-xs font-medium text-secondary">
        Notes
        <textarea
          aria-label="Review notes"
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          className="ficus-field mt-1 w-full rounded-md border border-th-border p-2 text-sm"
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="ficus-button ficus-button-primary rounded-md px-3 py-2 text-sm disabled:opacity-50"
          disabled={pending || !head || updated || (!diffShown && !withoutDiff)}
          onClick={() => approve.mutate()}
        >
          {approve.isPending ? 'Approving…' : head ? `Approve merge of ${short(head)}` : 'Approve merge'}
        </button>
        <button
          type="button"
          className="ficus-button ficus-button-secondary rounded-md px-3 py-2 text-sm disabled:opacity-50"
          disabled={pending || !notes.trim() || !workflowReworkAttempt(run.state)}
          title={notes.trim() ? undefined : 'Write what needs to change in the notes first'}
          onClick={() => rework.mutate(notes.trim())}
        >
          {rework.isPending ? 'Sending…' : 'Request changes'}
        </button>
      </div>
      {failure && (
        <p role="alert" className="text-xs text-status-danger-600 dark:text-status-danger-400">
          {actionErrorMessage(failure)}
        </p>
      )}
    </div>
  )
}

/** review-approval: approve and complete (finish), or send the work back. */
function ApprovalDecision({ stream, run, onDone }: { stream: WorkStream; run: WorkflowRunDetail; onDone: () => void }) {
  const { can, identity } = usePermissions(stream.squadId)
  const refresh = useWorkflowRefresh(stream)
  const [notes, setNotes] = useState('')
  const finish = useMutation({
    mutationFn: () => client.workflows.finish(stream.id, run.version),
    onSuccess: () => {
      refresh()
      onDone()
    },
  })
  const rework = useRework(stream, run, onDone)
  if (identity?.type !== 'user' || !mayRespondToWorkStreamWaits(can))
    return <p className="text-sm text-muted">You need permission to respond to this work stream to approve delivery.</p>
  const pending = finish.isPending || rework.isPending
  const failure = finish.error ?? rework.error
  return (
    <div className="space-y-3">
      <label className="block text-xs font-medium text-secondary">
        Notes
        <textarea
          aria-label="Review notes"
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
          className="ficus-field mt-1 w-full rounded-md border border-th-border p-2 text-sm"
        />
      </label>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className="ficus-button ficus-button-primary rounded-md px-3 py-2 text-sm disabled:opacity-50"
          disabled={pending}
          onClick={() => finish.mutate()}
        >
          {finish.isPending ? 'Approving…' : 'Approve and complete'}
        </button>
        <button
          type="button"
          className="ficus-button ficus-button-secondary rounded-md px-3 py-2 text-sm disabled:opacity-50"
          disabled={pending || !notes.trim() || !workflowReworkAttempt(run.state)}
          onClick={() => rework.mutate(notes.trim())}
        >
          {rework.isPending ? 'Sending back…' : 'Send back'}
        </button>
      </div>
      {failure && (
        <p role="alert" className="text-xs text-status-danger-600 dark:text-status-danger-400">
          {actionErrorMessage(failure)}
        </p>
      )}
    </div>
  )
}
