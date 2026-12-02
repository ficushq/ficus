import { ToolRenderersContext } from '../lib/ToolRenderersContext'
import { AssistantConversationContext } from '../voice/AssistantConversationContext'
import { AssistantConversationLinkRow } from './AssistantConversationLinkRow'
import { AssistantPageLinkRow } from './AssistantPageLinkRow'
import { AssistantDraftRouting, AssistantMessageRouting, latestAssistantUserMessageId } from './AssistantRoutingChip'
import { useAssistantRoutingPreview } from '../hooks/useAssistantRoutingPreview'
import { AssistantSummarySources } from './AssistantSummarySources'
import { AssistantUpdateChip } from './AssistantUpdateChip'
import { routineUpdateSlots, timelineAnchors, type TimelineAnchor } from '../lib/assistantRoutineUpdates'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import { useAssistantPageNavigation } from '../hooks/useAssistantPageNavigation'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { type AssistantEntry, type MessageMetadata } from '@ficus/shared'
import { assistantApi } from '../api/assistant'
import { assistantQueries } from '../queryOptions'
import { assistantQueryKeys, queryKeys } from '../queryKeys'
import { useAssistantActivity } from '../hooks/useAssistantActivity'
import { useStableRef } from '../hooks/useStableRef'
import {
  durableAssistantConversationLinks,
  type AssistantConversationLink,
  type AssistantReplyItem,
} from '../lib/assistantConversationLinks'
import { durableAssistantPageLinks } from '../lib/assistantPageLinks'
import { siteAssistantToolRenderers, type ToolRenderers } from '../lib/tool-renderers'
import type { PageEditorBridge } from '../voice/AssistantConversationContext'
import { useRealtimeVoiceAssistant } from '../voice/useRealtimeVoiceAssistant'
import { AssistantVoiceReceipts, createAssistantVoiceChannel } from '../voice/assistantVoiceChannel'
import { VoiceCompanionButton } from '../voice/VoiceCompanionWidget'
import { AgentChat, type AgentChatController } from './AgentChat'
import { AssistantAgentQuestions, AssistantTaskQuestions } from './AssistantQuestions'
import { MarkdownContent } from './MarkdownContent'

export interface AssistantViewControls {
  startVoice: () => Promise<void>
  live: boolean
  connecting: boolean
  connectionFailed?: boolean
}
export interface AssistantConversationViewProps {
  id: string
  onOpenConversation?: (conversation: AssistantConversationLink) => void
  pageEditor?: PageEditorBridge
  toolRenderers?: ToolRenderers
  existing?: boolean
  realtime: boolean
  initialMessage?: { id: string; text: string }
  focusTaskId?: string
  compact: boolean
  visible: boolean
  onControls: (controls: AssistantViewControls) => void
  onCreated: (id: string) => void
  onExpand: () => void
  positionControl: React.ReactNode
  dependencies?: { api?: typeof assistantApi; useAssistant?: typeof useRealtimeVoiceAssistant; Chat?: typeof AgentChat }
}

/** Text, voice and task summaries share the normal deterministic agent conversation engine. */
export function AssistantConversationView(props: AssistantConversationViewProps) {
  return (
    <AssistantConversationContext.Provider
      value={{
        pageEditor: props.pageEditor,
        openConversation: props.onOpenConversation,
      }}
    >
      <ToolRenderersContext.Provider value={props.toolRenderers ?? siteAssistantToolRenderers}>
        <DurableConversation key={props.id} {...props} />
      </ToolRenderersContext.Provider>
    </AssistantConversationContext.Provider>
  )
}

function DurableConversation(props: AssistantConversationViewProps) {
  const api = props.dependencies?.api ?? assistantApi
  const Chat = props.dependencies?.Chat ?? AgentChat
  const propsRef = useStableRef(props)
  const navigate = useAssistantPageNavigation()
  const pagePath = useLocation().pathname
  const queryClient = useQueryClient()
  const { ownerId } = useAssistantActivity({ enabled: false })
  const [agentId, setAgentId] = useState<string>()
  const [archive, setArchive] = useState<AssistantEntry[]>([])
  const [archiveBefore, setArchiveBefore] = useState<number>()
  const [archiveHasMore, setArchiveHasMore] = useState(false)
  const [archiveLoading, setArchiveLoading] = useState(false)
  const [archiveError, setArchiveError] = useState<string>()
  const archiveRequestPending = useRef(false)
  const [error, setError] = useState<string>()
  const [voiceRequested, setVoiceRequested] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const controller = useRef<AgentChatController | null>(null)
  const [latestUserMessageId, setLatestUserMessageId] = useState<string | null>(null)
  // Where routine task progress sits in the transcript; only changes when shown rows do.
  const [anchors, setAnchors] = useState<TimelineAnchor[]>([])
  const [composerDraft, setComposerDraft] = useState<{ id: number; text: string }>()
  // Where a draft would go, while it is written (not for page editors, which aren't routed).
  const routing = useAssistantRoutingPreview({
    conversationId: props.id,
    enabled: Boolean(agentId) && !props.pageEditor,
    fetchPreview: api.previewRouting,
  })
  const routingFor = routing.routingFor
  const sendOptions = useCallback(
    (message: string) => {
      const assistantRouting = routingFor(message)
      return assistantRouting ? { assistantRouting } : undefined
    },
    [routingFor]
  )
  const draftInComposer = useCallback(
    (text: string) => setComposerDraft((current) => ({ id: (current?.id ?? 0) + 1, text })),
    []
  )
  const voiceReceipts = useRef(new AssistantVoiceReceipts())
  const sourceIds = useRef(new Map<string, string>())
  const answerIds = useRef(new Map<string, string>())
  const ensure = useRef<Promise<{ history: Awaited<ReturnType<typeof api.history>>; agentId: string }> | null>(null)
  useEffect(() => {
    let active = true
    if (!props.visible && !props.existing && !props.initialMessage && !props.pageEditor && !voiceRequested) return
    if (!ensure.current)
      ensure.current = (async () => {
        await propsRef.current.pageEditor?.prepare()
        if (!propsRef.current.existing)
          await api.create(
            props.id,
            propsRef.current.initialMessage?.text.slice(0, 120),
            propsRef.current.pageEditor ? 'page-editor' : 'assistant'
          )
        const history = await api.history(props.id)
        const binding = await api.ensureAgent(props.id)
        return { history, agentId: binding.agentId }
      })().catch((cause) => {
        ensure.current = null
        throw cause
      })
    void ensure.current
      .then(({ history, agentId }) => {
        if (!active) return
        setArchive(history.entries)
        setArchiveBefore(history.before)
        setArchiveHasMore(history.hasMore)
        setAgentId(agentId)
        setError(undefined)
        propsRef.current.onCreated(props.id)
        void queryClient.invalidateQueries({ queryKey: assistantQueryKeys.all })
      })
      .catch((cause) => {
        if (active) setError(cause instanceof Error ? cause.message : 'Conversation could not be loaded.')
      })
    return () => {
      active = false
    }
  }, [
    api,
    props.id,
    props.visible,
    props.existing,
    props.initialMessage,
    props.pageEditor,
    voiceRequested,
    attempt,
    propsRef,
    queryClient,
  ])

  const submitVoice = useStableRef((text: string, sourceId: string) => {
    if (sourceIds.current.has(sourceId)) return
    const current = controller.current
    if (!current) {
      setError('Conversation is still loading. Please try again.')
      return
    }
    const clientId = crypto.randomUUID()
    sourceIds.current.set(sourceId, clientId)
    // Register before send: a fast response can finish before acceptance reaches the browser.
    voiceReceipts.current.register(clientId)
    void (async () => {
      try {
        await propsRef.current.pageEditor?.prepare()
      } catch (cause) {
        sourceIds.current.delete(sourceId)
        voiceReceipts.current.forget(clientId)
        throw cause
      }
      await current.sendAccepted(text, { clientId }).accepted
    })().catch((cause) =>
      setError(
        cause instanceof Error ? cause.message : 'Voice message could not be sent. Retry it in the conversation.'
      )
    )
  })
  const voiceDefinition = useMemo(
    () => createAssistantVoiceChannel(() => ({ submit: (text, id) => submitVoice.current(text, id) })),
    [submitVoice]
  )
  const voice = (props.dependencies?.useAssistant ?? useRealtimeVoiceAssistant)(voiceDefinition, {
    textOnly: true,
    autoReconnect: true,
    maxReconnectAttempts: 3,
  })
  const voiceRef = useStableRef(voice)
  const speakReady = useCallback(() => {
    if (!voiceRef.current.isLiveAudio || !controller.current) return
    for (const response of voiceReceipts.current.ready(controller.current.items))
      voiceRef.current.enqueueMessage({
        id: `assistant-response:${response.id}`,
        dedupeKey: response.id,
        text: `Read this completed Assistant response aloud. Do not add new claims or perform actions:\n${response.text}`,
      })
  }, [voiceRef])
  const onDone = useCallback(
    (text: string, metadata: MessageMetadata | null, messageId?: string) => {
      if (!messageId || !voiceRef.current.isLiveAudio) return
      voiceReceipts.current.complete(messageId, text, metadata)
      speakReady()
    },
    [speakReady, voiceRef]
  )
  const onConversation = useCallback(
    (value: AgentChatController) => {
      controller.current = value
      setLatestUserMessageId(latestAssistantUserMessageId(value.items))
      const next = timelineAnchors(value.items)
      setAnchors((current) =>
        current.length === next.length &&
        current.every((anchor, i) => anchor.id === next[i]!.id && anchor.at === next[i]!.at)
          ? current
          : next
      )
      speakReady()
    },
    [speakReady]
  )
  const startVoice = useCallback(async () => {
    if (!propsRef.current.realtime) return
    if (!controller.current) {
      setVoiceRequested(true)
      return
    }
    await voiceRef.current.setLiveAudio(true)
  }, [propsRef, voiceRef])
  useEffect(() => {
    if (!voiceRequested || !agentId || !controller.current) return
    void voiceRef.current
      .setLiveAudio(true)
      .catch((cause) => setError(cause instanceof Error ? cause.message : 'Voice could not start'))
      .finally(() => setVoiceRequested(false))
  }, [voiceRequested, agentId, voiceRef])
  useEffect(() => {
    propsRef.current.onControls({
      startVoice,
      live: voice.isLiveAudio,
      connecting: voiceRequested || voice.status === 'connecting',
      connectionFailed: Boolean(voice.error) && !voice.isConnected,
    })
  }, [propsRef, startVoice, voiceRequested, voice.isLiveAudio, voice.status, voice.error, voice.isConnected])
  useEffect(() => {
    if (!props.realtime) {
      voiceRef.current.disconnect()
      voiceReceipts.current.clear()
    }
  }, [props.realtime, voiceRef])

  const activity = useQuery({
    ...assistantQueries.conversationActivity(ownerId ?? '', props.id),
    queryFn: () => api.conversationActivity(props.id),
    enabled: Boolean(ownerId && agentId),
  })
  const refresh = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: assistantQueryKeys.activityPrefix })
    await queryClient.invalidateQueries({ queryKey: queryKeys.actions.pending() })
    controller.current?.refresh()
  }, [queryClient])
  const data = activity.data
  const updates = useMemo(() => data?.updates ?? [], [data?.updates])
  // Routine progress gets no Assistant reply; it shows as coalesced chips at its time instead.
  const routineSlots = useMemo(() => routineUpdateSlots(anchors, updates), [anchors, updates])
  const taskLabels = useMemo(() => new Map((data?.tasks ?? []).map((task) => [task.id, task.label])), [data?.tasks])
  const routineProgress = (itemId: string) => {
    const groups = routineSlots.get(itemId)
    if (!groups?.length) return null
    return (
      <section aria-label="Task progress" className="min-w-0 space-y-1 pb-1 text-sm">
        {groups.map((group) => (
          <AssistantUpdateChip
            key={`${group.taskId}:${group.updates[0]!.messageId}`}
            updates={group.updates}
            taskLabel={taskLabels.get(group.taskId)}
            preview
          />
        ))}
      </section>
    )
  }
  // Viewing the conversation reads its updates: each shows as a chip, under the reply that covers it or at its time.
  const viewing = props.visible && !props.compact
  const unread = data?.conversation.unreadUpdates ?? 0
  const latestSequence = data?.conversation.latestUpdateSequence ?? 0
  useEffect(() => {
    if (!viewing || !unread || !latestSequence) return
    void api
      .seenThrough(props.id, latestSequence)
      .then(refresh)
      .catch(() => {})
  }, [viewing, unread, latestSequence, props.id, refresh])
  // A live reply gets its footer too: delegated task rows as each delegation finishes, and the
  // progress reported since it began. Summary sources come from saved rows only.
  const messageFooter = (item: AssistantReplyItem) =>
    item.kind === 'persisted' && item.message.role === 'human' && item.message.metadata?.assistantRouting ? (
      <AssistantMessageRouting
        conversationId={props.id}
        messageId={item.message.id}
        content={item.message.content}
        hint={item.message.metadata.assistantRouting}
        latest={item.message.id === latestUserMessageId}
        onDraft={draftInComposer}
        api={api}
      />
    ) : (item.kind === 'streaming' || item.message.role === 'assistant') && ownerId ? (
      <>
        {props.onOpenConversation &&
          durableAssistantConversationLinks(item).map((link) => (
            <AssistantConversationLinkRow key={link.agentId} conversation={link} onOpen={props.onOpenConversation!} />
          ))}
        {durableAssistantPageLinks(item).map((path) => (
          <AssistantPageLinkRow key={path} path={path} onOpen={navigate} />
        ))}
        {item.kind === 'persisted' && (
          <AssistantSummarySources ownerId={ownerId} conversationId={props.id} item={item} />
        )}
      </>
    ) : null

  const questions = data && (
    <div
      className="min-w-0 space-y-2 px-3 py-2 wrap-anywhere"
      data-assistant-questions
      aria-label="Assistant questions"
    >
      <AssistantAgentQuestions
        agentIds={[...new Set(data.tasks.flatMap((task) => (task.agentId && !task.unavailable ? [task.agentId] : [])))]}
      />
      <AssistantTaskQuestions
        tasks={data.tasks}
        updates={data.pendingInputs ?? updates}
        focusTaskId={props.focusTaskId}
        onReply={async (task, update, answer) => {
          const key = JSON.stringify([task.id, update.messageId, answer])
          const clientId = answerIds.current.get(key) ?? crypto.randomUUID()
          answerIds.current.set(key, clientId)
          await api.message(props.id, answer, clientId, {
            inReplyTo: update.messageId,
            ...(task.kind === 'agent' && task.agentId ? { agentId: task.agentId } : {}),
          })
          answerIds.current.delete(key)
          await refresh()
        }}
      />
    </div>
  )
  const loadEarlierMessages = async () => {
    // Guard even clicks dispatched before React commits the disabled state.
    if (archiveRequestPending.current) return
    archiveRequestPending.current = true
    setArchiveLoading(true)
    setArchiveError(undefined)
    try {
      const page = await api.history(props.id, archiveBefore)
      setArchive((current) => [
        ...page.entries.filter((entry) => !current.some((row) => row.id === entry.id)),
        ...current,
      ])
      setArchiveBefore(page.before)
      setArchiveHasMore(page.hasMore)
    } catch {
      setArchiveError('Could not load earlier messages.')
    } finally {
      archiveRequestPending.current = false
      setArchiveLoading(false)
    }
  }
  // The conversation's stored history (shown, never replayed to the agent). It starts the transcript
  // and scrolls away with the messages instead of holding space above them.
  const earlierConversation = (archive.length > 0 || archiveHasMore) && (
    <details
      className="min-w-0 rounded-lg border border-th-border bg-surface-secondary text-sm"
      data-earlier-conversation
    >
      <summary className="cursor-pointer px-3 py-2 text-muted">Earlier conversation</summary>
      <div className="min-w-0 px-3 pb-2">
        {archiveError && (
          <p role="alert" className="text-status-danger-600 dark:text-status-danger-400">
            {archiveError}
          </p>
        )}
        {archiveHasMore && (
          <button
            type="button"
            className="ficus-button ficus-button-ghost -ml-2 mt-1 px-2 py-1"
            disabled={archiveLoading}
            aria-busy={archiveLoading}
            onClick={() => void loadEarlierMessages()}
          >
            {archiveLoading ? 'Loading earlier messages…' : archiveError ? 'Retry' : 'Load earlier messages'}
          </button>
        )}
        {archive.map((entry) => (
          <div key={entry.id} className="min-w-0 py-2">
            <span className="text-xs text-muted">{entry.role}</span>
            <MarkdownContent>{entry.text}</MarkdownContent>
          </div>
        ))}
      </div>
    </details>
  )
  return (
    <div
      className="flex flex-1 min-h-0 min-w-0 max-w-full flex-col overflow-hidden wrap-anywhere"
      style={{ display: props.visible ? undefined : 'none' }}
    >
      {voice.isLiveAudio && (
        <VoiceCompanionButton
          embedded
          controlsOnly
          compactOverride={props.compact}
          onExpand={props.onExpand}
          positionControl={props.positionControl}
          dependencies={{
            useVoiceAssistant: () => ({
              ...voice,
              toggle: () => {
                void voice.setLiveAudio(false)
                voiceReceipts.current.clear()
              },
            }),
          }}
        />
      )}
      {voice.error && (
        <div role="alert" className="px-3 py-2 text-sm text-status-danger-600 dark:text-status-danger-400">
          {voice.error}{' '}
          <button
            className="ficus-button ficus-button-ghost px-1.5 py-0.5"
            onClick={() => {
              void voice.retryConnection()
            }}
          >
            Reconnect
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="px-3 py-2 text-sm text-status-danger-600 dark:text-status-danger-400">
          {error}{' '}
          {!agentId && (
            <button
              className="ficus-button ficus-button-ghost px-1.5 py-0.5"
              onClick={() => setAttempt((value) => value + 1)}
            >
              Retry
            </button>
          )}
        </div>
      )}
      <div className="flex flex-1 min-h-0 min-w-0 flex-col" style={{ display: props.compact ? 'none' : undefined }}>
        {agentId ? (
          <Chat
            beforeConversation={earlierConversation}
            agentId={agentId}
            // A saved Assistant conversation is private to its owner: nobody else types in it.
            showTeammateTyping={false}
            hideInboxMessages
            embedded
            className="min-w-0 flex-1 min-h-0"
            pagePath={pagePath}
            initialMessage={props.initialMessage ? { content: props.initialMessage.text } : undefined}
            renderMessageFooter={(item) => {
              const footer = messageFooter(item)
              const progress = routineProgress(item.id)
              return footer || progress ? (
                <>
                  {footer}
                  {progress}
                </>
              ) : null
            }}
            onConversation={onConversation}
            beforeSend={() => propsRef.current.pageEditor?.prepare() ?? Promise.resolve()}
            keyboardShortcutsEnabled={props.visible && !props.compact}
            onDone={onDone}
            onNavigate={navigate}
            afterConversation={questions}
            inputStorageKey={`assistant:${props.id}`}
            composerDraft={composerDraft}
            onDraftChange={routing.onDraftChange}
            sendOptions={sendOptions}
            composerStatus={<AssistantDraftRouting hint={routing.hint} pick={routing.pick} onPick={routing.setPick} />}
            placeholder="Ask anything…"
          />
        ) : (
          !error && (
            <div className="p-3 text-sm min-w-0">
              {props.initialMessage && <MarkdownContent>{props.initialMessage.text}</MarkdownContent>}
              <p role="status" className="text-muted">
                Loading conversation…
              </p>
            </div>
          )
        )}
      </div>
    </div>
  )
}
