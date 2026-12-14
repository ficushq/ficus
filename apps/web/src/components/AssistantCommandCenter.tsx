import { workStreamCurrentAgentIds } from '@ficus/shared'
import { workStreamRef } from '@ficus/shared'
import { workStreamTitle } from '@ficus/shared'
import { useEffect, useMemo, useRef, useState } from 'react'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router'
import clsx from 'clsx'
import { assistantQueries, integrationQueries, queries } from '../queryOptions'
import { queryKeys } from '../queryKeys'
import { usePermissions } from '../hooks/usePermissions'
import { useAssistantActivity } from '../hooks/useAssistantActivity'
import { CLOSE_ASSISTANT_STATE } from '../hooks/useKeepAssistantAcrossPages'
import { useSquadSlugs } from '../hooks/useSquadSlugs'
import { formatAssistantUpdateTime, summarizeAssistantTasks } from '../lib/assistantActivityPresentation'
import { AgentActivityDot } from './AgentActivityDot'
import { Badge } from './Badge'
import { SegmentedControl } from './SegmentedControl'
import { LoadingSurface, SkeletonBlock, SkeletonLine } from './loading/Skeleton'
import { WorkStreamStatusBadges } from './WorkStreamStatusBadges'
import { WorkStreamStatusMarker } from './WorkStreamStatusMarker'
import {
  ASSISTANT_HISTORY,
  commandCenterSearch,
  consultantConversations,
  recentlyCompletedWork,
  type AssistantConversationDestination,
  type CommandDestination,
  type CommandResult,
} from '../lib/commandCenterSearch'
import { agentTypeDisplayName, getAgentLabel, getAgentTitle, getConversationTitle } from '../lib/agentDisplay'
import { ALL_SECTIONS, isSectionAllowed } from './settings/settingsSections'
import { AgentChat } from './AgentChat'
import { ActionItem } from './ActionItem'
import { MarkdownContent } from './MarkdownContent'
import { OpenFullConversationLink } from './OpenFullConversationLink'
import { FloatingChatButton } from './FloatingChatButton'
import { useFloatingWindows } from './floatingWindowsContext'
import { agentChatTarget } from '../lib/agentChatLinks'
import { SparklesIcon, ChevronRightIcon } from './icons'
import type { Agent, PendingAction, Squad, WorkStream, WorkStreamActionData } from '@ficus/shared'
import { useAdjustOnChange } from '../hooks/useAdjustOnChange'
import { useAgentTypeNames } from '../hooks/useAgentTypeNames'
import { useDebouncedValue } from '../hooks/useDebouncedValue'
import type { DoneWorkStreamsPage } from '../api/squads'

const suggestions = ['What needs my attention?', 'Summarize progress across my squads', 'Help me set up a new project']
type CompletedPreferences = { expanded: boolean; days: 7 | 30 }
const defaultCompletedPreferences: CompletedPreferences = { expanded: false, days: 7 }
/** How long typing pauses before the server is asked for older matching work. */
const WORK_SEARCH_DEBOUNCE_MS = 250
const HOUR_MS = 3_600_000

/** Open work followed by the latest finished work, each stream once, as one list query's state. */
function useMergedWorkStreams(
  open: { data?: WorkStream[]; isLoading: boolean; isError: boolean },
  done: { data?: DoneWorkStreamsPage; isLoading: boolean; isError: boolean }
) {
  const data = useMemo(() => {
    const finished = done.data?.items ?? []
    const finishedIds = new Set(finished.map((w) => w.id))
    return [...(open.data ?? []).filter((w) => !finishedIds.has(w.id)), ...finished]
  }, [open.data, done.data])
  return { data, isLoading: open.isLoading || done.isLoading, isError: open.isError || done.isError }
}

/**
 * The start of a completed-work period, rounded down to the hour so the query key holds still while
 * the preview stays open; the rows are then narrowed to the exact rolling period.
 */
function completedPeriodStart(days: 7 | 30, now = Date.now()) {
  return new Date(Math.floor(now / HOUR_MS) * HOUR_MS - days * 86_400_000).toISOString()
}
type ChatDestination = Extract<CommandDestination, { kind: 'chat' }>

export function AssistantCommandCenter({
  active,
  panelOpen = active,
  currentAssistantId,
  canOpenAssistant = true,
  query: externalQuery,
  onQueryChange,
  onChatCreated,
  stack,
  onPush,
  onBack,
  backLabel,
  onAsk,
  canAsk,
  canSendChat = canAsk,
  onNavigate,
  dependencies,
}: {
  active: boolean
  panelOpen?: boolean
  currentAssistantId?: string
  canOpenAssistant?: boolean
  query?: string
  onChatCreated?: (draftId: string, agentId: string) => void
  onQueryChange?: (query: string) => void
  stack: CommandDestination[]
  onPush: (destination: CommandDestination | AssistantConversationDestination) => void
  backLabel?: string
  onBack: () => void
  onAsk: (text: string) => void
  canAsk: boolean
  canSendChat?: boolean
  onNavigate: () => void
  dependencies?: { ChatComponent?: typeof AgentChat }
}) {
  const [localQuery, setLocalQuery] = useState(externalQuery ?? '')
  // Update the controlled input synchronously; router transitions are deferred
  // and otherwise restore the old value after each keystroke, moving the caret.
  useAdjustOnChange([externalQuery], () => {
    if (externalQuery !== undefined) setLocalQuery(externalQuery)
  })
  const [rootSelected, setRootSelected] = useState(0)
  const [historyQuery, setHistoryQuery] = useState('')
  const [historySelected, setHistorySelected] = useState(0)
  const [historyOffset, setHistoryOffset] = useState(0)
  useAdjustOnChange([panelOpen], () => {
    if (!panelOpen) setRootSelected(0)
  })
  const [squadSelections, setSquadSelections] = useState<Record<string, number>>({})
  const [createdChats, setCreatedChats] = useState<Record<string, string>>({})
  const { slugFor } = useSquadSlugs()
  const [openedChats, setOpenedChats] = useState<ChatDestination[]>([])
  const [squadDrafts, setSquadDrafts] = useState<Record<string, string>>({})
  const [completedPreferences, setCompletedPreferences] = useState<Record<string, CompletedPreferences>>({})
  const entry = stack.at(-1)
  const squadScope = entry?.kind === 'squad' ? entry.id : undefined
  const browsingHistory = entry?.kind === 'recent'
  const root = !entry
  useAdjustOnChange([root], () => {
    if (root) {
      setHistoryQuery('')
      setHistoryOffset(0)
      setHistorySelected(0)
    }
  })
  const searchable = root || browsingHistory || Boolean(squadScope)
  const query = browsingHistory ? historyQuery : squadScope ? (squadDrafts[squadScope] ?? '') : localQuery
  const setQuery = browsingHistory
    ? (value: string) => {
        setHistoryQuery(value)
        setHistoryOffset(0)
      }
    : squadScope
      ? (value: string) => setSquadDrafts((current) => ({ ...current, [squadScope]: value }))
      : (value: string) => {
          setLocalQuery(value)
          onQueryChange?.(value)
        }
  const selected = browsingHistory ? historySelected : squadScope ? (squadSelections[squadScope] ?? 0) : rootSelected
  const setSelected = browsingHistory
    ? setHistorySelected
    : squadScope
      ? (value: number) => setSquadSelections((current) => ({ ...current, [squadScope]: value }))
      : setRootSelected
  const viewRef = useRef<HTMLDivElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const resultsRef = useRef<HTMLDivElement>(null)
  const navigate = useNavigate()
  const floating = useFloatingWindows()
  const { can, isLoading, isError } = usePermissions()
  const enabled = active && !isLoading && !isError
  const squads = useQuery({ ...queries.squads.list(), enabled })
  // Open work, the latest finished work, and server search hits for anything older: never the
  // unfiltered list, which is every stream ever and refetched on every work stream event.
  const openStreams = useQuery({ ...queries.squads.activeWorkStreams(), enabled })
  const recentDone = useQuery({ ...queries.squads.recentDoneWorkStreams(squadScope), enabled })
  const streams = useMergedWorkStreams(openStreams, recentDone)
  const consultants = useQuery({ ...queries.agents.list({ agentTypeId: 'consultant' }), enabled })
  const actions = useQuery({ ...queries.actions.pending(), enabled })
  const catalog = useQuery({ ...integrationQueries.catalog(), enabled })
  const updates = useQuery({ ...queries.updates.settings(), enabled: enabled && can('updates:read') })
  const integrationAllowed =
    catalog.data?.integrations?.some((entry) => can(`integrations:read:${entry.key}`) || can('integrations:read')) ??
    false
  const allowedSettings = new Set(
    ALL_SECTIONS.filter(
      (section) =>
        isSectionAllowed(section.id, can, isLoading || isError, integrationAllowed) &&
        !(section.id === 'updates' && updates.data?.managed === true)
    ).map((section) => section.id)
  )
  const client = useQueryClient()
  useEffect(() => {
    if (entry?.kind === 'squad') void client.invalidateQueries({ queryKey: queryKeys.agents.listPrefix() })
  }, [client, entry?.kind, entry?.id])
  const searchText = useDebouncedValue(query.trim(), WORK_SEARCH_DEBOUNCE_MS)
  const olderWork = useQuery({
    ...queries.squads.workStreamSearch(searchText, squadScope),
    enabled: enabled && (root || Boolean(squadScope)) && searchText.length > 0,
    // Keep the last hits while the next query loads, so older-work rows do not blink out as you type.
    placeholderData: keepPreviousData,
  })
  const data = {
    squads: squads.data ?? [],
    streams: streams.data,
    olderWork: query.trim() && olderWork.data ? olderWork.data.results : undefined,
    consultants: consultants.data ?? [],
    actions: actions.data ?? [],
    allowedSettings,
  }
  const activity = useAssistantActivity({ enabled: enabled && (root || browsingHistory) })
  const canBrowseHistory = can('chat:send')
  const trimmedQuery = query.trim()
  const awaitingSearch = Boolean(trimmedQuery) && trimmedQuery !== searchText
  const saved = useQuery({
    ...assistantQueries.list(trimmedQuery, browsingHistory ? historyOffset : 0),
    enabled: enabled && (root || browsingHistory) && canBrowseHistory && !awaitingSearch && trimmedQuery.length <= 120,
  })
  const savedRows = canBrowseHistory && !awaitingSearch ? (saved.data?.conversations ?? []) : []
  const activityById = new Map((activity.activity?.conversations ?? []).map((row) => [row.id, row]))
  const assistantChatRow = (
    chat: { id: string; title: string; updatedAt: string },
    showUpdateCount = false
  ): CommandResult => {
    const row = activityById.get(chat.id)
    return {
      id: `assistant:${chat.id}`,
      kind: 'Conversation',
      label: chat.title,
      detail: [
        'Assistant chat',
        showUpdateCount && row?.unreadUpdates
          ? `${row.unreadUpdates} new update${row.unreadUpdates === 1 ? '' : 's'}`
          : undefined,
        row?.latestUpdate?.preview,
      ]
        .filter(Boolean)
        .join(' · '),
      summary: row ? summarizeAssistantTasks(row) || undefined : undefined,
      unread: row?.unreadUpdates,
      timestamp: chat.updatedAt,
      destination: { kind: 'assistant', id: chat.id, label: chat.title },
    }
  }
  const typeNames = useAgentTypeNames()
  const baseResults = browsingHistory
    ? []
    : commandCenterSearch(query, {
        ...data,
        squadId: squadScope,
        typeNames,
        assistantChats: trimmedQuery && canOpenAssistant ? savedRows.map((chat) => assistantChatRow(chat)) : [],
      }).filter((result) => !squadScope || result.kind === 'Conversation' || result.kind === 'Work stream')
  const results: CommandResult[] = browsingHistory
    ? canOpenAssistant
      ? savedRows.map((chat) => assistantChatRow(chat))
      : []
    : root && !trimmedQuery && canBrowseHistory && canOpenAssistant
      ? [
          {
            id: 'assistant-history',
            kind: 'Conversation',
            label: ASSISTANT_HISTORY.label,
            detail: savedRows[0]?.title ?? '',
            destination: ASSISTANT_HISTORY,
          },
          ...baseResults.filter((row) => row.kind === 'Needs you'),
          ...(activity.activity?.conversations ?? [])
            .filter((row) => row.unreadUpdates > 0)
            .slice(0, 5)
            .map((row) => ({
              ...assistantChatRow(row, true),
              timestamp: row.latestUpdate?.createdAt ?? row.updatedAt,
            })),
          ...baseResults.filter((row) => row.kind !== 'Needs you'),
        ]
      : baseResults
  const visible = results.slice(0, 40)
  const index = visible.length ? Math.min(selected, visible.length - 1) : -1
  const askSelected = !browsingHistory && index < 0 && Boolean(trimmedQuery) && canAsk
  const currentAgentId = entry?.kind === 'chat' ? (entry.agentId ?? createdChats[entry.id]) : undefined
  const knownAgent = data.consultants.find((agent) => agent.id === currentAgentId)
  const agentDetail = useQuery({
    ...queries.agents.detail(currentAgentId ?? ''),
    enabled: enabled && Boolean(currentAgentId),
  })
  const currentAgent = agentDetail.data ?? knownAgent
  const label =
    entry?.kind === 'squad'
      ? data.squads.find((s) => s.id === entry.id)?.name
      : entry?.kind === 'work'
        ? data.streams.find((w) => w.id === entry.id || workStreamRef(w) === entry.id)?.title
        : entry?.kind === 'chat' && currentAgent
          ? getAgentTitle(currentAgent, typeNames)
          : undefined
  const destination = entry && label ? { ...entry, label } : entry
  const destinationSquad =
    destination?.kind === 'chat' && destination.squadId
      ? data.squads.find((squad) => squad.id === destination.squadId)
      : undefined
  const push = (next: CommandDestination | AssistantConversationDestination) => {
    // An agent that already floats comes forward in its window instead of opening here.
    if (next.kind === 'chat' && next.agentId && floating?.focusIfFloating(next.agentId)) return
    if ((next.kind === 'assistant' || next.kind === 'recent') && !canOpenAssistant) return
    if (next.kind === 'recent') {
      setHistoryQuery('')
      setHistoryOffset(0)
      setHistorySelected(0)
    }
    if (next.kind === 'chat')
      setOpenedChats((current) => (current.some((chat) => chat.id === next.id) ? current : [...current, next]))
    onPush(next)
  }
  // A direct conversation link can enter through the parent rather than a result click.
  useAdjustOnChange(
    [entry],
    () => {
      if (entry?.kind === 'chat')
        setOpenedChats((current) => (current.some((chat) => chat.id === entry.id) ? current : [...current, entry]))
    },
    { onMount: true }
  )
  useEffect(() => {
    if (!active) return
    if (searchable) searchInput.current?.focus()
    else if (entry.kind !== 'chat') viewRef.current?.querySelector<HTMLElement>('[data-command-preview]')?.focus()
  }, [active, entry, searchable])
  useEffect(() => {
    if (active && searchable)
      resultsRef.current?.querySelector(`[data-result-index="${index}"]`)?.scrollIntoView?.({ block: 'nearest' })
  }, [index, active, entry, searchable])
  /** The app page a result stands for, for Shift+Enter: the squad itself, a stream on its Work tab, a chat in its squad. */
  const pagePath = (result: CommandResult | undefined): string | undefined => {
    const target = result?.destination
    if (!target) return result?.path
    if (target.kind === 'squad') return `/squads/${slugFor(target.id)}`
    if (target.kind === 'work') return `/squads/${slugFor(target.squadId)}/work?ws=${encodeURIComponent(target.id)}`
    if (target.kind === 'chat' && target.squadId && target.agentId)
      return `/squads/${slugFor(target.squadId)}/agents?agent=${encodeURIComponent(target.agentId)}`
    return undefined
  }
  /** Leave the Assistant for a page: it closes rather than following along. */
  const openPage = (path: string) => {
    onNavigate()
    navigate(path, { state: CLOSE_ASSISTANT_STATE })
  }
  const choose = (result: CommandResult) => {
    if (result.destination) push(result.destination)
    else if (result.path) openPage(result.path)
  }
  const selectedPage = pagePath(visible[index])
  const start = (targetId: string, text?: string) =>
    push({
      kind: 'chat',
      id: crypto.randomUUID(),
      squadId: targetId,
      label: text || 'New conversation',
      initialText: text,
    })
  const resultQueries = browsingHistory
    ? [saved]
    : [squads, openStreams, recentDone, consultants, actions, ...(root && canBrowseHistory ? [saved] : [])]
  const loading = resultQueries.some((q) => q.isLoading) || (browsingHistory && awaitingSearch)
  const partialError = resultQueries.some((q) => q.isError)
  const changeHistoryPage = (offset: number) => {
    setHistorySelected(0)
    setHistoryOffset(offset)
    searchInput.current?.focus()
  }
  return (
    <div
      ref={viewRef}
      className="flex min-h-0 flex-1 flex-col"
      inert={!active}
      style={{ display: active ? 'flex' : 'none' }}
      onKeyDown={(event) => {
        if (
          !destination ||
          destination.kind === 'chat' ||
          !['ArrowDown', 'ArrowUp'].includes(event.key) ||
          (event.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')
        )
          return
        const buttons = [
          ...(viewRef.current?.querySelectorAll<HTMLButtonElement>('[data-command-preview] button:not(:disabled)') ??
            []),
        ].filter((button) => !button.closest('[hidden]'))
        if (!buttons.length) return
        event.preventDefault()
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement)
        if (squadScope && current === 0 && event.key === 'ArrowUp') {
          setSelected(-1)
          searchInput.current?.focus()
          return
        }
        const next = Math.max(0, Math.min(buttons.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)))
        buttons[next]?.focus()
      }}
    >
      <form
        style={{ display: searchable ? undefined : 'none' }}
        className="shrink-0 flex items-center gap-2 px-4 pt-3 pb-2"
        onSubmit={(event) => {
          event.preventDefault()
          if ((!squadScope || query.trim()) && visible[index]) choose(visible[index])
          else if (!browsingHistory && query.trim() && canAsk) {
            if (squadScope) start(squadScope, query.trim())
            else onAsk(query.trim())
          }
        }}
      >
        <input
          ref={searchInput}
          role="combobox"
          aria-label={
            browsingHistory
              ? 'Search Assistant conversations'
              : squadScope
                ? `Search ${destination?.label} or start a conversation`
                : 'Search Ficus or ask anything'
          }
          aria-expanded={!squadScope || Boolean(query.trim())}
          aria-controls="command-center-results"
          aria-activedescendant={
            (!squadScope || query.trim()) && visible[index] ? `command-result-${index}` : undefined
          }
          aria-autocomplete="list"
          placeholder={
            squadScope
              ? `Search ${destination?.label} or start a conversation…`
              : browsingHistory
                ? 'Search conversations…'
                : 'Find work, pick up a conversation, or ask anything…'
          }
          value={query}
          maxLength={browsingHistory ? 120 : undefined}
          onChange={(event) => {
            setQuery(event.target.value)
            setSelected(0)
          }}
          onKeyDown={(event) => {
            // Shift+Enter or ⌘/Ctrl+Enter: go to the result's own page (the squad, not its nested Assistant view).
            if (event.key === 'Enter' && (event.shiftKey || event.metaKey || event.ctrlKey) && selectedPage) {
              event.preventDefault()
              openPage(selectedPage)
              return
            }
            if (squadScope && !query.trim() && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
              event.preventDefault()
              const rows = viewRef.current?.querySelectorAll<HTMLButtonElement>(
                '[data-command-preview] button:not(:disabled)'
              )
              if (event.key === 'ArrowDown') rows?.[0]?.focus()
              return
            }
            if (['ArrowDown', 'ArrowUp'].includes(event.key) && visible.length) {
              event.preventDefault()
              setSelected(
                Math.max(
                  browsingHistory ? 0 : -1,
                  Math.min(visible.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1))
                )
              )
            }
          }}
          className="ficus-field ficus-assistant-search h-12 flex-1 min-w-0 rounded-xl px-3 py-2 text-base"
        />
        {!browsingHistory && (
          <button
            type="button"
            aria-label={squadScope ? 'Start conversation in squad' : 'Ask Assistant'}
            title={squadScope ? `Start conversation in ${destination?.label}` : 'Ask Assistant'}
            disabled={!canAsk || !query.trim()}
            onClick={() => (squadScope ? start(squadScope, query.trim()) : onAsk(query.trim()))}
            data-enter-target={askSelected || undefined}
            onFocus={() => setSelected(-1)}
            className={clsx(
              'ficus-button ficus-button-ghost flex h-12 w-12 shrink-0 items-center justify-center rounded-xl text-accent-light hover:text-accent-light hover:bg-selection disabled:opacity-40',
              askSelected && 'bg-selection hover:bg-selection'
            )}
          >
            <SparklesIcon className="w-5 h-5" />
          </button>
        )}
      </form>
      {!destination && !query.trim() && (
        <div
          role="group"
          aria-label="Quick chats"
          className="flex shrink-0 items-center gap-2 overflow-x-auto px-4 pb-3"
        >
          {suggestions.map((text) => (
            <button
              key={text}
              disabled={!canAsk}
              onClick={() => onAsk(text)}
              className="ficus-button ficus-button-secondary flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-2 text-xs hover:bg-selection hover:text-accent-light disabled:opacity-40"
            >
              <SparklesIcon className="h-3.5 w-3.5 shrink-0" />
              {text}
            </button>
          ))}
        </div>
      )}
      {destination && (
        <div className="flex shrink-0 min-w-0 items-center gap-2 px-4 py-2 text-xs border-b border-th-border">
          <button
            onClick={onBack}
            className="ficus-button ficus-button-ghost -ml-2 flex shrink-0 items-center gap-1 rounded px-2 py-1.5 text-muted"
            aria-label={backLabel ?? (stack.length > 1 ? 'Back to preview' : 'Back to search')}
          >
            <ChevronRightIcon className="w-3.5 h-3.5 rotate-180" />
            {backLabel ?? (stack.length > 1 ? 'Back' : 'Search')}
          </button>
          <span className="text-muted">/</span>
          <span className="truncate font-medium" title={destination.label}>
            {destination.label}
          </span>
          {destination.kind === 'chat' && destination.readOnly && (
            <span className="text-muted shrink-0">Read only</span>
          )}
          {destination.kind === 'chat' && destination.squadId && (
            <>
              {/* The chat's squad, linking to its Home in the main app (the assistant stays open). */}
              <span className="ml-auto flex min-w-0 max-w-[25%]">
                {destinationSquad && (
                  <Link
                    to={`/squads/${slugFor(destinationSquad.id)}`}
                    className="ficus-button ficus-button-link truncate"
                    title={`Open ${destinationSquad.name}`}
                  >
                    {destinationSquad.name}
                  </Link>
                )}
              </span>
              {currentAgentId && (
                <OpenFullConversationLink squadSlug={slugFor(destination.squadId)} agentId={currentAgentId} />
              )}
            </>
          )}
        </div>
      )}
      <div
        style={{ display: root || browsingHistory || (squadScope && query.trim()) ? undefined : 'none' }}
        className="flex min-h-0 flex-1 flex-col"
      >
        <div ref={resultsRef} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          <div id="command-center-results" role="listbox" aria-label="Search results">
            {visible.map((result, i) => {
              const currentChat =
                result.destination?.kind === 'assistant' && result.destination.id === currentAssistantId
              return (
                <button
                  key={result.id}
                  id={`command-result-${i}`}
                  data-result-index={i}
                  {...agentChatTarget(result.destination?.kind === 'chat' ? result.destination.agentId : undefined)}
                  role="option"
                  aria-selected={i === index}
                  aria-current={currentChat || undefined}
                  onClick={() => {
                    setSelected(i)
                    choose(result)
                  }}
                  className={clsx(
                    'ficus-button ficus-button-ghost flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-selection',
                    i === index && 'bg-selection'
                  )}
                >
                  {result.work ? (
                    <CommandWorkRow work={result.work} title={result.label} context={result.detail} />
                  ) : (
                    <>
                      {result.status && result.status !== 'idle' && (
                        <AgentActivityDot status={result.status} className="shrink-0" />
                      )}
                      {Boolean(result.unread) && (
                        <span
                          aria-label={`${result.unread} unread update${result.unread === 1 ? '' : 's'}`}
                          className="inline-block h-2 w-2 shrink-0 rounded-full bg-badge"
                        />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium">{result.label}</span>
                        <span className="flex items-center gap-2 text-xs text-muted mt-0.5">
                          <span className="truncate">{result.detail}</span>
                          {result.agentTypeId && <CommandAgentType typeId={result.agentTypeId} />}
                          {result.summary && <span className="shrink-0 truncate max-w-[40%]">{result.summary}</span>}
                        </span>
                      </span>
                      {currentChat && <span className="shrink-0 text-[11px] text-muted">Current chat</span>}
                      {result.timestamp ? (
                        <time dateTime={result.timestamp} className="shrink-0 text-[11px] text-muted">
                          {formatAssistantUpdateTime(result.timestamp)}
                        </time>
                      ) : (
                        <span className="shrink-0 text-[11px] text-muted">{result.kind}</span>
                      )}
                    </>
                  )}
                  <ChevronRightIcon className="h-3.5 w-3.5 shrink-0 text-muted" />
                </button>
              )
            })}
          </div>
          {loading && (
            <CommandRowsSkeleton
              label={browsingHistory ? 'Loading Assistant conversations' : 'Finding your work and conversations'}
            />
          )}
          {!loading && !partialError && !visible.length && (
            <p className="px-3 py-3 text-sm text-muted">
              {browsingHistory
                ? trimmedQuery
                  ? 'No matching Assistant conversations.'
                  : 'No saved Assistant conversations yet.'
                : squadScope
                  ? 'No matches. Press Enter to start a conversation in this squad.'
                  : 'No matches. Ask Assistant to start something.'}
            </p>
          )}
          {partialError && (
            <p role="status" className="px-3 py-2 text-xs text-muted">
              Some results could not be loaded.{' '}
              <button
                className="text-accent-light"
                onClick={() => {
                  for (const q of resultQueries) if (q.isError) void q.refetch()
                }}
              >
                Retry
              </button>
            </p>
          )}
          {browsingHistory && (historyOffset > 0 || saved.data?.hasMore) && (
            <div className="flex gap-2 px-3 py-2 text-xs text-muted">
              {historyOffset > 0 && (
                <button
                  type="button"
                  className="ficus-button ficus-button-ghost"
                  onClick={() => changeHistoryPage(Math.max(0, historyOffset - 30))}
                >
                  Previous chats
                </button>
              )}
              {saved.data?.hasMore && (
                <button
                  type="button"
                  className="ficus-button ficus-button-ghost"
                  onClick={() => changeHistoryPage(historyOffset + 30)}
                >
                  More chats
                </button>
              )}
            </div>
          )}
          {results.length > visible.length && (
            <p className="px-3 py-2 text-xs text-muted">Showing 40 matches. Keep typing to narrow your search.</p>
          )}
        </div>
      </div>
      {destination?.kind === 'squad' && !query.trim() && (
        <SquadPreview
          key={destination.id}
          id={destination.id}
          data={data}
          completed={completedPreferences[destination.id] ?? defaultCompletedPreferences}
          onCompletedChange={(preferences) =>
            setCompletedPreferences((current) => ({ ...current, [destination.id]: preferences }))
          }
          chatsLoading={consultants.isLoading}
          workLoading={openStreams.isLoading}
          loadFailed={consultants.isError || openStreams.isError}
          onPush={push}
        />
      )}
      {destination?.kind === 'work' && (
        <WorkPreview key={destination.id} id={destination.id} squadId={destination.squadId} onPush={push} />
      )}
      {destination?.kind === 'action' && (
        <div data-command-preview tabIndex={-1} className="p-4 min-h-0 overflow-y-auto focus:outline-hidden">
          {actions.isLoading ? (
            <CommandRowsSkeleton label="Loading attention item" />
          ) : data.actions.find((a) => a.id === destination.id) ? (
            <CommandActionPreview action={data.actions.find((a) => a.id === destination.id)!} onPush={push} />
          ) : (
            <p className="py-6 text-sm text-muted">This item no longer needs your attention.</p>
          )}
        </div>
      )}
      {openedChats.map((chat) => (
        <div
          key={chat.id}
          inert={!(active && destination?.kind === 'chat' && destination.id === chat.id)}
          style={{ display: destination?.kind === 'chat' && destination.id === chat.id ? 'flex' : 'none' }}
          className="min-h-0 flex-1 flex flex-col"
        >
          <InlineCommandChat
            ChatComponent={dependencies?.ChatComponent}
            agentId={chat.agentId ?? createdChats[chat.id]}
            // Popped out into a floating window: the assistant steps back, so it never shows in both places.
            onPoppedOut={() => {
              if (destination?.kind === 'chat' && destination.id === chat.id) onBack()
            }}
            chat={
              destination?.kind === 'chat' && destination.id === chat.id
                ? { ...chat, readOnly: destination.readOnly }
                : chat
            }
            onCreated={(id) => {
              if (chat.squadId) {
                setSquadDrafts((current) => ({ ...current, [chat.squadId!]: '' }))
                setSquadSelections((current) => ({ ...current, [chat.squadId!]: -1 }))
              }
              setCreatedChats((current) => ({ ...current, [chat.id]: id }))
              onChatCreated?.(chat.id, id)
            }}
            active={active && destination?.id === chat.id}
            canSend={canSendChat}
          />
        </div>
      ))}
      {destination?.kind !== 'chat' && (
        <footer className="mt-auto shrink-0 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-th-border px-4 py-2 text-[11px] text-muted">
          <span>
            {browsingHistory
              ? visible[index]
                ? 'Enter to open'
                : 'Search saved conversations'
              : destination && (!squadScope || !query.trim())
                ? 'Enter to open'
                : visible[index]
                  ? 'Enter to open'
                  : squadScope
                    ? 'Enter to start'
                    : 'Enter to ask'}
            {selectedPage && visible[index]?.destination && ' · Shift/⌘+Enter for its page'}
            {' · ↑ ↓ select · Esc back'}
          </span>
        </footer>
      )}
    </div>
  )
}

function CommandActionPreview({
  action,
  onPush,
}: {
  action: PendingAction
  onPush: (destination: CommandDestination) => void
}) {
  const work =
    action.type === 'workstream-review' || action.type === 'workstream-blocked' || action.type === 'workstream-delivery'
      ? (action.data as Pick<WorkStreamActionData, 'workStreamId' | 'squadId' | 'workStreamTitle'>)
      : null
  return (
    <>
      <ActionItem action={action} embedded />
      {work && (
        <section className="border-t border-th-border pt-3">
          <PreviewRow
            title={work.workStreamTitle}
            detail="Work stream"
            onClick={() =>
              onPush({ kind: 'work', id: work.workStreamId, squadId: work.squadId, label: work.workStreamTitle })
            }
          />
        </section>
      )}
    </>
  )
}

function SquadPreview({
  id,
  data,
  onPush,
  completed,
  onCompletedChange,
  chatsLoading,
  workLoading,
  loadFailed,
}: {
  id: string
  data: { squads: Squad[]; consultants: Agent[]; streams: WorkStream[] }
  onPush: (d: CommandDestination) => void
  completed: CompletedPreferences
  onCompletedChange: (preferences: CompletedPreferences) => void
  chatsLoading: boolean
  workLoading: boolean
  loadFailed: boolean
}) {
  const typeNames = useAgentTypeNames()
  // Its own bounded read: a 30-day period can hold more completions than the search lists load.
  const completedQuery = useQuery(queries.squads.completedWorkStreamsSince(id, completedPeriodStart(completed.days)))
  const completedWork = recentlyCompletedWork(completedQuery.data?.items ?? [], id, completed.days)
  const completedCount = completedQuery.data?.hasMore ? completedQuery.data.totalCount : completedWork.length
  const completedLoading = completedQuery.isLoading
  const completedFailed = completedQuery.isError
  const squad = data.squads.find((s) => s.id === id)
  const chats = consultantConversations(data.consultants)
    .filter((a) => a.squadId === id)
    .slice(0, 8)
  const work = data.streams.filter((w) => w.squadId === id && ['active', 'queued'].includes(w.status))
  return (
    <div data-command-preview tabIndex={-1} className="min-h-0 overflow-y-auto p-4 space-y-5 focus:outline-hidden">
      <p className="text-sm text-muted">{squad?.purpose}</p>
      {squad?.managerAgentId && (
        <PreviewRow
          title="Manager"
          detail="Squad coordinator"
          agentId={squad.managerAgentId}
          onClick={() =>
            onPush({
              kind: 'chat',
              id: squad.managerAgentId!,
              agentId: squad.managerAgentId!,
              squadId: id,
              label: 'Manager',
            })
          }
        />
      )}
      <section>
        <h3 className="text-xs text-muted mb-2">Active work</h3>
        {work.map((w) => (
          <WorkPreviewRow
            key={w.id}
            work={w}
            onClick={() => onPush({ kind: 'work', id: workStreamRef(w), squadId: id, label: workStreamTitle(w) })}
          />
        ))}
        {!work.length &&
          (workLoading ? (
            <CommandRowsSkeleton label="Loading work" />
          ) : (
            <p role="status" className="text-sm text-muted py-2">
              {loadFailed ? 'Work could not be loaded. Return to search to retry.' : 'No active work streams.'}
            </p>
          ))}
      </section>
      <section>
        <h3 className="text-xs text-muted mb-2">Recent conversations</h3>
        {chats.map((a) => (
          <PreviewRow
            key={a.id}
            title={getConversationTitle(a, typeNames)}
            status={a.status}
            agentId={a.id}
            detail={
              <span className="inline-flex items-center gap-2">
                <CommandAgentType typeId={a.agentTypeId} />
                {new Date(a.lastHumanMessageAt ?? a.createdAt).toLocaleDateString()}
              </span>
            }
            onClick={() =>
              onPush({ kind: 'chat', id: a.id, agentId: a.id, squadId: id, label: getConversationTitle(a, typeNames) })
            }
          />
        ))}
        {!chats.length &&
          (chatsLoading ? (
            <CommandRowsSkeleton label="Loading conversations" />
          ) : (
            <p role="status" className="text-sm text-muted py-2">
              {loadFailed
                ? 'Conversations could not be loaded. Return to search to retry.'
                : 'No recent conversations.'}
            </p>
          ))}
      </section>
      <section>
        <button
          type="button"
          aria-expanded={completed.expanded}
          aria-controls="command-completed-work"
          onClick={() => onCompletedChange({ ...completed, expanded: !completed.expanded })}
          className="flex items-center gap-2 py-2 text-sm text-muted hover:text-primary"
        >
          <ChevronRightIcon className={clsx('h-4 w-4 transition-transform', completed.expanded && 'rotate-90')} />
          Recently completed
          {!completedLoading && !completedFailed && <span className="text-xs">{completedCount}</span>}
        </button>
        {completed.expanded && (
          <div id="command-completed-work" className="space-y-2">
            <SegmentedControl
              size="compact"
              ariaLabel="Completed work period"
              value={String(completed.days) as '7' | '30'}
              onChange={(days) => onCompletedChange({ ...completed, days: days === '30' ? 30 : 7 })}
              options={[
                { value: '7', label: '7 days' },
                { value: '30', label: '30 days' },
              ]}
            />
            {completedWork.map((work) => (
              <WorkPreviewRow
                key={work.id}
                work={work}
                context={new Date(work.completedAt ?? work.updatedAt ?? work.createdAt).toLocaleDateString(undefined, {
                  month: 'short',
                  day: 'numeric',
                })}
                onClick={() =>
                  onPush({ kind: 'work', id: workStreamRef(work), squadId: id, label: workStreamTitle(work) })
                }
              />
            ))}
            {completedLoading ? (
              <CommandRowsSkeleton label="Loading completed work" />
            ) : completedFailed ? (
              <p role="status" className="py-2 text-sm text-muted">
                Completed work could not be loaded.{' '}
                <button type="button" className="text-accent-light" onClick={() => void completedQuery.refetch()}>
                  Retry
                </button>
              </p>
            ) : (
              !completedWork.length && (
                <p role="status" className="py-2 text-sm text-muted">
                  No work streams completed in the last {completed.days} days.
                </p>
              )
            )}
          </div>
        )}
      </section>
    </div>
  )
}

function PreviewRow({
  title,
  detail,
  status,
  agentId,
  onClick,
}: {
  title: string
  detail: React.ReactNode
  status?: Agent['status']
  /** The agent whose chat this row opens: Shift- or Alt/Option-click opens it in a floating window. */
  agentId?: string
  onClick: () => void
}) {
  return (
    <button
      {...agentChatTarget(agentId)}
      onClick={onClick}
      className="ficus-button ficus-button-ghost flex w-full items-center gap-2 px-3 py-2.5 text-left rounded-xl hover:bg-selection focus:bg-selection"
    >
      {status && status !== 'idle' && <AgentActivityDot status={status} className="shrink-0" />}
      <span className="flex-1 min-w-0">
        <span className="block text-sm truncate">{title}</span>
        <span className="block text-xs text-muted mt-0.5">{detail}</span>
      </span>
      <ChevronRightIcon className="w-4 h-4 text-muted shrink-0" />
    </button>
  )
}

/** A work stream in a squad's Assistant view: the shared work stream row, as a button. */
function WorkPreviewRow({ work, context, onClick }: { work: WorkStream; context?: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="ficus-button ficus-button-ghost flex w-full items-center gap-2 px-3 py-2.5 text-left rounded-xl hover:bg-selection focus:bg-selection"
    >
      <CommandWorkRow work={work} title={workStreamTitle(work)} context={context} />
      <ChevronRightIcon className="w-4 h-4 text-muted shrink-0" />
    </button>
  )
}

function WorkPreview({
  id,
  squadId,
  onPush,
}: {
  id: string
  squadId: string
  onPush: (d: CommandDestination) => void
}) {
  const work = useQuery(queries.squads.workStreamDetail(id))
  const agents = useQuery(queries.squads.agents(squadId))
  const typeNames = useAgentTypeNames()
  const creatorId = work.data?.creatorAgentId
  const knownCreator = agents.data?.find((agent) => agent.id === creatorId)
  // Archived consultants may be absent from the squad's current agent list.
  const creatorDetail = useQuery({
    ...queries.agents.detail(creatorId ?? ''),
    enabled: Boolean(creatorId) && !knownCreator,
  })
  const creator = knownCreator ?? creatorDetail.data
  const origin = creator?.agentTypeId === 'consultant' ? creator : undefined
  if (work.isPending) return <CommandWorkSkeleton />
  if (work.isError)
    return (
      <p role="alert" className="p-5 text-sm text-muted">
        Work could not be loaded.{' '}
        <button onClick={() => void work.refetch()} className="text-accent-light">
          Retry
        </button>
      </p>
    )
  const row = work.data
  const currentAgentIds = new Set(workStreamCurrentAgentIds(row))
  const ids = new Set([...currentAgentIds, ...(row.agentIds ?? [])])
  const assigned = (agents.data ?? []).filter(
    (a) => ids.has(a.id) && a.id !== origin?.id && a.status !== 'terminated' && a.status !== 'dormant'
  )
  return (
    <div data-command-preview tabIndex={-1} className="p-4 min-h-0 overflow-y-auto space-y-5 focus:outline-hidden">
      <div className="flex gap-3 text-xs text-muted">
        <CommandWorkStatus work={row} />
        <span className="py-1">{row.priority} priority</span>
      </div>
      <section>
        <h3 className="text-xs text-muted mb-2">Conversations</h3>
        {assigned.map((a) => (
          <PreviewRow
            key={a.id}
            title={getAgentLabel(a, undefined, typeNames)}
            status={a.status}
            agentId={a.id}
            detail={
              <span className="inline-flex items-center gap-2">
                <CommandAgentType typeId={a.agentTypeId} />
                {currentAgentIds.has(a.id) ? (row.routing === undefined ? 'Assigned' : 'Current') : null}
              </span>
            }
            onClick={() =>
              onPush({ kind: 'chat', id: a.id, agentId: a.id, squadId, label: getAgentLabel(a, undefined, typeNames) })
            }
          />
        ))}
        {agents.isPending ? (
          <CommandRowsSkeleton label="Loading conversations" />
        ) : agents.isError ? (
          <button
            onClick={() => void agents.refetch()}
            className="ficus-button ficus-button-ghost -ml-2 px-2 py-1 text-sm"
          >
            Retry loading conversations
          </button>
        ) : (
          !assigned.length && <p className="text-sm text-muted py-2">No assigned conversations yet.</p>
        )}
      </section>
      {origin ? (
        <section>
          <h3 className="text-xs text-muted mb-2">Started here</h3>
          <PreviewRow
            title={getConversationTitle(origin, typeNames)}
            agentId={origin.id}
            detail={
              <span className="inline-flex items-center gap-2">
                <CommandAgentType typeId={origin.agentTypeId} />
                Read only
              </span>
            }
            onClick={() =>
              onPush({
                kind: 'chat',
                id: origin.id,
                agentId: origin.id,
                squadId: origin.squadId ?? squadId,
                label: getConversationTitle(origin, typeNames),
                readOnly: true,
              })
            }
          />
        </section>
      ) : creatorId && !knownCreator && creatorDetail.isPending ? (
        <CommandRowsSkeleton label="Loading originating conversation" />
      ) : creatorId && creatorDetail.isError && !knownCreator ? (
        <button
          className="ficus-button ficus-button-ghost -ml-2 px-2 py-1 text-sm"
          onClick={() => void creatorDetail.refetch()}
        >
          Retry loading originating conversation
        </button>
      ) : null}
      {row.description && (
        <section className="text-sm">
          <h3 className="text-xs text-muted mb-2">About this work</h3>
          <MarkdownContent>{row.description}</MarkdownContent>
        </section>
      )}
    </div>
  )
}

function CommandRowPlaceholders() {
  return (
    <div aria-hidden="true" className="space-y-2">
      {[0, 1, 2].map((i) => (
        <div key={i} className="px-3 py-2.5 space-y-2">
          <SkeletonLine className={i === 1 ? 'w-3/5' : 'w-4/5'} />
          <SkeletonLine className="w-24 h-2.5" />
        </div>
      ))}
    </div>
  )
}

function CommandRowsSkeleton({ label }: { label: string }) {
  return (
    <LoadingSurface label={label}>
      <CommandRowPlaceholders />
    </LoadingSurface>
  )
}

function CommandWorkSkeleton() {
  return (
    <LoadingSurface label="Loading work" className="p-4 min-h-0 overflow-hidden space-y-5">
      <div className="flex gap-3">
        <SkeletonBlock className="h-6 w-20 rounded-full" />
        <SkeletonLine className="w-24 self-center" />
      </div>
      <div className="space-y-2">
        <SkeletonLine className="w-28" />
        <CommandRowPlaceholders />
      </div>
      <div className="space-y-3">
        <SkeletonLine className="w-24" />
        <SkeletonLine className="w-full" />
        <SkeletonLine className="w-11/12" />
        <SkeletonLine className="w-2/3" />
      </div>
    </LoadingSurface>
  )
}

function CommandAgentType({ typeId }: { typeId: string }) {
  const types = useQuery(queries.agentTypes.list())
  const sharedTypeNames = useAgentTypeNames()
  const label = agentTypeDisplayName(
    typeId,
    (id) => types.data?.find((type) => type.id === id)?.name || sharedTypeNames(id)
  )
  return <Badge color="accent-1">{label}</Badge>
}

function CommandWorkStatus({ work }: { work: WorkStream }) {
  return <WorkStreamStatusBadges workStream={work} />
}

/**
 * A work stream in the Assistant, drawn like the row in every other list: status marker,
 * "#number · title", one line of context beneath, and the status badge at the right.
 */
function CommandWorkRow({ work, title, context }: { work: WorkStream; title: string; context: React.ReactNode }) {
  return (
    <>
      <WorkStreamStatusMarker workStream={work} className="self-start mt-1.5" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">
          <span className="sr-only">Work stream </span>
          {title}
        </span>
        {context && <span className="mt-0.5 block truncate text-xs text-muted">{context}</span>}
      </span>
      <WorkStreamStatusBadges workStream={work} className="max-w-[45%] shrink-0 justify-end" />
    </>
  )
}

function InlineCommandChat({
  chat,
  agentId,
  active,
  canSend,
  ChatComponent = AgentChat,
  onCreated,
  onPoppedOut,
}: {
  chat: ChatDestination
  /** The chat's agent once it exists (a new consultant chat has none until its first message). */
  agentId?: string
  active: boolean
  canSend: boolean
  ChatComponent?: typeof AgentChat
  onCreated?: (id: string) => void
  onPoppedOut?: () => void
}) {
  const client = useQueryClient()
  return (
    <ChatComponent
      agentId={chat.agentId}
      scope={chat.agentId ? undefined : { type: 'consultant', id: chat.squadId }}
      initialMessage={!chat.readOnly && chat.initialText ? { content: chat.initialText } : undefined}
      embedded
      enableFullscreen={false}
      readOnly={chat.readOnly}
      inputDisabled={!canSend || Boolean(chat.readOnly)}
      className="flex-1 min-h-0"
      inputStorageKey={`command-chat:${chat.id}`}
      focusTrigger={active ? 1 : 0}
      keyboardShortcutsEnabled={active}
      squadId={chat.squadId}
      placeholder="Send a message…"
      composerControls={<FloatingChatButton agentId={agentId} onPoppedOut={onPoppedOut} />}
      onAgentCreated={(id) => {
        onCreated?.(id)
        void client.invalidateQueries({ queryKey: queryKeys.agents.listPrefix() })
        if (chat.squadId) void client.invalidateQueries({ queryKey: queryKeys.squads.agents(chat.squadId) })
      }}
    />
  )
}
