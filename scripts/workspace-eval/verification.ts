import { record } from './bundle'
import type { Transport } from './provider'

export const VERIFICATION_KEY = 'sk-ant-fake-workspace-eval-verification-only'

const shells = ['squad_bash', 'bash']

/**
 * Verification mode can never use a transport backed by real fetch. Each reply depends only on the
 * request, so concurrent runs stay deterministic: one harmless tool call, then a final text reply.
 * `maxSteps` keeps calling tools so every run uses its full step limit (the budget's worst case).
 */
export function scriptedProvider(
  options: {
    maxSteps?: boolean
    reply?: (body: Record<string, unknown>) => string
    observe?: (url: string, options: RequestInit) => void
  } = {}
): Transport {
  let step = 0
  return async (url, requestOptions) => {
    options.observe?.(url, requestOptions)
    const body = JSON.parse(String(requestOptions.body)) as Record<string, unknown>
    const messages = Array.isArray(body.messages) ? body.messages : []
    const opening = record(messages.at(-1)) && typeof (messages.at(-1) as { content: unknown }).content === 'string'
    if (!opening && !options.maxSteps)
      return Response.json({
        content: [{ type: 'text', text: options.reply?.(body) ?? 'Synthetic final reply' }],
        stop_reason: 'end_turn',
      })
    const tools = (Array.isArray(body.tools) ? body.tools : []).map((tool) => String((tool as { name: unknown }).name))
    // Saved Assistant runs have no shell; their fixture answers an incomplete call without sending anything.
    const shell = shells.find((name) => tools.includes(name))
    const call = shell ? { name: shell, input: { command: 'pwd' } } : { name: tools[0] ?? 'none', input: {} }
    return Response.json({
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: `toolu_v11_${++step}`, ...call }],
    })
  }
}
