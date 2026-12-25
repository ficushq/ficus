import type { Transport } from '../transport'
import type {
  CreateWorkStreamInput,
  WorkStream,
  WorkflowCommand,
  WorkflowDefinition,
  WorkflowPreset,
  WorkflowRun,
  WorkflowRunBrief,
  WorkflowProducerReviewContext,
  WorkflowOutcomeBinding,
  WorkflowAttemptAttachment,
  WorkStreamAssetAttachment,
  WorkflowUsage,
  WorkflowSource,
  WorkStreamWait,
  IntegrationOutputDescriptor,
  IntegrationDeliveryView,
  WorkflowMergeReview,
  WorkflowRecoveryHold,
} from '@ficus/shared'

export interface WorkflowCatalogEntry extends WorkflowPreset {
  revision: string
  disabled: boolean
  hasTemplate: boolean
  /** Top-level fields (`description`, `definition`) that differ from the code template. */
  yamlFieldOverrides?: string[]
  /** A code update to the definition is held back; the template diff says why. */
  templateHeldBack?: boolean
}

/** One place where a shared preset differs from its code template. */
export interface WorkflowTemplateDifference {
  /** Path for a selective restore, such as `definition/participants/engineer/tier`. */
  path: string
  /** A readable name, such as "Participant engineer: tier". */
  label: string
  /** Absent when only the code template has this part. */
  current?: unknown
  /** Absent when only the preset has this part. */
  template?: unknown
}

export interface WorkflowTemplateDiff {
  hasDrift: boolean
  revision: string
  fieldOverrides: string[]
  differences: WorkflowTemplateDifference[]
  /** Absent on older servers; null when no code update is held back. */
  heldBack?: WorkflowTemplateHold | null
}

/**
 * A code update to a preset's definition that sync held back. Every sync retries it, and it
 * applies automatically once nothing blocks it.
 */
export interface WorkflowTemplateHold {
  heldAt: string
  /** What holds it back now; null when nothing does and it applies on the next sync. */
  blockedBy: 'squad-customizations' | 'invalid-workflow' | null
  invalidReason?: string
  /** Squads whose saved customizations it would break, named only when the caller may read them. */
  affectedSquads: Array<{ squadId: string; squadName: string; problems: string[] }>
  hiddenSquadCount: number
  /** The parts of the definition the update would change. */
  parts: Array<{ path: string; label: string }>
}

/** Squads whose saved customizations a restore would break. Only squads the caller may see are named. */
export interface WorkflowRestoreImpact {
  revision: string
  affectedSquads: Array<{ squadId: string; squadName: string; problems: string[] }>
  hiddenSquadCount: number
}
export interface WorkflowRunDetail {
  workStreamId: string
  /** Recovery holds stopping work now; a held attempt still reads `running`. Absent while nothing is held. */
  recoveryHolds?: WorkflowRecoveryHold[]
  source: unknown
  state: WorkflowRun
  version: number
  attemptAgents: Record<string, string>
  activeOutcomes?: WorkflowOutcomeBinding[]
  reviewContexts?: Record<string, WorkflowProducerReviewContext[]>
  openWaits?: WorkStreamWait[]
  integrationDeliveries?: IntegrationDeliveryView[]
  usage?: WorkflowUsage
  /**
   * Files each attempt handed off, keyed by attempt id (absent on servers without attachments). An
   * amended attempt lists its current revision's files.
   */
  attachments?: Record<string, WorkflowAttemptAttachment[]>
  /** Files only an earlier result revision of an amended attempt used, keyed by attempt id. */
  earlierAttachments?: Record<string, WorkflowAttemptAttachment[]>
  /**
   * Stored chat images and files each attempt attached by ID, keyed by attempt id. Absent on servers
   * that predate stored-asset references; read with `workStreams.downloadAssetAttachment`.
   */
  assetAttachments?: Record<string, WorkStreamAssetAttachment[]>
  /** Present when this stream's local merge needs a person's approval of the exact commit. */
  mergeReview?: WorkflowMergeReview
}

/** Read a whole response body; the transport's stream reader is the one binary seam both hosts implement. */
export async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}
export function workflowsResource(t: Transport) {
  const runPath = (id: string) => `/workflows/runs/${encodeURIComponent(id)}`
  return {
    assignReviewers: (id: string, assignedReviewerIds: string[]) =>
      t.request<WorkStream>(`/workstreams/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: { assignedReviewerIds },
      }),
    reviewers: (squadId: string) =>
      t.request<Array<{ id: string; name: string }>>(`/workflows/reviewers?squadId=${encodeURIComponent(squadId)}`),
    outputs: () => t.request<IntegrationOutputDescriptor[]>('/integrations/outputs'),
    list: () => t.request<WorkflowCatalogEntry[]>('/workflows'),
    /** `integrationDeliveries: false` skips the delivery history (the field is then omitted). */
    run: (id: string, options: { integrationDeliveries?: boolean } = {}) =>
      t.request<WorkflowRunDetail | null>(
        options.integrationDeliveries === false ? `${runPath(id)}?integrationDeliveries=0` : runPath(id)
      ),
    /**
     * The run's steps as the Progress list shows them and, for `waitId`, what a person needs to decide
     * that review: a small answer for clients that cannot hold `run`. Null without an activated flow.
     */
    runBrief: (id: string, waitId?: string) =>
      t.request<WorkflowRunBrief | null>(
        waitId ? `${runPath(id)}/brief?wait=${encodeURIComponent(waitId)}` : `${runPath(id)}/brief`
      ),
    /** The bytes of a file an attempt handed off (see `WorkflowRunDetail.attachments`). */
    downloadAttachment: async (id: string, attachmentId: string, signal?: AbortSignal) =>
      readAll(
        await t.openStream(`${runPath(id)}/attachments/${encodeURIComponent(attachmentId)}`, { method: 'GET', signal })
      ),
    create: (preset: WorkflowPreset) => t.request<WorkflowCatalogEntry>('/workflows', { method: 'POST', body: preset }),
    update: (id: string, revision: string, preset: WorkflowPreset) =>
      t.request<WorkflowCatalogEntry>(`/workflows/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: { revision, preset },
      }),
    setDisabled: (id: string, revision: string, disabled: boolean) =>
      t.request<WorkflowCatalogEntry>(`/workflows/${encodeURIComponent(id)}/disabled`, {
        method: 'POST',
        body: { revision, disabled },
      }),
    delete: (id: string, revision: string) =>
      t.request<{ ok: true }>(`/workflows/${encodeURIComponent(id)}`, { method: 'DELETE', body: { revision } }),
    templateDiff: (id: string) => t.request<WorkflowTemplateDiff>(`/workflows/${encodeURIComponent(id)}/template-diff`),
    /** What restoring `paths` (or everything) would break for squads, without applying it. */
    previewRestore: (id: string, paths?: string[]) =>
      t.request<WorkflowRestoreImpact>(`/workflows/${encodeURIComponent(id)}/revert/preview`, {
        method: 'POST',
        body: paths ? { paths } : {},
      }),
    /** Restore the preset, or only `paths`, to its code template. */
    restore: (id: string, revision: string, options: { paths?: string[]; acknowledgeSquadImpact?: boolean } = {}) =>
      t.request<WorkflowCatalogEntry>(`/workflows/${encodeURIComponent(id)}/revert`, {
        method: 'POST',
        body: { revision, ...options },
      }),
    parse: (squadId: string, text: string) =>
      t.request<WorkflowDefinition>('/workflows/parse', { method: 'POST', body: { squadId, text } }),
    resolve: (squadId: string, source: WorkflowSource) =>
      t.request<{ definition: WorkflowDefinition }>('/workflows/resolve', {
        method: 'POST',
        body: { squadId, source },
      }),
    advance: (id: string, command: WorkflowCommand, requestId: string) =>
      t.request<{
        version: number
        stateStatus: WorkflowRun['status']
        activeAttemptId: number | null
        outcomeUpdates?: WorkflowOutcomeBinding[]
      }>(`${runPath(id)}/advance`, { method: 'POST', body: { command, requestId } }),
    /** A person approves a reviewed local merge for the exact head commit the review showed. */
    approveMergeReview: (id: string, input: { version: number; headCommit: string; note?: string }) =>
      t.request<{ approved: true; headCommit: string; waitId: string }>(`${runPath(id)}/merge-review/approve`, {
        method: 'POST',
        body: input,
      }),
    finish: (id: string, version: number) =>
      t.request<WorkStream>(`${runPath(id)}/finish`, { method: 'POST', body: { version } }),
    createStream: (input: CreateWorkStreamInput) =>
      t.request<WorkStream>('/workstreams', { method: 'POST', body: input }),
  }
}
