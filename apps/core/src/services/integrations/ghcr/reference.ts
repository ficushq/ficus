import type { parseGhcrReference } from '@ficus/shared'
import { z } from 'zod'

export const GHCR_ORIGIN = 'https://ghcr.io'
export const digestSchema = z
  .string()
  .length(71)
  .regex(/^sha256:[0-9a-f]{64}$/)
export const classicPatSchema = z
  .string()
  .regex(/^ghp_[A-Za-z0-9]{20,128}$/)
  .refine((value) => value === value.trim())
export { parseGhcrReference } from '@ficus/shared'
export type GhcrReference = NonNullable<ReturnType<typeof parseGhcrReference>>
