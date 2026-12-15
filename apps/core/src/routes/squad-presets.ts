import { z } from 'zod'
import { squadPresetWorkflowsSchema, workflowSourceSchema, WORK_STREAM_COMPLETION_MODES } from '@ficus/shared'
import { parseJsonObjectBody } from '../middleware/json-body-errors'
import { parseTemplateFields } from '../lib/validation/template-fields'
import { publicErrorMessage } from '../db/errors'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { SquadPreset } from '../entities/SquadPreset'
import { db, squadPresets } from '../db'
import { squadPresetSync } from '../services/config-sync'
import { validateSquadPresetConfig } from '../services/config/validate-config'
import { requirePermission } from '../middleware/require-permission'

const optionalText = z
  .string()
  .nullish()
  .transform((value) => value ?? undefined)
const completionMode = z.enum(WORK_STREAM_COMPLETION_MODES).optional()
const scheduleTemplate = z.looseObject({
  name: z.string(),
  description: optionalText,
  enabled: z.boolean().optional(),
  action: z.looseObject({
    type: z.enum(['inbox_message', 'spawn_agent', 'create_work_stream']),
    target: optionalText,
    subject: optionalText,
    content: optionalText,
    agentType: optionalText,
    prompt: optionalText,
    workStream: z.looseObject({ title: z.string(), description: optionalText, completionMode }).optional(),
    title: optionalText,
    description: optionalText,
    assignee: optionalText,
    completionMode,
    workflow: workflowSourceSchema.optional(),
  }),
  schedule: z.looseObject({
    interval: optionalText,
    cron: optionalText,
    runAt: optionalText,
  }),
})
const squadPresetInputSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: optionalText,
  purpose: optionalText,
  managerInstructions: optionalText,
  workflows: squadPresetWorkflowsSchema.nullish(),
  defaultAgents: z
    .array(z.string())
    .nullish()
    .transform((value) => value ?? undefined),
  scheduleTemplates: z
    .array(scheduleTemplate)
    .nullish()
    .transform((value) => value ?? undefined),
})

async function validateSquadPresetInput(body: Record<string, unknown>, id: unknown) {
  const input = { ...body, id }
  await validateSquadPresetConfig(input)
  const parsed = squadPresetInputSchema.safeParse(input)
  if (!parsed.success)
    throw new Error(
      'Invalid squad preset: ' + (parsed.error.issues[0]?.path.join('.') || 'body') + ' has the wrong type'
    )
  return parsed.data
}

export const squadPresetsRouter = new Hono()
  .get('/', requirePermission('squad-presets:read'), async (c) => {
    const types = await SquadPreset.list()
    return c.json(types.map((t) => t.toJson()))
  })
  .get('/:id', requirePermission('squad-presets:read'), async (c) => {
    const type = await SquadPreset.find(c.req.param('id'))
    if (!type) {
      return c.json({ error: 'Squad preset not found' }, 404)
    }
    return c.json(type.toJson())
  })
  .post('/', requirePermission('squad-presets:create'), async (c) => {
    const body = await parseJsonObjectBody(c)
    const { id } = body
    if (!id) return c.json({ error: 'id is required' }, 400)
    let input
    try {
      input = await validateSquadPresetInput(body, id)
    } catch (e: any) {
      return c.json({ error: publicErrorMessage(e) }, 400)
    }
    const existing = await SquadPreset.find(input.id)
    if (existing) return c.json({ error: `Squad preset "${id}" already exists` }, 409)
    await SquadPreset.upsert(input)
    const created = await SquadPreset.mustFind(input.id)
    return c.json(created.toJson(), 201)
  })
  .put('/:id', requirePermission('squad-presets:update'), async (c) => {
    const id = c.req.param('id')
    const body = await parseJsonObjectBody(c)
    const existing = await SquadPreset.find(id)
    if (!existing) return c.json({ error: 'Squad preset not found' }, 404)
    let input
    try {
      input = await validateSquadPresetInput(body, id)
    } catch (e: any) {
      return c.json({ error: publicErrorMessage(e) }, 400)
    }
    await SquadPreset.upsert(input)
    await squadPresetSync.recomputeFieldOverrides(id)
    SquadPreset.invalidateCache()
    const updated = await SquadPreset.mustFind(id)
    return c.json(updated.toJson())
  })
  .delete('/:id', requirePermission('squad-presets:delete'), async (c) => {
    const id = c.req.param('id')
    const existing = await SquadPreset.find(id)
    if (!existing) return c.json({ error: 'Squad preset not found' }, 404)
    if (existing.yamlTemplate != null) {
      return c.json({ error: 'Cannot delete a template-based config — use disable instead' }, 400)
    }
    await db.delete(squadPresets).where(eq(squadPresets.id, id))
    SquadPreset.invalidateCache()
    return c.json({ ok: true })
  })
  .get('/:id/template-diff', requirePermission('squad-presets:read'), async (c) => {
    try {
      const diff = await squadPresetSync.getTemplateDiff(c.req.param('id'))
      return c.json(diff)
    } catch (e: any) {
      return c.json({ error: publicErrorMessage(e) }, 404)
    }
  })
  .post('/:id/revert-to-template', requirePermission('squad-presets:update'), async (c) => {
    try {
      await squadPresetSync.revertToTemplate(c.req.param('id'))
      SquadPreset.invalidateCache()
      return c.json({ ok: true })
    } catch (e: any) {
      return c.json({ error: publicErrorMessage(e) }, 400)
    }
  })
  .post('/:id/revert-template-fields', requirePermission('squad-presets:update'), async (c) => {
    try {
      const fields = await parseTemplateFields(c)
      await squadPresetSync.revertTemplateFields(c.req.param('id'), fields)
      SquadPreset.invalidateCache()
      return c.json({ ok: true })
    } catch (e: any) {
      return c.json({ error: publicErrorMessage(e) }, 400)
    }
  })
  .post('/:id/disable', requirePermission('squad-presets:update'), async (c) => {
    const id = c.req.param('id')
    if (!(await SquadPreset.find(id))) return c.json({ error: 'Squad preset not found' }, 404)
    await squadPresetSync.setDisabled(id, true)
    SquadPreset.invalidateCache()
    return c.json({ ok: true })
  })
  .post('/:id/enable', requirePermission('squad-presets:update'), async (c) => {
    const id = c.req.param('id')
    if (!(await SquadPreset.find(id))) return c.json({ error: 'Squad preset not found' }, 404)
    await squadPresetSync.setDisabled(id, false)
    SquadPreset.invalidateCache()
    return c.json({ ok: true })
  })
  .get('/:id/export', requirePermission('squad-presets:read'), async (c) => {
    const rows = await db
      .select()
      .from(squadPresets)
      .where(eq(squadPresets.id, c.req.param('id')))
    if (!rows[0]) return c.json({ error: 'Not found' }, 404)
    const yamlStr = squadPresetSync.toYaml(rows[0] as any)
    return c.text(yamlStr, 200, { 'Content-Type': 'text/yaml' })
  })
