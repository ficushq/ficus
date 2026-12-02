import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, readdir, realpath, rm, writeFile, readFile, rename, symlink, chmod } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { testDbProjectName } from '@ficus/shared/testDbPort'
import { prepareRepository, type WorktreeOwnership } from './repository-setup'
import * as runtime from './worktree-cleanup-runtime'

let root: string
let repo: string
let ownership: WorktreeOwnership
let head: string
const exec = async (args: string[]) => {
  const child = Bun.spawn(args, {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(`Child exit ${code} signal ${child.signalCode}: ${err || out}`)
  return out
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ficus-cleanup-')))
  repo = join(root, 'repo')
  await mkdir(repo)
  await exec(['git', 'init', '-b', 'main', repo])
  await writeFile(join(repo, '.gitignore'), 'evidence/\nnode_modules/\ndist/\n*.tsbuildinfo\n.test-db-port\n')
  await writeFile(join(repo, 'README'), 'recoverable\n')
  await exec(['git', '-C', repo, 'add', '.'])
  await exec([
    'git',
    '-C',
    repo,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'initial',
  ])
  head = (await exec(['git', '-C', repo, 'rev-parse', 'HEAD'])).trim()
  await exec(['git', '-C', repo, 'remote', 'add', 'origin', 'git@github.com:example/repo.git'])
  await prepareRepository(
    exec,
    root,
    { repository: repo, branch: 'feature', baseBranch: 'main', baseSource: 'local' },
    'owned',
    {},
    (value) => {
      ownership = value
    }
  )
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function remove(operationId = crypto.randomUUID()) {
  expect(runtime.removeOwnedWorktree).toBeDefined()
  return runtime.removeOwnedWorktree(exec, { ownership, head, operationId })
}

const archiveRef = (oid: string) => `refs/ficus-archive/${basename(ownership.worktree)}/${oid}`
const archiveRefs = async () =>
  (await exec(['git', '-C', repo, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/ficus-archive/']))
    .trim()
    .split('\n')
    .filter(Boolean)

/** The commit outlives the worktree, its reflog and an aggressive prune, and no branch was added. */
async function expectPreserved(...oids: string[]) {
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(false)
  await exec(['git', '-C', repo, 'reflog', 'expire', '--expire=now', '--all'])
  await exec(['git', '-C', repo, 'gc', '--prune=now', '--quiet'])
  const archived = await archiveRefs()
  for (const oid of oids) {
    expect(
      archived.some((line) => {
        const [ref] = line.split(' ')
        return Bun.spawnSync(['git', '-C', repo, 'merge-base', '--is-ancestor', oid, ref!]).exitCode === 0
      })
    ).toBe(true)
    expect((await exec(['git', '-C', repo, 'cat-file', '-t', oid])).trim()).toBe('commit')
  }
  expect((await exec(['git', '-C', repo, 'branch', '--format=%(refname:short)'])).trim().split('\n').sort()).toEqual([
    'feature',
    'main',
  ])
}

test('removes only the clean owned directory and preserves the branch and source checkout', async () => {
  expect(await remove()).toMatchObject({ status: 'succeeded' })
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(false)
  expect(await readFile(join(repo, 'README'), 'utf8')).toBe('recoverable\n')
  expect((await exec(['git', '-C', repo, 'rev-parse', 'feature'])).trim()).toBe(head)
})

test.skipIf(process.platform !== 'linux')(
  'observes external evidence in the squad runtime and preserves it during removal',
  async () => {
    await mkdir(join(root, 'docs'))
    const file = join(root, 'docs/review.json')
    await writeFile(file, 'synthetic evidence')
    const files = [file, 'docs/review.json']
    const evidence = await runtime.resolveWorktreeEvidence(exec, ownership, files)
    expect(evidence?.files).toEqual(files)
    expect(
      await runtime.removeOwnedWorktree(exec, { ownership, head, operationId: crypto.randomUUID(), evidence })
    ).toMatchObject({ status: 'succeeded' })
    expect(await readFile(file, 'utf8')).toBe('synthetic evidence')
  }
)

for (const kind of [
  'in-tree',
  'private-git',
  'alias-in',
  'alias-out',
  'dangling',
  'missing',
  'outside',
  'parent',
  'malformed',
  'directory',
  'nul',
] as const) {
  test(`evidence identity fails closed for ${kind}`, async () => {
    await mkdir(join(root, 'docs'))
    await writeFile(join(root, 'docs/review'), 'keep')
    await mkdir(join(ownership.worktree, 'evidence'))
    await writeFile(join(ownership.worktree, 'evidence/review'), 'keep')
    await symlink(ownership.worktree, join(root, 'alias-in'))
    await symlink(join(root, 'docs'), join(root, 'alias-out'))
    await symlink(join(root, 'absent'), join(root, 'dangling'))
    const file = {
      'in-tree': join(ownership.worktree, 'evidence/review'),
      'private-git': join(ownership.gitDirectory, 'HEAD'),
      'alias-in': 'alias-in/evidence/review',
      'alias-out': 'alias-out/review',
      dangling: 'dangling/review',
      missing: 'docs/absent',
      outside: root + '-other/review',
      parent: '../review',
      malformed: { path: join(root, 'docs/review') },
      directory: 'docs',
      nul: 'docs/review\0suffix',
    }[kind]
    await expect(runtime.resolveWorktreeEvidence(exec, ownership, [file])).rejects.toThrow()
    expect(await readFile(join(ownership.worktree, 'evidence/review'), 'utf8')).toBe('keep')
  })
}

test.skipIf(process.platform !== 'linux')(
  'a prefix-collision sibling is external, not a child of the owned tree',
  async () => {
    await mkdir(ownership.worktree + '-evidence')
    await writeFile(ownership.worktree + '-evidence/review', 'keep')
    expect(
      await runtime.resolveWorktreeEvidence(exec, ownership, [ownership.worktree + '-evidence/review'])
    ).toBeDefined()
  }
)

for (const change of ['replace', 'edit', 'alias'] as const) {
  test.skipIf(process.platform !== 'linux')(
    `evidence ${change} after observation retains the tree at deletion time`,
    async () => {
      await mkdir(join(root, 'docs'))
      const file = join(root, 'docs/review')
      await writeFile(file, 'keep')
      const evidence = await runtime.resolveWorktreeEvidence(exec, ownership, [file])
      if (change === 'replace') {
        await rename(file, file + '-old')
        await writeFile(file, 'replacement')
      } else if (change === 'edit') await writeFile(file, 'edited')
      else {
        await rename(join(root, 'docs'), join(root, 'docs-old'))
        await symlink(ownership.worktree, join(root, 'docs'))
      }
      expect(
        await runtime.removeOwnedWorktree(exec, { ownership, head, operationId: crypto.randomUUID(), evidence })
      ).toMatchObject({ status: 'retained' })
      expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
    }
  )
}

test.skipIf(process.platform !== 'linux')(
  'the final evidence recheck catches changes during Git safety checks before removal',
  async () => {
    const file = join(root, 'review')
    await writeFile(file, 'original')
    const evidence = await runtime.resolveWorktreeEvidence(exec, ownership, [file])
    const bin = join(root, 'git-bin')
    await mkdir(bin)
    const git = Bun.which('git')!
    await writeFile(
      join(bin, 'git'),
      `#!/bin/sh
case " $* " in
  *" for-each-ref "*) printf changed > "$FIXTURE_EVIDENCE" ;;
esac
exec "${git}" "$@"
`,
      { mode: 0o755 }
    )
    const racingExec = (args: string[]) =>
      exec(['env', `PATH=${bin}:${process.env.PATH}`, `FIXTURE_EVIDENCE=${file}`, ...args])
    expect(
      await runtime.removeOwnedWorktree(racingExec, { ownership, head, operationId: crypto.randomUUID(), evidence })
    ).toMatchObject({
      status: 'retained',
      reason: 'Evidence identity changed; retain for inspection',
    })
    expect(await readFile(file, 'utf8')).toBe('changed')
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
  }
)

test('nested mount aliases and unavailable mount tables fail closed without mounting anything', async () => {
  await mkdir(join(root, 'review docs'))
  const file = join(root, 'review docs/review')
  await writeFile(file, 'keep')
  for (const table of [
    `1 2 0:1 / ${join(root, 'review docs').replace(/ /g, '\\040')} rw - tmpfs tmpfs rw`,
    'unparseable',
  ]) {
    const syntheticMountExec = (args: string[]) => {
      const modified = [...args]
      modified[2] = modified[2]!.replace("fs.readFileSync('/proc/self/mountinfo', 'utf8')", JSON.stringify(table))
      return exec(modified)
    }
    await expect(runtime.resolveWorktreeEvidence(syntheticMountExec, ownership, [file])).rejects.toThrow()
  }
  const unavailableMountExec = (args: string[]) => {
    const modified = [...args]
    modified[2] = modified[2]!.replace("'/proc/self/mountinfo'", JSON.stringify(join(root, 'missing-mountinfo')))
    return exec(modified)
  }
  await expect(runtime.resolveWorktreeEvidence(unavailableMountExec, ownership, [file])).rejects.toThrow()
  expect(await readFile(file, 'utf8')).toBe('keep')
})

for (const deletionRoot of ['worktree', 'gitDirectory'] as const) {
  test.skipIf(process.platform !== 'linux')(
    `a mount exactly at the ${deletionRoot} root rejects external evidence`,
    async () => {
      const file = join(root, 'review')
      await writeFile(file, 'keep')
      const table = `1 0 0:1 / / rw - overlay overlay rw\n2 1 0:1 / ${ownership[deletionRoot]} rw - overlay overlay rw`
      const mountedExec = (args: string[]) => {
        const modified = [...args]
        modified[2] = modified[2]!.replace("fs.readFileSync('/proc/self/mountinfo', 'utf8')", JSON.stringify(table))
        return exec(modified)
      }
      await expect(runtime.resolveWorktreeEvidence(mountedExec, ownership, [file])).rejects.toThrow(
        'Deletion root contains a mounted path'
      )
      expect(await readFile(file, 'utf8')).toBe('keep')
    }
  )
}

test('existing evidence outside the authoritative workspace is never accepted', async () => {
  const outside = await realpath(await mkdtemp(root + '-boundary-'))
  try {
    const file = join(outside, 'review')
    await writeFile(file, 'external but unowned')
    await expect(runtime.resolveWorktreeEvidence(exec, ownership, [file])).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe('external but unowned')
  } finally {
    await rm(outside, { recursive: true, force: true })
  }
})

test('inaccessible evidence is retained without changing its permissions', async () => {
  const file = join(root, 'review')
  await writeFile(file, 'keep')
  await chmod(file, 0)
  try {
    await expect(runtime.resolveWorktreeEvidence(exec, ownership, [file])).rejects.toThrow()
  } finally {
    await chmod(file, 0o600)
  }
  expect(await readFile(file, 'utf8')).toBe('keep')
})

test('unsupported filesystem observation fails closed even for a valid external file', async () => {
  const file = join(root, 'review')
  await writeFile(file, 'keep')
  const unsupportedExec = (args: string[]) => {
    const modified = [...args]
    modified[2] = modified[2]!.replace("process.platform !== 'linux'", 'true')
    return exec(modified)
  }
  await expect(runtime.resolveWorktreeEvidence(unsupportedExec, ownership, [file])).rejects.toThrow()
})

test('empty evidence needs no runtime and unavailable identity never qualifies', async () => {
  const unavailable = async () => {
    throw Error('unavailable')
  }
  expect(await runtime.resolveWorktreeEvidence(unavailable, ownership, [])).toBeUndefined()
  await expect(runtime.resolveWorktreeEvidence(unavailable, ownership, ['docs/review'])).rejects.toThrow()
  for (const files of [null, {}, 'docs/review', [''], [123]])
    await expect(runtime.resolveWorktreeEvidence(exec, ownership, files)).rejects.toThrow()
})

test('replays the exact terminal receipt without deleting a replacement directory', async () => {
  const operationId = crypto.randomUUID()
  const first = await remove(operationId)
  await mkdir(ownership.worktree)
  await writeFile(join(ownership.worktree, 'evidence'), 'new data')
  expect(await remove(operationId)).toEqual(first)
  expect(await readFile(join(ownership.worktree, 'evidence'), 'utf8')).toBe('new data')
})

test('removes a worktree whose only leftovers are files Git ignores', async () => {
  await mkdir(join(ownership.worktree, 'node_modules/pkg'), { recursive: true })
  await writeFile(join(ownership.worktree, 'node_modules/pkg/index.js'), 'module.exports = 1\n')
  await mkdir(join(ownership.worktree, 'dist'))
  await writeFile(join(ownership.worktree, 'dist/app.js'), 'built\n')
  await writeFile(join(ownership.worktree, 'tsconfig.tsbuildinfo'), '{}')
  await mkdir(join(ownership.worktree, 'evidence'))
  await writeFile(join(ownership.worktree, 'evidence/log'), 'regenerable')
  expect(await remove()).toMatchObject({ status: 'succeeded' })
  expect(await Bun.file(join(ownership.worktree, 'node_modules/pkg/index.js')).exists()).toBe(false)
  expect((await exec(['git', '-C', repo, 'rev-parse', 'feature'])).trim()).toBe(head)
})

for (const kind of ['tracked', 'staged', 'untracked'] as const) {
  test(`retains uncommitted ${kind} changes even alongside ignored files`, async () => {
    await mkdir(join(ownership.worktree, 'node_modules'))
    await writeFile(join(ownership.worktree, 'node_modules/dep'), 'ignored')
    if (kind === 'tracked') await writeFile(join(ownership.worktree, 'README'), 'changed')
    if (kind === 'staged') {
      await writeFile(join(ownership.worktree, 'added'), 'staged work')
      await exec(['git', '-C', ownership.worktree, 'add', 'added'])
    }
    if (kind === 'untracked') await writeFile(join(ownership.worktree, 'notes'), 'evidence')
    expect(await remove()).toMatchObject({
      status: 'retained',
      reason: 'Uncommitted changes: modified, staged or untracked (not ignored) files',
    })
    expect(await Bun.file(join(ownership.worktree, 'node_modules/dep')).exists()).toBe(true)
  })
}

for (const kind of ['lock', 'head'] as const) {
  test(`retains ${kind} identity changes`, async () => {
    if (kind === 'lock') await exec(['git', '-C', repo, 'worktree', 'lock', ownership.worktree])
    if (kind === 'head') head = 'a'.repeat(40)
    expect(await remove()).toMatchObject({ status: 'retained' })
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
  })
}

test('recovery only reads a terminal receipt and never starts an undispatched operation', async () => {
  expect(runtime.readWorktreeRemovalReceipt).toBeDefined()
  const input = { ownership, head, operationId: crypto.randomUUID() }
  await expect(runtime.readWorktreeRemovalReceipt(exec, input)).rejects.toThrow()
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
  const result = await runtime.removeOwnedWorktree(exec, input)
  expect(await runtime.readWorktreeRemovalReceipt(exec, input)).toEqual(result)
})

test('recovers a lost response through the same exact terminal receipt', async () => {
  expect(runtime.readWorktreeRemovalReceipt).toBeDefined()
  const input = { ownership, head, operationId: crypto.randomUUID() }
  await expect(
    runtime.removeOwnedWorktree(async (args) => {
      await exec(args)
      throw new Error('lost response')
    }, input)
  ).rejects.toThrow('lost response')
  expect(await runtime.readWorktreeRemovalReceipt(exec, input)).toMatchObject({
    status: 'succeeded',
    operationId: input.operationId,
  })
})

test('receipt identity survives database JSON object key reordering', async () => {
  const input = { ownership, head, operationId: crypto.randomUUID() }
  const first = await runtime.removeOwnedWorktree(exec, input)
  const restored = {
    operationId: input.operationId,
    head,
    ownership: Object.fromEntries(Object.entries(ownership).reverse()) as unknown as WorktreeOwnership,
  }
  expect(await runtime.readWorktreeRemovalReceipt(exec, restored)).toEqual(first)
})

for (const flag of ['--assume-unchanged', '--skip-worktree']) {
  test(`retains tracked evidence hidden by ${flag}`, async () => {
    await exec(['git', '-C', ownership.worktree, 'update-index', flag, 'README'])
    await writeFile(join(ownership.worktree, 'README'), 'hidden evidence')
    expect(await remove()).toMatchObject({
      status: 'retained',
      reason: 'Uncommitted changes may be hidden by assume-unchanged or skip-worktree index flags',
    })
    expect(await readFile(join(ownership.worktree, 'README'), 'utf8')).toBe('hidden evidence')
  })
}

test('never follows a replacement symlink or treats the primary checkout as removable', async () => {
  const retained = join(root, 'retained')
  await rename(ownership.worktree, retained)
  await symlink(retained, ownership.worktree)
  expect(await remove()).toMatchObject({ status: 'retained' })
  expect(await readFile(join(retained, 'README'), 'utf8')).toBe('recoverable\n')
  await expect(
    runtime.removeOwnedWorktree(exec, {
      ownership: { ...ownership, worktree: repo },
      head,
      operationId: crypto.randomUUID(),
    })
  ).rejects.toThrow()
  expect(await Bun.file(join(repo, 'README')).exists()).toBe(true)
})

test('rejects cross-repository ownership and retains an already-missing worktree without claiming removal', async () => {
  const other = join(root, 'other')
  await exec(['git', 'init', '-b', 'main', other])
  await expect(
    runtime.removeOwnedWorktree(exec, {
      ownership: { ...ownership, repository: other },
      head,
      operationId: crypto.randomUUID(),
    })
  ).rejects.toThrow()
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
  await exec(['git', '-C', repo, 'worktree', 'remove', '--', ownership.worktree])
  expect(await remove()).toMatchObject({ status: 'retained' })
})

test('partial removal yields an immutable failed receipt and never retries deletion against residual evidence', async () => {
  const bin = join(root, 'bin')
  await mkdir(bin)
  const git = Bun.which('git')!
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh
case " $* " in
  *" worktree remove "*) "${git}" "$@" || exit $?; mkdir "$FIXTURE_REMOVAL_TARGET" ;;
  *) exec "${git}" "$@" ;;
esac
`,
    { mode: 0o755 }
  )
  const withResidual = (args: string[]) =>
    exec(['env', `PATH=${bin}:${process.env.PATH}`, `FIXTURE_REMOVAL_TARGET=${ownership.worktree}`, ...args])
  const input = { ownership, head, operationId: crypto.randomUUID() }
  expect(await runtime.removeOwnedWorktree(withResidual, input)).toMatchObject({ status: 'failed' })
  await writeFile(join(ownership.worktree, 'evidence'), 'preserve residual data')
  expect(await runtime.removeOwnedWorktree(exec, input)).toMatchObject({ status: 'failed' })
  expect(await readFile(join(ownership.worktree, 'evidence'), 'utf8')).toBe('preserve residual data')
})

test('retains Git index locks and committed submodule registrations', async () => {
  const lock = join(ownership.gitDirectory, 'index.lock')
  await writeFile(lock, 'owned by another Git operation')
  expect(await remove()).toMatchObject({ status: 'retained', reason: 'Git lock present' })
  await rm(lock)
  await exec(['git', '-C', ownership.worktree, 'update-index', '--add', '--cacheinfo', `160000,${head},module`])
  await mkdir(join(ownership.worktree, 'module'))
  await exec([
    'git',
    '-C',
    ownership.worktree,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'register submodule',
  ])
  head = (await exec(['git', '-C', ownership.worktree, 'rev-parse', 'HEAD'])).trim()
  expect(await remove()).toMatchObject({ status: 'retained', reason: 'Submodule worktrees require manual retention' })
})

test('archives an unpublished detached commit protected only by this worktree HEAD reflog, then removes', async () => {
  await exec(['git', '-C', ownership.worktree, 'checkout', '--detach', head])
  await writeFile(join(ownership.worktree, 'README'), 'unpublished detached work')
  await exec(['git', '-C', ownership.worktree, 'add', 'README'])
  await exec([
    'git',
    '-C',
    ownership.worktree,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'unpublished',
  ])
  const unpublished = (await exec(['git', '-C', ownership.worktree, 'rev-parse', 'HEAD'])).trim()
  await exec(['git', '-C', ownership.worktree, 'checkout', 'feature'])
  expect(await exec(['git', '-C', ownership.worktree, 'status', '--porcelain'])).toBe('')
  expect(await remove()).toMatchObject({ status: 'succeeded', archivedRefs: [archiveRef(unpublished)] })
  await expectPreserved(unpublished)
})

for (const state of ['local-ref', 'in-progress']) {
  test(`preserves worktree-only Git recovery state: ${state}`, async () => {
    if (state === 'local-ref')
      await exec(['git', '-C', ownership.worktree, 'update-ref', 'refs/worktree/recovery', head])
    else await writeFile(join(ownership.gitDirectory, 'MERGE_HEAD'), `${head}\n`)
    expect(await remove()).toMatchObject({ status: 'retained' })
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
  })
}

async function commitFeature() {
  await writeFile(join(ownership.worktree, 'README'), 'delivered feature\n')
  await exec(['git', '-C', ownership.worktree, 'add', 'README'])
  await exec([
    'git',
    '-C',
    ownership.worktree,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'Delivered feature',
  ])
  head = (await exec(['git', '-C', ownership.worktree, 'rev-parse', 'HEAD'])).trim()
}

for (const operation of ['commit', 'fetch', 'tag-fetch']) {
  test(`removes a clean delivered worktree after actual feature commits: ${operation}`, async () => {
    await commitFeature()
    if (operation !== 'commit') {
      await exec(['git', '-C', repo, 'remote', 'set-url', 'origin', repo])
      if (operation === 'tag-fetch') await exec(['git', '-C', repo, 'tag', 'v1'])
      await exec([
        'git',
        '-C',
        ownership.worktree,
        'fetch',
        'origin',
        ...(operation === 'tag-fetch' ? ['tag', 'v1'] : []),
      ])
    }
    expect(await exec(['git', '-C', ownership.worktree, 'status', '--porcelain'])).toBe('')
    expect(await remove()).toMatchObject({ status: 'succeeded' })
    expect(await exec(['git', '-C', repo, 'show', `${head}:README`])).toBe('delivered feature\n')
  })
}

for (const file of ['COMMIT_EDITMSG', 'FETCH_HEAD', 'AUTO_MERGE']) {
  test(`leftover ${file} scratch does not block removal`, async () => {
    await commitFeature()
    await writeFile(join(ownership.gitDirectory, file), 'draft notes\n')
    expect(await remove()).toMatchObject({ status: 'succeeded' })
  })
}

async function commit(message: string) {
  await writeFile(join(ownership.worktree, 'README'), `${message}\n`)
  await exec(['git', '-C', ownership.worktree, 'add', 'README'])
  await exec([
    'git',
    '-C',
    ownership.worktree,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    message,
  ])
  return (await exec(['git', '-C', ownership.worktree, 'rev-parse', 'HEAD'])).trim()
}

test('archives an unpushed commit discarded from the branch and kept only by ORIG_HEAD and the reflog', async () => {
  const unpushed = await commit('unpushed')
  await exec(['git', '-C', ownership.worktree, 'reset', '--hard', head])
  expect(await exec(['git', '-C', ownership.worktree, 'status', '--porcelain'])).toBe('')
  expect(await remove()).toMatchObject({ status: 'succeeded', archivedRefs: [archiveRef(unpushed)] })
  await expectPreserved(unpushed)
})

test('archives an unpushed commit recorded only by a leftover REBASE_HEAD', async () => {
  const unpushed = await commit('rebased away')
  await exec(['git', '-C', ownership.worktree, 'reset', '--hard', head])
  await rm(join(ownership.gitDirectory, 'ORIG_HEAD'), { force: true })
  await writeFile(join(ownership.gitDirectory, 'logs/HEAD'), '')
  await writeFile(join(ownership.gitDirectory, 'REBASE_HEAD'), `${unpushed}\n`)
  expect(await remove()).toMatchObject({ status: 'succeeded', archivedRefs: [archiveRef(unpushed)] })
  await expectPreserved(unpushed)
})

for (const via of ['pushed', 'merged'] as const) {
  test(`removes a worktree whose discarded commit was ${via}`, async () => {
    const published = await commit(via)
    if (via === 'pushed') await exec(['git', '-C', repo, 'update-ref', 'refs/remotes/origin/published', published])
    else await exec(['git', '-C', repo, 'update-ref', 'refs/heads/main', published])
    await exec(['git', '-C', ownership.worktree, 'reset', '--hard', head])
    expect(await remove()).toMatchObject({ status: 'succeeded' })
  })
}

describe('project-scoped test database', () => {
  let bin: string
  let state: string
  let calls: string
  let project: string
  // A fake docker CLI: the state file holds the repo-root label of this
  // project's running container; `compose down` clears it unless told to fail.
  beforeEach(async () => {
    bin = join(root, 'docker-bin')
    state = join(root, 'docker-state')
    calls = join(root, 'docker-calls')
    project = testDbProjectName(ownership.worktree)
    await mkdir(bin)
    await writeFile(
      join(bin, 'docker'),
      `#!/bin/sh
echo "$*" >> "${calls}"
[ -f "${root}/docker-broken" ] && exit 1
case "$1" in
  ps) [ "$4" = "label=com.docker.compose.project=${project}" ] && [ -f "${state}" ] && cat "${state}"; exit 0 ;;
  compose) [ -f "${root}/docker-stuck" ] && exit 1; rm -f "${state}"; exit 0 ;;
esac
exit 2
`,
      { mode: 0o755 }
    )
  })
  const removeWithDocker = () =>
    runtime.removeOwnedWorktree((args) => exec(['env', `PATH=${bin}:${process.env.PATH}`, ...args]), {
      ownership,
      head,
      operationId: crypto.randomUUID(),
    })
  const dockerCalls = async () => ((await Bun.file(calls).exists()) ? await readFile(calls, 'utf8') : '')

  test('tears down only this worktree’s running test database before removal', async () => {
    await writeFile(join(ownership.worktree, '.test-db-port'), '55432')
    await writeFile(state, `${ownership.worktree}\n`)
    expect(await removeWithDocker()).toMatchObject({ status: 'succeeded' })
    expect(await dockerCalls()).toContain(`compose -p ${project} down --volumes`)
    expect(await Bun.file(state).exists()).toBe(false)
  })

  test('removes without touching Docker resources when no test database is running', async () => {
    await writeFile(join(ownership.worktree, '.test-db-port'), '55432')
    expect(await removeWithDocker()).toMatchObject({ status: 'succeeded' })
    expect(await dockerCalls()).not.toContain('compose -p')
  })

  test('never stops a project labelled with another worktree', async () => {
    await writeFile(state, `${root}/other-worktree\n`)
    expect(await removeWithDocker()).toMatchObject({
      status: 'retained',
      reason: expect.stringContaining('not labelled with this worktree'),
    })
    expect(await dockerCalls()).not.toContain('compose -p')
    expect(await Bun.file(state).exists()).toBe(true)
  })

  test('defers when the recorded test database cannot be verified or stopped', async () => {
    await writeFile(join(ownership.worktree, '.test-db-port'), '55432')
    await writeFile(join(root, 'docker-broken'), '')
    expect(await removeWithDocker()).toMatchObject({
      status: 'retained',
      reason: expect.stringContaining('Could not verify'),
    })
    await rm(join(root, 'docker-broken'))
    await writeFile(join(root, 'docker-stuck'), '')
    await writeFile(state, `${ownership.worktree}\n`)
    expect(await removeWithDocker()).toMatchObject({
      status: 'retained',
      reason: expect.stringContaining('Could not stop'),
    })
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
  })

  test('does not tear down the test database when uncommitted changes block removal', async () => {
    await writeFile(state, `${ownership.worktree}\n`)
    await writeFile(join(ownership.worktree, 'notes'), 'uncommitted')
    expect(await removeWithDocker()).toMatchObject({ status: 'retained' })
    expect(await dockerCalls()).not.toContain('compose -p')
  })
})

test('accepts the empty private refs directory created by newer Git without discarding private refs', async () => {
  const refs = join(ownership.gitDirectory, 'refs')
  await mkdir(refs, { recursive: true })
  expect(await remove()).toMatchObject({ status: 'succeeded' })
})

describe('rewritten or abandoned history', () => {
  let remote: string
  let rewritten: string[]
  // A delivered branch that was pushed, rebased onto a moved main, force-pushed,
  // squash-merged and then deleted on the remote: the pre-rebase commits now
  // live only in this worktree's HEAD reflog and ORIG_HEAD.
  beforeEach(async () => {
    remote = join(root, 'remote.git')
    await exec(['git', 'init', '--bare', '-b', 'main', remote])
    await exec(['git', '-C', repo, 'remote', 'set-url', 'origin', remote])
    await exec(['git', '-C', repo, 'push', 'origin', 'main'])
    rewritten = [await commit('first draft'), await commit('second draft')]
    await exec(['git', '-C', ownership.worktree, 'push', '-u', 'origin', 'feature'])
    await writeFile(join(repo, 'OTHER'), 'moved main\n')
    await exec(['git', '-C', repo, 'add', 'OTHER'])
    await exec([
      'git',
      '-C',
      repo,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      'main moved',
    ])
    await exec(['git', '-C', repo, 'push', 'origin', 'main'])
    await exec(['git', '-C', ownership.worktree, 'fetch', 'origin'])
    await exec(['git', '-C', ownership.worktree, 'reset', '--hard', 'origin/main'])
    head = await commit('rebased feature')
    await exec(['git', '-C', ownership.worktree, 'push', '--force', 'origin', 'feature'])
    await exec(['git', '-C', repo, 'merge', '--squash', 'feature'])
    await exec([
      'git',
      '-C',
      repo,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      'squash',
    ])
    await exec(['git', '-C', repo, 'push', 'origin', 'main', ':feature'])
    await exec(['git', '-C', repo, 'fetch', '--prune', 'origin'])
    expect(await exec(['git', '-C', ownership.worktree, 'status', '--porcelain'])).toBe('')
  })

  test('archives reflog-only pre-rebase commits under one shared ref, removes, and keeps them reachable', async () => {
    const receipt = await remove()
    expect(receipt).toMatchObject({
      status: 'succeeded',
      reason: expect.stringContaining(`archived under refs/ficus-archive/${basename(ownership.worktree)}/`),
      archivedRefs: [archiveRef(rewritten[1]!)],
    })
    await expectPreserved(...rewritten)
    expect(await archiveRefs()).toEqual([`${archiveRef(rewritten[1]!)} ${rewritten[1]}`])
    expect((await exec(['git', '-C', repo, 'rev-parse', 'feature'])).trim()).toBe(head)
  })

  test('a repeated cleanup reuses matching archive refs without duplicating them', async () => {
    await exec(['git', '-C', repo, 'update-ref', archiveRef(rewritten[1]!), rewritten[1]!])
    const before = await archiveRefs()
    expect(await remove()).toMatchObject({ status: 'succeeded', archivedRefs: [archiveRef(rewritten[1]!)] })
    expect(await archiveRefs()).toEqual(before)
  })

  test('never clobbers an archive ref that points elsewhere', async () => {
    await exec(['git', '-C', repo, 'update-ref', archiveRef(rewritten[1]!), head])
    expect(await remove()).toMatchObject({ status: 'retained', reason: expect.stringContaining('does not match') })
    expect(await archiveRefs()).toEqual([`${archiveRef(rewritten[1]!)} ${head}`])
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
  })

  test('keeps today’s deferral when the archive ref cannot be written', async () => {
    const bin = join(root, 'bin')
    await mkdir(bin)
    const git = Bun.which('git')!
    await writeFile(
      join(bin, 'git'),
      `#!/bin/sh\ncase " $* " in\n  *" update-ref "*) exit 1 ;;\n  *) exec "${git}" "$@" ;;\nesac\n`,
      { mode: 0o755 }
    )
    const failingWrites = (args: string[]) => exec(['env', `PATH=${bin}:${process.env.PATH}`, ...args])
    expect(
      await runtime.removeOwnedWorktree(failingWrites, { ownership, head, operationId: crypto.randomUUID() })
    ).toMatchObject({ status: 'retained', reason: expect.stringContaining('could not archive') })
    expect(await archiveRefs()).toEqual([])
    expect(await readFile(join(ownership.gitDirectory, 'logs/HEAD'), 'utf8')).toContain(rewritten[1]!)
  })

  test('keeps today’s deferral when a conflicting ref blocks the archive namespace', async () => {
    await exec(['git', '-C', repo, 'update-ref', `refs/ficus-archive/${basename(ownership.worktree)}`, head])
    expect(await remove()).toMatchObject({ status: 'retained', reason: expect.stringContaining('could not archive') })
    expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(true)
  })

  test('a dirty tree still defers and writes no archive ref', async () => {
    await writeFile(join(ownership.worktree, 'notes'), 'uncommitted')
    expect(await remove()).toMatchObject({
      status: 'retained',
      reason: 'Uncommitted changes: modified, staged or untracked (not ignored) files',
    })
    expect(await archiveRefs()).toEqual([])
  })
})

test('archives under a stable hashed scope when the worktree name is not a valid refname component', async () => {
  await prepareRepository(
    exec,
    root,
    { repository: repo, branch: 'odd', baseBranch: 'main', baseSource: 'local', worktree: 'worktrees/fix..thing' },
    'odd',
    {},
    (value) => {
      ownership = value
    }
  )
  expect(basename(ownership.worktree)).toBe('fix..thing')
  const abandoned = await commit('abandoned')
  await exec(['git', '-C', ownership.worktree, 'reset', '--hard', head])
  const scope = createHash('sha256').update(ownership.worktree).digest('hex').slice(0, 16)
  const ref = `refs/ficus-archive/${scope}/${abandoned}`
  expect(await remove()).toMatchObject({ status: 'succeeded', archivedRefs: [ref] })
  expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(false)
  expect(await archiveRefs()).toEqual([`${ref} ${abandoned}`])
})

// Reconcile reads the Linux process table before settling an operation without a
// receipt, and refuses elsewhere, so those cases run only on Linux.
const linuxTest = test.skipIf(process.platform !== 'linux')
const recoveryInput = () => ({ ownership, head, operationId: crypto.randomUUID() })
async function failedReceipt(input: ReturnType<typeof recoveryInput>) {
  const serialized = JSON.stringify({
    head: input.head,
    operationId: input.operationId,
    ownership: Object.fromEntries(Object.entries(input.ownership).sort(([a], [b]) => a.localeCompare(b))),
  })
  const active = join(ownership.commonDirectory, 'tau-worktree-cleanup', input.operationId)
  await mkdir(active, { recursive: true })
  const receipt = JSON.stringify({
    status: 'failed',
    reason: 'Synthetic terminal failure',
    operationId: input.operationId,
    digest: createHash('sha256').update(serialized).digest('hex'),
  })
  await writeFile(join(active, 'receipt.json'), receipt)
  return { active, receipt }
}

test('reconciliation seals an undispatched claim without removal, including a delayed remove request', async () => {
  const input = recoveryInput()
  const result = await runtime.reconcileWorktreeRemoval(exec, input)
  expect(result.status).toBe('retained')
  expect(await runtime.removeOwnedWorktree(exec, input)).toMatchObject({ status: 'failed', reconciled: true })
  expect(await runtime.reconcileWorktreeRemoval(exec, input)).toEqual(result)
  expect(await readFile(join(ownership.worktree, 'README'), 'utf8')).toBe('recoverable\n')
})

/** A process whose command line names the operation, like a runner that is still alive. */
function holdOperation(operationId: string) {
  return Bun.spawn(['sh', '-c', 'sleep 60; true', 'holder', operationId], { stdout: 'ignore', stderr: 'ignore' })
}

linuxTest('an active operation without receipt stays uncertain while a live process holds it', async () => {
  const input = recoveryInput()
  const active = join(ownership.commonDirectory, 'tau-worktree-cleanup', input.operationId)
  await mkdir(active, { recursive: true })
  const holder = holdOperation(input.operationId)
  try {
    const result = await runtime.reconcileWorktreeRemoval(exec, input)
    expect(result).toMatchObject({ status: 'uncertain', tree: 'present' })
    expect(result.reason).toContain('a live process still holds the operation')
    expect(await Bun.file(join(active, 'receipt.json')).exists()).toBe(false)
    await expect(runtime.readWorktreeRemovalReceipt(exec, input)).rejects.toThrow()
  } finally {
    holder.kill()
    await holder.exited
  }
  // Once no process holds it, the interruption is sealed and settled from runtime state.
  expect(await runtime.reconcileWorktreeRemoval(exec, input)).toMatchObject({ status: 'retained', reconciled: true })
  expect(await readFile(join(ownership.worktree, 'README'), 'utf8')).toBe('recoverable\n')
})

for (const state of ['present', 'missing', 'replaced'] as const) {
  linuxTest(
    `an abandoned operation without receipt is sealed and settles only from proof when its tree is ${state}`,
    async () => {
      const input = recoveryInput()
      await mkdir(join(ownership.commonDirectory, 'tau-worktree-cleanup', input.operationId), { recursive: true })
      if (state !== 'present') await rename(ownership.worktree, ownership.worktree + '-original')
      if (state === 'replaced') await mkdir(ownership.worktree)
      const result = await runtime.reconcileWorktreeRemoval(exec, input)
      // The registered intact tree is retained; anything else stays fenced with its reason.
      if (state === 'present') expect(result).toMatchObject({ status: 'retained', reconciled: true })
      else {
        expect(result).toMatchObject({ status: 'uncertain', tree: state })
        expect(result.reason).toContain('registration present')
      }
      // The sealing tombstone is immutable, so a delayed original request only replays it.
      expect(await runtime.readWorktreeRemovalReceipt(exec, input)).toMatchObject({
        status: 'failed',
        reconciled: true,
      })
      expect(await runtime.removeOwnedWorktree(exec, input)).toMatchObject({ status: 'failed', reconciled: true })
      expect(await runtime.reconcileWorktreeRemoval(exec, input)).toEqual(result)
      if (state !== 'replaced')
        expect(
          await readFile(join(ownership.worktree + (state === 'present' ? '' : '-original'), 'README'), 'utf8')
        ).toBe('recoverable\n')
    }
  )
}

test('a terminal failed removal with the original registered tree converges to retention without changing its receipt', async () => {
  const input = recoveryInput()
  const { active, receipt } = await failedReceipt(input)
  // Retention must preserve dirty and unpublished work, not try removing it again.
  await writeFile(join(ownership.worktree, 'README'), 'dirty evidence')
  const result = await runtime.reconcileWorktreeRemoval(exec, input)
  expect(result.status).toBe('retained')
  expect(await readFile(join(active, 'receipt.json'), 'utf8')).toBe(receipt)
  expect(await runtime.readWorktreeRemovalReceipt(exec, input)).toMatchObject({ status: 'failed' })
  expect(await runtime.reconcileWorktreeRemoval(exec, input)).toEqual(result)
  expect(await runtime.removeOwnedWorktree(exec, input)).toMatchObject({ status: 'failed' })
  expect(await readFile(join(ownership.worktree, 'README'), 'utf8')).toBe('dirty evidence')
})

for (const state of ['missing', 'partial', 'replaced'] as const) {
  test(`terminal failed removal reconciles only proven absence, not a ${state} residual or replacement`, async () => {
    const input = recoveryInput()
    const { active, receipt } = await failedReceipt(input)
    if (state === 'missing') await exec(['git', '-C', repo, 'worktree', 'remove', '--', ownership.worktree])
    else await rename(ownership.worktree, ownership.worktree + '-original')
    if (state === 'replaced') await mkdir(ownership.worktree)
    const result = await runtime.reconcileWorktreeRemoval(exec, input)
    expect(result.status).toBe(state === 'missing' ? 'succeeded' : 'uncertain')
    expect(await readFile(join(active, 'receipt.json'), 'utf8')).toBe(receipt)
  })
}

linuxTest(
  'reconciliation never removes through a repository compatibility symlink with an operation marker',
  async () => {
    const input = recoveryInput()
    await failedReceipt(input)
    await rename(repo, repo + '-renamed')
    await symlink(repo + '-renamed', repo)
    const result = await runtime.reconcileWorktreeRemoval(exec, input)
    expect(result).toMatchObject({ status: 'uncertain', tree: 'present' })
    expect(result.reason).toContain(`now resolves to ${repo}-renamed`)
    await expect(runtime.removeOwnedWorktree(exec, input)).rejects.toThrow(/Canonical path changed/)
    expect(await readFile(join(ownership.worktree, 'README'), 'utf8')).toBe('recoverable\n')
  }
)

// Shape of a production case: the repository was renamed and its old path left as
// a symlink after the claim, so every runner refused it before writing a marker.
linuxTest(
  'an undispatched claim behind a repository compatibility symlink is sealed and retained untouched',
  async () => {
    const input = recoveryInput()
    await rename(repo, repo + '-renamed')
    await symlink(repo + '-renamed', repo)
    await expect(runtime.removeOwnedWorktree(exec, input)).rejects.toThrow(/Canonical path changed/)
    const holder = holdOperation(input.operationId)
    try {
      expect(await runtime.reconcileWorktreeRemoval(exec, input)).toMatchObject({ status: 'uncertain' })
    } finally {
      holder.kill()
      await holder.exited
    }
    const result = await runtime.reconcileWorktreeRemoval(exec, input)
    expect(result).toMatchObject({ status: 'retained', reconciled: true })
    expect(result.reason).toContain(`now resolves to ${repo}-renamed`)
    expect(await runtime.reconcileWorktreeRemoval(exec, input)).toEqual(result)
    // A reconcile interrupted after its seal but before settlement resumes the same outcome.
    const active = join(repo + '-renamed', '.git', 'tau-worktree-cleanup', input.operationId)
    await rm(join(active, 'reconciliation.json'))
    expect(await runtime.reconcileWorktreeRemoval(exec, input)).toMatchObject({
      status: 'retained',
      reason: result.reason,
    })
    // The seal lives in the real repository; a delayed request still refuses the alias.
    expect(
      await Bun.file(
        join(repo + '-renamed', '.git', 'tau-worktree-cleanup', input.operationId, 'receipt.json')
      ).exists()
    ).toBe(true)
    await expect(runtime.removeOwnedWorktree(exec, input)).rejects.toThrow(/Canonical path changed/)
    expect(await readFile(join(ownership.worktree, 'README'), 'utf8')).toBe('recoverable\n')
  }
)

for (const phase of ['before-removal', 'after-removal'] as const) {
  linuxTest(
    `a runner crash ${phase} is sealed only after no process holds it, then settles from runtime state`,
    async () => {
      const input = recoveryInput()
      const crash = (args: string[]) => {
        const modified = [...args]
        modified[2] = modified[2]!.replace(
          phase === 'before-removal'
            ? 'let removalStarted = false;'
            : 'const result = { ...outcome, operationId, digest };',
          'process.exit(88);'
        )
        return exec(modified)
      }
      await expect(runtime.removeOwnedWorktree(crash, input)).rejects.toThrow()
      await expect(runtime.readWorktreeRemovalReceipt(exec, input)).rejects.toThrow()
      expect(await runtime.reconcileWorktreeRemoval(exec, input)).toMatchObject({
        status: phase === 'before-removal' ? 'retained' : 'succeeded',
        reconciled: true,
      })
      expect(await Bun.file(join(ownership.worktree, 'README')).exists()).toBe(phase === 'before-removal')
    }
  )
}

linuxTest('reconciliation leaves a genuinely running operation alone until it publishes terminal proof', async () => {
  const input = recoveryInput()
  const barrier = join(root, 'runner-barrier')
  await exec(['mkfifo', barrier])
  let child: ReturnType<typeof Bun.spawn> | undefined
  let signalReady!: () => void
  let failReady!: (error: unknown) => void
  const ready = new Promise<void>((resolve, reject) => {
    signalReady = resolve
    failReady = reject
  })
  const running = runtime.removeOwnedWorktree(async (args) => {
    const modified = [...args]
    modified[2] = modified[2]!.replace(
      'let removalStarted = false;',
      `console.log('RUNNER_READY'); fs.readFileSync(${JSON.stringify(barrier)}); let removalStarted = false;`
    )
    child = Bun.spawn(modified, { stdout: 'pipe', stderr: 'pipe' })
    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toContain('RUNNER_READY')
    signalReady()
    let result = ''
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      result += new TextDecoder().decode(chunk.value)
    }
    reader.releaseLock()
    if ((await child.exited) !== 0) throw Error('Synthetic runner failed')
    return result
  }, input)
  void running.catch(failReady)
  try {
    await ready
    expect(await runtime.reconcileWorktreeRemoval(exec, input)).toMatchObject({ status: 'uncertain' })
    await writeFile(barrier, 'continue')
    expect(await running).toMatchObject({ status: 'succeeded' })
    expect(await runtime.reconcileWorktreeRemoval(exec, input)).toMatchObject({ status: 'succeeded' })
  } finally {
    if (child && child.exitCode === null) child.kill()
    if (child) await child.exited
    await running.catch(() => {})
  }
})

test('a lost cancellation reply converges without deleting unpublished work or changing the operation', async () => {
  const input = recoveryInput()
  await writeFile(join(ownership.worktree, 'unpublished'), 'keep')
  await exec(['git', '-C', ownership.worktree, 'add', '.'])
  await exec([
    'git',
    '-C',
    ownership.worktree,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.com',
    'commit',
    '-m',
    'unpublished',
  ])
  const unpublished = (await exec(['git', '-C', ownership.worktree, 'rev-parse', 'HEAD'])).trim()
  await expect(
    runtime.reconcileWorktreeRemoval(async (args) => {
      await exec(args)
      throw Error('lost cancellation reply')
    }, input)
  ).rejects.toThrow('lost cancellation reply')
  expect(await runtime.reconcileWorktreeRemoval(exec, input)).toMatchObject({
    status: 'retained',
    operationId: input.operationId,
  })
  expect(await runtime.removeOwnedWorktree(exec, input)).toMatchObject({ status: 'failed', reconciled: true })
  expect((await exec(['git', '-C', ownership.worktree, 'rev-parse', 'HEAD'])).trim()).toBe(unpublished)
})

describe.skipIf(process.platform !== 'linux')('leftovers of a removal that stopped part-way', () => {
  let bin: string
  // Fake docker CLI driven by files: docker-testdb lists a test database container,
  // docker-mount holds the running container's mount source, docker-ps-hook runs
  // during `ps -q`, and docker-broken-<command> makes that command fail.
  beforeEach(async () => {
    bin = join(root, 'docker-bin')
    await mkdir(bin)
    await writeFile(
      join(bin, 'docker'),
      `#!/bin/sh
[ -f "${root}/docker-broken-$1$2" ] && exit 1
case "$1 $2" in
  "ps -a") [ -f "${root}/docker-testdb" ] && echo testdb; exit 0 ;;
  "ps -q") [ -f "${root}/docker-ps-hook" ] && sh "${root}/docker-ps-hook"; [ -f "${root}/docker-mount" ] && echo c1; exit 0 ;;
  inspect*) cat "${root}/docker-mount"; exit 0 ;;
esac
exit 2
`,
      { mode: 0o755 }
    )
  })
  const withDocker = (args: string[]) => exec(['env', `PATH=${bin}:${process.env.PATH}`, ...args])
  const reconcile = (input: ReturnType<typeof recoveryInput>) => runtime.reconcileWorktreeRemoval(withDocker, input)
  const active = (input: ReturnType<typeof recoveryInput>) =>
    join(ownership.commonDirectory, 'tau-worktree-cleanup', input.operationId)

  /** Mirrors git worktree remove failing inside node_modules: its deletion pass stops
   * at the first error, then Git still deletes the private directory and registration.
   * 'failed' is a receipt from a runner before the removal-started record; 'none' is a
   * killed runner that recorded removal-started; 'never' is a claim that never began. */
  async function partialRemoval(receipt: 'failed' | 'none' | 'never') {
    await mkdir(join(ownership.worktree, 'config/agent-types'), { recursive: true })
    await writeFile(join(ownership.worktree, 'config/agent-types/engineer.yaml'), 'role: engineer\n')
    await writeFile(join(ownership.worktree, '.prettierignore'), 'dist\n')
    await exec(['git', '-C', ownership.worktree, 'add', '.'])
    await exec([
      'git',
      '-C',
      ownership.worktree,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      'delivered',
    ])
    const delivered = (await exec(['git', '-C', ownership.worktree, 'rev-parse', 'HEAD'])).trim()
    const input = { ownership, head: delivered, operationId: crypto.randomUUID() }
    if (receipt === 'failed') await failedReceipt(input)
    else if (receipt === 'none') {
      await mkdir(active(input), { recursive: true })
      await writeFile(join(active(input), 'removal-started'), '')
    }
    await mkdir(join(ownership.worktree, 'node_modules/pkg/node_modules/.bin'), { recursive: true })
    await writeFile(join(ownership.worktree, 'node_modules/pkg/index.js'), 'module.exports = 1\n')
    await writeFile(join(ownership.worktree, '.env'), 'ignored\n')
    await writeFile(join(ownership.commonDirectory, 'info/exclude'), '.env\n')
    await writeFile(join(root, 'outside'), 'keep')
    await symlink(join(root, 'outside'), join(ownership.worktree, 'node_modules/pkg/node_modules/.bin/outside'))
    await mkdir(join(ownership.worktree, 'dist'))
    await writeFile(join(ownership.worktree, 'dist/app.tsbuildinfo'), '{}')
    // Removal already deleted these, including the .gitignore that names node_modules.
    // For 'never', something else (a manual prune) removed the Git records instead.
    for (const name of ['README', '.gitignore', '.git']) await rm(join(ownership.worktree, name))
    await rm(ownership.gitDirectory, { recursive: true })
    return input
  }

  for (const receipt of ['failed', 'none'] as const) {
    test(`regenerable leftovers are removed and settle as succeeded (receipt: ${receipt})`, async () => {
      const input = await partialRemoval(receipt)
      const result = await reconcile(input)
      expect(result).toMatchObject({ status: 'succeeded', reconciled: true })
      expect(await realpath(ownership.worktree).catch(() => 'missing')).toBe('missing')
      expect(await readdir(dirname(ownership.worktree))).not.toContain(
        `${basename(ownership.worktree)}.reclaim-${input.operationId}`
      )
      expect(await readFile(join(root, 'outside'), 'utf8')).toBe('keep')
      expect(await readFile(join(repo, 'README'), 'utf8')).toBe('recoverable\n')
      expect((await exec(['git', '-C', repo, 'rev-parse', 'feature'])).trim()).toBe(input.head)
      expect(await reconcile(input)).toEqual(result)
    })
  }

  test('a tree whose Git records vanished before this operation removed anything is retained untouched', async () => {
    const input = await partialRemoval('never')
    const result = await reconcile(input)
    expect(result).toMatchObject({ status: 'retained', reconciled: true })
    expect(result.reason).toContain("No record proves this operation's removal began")
    expect(await readFile(join(ownership.worktree, '.env'), 'utf8')).toBe('ignored\n')
    expect(await readFile(join(ownership.worktree, 'config/agent-types/engineer.yaml'), 'utf8')).toBe(
      'role: engineer\n'
    )
    // The tombstone blocks a delayed original request from ever removing it.
    expect(await runtime.removeOwnedWorktree(withDocker, input)).toMatchObject({ status: 'failed', reconciled: true })
    expect(await reconcile(input)).toEqual(result)
  })

  for (const kind of ['modified', 'untracked'] as const) {
    test(`${kind} leftover files stay fenced with a specific reason`, async () => {
      const input = await partialRemoval('failed')
      const file = kind === 'modified' ? 'config/agent-types/engineer.yaml' : 'config/notes.md'
      await writeFile(join(ownership.worktree, file), 'unsaved work\n')
      const result = await reconcile(input)
      expect(result).toMatchObject({ status: 'uncertain', tree: 'present' })
      expect(result.reason).toContain(kind === 'modified' ? 'tracked files differ' : 'untracked files')
      expect(result.reason).toContain(file)
      expect(await readFile(join(ownership.worktree, file), 'utf8')).toBe('unsaved work\n')
      expect(await Bun.file(join(ownership.worktree, 'node_modules/pkg/index.js')).exists()).toBe(true)
    })
  }

  test('a file written while the slower checks run is caught by the final proof and the tree is restored', async () => {
    const input = await partialRemoval('failed')
    await writeFile(join(root, 'docker-ps-hook'), `echo late > "${join(ownership.worktree, 'config/late.md')}"\n`)
    const result = await reconcile(input)
    expect(result).toMatchObject({ status: 'uncertain', tree: 'present' })
    expect(result.reason).toContain('config/late.md')
    expect(await readFile(join(ownership.worktree, 'config/late.md'), 'utf8')).toBe('late\n')
    expect(await readFile(join(ownership.worktree, '.env'), 'utf8')).toBe('ignored\n')
  })

  test('a reconcile interrupted after quarantining the leftovers restores them and proves everything again', async () => {
    const input = await partialRemoval('failed')
    const quarantine = `${ownership.worktree}.reclaim-${input.operationId}`
    await rename(ownership.worktree, quarantine)
    await writeFile(join(quarantine, 'config/notes.md'), 'unsaved work\n')
    const blocked = await reconcile(input)
    expect(blocked).toMatchObject({ status: 'uncertain', tree: 'present' })
    expect(blocked.reason).toContain('config/notes.md')
    expect(await readFile(join(ownership.worktree, 'config/notes.md'), 'utf8')).toBe('unsaved work\n')
    await rm(join(ownership.worktree, 'config/notes.md'))
    await rename(ownership.worktree, quarantine)
    expect(await reconcile(input)).toMatchObject({ status: 'succeeded' })
    expect(await realpath(quarantine).catch(() => 'missing')).toBe('missing')
  })

  test.skipIf(!Bun.which('dash'))(
    'settles when dash runs the runner and leaves a zombie here-document writer',
    async () => {
      const input = await partialRemoval('none')
      const viaDash = (args: string[]) => withDocker(args[0] === 'sh' ? [Bun.which('dash')!, ...args.slice(1)] : args)
      expect(await runtime.reconcileWorktreeRemoval(viaDash, input)).toMatchObject({ status: 'succeeded' })
    }
  )

  for (const leftover of ['tree', 'quarantine'] as const) {
    test(`a concurrent runner of the same operation blocks any rename or delete of the ${leftover}`, async () => {
      const input = await partialRemoval('failed')
      const quarantine = `${ownership.worktree}.reclaim-${input.operationId}`
      if (leftover === 'quarantine') await rename(ownership.worktree, quarantine)
      const where = leftover === 'tree' ? ownership.worktree : quarantine
      const holder = holdOperation(input.operationId)
      try {
        const result = await reconcile(input)
        expect(result).toMatchObject({ status: 'uncertain' })
        expect(result.reason).toContain('Another runner for this operation is still running')
        expect(await readFile(join(where, '.env'), 'utf8')).toBe('ignored\n')
        expect(await realpath(leftover === 'tree' ? quarantine : ownership.worktree).catch(() => 'missing')).toBe(
          'missing'
        )
      } finally {
        holder.kill()
        await holder.exited
      }
      expect(await reconcile(input)).toMatchObject({ status: 'succeeded' })
      expect(await realpath(where).catch(() => 'missing')).toBe('missing')
    })
  }

  // Reproduces two reconciles of one operation: runner A renames the leftovers to
  // the reclaim name just after runner B checked for a quarantine, so B sees the
  // tree missing. B must not record an immutable success, because A's late proof
  // can still fail and rename the tree back.
  const quarantinedAfterTopCheck = (args: string[]) => {
    const modified = [...args]
    modified[2] = modified[2]!.replace(
      'const state = treeState();',
      'if (exists(o.worktree)) fs.renameSync(o.worktree, quarantine); const state = treeState();'
    )
    return withDocker(modified)
  }
  const settlement = (input: ReturnType<typeof recoveryInput>) => join(active(input), 'reconciliation.json')

  test('a reconcile racing a live runner that quarantined the leftovers records no success', async () => {
    const input = await partialRemoval('failed')
    const quarantine = `${ownership.worktree}.reclaim-${input.operationId}`
    const holder = holdOperation(input.operationId)
    try {
      const result = await runtime.reconcileWorktreeRemoval(quarantinedAfterTopCheck, input)
      expect(result).toMatchObject({ status: 'uncertain' })
      expect(result.reason).toContain('Another runner for this operation is still running')
      expect(await Bun.file(settlement(input)).exists()).toBe(false)
      expect(await readFile(join(quarantine, '.env'), 'utf8')).toBe('ignored\n')
    } finally {
      holder.kill()
      await holder.exited
    }
    // Runner A's late proof failed, so it renamed the tree back. It is still fenced.
    await rename(quarantine, ownership.worktree)
    await writeFile(join(ownership.worktree, 'config/notes.md'), 'unsaved work\n')
    const blocked = await reconcile(input)
    expect(blocked).toMatchObject({ status: 'uncertain', tree: 'present' })
    expect(blocked.reason).toContain('config/notes.md')
    expect(await readFile(join(ownership.worktree, 'config/notes.md'), 'utf8')).toBe('unsaved work\n')
  })

  test('a reclaim directory left by an ended runner is not proven absence', async () => {
    const input = await partialRemoval('failed')
    const quarantine = `${ownership.worktree}.reclaim-${input.operationId}`
    const result = await runtime.reconcileWorktreeRemoval(quarantinedAfterTopCheck, input)
    expect(result).toMatchObject({ status: 'uncertain' })
    expect(result.reason).toContain(quarantine)
    expect(await Bun.file(settlement(input)).exists()).toBe(false)
    expect(await readFile(join(quarantine, '.env'), 'utf8')).toBe('ignored\n')
    // The next reconcile restores it and proves everything again.
    expect(await reconcile(input)).toMatchObject({ status: 'succeeded' })
    expect(await realpath(quarantine).catch(() => 'missing')).toBe('missing')
  })

  for (const form of ['-C', 'file://'] as const) {
    test(`a process naming the worktree as ${form}<path> holds an operation without receipt`, async () => {
      const input = await partialRemoval('none')
      const child = Bun.spawn(['sh', '-c', 'sleep 60; true', 'git', `${form}${ownership.worktree}`, 'status'])
      try {
        const result = await reconcile(input)
        expect(result).toMatchObject({ status: 'uncertain' })
        expect(result.reason).toContain('names the worktree in its command line')
        expect(await Bun.file(join(ownership.worktree, 'node_modules/pkg/index.js')).exists()).toBe(true)
      } finally {
        child.kill()
        await child.exited
      }
      expect(await reconcile(input)).toMatchObject({ status: 'succeeded' })
    })
  }

  test('identity failures before settlement surface their specific reason', async () => {
    const input = await partialRemoval('failed')
    const result = await runtime.reconcileWorktreeRemoval(withDocker, {
      ...input,
      ownership: { ...ownership, gitDirectory: join(root, 'elsewhere') },
    })
    expect(result).toMatchObject({ status: 'uncertain', tree: 'present' })
    expect(result.reason).toContain('Unsafe worktree ownership')
  })

  test.skipIf(!Bun.which('python3'))(
    'an unreadable process named like a session helper is not exempt from the live-user check',
    async () => {
      const input = await partialRemoval('failed')
      // Non-dumpable, so its working directory is hidden even from its own user.
      const script =
        'import ctypes, os, time; libc = ctypes.CDLL(None); libc.prctl(4, 0, 0, 0, 0); ' +
        "libc.prctl(15, b'ssh-agent', 0, 0, 0); print('ready', flush=True); time.sleep(60)"
      const helper = Bun.spawn(['python3', '-c', script], {
        cwd: join(ownership.worktree, 'node_modules/pkg'),
        stdout: 'pipe',
      })
      try {
        const reader = (helper.stdout as ReadableStream<Uint8Array>).getReader()
        expect(new TextDecoder().decode((await reader.read()).value)).toContain('ready')
        reader.releaseLock()
        const result = await reconcile(input)
        expect(result).toMatchObject({ status: 'uncertain' })
        expect(result.reason).toContain('(ssh-agent, pid')
        expect(await Bun.file(join(ownership.worktree, 'node_modules/pkg/index.js')).exists()).toBe(true)
      } finally {
        helper.kill()
        await helper.exited
      }
    }
  )

  test('a process naming a sibling path that shares a prefix does not hold the operation', async () => {
    const input = await partialRemoval('none')
    const sibling = Bun.spawn(['sh', '-c', 'sleep 60; true', 'shell', ownership.worktree + '-other'])
    try {
      expect(await reconcile(input)).toMatchObject({ status: 'succeeded' })
    } finally {
      sibling.kill()
      await sibling.exited
    }
  })

  test('a live process using the leftovers keeps them fenced', async () => {
    const input = await partialRemoval('failed')
    const user = Bun.spawn(['sleep', '60'], { cwd: join(ownership.worktree, 'node_modules/pkg') })
    try {
      const result = await reconcile(input)
      expect(result).toMatchObject({ status: 'uncertain' })
      expect(result.reason).toContain('a live process of the runtime user is using the leftover directory')
      expect(await Bun.file(join(ownership.worktree, 'node_modules/pkg/index.js')).exists()).toBe(true)
    } finally {
      user.kill()
      await user.exited
    }
    expect(await reconcile(input)).toMatchObject({ status: 'succeeded' })
  })

  test('an orphaned Git child naming the worktree keeps an operation without receipt unsealed', async () => {
    const input = await partialRemoval('none')
    // Like `git worktree remove -- <path>` outliving its killed runner.
    const child = Bun.spawn(['sh', '-c', 'sleep 60; true', 'git', 'worktree', 'remove', '--', ownership.worktree])
    try {
      const result = await reconcile(input)
      expect(result).toMatchObject({ status: 'uncertain' })
      expect(result.reason).toContain('names the worktree in its command line')
      expect(await Bun.file(join(active(input), 'receipt.json')).exists()).toBe(false)
    } finally {
      child.kill()
      await child.exited
    }
    expect(await reconcile(input)).toMatchObject({ status: 'succeeded' })
  })

  test('containers that mount the leftovers or hold its test database keep them fenced', async () => {
    const input = await partialRemoval('failed')
    await writeFile(join(root, 'docker-mount'), join(ownership.worktree, 'node_modules') + '\n')
    const mounted = await reconcile(input)
    expect(mounted).toMatchObject({ status: 'uncertain' })
    expect(mounted.reason).toContain('a running container mounts the leftover directory')
    await writeFile(join(root, 'docker-mount'), join(root, 'elsewhere') + '\n')
    await writeFile(join(root, 'docker-testdb'), '')
    const testDb = await reconcile(input)
    expect(testDb.reason).toContain(`its test database (Compose project ${testDbProjectName(ownership.worktree)})`)
    expect(await Bun.file(join(ownership.worktree, 'node_modules/pkg/index.js')).exists()).toBe(true)
    await rm(join(root, 'docker-testdb'))
    expect(await reconcile(input)).toMatchObject({ status: 'succeeded' })
  })

  for (const [broken, reason] of [
    ['ps-a', 'could not be checked'],
    ['ps-q', 'running containers could not be listed'],
    ['inspect', 'could not be checked for mounts'],
  ] as const) {
    test(`a failing docker ${broken} refuses instead of reading as no containers`, async () => {
      const input = await partialRemoval('failed')
      await writeFile(join(root, 'docker-mount'), join(ownership.worktree, 'node_modules') + '\n')
      await writeFile(join(root, `docker-broken-${broken === 'inspect' ? 'inspect--format' : broken}`), '')
      const result = await reconcile(input)
      expect(result).toMatchObject({ status: 'uncertain' })
      expect(result.reason).toContain(reason)
      expect(await Bun.file(join(ownership.worktree, 'node_modules/pkg/index.js')).exists()).toBe(true)
    })
  }

  test('leftovers stay fenced when the delivered head is on no surviving ref', async () => {
    const input = await partialRemoval('failed')
    await exec(['git', '-C', repo, 'branch', '-D', 'feature'])
    const result = await reconcile(input)
    expect(result).toMatchObject({ status: 'uncertain' })
    expect(result.reason).toContain('not on any surviving branch')
    expect(await Bun.file(join(ownership.worktree, 'config/agent-types/engineer.yaml')).exists()).toBe(true)
  })

  test('an interruption before Git removed its private directory asks for a prune instead of guessing', async () => {
    const input = recoveryInput()
    await failedReceipt(input)
    await rm(join(ownership.worktree, 'README'))
    await rm(join(ownership.worktree, '.git'))
    const result = await reconcile(input)
    expect(result).toMatchObject({ status: 'uncertain', tree: 'present' })
    expect(result.reason).toContain('git worktree prune')
    expect(await Bun.file(join(ownership.worktree, '.gitignore')).exists()).toBe(true)
  })
})

// Hosts without a Linux process table (for example a macOS host runtime) must still
// settle every outcome that leaves the tree alone; only take-over and deletion refuse.
describe('reconcile without a process table', () => {
  const noProcessTable = (args: string[]) => {
    const modified = [...args]
    modified[2] = modified[2]!.replaceAll("process.platform !== 'linux'", 'true')
    return exec(modified)
  }
  test('seals an undispatched claim and retains the tree', async () => {
    const input = recoveryInput()
    expect(await runtime.reconcileWorktreeRemoval(noProcessTable, input)).toMatchObject({ status: 'retained' })
    expect(await readFile(join(ownership.worktree, 'README'), 'utf8')).toBe('recoverable\n')
  })
  test('retains an intact registered tree after a failed removal', async () => {
    const input = recoveryInput()
    await failedReceipt(input)
    expect(await runtime.reconcileWorktreeRemoval(noProcessTable, input)).toMatchObject({ status: 'retained' })
  })
  test('records proven absence after a failed removal', async () => {
    const input = recoveryInput()
    await failedReceipt(input)
    await exec(['git', '-C', repo, 'worktree', 'remove', '--', ownership.worktree])
    expect(await runtime.reconcileWorktreeRemoval(noProcessTable, input)).toMatchObject({ status: 'succeeded' })
  })
  test('refuses to take over an operation without a receipt', async () => {
    const input = recoveryInput()
    await mkdir(join(ownership.commonDirectory, 'tau-worktree-cleanup', input.operationId), { recursive: true })
    const result = await runtime.reconcileWorktreeRemoval(noProcessTable, input)
    expect(result).toMatchObject({ status: 'uncertain' })
    expect(result.reason).toContain('process table is unavailable')
  })
})

test('removes a default worktree when the workspace is itself the repository, leaving the working copy intact', async () => {
  // The user's own working copy as the squad workspace: no remote, an uncommitted edit, Ficus files.
  await exec(['git', '-C', repo, 'remote', 'remove', 'origin'])
  await mkdir(join(repo, '.ficus'), { recursive: true })
  await writeFile(join(repo, '.ficus', '.env'), 'SECRET=1\n')
  await writeFile(join(repo, 'README'), 'uncommitted edit\n')
  let own: WorktreeOwnership | undefined
  await prepareRepository(exec, repo, { repository: '.', branch: 'local-feature' }, 'self', {}, (value) => {
    own = value
  })
  expect(own).toMatchObject({ workspace: repo, repository: repo, worktree: join(repo, '.ficus/worktrees/self') })
  expect(
    await runtime.removeOwnedWorktree(exec, { ownership: own!, head, operationId: crypto.randomUUID() })
  ).toMatchObject({ status: 'succeeded' })
  expect(await Bun.file(join(repo, '.ficus/worktrees/self/README')).exists()).toBe(false)
  expect(await readFile(join(repo, 'README'), 'utf8')).toBe('uncommitted edit\n')
  expect(await readFile(join(repo, '.ficus', '.env'), 'utf8')).toBe('SECRET=1\n')
  expect((await exec(['git', '-C', repo, 'rev-parse', 'local-feature'])).trim()).toBe(head)
  expect((await exec(['git', '-C', repo, 'status', '--porcelain'])).trim()).toBe('M README')
})
