import { join } from 'node:path'
import { record } from './bundle'
import type { Turn } from './provider'
import { sealWorker } from './isolation'
import { V10, V10_MODEL, V10_SCENARIOS } from './v10-contract'

type Context = {
  systemPrompt: string
  messages: unknown[]
  tools: { name: string; description: string; parameters: unknown }[]
  model: { spec: string; tier: string }
}

async function run(base: string, candidate: string) {
  process.env.FICUS_ROOT = candidate
  const source = join(candidate, 'apps/core/src/services/agent-evals')
  const { runScenario, tierChain } = await import(join(source, 'run.ts'))
  const { findScenario } = await import(join(source, 'scenarios.ts'))
  const { HARNESS_REVISION } = await import(join(source, 'define.ts'))
  const { diagnosticSnapshot } = await import(join(source, 'diagnostics.ts'))
  if (HARNESS_REVISION !== V10.harnessRevision || tierChain(candidate, 'standard')[0] !== V10_MODEL)
    throw new Error('Pin mismatch')

  const original = new WeakMap<object, Turn['content']>()
  let sequence = 0
  const send = (payload: { system: string; tools: unknown[]; messages: unknown[] }) =>
    new Promise<Turn>((resolve, reject) => {
      const id = ++sequence
      process.once('message', (msg: unknown) => {
        if (!record(msg) || msg.type !== 'turn-result' || msg.id !== id) {
          reject(new Error('Invalid broker reply'))
          return
        }
        resolve(msg.turn as Turn)
      })
      process.send!({ type: 'turn', id, payload })
    })

  async function turn(input: Context) {
    if (input.model.spec !== V10_MODEL || input.model.tier !== 'standard') throw new Error('Unapproved tier')
    const messages: { role: 'user' | 'assistant'; content: unknown[] | string }[] = []
    for (const message of input.messages) {
      if (!record(message)) throw new Error('Unexpected message')
      if (message.role === 'user' && typeof message.content === 'string') {
        messages.push({ role: 'user', content: message.content })
      } else if (message.role === 'assistant' && Array.isArray(message.content)) {
        const previous = original.get(message)
        const historical = () =>
          (message.content as unknown[]).map((block) => {
            if (!record(block) || block.type !== 'toolCall') throw new Error('Unexpected fixture history')
            return { type: 'tool_use', id: block.id, name: block.name, input: block.arguments }
          })
        messages.push({ role: 'assistant', content: previous ?? historical() })
      } else if (message.role === 'toolResult' && Array.isArray(message.content)) {
        const result = {
          type: 'tool_result',
          tool_use_id: message.toolCallId,
          content: message.content,
          is_error: message.isError,
        }
        const previous = messages.at(-1)
        if (previous?.role === 'user' && Array.isArray(previous.content)) previous.content.push(result)
        else messages.push({ role: 'user', content: [result] })
      } else {
        throw new Error('Unexpected message')
      }
    }
    const response = await send({
      system: input.systemPrompt,
      messages,
      tools: input.tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })),
    })
    const calls = response.calls.map(({ id, name, input: args }) => ({ id, name, args }))
    const text = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
    // The pinned grader uses just the fixture actions and reply text. Preserve the original content
    // separately for the provider follow-up, including opaque Anthropic thinking signatures.
    const message = { role: 'assistant', content: [], timestamp: Date.now() }
    original.set(message, response.content)
    return { text, calls, message }
  }

  const runs = []
  const variants = [
    { label: 'base', root: base, commit: V10.baselineCommit },
    { label: 'candidate', root: candidate, commit: V10.candidateCommit },
  ]
  for (const name of V10_SCENARIOS) {
    const scenario = findScenario(name)
    if (!scenario?.diagnose) throw new Error('Unapproved scenario')
    for (const variant of variants) {
      runs.push(await runScenario({ scenario, variant, model: { spec: V10_MODEL, tier: 'standard' }, turn, repeat: 1 }))
    }
  }
  const result = diagnosticSnapshot(
    { status: 'complete', plannedRuns: 4, failedJobs: [], runs },
    { base: V10.baselineCommit, candidate: V10.candidateCommit },
    V10.harnessCommit
  )
  process.send!({ type: 'diagnostic', result })
}

try {
  sealWorker()
  if (!process.send) {
    if (process.argv[2] !== '--check-isolation') process.exitCode = 1
  } else {
    process.once('disconnect', () => process.exit(1))
    process.once('message', (message: unknown) => {
      if (!record(message) || typeof message.base !== 'string' || typeof message.candidate !== 'string') {
        process.send!({ type: 'failed' })
        return
      }
      void run(message.base, message.candidate).catch(() => process.send!({ type: 'failed' }))
    })
  }
} catch {
  process.exitCode = 1
}
