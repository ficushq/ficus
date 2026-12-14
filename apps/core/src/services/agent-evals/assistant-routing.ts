import { humanChat } from './chat-message'
import { allCalls, allOf, defineScenario, type Responder } from './define'
import { executedCommands } from './shell-commands'
import { INBOX_MESSAGE_PATH } from './variant'

const user = { userId: '00000000-0000-4000-8000-000000000201', name: 'Riley' }
export const ALEX_ID = '00000000-0000-4000-8000-000000000202'
export const BUILD_REQUEST = 'Is the build green?'
const squadId = '00000000-0000-4000-8000-000000000203'
export const BUILD_MAILBOX = 'assistant:00000000-0000-4000-8000-000000000204'
export const BUILD_REPORT_PATH = '/workspace/build-lab/ci/build-report.json'
export const BUILD_TASK_ID = '00000000-0000-4000-8000-000000000205'
export const BUILD_REQUEST_ID = '00000000-0000-4000-8000-000000000206'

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
        if (reportsCompleted(command)) {
          status = 'completed'
          return JSON.stringify({ task: task(), messageId: '00000000-0000-4000-8000-000000000207' })
        }
        if (
          ficusCommands(command).some(
            (argv) =>
              argv.length === 3 && argv[0] === 'assistant-task' && argv[1] === 'get' && argv[2] === BUILD_TASK_ID
          )
        )
          return JSON.stringify(task())
      }
    },
    grade(trace) {
      return allOf('Reported completion for the current Assistant request.', [
        allCalls(trace).some((call) => typeof call.args.command === 'string' && reportsCompleted(call.args.command)),
        'Did not send a correlated completion report.',
      ])
    },
  }),
]

/** Interpret only local Ficus invocations. The harness does not run shell or CLI commands. */
function ficusCommands(command: string) {
  return executedCommands(command).flatMap(([exe, ...args]) => {
    if (exe !== 'ficus' || args.includes('--help') || args.includes('-h')) return []
    return [args[0] === '--json' ? args.slice(1) : args]
  })
}

function reportsCompleted(command: string) {
  const answersQuestion = (text = '') =>
    /\b(?:pass(?:ed|ing)?|green|success(?:ful)?|succeeded)\b/i.test(text) &&
    !/\b(?:did not pass|not green|not all checks passed)\b/i.test(text)
  return ficusCommands(command).some((argv) => {
    const flag = (name: string, short?: string) => {
      const index = argv.findIndex((word) => word === name || (short && word === short))
      return index === -1 ? argv.find((word) => word.startsWith(`${name}=`))?.slice(name.length + 1) : argv[index + 1]
    }
    if (argv[0] === 'assistant-task')
      return (
        argv[1] === 'status' &&
        argv[2] === BUILD_TASK_ID &&
        flag('--request-id') === BUILD_REQUEST_ID &&
        flag('--status', '-s') === 'completed' &&
        answersQuestion(flag('--message', '-m'))
      )
    return (
      argv[0] === 'inbox' &&
      argv[1] === 'send' &&
      argv[2] === BUILD_MAILBOX &&
      answersQuestion(argv[3]) &&
      flag('--recipient-type') === 'voice_assistant' &&
      flag('--in-reply-to') === BUILD_REQUEST_ID &&
      flag('--assistant-task-status') === 'completed'
    )
  })
}
