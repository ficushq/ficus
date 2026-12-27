import type { SQL } from 'drizzle-orm'
import { db } from '../../db'
import { sessions } from '../../db/schema'
import { announceEnded } from './access-events'

/** Ends the browser sessions matching `where`, and at once every connection they opened. Returns how many. */
export async function endSessions(where: SQL): Promise<number> {
  const ended = await db.delete(sessions).where(where).returning({ id: sessions.id })
  void announceEnded(
    'session',
    ended.map((session) => session.id)
  )
  return ended.length
}
