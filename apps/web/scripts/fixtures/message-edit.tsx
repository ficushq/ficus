// An agent chat with made-up messages where the signed-in person's latest message can be edited.
// The checker (check-message-edit.ts) hovers it, clicks its pencil and cancels. `?edit=0` renders the
// chat without an edit handler, as it was before editing existed; window.savedEdits lists saved edits.
// `?stopped=1` renders the latest message as one Stop held back before it reached the agent: still
// queued, after the interrupted notice, and editable.
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { RenderItem } from '@ficus/client-react'
import type { Message, MessageMetadata } from '@ficus/shared'
import { PermissionsProvider } from '../../src/hooks/usePermissions'
import { ChatView } from '../../src/components/ChatView'
import '../../src/index.css'

declare global {
  interface Window {
    savedEdits: Array<{ messageId: string; content: string; imageIds: string[] }>
  }
}

const params = new URLSearchParams(location.search)
if (params.get('appearance') === 'dark') document.documentElement.classList.add('dark')
const editable = params.get('edit') !== '0'
const stopped = params.get('stopped') === '1'
window.savedEdits = []

const me = { userId: 'user-fixture', name: 'Noah' }
const start = Date.parse('2026-12-01T09:00:00Z')
const lines: Array<[Message['role'], string, MessageMetadata | null]> = [
  ['human', 'Can you check why the nightly import job failed?', { source: 'user_chat', sender: me }],
  [
    'assistant',
    'The nightly import failed at 02:14 because the upstream CSV gained a new `region_code` column. The parser rejects unknown columns, so every row after the header was skipped.',
    null,
  ],
  ['human', 'Please replay last nights import for the EU region only.', { source: 'user_chat', sender: me }],
  [
    'assistant',
    'Replaying the EU import now. It should take about four minutes; I will post the row counts when it finishes.',
    null,
  ],
]
const shown = stopped ? lines.slice(0, 2) : lines
const persisted: RenderItem[] = shown.map(([role, content, metadata], index) => {
  const message: Message = {
    id: `m${index}`,
    agentId: 'agent-fixture',
    role,
    content,
    metadata,
    pending: false,
    createdAt: new Date(start + index * 60_000),
  }
  return { kind: 'persisted', id: message.id, message, mergedFrom: [message], blocks: [] }
})
const notice: Message = {
  id: 'm-notice',
  agentId: 'agent-fixture',
  role: 'assistant',
  content: '[System] Agent was interrupted.',
  metadata: { systemMessageKey: 'interrupted:exec-m2:run:1' },
  pending: false,
  createdAt: new Date(start + 3 * 60_000),
}
const items: RenderItem[] = stopped
  ? [
      ...persisted,
      { kind: 'persisted', id: notice.id, message: notice, mergedFrom: [notice], blocks: [] },
      {
        kind: 'pending',
        id: 'm2',
        messageId: 'm2',
        content: lines[2]![1],
        deliveryMode: 'steer',
        status: 'queued',
        queued: true,
        metadata: { ...lines[2]![2], executionId: 'exec-m2', deliveryMode: 'steer' },
      },
    ]
  : persisted

function Fixture() {
  return (
    <div className="fixed inset-0 flex flex-col bg-page p-0 text-primary md:p-4">
      <ChatView
        items={items}
        agentId="agent-fixture"
        onSend={() => undefined}
        header={<span className="text-sm font-medium">Engineer</span>}
        editableMessageIdFor={(userId) => (userId === me.userId ? 'm2' : null)}
        onEditMessage={
          editable
            ? async (messageId, content, imageIds) => {
                window.savedEdits.push({ messageId, content, imageIds })
              }
            : undefined
        }
        dependencies={{
          useImageSrcsHook: () => ({}),
          useVoiceEnabledHook: () => false,
        }}
      />
    </div>
  )
}

const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })

createRoot(document.getElementById('root')!).render(
  <MemoryRouter initialEntries={['/chat/agent-fixture']}>
    <QueryClientProvider client={cache}>
      <PermissionsProvider
        usePermissions={() => ({
          permissions: ['*'],
          identity: { type: 'user', userId: me.userId },
          can: () => true,
          isLoading: false,
          isError: false,
        })}
      >
        <Fixture />
      </PermissionsProvider>
    </QueryClientProvider>
  </MemoryRouter>
)
