/**
 * CLI test setup. Preload this before CLI tests so output and client mocks
 * are registered before any command modules are imported.
 */
import { afterEach, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

// Every test runs in a scratch home. The CLI keeps its registry, auth store and identity under
// ~/.ficus, and a test that forgets to pass its own path would otherwise change the real one
// (see test-home.test.ts). An inherited registry override is dropped for the same reason.
const scratchHome = mkdtempSync(join(os.tmpdir(), 'ficus-cli-test-home-'))
process.env.HOME = scratchHome
delete process.env.FICUS_LOCAL_SERVER_STATE
// Inside an agent's bash tool call FICUS_TOOL_CALL_KEY is set, and the CLI then derives an
// idempotency key or default request ID for every create it sends. Tests must see the same request
// bodies there as in CI, so the key is dropped; tests of that behaviour set it themselves.
delete process.env.FICUS_TOOL_CALL_KEY
process.on('exit', () => rmSync(scratchHome, { recursive: true, force: true }))
// Bun reads HOME once at startup, so os.homedir() is replaced as well.
const scratchOs = { ...os, homedir: () => scratchHome }
mock.module('node:os', () => ({ ...scratchOs, default: scratchOs }))
mock.module('os', () => ({ ...scratchOs, default: scratchOs }))

const isJsonMode = mock(() => false)
const isQuietMode = mock(() => false)
// mock.restore() restores spies, but does not reset mockReturnValue on module
// mocks. A JSON-mode test otherwise suppresses tables in unrelated files.
afterEach(() => {
  isJsonMode.mockReset().mockReturnValue(false)
  isQuietMode.mockReset().mockReturnValue(false)
})

mock.module('./output', () => ({
  output: mock(() => {}),
  outputTable: mock(() => {}),
  outputError: mock(() => {}),
  isJsonMode,
  isQuietMode,
  setOutputOptions: mock(() => {}),
}))

// Idempotent POSTs delegate to the apiPost mock by default, so command tests can keep
// asserting a create's path and body on apiPost and still inspect the key and budget here.
const apiPostMock = mock((_path: string, _body?: unknown): Promise<unknown> => Promise.resolve({}))
mock.module('./client', () => ({
  apiGet: mock(() => Promise.resolve({})),
  apiGetList: mock(() => Promise.resolve([])),
  apiPostResponse: mock(() => Promise.resolve(Response.json({}))),
  apiPost: apiPostMock,
  apiPostIdempotent: mock((path: string, body: unknown) => apiPostMock(path, body)),
  IdempotentRequestIncompleteError: class IdempotentRequestIncompleteError extends Error {
    constructor(
      readonly reason: 'timeout' | 'retries',
      readonly idempotencyKey: string,
      readonly timeoutMs: number,
      readonly cause?: unknown
    ) {
      super(
        reason === 'timeout' ? `No answer within ${Math.round(timeoutMs / 1000)} seconds` : 'The request kept failing'
      )
    }
  },
  apiPatch: mock(() => Promise.resolve({})),
  apiPut: mock(() => Promise.resolve({})),
  apiDelete: mock(() => Promise.resolve({})),
  apiGetRaw: mock(() => Promise.resolve(new Response(''))),
  apiFetch: mock(() => Promise.resolve(new Response(''))),
  apiPostForm: mock(() => Promise.resolve({})),
  apiPostSSE: mock(() => Promise.resolve()),
}))
