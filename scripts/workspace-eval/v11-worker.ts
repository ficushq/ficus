import { join } from 'node:path'
import { record } from './bundle'
import type { Turn } from './provider'
import { sealWorker } from './isolation'
import { isTier, V11, V11_SCENARIOS, V11_TIERS } from './v11-contract'

type Context = {
  systemPrompt: string
  messages: unknown[]
  tools: { name: string; description: string; parameters: unknown }[]
  model: { spec: string; tier: string }
}
type Run = {
  scenario: string
  variant: string
  model: string
  tier: string
  repeat: number
  verdict: { pass: boolean }
}

async function run(base: string, candidate: string) {
  process.env.FICUS_ROOT = candidate
  const source = join(candidate, 'apps/core/src/services/agent-evals')
  const { runScenario, tierChain, selectScenarioTiers, compareRuns } = await import(join(source, 'run.ts'))
  const { SCENARIOS } = await import(join(source, 'scenarios.ts'))
  const { HARNESS_REVISION } = await import(join(source, 'define.ts'))
  const { runBatch } = await import(join(source, 'batch.ts'))
  if (HARNESS_REVISION !== V11.harnessRevision) throw new Error('Pin mismatch')
  // The CLI's default selection: every scenario on its agent type's configured tier, first model in the chain.
  const selection: { scenario: { name: string; must: boolean }; tier: string }[] = selectScenarioTiers(
    candidate,
    SCENARIOS
  )
  if (
    selection.length !== V11_SCENARIOS.length ||
    selection.some(
      ({ scenario, tier }, index) =>
        scenario.name !== V11_SCENARIOS[index]!.name ||
        scenario.must !== V11_SCENARIOS[index]!.must ||
        tier !== V11_SCENARIOS[index]!.tier ||
        !isTier(tier) ||
        tierChain(candidate, tier)[0] !== V11_TIERS[tier].spec
    )
  )
    throw new Error('Unapproved scenario selection')

  const original = new WeakMap<object, Turn['content']>()
  const pending = new Map<number, (message: unknown) => void>()
  let sequence = 0
  process.on('message', (message: unknown) => {
    const settle = record(message) && typeof message.id === 'number' ? pending.get(message.id) : undefined
    if (!settle) process.exit(1)
    pending.delete((message as { id: number }).id)
    settle(message)
  })
  const send = (tier: string, payload: { system: string; tools: unknown[]; messages: unknown[] }) =>
    new Promise<Turn>((resolve, reject) => {
      const id = ++sequence
      pending.set(id, (message) => {
        if (!record(message) || message.type !== 'turn-result') reject(new Error('Invalid broker reply'))
        else resolve(message.turn as Turn)
      })
      process.send!({ type: 'turn', id, tier, payload })
    })

  async function turn(input: Context) {
    const { tier, spec } = input.model
    if (!isTier(tier) || spec !== V11_TIERS[tier].spec) throw new Error('Unapproved tier')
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
    const response = await send(tier, {
      system: input.systemPrompt,
      messages,
      tools: input.tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })),
    })
    const calls = response.calls.map(({ id, name, input: args }) => ({ id, name, args }))
    const text = response.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
    // The pinned graders read the fixture actions and reply text. Keep the original content for the
    // provider follow-up separately, including opaque Anthropic thinking signatures.
    const message = { role: 'assistant', content: [], timestamp: Date.now() }
    original.set(message, response.content)
    return { text, calls, message }
  }

  const variants = [
    { label: 'base', root: base, commit: V11.baselineCommit },
    { label: 'candidate', root: candidate, commit: V11.candidateCommit },
  ]
  // Same job order as the CLI: per scenario and repeat, base then candidate, so drift affects both.
  const jobs: (() => Promise<Run>)[] = []
  for (const { scenario, tier } of selection)
    for (let repeat = 1; repeat <= V11.repeatPerRef; repeat++)
      for (const variant of variants)
        jobs.push(() =>
          runScenario({
            scenario,
            variant,
            model: { spec: V11_TIERS[tier as keyof typeof V11_TIERS].spec, tier },
            turn,
            repeat,
          })
        )
  // No retries: the first failure stops scheduling, and an incomplete cohort produces no table.
  const batch: { snapshot: { status: string; runs: Run[] }; errors: unknown[] } = await runBatch(
    jobs,
    V11.concurrency,
    () => {}
  )
  if (batch.errors.length || batch.snapshot.status !== 'complete') throw new Error('Incomplete cohort')
  const runs = batch.snapshot.runs
  const comparison = compareRuns(
    selection.map(({ scenario }) => scenario),
    runs.filter((entry) => entry.variant === 'base'),
    runs.filter((entry) => entry.variant === 'candidate')
  )
  process.send!({
    type: 'comparison',
    result: {
      harnessRevision: HARNESS_REVISION,
      harnessCommit: V11.harnessCommit,
      base: V11.baselineCommit,
      candidate: V11.candidateCommit,
      plannedRuns: jobs.length,
      runs: runs.map(({ scenario, variant, model, tier, repeat, verdict }) => ({
        scenario,
        variant,
        model,
        tier,
        repeat,
        passed: verdict.pass,
      })),
      comparison,
    },
  })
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
