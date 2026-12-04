import { integrationOutputRegistry } from '../integrations/outputs/registry'
import { createHash } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import {
  formerCompletionModeName,
  isWorkerAgentType,
  resolveWorkflow,
  workflowPresetSchema,
  workflowSourceSchema,
  type WorkflowDefinition,
  type WorkflowPreset,
  type ResolvedWorkflow,
} from '@ficus/shared'
import { z } from 'zod'
import { agentTypes, db, modelTiers, workflows, type DbTx } from '../../db'
import {
  diffWorkflowTemplate,
  parseMergedPreset,
  restoreWorkflowTemplatePaths,
  type WorkflowTemplateDifference,
} from './template-merge'
import { describeSquadBreaks, findBrokenSquadCustomizations, visibleSquadBreaks } from './squad-impact'
import { holdAfterRestore } from './template-hold'

type Store = typeof db | DbTx
export type WorkflowRow = typeof workflows.$inferSelect

export class WorkflowError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 413 = 400,
    /** A stable code for clients that act on this refusal, such as WORKFLOW_REVIEW_REVISED. */
    readonly code?: string
  ) {
    super(message)
    this.name = 'WorkflowError'
  }
}

/** Stable across JSONB key ordering and Date serialization. Catalog revisions select only semantic fields. */
function canonical(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString())
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  // Keep existing catalog revisions and request fingerprints stable across the
  // participant field rename. This legacy hash spelling is never serialized to the API.
  if (
    value !== null &&
    typeof value === 'object' &&
    'agentTypeId' in value &&
    'session' in value &&
    Object.keys(value).every((key) => ['agentTypeId', 'tier', 'session'].includes(key))
  ) {
    const { agentTypeId, ...settings } = value as Record<string, unknown>
    value = { ...settings, profile: agentTypeId }
  }
  // The same for the delivery mode rename: a completion is hashed with its mode's former name
  // (pr-merge, pr-auto-merge), so either spelling has the revision it had before the rename.
  if (
    value !== null &&
    typeof value === 'object' &&
    'mode' in value &&
    typeof value.mode === 'string' &&
    Object.keys(value).every((key) => ['mode', 'followChanges', 'changeEventsTo'].includes(key))
  ) {
    value = { ...value, mode: formerCompletionModeName(value.mode as string) }
  }
  if (value !== null && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

export function workflowFingerprint(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

export function workflowRevision(row: WorkflowRow): string {
  return workflowFingerprint({
    id: row.id,
    description: row.description,
    ...(row.scope?.kind !== 'instance' ? { scope: row.scope } : {}),
    definition: row.definition,
    disabled: row.disabled,
  })
}

export function serializeWorkflow(row: WorkflowRow) {
  return {
    id: row.id,
    description: row.description,
    ...(row.scope?.kind !== 'instance' ? { scope: row.scope } : {}),
    definition: row.definition,
    revision: workflowRevision(row),
    disabled: row.disabled,
    hasTemplate: row.yamlTemplate !== null,
    yamlFieldOverrides: row.yamlFieldOverrides,
    templateHeldBack: Boolean(row.yamlTemplateHold),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export async function validateWorkflowParticipants(definition: WorkflowDefinition, store: Store = db): Promise<void> {
  try {
    for (const subscription of definition.subscriptions ?? []) integrationOutputRegistry.validate(subscription)
  } catch (error) {
    throw new WorkflowError(error instanceof Error ? error.message : 'Invalid integration subscription')
  }
  const ids = [...new Set(Object.values(definition.participants).map((participant) => participant.agentTypeId))]
  if (!ids.length) return
  const rows = await store
    .select({ id: agentTypes.id, disabled: agentTypes.disabled, systemOnly: agentTypes.systemOnly })
    .from(agentTypes)
    .where(inArray(agentTypes.id, ids))
  const available = new Set(rows.filter(isWorkerAgentType).map((row) => row.id))
  for (const id of ids)
    if (!available.has(id))
      throw new WorkflowError(
        `Agent type '${id}' does not exist, is disabled, or is system-only; choose an enabled worker agent type`
      )
  for (const participant of Object.values(definition.participants)) {
    if (participant.tier) {
      const [tier] = await store.select().from(modelTiers).where(eq(modelTiers.slug, participant.tier))
      if (!tier || tier.disabled)
        throw new WorkflowError(`Model tier '${participant.tier}' does not exist or is disabled`)
    }
  }
}

export async function resolveStoredWorkflow(input: unknown, store: Store = db): Promise<ResolvedWorkflow> {
  const source = workflowSourceSchema.parse(input)
  let resolved: ResolvedWorkflow
  if (source.kind === 'inline') resolved = resolveWorkflow(source)
  else {
    const [row] = await store.select().from(workflows).where(eq(workflows.id, source.id))
    if (!row) throw new WorkflowError('Workflow not found', 404)
    if (source.revision !== undefined && source.revision !== workflowRevision(row))
      throw new WorkflowError('Workflow changed; reload it before customizing', 409)
    if (row.disabled) throw new WorkflowError('Workflow is disabled')
    try {
      resolved = resolveWorkflow(source, { ...row, revision: workflowRevision(row) })
    } catch (error) {
      throw new WorkflowError(error instanceof Error ? error.message : 'Invalid workflow customization')
    }
  }
  await validateWorkflowParticipants(resolved.definition, store)
  return resolved
}

function overrides(row: WorkflowRow, value: WorkflowPreset): string[] {
  if (row.yamlTemplate === null) return []
  const template = row.yamlTemplate as Record<string, unknown>
  return (['description', 'definition'] as const).filter(
    (key) => workflowFingerprint(value[key] ?? null) !== workflowFingerprint(template[key] ?? null)
  )
}

export async function createWorkflow(input: unknown): Promise<WorkflowRow> {
  const value = workflowPresetSchema.parse(input)
  await validateWorkflowParticipants(value.definition)
  const [row] = await db
    .insert(workflows)
    .values({ ...value, description: value.description ?? null })
    .onConflictDoNothing()
    .returning()
  if (!row) throw new WorkflowError('Workflow already exists', 409)
  return row
}

/** Replaces an effective definition atomically and preserves config override ownership. */
export async function replaceWorkflow(id: string, revision: string, input: unknown): Promise<WorkflowRow> {
  const value = workflowPresetSchema.parse(input)
  if (value.id !== id) throw new WorkflowError('Workflow ID cannot change')
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(workflows).where(eq(workflows.id, id)).for('update')
    if (!row) throw new WorkflowError('Workflow not found', 404)
    if (workflowRevision(row) !== revision) throw new WorkflowError('Workflow changed; reload it before editing', 409)
    if (workflowFingerprint(value.scope ?? { kind: 'instance' }) !== workflowFingerprint(row.scope))
      throw new WorkflowError('Preset scope cannot change; save a separate copy instead')
    await validateWorkflowParticipants(value.definition, tx)
    const [updated] = await tx
      .update(workflows)
      .set({
        description: value.description ?? null,
        definition: value.definition,
        yamlFieldOverrides: overrides(row, value),
        updatedAt: new Date(),
      })
      .where(eq(workflows.id, id))
      .returning()
    return updated!
  })
}

export async function setWorkflowDisabled(id: string, revision: string, disabled: boolean): Promise<WorkflowRow> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(workflows).where(eq(workflows.id, id)).for('update')
    if (!row) throw new WorkflowError('Workflow not found', 404)
    if (workflowRevision(row) !== revision) throw new WorkflowError('Workflow changed; reload it before editing', 409)
    if (!disabled) await validateWorkflowParticipants(row.definition, tx)
    const [updated] = await tx
      .update(workflows)
      .set({ disabled, updatedAt: new Date() })
      .where(eq(workflows.id, id))
      .returning()
    return updated!
  })
}

export async function deleteWorkflow(id: string, revision: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(workflows).where(eq(workflows.id, id)).for('update')
    if (!row) throw new WorkflowError('Workflow not found', 404)
    if (workflowRevision(row) !== revision) throw new WorkflowError('Workflow changed; reload it before deleting', 409)
    if (row.yamlTemplate !== null) throw new WorkflowError('Disable a template-based workflow instead of deleting it')
    await tx.delete(workflows).where(eq(workflows.id, id))
  })
}

export interface WorkflowRestoreOptions {
  /** Template paths to restore (from the template diff); omit to restore the whole preset. */
  paths?: string[]
  /** Restore even though it breaks saved squad customizations. */
  acknowledgeSquadImpact?: boolean
  /** Which squads the caller may see by name; the rest are counted. Defaults to none. */
  canSeeSquad?: (squadId: string) => boolean
}

export const WORKFLOW_RESTORE_BREAKS_SQUADS = 'WORKFLOW_RESTORE_BREAKS_SQUADS'

/** Where and how the preset differs from its code template. */
export function workflowTemplateDifferences(row: WorkflowRow): WorkflowTemplateDifference[] {
  if (!row.yamlTemplate) return []
  return diffWorkflowTemplate(row, row.yamlTemplate as Record<string, unknown>)
}

/** The preset that a restore would store, validated as a complete workflow. */
function restoredPreset(row: WorkflowRow, paths: string[] | undefined) {
  if (!row.yamlTemplate) throw new WorkflowError('Workflow has no YAML template')
  const template = row.yamlTemplate as Record<string, unknown>
  let fields: { description?: unknown; definition?: unknown } = template
  if (paths) {
    if (!paths.length) throw new WorkflowError('Choose at least one part to restore')
    try {
      fields = restoreWorkflowTemplatePaths(row, template, paths)
    } catch (error) {
      throw new WorkflowError(error instanceof Error ? error.message : 'Invalid restore')
    }
  }
  try {
    return parseMergedPreset(row.id, fields)
  } catch (error) {
    const detail = error instanceof z.ZodError ? error.issues.map((issue) => issue.message).join('; ') : ''
    throw new WorkflowError(
      `Restoring only the selected parts leaves an invalid workflow${detail ? ` (${detail})` : ''}. ` +
        'Select the related parts too, or restore everything.'
    )
  }
}

/**
 * What a restore would do, without applying it: whether the result is a valid workflow and which
 * saved squad customizations it would break.
 */
export async function previewWorkflowRestore(id: string, options: WorkflowRestoreOptions = {}) {
  const [row] = await db.select().from(workflows).where(eq(workflows.id, id))
  if (!row) throw new WorkflowError('Workflow not found', 404)
  const value = restoredPreset(row, options.paths)
  const breaks = await findBrokenSquadCustomizations(id, row.definition, value.definition)
  return { revision: workflowRevision(row), ...visibleSquadBreaks(breaks, options.canSeeSquad ?? (() => false)) }
}

/**
 * Restore a preset, or only the selected paths, to its code template. A partial restore must
 * still form a valid graph. Refuses with {@link WORKFLOW_RESTORE_BREAKS_SQUADS} when the result
 * would break saved squad customizations, unless the caller acknowledged that impact.
 */
export async function revertWorkflow(
  id: string,
  revision: string,
  options: WorkflowRestoreOptions = {}
): Promise<WorkflowRow> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(workflows).where(eq(workflows.id, id)).for('update')
    if (!row) throw new WorkflowError('Workflow not found', 404)
    if (workflowRevision(row) !== revision) throw new WorkflowError('Workflow changed; reload it before reverting', 409)
    const value = restoredPreset(row, options.paths)
    await validateWorkflowParticipants(value.definition, tx)
    if (!options.acknowledgeSquadImpact) {
      const breaks = await findBrokenSquadCustomizations(id, row.definition, value.definition, tx)
      if (breaks.length)
        throw new WorkflowError(
          'Restoring this preset would break saved workflow customizations in ' +
            `${describeSquadBreaks(visibleSquadBreaks(breaks, options.canSeeSquad ?? (() => false)))}. ` +
            'Update those squads first, or confirm the restore anyway.',
          409,
          WORKFLOW_RESTORE_BREAKS_SQUADS
        )
    }
    const [updated] = await tx
      .update(workflows)
      .set({
        description: value.description ?? null,
        definition: value.definition,
        yamlFieldOverrides: overrides(row, { id, ...value }),
        yamlTemplateHold: holdAfterRestore(
          row.yamlTemplateHold,
          row.yamlTemplate as Record<string, unknown>,
          options.paths
        ),
        updatedAt: new Date(),
      })
      .where(eq(workflows.id, id))
      .returning()
    return updated!
  })
}
