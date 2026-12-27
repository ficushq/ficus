import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { websocket } from '@hono/bun'
import { eq } from 'drizzle-orm'
import { app } from '../../index'
import { db } from '../../db'
import { agents, executions, roleAssignments, sessions, squads, systemTokens, users } from '../../db/schema'
import { User } from '../../entities/User'
import { Squad } from '../../entities/Squad'
import {
  assignRole,
  authHeaders,
  cleanupTestRbac,
  createTestAdmin,
  createTestRole,
  createTestUser,
  type TestUser,
} from '../../test-utils/rbac'
import { connectionRegistry } from '../auth/connection-registry'
import { resolveTokenContext } from '../auth/resolve-token'
import { createSystemToken } from '../auth/system-tokens'
import * as liveActivity from '../push/live-activity'
import { terminalManager } from '../sandbox/docker/terminal'
import * as sandboxes from '../sandbox/ensure'
import { getWorkerUrl } from '../worker'
import { wsManager } from './manager'

/*
 * Real sockets and streams through the real app: what happens to an open connection when the
 * account, session, token or role behind it ends. Nothing here waits on a clock: a socket has
 * "settled" when it closed or answered a ping sent after everything else.
 */

const PREFIX = `access-ends-${crypto.randomUUID().slice(0, 8)}`
const squadId = crypto.randomUUID()
let server: ReturnType<typeof Bun.serve>
let admin: TestUser

beforeAll(async () => {
  server = Bun.serve({ port: 0, fetch: app.fetch, websocket })
  await db.insert(squads).values({ id: squadId, name: PREFIX, purpose: 'access' })
})
beforeEach(async () => {
  admin = await createTestAdmin({ prefix: PREFIX, canonicalAdmin: true })
})
afterEach(() => cleanupTestRbac(PREFIX))
afterAll(async () => {
  await db.delete(squads).where(eq(squads.id, squadId))
  await server.stop(true)
})

type Closed = { code: number; reason: string }

/** Opens a socket and records what it receives. `hello` is sent as soon as it opens, as every client does. */
async function open(path: string, token: string | null, hello?: object) {
  const url = new URL(path, `ws://localhost:${server.port}`)
  if (token) url.searchParams.set('token', token)
  // The system log socket takes a header, the others the query.
  const socket = new WebSocket(url, { headers: token ? authHeaders(token) : {} } as never)
  const frames: any[] = []
  const checks = new Set<() => void>()
  let closed: Closed | null = null
  const changed = () => [...checks].forEach((check) => check())
  const until = <T>(find: () => T | null | undefined | false) =>
    new Promise<T>((resolve) => {
      const check = () => {
        const found = find()
        if (!found) return
        checks.delete(check)
        resolve(found)
      }
      checks.add(check)
      check()
    })
  socket.onmessage = (event) => {
    frames.push(JSON.parse(String(event.data)))
    changed()
  }
  socket.onclose = ({ code, reason }) => {
    closed = { code, reason }
    changed()
  }
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => {
      if (hello) socket.send(JSON.stringify(hello))
      resolve()
    }
    socket.onerror = () => reject(new Error('the socket did not open'))
  })
  const pongs = () => frames.filter((frame) => frame.type === 'pong').length
  return {
    frames,
    received: (match: (frame: any) => boolean) => until(() => frames.find(match)),
    closed: () => until(() => closed),
    /** Null while the socket is open, once everything sent to it so far has arrived. */
    async settled(): Promise<Closed | null> {
      const before = pongs()
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'ping' }))
      await until(() => closed || pongs() > before)
      return closed
    },
    close: () => socket.close(),
  }
}

async function squadEvents(token: string) {
  const socket = await open('/ws', token, { type: 'subscribe', topic: 'squads' })
  await socket.received((frame) => frame.type === 'subscribed')
  return socket
}

/** Sends a squad event; the count of those a socket got is what it was still allowed to hear. */
const sendSquadEvent = () => wsManager.broadcast('squads', 'squad.updated', { squadId })
const heard = (socket: { frames: any[] }) => socket.frames.filter((frame) => frame.event === 'squad.updated').length

const request = (path: string, token: string, method = 'GET') =>
  app.request(path, { method, headers: authHeaders(token) })

async function member(permissions: string[] = ['squads:read']) {
  const user = await createTestUser({ prefix: PREFIX })
  const role = await createTestRole({ prefix: PREFIX, permissions })
  const assignmentId = await assignRole({ userId: user.id, roleId: role.id, scope: 'system' })
  return { ...user, assignmentId }
}

describe('an open event socket', () => {
  test('closes when its account is disabled, and HTTP refuses the same session', async () => {
    const user = await member()
    const socket = await squadEvents(user.token)
    await sendSquadEvent()
    expect(await socket.settled()).toBeNull()
    expect(heard(socket)).toBe(1)

    expect((await request(`/api/users/${user.id}/disable`, admin.token, 'PATCH')).status).toBe(200)
    await sendSquadEvent()
    expect(await socket.settled()).toEqual({ code: 4401, reason: 'This account can no longer sign in.' })
    expect(heard(socket)).toBe(1)
    expect((await request('/api/auth/validate', user.token)).status).toBe(401)
  })

  test('closes when its account is deleted, without waiting for push requests', async () => {
    const user = await member()
    const socket = await squadEvents(user.token)
    const push = Promise.withResolvers<void>()
    const ending = spyOn(liveActivity, 'endLiveActivitiesForUser').mockImplementation(() => push.promise as never)
    try {
      const deleting = request(`/api/users/${user.id}`, admin.token, 'DELETE')
      expect(await socket.closed()).toEqual({ code: 4401, reason: 'This account can no longer sign in.' })
      expect(ending).toHaveBeenCalledTimes(1)
      push.resolve()
      expect((await deleting).status).toBe(204)
    } finally {
      push.resolve()
      ending.mockRestore()
    }
  })

  test('closes when its system token is revoked, and HTTP refuses the token', async () => {
    const { token, record } = await createSystemToken({ name: PREFIX, scopes: ['squads:read'] })
    try {
      const socket = await squadEvents(token)
      expect((await request(`/api/system-tokens/${record.id}`, admin.token, 'DELETE')).status).toBe(200)
      await sendSquadEvent()
      expect(await socket.settled()).toEqual({ code: 4401, reason: 'This access token was revoked or has expired.' })
      expect(heard(socket)).toBe(0)
      expect((await request('/api/squads', token)).status).toBe(401)
    } finally {
      await db.delete(systemTokens).where(eq(systemTokens.id, record.id))
    }
  })

  test('closes on sign-out and on an administrator ending the session, never the person’s other session', async () => {
    const user = await member()
    const person = (await User.findById(user.id))!
    const otherToken = await person.createSession()
    const thirdToken = await person.createSession()
    const [signedOut, revoked, other] = [
      await squadEvents(user.token),
      await squadEvents(thirdToken),
      await squadEvents(otherToken),
    ]
    const ended = { code: 4401, reason: 'Your session ended. Sign in again.' }

    expect((await request('/api/auth/logout', user.token, 'POST')).status).toBe(200)
    expect(await signedOut.settled()).toEqual(ended)
    expect(await revoked.settled()).toBeNull()

    const list = (await (await request(`/api/users/${user.id}/sessions`, admin.token)).json()) as {
      id: string
      createdAt: string
    }[]
    const { credential } = (await resolveTokenContext(thirdToken))!
    expect(list.map(({ id }) => id)).toContain(credential!.id)
    await request(`/api/users/${user.id}/sessions/${credential!.id}`, admin.token, 'DELETE')
    expect(await revoked.settled()).toEqual(ended)

    await sendSquadEvent()
    expect(await other.settled()).toBeNull()
    expect(heard(other)).toBe(1)
    expect((await request('/api/auth/validate', thirdToken)).status).toBe(401)
    expect((await request('/api/auth/validate', otherToken)).status).toBe(200)
    other.close()
  })

  test('a ticket passes on the session that asked for it', async () => {
    const user = await member()
    const { ticket } = (await (await request('/api/auth/ws-ticket', user.token, 'POST')).json()) as { ticket: string }
    const socket = await open(`/ws?ticket=${ticket}`, null, { type: 'subscribe', topic: 'squads' })
    await socket.received((frame) => frame.type === 'subscribed')
    await request('/api/auth/logout', user.token, 'POST')
    expect((await socket.settled())?.code).toBe(4401)
  })

  test('stays open but hears nothing more when its role is removed', async () => {
    const user = await member()
    const socket = await squadEvents(user.token)
    await sendSquadEvent()
    await request(`/api/users/${user.id}/roles/${user.assignmentId}`, admin.token, 'DELETE')
    await sendSquadEvent()
    expect(await socket.settled()).toBeNull()
    expect(heard(socket)).toBe(1)
    socket.close()
  })

  test('the periodic check finds changes nobody announced', async () => {
    const [expired, disabled, demoted] = [await member(), await member(), await member(['system:logs'])]
    const { token, record } = await createSystemToken({ name: PREFIX, scopes: ['squads:read'] })
    try {
      const sockets = {
        expired: await squadEvents(expired.token),
        disabled: await squadEvents(disabled.token),
        system: await squadEvents(token),
        demoted: await open('/ws/system/logs?search=message&follow=false', demoted.token),
        unaffected: await squadEvents(admin.token),
      }
      await sockets.demoted.received((frame) => frame.type === 'search-ready')
      const past = new Date(Date.now() - 1000)
      await db.update(sessions).set({ expiresAt: past }).where(eq(sessions.id, expired.sessionId))
      await db.update(users).set({ disabledAt: past }).where(eq(users.id, disabled.id))
      await db.update(systemTokens).set({ revokedAt: past }).where(eq(systemTokens.id, record.id))
      await db.delete(roleAssignments).where(eq(roleAssignments.id, demoted.assignmentId))

      wsManager.refreshAccess()
      await connectionRegistry.recheck()

      expect(await sockets.expired.closed()).toEqual({ code: 4401, reason: 'Your session ended. Sign in again.' })
      expect(await sockets.disabled.closed()).toEqual({ code: 4401, reason: 'This account can no longer sign in.' })
      expect((await sockets.system.closed()).code).toBe(4401)
      expect(await sockets.demoted.closed()).toEqual({ code: 4403, reason: 'You no longer have access to this.' })
      expect(await sockets.unaffected.settled()).toBeNull()
      sockets.unaffected.close()
    } finally {
      await db.delete(systemTokens).where(eq(systemTokens.id, record.id))
    }
  })
})

describe('connections authorized only when they open', () => {
  test('a log socket closes when the role that allowed it is removed', async () => {
    const user = await member(['system:logs'])
    const socket = await open('/ws/system/logs?search=message&follow=false', user.token)
    await socket.received((frame) => frame.type === 'search-ready')
    await request(`/api/users/${user.id}/roles/${user.assignmentId}`, admin.token, 'DELETE')
    expect(await socket.closed()).toEqual({ code: 4403, reason: 'You no longer have access to this.' })
  })

  test('a terminal closes, and a shell still starting is not opened for it', async () => {
    const user = await member(['terminal:access'])
    const found = Promise.withResolvers<Squad | null>()
    const looking = Promise.withResolvers<void>()
    const find = spyOn(Squad, 'find').mockImplementation(() => {
      looking.resolve()
      return found.promise
    })
    const ensure = spyOn(sandboxes, 'ensureSquadSandbox').mockResolvedValue('/workspace')
    const create = spyOn(terminalManager, 'createSession').mockRejectedValue(new Error('opened a shell'))
    try {
      const socket = await open(`/ws/terminal?sandboxId=squad_${squadId}`, user.token)
      await looking.promise
      const removed = await request(`/api/users/${user.id}/roles/${user.assignmentId}`, admin.token, 'DELETE')
      expect(removed.status).toBe(204)
      expect(await socket.closed()).toEqual({ code: 4403, reason: 'You no longer have access to this.' })
      const ensured = Promise.withResolvers<string>()
      ensure.mockImplementation(async () => {
        // The handler resumes in the microtasks after this resolves; setImmediate runs after them.
        setImmediate(() => ensured.resolve('done'))
        return '/workspace'
      })
      found.resolve({ id: squadId } as Squad)
      await ensured.promise
      expect(create).not.toHaveBeenCalled()
    } finally {
      found.resolve(null)
      find.mockRestore()
      ensure.mockRestore()
      create.mockRestore()
    }
  })

  test('a streamed response ends when its session or its role ends', async () => {
    const [agent] = await db.insert(agents).values({ agentTypeId: 'engineer', squadId }).returning()
    const [execution] = await db.insert(executions).values({ agentId: agent!.id, status: 'running' }).returning()
    const realFetch = globalThis.fetch
    const worker = spyOn(globalThis, 'fetch').mockImplementation(((url: string, init?: RequestInit) =>
      String(url).startsWith(getWorkerUrl())
        ? Promise.resolve(
            new Response(
              new ReadableStream({
                start: (controller) => controller.enqueue(new TextEncoder().encode('event: ping\ndata: {}\n\n')),
              })
            )
          )
        : realFetch(url, init)) as typeof fetch)
    try {
      for (const path of ['stream', `executions/${execution!.id}/stream`]) {
        const url = `/api/agents/${agent!.id}/${path}`
        for (const end of ['session', 'role'] as const) {
          const user = await member(['agents:read'])
          const reader = (await request(url, user.token)).body!.getReader()
          expect((await reader.read()).done).toBe(false)
          if (end === 'session') await request('/api/auth/logout', user.token, 'POST')
          else await request(`/api/users/${user.id}/roles/${user.assignmentId}`, admin.token, 'DELETE')
          while (!(await reader.read()).done);
          expect((await request(url, user.token)).status).toBe(end === 'session' ? 401 : 403)
        }
      }
    } finally {
      worker.mockRestore()
      await db.delete(agents).where(eq(agents.id, agent!.id))
    }
  })
})
