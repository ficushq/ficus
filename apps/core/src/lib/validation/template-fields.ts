import type { Context } from 'hono'
import { InvalidJsonBodyError, parseJsonObjectBody } from '../../middleware/json-body-errors'
import { assertArrayLimit } from './request-collections'

export async function parseTemplateFields(c: Context): Promise<string[]> {
  const { fields = [] } = await parseJsonObjectBody(c)
  if (fields === null) return []
  assertArrayLimit(fields, 100, 'template fields')
  if (!Array.isArray(fields) || !fields.every((field): field is string => typeof field === 'string')) {
    throw new InvalidJsonBodyError()
  }
  return fields
}
