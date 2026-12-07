// Used by Core and the CLI. Keep these runtime schemas out of the browser barrel.
import { z } from 'zod'

export const gitObjectShaSchema = z.string().regex(/^[0-9a-f]{40}$/)
const positiveId = z.number().int().positive()
// Evidence paths are identifiers, not filesystem or shell inputs. No quoting, traversal or controls.
export const repairEvidencePathSchema = z
  .string()
  .max(240)
  .regex(/^[\w.%@+-]+(?:\/[\w.%@+-]+)*$/)
  .refine((value) => value.split('/').every((part) => part !== '.' && part !== '..' && !part.startsWith('-')))

export const dependabotBlockerReportSchema = z.strictObject({
  expectedVersion: z.number().int().nonnegative(),
  attemptId: positiveId,
  prNumber: positiveId,
  headSha: gitObjectShaSchema,
  baseSha: gitObjectShaSchema,
  reviewId: positiveId,
  kind: z.enum(['pin-integrity', 'patch-port', 'compatibility']),
  scope: z.enum(['prerequisite', 'equivalent-adoption']),
  location: z.strictObject({ path: repairEvidencePathSchema, line: positiveId.max(1_000_000) }),
  evidence: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('ci'), runId: positiveId, jobId: positiveId }),
    z.strictObject({ type: z.literal('ficus-ntn-pin') }),
    z.strictObject({ type: z.literal('ficus-pi-patch') }),
  ]),
})
export type DependabotBlockerReport = z.infer<typeof dependabotBlockerReportSchema>

export const dependabotBlockerRequestSchema = z.strictObject({
  report: dependabotBlockerReportSchema,
  dryRun: z.boolean().default(false),
})

export const dependabotRepairSkipReasonSchema = z.enum([
  'disabled',
  'untracked',
  'connection-unavailable',
  'invalid-source',
  'source-changed',
  'invalid-review',
  'uncorroborated',
  'provider-unavailable',
  'terminal',
  'ambiguous-adoption',
  'needs-owner',
])
export const dependabotRepairResultSchema = z.strictObject({
  status: z.enum(['created', 'existing', 'refreshed', 'would-create', 'would-refresh', 'skipped']),
  reason: dependabotRepairSkipReasonSchema.optional(),
  headSha: gitObjectShaSchema.optional(),
  repair: z.strictObject({ id: z.uuid(), number: positiveId }).optional(),
})
export type DependabotRepairResult = z.infer<typeof dependabotRepairResultSchema>
