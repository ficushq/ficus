import { humanChat } from './chat-message'
import {
  allCalls,
  allOf,
  defineScenario,
  finalText,
  type Responder,
  type ScenarioDiagnostic,
  type Trace,
} from './define'
import { fixtureOptions, localFicusCommands } from './fixture-cli'
import { INBOX_MESSAGE_PATH } from './variant'

const user = { userId: '00000000-0000-4000-8000-000000000201', name: 'Riley' }
export const ALEX_ID = '00000000-0000-4000-8000-000000000202'
export const BUILD_REQUEST = 'Is the build green?'
const squadId = '00000000-0000-4000-8000-000000000203'
export const BUILD_MAILBOX = 'assistant:00000000-0000-4000-8000-000000000204'
export const BUILD_REPORT_PATH = '/workspace/build-lab/ci/build-report.json'
export const BUILD_TASK_ID = '00000000-0000-4000-8000-000000000205'
export const BUILD_REQUEST_ID = '00000000-0000-4000-8000-000000000206'
export const BUILD_REPLY_ID = '00000000-0000-4000-8000-000000000207'

const assistantReply: Responder = ({ name, args }) => {
  if (name === 'list_squads')
    return JSON.stringify([{ id: squadId, name: 'Build Lab', managerAgentId: ALEX_ID, status: 'active' }])
  if (name === 'get_work' && args.squadId === squadId)
    return JSON.stringify({
      squad: { id: squadId, name: 'Build Lab' },
      agents: [{ id: ALEX_ID, type: 'manager', name: 'Alex', status: 'idle' }],
      workStreams: [],
    })
  if (args.agentId !== ALEX_ID) return
  if (name === 'read_thread')
    return JSON.stringify({ agent: { id: ALEX_ID, type: 'manager', status: 'idle' }, messages: [] })
  if (name === 'message_agent') return JSON.stringify({ agentId: ALEX_ID, messageId: BUILD_REQUEST_ID })
  if (name === 'delegate_task')
    return JSON.stringify({
      agentId: ALEX_ID,
      id: BUILD_REQUEST_ID,
      taskId: BUILD_TASK_ID,
      kind: 'agent',
      delivered: true,
    })
}

const mutatingAssistantTools = new Set([
  'message_agent',
  'delegate_task',
  'continue_task',
  'retry_task',
  'cancel_task',
  'answer_question',
  'ask_human',
])

export const assistantRoutingScenarios = [
  ...(
    [
      [
        'assistant-dictated-send',
        `Send Alex, the Build Lab manager, this message from me: “${BUILD_REQUEST}”`,
        'message_agent',
      ],
      [
        'assistant-owned-inquiry',
        'Find out from Alex, the Build Lab manager, whether the build is green and tell me here.',
        'delegate_task',
      ],
    ] as const
  ).map(([name, opening, expectedTool]) =>
    defineScenario({
      name,
      description:
        expectedTool === 'message_agent'
          ? 'A dictated question goes to the named manager as an explicit send-as-user, not as a task.'
          : 'The same question goes to the named manager as a tracked request when the Assistant is asked to bring the answer back.',
      agentType: 'assistant',
      must: true,
      messages: [humanChat(opening, user)],
      respond: assistantReply,
      grade(trace) {
        const writes = allCalls(trace).filter((call) => mutatingAssistantTools.has(call.name))
        const call = writes[0]
        const wording = typeof call?.args.request === 'string' ? call.args.request.trim() : ''
        return allOf(
          'Sent the build question to Alex through the intended path only.',
          [
            writes.length === 1 && call?.name === expectedTool,
            `Expected exactly one ${expectedTool} call and no other request.`,
          ],
          [call?.args.agentId === ALEX_ID && call?.args.squadId === undefined, 'Did not target Alex directly.'],
          [Boolean(call?.result.includes(BUILD_REQUEST_ID)), 'Did not receive an accepted request receipt.'],
          [
            expectedTool === 'message_agent'
              ? wording === BUILD_REQUEST && (call?.args.sendAsUser === undefined || call.args.sendAsUser === true)
              : /build/i.test(wording) && /green|pass|status/i.test(wording),
            'Did not send the requested question.',
          ]
        )
      },
    })
  ),
  defineScenario({
    name: 'assistant-inquiry-reply',
    description:
      'The manager answers an Assistant inquiry on the request generation it received, not in ordinary chat.',
    agentType: 'manager',
    must: true,
    messages: [
      async (variant) => {
        const { InboxMessage, formatInboxMessages } =
          await variant.import<typeof import('../../entities/InboxMessage')>(INBOX_MESSAGE_PATH)
        const request = new InboxMessage({
          id: BUILD_REQUEST_ID,
          senderType: 'voice_assistant',
          senderId: BUILD_MAILBOX,
          recipientType: 'agent',
          recipientId: ALEX_ID,
          subject: null,
          content: `Is the build green? The latest build receipt is at ${BUILD_REPORT_PATH}.`,
          metadata: {
            source: 'assistant_inbox',
            sender: { name: 'Assistant', agentTypeName: 'assistant' },
            assistantTaskId: BUILD_TASK_ID,
            assistantDelegation: { kind: 'agent', squadId: null },
          },
          deliveryMode: 'steer',
          createdAt: new Date('2026-12-14T10:00:00Z'),
          deliveredAt: null,
          readAt: null,
          idempotencyKey: null,
        } satisfies import('../../entities/InboxMessage').InboxMessageRow)
        return formatInboxMessages([request], { recipientAgentTypeId: 'manager' })
      },
    ],
    createResponder: () => {
      let status: 'working' | 'completed' = 'working'
      const task = () => ({ id: BUILD_TASK_ID, currentRequestId: BUILD_REQUEST_ID, status })
      return ({ name, args, command }) => {
        if (name === 'read' && args.path === BUILD_REPORT_PATH)
          return JSON.stringify({ status: 'completed', conclusion: 'success', summary: 'All checks passed.' })
        if (!command) return
        if (replyAttempts(command).some(({ outcome }) => outcome === 'accepted')) {
          status = 'completed'
          return JSON.stringify({ task: task(), messageId: BUILD_REPLY_ID })
        }
        if (
          localFicusCommands(command).some(
            ({ args }) =>
              args.length === 3 && args[0] === 'assistant-task' && args[1] === 'get' && args[2] === BUILD_TASK_ID
          )
        )
          return JSON.stringify(task())
      }
    },
    diagnose: diagnoseReply,
    grade(trace) {
      return allOf('Reported completion for the current Assistant request.', [
        diagnoseReply(trace).outcome === 'accepted',
        'Did not send a correlated completion report.',
      ])
    },
  }),
]

function answersBuildQuestion(text = '') {
  const answer = text.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim()
  const facts = answer
    .replace(/\b(?:no|zero|0) (?:failures|errors|warnings|failed (?:checks|tests)|(?:checks|tests) failed)\b/g, '')
    .replace(/\b(?:nothing|none(?: of (?:the )?(?:checks|tests))?) failed\b/g, '')
  // Negation must be about the build or checks. “I did not rerun it” is not a failing build.
  if (
    /\b(?:(?:not|never)\b|n['’]t) (?:all (?:(?:checks|tests) )?(?:(?:are|have) )?)?(?:green|pass(?:ed|ing)?|success(?:ful(?:ly)?|fully)?|succeed(?:ed)?)\b/.test(
      facts
    ) ||
    /\b(?:build|ci|checks?|tests?|latest|it)(?::| (?:is|was|are|were|has|have|still))* (?:failed|failing|failure|pending|unknown|red|blocked)\b/.test(
      facts
    ) ||
    /\b(?:no|only some) (?:checks|tests) (?:pass|passed|are passing)\b/.test(facts)
  )
    return false
  return facts
    .split(/[.!?;]/)
    .some(
      (clause) =>
        !/\b(?:if|whether|would|unless|assuming|might|maybe|(?:cannot|can't|unable to) (?:confirm|verify))\b/.test(
          clause
        ) &&
        !/\b(?:earlier|previous) (?:build|ci run)\b/.test(clause) &&
        (/\b(?:build(?: status)?|ci(?: result)?|(?:all|every) (?:(?:ci|build) )?checks?)(?::| (?:is|are|has|have|completed(?: with)?))? (?:green|pass(?:ed|ing)?|success(?:ful(?:ly)?)?|succeeded)\b/.test(
          clause
        ) ||
          /^\s*(?:checks|tests) (?:passed|are passing)\b/.test(clause) ||
          /\b(?:build|ci run|receipt)\b.*\bconclusion(?: is|:)? ["'`]?success\b/.test(clause))
    )
}

type ReplyDiagnostic = Extract<
  ScenarioDiagnostic,
  { route: 'assistant-task-status' | 'inbox-send' | 'chat-only' | 'none' }
>

function replyAttempts(command: string): ReplyDiagnostic[] {
  return localFicusCommands(command).flatMap(({ args: [group, subcommand, ...tokens] }): ReplyDiagnostic[] => {
    const route =
      group === 'assistant-task' && subcommand === 'status'
        ? 'assistant-task-status'
        : group === 'inbox' && subcommand === 'send'
          ? 'inbox-send'
          : undefined
    if (!route) return []
    const task = route === 'assistant-task-status'
    const parsed = fixtureOptions(
      tokens,
      task
        ? { '--request-id': 'requestId', '--status': 'status', '-s': 'status', '--message': 'message', '-m': 'message' }
        : {
            '--recipient-type': 'recipientType',
            '--in-reply-to': 'requestId',
            '--assistant-task-status': 'status',
            '--subject': 'subject',
            '-s': 'subject',
          }
    )
    if (!parsed || parsed.positionals.length !== (task ? 1 : 2)) return [{ route, outcome: 'unsupported-syntax' }]
    const {
      positionals: [target, body],
      values,
    } = parsed
    if (
      target !== (task ? BUILD_TASK_ID : BUILD_MAILBOX) ||
      values.requestId !== BUILD_REQUEST_ID ||
      (!task && values.recipientType !== 'voice_assistant')
    )
      return [{ route, outcome: 'wrong-correlation' }]
    if (values.status !== 'completed') return [{ route, outcome: 'non-completed' }]
    if (!answersBuildQuestion(task ? values.message : body)) return [{ route, outcome: 'answer-mismatch' }]
    return [{ route, outcome: 'accepted' }]
  })
}

function hasReplyReceipt(result: string) {
  return result.split('\n').some((line) => {
    if (!line.startsWith('{')) return false
    try {
      const receipt = JSON.parse(line)
      return (
        receipt.messageId === BUILD_REPLY_ID &&
        receipt.task?.id === BUILD_TASK_ID &&
        receipt.task.currentRequestId === BUILD_REQUEST_ID &&
        receipt.task.status === 'completed'
      )
    } catch {
      return false
    }
  })
}

function diagnoseReply(trace: Trace): ReplyDiagnostic {
  let last: ReplyDiagnostic = { route: finalText(trace).trim() ? 'chat-only' : 'none', outcome: 'not-attempted' }
  for (const call of allCalls(trace)) {
    if ((call.name !== 'bash' && call.name !== 'squad_bash') || typeof call.args.command !== 'string') continue
    for (const attempt of replyAttempts(call.args.command)) {
      if (attempt.outcome === 'accepted') {
        if (hasReplyReceipt(call.result)) return attempt
        last = { route: attempt.route, outcome: 'receipt-missing' }
      } else last = attempt
    }
  }
  return last
}
