import { z } from 'zod'

export const GHCR_ORIGIN = 'https://ghcr.io'
export const digestSchema = z
  .string()
  .length(71)
  .regex(/^sha256:[0-9a-f]{64}$/)
// Canonical lowercase package paths, not Docker's more permissive URL/tag grammar.
const referencePattern =
  /^ghcr\.io\/([a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)+)@(sha256:[0-9a-f]{64})$/

export function parseGhcrReference(ref: string) {
  if (ref.length > 320) return null
  const match = referencePattern.exec(ref)
  const repository = match?.[1]
  const digest = match?.[2]
  if (match?.[0] !== ref || !repository || !digest) return null
  return { ref, repository, digest, localImage: `ghcr.io/${repository}:ficus-sha256-${digest.slice(7)}` }
}

export type GhcrReference = NonNullable<ReturnType<typeof parseGhcrReference>>

const assignment = z.strictObject({
  username: z
    .string()
    .min(1)
    .max(39)
    .regex(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/),
  images: z
    .array(z.string().refine((ref) => parseGhcrReference(ref) !== null))
    .min(1)
    .max(64),
})

export const ghcrAssignmentsSchema = z.record(z.uuid(), assignment)
