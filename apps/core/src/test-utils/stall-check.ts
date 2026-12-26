import { eq } from 'drizzle-orm'
import { agents, db, inbox } from '../db'
import { getSquadDemandSnapshots } from '../services/fleet-alerts/demand'

/** Whether the stall check counts this agent mail while it is undelivered: what the squad's demand loses without it. */
export async function stallCheckCounts(messageId: string, now = new Date()): Promise<boolean> {
  const [message] = await db.select().from(inbox).where(eq(inbox.id, messageId))
  const [recipient] = await db.select().from(agents).where(eq(agents.id, message!.recipientId))
  const demand = async (deliveredAt: Date | null) => {
    await db.update(inbox).set({ readAt: null, deliveredAt }).where(eq(inbox.id, messageId))
    return (await getSquadDemandSnapshots({ now })).get(recipient!.squadId!)!.count
  }
  try {
    return (await demand(null)) - (await demand(now)) === 1
  } finally {
    const { readAt, deliveredAt } = message!
    await db.update(inbox).set({ readAt, deliveredAt }).where(eq(inbox.id, messageId))
  }
}
