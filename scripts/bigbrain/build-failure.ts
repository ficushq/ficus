/** Builder-only progress and failure reporting for scripts/bigbrain/build-artifact.ts and
 * scripts/bigbrain/prepare-native-smoke.ts (CI and release assembly, never a tenant host). Each stage is
 * logged as it starts and with its elapsed time when it ends, so a log cut off by a CI step timeout still
 * shows where the build was. A failure report says which stage and command failed, the exit code and the
 * tail of the command's stderr. Everything printed has credentials redacted; the environment never is. */

/** A build subprocess that failed: non-zero exit, timeout or output overflow. */
export class BuildCommandError extends Error {
  readonly command: string[]
  readonly exitCode: number | null
  readonly signal: string | null
  readonly stderr: string
  constructor(options: {
    command: string[]
    exitCode: number | null
    signal?: string | null
    stderr?: string
    reason?: string
  }) {
    const outcome =
      options.reason ??
      (options.exitCode === null
        ? `was killed by ${options.signal ?? 'a signal'}`
        : `exited with code ${options.exitCode}`)
    super(`command ${outcome}: ${options.command.join(' ')}`)
    this.name = 'BuildCommandError'
    this.command = options.command
    this.exitCode = options.exitCode
    this.signal = options.signal ?? null
    this.stderr = options.stderr ?? ''
  }
}

/** Any failure inside the build, tagged with the stage that was running. The message is the cause's. */
export class ArtifactBuildError extends Error {
  readonly stage: string
  constructor(stage: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'ArtifactBuildError'
    this.stage = stage
  }
}

export const STDERR_TAIL_LINES = 20
export const STDERR_TAIL_CHARS = 4000
const MESSAGE_CHARS = 2000
const MAX_CAUSE_DEPTH = 8
const MASK = '***'
const SECRET_NAME = /(?:token|secret|passw(?:or)?d|api[_-]?key|private[_-]?key|credential|auth)/i

/** Mask credentials in free text: URL userinfo, secret query parameters, auth headers, well-known token
 * formats, secret-named KEY=value assignments and the literal values of secret-named environment variables. */
export function redactSecrets(text: string, env: Record<string, string | undefined> = process.env): string {
  let out = text
  for (const [name, value] of Object.entries(env)) {
    if (value && value.length >= 8 && SECRET_NAME.test(name)) out = out.split(value).join(MASK)
  }
  return (
    out
      // scheme://user:password@host and scheme://token@host
      .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi, `$1${MASK}@`)
      // ?access_token=… &sig=… and similar
      .replace(
        /([?&;](?:access[_-]?token|token|auth|key|api[_-]?key|secret|client[_-]?secret|password|passwd|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token)=)[^&\s#'"]+/gi,
        `$1${MASK}`
      )
      // Authorization: Bearer …, http.extraheader=AUTHORIZATION: basic …, Cookie: …
      .replace(
        /\b((?:proxy-)?authorization|x-api-key|x-access-token|private-token|cookie|set-cookie)(\s*[:=]\s*)(?:(bearer|basic|token)\s+)?[^\s,;'"]+/gi,
        (_match, header: string, separator: string, scheme?: string) =>
          `${header}${separator}${scheme ? `${scheme} ` : ''}${MASK}`
      )
      // GitHub, GitLab, Slack, AWS, OpenAI/Anthropic-style, npm tokens and JWTs
      .replace(
        /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+)/g,
        MASK
      )
      // GITHUB_TOKEN=…, --password=…, client_secret: …
      .replace(
        /\b([A-Za-z0-9_.-]*(?:token|secret|passw(?:or)?d|api[_-]?key|private[_-]?key|credentials?)[A-Za-z0-9_.-]*)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&'"]+)/gi,
        `$1$2${MASK}`
      )
  )
}

export type StageLog = (line: string) => void

/** A stderr writer for stage lines under the given heading, redacted like the failure report. */
export function stageLogger(
  heading: string,
  env: Record<string, string | undefined> = process.env,
  write: (text: string) => void = (text) => console.error(text)
): StageLog {
  return (line) => write(redactSecrets(`${heading}: ${line}`, env))
}

/** The stage that is running, for failure reports, and a log line as each stage starts and ends. */
export class StageTracker {
  #stage: string
  #startedAt: number
  #open = true
  readonly #log: StageLog | undefined
  readonly #now: () => number

  constructor(first: string, log?: StageLog, now: () => number = () => performance.now()) {
    this.#log = log
    this.#now = now
    this.#stage = first
    this.#startedAt = now()
    log?.(`stage ${first} started`)
  }

  get stage(): string {
    return this.#stage
  }

  /** Ends the current stage as finished and starts the next. */
  enter(stage: string): void {
    this.#end('finished in')
    this.#stage = stage
    this.#startedAt = this.#now()
    this.#open = true
    this.#log?.(`stage ${stage} started`)
  }

  finish(): void {
    this.#end('finished in')
  }

  fail(): void {
    this.#end('failed after')
  }

  #end(outcome: string): void {
    if (!this.#open) return
    this.#open = false
    this.#log?.(`stage ${this.#stage} ${outcome} ${((this.#now() - this.#startedAt) / 1000).toFixed(1)}s`)
  }
}

/** The last lines of a command's stderr, bounded by line count and characters. */
export function stderrTail(stderr: string, lines = STDERR_TAIL_LINES, chars = STDERR_TAIL_CHARS): string {
  const kept = stderr.replace(/\s+$/, '').split(/\r?\n/).slice(-lines).join('\n')
  return kept.length > chars ? `…${kept.slice(-chars)}` : kept
}

const bound = (text: string) => (text.length > MESSAGE_CHARS ? `${text.slice(0, MESSAGE_CHARS)}…` : text)
const indent = (text: string) =>
  text
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n')

/** Human-readable, redacted report of a build failure and its cause chain, under the given heading. */
export function formatBuildFailure(
  error: unknown,
  env: Record<string, string | undefined> = process.env,
  heading = 'BigBrain artifact build failed'
): string {
  const lines = [heading]
  const seen = new Set<unknown>()
  let printed = 0
  let current: unknown = error
  for (let depth = 0; current !== undefined && current !== null && depth < MAX_CAUSE_DEPTH; depth++) {
    if (seen.has(current)) break
    seen.add(current)
    const label = printed++ === 0 ? 'error' : 'caused by'
    if (!(current instanceof Error)) {
      lines.push(`  ${label}: ${bound(String(current))}`)
      break
    }
    if (current instanceof ArtifactBuildError) {
      lines.push(`  stage: ${current.stage}`)
      // Its message is its cause's, which is printed next.
      if (!(current.cause instanceof Error)) {
        lines.push(`  ${label}: ${bound(current.message)}`)
        break
      }
      printed--
    } else {
      const name = current.name === 'Error' || current.name === 'BuildCommandError' ? '' : `${current.name}: `
      lines.push(`  ${label}: ${name}${bound(current.message)}`)
    }
    if (current instanceof BuildCommandError) {
      lines.push(`  command: ${current.command.join(' ')}`)
      lines.push(`  exit code: ${current.exitCode ?? `none (${current.signal ?? 'killed'})`}`)
      const tail = stderrTail(current.stderr)
      lines.push(tail ? `  stderr (last ${STDERR_TAIL_LINES} lines):\n${indent(tail)}` : '  stderr: (empty)')
    }
    current = current.cause
  }
  return redactSecrets(lines.join('\n'), env)
}
