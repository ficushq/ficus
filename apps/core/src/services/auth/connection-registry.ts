import { createPeriodicRunner, type PeriodicRunner } from '../../lib/infra/PeriodicRunner'
import { createLogger } from '../../lib/infra/logger'
import { onLocalAccessChange, onPeerAccessChange, type AccessChange, type EndedSubject } from './access-events'
import {
  CONNECTION_ENDS,
  findEndedConnections,
  type ConnectionEnd,
  type FindEndedConnections,
} from './connection-checks'
import type { AuthContext } from './resolve-token'

const log = createLogger('connection-registry')

/**
 * How often every open connection is checked against the database, whatever changed it. Changes
 * end connections at once through access-events.ts; this bounds a change nobody announced (a direct
 * database edit, a maintenance command, an event lost between Core's processes).
 */
export const CONNECTION_RECHECK_INTERVAL_MS = 30_000

/** The longest delay setTimeout accepts; a session outlives it, so its timer is set again. */
const MAX_TIMER_MS = 2 ** 31 - 1

export interface ConnectionHandle {
  dispose(): void
  isActive(): boolean
}

export interface ConnectionOptions {
  /**
   * Whether the credential may still reach what this connection shows, for one that is authorized
   * only when it opens (a terminal, a log, a stream). Asked again whenever permissions change.
   */
  authorize?: () => Promise<boolean>
}

interface ConnectionRecord extends ConnectionOptions {
  auth: AuthContext
  state: 'pending' | 'active' | 'ended'
  terminate: (end: ConnectionEnd) => void
  cancelExpiry?: () => void
}

export interface ConnectionRegistryDeps {
  findEnded: FindEndedConnections
  createRunner: typeof createPeriodicRunner
  now: () => number
  /** Runs `task` after `ms`; returns how to cancel it. */
  schedule: (task: () => void, ms: number) => () => void
  /** Subscribes to changes made in the other process. */
  onPeerChange: typeof onPeerAccessChange
}

const defaultDeps: ConnectionRegistryDeps = {
  findEnded: findEndedConnections,
  createRunner: createPeriodicRunner,
  now: Date.now,
  schedule(task, ms) {
    const timer = setTimeout(task, ms)
    timer.unref?.()
    return () => clearTimeout(timer)
  },
  onPeerChange: onPeerAccessChange,
}

/** The ids of one connection an ended subject is matched against. */
function subjectId(auth: AuthContext, subject: EndedSubject): string | null | undefined {
  if (subject === 'user') return 'userId' in auth.identity ? auth.identity.userId : null
  if (subject === 'device') return auth.deviceTokenId
  return auth.credential?.kind === subject ? auth.credential.id : null
}

const END_OF: Record<EndedSubject, ConnectionEnd> = {
  user: CONNECTION_ENDS.account,
  session: CONNECTION_ENDS.session,
  device: CONNECTION_ENDS.device,
  'agent-token': CONNECTION_ENDS.token,
  'system-token': CONNECTION_ENDS.token,
}

/**
 * Every long-lived connection this process holds open, with the credential that opened it, so it
 * ends when the credential or its access does. It holds row ids only, never a token or its hash.
 */
export class ConnectionRegistry {
  private readonly records = new Set<ConnectionRecord>()
  private readonly deps: ConnectionRegistryDeps
  private runner: PeriodicRunner | null = null
  private unlisten: (() => Promise<void>) | null = null
  private stopping = false

  constructor(deps: Partial<ConnectionRegistryDeps> = {}) {
    this.deps = { ...defaultDeps, ...deps }
  }

  /**
   * Admits a connection after checking its credential again: it may have ended between the check
   * that let the request in and this call. `terminate` runs at most once, never after `dispose`.
   */
  async register(
    auth: AuthContext,
    terminate: (end: ConnectionEnd) => void,
    options: ConnectionOptions = {}
  ): Promise<ConnectionHandle> {
    const record: ConnectionRecord = { ...options, auth, state: 'pending', terminate }
    const handle: ConnectionHandle = {
      dispose: () => this.remove(record),
      isActive: () => record.state === 'active',
    }
    if (this.stopping) {
      this.end(record, CONNECTION_ENDS.restarting)
      return handle
    }
    this.records.add(record)
    try {
      const [ended] = await this.deps.findEnded([auth])
      if (ended) this.end(record, ended)
      else if (record.authorize && !(await record.authorize())) this.end(record, CONNECTION_ENDS.access)
    } catch (error) {
      log.error('Could not check a new connection; closing it:', error)
      this.end(record, CONNECTION_ENDS.unavailable)
    }
    // Ended or disposed while the checks ran, or by them.
    if (record.state !== 'pending') return handle
    record.state = 'active'
    this.scheduleExpiry(record)
    return handle
  }

  /** Acts on a change: what ended closes before this returns, and changed permissions are asked again. */
  apply(change: AccessChange): void {
    if (change.kind === 'permissions') {
      void this.recheckPermissions()
      return
    }
    const ids = new Set(change.ids)
    for (const record of [...this.records]) {
      const id = subjectId(record.auth, change.subject)
      if (id && ids.has(id)) this.end(record, END_OF[change.subject])
    }
  }

  /** Asks every connection that is authorized only at opening whether it still is. */
  async recheckPermissions(): Promise<void> {
    await Promise.all(
      [...this.records].map(async (record) => {
        if (!record.authorize) return
        try {
          if (!(await record.authorize())) this.end(record, CONNECTION_ENDS.access)
        } catch (error) {
          log.warn('Could not check the access of an open connection; will retry:', error)
        }
      })
    )
  }

  /** The periodic check of every credential and permission. A failed read keeps connections until the next one. */
  async recheck(): Promise<void> {
    const records = [...this.records]
    if (!records.length) return
    const ended = await this.deps.findEnded(records.map((record) => record.auth))
    records.forEach((record, index) => {
      const end = ended[index]
      if (end) this.end(record, end)
    })
    await this.recheckPermissions()
  }

  /** Both hooks let the event socket refresh what it cached about access, before connections are asked again. */
  async start(hooks: { onPeerPermissionsChanged?: () => void; beforeRecheck?: () => void } = {}): Promise<void> {
    if (this.runner || this.stopping) return
    this.unlisten = await this.deps.onPeerChange((change) => {
      if (change.kind === 'permissions') hooks.onPeerPermissionsChanged?.()
      this.apply(change)
    })
    this.runner = this.deps.createRunner({
      name: 'connection-access-recheck',
      intervalMs: CONNECTION_RECHECK_INTERVAL_MS,
      runImmediately: false,
      task: async () => {
        if (!this.records.size) return
        hooks.beforeRecheck?.()
        await this.recheck()
      },
    })
    this.runner.start()
  }

  /** Core is stopping: every connection closes as a restart, so clients come back instead of signing out. */
  async stop(): Promise<void> {
    this.stopping = true
    for (const record of [...this.records]) this.end(record, CONNECTION_ENDS.restarting)
    const { runner, unlisten } = this
    this.runner = null
    this.unlisten = null
    await runner?.stop()
    await unlisten?.()
  }

  /** How many open connections belong to one account, session, device or token. */
  connectionCount(subject: EndedSubject, id: string): number {
    return [...this.records].filter((record) => subjectId(record.auth, subject) === id).length
  }

  private scheduleExpiry(record: ConnectionRecord): void {
    const expiresAt = record.auth.credential?.expiresAt?.getTime()
    if (expiresAt === undefined) return
    const remaining = expiresAt - this.deps.now()
    if (remaining <= 0) {
      this.end(record, record.auth.credential?.kind === 'session' ? CONNECTION_ENDS.session : CONNECTION_ENDS.token)
      return
    }
    record.cancelExpiry = this.deps.schedule(() => this.scheduleExpiry(record), Math.min(remaining, MAX_TIMER_MS))
  }

  private remove(record: ConnectionRecord): void {
    record.state = 'ended'
    record.cancelExpiry?.()
    this.records.delete(record)
  }

  private end(record: ConnectionRecord, end: ConnectionEnd): void {
    if (record.state === 'ended') return
    this.remove(record)
    try {
      record.terminate(end)
    } catch (error) {
      // One connection that cannot close must not keep the others open.
      log.warn('Closing a connection failed:', error)
    }
  }
}

export const connectionRegistry = new ConnectionRegistry()

// At load, not at start(): a change in this process always reaches its own connections.
onLocalAccessChange((change) => connectionRegistry.apply(change))
