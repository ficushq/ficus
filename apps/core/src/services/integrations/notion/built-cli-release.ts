import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseTree, type Node, type ParseError } from 'jsonc-parser'

function fail(reason: string): never {
  throw new Error(`bun.lock: ${reason} for the Notion CLI (apps/core → ntn)`)
}

function property(node: Node | undefined, key: string): Node | undefined {
  if (node?.type !== 'object') return undefined
  // JSONC.parse would silently keep the last value of a duplicate key.
  const matches = node.children?.filter((child) => child.children?.[0]?.value === key) ?? []
  if (matches.length > 1) fail(`duplicate ${JSON.stringify(key)}`)
  return matches[0]?.children?.[1]
}

function readNotionCliRelease(): { version: string; integrity: string } {
  const errors: ParseError[] = []
  const lock = parseTree(readFileSync(join(import.meta.dir, '../../../../../../bun.lock'), 'utf8'), errors, {
    allowTrailingComma: true,
  })
  if (!lock || errors.length || property(lock, 'lockfileVersion')?.value !== 1) fail('invalid or unsupported lockfile')

  const workspace = property(property(lock, 'workspaces'), 'apps/core')
  if (
    property(workspace, 'name')?.value !== 'core' ||
    property(property(workspace, 'devDependencies'), 'ntn')?.type !== 'string'
  ) {
    fail('no Core dev dependency declaration')
  }
  const packages = property(lock, 'packages')
  const hoisted = property(packages, 'ntn')
  const nested = property(packages, 'core/ntn')
  if (hoisted && nested) fail('ambiguous ntn resolution')
  const entry = hoisted ?? nested
  if (!entry) fail('no ntn resolution')

  const [id, registry, , sri] = entry.children ?? []
  const version =
    typeof id?.value === 'string'
      ? /^ntn@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[\dA-Za-z-]+(?:\.[\dA-Za-z-]+)*)?)$/.exec(
          id.value
        )?.[1]
      : undefined
  // The empty registry field denotes the default npm registry. Don't substitute a
  // guessed URL for a git, file or custom-registry resolution.
  if (entry.type !== 'array' || entry.children?.length !== 4 || !version || registry?.value !== '') {
    fail('expected an exact default-registry ntn version')
  }
  const integrity = typeof sri?.value === 'string' ? /^sha512-([\dA-Za-z+/]{86}==)$/.exec(sri.value)?.[1] : undefined
  if (!integrity || Buffer.from(integrity, 'base64').toString('base64') !== integrity) fail('invalid SHA-512 integrity')

  return { version, integrity }
}

/** Bun macro: source runs and builds read the lockfile at transpile time; bundles only contain this pair. */
export function builtNotionCliRelease(): { version: string; integrity: string } {
  try {
    return readNotionCliRelease()
  } catch (error) {
    // Bun reports a generic AST error for macro exceptions without their message.
    console.error(`Cannot embed the Notion CLI release: ${error instanceof Error ? error.message : String(error)}`)
    throw error
  }
}
