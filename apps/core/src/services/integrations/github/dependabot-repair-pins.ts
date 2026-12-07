import type { DependabotBlockerReport } from '@ficus/shared/dependabot-repair'
import { z } from 'zod'

const coreManifest = 'apps/core/package.json'
const rootManifest = 'package.json'
const notionPlugin = 'apps/core/src/services/integrations/notion/plugin.ts'
const piFamily = ['pi-ai', 'pi-agent-core', 'pi-coding-agent', 'pi-tui'].map((name) => `@earendil-works/${name}`)
const version = z.string().regex(/^\d{1,8}\.\d{1,8}\.\d{1,8}$/)
const integrity = /^sha512-[A-Za-z0-9+/]{86}==$/
const stringMap = z.record(z.string(), z.string())
const manifest = z.object({ dependencies: stringMap.optional(), devDependencies: stringMap.optional() })
const patchManifest = z.object({ patchedDependencies: stringMap })
const lockfile = z.object({
  packages: z.record(z.string(), z.array(z.unknown())),
  workspaces: z.record(z.string(), manifest),
  patchedDependencies: stringMap.optional(),
})
type Locked = z.infer<typeof lockfile>
type ReadBlob = (ref: string, path: string) => Promise<{ sha: string; text: string } | null>

function resolvedPin(lock: Locked, name: string, declared: string | undefined) {
  const tuple = lock.packages[name]
  const digest = tuple?.[3]
  return version.safeParse(declared).success &&
    tuple?.[0] === `${name}@${declared}` &&
    typeof digest === 'string' &&
    integrity.test(digest)
    ? { version: declared!, digest }
    : null
}
function singleLiteral(text: string, pattern: RegExp) {
  const matches = [...text.matchAll(pattern)]
  return matches.length === 1 ? matches[0]![1] : undefined
}

/** These are deliberately narrow consistency proofs, not a parser for arbitrary source or lockfiles. */
export async function verifyFicusPinMismatch(blob: ReadBlob, report: DependabotBlockerReport) {
  const ntn = report.evidence.type === 'ficus-ntn-pin'
  if (
    ntn
      ? report.kind !== 'pin-integrity' || report.location.path !== notionPlugin
      : report.evidence.type !== 'ficus-pi-patch' ||
        report.kind !== 'patch-port' ||
        ![rootManifest, coreManifest, 'bun.lock'].includes(report.location.path)
  )
    return false
  const pair = await Promise.all(
    [report.baseSha, report.headSha].map(async (ref) => {
      const [locked, core, binding] = await Promise.all([
        blob(ref, 'bun.lock'),
        blob(ref, coreManifest),
        blob(ref, ntn ? notionPlugin : rootManifest),
      ])
      if (!locked || !core || !binding) return null
      try {
        const lock = lockfile.parse(Bun.JSONC.parse(locked.text))
        const group = ntn ? 'devDependencies' : 'dependencies'
        const dependencies = manifest.parse(JSON.parse(core.text))[group]
        const lockedDependencies = lock.workspaces['apps/core']?.[group]
        const names = ntn ? ['ntn'] : piFamily
        if (
          !dependencies ||
          !lockedDependencies ||
          names.some((name) => lockedDependencies[name] !== dependencies[name])
        )
          return null
        if (ntn) return { lock, dependencies, binding, patches: null }
        return {
          lock,
          dependencies,
          binding,
          patches: patchManifest.parse(JSON.parse(binding.text)).patchedDependencies,
        }
      } catch {
        return null // Unknown file format is an ordinary review, not permission to create a repair.
      }
    })
  )
  const [base, head] = pair
  if (!base || !head) return false
  if (ntn) {
    const prior = resolvedPin(base.lock, 'ntn', base.dependencies.ntn)
    const proposed = resolvedPin(head.lock, 'ntn', head.dependencies.ntn)
    if (
      !prior ||
      !proposed ||
      prior.version === proposed.version ||
      prior.digest === proposed.digest ||
      base.binding.sha !== head.binding.sha
    )
      return false
    return (
      singleLiteral(base.binding.text, /^export const NOTION_CLI_VERSION = '(\d+\.\d+\.\d+)'\s*$/gm) ===
        prior.version &&
      singleLiteral(base.binding.text, /^const CLI_INTEGRITY = '([A-Za-z0-9+/]{86}==)'\s*$/gm) ===
        prior.digest.slice(7) &&
      base.binding.text.includes('notionCliSetupScript(NOTION_CLI_VERSION, CLI_INTEGRITY)')
    )
  }
  if (!base.patches || !head.patches) return false
  const changes: Array<{ name: string; before: string; after: string }> = []
  for (const name of piFamily) {
    const prior = resolvedPin(base.lock, name, base.dependencies[name])
    const proposed = resolvedPin(head.lock, name, head.dependencies[name])
    if (!prior || !proposed) return false
    if (prior.version !== proposed.version) changes.push({ name, before: prior.version, after: proposed.version })
  }
  // TUI shares the pin family but has no shipped patch. Require a concrete retained patch for a bumped sibling.
  for (const { name, before, after } of changes.filter(({ name }) => !name.endsWith('/pi-tui'))) {
    const oldKey = `${name}@${before}`
    const newKey = `${name}@${after}`
    const path = `patches/${name.replace('/', '%2F')}@${before}.patch`
    const retainedLockPath = head.lock.patchedDependencies?.[oldKey]
    if (
      base.patches[oldKey] !== path ||
      base.lock.patchedDependencies?.[oldKey] !== path ||
      head.patches[oldKey] !== path ||
      // Bun drops the old lock entry when the bump no longer resolves that version.
      (retainedLockPath !== undefined && retainedLockPath !== path) ||
      head.patches[newKey] !== undefined ||
      head.lock.patchedDependencies?.[newKey] !== undefined
    )
      continue
    const [prior, retained] = await Promise.all([blob(report.baseSha, path), blob(report.headSha, path)])
    if (prior && retained?.sha === prior.sha) return true
  }
  return false
}
