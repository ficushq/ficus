import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonical, digest, exact, offlineGit, readSmallFile, record, verifyGitProvenance } from './bundle'
import { RunFailure, type WireRequest } from './provider'
import { comparisonReport, isTier, V11, V11_TIERS, type Comparison } from './v11-contract'

const paths = [
  'bun.lock',
  'package.json',
  'config',
  'apps/core/src',
  'apps/core/package.json',
  'apps/core/drizzle/meta',
  'apps/cli/src',
  'apps/cli/package.json',
  'packages/shared/src/public-voice.ts',
  'packages/shared/src/restart-context.ts',
  'packages/sandbox-server/src',
  'scripts/machine',
  'scripts/bigbrain',
  'scripts/artifact',
]
// Every planned run makes at least one model request, so a table before that many requests is refused.
export const comparisonReady = (sequence: number, inFlight: number) => inFlight === 0 && sequence >= V11.plannedRuns
const worker = [process.execPath, '--no-env-file', '--no-install', join(import.meta.dir, 'v11-worker.ts')]
// Local Git and dependency preparation are allowed only before accepting an intake request.
export function prepareV11(path: string, pin: string, repo: string) {
  const bytes = readSmallFile(path, 8192)
  if (digest(bytes) !== pin || canonical(JSON.parse(bytes.toString('utf8'))) !== canonical(V11))
    throw new Error('Unapproved comparison')
  verifyGitProvenance(
    {
      baseline: V11.baselineCommit,
      candidate: V11.candidateCommit,
      candidateRef: V11.candidateRef,
      harness: V11.harnessCommit,
    },
    repo
  )
  const git = offlineGit(repo)
  // The harness uses installed packages, not dependencies from either variant's unreviewed tree.
  git(
    'diff',
    '--quiet',
    '--no-ext-diff',
    '--no-textconv',
    V11.harnessCommit,
    '--',
    'bun.lock',
    'package.json',
    'packages',
    'patches',
    'apps/core/package.json',
    'apps/cli/package.json'
  )
  if (!existsSync(join(repo, 'node_modules/@earendil-works/pi-ai')))
    throw new Error('Missing frozen harness dependencies')
  const sources = mkdtempSync(join(tmpdir(), 'workspace-eval-v11-'))
  const base = join(sources, 'base')
  const candidate = join(sources, 'candidate')
  const clean = () => rmSync(sources, { recursive: true, force: true })
  const workerEnv = {
    TMPDIR: sources,
    HOME: join(sources, 'home'),
    HOME_DIR: join(sources, 'home'),
    FICUS_MACHINE_CONTROL_DIR: join(sources, 'ctl'),
    FICUS_SANDBOX_RUNTIME: 'vm',
    DATABASE_URL: 'postgres://agent-evals:unused@127.0.0.1:1/unused',
    DATABASE_HEALTHCHECK_INTERVAL_MS: '2147483647',
  }
  try {
    execFileSync(process.execPath, [...worker.slice(1), '--check-isolation'], {
      env: {},
      stdio: 'ignore',
      timeout: 3000,
    })
    for (const [commit, directory] of [
      [V11.baselineCommit, base],
      [V11.candidateCommit, candidate],
    ] as const) {
      mkdirSync(directory, { mode: 0o700 })
      const archive = join(directory, 'tree.tar')
      git('archive', '--format=tar', `--output=${archive}`, commit, ...paths)
      execFileSync('tar', ['-xf', archive, '-C', directory], {
        env: { PATH: process.env.PATH },
        stdio: 'ignore',
        timeout: 15000,
      })
      rmSync(archive)
      for (const modules of ['node_modules', 'apps/core/node_modules', 'apps/cli/node_modules']) {
        const link = join(repo, modules)
        if (existsSync(link)) symlinkSync(link, join(directory, modules), 'dir')
      }
    }
  } catch (error) {
    clean()
    throw error
  }

  async function execute(turn: WireRequest, signal: AbortSignal): Promise<Comparison> {
    signal.throwIfAborted()
    let sequence = 0
    let inFlight = 0
    let child: ReturnType<typeof Bun.spawn> | undefined
    try {
      return await new Promise<Comparison>((resolve, reject) => {
        let closed = false
        const terminate = (cause: unknown) => {
          if (closed) return
          closed = true
          reject(cause)
        }
        const fail = () => terminate(new RunFailure('harness_error'))
        const abort = () => terminate(signal.reason)
        const proc = Bun.spawn(worker, {
          cwd: candidate,
          env: workerEnv,
          stdout: 'ignore',
          stderr: 'ignore',
          stdin: 'ignore',
          serialization: 'json',
          ipc(message: unknown) {
            if (closed || signal.aborted) return
            if (
              exact(message, ['type', 'result']) &&
              message.type === 'comparison' &&
              comparisonReady(sequence, inFlight)
            ) {
              try {
                const comparison = comparisonReport(message.result)
                closed = true
                resolve(comparison)
              } catch {
                fail()
              }
              return
            }
            // At most the reviewed concurrency in flight, strictly increasing ids, and an allowlisted tier.
            if (
              inFlight >= V11.concurrency ||
              !exact(message, ['type', 'id', 'tier', 'payload']) ||
              message.type !== 'turn' ||
              message.id !== sequence + 1 ||
              !isTier(message.tier) ||
              !exact(message.payload, ['system', 'tools', 'messages']) ||
              typeof message.payload.system !== 'string' ||
              !Array.isArray(message.payload.tools) ||
              !Array.isArray(message.payload.messages) ||
              !message.payload.tools.every(
                (tool: unknown) =>
                  exact(tool, ['name', 'description', 'input_schema']) &&
                  typeof tool.name === 'string' &&
                  typeof tool.description === 'string' &&
                  record(tool.input_schema) &&
                  tool.input_schema.type === 'object'
              )
            ) {
              fail()
              return
            }
            inFlight++
            const id = ++sequence
            const { model, effort } = V11_TIERS[message.tier]
            void turn({
              ...message.payload,
              model,
              max_tokens: V11.budget.outputTokensPerRequest,
              thinking: { type: 'adaptive' },
              output_config: { effort },
            })
              .then((result) => {
                inFlight--
                if (!closed && !signal.aborted) proc.send({ type: 'turn-result', id, turn: result })
              })
              .catch(terminate)
          },
        })
        child = proc
        signal.addEventListener('abort', abort, { once: true })
        void proc.exited.then(() => {
          signal.removeEventListener('abort', abort)
          fail()
        })
        if (signal.aborted) abort()
        else proc.send({ base, candidate })
      })
    } finally {
      child?.kill('SIGKILL')
      await child?.exited
      clean()
    }
  }
  return { execute, clean }
}
