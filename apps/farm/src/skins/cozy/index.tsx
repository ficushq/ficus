import '@fontsource-variable/fredoka'
import '@fontsource-variable/nunito'
import './sprites.css'
import './theme.css'
import type { FarmSkin } from '../types'
import { cropFor, propFor, robotLookFor } from '../nostalgic/looks'
import {
  CozyBadge,
  CozyCompost,
  CozyCrates,
  CozyFarmhouse,
  CozyHut,
  CozyRack,
  CozyMailbox,
  CozySeedShed,
  CozyStand,
} from './sprites/Buildings'
import { CozyDecor } from './sprites/Decor'
import { CozyBoard, CozyGround, CozyPlot, CozySign, CozyYardBack, cozyYardFront } from './sprites/Ground'
import { CozyDefs } from './sprites/kit'
import { CozyPerson } from './sprites/Person'
import { cozyBadgeLift, CozyPlant } from './sprites/Plant'
import { COZY_AVATAR_VIEWBOX, CozyRobot } from './sprites/Robot'

/**
 * The Nostalgic farm made soft and bubbly: round shapes, glossy highlights and
 * no ink outlines, hedges and round trees, pastel robots with blushing cheeks.
 * Each robot and crop keeps its Nostalgic identity (the same look and crop per
 * agent and stream), so the two styles show the same farm.
 */
export const cozySkin: FarmSkin = {
  id: 'cozy',
  label: 'Cozy',
  className: 'g-skin-cozy',
  Defs: CozyDefs,
  Ground: CozyGround,
  YardBack: CozyYardBack,
  yardFront: cozyYardFront,
  Sign: CozySign,
  Board: CozyBoard,
  PlotGround: CozyPlot,
  Plant: ({ plot }) => <CozyPlant kind={cropFor(plot.stream.id)} state={plot.state} />,
  Badge: CozyBadge,
  badgeLift: (plot) => cozyBadgeLift(cropFor(plot.stream.id), plot.state),
  Robot: ({ placement, extra }) => (
    <CozyRobot
      look={robotLookFor(placement.agent, placement.role)}
      face={placement.face}
      prop={propFor(placement.role, placement.face)}
      helpers={placement.helpers}
      extra={extra}
      flip={placement.facing === 'left'}
    />
  ),
  Person: CozyPerson,
  Avatar: ({ agent, role, face }) => (
    <CozyRobot look={robotLookFor(agent, role)} face={face} prop={null} shadow={false} />
  ),
  avatarViewBox: COZY_AVATAR_VIEWBOX,
  Rack: CozyRack,
  Hut: ({ count, peek }) => <CozyHut count={count} peek={peek ? robotLookFor(peek.agent, peek.role) : undefined} />,
  Stand: ({ count, host }) => <CozyStand count={count} host={host ? robotLookFor(host.agent, host.role) : undefined} />,
  Farmhouse: CozyFarmhouse,
  // Its front door (i -0.12..0.3 on the wall at j 0.9), level with the ground: stepping stones, no porch.
  farmhouseDoor: { i: 0.09, j: 0.9, floor: 0, steps: [0.9, 0.9] },
  SeedShed: CozySeedShed,
  Mailbox: CozyMailbox,
  Crates: CozyCrates,
  Compost: CozyCompost,
  Decor: CozyDecor,
  boxes: {
    robot: [-24, -80, 48, 86],
    person: [-20, -64, 40, 68],
    plant: [-30, -72, 60, 84],
    sign: [-96, -64, 192, 70],
    board: [-35, -86, 70, 92],
    hut: [-58, -84, 116, 104],
    rack: [-30, -94, 60, 100],
    stand: [-56, -104, 112, 122],
    farmhouse: [-128, -170, 256, 220],
    seedShed: [-80, -96, 160, 124],
    mailbox: [-26, -90, 60, 96],
    crates: [-36, -36, 72, 46],
    compost: [-28, -28, 56, 36],
  },
  worldPad: { top: 190, side: 60, bottom: 40 },
}
