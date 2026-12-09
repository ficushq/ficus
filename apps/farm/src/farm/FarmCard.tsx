import { useEffect, useRef } from 'react'
import clsx from 'clsx'
import { iso } from './iso'
import type { FarmLayout } from './types'
import { findPlot, findRobot } from './find'
import type { Selection } from './selection'
import { useFarmCard } from './cards/context'
import { PlotCard } from './cards/PlotCard'
import { RobotCard } from './cards/RobotCard'
import { YardCard } from './cards/YardCard'
import { OverviewCard } from './cards/OverviewCard'
import { HutCard } from './cards/HutCard'
import { RackCard } from './cards/RackCard'
import { StandCard } from './cards/StandCard'
import { AssistantCard } from './cards/AssistantCard'
import { SeedShedCard } from './cards/SeedShedCard'
import { MailboxCard } from './cards/MailboxCard'
import { PersonCard } from './cards/PersonCard'
import { BulletinCard } from './cards/BulletinCard'
import { webAppUrl } from '../api/base'
import { useStacking } from './stacking'
import { CloseIcon } from '../icons'

/** World point a card for this selection points at, or null if it's no longer on the farm. */
export function selectionAnchor(layout: FarmLayout, s: Selection): readonly [number, number] | null {
  switch (s.kind) {
    case 'plot': {
      const p = findPlot(layout, s.streamId)
      return p ? iso(p.i + 0.5, p.j + 0.5) : null
    }
    case 'robot': {
      const r = findRobot(layout, s.agentId)
      if (r) return iso(r.i, r.j)
      // Resting robots and consultants aren't on the field; their card opens by the hut or the stand.
      const hut = layout.yards.find((y) => y.dock.ids?.includes(s.agentId))
      if (hut) return iso(hut.dock.i, hut.dock.j)
      const stand = layout.yards.find((y) => y.stand.ids?.includes(s.agentId))
      return stand ? iso(stand.stand.i, stand.stand.j) : null
    }
    case 'yard': {
      const y = layout.yards.find((yard) => yard.squad.id === s.squadId)
      return y ? iso(y.sign.i, y.sign.j) : null
    }
    case 'hut': {
      const y = layout.yards.find((yard) => yard.squad.id === s.squadId)
      return y ? iso(y.dock.i, y.dock.j) : null
    }
    case 'stand': {
      const y = layout.yards.find((yard) => yard.squad.id === s.squadId)
      return y ? iso(y.stand.i, y.stand.j) : null
    }
    case 'rack': {
      const y = layout.yards.find((yard) => yard.squad.id === s.squadId)
      return y?.rack ? iso(y.rack.i, y.rack.j) : null
    }
    case 'board': {
      const y = layout.yards.find((yard) => yard.squad.id === s.squadId)
      return y?.board ? iso(y.board.i, y.board.j) : null
    }
    case 'assistant':
    case 'overview':
      // Open from the toolbar or the counters, not a spot on the farm (FarmScreen places them).
      return null
    case 'mailbox':
      return iso(layout.mailbox.i, layout.mailbox.j)
    case 'farmhouse':
      return iso(layout.farmhouse.i, layout.farmhouse.j)
    case 'seedShed':
      return iso(layout.seedShed.i, layout.seedShed.j)
    case 'crates':
      return iso(layout.crates.i, layout.crates.j)
    case 'compost':
      return iso(layout.compost.i, layout.compost.j)
    case 'person':
      // People move; FarmScreen anchors their card where they stand now.
      return null
  }
}

const CARD_W = 320
const NARROW = 640

interface FarmCardProps {
  selection: Selection
  screen: readonly [number, number]
  viewport: { width: number; height: number }
  /** Open beside the toolbar, or under the counters, instead of next to something on the farm. */
  dock?: 'tools' | 'counters'
  onClose: () => void
}

/**
 * The wooden card that pops up next to whatever was clicked. On narrow
 * screens it becomes a bottom sheet.
 */
export function FarmCard({ selection, screen, viewport, onClose, dock }: FarmCardProps) {
  // It comes to the front whenever it shows something new, or you use it.
  const stack = useStacking('card', selection)
  const ref = useRef<HTMLElement>(null)
  useEffect(() => {
    ref.current?.focus({ preventScroll: true })
  }, [selection])

  const narrow = viewport.width < NARROW
  const right = screen[0] + 44 + CARD_W < viewport.width - 16
  const top = Math.min(Math.max(72, screen[1] - 120), Math.max(72, viewport.height - 420))
  const style = narrow
    ? undefined
    : dock === 'tools'
      ? { right: 14, bottom: 104, maxHeight: viewport.height - 104 - 72 }
      : dock === 'counters'
        ? { right: 14, top: 72, maxHeight: viewport.height - 72 - 104 }
        : {
            left: right ? screen[0] + 44 : Math.max(16, screen[0] - 44 - CARD_W),
            top,
            maxHeight: viewport.height - top - 16,
          }

  return (
    <section
      ref={ref}
      tabIndex={-1}
      className={clsx(
        'g-card g-farm-card',
        narrow ? 'g-sheet' : dock ? 'g-docked' : right ? 'g-point-left' : 'g-point-right'
      )}
      style={{ ...style, zIndex: stack.zIndex }}
      onPointerDownCapture={stack.onPointerDownCapture}
      onFocusCapture={stack.onFocusCapture}
      aria-label="Details"
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      <button type="button" className="g-card-close" aria-label="Close" onClick={onClose}>
        <CloseIcon />
      </button>
      <div className="g-farm-card-body">
        <CardBody selection={selection} />
      </div>
    </section>
  )
}

function CardBody({ selection }: { selection: Selection }) {
  const { layout, input, select } = useFarmCard()
  switch (selection.kind) {
    case 'plot':
      return <PlotCard streamId={selection.streamId} />
    case 'robot':
      return <RobotCard agentId={selection.agentId} />
    case 'yard':
      return <YardCard squadId={selection.squadId} />
    case 'hut':
      return <HutCard squadId={selection.squadId} />
    case 'stand':
      return <StandCard squadId={selection.squadId} />
    case 'rack':
      return <RackCard squadId={selection.squadId} />
    case 'board':
      return <BulletinCard squadId={selection.squadId} />
    case 'assistant':
      return <AssistantCard />
    case 'seedShed':
      return <SeedShedCard />
    case 'mailbox':
      return <MailboxCard />
    case 'person':
      return <PersonCard userId={selection.userId} />
    case 'overview':
      return <OverviewCard />
    case 'farmhouse':
      return (
        <>
          <p className="g-eyebrow">Farmhouse</p>
          <h2 className="g-card-title">Home base</h2>
          <p className="g-card-text">
            Everything growing on the farm, plot by plot. Settings, integrations and schedules live in the regular Ficus
            app.
          </p>
          <div className="g-card-actions">
            <button type="button" className="g-button g-button-primary" onClick={() => select({ kind: 'overview' })}>
              See everything growing
            </button>
            <a className="g-button" href={webAppUrl('/')}>
              Open Ficus
            </a>
          </div>
        </>
      )
    case 'crates':
      return (
        <>
          <p className="g-eyebrow">Harvest</p>
          <h2 className="g-card-title">{layout.crates.count} harvested</h2>
          <p className="g-card-text">Finished work streams end up here.</p>
          <a className="g-button g-card-wide" href={webAppUrl('/')}>
            See them in Ficus
          </a>
        </>
      )
    case 'compost':
      return (
        <>
          <p className="g-eyebrow">Compost</p>
          <h2 className="g-card-title">{layout.compost.count} canceled</h2>
        </>
      )
    default:
      return <p className="g-card-text">{input.squads.length} plots</p>
  }
}
