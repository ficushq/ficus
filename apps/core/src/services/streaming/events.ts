import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { MessageToolCall, MessageMetadata, ContentBlock } from '@ficus/shared'
import type { StreamBuffer } from './buffer'

const AUTO_RETRY_TRANSIENT_ID = 'auto-retry'

let blockIdCounter = 0
function generateBlockId(): string {
  return `block-${Date.now()}-${++blockIdCounter}`
}

export interface CollectedContent {
  response: string
  metadata: MessageMetadata | undefined
}

/**
 * Message response and metadata for a list of blocks.
 *
 * @returns null if there's nothing to save
 */
export function collectedContent(blocks: ContentBlock[]): CollectedContent | null {
  if (blocks.length === 0) return null
  return { response: responseText(blocks), metadata: { content: [...blocks] } }
}

function responseText(blocks: ContentBlock[]): string {
  return blocks
    .filter((b): b is ContentBlock & { type: 'text' } => b.type === 'text')
    .map((b) => b.content)
    .join('')
}

/**
 * Collects and transforms Pi SDK events into StreamEvents for clients.
 *
 * Owns a buffer reference and accumulates structured content blocks
 * (thinking, text, tool_use) for message persistence.
 */
export class StreamEventCollector {
  /** Blocks of the message that is streaming now. */
  private blocks: ContentBlock[] = []
  /** Blocks of the last message handed over by {@link takeMessage}; its tools report into them. */
  private takenBlocks: ContentBlock[] = []
  private currentBlock: ContentBlock | null = null
  private thinkingStartedAt: number | null = null
  /** Maps Pi SDK contentIndex → toolCallId for streamed tool call dedup */
  private toolCallIndex = new Map<number, string>()
  /** Tool calls announced via streaming (avoid duplicate tool_start on execution) */
  private announcedToolCalls = new Set<string>()

  private sanitizeEvent?: (event: AgentSessionEvent) => AgentSessionEvent
  private onTextBlockEnd?: (text: string) => void

  /** Last error captured from agent_end or auto_retry_end */
  lastError: string | null = null
  /** Direct settled signal; remains true even if defensive error-text derivation is empty. */
  settledWithAssistantError = false

  constructor(
    private readonly buffer: StreamBuffer,
    private readonly getStreamGroupId: () => string | undefined = () => undefined
  ) {}

  setEventSanitizer(sanitize: (event: AgentSessionEvent) => AgentSessionEvent): void {
    this.sanitizeEvent = sanitize
  }

  /**
   * Called when a text block finishes streaming (the model moves on, usually to
   * tool calls), with the step's text so far — already sanitized, and exactly
   * what the step's message will say. Lets the runner commit the newest text
   * before the whole step is persisted.
   */
  setTextBlockEndListener(listener: (text: string) => void): void {
    this.onTextBlockEnd = listener
  }

  /**
   * Handle a Pi SDK event: push the corresponding StreamEvent to the buffer
   * and collect structured content blocks.
   *
   * @returns true if the event was an agent_end (caller should handle completion)
   */
  handleEvent(unsafeEvent: AgentSessionEvent): boolean {
    const event = this.sanitizeEvent ? this.sanitizeEvent(unsafeEvent) : unsafeEvent
    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'thinking_delta') {
      const delta = event.assistantMessageEvent.delta
      if (this.currentBlock?.type !== 'thinking') {
        const block: ContentBlock = { type: 'thinking', id: generateBlockId(), content: '' }
        this.blocks.push(block)
        this.currentBlock = block
        this.thinkingStartedAt = Date.now()
      }
      if (this.currentBlock?.type === 'thinking') {
        this.currentBlock.content += delta
        if (delta) {
          this.buffer.push({ type: 'thinking', text: delta, streamGroupId: this.getStreamGroupId() })
        }
      }
      return false
    }

    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
      const delta = event.assistantMessageEvent.delta
      this.maybeFinalizeCurrentBlock('text')
      if (this.currentBlock?.type !== 'text') {
        const block: ContentBlock = { type: 'text', id: generateBlockId(), content: '' }
        this.blocks.push(block)
        this.currentBlock = block
      }
      if (this.currentBlock?.type === 'text') {
        this.currentBlock.content += delta
        if (delta) {
          this.buffer.push({ type: 'text', text: delta, streamGroupId: this.getStreamGroupId() })
        }
      }
      return false
    }

    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_end') {
      this.textBlockEnded()
      return false
    }

    // --- Streaming tool argument events ---

    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'toolcall_start') {
      const { contentIndex, partial } = event.assistantMessageEvent
      const toolCallContent = partial.content[contentIndex]
      // Adapters that never send text_end still close the text here.
      if (this.currentBlock?.type === 'text') this.textBlockEnded()

      if (toolCallContent && toolCallContent.type === 'toolCall') {
        const { id: toolCallId, name: toolName } = toolCallContent
        this.toolCallIndex.set(contentIndex, toolCallId)
        this.announcedToolCalls.add(toolCallId)
        this.maybeFinalizeCurrentBlock()

        const tc: MessageToolCall = { toolCallId, toolName, args: '', result: '', isError: false }
        this.blocks.push({ type: 'tool_use', id: toolCallId, toolCall: tc })
        this.buffer.push({ type: 'tool_start', toolCallId, toolName, args: '', streamGroupId: this.getStreamGroupId() })
      }
      return false
    }

    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'toolcall_delta') {
      const { contentIndex, delta } = event.assistantMessageEvent
      const toolCallId = this.toolCallIndex.get(contentIndex)
      if (toolCallId) {
        const block = this.findToolBlock(toolCallId)
        if (block?.type === 'tool_use') block.toolCall.args += delta
        this.buffer.push({ type: 'tool_args_delta', toolCallId, delta, streamGroupId: this.getStreamGroupId() })
      }
      return false
    }

    if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'toolcall_end') {
      const { contentIndex, toolCall } = event.assistantMessageEvent
      const toolCallId = this.toolCallIndex.get(contentIndex)
      if (toolCallId) {
        const block = this.findToolBlock(toolCallId)
        if (block?.type === 'tool_use') {
          const finalArgs = JSON.stringify(toolCall.arguments)
          // A provider may stream no argument text for a call without arguments (Anthropic sends
          // empty argument text), while the saved row holds "{}". Stream the final arguments so the
          // live reply and its saved row describe the same call and clients can hand off.
          if (!block.toolCall.args.trim()) {
            this.buffer.push({
              type: 'tool_args_delta',
              toolCallId,
              delta: finalArgs,
              streamGroupId: this.getStreamGroupId(),
            })
          }
          block.toolCall.args = finalArgs
        }
      }
      return false
    }

    // --- Tool execution events ---

    if (event.type === 'tool_execution_start') {
      this.maybeFinalizeCurrentBlock()

      const args = JSON.stringify(event.args)
      const block = this.findToolBlock(event.toolCallId)
      if (block?.type === 'tool_use') block.toolCall.args = args
      // Already announced via streaming — only the args needed their final form
      if (this.announcedToolCalls.has(event.toolCallId)) return false

      // Tool not announced via streaming — announce it now, with a block if its message has none
      if (!block) {
        const tc: MessageToolCall = {
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args,
          result: '',
          isError: false,
        }
        this.blocks.push({ type: 'tool_use', id: event.toolCallId, toolCall: tc })
      }
      this.buffer.push({
        type: 'tool_start',
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args,
        streamGroupId: this.getStreamGroupId(),
      })
      return false
    }

    if (event.type === 'tool_execution_update') {
      const result = typeof event.partialResult === 'string' ? event.partialResult : JSON.stringify(event.partialResult)
      const block = this.findToolBlock(event.toolCallId)
      if (block?.type === 'tool_use') block.toolCall.result = result
      this.buffer.push({
        type: 'tool_update',
        toolCallId: event.toolCallId,
        result,
        streamGroupId: this.getStreamGroupId(),
      })
      return false
    }

    if (event.type === 'tool_execution_end') {
      const block = this.findToolBlock(event.toolCallId)
      if (block?.type === 'tool_use') {
        block.toolCall.result = typeof event.result === 'string' ? event.result : JSON.stringify(event.result)
        block.toolCall.isError = event.isError
      }
      this.buffer.push({
        type: 'tool_end',
        toolCallId: event.toolCallId,
        result: block?.type === 'tool_use' ? block.toolCall.result : '',
        isError: event.isError,
        streamGroupId: this.getStreamGroupId(),
      })
      return false
    }

    if (event.type === 'auto_retry_start') {
      this.buffer.push({
        type: 'system_message',
        text: `Retrying (attempt ${event.attempt}/${event.maxAttempts}): ${event.errorMessage}`,
        transientId: AUTO_RETRY_TRANSIENT_ID,
      })
      return false
    }

    if (event.type === 'auto_retry_end') {
      if (event.success) {
        this.buffer.removeEvents(
          (bufferedEvent) =>
            bufferedEvent.type === 'system_message' && bufferedEvent.transientId === AUTO_RETRY_TRANSIENT_ID
        )
        this.buffer.push({ type: 'system_message_clear', transientId: AUTO_RETRY_TRANSIENT_ID })
      } else if (event.finalError) {
        this.lastError = event.finalError
      }
      return false
    }

    if (event.type === 'compaction_start') {
      // Flush current assistant message before showing compaction system message
      this.buffer.push({ type: 'flush_agent' })
      const reason = event.reason === 'manual' ? 'manual' : 'auto'
      this.buffer.push({ type: 'compaction_start', reason })
      this.buffer.push({ type: 'system_message', text: `Compacting context (${event.reason})...` })
      return false
    }

    if (event.type === 'compaction_end') {
      if (event.errorMessage) {
        this.buffer.push({ type: 'compaction_end', success: false, aborted: false, error: event.errorMessage })
        this.buffer.push({ type: 'system_message', text: `Compaction failed: ${event.errorMessage}` })
      } else if (event.aborted) {
        this.buffer.push({ type: 'compaction_end', success: false, aborted: true })
        this.buffer.push({ type: 'system_message', text: 'Compaction aborted' })
      } else if (event.result) {
        this.buffer.push({ type: 'compaction_end', success: true, aborted: false })
        const streamGroupId = this.getStreamGroupId()
        this.buffer.push({
          type: 'system_message',
          text: 'Context compacted — continuing...',
          transientId: streamGroupId ? `compaction:${streamGroupId}` : undefined,
        })
      }
      return false
    }

    if (event.type === 'agent_end') {
      this.maybeFinalizeCurrentBlock()
      this.settledWithAssistantError = event.messages.some(
        (message) => message.role === 'assistant' && message.stopReason === 'error'
      )

      // Save error messages if any (likely 429 rate limit errors) so they are
      // processed after the stream ends.
      const errorMessage = event.messages
        .flatMap((m) =>
          m.role === 'assistant' && m.stopReason === 'error' ? m.errorMessage || 'Unknown assistant error' : []
        )
        .join('\n')
      if (errorMessage) {
        this.lastError = errorMessage
      }

      return true
    }

    return false
  }

  /**
   * Return the collected response and metadata without resetting state.
   *
   * @returns null if there's nothing to save
   */
  snapshot(): CollectedContent | null {
    return collectedContent(this.blocks)
  }

  /**
   * Hand over the finished message's blocks and start collecting the next one.
   * Must run synchronously with the event that ends the message: anything later
   * may already include blocks of the message after it. The message's tools run
   * after this, so their events keep updating the returned blocks.
   *
   * @param toolCalls the finished message's calls; any that never streamed get a block here
   */
  takeMessage(toolCalls: Array<{ id: string; name: string; arguments: unknown }>): ContentBlock[] {
    this.maybeFinalizeCurrentBlock()
    const taken = this.blocks
    for (const { id, name, arguments: args } of toolCalls) {
      if (taken.some((block) => block.type === 'tool_use' && block.id === id)) continue
      const toolCall = { toolCallId: id, toolName: name, args: JSON.stringify(args ?? {}), result: '', isError: false }
      taken.push({ type: 'tool_use', id, toolCall })
    }
    const announced = this.announcedToolCalls
    this.reset()
    this.announcedToolCalls = announced
    this.takenBlocks = taken
    return taken
  }

  /**
   * Flush the collected response and metadata, then reset state.
   * Called when the run settles, to detect content no message was persisted for.
   *
   * @returns null if there's nothing to save
   */
  flush(): CollectedContent | null {
    this.maybeFinalizeCurrentBlock()
    const snapshot = this.snapshot()
    this.reset()
    return snapshot
  }

  /**
   * Discard the message that is streaming now, for the next turn/response.
   * Called after flush() or when compaction retries. A message already taken
   * with takeMessage() is unaffected: its tools may still be running.
   */
  reset(): void {
    this.blocks = []
    this.currentBlock = null
    this.thinkingStartedAt = null
    this.lastError = null
    this.settledWithAssistantError = false
    this.toolCallIndex = new Map()
    this.announcedToolCalls = new Set()
  }

  // --- Private helpers ---

  private findToolBlock(toolCallId: string): ContentBlock | undefined {
    const matches = (b: ContentBlock) => b.type === 'tool_use' && b.id === toolCallId
    return this.blocks.find(matches) ?? this.takenBlocks.find(matches)
  }

  /**
   * Finalize the current thinking block by calculating duration.
   * Emits a thinking_end event so clients catching up get accurate timing.
   */
  private finalizeThinkingBlock(): void {
    if (this.currentBlock?.type === 'thinking' && this.thinkingStartedAt) {
      const durationMs = Date.now() - this.thinkingStartedAt
      this.currentBlock.durationMs = durationMs
      this.thinkingStartedAt = null
      this.buffer.push({ type: 'thinking_end', durationMs, streamGroupId: this.getStreamGroupId() })
    }
    this.currentBlock = null
  }

  /**
   * Finalize the current block.
   * Pass `except` to skip finalization when the block matches (e.g. text continuing).
   */
  private maybeFinalizeCurrentBlock(except?: string): void {
    if (this.currentBlock?.type === except) return
    if (this.currentBlock?.type === 'thinking') {
      this.finalizeThinkingBlock()
    } else {
      this.currentBlock = null
    }
  }

  private textBlockEnded(): void {
    const text = responseText(this.blocks)
    if (/\S/.test(text)) this.onTextBlockEnd?.(text)
  }
}
