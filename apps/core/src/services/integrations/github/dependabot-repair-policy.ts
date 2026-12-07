import { gitObjectShaSchema, repairEvidencePathSchema } from '@ficus/shared/dependabot-repair'
import { z } from 'zod'

export const DEPENDABOT_BATCH_PRESET = 'dependabot-batch-review'
export const DEPENDABOT_REPAIR_PRESET = 'reviewed-coding'
const revision = z.string().regex(/^[a-f0-9]{64}$/)
const repository = z
  .string()
  .max(142)
  .regex(/^[a-z\d][a-z\d-]*\/[a-z\d][a-z\d_.-]*$/)
const ciName = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[^\p{C}]+$/u)
const workflow = z.strictObject({
  id: z.number().int().positive(),
  path: z
    .string()
    .max(128)
    .regex(/^\.github\/workflows\/[\w.-]+\.ya?ml$/),
  blobSha: gitObjectShaSchema,
  checkout: z.enum(['head', 'merge']),
  job: ciName,
  step: ciName,
})
const entry = z
  .strictObject({
    squadId: z.uuid(),
    connectionId: z.uuid(),
    repositoryId: z.number().int().positive(),
    repository,
    base: repairEvidencePathSchema.refine(
      (ref) =>
        !ref.includes('..') &&
        !ref.endsWith('.') &&
        ref.split('/').every((part) => !part.startsWith('.') && !part.endsWith('.lock'))
    ),
    checkout: repairEvidencePathSchema,
    batchRevision: revision,
    repairRevision: revision,
    ci: z.array(workflow).max(12),
    ficusPins: z.boolean().default(false),
  })
  .refine((p) => !p.ficusPins || (p.repository === 'ficushq/ficus' && p.repositoryId === 1365257444))
  .refine((p) =>
    p.ci.every((rule, i) =>
      p.ci
        .slice(0, i)
        .every((prior) =>
          prior.id === rule.id
            ? prior.path === rule.path &&
              prior.blobSha === rule.blobSha &&
              prior.checkout === rule.checkout &&
              prior.job !== rule.job
            : prior.path !== rule.path
        )
    )
  )
export type DependabotRepairPolicy = z.infer<typeof entry>

/** A typo or ambiguous repo identity disables the whole policy, not just the last entry. */
export function dependabotRepairPolicies(raw = process.env.FICUS_DEPENDABOT_REPAIR_POLICIES): DependabotRepairPolicy[] {
  if (!raw || raw.length > 64_000) return []
  try {
    const entries = z.array(entry).max(24).parse(JSON.parse(raw))
    const identities = new Set<string>()
    for (const p of entries) {
      const keys = [`${p.squadId}:${p.repositoryId}`, `${p.squadId}:${p.repository}`]
      if (keys.some((key) => identities.has(key))) return []
      keys.forEach((key) => identities.add(key))
    }
    return entries
  } catch {
    return []
  }
}
