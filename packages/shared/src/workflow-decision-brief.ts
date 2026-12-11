import { z } from 'zod'

export const WORKFLOW_DECISION_BRIEF_LIMITS = {
  what: 500,
  why: 1000,
  risks: 1600,
  limits: 2400,
  changes: 2000,
} as const
export type WorkflowDecisionBriefField = keyof typeof WORKFLOW_DECISION_BRIEF_LIMITS

/** Display order of the brief fields, shared by every review surface. */
export const WORKFLOW_DECISION_BRIEF_FIELDS = [
  'what',
  'why',
  'risks',
  'limits',
  'changes',
] as const satisfies ReadonlyArray<WorkflowDecisionBriefField>

/** Reviewer-facing labels. `limits` is shown above the outcomes when it describes the gate's one way forward. */
export const WORKFLOW_DECISION_BRIEF_LABELS: Record<WorkflowDecisionBriefField, string> = {
  what: 'What you’re approving',
  why: 'Why',
  risks: 'Risks and tradeoffs',
  limits: 'Limits',
  changes: 'What changed since your last review',
}

/** Mask literal data, never change the submitted text. This linter is deliberately field-local. */
function authoredProse(text: string): { prose: string; shortToken?: string } {
  let shortToken: string | undefined
  const prose = text.replace(
    /```[\s\S]*?```|`[^`\n]*`|\]\([^)]*\)|https?:\/\/[^\s]+|(?<![\w])(?:\.{0,2}\/|~\/|[A-Za-z]:\\)[\w./\\-]+|(?<![\w])(?!(?:[Ww]\/[Oo]|[Bb]\/[Cc])\b)(?:[\w@.-]+\/)[\w./@+-]+|\b[\w.+-]+@[\w.-]+\b|\b[\w+-]+(?:\.[a-z0-9_][\w-]*)+\b|(?<![\w])\.[a-z][\w.-]*|\b[\da-fA-F]{8}-[\da-fA-F-]{27,}\b|\b[\da-fA-F]{40,64}\b|"[^"\n]*"|“[^”]*”|‘[^’]*’|(?<![\p{L}])'[^'\n]+'(?![\p{L}])/gu,
    (literal: string, offset: number) => {
      const before = text.slice(0, offset)
      const after = text.slice(offset + literal.length)
      const namedLiteral =
        /\b(?:file|filename|path|host|hostname|domain|resource|identifier|id|name|named|called)\s+(?:[\w-]+\s+)?$/i.test(
          before
        )
      // A capitalized continuation plus an imperative is stronger evidence than
      // an unknown domain suffix. Explicitly named technical data stays literal.
      if (!namedLiteral && /^[A-Za-z]+(?:\.[a-z]+)+$/.test(literal) && /^\.Then\s+(?:deploy|proceed)\b/.test(after))
        return literal
      // A pronoun followed by "then deploy" can explain a short-prose refusal,
      // but is not enough evidence to reject an otherwise valid private domain.
      if (!namedLiteral && /^(?:this|that|it)\.then$/.test(literal) && /^\s+(?:deploy|proceed)\b/.test(after))
        shortToken = literal
      return ` ${literal.match(/[.!?]+$/)?.[0] ?? ''} `
    }
  )
  return { prose, shortToken }
}

/** Conservative compression checks, not a grammar or factual-accuracy judge. */
export function decisionBriefProseError(field: WorkflowDecisionBriefField, text: string): string | null {
  const authored = authoredProse(text)
  const prose = authored.prose.replace(/\b(?:[A-Za-z]\.){2,}|\b(?:Dr|Mr|Mrs|Ms|Prof|Sr|Jr|vs|etc)\./g, 'abbreviation')
  const words = [...new Intl.Segmenter(undefined, { granularity: 'word' }).segment(prose)].filter((s) => s.isWordLike)
  const token =
    prose.match(/\b[A-Za-z]+[.!?][A-Z][a-z]+\b|[a-zA-Z]{33,}/)?.[0] ??
    prose.match(/\b(?:pls|plz|thx|apprv|reqd|rdy|b4)\b|\bw\/(?:o\b)?|\bb\/c\b/i)?.[0] ??
    (prose.match(/\b[a-z][a-zA-Z]+\b/g) ?? []).find((word) => (word.match(/[a-z][A-Z]/g)?.length ?? 0) >= 3)
  const control = [...text].find((c) => {
    const n = c.charCodeAt(0)
    return (n < 32 && ![9, 10, 13].includes(n)) || [127, 0x200b, 0x2060, 0xfeff].includes(n)
  })
  if (control || token || words.length < (field === 'what' ? 3 : 2)) {
    const offender = control
      ? `U+${control.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`
      : (token ?? authored.shortToken)
    return `decisionBrief.${field} must be readable prose with normal spacing and complete words.${offender ? ` Check token ${JSON.stringify(offender)}.` : ' Add an explanatory sentence, not only literal identifiers.'}`
  }
  if (
    field === 'what' &&
    (/^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s)|```/m.test(text) ||
      [...new Intl.Segmenter(undefined, { granularity: 'sentence' }).segment(prose)].filter((s) => s.segment.trim())
        .length > 2)
  )
    return 'decisionBrief.what must state what is being approved in one or two plain sentences.'
  return null
}
function field(name: WorkflowDecisionBriefField) {
  const message = `decisionBrief.${name} must contain 1–${WORKFLOW_DECISION_BRIEF_LIMITS[name]} characters.`
  return z
    .string()
    .trim()
    .min(1, message)
    .max(WORKFLOW_DECISION_BRIEF_LIMITS[name], message)
    .superRefine((value, ctx) => {
      const error = decisionBriefProseError(name, value)
      if (error) ctx.addIssue({ code: 'custom', message: error })
    })
}
const briefFields = {
  what: field('what'),
  why: field('why'),
  risks: field('risks'),
  limits: field('limits').optional(),
  changes: field('changes').optional(),
}
/** A recorded brief. `changes` is present only when the gate had an earlier decision. */
export const workflowDecisionBriefSchema = z.strictObject(briefFields)
export type WorkflowDecisionBrief = z.infer<typeof workflowDecisionBriefSchema>

/**
 * Fallback for briefs written before the fields were renamed: older CLIs, agents mid-step and runs
 * stored before the rename. Nothing else names these keys.
 */
const EARLIER_BRIEF_KEYS = {
  decision: 'what',
  recommendation: 'why',
  approvalEffect: 'limits',
  changesSinceLastReview: 'changes',
} as const satisfies Record<string, WorkflowDecisionBriefField>
function isEarlierBriefKey(key: string): key is keyof typeof EARLIER_BRIEF_KEYS {
  return Object.hasOwn(EARLIER_BRIEF_KEYS, key)
}

const earlierChangesField = field('changes').optional()

/**
 * Renames earlier keys to current ones; a current key wins over its earlier name. The earlier name for
 * `changes` is kept as is, because only the gate's history can say whether it belongs (see
 * workflowSubmittedDecisionBrief).
 */
function withCurrentBriefKeys(value: unknown, ctx: z.RefinementCtx): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const entries = Object.entries(value).flatMap(([key, entry]): Array<[string, unknown]> => {
    if (!isEarlierBriefKey(key)) return [[key, entry]]
    if (Object.hasOwn(value, EARLIER_BRIEF_KEYS[key])) return []
    if (key !== 'changesSinceLastReview') return [[EARLIER_BRIEF_KEYS[key], entry]]
    const parsed = earlierChangesField.safeParse(entry)
    if (parsed.success) return [[key, parsed.data]]
    for (const issue of parsed.error.issues) {
      ctx.addIssue({
        code: 'custom',
        path: ['changes'],
        message: issue.code === 'invalid_type' ? 'decisionBrief.changes must be a string.' : issue.message,
      })
    }
    return []
  })
  return Object.fromEntries(entries)
}

/** A submitted brief, which may still use the earlier key names (see EARLIER_BRIEF_KEYS). */
export const workflowDecisionBriefInputSchema = z.preprocess(
  withCurrentBriefKeys,
  z.strictObject({ ...briefFields, changesSinceLastReview: z.string().optional() })
)
export type WorkflowDecisionBriefInput = z.infer<typeof workflowDecisionBriefInputSchema>

/**
 * The brief to record for a submission, given whether a gate it feeds has an earlier decision. After
 * an earlier decision `changes` is required. On a first review `changes` is refused, except that the
 * earlier name for it, which older prompts asked for on every review, is dropped silently.
 */
export function workflowSubmittedDecisionBrief(
  brief: WorkflowDecisionBriefInput,
  review: 'first' | 'repeat' | 'no-gate'
): WorkflowDecisionBrief {
  const { changesSinceLastReview: earlierChanges, ...current } = brief
  if (review === 'first') {
    if (current.changes !== undefined)
      throw new Error('decisionBrief.changes is only for a gate with an earlier decision. Remove it on a first review.')
    return current
  }
  const changes = current.changes ?? earlierChanges
  return changes === undefined ? current : { ...current, changes }
}

/**
 * A recorded brief with current keys, for display. Briefs recorded before the rename keep their
 * earlier key names in stored runs, which are never rewritten.
 */
export function workflowDecisionBriefValue(value: unknown): Partial<WorkflowDecisionBrief> {
  if (!value || typeof value !== 'object') return {}
  const record = value as Record<string, unknown>
  const read = (key: WorkflowDecisionBriefField) => {
    const earlier = Object.entries(EARLIER_BRIEF_KEYS).find(([, current]) => current === key)?.[0]
    const text = record[key] ?? (earlier ? record[earlier] : undefined)
    return typeof text === 'string' && text.trim() ? text : undefined
  }
  return Object.fromEntries(
    WORKFLOW_DECISION_BRIEF_FIELDS.flatMap((key) => {
      const text = read(key)
      return text === undefined ? [] : [[key, text]]
    })
  ) as Partial<WorkflowDecisionBrief>
}

/** The run API serves both spellings for installed clients. Never persist these aliases. */
export function workflowDecisionBriefWithCompatibilityAliases(value: unknown) {
  const current = workflowDecisionBriefValue(value)
  const aliases: Partial<Record<keyof typeof EARLIER_BRIEF_KEYS, string>> = Object.fromEntries(
    Object.entries(EARLIER_BRIEF_KEYS).flatMap(([earlier, key]) => {
      const text = current[key]
      return text === undefined ? [] : [[earlier, text]]
    })
  )
  return { ...current, ...aliases }
}

/**
 * A recorded brief's fields to show, in reading order with their labels. Limits already shown above the
 * outcomes (the gate's approval statement) are left out, so they appear once.
 */
export function workflowDecisionBriefSections(
  value: unknown,
  limitsShownAboveOutcomes?: string
): Array<{ field: WorkflowDecisionBriefField; label: string; text: string }> {
  const brief = workflowDecisionBriefValue(value)
  return WORKFLOW_DECISION_BRIEF_FIELDS.flatMap((field) => {
    const text = brief[field]
    if (text === undefined) return []
    if (field === 'limits' && limitsShownAboveOutcomes && text.trim() === limitsShownAboveOutcomes) return []
    return [{ field, label: WORKFLOW_DECISION_BRIEF_LABELS[field], text }]
  })
}
