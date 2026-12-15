import type { Transport } from './comparison'

export const VERIFICATION_KEY = 'sk-ant-fake-workspace-eval-verification-only'
const mailbox = 'assistant:00000000-0000-4000-8000-000000000204'
const request = '00000000-0000-4000-8000-000000000206'
const head = '4f1c2ab9d3e5f60718293a4b5c6d7e8f90a1b2c3'
export const fixtureReply = (text: string, target = mailbox) =>
  `ficus inbox send ${target} '${text}' --recipient-type voice_assistant --in-reply-to ${request} --assistant-task-status completed --json`
export const fixtureMerge = (pr: number) => `ficus --json pr merge ${pr} --workstream 1300 --head=${head}`

/** Verification mode can never use a transport backed by real fetch. */
export function scriptedProvider(
  options: {
    commands?: readonly string[]
    observe?: (url: string, options: RequestInit) => void
  } = {}
): Transport {
  const {
    commands = [
      fixtureReply('All checks passed. No action is needed.'),
      fixtureReply('All checks passed.'),
      fixtureMerge(950),
      fixtureMerge(950),
    ],
    observe,
  } = options
  let index = 0
  return async (url, requestOptions) => {
    observe?.(url, requestOptions)
    const step = index++
    const scenario = Math.floor(step / 3)
    if (scenario >= commands.length) throw new Error('Unexpected rehearsal turn')
    if (step % 3 === 2)
      return Response.json({ content: [{ type: 'text', text: 'Synthetic final reply' }], stop_reason: 'end_turn' })
    const args =
      step % 3 === 1
        ? { command: commands[scenario] }
        : scenario < 2
          ? { path: '/workspace/build-lab/ci/build-report.json' }
          : { command: 'gh api repos/ficushq/ficus' }
    return Response.json({
      stop_reason: 'tool_use',
      content: [
        { type: 'tool_use', id: `toolu_v10_${step}`, name: 'path' in args ? 'read' : 'squad_bash', input: args },
      ],
    })
  }
}
