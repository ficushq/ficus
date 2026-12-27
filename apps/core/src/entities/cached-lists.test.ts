import { afterAll, describe, expect, spyOn, test } from 'bun:test'
import { like } from 'drizzle-orm'
import { agentTypes, db, publicVoices, sharedPrompts, skills, squadPresets } from '../db'
import { holdNextSelects } from '../test-utils/held-select'
import { AgentType } from './AgentType'
import { PublicVoice } from './PublicVoice'
import { SharedPrompt } from './SharedPrompt'
import { Skill } from './Skill'
import { SquadPreset } from './SquadPreset'

const prefix = `cached-lists-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

afterAll(async () => {
  for (const table of [agentTypes, publicVoices, sharedPrompts, skills, squadPresets]) {
    await db.delete(table).where(like(table.id, `${prefix}%`))
  }
  for (const entity of [AgentType, PublicVoice, SharedPrompt, Skill, SquadPreset]) entity.invalidateCache()
})

type Read = (id: string) => Promise<string | null | undefined>

interface CachedEntity {
  name: string
  /** Selects one load runs. */
  selects?: number
  write: (id: string, text: string) => Promise<unknown>
  list: Read
  /** Reads of single rows, which store into the same cache as `list`. */
  finds: Record<string, Read>
}

const entities: CachedEntity[] = [
  {
    name: 'PublicVoice',
    selects: 2,
    write: (id, text) => PublicVoice.upsert({ id, name: id, base: text }),
    list: async (id) => (await PublicVoice.list()).find((item) => item.id === id)?.base,
    finds: { find: async (id) => (await PublicVoice.find(id))?.base },
  },
  {
    name: 'SharedPrompt',
    write: (id, text) => SharedPrompt.upsert({ id, name: id, content: text }),
    list: async (id) => (await SharedPrompt.list()).find((item) => item.id === id)?.content,
    finds: { find: async (id) => (await SharedPrompt.find(id))?.content },
  },
  {
    name: 'Skill',
    write: (id, text) => Skill.upsert({ id, name: id, content: text }),
    list: async (id) => (await Skill.list()).find((item) => item.id === id)?.content,
    finds: { find: async (id) => (await Skill.find(id))?.content },
  },
  {
    name: 'AgentType',
    write: (id, text) => AgentType.upsert({ id, name: id, systemPrompt: text }),
    list: async (id) => (await AgentType.list()).find((item) => item.id === id)?.systemPrompt,
    finds: {
      find: async (id) => (await AgentType.find(id))?.systemPrompt,
      findMany: async (id) => (await AgentType.findMany([id])).get(id)?.systemPrompt,
    },
  },
  {
    name: 'SquadPreset',
    write: (id, text) => SquadPreset.upsert({ id, name: id, purpose: text }),
    list: async (id) => (await SquadPreset.list()).find((item) => item.id === id)?.purpose,
    finds: { find: async (id) => (await SquadPreset.find(id))?.purpose },
  },
]

describe.each(entities)('$name cache', ({ name, selects = 1, write, list, finds }) => {
  const find = finds.find!

  /** Starts `read`, changes the row while the read holds the old one, then lets the read finish. */
  async function overtake(id: string, read: Read, afterChange?: () => Promise<unknown>) {
    await write(id, 'before')
    // PublicVoice.upsert reads the voice back, which fills the cache again.
    if (name === 'PublicVoice') PublicVoice.invalidateCache()
    const held = holdNextSelects(selects)
    try {
      const overtaken = read(id)
      await held.read
      await write(id, 'after')
      await afterChange?.()
      held.release()
      return await overtaken
    } finally {
      held.release()
    }
  }

  test('a list read before a change does not become the cache', async () => {
    const id = `${prefix}-list`
    expect(await overtake(id, list)).toBe('before')
    expect(await list(id)).toBe('after')
    expect(await find(id)).toBe('after')

    // The read after the change is cached as usual.
    const select = spyOn(db, 'select')
    try {
      expect(await list(id)).toBe('after')
      expect(await find(id)).toBe('after')
      expect(select).not.toHaveBeenCalled()
    } finally {
      select.mockRestore()
    }
  })

  test.each(Object.keys(finds))('%s before a change does not replace the newer cached row', async (finder) => {
    const id = `${prefix}-${finder.toLowerCase()}`
    expect(await overtake(id, finds[finder]!, () => list(id))).toBe('before')
    expect(await finds[finder]!(id)).toBe('after')
  })
})
