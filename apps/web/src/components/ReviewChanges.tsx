import { useMemo, useState } from 'react'
import clsx from 'clsx'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { parsePatch } from 'diff'
import type { ReviewChanges as ReviewChangesData, ReviewChangesFile } from '@ficus/shared'
import { queryKeys } from '../queryKeys'
import { client } from '../api/clientInstance'
import { queries } from '../queryOptions'
import { Badge, type BadgeColor } from './Badge'
import { LoadingContent, SkeletonLine } from './loading/Skeleton'

/** Files start collapsed above this many, so a large change opens as a list. */
const EXPAND_UP_TO = 20

const shortSha = (sha: string) => sha.slice(0, 7)
const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`

/** The Changes snapshot of a review: read from Core, which computed it from the stream's branch. */
export function useReviewChanges(workStreamId: string, waitId: string | undefined) {
  return useQuery({
    ...queries.workflows.reviewChanges(workStreamId, waitId ?? ''),
    enabled: !!waitId,
  })
}

/** The tab label: "Changes", with the file count once it is known. */
export function reviewChangesTabLabel(changes: ReviewChangesData | null | undefined): string {
  return changes?.status === 'ready' && changes.totals ? `Changes (${changes.totals.files})` : 'Changes'
}

const STATUS_BADGE: Record<ReviewChangesFile['status'], { label: string; color: BadgeColor }> = {
  added: { label: 'Added', color: 'success' },
  modified: { label: 'Modified', color: 'progress' },
  deleted: { label: 'Deleted', color: 'danger' },
  renamed: { label: 'Renamed', color: 'neutral' },
  copied: { label: 'Copied', color: 'neutral' },
  'type-changed': { label: 'Type changed', color: 'neutral' },
}

/** Why a file's diff is not shown, as a sentence. Undefined when it is shown. */
export function summarizedReason(file: ReviewChangesFile): string | undefined {
  switch (file.patch) {
    case 'binary':
      return 'Binary file, not shown'
    case 'too-large':
      return `Large diff, not shown (${plural((file.additions ?? 0) + (file.deletions ?? 0), 'changed line')})`
    case 'over-limit':
      return 'Not shown: this review reached its stored diff limit'
    case 'no-content-change':
      return file.status === 'renamed' ? 'Renamed without changes' : 'No content changes'
    case 'submodule':
      return 'Submodule changed'
    case 'unreadable':
      return file.path.includes('\uFFFD')
        ? 'Could not be shown: the file name is not valid UTF-8'
        : 'Could not be shown: git did not return a diff for this file'
    default:
      return undefined
  }
}

/**
 * The Changes panel of a review: the files the stream's branch changed, with counts and per-file
 * diffs, the base and head commits, and every omission named. The diff comes from Core only.
 */
export function ReviewChanges({ workStreamId, waitId }: { workStreamId: string; waitId: string }) {
  const { data, isPending, error } = useReviewChanges(workStreamId, waitId)
  const queryClient = useQueryClient()
  const retry = useMutation({
    mutationFn: () => client.workStreams.refreshReviewChanges(workStreamId, waitId),
    onSuccess: (next) => queryClient.setQueryData(queryKeys.workflows.reviewChanges(workStreamId, waitId), next),
  })
  return (
    <LoadingContent
      loading={isPending}
      fallback={
        <div className="space-y-2" aria-hidden="true">
          <SkeletonLine className="w-2/3" />
          <SkeletonLine className="w-full" />
          <SkeletonLine className="w-4/5" />
        </div>
      }
    >
      {/* A failed background refresh keeps the changes already on screen. */}
      {error && !data ? (
        <p className="text-sm text-muted">
          The changes could not be loaded. Close and reopen this review to try again.
        </p>
      ) : !data ? (
        <p className="text-sm text-muted">This review has no repository changes to show.</p>
      ) : (
        <ReviewChangesView
          changes={data}
          onRetry={data.open ? () => retry.mutate() : undefined}
          retrying={retry.isPending}
        />
      )}
    </LoadingContent>
  )
}

/** The panel for one snapshot; separate from the query so the rendered check can show any state. */
export function ReviewChangesView({
  changes,
  onRetry,
  retrying = false,
}: {
  changes: ReviewChangesData
  onRetry?: () => void
  retrying?: boolean
}) {
  const files = changes.files ?? []
  return (
    <div className="space-y-4" data-review-changes>
      <ChangesHeader changes={changes} />
      {changes.status === 'pending' && (
        <p role="status" className="text-sm text-muted">
          Computing the changes…
        </p>
      )}
      {changes.status === 'unavailable' && (
        <div role="status" className="space-y-2 rounded-xl bg-surface-secondary px-4 py-3">
          <p className="text-sm text-secondary">{changes.message ?? 'The changes could not be computed.'}</p>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              disabled={retrying}
              className="ficus-button ficus-button-ghost rounded px-2 py-1 text-sm text-accent disabled:opacity-50"
            >
              {retrying ? 'Trying again…' : 'Try again'}
            </button>
          )}
        </div>
      )}
      {changes.status === 'ready' && (
        <>
          <Notices changes={changes} />
          {files.length === 0 && !changes.filesOmitted ? (
            <p className="text-sm text-muted">No changes: the branch head is the same as its base.</p>
          ) : (
            <ul className="space-y-2" aria-label="Changed files">
              {files.map((file, index) => (
                <FileRow
                  key={`${index}-${file.path}`}
                  file={file}
                  patch={changes.patches?.[index]}
                  initiallyOpen={files.length <= EXPAND_UP_TO}
                />
              ))}
            </ul>
          )}
          {!!changes.filesOmitted && (
            <p className="text-sm text-muted">and {plural(changes.filesOmitted, 'more file')} not listed.</p>
          )}
        </>
      )}
    </div>
  )
}

function ChangesHeader({ changes }: { changes: ReviewChangesData }) {
  const { base, head, totals } = changes
  return (
    <div className="space-y-1">
      {base && head ? (
        <p className="text-sm text-secondary">
          Comparing {base.branch ? <code className="font-mono">{base.branch}</code> : 'the base'} at{' '}
          <code className="font-mono" title={base.commit}>
            {shortSha(base.commit)}
          </code>{' '}
          with {head.branch ? <code className="font-mono">{head.branch}</code> : 'the branch'} at{' '}
          <code className="font-mono" title={head.commit}>
            {shortSha(head.commit)}
          </code>
        </p>
      ) : head ? (
        <p className="text-sm text-secondary">
          Branch head{' '}
          <code className="font-mono" title={head.commit}>
            {shortSha(head.commit)}
          </code>
        </p>
      ) : null}
      {base?.source === 'merge-base' && (
        <p className="text-xs text-muted">
          The branch has merged a newer {base.branch ? <code className="font-mono">{base.branch}</code> : 'base'} since
          it was set up, or no setup commit was recorded; changes are shown against that merge.
        </p>
      )}
      {changes.status === 'ready' && totals && (
        <p className="text-sm text-primary">
          {plural(totals.files, 'file')} changed, {plural(totals.additions, 'addition')},{' '}
          {plural(totals.deletions, 'deletion')}
        </p>
      )}
    </div>
  )
}

function Notices({ changes }: { changes: ReviewChangesData }) {
  const notices: string[] = []
  if (changes.previousHeadCommit && changes.head)
    notices.push(
      `These changes were updated${changes.computedAt ? ` ${new Date(changes.computedAt).toLocaleString()}` : ''}: the branch moved from ${shortSha(changes.previousHeadCommit)} to ${shortSha(changes.head.commit)}.`
    )
  if (changes.truncated)
    notices.push(
      "This review stores at most 1 MB of diff text. Files marked 'not shown' are part of the change but not displayed here."
    )
  if (changes.uncommittedPaths)
    notices.push(
      `The worktree has ${plural(changes.uncommittedPaths, 'uncommitted change')} that ${changes.uncommittedPaths === 1 ? 'is' : 'are'} not part of this review.`
    )
  if (changes.headContainedInBase && changes.base?.branch)
    notices.push(`This branch's head is already contained in ${changes.base.branch}.`)
  if (!notices.length) return null
  return (
    <ul className="space-y-1.5" aria-label="Notes about these changes">
      {notices.map((notice) => (
        <li key={notice} className="rounded-lg bg-surface-secondary px-3 py-2 text-sm text-secondary">
          {notice}
        </li>
      ))}
    </ul>
  )
}

function FileRow({ file, patch, initiallyOpen }: { file: ReviewChangesFile; patch?: string; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen)
  const badge = STATUS_BADGE[file.status]
  const reason = summarizedReason(file)
  const counts =
    file.additions === null ? null : (
      <span className="shrink-0 font-mono text-xs">
        <span className="text-status-success-badge-fg">+{file.additions}</span>{' '}
        <span className="text-status-danger-badge-fg">−{file.deletions}</span>
      </span>
    )
  const heading = (
    <>
      <Badge color={badge.color}>{badge.label}</Badge>
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-primary" title={file.path}>
        {file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}
      </span>
      {counts}
    </>
  )
  return (
    <li className="overflow-hidden rounded-lg border border-th-border">
      {patch ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex w-full items-center gap-2 bg-surface-secondary px-3 py-2 text-left"
        >
          {heading}
        </button>
      ) : (
        <div className="flex items-center gap-2 bg-surface-secondary px-3 py-2">{heading}</div>
      )}
      {reason && <p className="px-3 py-2 text-xs text-muted">{reason}</p>}
      {patch && open && <PatchView patch={patch} />}
    </li>
  )
}

interface DiffLine {
  kind: 'context' | 'added' | 'removed' | 'hunk' | 'note'
  text: string
  oldLine?: number
  newLine?: number
}

/** Parse one file's stored unified patch into display lines with old and new line numbers. */
export function patchLines(patch: string): DiffLine[] {
  const lines: DiffLine[] = []
  let parsed: ReturnType<typeof parsePatch>
  try {
    parsed = parsePatch(patch)
  } catch {
    return patch.split('\n').map((text) => ({ kind: 'context', text }))
  }
  for (const file of parsed)
    for (const hunk of file.hunks) {
      lines.push({
        kind: 'hunk',
        text: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
      })
      let oldLine = hunk.oldStart
      let newLine = hunk.newStart
      for (const line of hunk.lines) {
        const marker = line[0]
        const text = line.slice(1)
        if (marker === '+') lines.push({ kind: 'added', text, newLine: newLine++ })
        else if (marker === '-') lines.push({ kind: 'removed', text, oldLine: oldLine++ })
        else if (marker === '\\') lines.push({ kind: 'note', text: line })
        else lines.push({ kind: 'context', text, oldLine: oldLine++, newLine: newLine++ })
      }
    }
  return lines
}

function PatchView({ patch }: { patch: string }) {
  const lines = useMemo(() => patchLines(patch), [patch])
  return (
    // Long lines scroll sideways inside the file, never the page.
    <div className="overflow-x-auto border-t border-th-border" data-review-patch>
      <table className="w-full border-collapse font-mono text-xs leading-5">
        <tbody>
          {lines.map((line, index) => (
            <tr
              key={index}
              className={clsx(
                line.kind === 'added' && 'bg-status-success-badge-surface text-status-success-badge-fg',
                line.kind === 'removed' && 'bg-status-danger-badge-surface text-status-danger-badge-fg',
                line.kind === 'hunk' && 'bg-surface-secondary text-muted',
                line.kind === 'note' && 'text-muted',
                line.kind === 'context' && 'text-primary'
              )}
            >
              <td className="w-px select-none whitespace-nowrap px-2 text-right align-top text-muted">
                {line.oldLine ?? ''}
              </td>
              <td className="w-px select-none whitespace-nowrap px-2 text-right align-top text-muted">
                {line.newLine ?? ''}
              </td>
              <td className="w-px select-none px-1 align-top" aria-hidden="true">
                {line.kind === 'added' ? '+' : line.kind === 'removed' ? '−' : ''}
              </td>
              <td className="w-full whitespace-pre pr-4">
                <span className="sr-only">
                  {line.kind === 'added' ? 'Added: ' : line.kind === 'removed' ? 'Removed: ' : ''}
                </span>
                {line.text}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
