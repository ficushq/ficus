import { Agent as PiAgent } from '@earendil-works/pi-agent-core'
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type Usage,
} from '@earendil-works/pi-ai'
import {
  AgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'

export interface ControlledPiSessionOptions {
  /** Override the fixture model's context window (e.g. to simulate a 1M-token model). */
  contextWindow?: number
  /** Enable pi's automatic compaction (disabled by default). */
  compaction?: boolean
  /** Tools the fixture model can call through `replyWithTools`. */
  tools?: ToolDefinition[]
  /** Adjust the settings manager before the session is built. */
  configureSettings?: (settingsManager: SettingsManager) => void
}

/** Real patched SDK with a manually advanced, network-free model boundary. */
export async function controlledPiSession(
  root: string,
  manager = SessionManager.create(root, root),
  options: ControlledPiSessionOptions = {}
) {
  const runtime = await ModelRuntime.create({
    credentials: {
      read: async () => ({ type: 'api_key' as const, key: 'fixture-only' }),
      list: async () => [],
      modify: async (_id, fn) => fn(undefined),
      delete: async () => {},
    },
    modelsPath: null,
    refreshOnCreate: false,
  })
  const catalogModel = runtime.getModel('anthropic', 'claude-sonnet-4-6')
  if (!catalogModel) throw new Error('The Pi catalog is missing the controlled session fixture model')
  const model =
    options.contextWindow === undefined ? catalogModel : { ...catalogModel, contextWindow: options.contextWindow }
  const requests: Context[] = []
  const requestDeliveryIds: Array<Array<string | undefined>> = []
  const queueWaiters: Array<{ count: number; resolve: () => void }> = []
  const waiters: Array<{ count: number; resolve: () => void }> = []
  const streams: Array<ReturnType<typeof createAssistantMessageEventStream>> = []
  const assistant = (
    stopReason: AssistantMessage['stopReason'] = 'stop',
    usage?: Partial<Usage>
  ): AssistantMessage => ({
    role: 'assistant',
    content: [{ type: 'text', text: 'fixture reply' }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      ...usage,
    },
  })
  const agent = new PiAgent({
    initialState: { model, messages: manager.buildSessionContext().messages },
    steeringMode: 'all',
    followUpMode: 'one-at-a-time',
    streamFn: (_model, context, options) => {
      // Correlate adapter inputs by object identity, not matching text or FIFO.
      // Normal SDK user messages are projected by reference; identities stay on
      // session entries and never enter the model-visible message itself.
      const entries = manager.getEntries()
      requestDeliveryIds.push(
        context.messages
          .filter((m) => m.role === 'user')
          .map((message) => {
            const entry = entries.find((e) => e.type === 'message' && e.message === message)
            return entry?.type === 'message' ? entry.deliveryId : undefined
          })
      )
      requests.push(structuredClone(context))
      const stream = createAssistantMessageEventStream()
      streams.push(stream)
      options?.signal?.addEventListener(
        'abort',
        () => stream.push({ type: 'error', reason: 'aborted', error: assistant('aborted') }),
        { once: true }
      )
      for (const waiter of waiters) if (requests.length >= waiter.count) waiter.resolve()
      return stream
    },
  })
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: options.compaction ?? false },
    retry: { enabled: false },
    steeringMode: 'all',
    followUpMode: 'one-at-a-time',
  })
  options.configureSettings?.(settingsManager)
  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir: root,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: 'fixture',
  })
  await loader.reload()
  const session = new AgentSession({
    agent,
    sessionManager: manager,
    settingsManager,
    resourceLoader: loader,
    modelRuntime: runtime,
    cwd: root,
    baseToolsOverride: {},
    customTools: options.tools ?? [],
    initialActiveToolNames: (options.tools ?? []).map((tool) => tool.name),
  })
  session.subscribe((event) => {
    if (event.type === 'queue_update')
      for (const waiter of queueWaiters)
        if (event.steering.length + event.followUp.length >= waiter.count) waiter.resolve()
  })
  return {
    session,
    requests,
    requestDeliveryIds,
    async waitForQueue(count: number) {
      if (session.pendingMessageCount < count)
        await new Promise<void>((resolve) => queueWaiters.push({ count, resolve }))
    },
    async waitForRequest(count: number) {
      if (requests.length < count) await new Promise<void>((resolve) => waiters.push({ count, resolve }))
    },
    /** Finish request `index` with one message that makes all `calls`. */
    replyWithTools(index: number, calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>) {
      const content = calls.map((call) => ({ type: 'toolCall' as const, ...call }))
      streams[index]!.push({ type: 'done', reason: 'toolUse', message: { ...assistant('toolUse'), content } })
    },
    /** Finish request `index`; `usage` sets the reply's reported token usage. */
    reply(index: number, usage?: Partial<Usage>) {
      streams[index]!.push({ type: 'done', reason: 'stop', message: assistant('stop', usage) })
    },
  }
}
