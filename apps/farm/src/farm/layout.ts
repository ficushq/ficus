import { workStreamCurrentAgentIds } from '@ficus/shared'
import type {
  Agent,
  AgentErrorActionData,
  AssistantActivityPage,
  PendingAction,
  Squad,
  WorkStream,
} from '@ficus/shared'
import { hash, roleFor } from './appearance'
import { isUserStartedConsultant } from './consultants'
import { askingAgentIds, badgeFor, faceFor, haltedAgentIds, isAsleep, isRunning, plantStateFor } from './state'
import type {
  CrowdSpot,
  DecorKind,
  DecorPlacement,
  FarmLayout,
  PlotLayout,
  RobotPlacement,
  RobotRole,
  YardLayout,
} from './types'
import type { FarmApp } from './apps'

export interface FarmInput {
  /** Active squads. */
  squads: Squad[]
  /** Live streams (queued + active) across squads. Done/canceled streams here are ignored. */
  streams: WorkStream[]
  /** For the harvest crates. */
  doneCount: number
  /** For the compost heap. */
  canceledCount: number
  /** Agents across all squads (managers, consultants, workers, subagents). */
  agents: Agent[]
  /** The user's assistant agents (porch). */
  assistants: Agent[]
  /** Recent Assistant conversations and what's waiting in them (the porch robot's card). */
  assistantActivity?: AssistantActivityPage
  /** For halted detection and needs-you counts. */
  pendingActions: PendingAction[]
  /** ms, for "recent consultant" (default Date.now()). */
  now?: number
  /** Squads' openable apps (remote and local), for their server racks. */
  apps?: FarmApp[]
  /** Squads whose People bulletin the viewer can read (squads:read): only their yards get a bulletin board. */
  boards?: ReadonlySet<string>
}

/** Tile indices (inclusive) reserved for the farmhouse, seed shed and porch. */
export const HOMESTEAD = { minI: -8, maxI: -1, minJ: -4, maxJ: 3 } as const
export const FARMHOUSE = { i: -4.5, j: -2 } as const
// Out to the left of the porch, with room between them.
export const SEED_SHED = { i: -7, j: 2 } as const
/** At the foot of the farmhouse porch steps (house centre + door offset, front wall + porch + steps). */
export const PORCH = { i: -4.15, j: 0.35 } as const
/** Between the seed shed and the porch, where the path to the house starts. */
export const MAILBOX = { i: -6, j: 0.2 } as const
/** Top-left tile of the first yard. */
export const GRID_ORIGIN = { i: 1, j: -4 } as const
/** How far out in front of the yard a sign stands, and how far along from the gate's middle (tiles; left is -). */
const SIGN_OUT = 1.9
const SIGN_ASIDE = -1
/** The bulletin board stands across the gate path from the sign, as far out, a little further along (tiles). */
const BOARD_ASIDE = 1.8
/** How far off a yard's near (bottom) corner its farmer stands, along both i and j (tiles). */
const FARMER_OUT = 0.45
/** Tiles of lane between neighbouring yards. */
export const LANE = 4
/** Between rows of yards, two more: a yard's front is its entrance (its sign, farmer and visitors), across from the
 *  charging hut and rack behind the next row's yards. */
export const ROW_LANE = LANE + 2
/**
 * Soil squares sit on a 1.5-tile pitch inside a yard, so there's a walking path
 * between them for the robots tending them.
 */
export const PLOT_PITCH = 1.5
const PLOT_INSET = 0.25
export const BOUNDS_MARGIN = 3
export const MAX_DOCKED = 3
export const MAX_DECOR = 40
/** Roughly one decor per this many free tiles. */
export const FREE_TILES_PER_DECOR = 12

/** Yard size in tiles for n live streams: roughly 1.6:1, 3–6 columns, at least 2 rows. */
export function yardSize(n: number): { w: number; h: number } {
  const w = Math.min(6, Math.max(3, Math.ceil(Math.sqrt(n * 1.6))))
  // Always leave at least one empty square: room for the next seed, and air around the robots.
  return { w, h: Math.max(2, Math.ceil((n + 1) / w)) }
}

/** A unique numeric key for an integer tile. */
export function tileKey(ti: number, tj: number): number {
  return (ti + 32768) * 65536 + (tj + 32768)
}

/**
 * Tiles decor must avoid: each yard plus a 1-tile margin, the lane directly in
 * front of each gate, the homestead zone, and the tiles under the mailbox,
 * crates, compost, signs and robots.
 */
export function occupiedTiles(layout: Omit<FarmLayout, 'decor' | 'bounds'>): Set<number> {
  const occupied = new Set<number>()
  const fill = (tiMin: number, tiMax: number, tjMin: number, tjMax: number) => {
    for (let ti = tiMin; ti <= tiMax; ti++) for (let tj = tjMin; tj <= tjMax; tj++) occupied.add(tileKey(ti, tj))
  }
  const around = (i: number, j: number, radius: number) =>
    fill(Math.floor(i) - radius, Math.floor(i) + radius, Math.floor(j) - radius, Math.floor(j) + radius)

  fill(HOMESTEAD.minI, HOMESTEAD.maxI, HOMESTEAD.minJ, HOMESTEAD.maxJ)
  around(layout.mailbox.i, layout.mailbox.j, 1)
  around(layout.crates.i, layout.crates.j, 1)
  around(layout.compost.i, layout.compost.j, 1)
  for (const yard of layout.yards) if (yard.rack) around(yard.rack.i, yard.rack.j, 1)
  for (const robot of layout.porch.robots) around(robot.i, robot.j, 0)
  for (const yard of layout.yards) {
    fill(Math.floor(yard.i0) - 1, Math.ceil(yard.i0 + yard.w), Math.floor(yard.j0) - 1, Math.ceil(yard.j0 + yard.h))
    const gate = Math.floor(yard.i0 + yard.w / 2)
    fill(gate - 2, gate + 1, yard.j0 + yard.h, yard.j0 + yard.h + 2)
    around(yard.sign.i, yard.sign.j, 0)
    if (yard.board) around(yard.board.i, yard.board.j, 0)
    around(yard.dock.i, yard.dock.j, 1)
    around(yard.stand.i, yard.stand.j, 0)
    for (const robot of robotsOfYard(yard)) around(robot.i, robot.j, 0)
  }
  return occupied
}

function robotsOfYard(yard: YardLayout): RobotPlacement[] {
  const robots: RobotPlacement[] = [...yard.dock.robots, ...yard.stand.robots]
  if (yard.farmer) robots.push(yard.farmer)
  for (const plot of yard.plots) if (plot.tender) robots.push(plot.tender)
  return robots
}

/** Milliseconds for a Date, ISO string or epoch number (API payloads arrive as strings); 0 if unknown. */
function toMs(value: unknown): number {
  if (value instanceof Date) return value.getTime() || 0
  if (typeof value === 'string' || typeof value === 'number') return new Date(value).getTime() || 0
  return 0
}

function byId(a: { id: string }, b: { id: string }): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

function compareSquads(a: Squad, b: Squad): number {
  return toMs(a.createdAt) - toMs(b.createdAt) || a.name.localeCompare(b.name) || byId(a, b)
}

function compareStreams(a: WorkStream, b: WorkStream): number {
  return toMs(a.createdAt) - toMs(b.createdAt) || byId(a, b)
}

/** Most relevant tender first: asking a question, then halted, then working. */
function tenderRank(agent: Agent, halted: boolean, asking: boolean): number {
  if ((asking || agent.status === 'waiting-input') && !halted) return 0
  if (halted) return 1
  if (agent.status === 'active') return 2
  return 3
}

/** A 32-bit mix of a seed and two integers (murmur3 finaliser). */
function mix(seed: number, a: number, b: number): number {
  let h = seed ^ Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul((b | 0) + 0x3c6ef372, 0x165667b1)
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}

interface LiveStream {
  stream: WorkStream
  state: NonNullable<ReturnType<typeof plantStateFor>>
}

export function layoutFarm(input: FarmInput): FarmLayout {
  const halted = haltedAgentIds(input.pendingActions)
  const appsBySquad = new Map<string, FarmApp[]>()
  for (const app of input.apps ?? []) appsBySquad.set(app.squadId, [...(appsBySquad.get(app.squadId) ?? []), app])
  const askingIds = askingAgentIds(input.pendingActions)

  // --- Lookup maps (one pass each) ---
  const agentsById = new Map<string, Agent>()
  const helpers = new Map<string, number>()
  const membersBySquad = new Map<string, Agent[]>()
  for (const agent of input.agents) {
    if (agentsById.has(agent.id)) continue
    agentsById.set(agent.id, agent)
    if (agent.parentAgentId) {
      if (!isAsleep(agent) && isRunning(agent, halted.has(agent.id)))
        helpers.set(agent.parentAgentId, (helpers.get(agent.parentAgentId) ?? 0) + 1)
      continue
    }
    if (!agent.squadId) continue
    const members = membersBySquad.get(agent.squadId)
    if (members) members.push(agent)
    else membersBySquad.set(agent.squadId, [agent])
  }
  for (const members of membersBySquad.values()) members.sort(byId)

  const haltedBySquad = new Map<string, number>()
  const countedHalted = new Set<string>()
  for (const action of input.pendingActions) {
    if (action.type !== 'agent-error') continue
    const data = action.data as AgentErrorActionData | undefined
    if (!data?.agentId || countedHalted.has(data.agentId)) continue
    countedHalted.add(data.agentId)
    const known = agentsById.get(data.agentId)
    const squadId = known ? known.squadId : (data.squadId ?? action.squadId ?? null)
    if (squadId) haltedBySquad.set(squadId, (haltedBySquad.get(squadId) ?? 0) + 1)
  }

  const streamsBySquad = new Map<string, LiveStream[]>()
  for (const stream of input.streams) {
    const state = plantStateFor(stream)
    if (!state) continue
    const list = streamsBySquad.get(stream.squadId)
    if (list) list.push({ stream, state })
    else streamsBySquad.set(stream.squadId, [{ stream, state }])
  }
  for (const list of streamsBySquad.values()) list.sort((a, b) => compareStreams(a.stream, b.stream))

  const place = (
    agent: Agent,
    role: RobotRole,
    i: number,
    j: number,
    facing: RobotPlacement['facing'] = 'right'
  ): RobotPlacement => {
    const asking = !halted.has(agent.id) && (agent.status === 'waiting-input' || askingIds.has(agent.id))
    const face = asking ? 'question' : faceFor(agent, halted.has(agent.id))
    return {
      agent,
      role,
      i,
      j,
      face,
      asking,
      helpers: helpers.get(agent.id) ?? 0,
      facing,
    }
  }

  // --- Yard grid ---
  const squads = [...new Map(input.squads.map((squad) => [squad.id, squad])).values()].sort(compareSquads)
  const grids = squads.map((squad) => yardSize(streamsBySquad.get(squad.id)?.length ?? 0))
  const sizes = grids.map((g) => ({ w: g.w * PLOT_PITCH, h: g.h * PLOT_PITCH }))
  // Fill along j first: neighbouring yards share their long sides, keeping
  // small farms compact beside the homestead instead of extending down-right.
  const rows = Math.max(1, Math.ceil(Math.sqrt(squads.length)))
  const columnWidths: number[] = []
  const rowHeights: number[] = []
  sizes.forEach((size, index) => {
    const column = Math.floor(index / rows)
    const row = index % rows
    columnWidths[column] = Math.max(columnWidths[column] ?? 0, size.w)
    rowHeights[row] = Math.max(rowHeights[row] ?? 0, size.h)
  })
  const columnStarts: number[] = []
  for (let c = 0, i = GRID_ORIGIN.i; c < columnWidths.length; c++) {
    columnStarts.push(i)
    i += columnWidths[c]! + LANE
  }
  const rowStarts: number[] = []
  for (let r = 0, j = GRID_ORIGIN.j; r < rowHeights.length; r++) {
    rowStarts.push(j)
    j += rowHeights[r]! + ROW_LANE
  }

  const drawn = new Set<string>()
  const yards: YardLayout[] = squads.map((squad, index) => {
    const { w, h } = sizes[index]!
    const i0 = columnStarts[Math.floor(index / rows)]!
    const j0 = rowStarts[index % rows]!
    const members = membersBySquad.get(squad.id) ?? []

    const manager =
      (squad.managerAgentId ? agentsById.get(squad.managerAgentId) : undefined) ??
      members.find((agent) => agent.agentTypeId === 'manager')
    const managerId = manager?.id
    // The sign stands out in front, just left of the gate path, and the manager (the farmer) just off the yard's
    // near corner: where neither covers the plants and robots in the front row, nor the next row's huts and racks
    // (see layout.test.ts).
    const sign = { i: i0 + w / 2 + SIGN_ASIDE, j: j0 + h + SIGN_OUT }
    // The squad's bulletin board (what each person is working on), across the gate path from the sign, for
    // viewers who may read it; clear of the farmer, the sign and the next row (see layout.test.ts).
    const board = input.boards?.has(squad.id) ? { i: i0 + w / 2 + BOARD_ASIDE, j: j0 + h + SIGN_OUT } : null
    let farmer: RobotPlacement | null = null
    if (manager && !isAsleep(manager)) {
      farmer = place(manager, 'manager', i0 + w + FARMER_OUT, j0 + h + FARMER_OUT)
      drawn.add(manager.id)
    }

    const isWorker = (agent: Agent) => agent.id !== managerId && roleFor(agent, squad) === 'worker'

    let needsYou = haltedBySquad.get(squad.id) ?? 0
    const plots: PlotLayout[] = (streamsBySquad.get(squad.id) ?? []).map(({ stream, state }, k) => {
      const columnsInYard = grids[index]!.w
      const i = i0 + PLOT_INSET + (k % columnsInYard) * PLOT_PITCH
      const j = j0 + PLOT_INSET + Math.floor(k / columnsInYard) * PLOT_PITCH
      const badge = badgeFor(state, stream)
      if (badge) needsYou++

      const ids = new Set(workStreamCurrentAgentIds(stream, { actionableOnly: true }))
      if (stream.routing === undefined) {
        // Older servers cannot distinguish a current binding from a historical crew member.
        for (const id of stream.agentIds ?? []) ids.add(id)
        if (stream.ownerAgentId) ids.add(stream.ownerAgentId)
      }
      const candidates: { agent: Agent; rank: number }[] = []
      for (const id of ids) {
        const agent = agentsById.get(id)
        if (!agent || agent.parentAgentId || isAsleep(agent) || !isWorker(agent)) continue
        const agentHalted = halted.has(id)
        if (isRunning(agent, agentHalted))
          candidates.push({ agent, rank: tenderRank(agent, agentHalted, askingIds.has(agent.id)) })
      }
      candidates.sort((a, b) => a.rank - b.rank || byId(a.agent, b.agent))
      // One robot per agent: someone already tending an earlier plot isn't drawn twice.
      const chosen = candidates.find((candidate) => !drawn.has(candidate.agent.id))
      let tender: RobotPlacement | null = null
      if (chosen) {
        // Just off the soil's right side, so it turns left to face (and water) the plant.
        tender = place(chosen.agent, 'worker', i + 1.1, j + 0.7, 'left')
        drawn.add(chosen.agent.id)
      }
      return {
        stream,
        i,
        j,
        state,
        badge,
        tender,
        extraTenders: tender ? candidates.length - 1 : 0,
      }
    })

    // The charging hut sits diagonally off the back-right corner, clear of the fences. Not further down the
    // lane beside the yard: on screen that lane runs straight down, onto the next yard's consulting stand.
    const dockAt = { i: i0 + w + 0.75, j: j0 - 0.9 }
    const docked = members.filter(
      (agent) => agent.status === 'idle' && !halted.has(agent.id) && !drawn.has(agent.id) && isWorker(agent)
    )
    const dock: CrowdSpot = {
      ...dockAt,
      robots: docked.slice(0, 1).map((agent) => place(agent, 'worker', dockAt.i, dockAt.j)),
      overflow: Math.max(0, docked.length - 1),
      ids: docked.map((agent) => agent.id),
    }

    // The consulting stand, outside the front-left corner: every consultant chat someone started for this
    // squad (not channel or Assistant-task consultants), waiting-on-you first, then most recently active.
    const standAt = { i: i0 - 1.25, j: j0 + h - 0.8 }
    const lastActive = (agent: Agent) => Math.max(toMs(agent.updatedAt), toMs(agent.lastMessageAt))
    const asksYou = (agent: Agent) =>
      !halted.has(agent.id) && (agent.status === 'waiting-input' || askingIds.has(agent.id))
    const consultants = members
      .filter((agent) => agent.id !== managerId && agent.status !== 'terminated' && isUserStartedConsultant(agent))
      .sort((a, b) => Number(asksYou(b)) - Number(asksYou(a)) || lastActive(b) - lastActive(a) || byId(a, b))
    // One awake consultant stands behind the counter; the stand's card lists them all.
    const host = consultants.find((agent) => !isAsleep(agent))
    const stand: CrowdSpot = {
      ...standAt,
      robots: host ? [place(host, 'consultant', standAt.i, standAt.j)] : [],
      overflow: Math.max(0, consultants.length - (host ? 1 : 0)),
      ids: consultants.map((agent) => agent.id),
      asking: consultants.filter(asksYou).map((agent) => agent.id),
    }
    for (const robot of [...dock.robots, ...stand.robots]) drawn.add(robot.agent.id)

    // The server rack, diagonally off the back-left corner (mirroring the hut at the back-right), while the
    // squad has apps to open; clear of neighbouring yards' huts, stands, signs and farmers (see layout.test.ts).
    const apps = appsBySquad.get(squad.id) ?? []
    const rack = apps.length ? { i: i0 - 0.8, j: j0 - 1, apps } : null

    return { squad, i0, j0, w, h, plots, sign, board, farmer, dock, stand, rack, needsYou }
  })

  // The Assistant lives in the toolbar now, not on the farm; the porch stays empty.
  const porch: CrowdSpot = { ...PORCH, robots: [], overflow: 0 }

  // --- Crates and compost along the bottom edge ---
  const bottomJ = yards.reduce((max, yard) => Math.max(max, yard.j0 + yard.h), HOMESTEAD.maxJ + 1)
  // Past the bottom row's entrances (their signs and farmers stand about two tiles out).
  const crates = { i: GRID_ORIGIN.i + 1.5, j: bottomJ + 3.5, count: input.doneCount }
  const compost = { i: GRID_ORIGIN.i + 4.5, j: bottomJ + 3.5, count: input.canceledCount }

  const placed = {
    yards,
    farmhouse: { ...FARMHOUSE },
    seedShed: { ...SEED_SHED },
    mailbox: { ...MAILBOX },
    crates,
    compost,
    porch,
  }

  // --- Bounds of everything structural, plus margin ---
  let minI: number = HOMESTEAD.minI
  let maxI = HOMESTEAD.maxI + 1
  let minJ: number = HOMESTEAD.minJ
  let maxJ = HOMESTEAD.maxJ + 1
  const include = (i: number, j: number) => {
    if (i < minI) minI = i
    if (i > maxI) maxI = i
    if (j < minJ) minJ = j
    if (j > maxJ) maxJ = j
  }
  for (const point of [placed.farmhouse, placed.seedShed, placed.mailbox, crates, compost, porch]) {
    include(point.i, point.j)
  }
  for (const robot of porch.robots) include(robot.i, robot.j)
  for (const yard of yards) {
    include(yard.i0, yard.j0)
    include(yard.i0 + yard.w, yard.j0 + yard.h)
    include(yard.sign.i, yard.sign.j)
    if (yard.board) include(yard.board.i, yard.board.j)
    include(yard.dock.i, yard.dock.j)
    include(yard.stand.i, yard.stand.j)
    if (yard.rack) include(yard.rack.i, yard.rack.j)
    for (const robot of robotsOfYard(yard)) include(robot.i, robot.j)
  }
  const used = { minI, maxI, minJ, maxJ }
  const bounds = {
    minI: minI - BOUNDS_MARGIN,
    maxI: maxI + BOUNDS_MARGIN,
    minJ: minJ - BOUNDS_MARGIN,
    maxJ: maxJ + BOUNDS_MARGIN,
  }

  return { bounds, ...placed, decor: placeDecor(squads, used, bounds, occupiedTiles(placed)) }
}

type Box = { minI: number; maxI: number; minJ: number; maxJ: number }

/**
 * Sparse, stable decor: trees in the border between the used area and the edge
 * of the grass, and the odd bush, flower patch or hay bale in free lane tiles.
 * Each free tile rolls a deterministic die seeded by the squad ids; the lowest
 * rolls win up to ~1 per 12 free tiles (at most 40).
 */
function placeDecor(squads: readonly Squad[], used: Box, bounds: Box, occupied: Set<number>): DecorPlacement[] {
  const seed = hash(squads.map((squad) => squad.id).join('|'))
  const candidates: { score: number; ti: number; tj: number; border: boolean }[] = []
  let free = 0
  for (let tj = Math.ceil(bounds.minJ); tj < Math.floor(bounds.maxJ); tj++) {
    for (let ti = Math.ceil(bounds.minI); ti < Math.floor(bounds.maxI); ti++) {
      if (occupied.has(tileKey(ti, tj))) continue
      free++
      const border = ti + 0.5 < used.minI || ti + 0.5 > used.maxI || tj + 0.5 < used.minJ || tj + 0.5 > used.maxJ
      const chance = border ? 0.14 : 0.025
      const roll = mix(seed, ti, tj) / 0x100000000
      if (roll < chance) candidates.push({ score: roll / chance, ti, tj, border })
    }
  }
  const cap = Math.min(MAX_DECOR, Math.round(free / FREE_TILES_PER_DECOR))
  candidates.sort((a, b) => a.score - b.score || a.tj - b.tj || a.ti - b.ti)
  return candidates
    .slice(0, cap)
    .sort((a, b) => a.tj - b.tj || a.ti - b.ti)
    .map(({ ti, tj, border }) => {
      const variety = mix(seed ^ 0x9e3779b9, ti, tj)
      const roll = variety % 20
      const kind: DecorKind = border
        ? roll < 14
          ? 'tree'
          : roll < 17
            ? 'fruitTree'
            : 'bush'
        : roll < 9
          ? 'bush'
          : roll < 17
            ? 'flowers'
            : 'hay'
      // Jitter within the tile (never across its edge) so rows of trees don't look planted.
      const jitterI = (((variety >>> 8) & 0xff) / 0xff - 0.5) * 0.4
      const jitterJ = (((variety >>> 16) & 0xff) / 0xff - 0.5) * 0.4
      return { kind, i: ti + 0.5 + jitterI, j: tj + 0.5 + jitterJ, seed: variety }
    })
}
