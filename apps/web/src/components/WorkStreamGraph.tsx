import { workStreamCurrentAgentIds } from '@ficus/shared'
import { WorkStreamStatusBadges } from './WorkStreamStatusBadges'
import { useMemo, useRef } from 'react'
import clsx from 'clsx'
import type { Agent, WorkStream, WorkStreamViewer } from '@ficus/shared'
import { getAgentLabel } from '../lib/agentDisplay'
import { Badge } from './Badge'
import { workStreamStatusLabel, WS_STATUS_BADGE_COLORS, WS_STATUS_LABELS } from '../lib/workStreamStatusPresentation'
import { WS_PRIORITY_BADGE_COLORS } from './WorkStreamDetailModal'
import {
  layoutWorkStreamGraph,
  WORK_STREAM_GRAPH_NODE_HEIGHT,
  WORK_STREAM_GRAPH_NODE_WIDTH,
  type WorkStreamGraphEdgeLayout,
  type WorkStreamGraphNodeLayout,
} from '../lib/workStreamGraphLayout'
import { useWorkStreamPeek, WorkStreamPeekCard } from './WorkStreamSummary'
import { useAgentTypeNames } from '../hooks/useAgentTypeNames'

interface WorkStreamGraphProps {
  workStreams: WorkStream[]
  agentMap: Map<string, Agent>
  onSelectWorkStream: (id: string) => void
  /** Who is looking, so a node's peek says "Waiting on you" only to a viewer who can act. */
  viewer?: WorkStreamViewer
}

/** "Waits until its pull request is ready (satisfied)": what an edge waits on and whether it still does. */
function dependencyEdgeTitle(edge: Pick<WorkStreamGraphEdgeLayout, 'condition' | 'satisfied'>): string {
  const condition =
    edge.condition === 'ready'
      ? 'Waits until the dependency’s pull request is ready'
      : 'Waits until the dependency is done'
  return `${condition} (${edge.satisfied ? 'satisfied' : 'waiting'})`
}

function EdgeLegend({ label, dashed, satisfied }: { label: string; dashed?: boolean; satisfied?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <svg
        width="24"
        height="8"
        aria-hidden="true"
        className={satisfied ? 'text-status-success-fg' : 'text-placeholder'}
      >
        <line
          x1="0"
          y1="4"
          x2="24"
          y2="4"
          stroke="currentColor"
          strokeWidth="2"
          strokeDasharray={dashed ? '6 4' : undefined}
        />
      </svg>
      {label}
    </span>
  )
}

export function WorkStreamGraph({ workStreams, agentMap, onSelectWorkStream, viewer }: WorkStreamGraphProps) {
  const layout = useMemo(() => layoutWorkStreamGraph(workStreams), [workStreams])
  const streamById = useMemo(() => new Map(workStreams.map((stream) => [stream.id, stream])), [workStreams])

  if (workStreams.length === 0) {
    return <p className="py-8 text-center text-sm text-muted">No active work streams</p>
  }

  return (
    <div className="space-y-2">
      {layout.edges.length === 0 && <p className="text-xs text-muted">No dependencies — streams run independently.</p>}
      <div className="max-w-full overflow-x-auto rounded-lg border border-th-border bg-surface-secondary/40">
        <svg
          role="img"
          aria-label={`Dependency graph with ${layout.nodes.length} work streams and ${layout.edges.length} dependencies`}
          width={layout.width}
          height={layout.height}
          className="block"
        >
          <defs>
            <marker id="work-stream-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
              <path d="M 0 0 L 8 4 L 0 8 z" className="fill-placeholder" />
            </marker>
          </defs>
          {layout.edges.map((edge) => {
            const [start, end] = edge.points
            return (
              <path
                key={`${edge.from}-${edge.to}`}
                data-from={edge.from}
                data-to={edge.to}
                data-condition={edge.condition}
                data-satisfied={edge.satisfied}
                d={`M ${start.x} ${start.y} L ${end.x} ${end.y}`}
                fill="none"
                stroke="currentColor"
                className={edge.satisfied ? 'text-status-success-fg' : 'text-placeholder'}
                strokeWidth="2"
                strokeDasharray={edge.condition === 'ready' ? '6 4' : undefined}
                markerEnd="url(#work-stream-arrow)"
              >
                <title>{dependencyEdgeTitle(edge)}</title>
              </path>
            )
          })}
          {layout.nodes.map((node) => (
            <WorkStreamGraphNode
              key={node.id}
              node={node}
              stream={streamById.get(node.id)!}
              agentMap={agentMap}
              onSelectWorkStream={onSelectWorkStream}
              viewer={viewer}
            />
          ))}
        </svg>
      </div>
      <details className="text-xs text-muted">
        <summary className="cursor-pointer select-none">Graph legend</summary>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {(['queued', 'active'] as const).map((status) => (
            <Badge key={status} color={WS_STATUS_BADGE_COLORS[status]}>
              {WS_STATUS_LABELS[status]}
            </Badge>
          ))}
          <span aria-hidden="true">·</span>
          {(['critical', 'high', 'normal', 'low'] as const).map((priority) => (
            <Badge key={priority} color={WS_PRIORITY_BADGE_COLORS[priority]}>
              {priority}
            </Badge>
          ))}
          <span className="rounded border-2 border-status-external-wait-400 px-2 py-0.5">Boosted priority</span>
          <span aria-hidden="true">·</span>
          <EdgeLegend label="Waits until done" />
          <EdgeLegend label="Waits until PR is ready" dashed />
          <EdgeLegend label="Satisfied" satisfied />
        </div>
      </details>
    </div>
  )
}

/** One graph node: opens the stream on click or Enter, and its peek card on hover and focus. */
function WorkStreamGraphNode({
  node,
  stream,
  agentMap,
  onSelectWorkStream,
  viewer,
}: {
  node: WorkStreamGraphNodeLayout
  stream: WorkStream
  agentMap: Map<string, Agent>
  onSelectWorkStream: (id: string) => void
  viewer?: WorkStreamViewer
}) {
  const card = useRef<HTMLDivElement>(null)
  const peek = useWorkStreamPeek()
  const typeNames = useAgentTypeNames()
  const storedPriority = stream.priority ?? 'normal'
  const effectivePriority = stream.effectivePriority ?? storedPriority
  const boosted = effectivePriority !== storedPriority
  const currentAgentIds = workStreamCurrentAgentIds(stream)
  const assignee = currentAgentIds.length === 1 ? agentMap.get(currentAgentIds[0]!) : undefined
  const assigneeLabel = assignee ? getAgentLabel(assignee, undefined, typeNames) : null
  const assigneeInitial =
    currentAgentIds.length > 1 ? currentAgentIds.length : (assigneeLabel?.charAt(0).toUpperCase() ?? '—')
  const select = () => {
    peek.hover.hide()
    onSelectWorkStream(stream.id)
  }
  return (
    <g
      role="button"
      tabIndex={0}
      aria-label={`Open ${stream.title}, ${workStreamStatusLabel(stream)}, ${effectivePriority} priority`}
      onClick={select}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          select()
        }
      }}
      className="group cursor-pointer focus-visible:outline-hidden"
      {...peek.pointerHandlers}
      {...peek.focusHandlers}
    >
      <foreignObject x={node.x} y={node.y} width={WORK_STREAM_GRAPH_NODE_WIDTH} height={WORK_STREAM_GRAPH_NODE_HEIGHT}>
        <div
          ref={card}
          className={clsx(
            'h-full rounded-lg border bg-surface p-3 transition-colors motion-reduce:transition-none hover:border-accent group-focus-visible:ring-2 group-focus-visible:ring-accent group-focus-visible:ring-offset-2 group-focus-visible:ring-offset-surface',
            boosted ? 'border-status-external-wait-400 ring-2 ring-status-external-wait-400/50' : 'border-th-border',
            node.unresolved && 'border-dashed border-status-danger-400'
          )}
        >
          <div className="mb-2 truncate text-sm font-medium text-primary" title={stream.title}>
            {stream.title.length > 28 ? `${stream.title.slice(0, 28)}…` : stream.title}
          </div>
          <WorkStreamStatusBadges workStream={stream} />
          <div className="mt-1 flex items-center gap-1.5">
            <Badge
              color={WS_PRIORITY_BADGE_COLORS[effectivePriority]}
              title={boosted ? `${storedPriority} → ${effectivePriority}` : undefined}
            >
              {boosted ? '↑ ' : ''}
              {effectivePriority}
            </Badge>
            <span
              className="ml-auto flex h-6 w-6 items-center justify-center rounded-full bg-status-human-wait-100 text-xs font-semibold text-status-human-wait-700 dark:bg-status-human-wait-900/50 dark:text-status-human-wait-200"
              aria-label={
                currentAgentIds.length > 1
                  ? `${currentAgentIds.length} current participants`
                  : assigneeLabel
                    ? `Assigned to ${assigneeLabel}`
                    : 'Unassigned'
              }
            >
              {assigneeInitial}
            </span>
          </div>
          <WorkStreamPeekCard peek={peek} workStream={stream} anchor={card} agentMap={agentMap} viewer={viewer} />
        </div>
      </foreignObject>
    </g>
  )
}
