import { and, count, eq, inArray } from 'drizzle-orm'
import type { InferSelectModel } from 'drizzle-orm'
import {
  DEFAULT_PUBLIC_VOICE_ID,
  publicVoiceBytes,
  renderProfileAlone,
  type PublicVoiceProfile,
  type PublicVoiceProfileJson,
  type PublicVoiceSurfaces,
} from '@ficus/shared'
import { db, publicVoices, settings, squads } from '../db'
import { eventEmitter } from '../lib/infra/event-emitter'
import { ReadGeneration } from '../lib/infra/read-generation'

export type PublicVoiceRow = InferSelectModel<typeof publicVoices>

/**
 * The admin's choice of instance default, in the plain settings table. Config sync never writes
 * it; no row means the shipped `default` profile.
 */
export const INSTANCE_DEFAULT_VOICE_SETTING_KEY = 'public-voice:instance-default'

export interface UpsertPublicVoiceInput {
  id: string
  name: string
  description?: string | null
  base: string
  surfaces?: PublicVoiceSurfaces
}

/** Everything one load reads; cached and replaced as a whole. */
interface LoadedVoices {
  all: PublicVoice[]
  byId: Map<string, PublicVoice>
  /** The chosen instance default id; null means the shipped `default`. */
  chosenDefaultId: string | null
  at: number
}

/**
 * A named voice profile (see docs/wiki/public-voice.md). Cached like
 * SharedPrompt: runners resolve the voice on every turn. The API and worker
 * processes each hold a cache; every write clears both (see `invalidateCache`).
 */
export class PublicVoice implements PublicVoiceRow {
  declare id: string
  declare name: string
  declare description: string | null
  declare base: string
  declare surfaces: PublicVoiceSurfaces
  declare yamlTemplate: unknown
  declare yamlFieldOverrides: unknown
  declare disabled: boolean
  declare createdAt: Date
  declare updatedAt: Date

  private static cached: LoadedVoices | null = null
  private static cacheTimeout = 60_000
  private static reads = new ReadGeneration()

  constructor(row: PublicVoiceRow) {
    Object.assign(this, row)
    this.surfaces = (row.surfaces as PublicVoiceSurfaces | null) ?? {}
  }

  /**
   * Drop this process's cache and tell the other Core process to drop its own: the API handles the
   * writes and the worker builds the prompts. The event is best effort; a missed one costs at most
   * `cacheTimeout`.
   */
  static invalidateCache(): void {
    this.dropLocalCache()
    eventEmitter.emit('publicVoices.changed', {})
  }

  /** This process only; `publicVoices.changed` from either process calls it. */
  static dropLocalCache(): void {
    this.reads.invalidate()
    this.cached = null
  }

  /**
   * Profiles are few, so a missing or expired cache reloads them all. Callers use the returned
   * voices, not `cached`: a load that a change overtook is not cached.
   */
  private static async load(): Promise<LoadedVoices> {
    if (this.cached && Date.now() - this.cached.at < this.cacheTimeout) return this.cached
    const isCurrent = this.reads.start()
    const [rows, [choice]] = await Promise.all([
      db.select().from(publicVoices).orderBy(publicVoices.id),
      db.select({ value: settings.value }).from(settings).where(eq(settings.key, INSTANCE_DEFAULT_VOICE_SETTING_KEY)),
    ])
    const all = rows.map((row) => new PublicVoice(row))
    const loaded: LoadedVoices = {
      all,
      byId: new Map(all.map((item) => [item.id, item])),
      chosenDefaultId: choice?.value || null,
      at: Date.now(),
    }
    if (isCurrent()) this.cached = loaded
    return loaded
  }

  static async list(options: { includeDisabled?: boolean } = {}): Promise<PublicVoice[]> {
    const { all } = await this.load()
    return options.includeDisabled ? all : all.filter((item) => !item.disabled)
  }

  /** Runners call this every turn. */
  static async find(id: string): Promise<PublicVoice | null> {
    return (await this.load()).byId.get(id) ?? null
  }

  /**
   * The shipped `default` profile, disabled or not; null if it was never synced. It is the instance
   * default unless an admin chose another (`instanceDefaultId`), and always the fallback.
   */
  static findDefault(): Promise<PublicVoice | null> {
    return this.find(DEFAULT_PUBLIC_VOICE_ID)
  }

  /** The id of the profile chosen as the instance default, whether or not it is usable. */
  static async instanceDefaultId(): Promise<string> {
    return (await this.load()).chosenDefaultId ?? DEFAULT_PUBLIC_VOICE_ID
  }

  /**
   * Choose the instance default. Choosing the shipped `default` removes the stored choice. Callers
   * check that the profile exists and is enabled. Invalidates the cache, so every squad on the
   * instance default picks the change up on its next prompt.
   */
  static async setInstanceDefaultId(id: string, updatedBy?: string | null): Promise<void> {
    if (id === DEFAULT_PUBLIC_VOICE_ID) {
      await db.delete(settings).where(eq(settings.key, INSTANCE_DEFAULT_VOICE_SETTING_KEY))
    } else {
      const values = { value: id, updatedAt: new Date(), updatedBy: updatedBy ?? null }
      await db
        .insert(settings)
        .values({ key: INSTANCE_DEFAULT_VOICE_SETTING_KEY, ...values })
        .onConflictDoUpdate({ target: settings.key, set: values })
    }
    this.invalidateCache()
  }

  /** Insert-only person-created profiles. A concurrent id collision must never overwrite a draft. */
  static async create(input: UpsertPublicVoiceInput): Promise<PublicVoice | null> {
    const [row] = await db
      .insert(publicVoices)
      .values({
        id: input.id,
        name: input.name,
        description: input.description ?? null,
        base: input.base,
        surfaces: input.surfaces ?? {},
      })
      .onConflictDoNothing({ target: publicVoices.id })
      .returning()
    if (!row) return null
    this.invalidateCache()
    return new PublicVoice(row)
  }

  static async upsert(input: UpsertPublicVoiceInput): Promise<PublicVoice> {
    const hasDescription = Object.hasOwn(input, 'description')
    const surfaces = input.surfaces ?? {}
    await db
      .insert(publicVoices)
      .values({ id: input.id, name: input.name, description: input.description ?? null, base: input.base, surfaces })
      .onConflictDoUpdate({
        target: publicVoices.id,
        set: {
          name: input.name,
          ...(hasDescription ? { description: input.description ?? null } : {}),
          base: input.base,
          surfaces,
          updatedAt: new Date(),
        },
      })
    this.invalidateCache()
    return (await this.find(input.id))!
  }

  static async setDisabled(id: string, disabled: boolean): Promise<void> {
    await db.update(publicVoices).set({ disabled, updatedAt: new Date() }).where(eq(publicVoices.id, id))
    this.invalidateCache()
  }

  /**
   * Deletes the profile; assigned squads fall back to the instance default (on delete set null).
   * Deleting the chosen instance default also clears that choice, so the shipped `default` applies.
   */
  static async delete(id: string): Promise<void> {
    await db.transaction(async (tx) => {
      await tx.delete(publicVoices).where(eq(publicVoices.id, id))
      await tx.delete(settings).where(and(eq(settings.key, INSTANCE_DEFAULT_VOICE_SETTING_KEY), eq(settings.value, id)))
    })
    this.invalidateCache()
  }

  /** Number of squads assigned to each profile id (absent ids have none). */
  static async assignedSquadCounts(ids?: string[]): Promise<Map<string, number>> {
    const rows = await db
      .select({ id: squads.publicVoiceId, n: count() })
      .from(squads)
      .where(ids ? inArray(squads.publicVoiceId, ids) : undefined)
      .groupBy(squads.publicVoiceId)
    const result = new Map<string, number>()
    for (const row of rows) if (row.id) result.set(row.id, Number(row.n))
    return result
  }

  toProfile(): PublicVoiceProfile {
    return {
      id: this.id,
      name: this.name,
      description: this.description,
      base: this.base,
      surfaces: this.surfaces ?? {},
      disabled: this.disabled,
    }
  }

  toJson(): PublicVoiceProfileJson {
    const profile = this.toProfile()
    return {
      ...profile,
      hasTemplate: this.yamlTemplate != null,
      yamlFieldOverrides: (this.yamlFieldOverrides as string[] | null) ?? [],
      bytes: publicVoiceBytes(renderProfileAlone(profile)),
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
    }
  }
}

// Both Core processes load this entity, so each drops its cache when either one writes a voice. The
// emitter also delivers this process's own events here; clearing twice is harmless.
eventEmitter.on('publicVoices.changed', () => PublicVoice.dropLocalCache())
