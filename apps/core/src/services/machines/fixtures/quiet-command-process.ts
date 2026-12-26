/**
 * Core's side of quiet-command.integration.test.ts, in its own process because
 * Bun reads its fetch idle limit (BUN_CONFIG_HTTP_IDLE_TIMEOUT) only at startup.
 * Prints one JSON object with the outcome and duration of every scenario.
 */
import { readFileSync } from 'node:fs'
import { createHttpBashOperations, type SandboxToolsManager } from '../../../tools/sandbox-tools'
import { SandboxClient, type BashResponse } from '../../sandbox/client/http-client'
import { getSecretStore } from '../../secrets'
import type { Machine } from '../queries'
import { MachineTunnelManager } from '../tunnel-manager'

const { ssh, controlDir, boxPort, oldBoxPort, frozenBox, token, quietSeconds } = JSON.parse(process.argv[2]!) as {
  ssh: { port: number; user: string; keyPath: string; knownHostsPath: string }
  controlDir: string
  boxPort: number
  oldBoxPort: number
  frozenBox: { port: number; pid: number }
  token: string
  quietSeconds: number
}
// Only the key lookup is replaced, so that no database is needed.
getSecretStore().get = () => readFileSync(ssh.keyPath, 'utf8')
const machine = {
  id: 'quiet-machine',
  name: 'quiet',
  provider: 'ssh',
  sshHost: '127.0.0.1',
  sshPort: ssh.port,
  sshUser: ssh.user,
  sshKeyId: 'quiet-key',
} as Machine
const tunnels = new MachineTunnelManager({
  controlDir,
  resolveHostKeyPin: async () => ({ knownHostsPath: ssh.knownHostsPath, alias: 'quiet-box' }),
})
const command = `sleep ${quietSeconds}; exit 7`
const limit = quietSeconds * 2

/** The agent tool's own path: bash operations, the client, and whatever `endpoint` leads through. */
async function runTool(endpoint: string) {
  const client = new SandboxClient(endpoint, token)
  const manager: SandboxToolsManager = {
    getClientForSandbox: () => client,
    getSandboxStatus: async () => ({ status: 'running' }) as never,
    resolveToolApiUrl: () => 'http://core.invalid',
  }
  return createHttpBashOperations(manager, 'squad_quiet').exec(command, '/', { onData: () => {}, timeout: limit })
}

/** A command without a limit, as monitors use for their log streams. */
function runUnlimited(endpoint: string): Promise<{ exitCode?: number }> {
  return new Promise((resolve, reject) => {
    let exitCode: number | undefined
    const stream = new SandboxClient(endpoint, token).bash({ command, cwd: '/' })
    stream.on('data', (data: BashResponse) => (exitCode ??= data.exitCode))
    stream.on('error', reject)
    stream.on('end', () => resolve({ exitCode }))
  })
}

/** What a Core from before heartbeats does: a plain fetch, reading only `data: ` lines. */
async function runOldCore(endpoint: string) {
  const response = await fetch(`http://${endpoint}/bash`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ command, cwd: '/', timeoutSeconds: limit }),
  })
  const frames = (await response.text())
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as BashResponse)
  return { exitCode: frames.at(-1)?.exitCode }
}

/** The box server stops answering while its connections stay open. */
function runFrozen(endpoint: string): Promise<{ exitCode?: number }> {
  return new Promise((resolve, reject) => {
    const stream = new SandboxClient(endpoint, token).bash({ command, cwd: '/', timeoutSeconds: 3600 })
    stream.on('data', (data: BashResponse) => {
      if (data.invocation) process.kill(frozenBox.pid, 'SIGSTOP')
    })
    stream.on('error', reject)
    stream.on('end', () => resolve({}))
  })
}

async function measure(run: () => Promise<{ exitCode?: number | null }>) {
  const startedAt = performance.now()
  const outcome = await run().catch((error: Error & { failureClass?: string }) => ({
    error: error.name,
    failureClass: error.failureClass,
  }))
  return { ...outcome, ms: Math.round(performance.now() - startedAt) }
}

try {
  await tunnels.ensureMaster(machine)
  const forward = async (port: number) => `127.0.0.1:${await tunnels.addForward(machine, port)}`
  const box = await forward(boxPort)
  const oldBox = await forward(oldBoxPort)
  const frozenEndpoint = await forward(frozenBox.port)
  const [tool, toolOldBox, unlimited, oldCore, oldCoreOldBox, frozen] = await Promise.all([
    measure(() => runTool(box)),
    measure(() => runTool(oldBox)),
    measure(() => runUnlimited(box)),
    measure(() => runOldCore(box)),
    measure(() => runOldCore(oldBox)),
    measure(() => runFrozen(frozenEndpoint)),
  ])
  console.log(JSON.stringify({ tool, toolOldBox, unlimited, oldCore, oldCoreOldBox, frozen }))
} finally {
  await tunnels.closeMachine(machine)
}
process.exit(0)
