import { expect, spyOn, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import type { Squad } from '../../entities/Squad'
import { terminalManager } from '../sandbox/docker/terminal'
import { createTerminalWebSocketHandlers, type TerminalSandboxDeps } from './terminal'

test('opens no shell for a terminal that closed while its sandbox started', async () => {
  const started = Promise.withResolvers<string>()
  const deps = {
    findSquad: async () => ({}) as Squad,
    ensureSquad: () => started.promise,
  } as Partial<TerminalSandboxDeps> as TerminalSandboxDeps
  const create = spyOn(terminalManager, 'createSession').mockRejectedValue(new Error('opened a shell'))
  try {
    const ws = { raw: { close() {}, send() {} } } as any
    const handlers = createTerminalWebSocketHandlers(`squad_${randomUUID()}`, null, 'test', deps)
    const opening = handlers.onOpen?.({} as any, ws)
    handlers.onClose?.({} as any, ws)
    started.resolve('/workspace')
    await opening
    expect(create).not.toHaveBeenCalled()
  } finally {
    create.mockRestore()
  }
})
