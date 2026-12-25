import { expect, it } from 'bun:test'
import { randomBytes, randomUUID } from 'crypto'
import { createMigrationManifest, compareMigrationManifests } from './migration-manifest'
import { buildMigrationScanCommand, parseMigrationScanRecords } from './migration-scanner'
import { buildArchiveStreamCommand } from './box-manager'
import { PROMOTE_STAGED_ROOTS_PROGRAM } from './box-migrate'
import { boxUnixUser, boxUserShell, readBoxServerEnvCommand } from './box-paths'
import { prepareMigrationSource } from './migration-exposure-cleanup'
import type { Machine } from './queries'
import type { SshRunner } from './ssh'

const run = async (command: string, stdin?: string | Uint8Array) => {
  const proc = Bun.spawn(['bash', '-c', command], {
    stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

it('round-trips manifested durable roots through production archive and staged restore', async () => {
  if (process.getuid?.() !== 0) return
  const suffix = randomBytes(6).toString('hex')
  const sourceUser = `box_${suffix}`
  const targetUser = `box_${randomBytes(6).toString('hex')}`
  const operationId = randomUUID()
  const sourceHome = `/home/${sourceUser}`
  const targetHome = `/home/${targetUser}`
  const stagingHome = `${targetHome}/.ficus-migrate/${operationId}`
  const script = `${process.cwd()}/scripts/machine/box-provision.sh`
  const identity = {
    operationId,
    sandboxId: `agent_${randomUUID()}`,
    source: { machineId: 'source', generation: null, unixUser: sourceUser },
    target: { machineId: 'target', generation: null, unixUser: targetUser },
  }
  try {
    expect((await run(`useradd -m ${sourceUser}; useradd -m ${targetUser}`)).exitCode).toBe(0)
    expect(
      (
        await run(
          `install -d -o ${sourceUser} -g ${sourceUser} ${sourceHome}/workspace/'empty dir' ${sourceHome}/.private/nested; ` +
            `printf secret > ${sourceHome}/workspace/.hidden; printf unicode > '${sourceHome}/.private/nested/λ name'; ` +
            `ln -s missing ${sourceHome}/workspace/dangling; printf sealed > ${sourceHome}/workspace/sealed; chmod 200 ${sourceHome}/workspace/sealed; chown -R ${sourceUser}:${sourceUser} ${sourceHome}/workspace ${sourceHome}/.private; chmod 755 ${sourceHome}/workspace; chmod 700 ${sourceHome}/.private; ` +
            `install -d -o ${targetUser} -g ${targetUser} ${targetHome}/workspace ${targetHome}/.private`
        )
      ).exitCode
    ).toBe(0)
    const sourceScan = await run(buildMigrationScanCommand(sourceHome, sourceUser))
    expect(sourceScan.exitCode).toBe(0)
    const source = createMigrationManifest(identity, parseMigrationScanRecords(sourceScan.stdout))
    const archive = buildArchiveStreamCommand(sourceHome, ['workspace', '.private'], 'gzip')
    const restore = `sudo bash ${script} --unix-user ${targetUser} --restore-stream --codec gzip --state-dirs 'workspace .private' --staging-id ${operationId}`
    expect((await run(`${archive} | ${restore}`)).exitCode).toBe(0)
    const stagedScan = await run(buildMigrationScanCommand(stagingHome, targetUser))
    expect(stagedScan.exitCode).toBe(0)
    const staged = createMigrationManifest(identity, parseMigrationScanRecords(stagedScan.stdout))
    expect(compareMigrationManifests(source, staged)).toEqual({ ok: true })
    // An interrupted promotion can leave a tree with a read-only directory.
    await run(
      boxUserShell(
        targetUser,
        'mkdir -p "$1/workspace.next/ro"; touch "$1/workspace.next/ro/x"; chmod 555 "$1/workspace.next/ro"',
        [targetHome]
      )
    )
    const promote = await run(boxUserShell(targetUser, PROMOTE_STAGED_ROOTS_PROGRAM, [targetHome, stagingHome]))
    expect(promote).toEqual({ exitCode: 0, stdout: '', stderr: '' })
    const finalScan = await run(buildMigrationScanCommand(targetHome, targetUser))
    const final = createMigrationManifest(identity, parseMigrationScanRecords(finalScan.stdout))
    expect(compareMigrationManifests(source, final)).toEqual({ ok: true })
    expect((await run(`test -e ${stagingHome} || test -e ${targetHome}/workspace.next`)).exitCode).toBe(1)
  } finally {
    await run(`userdel -r ${sourceUser} 2>/dev/null || true; userdel -r ${targetUser} 2>/dev/null || true`)
  }
})

it('uses only what the box itself can reach when its paths lead out of the home', async () => {
  if (process.getuid?.() !== 0) return
  const sandboxId = `squad_${randomUUID()}`
  const user = boxUnixUser(sandboxId)
  const home = `/home/${user}`
  const outside = `/root/outside-${user}`
  const runner: SshRunner = { run: (_machine, command, opts) => run(command, opts?.stdin as string | undefined) }
  const outsideState = async () => (await run(`cd ${outside} && find . -printf '%p %U %m %s\\n' | sort`)).stdout
  try {
    await run(`mkdir -p ${outside}/.ficus; echo TOKEN=root >${outside}/server.env; chmod 755 /root ${outside}`)
    await run(`cp ${outside}/server.env ${outside}/.ficus/agent-secrets.env; chmod 600 ${outside}/server.env`)
    expect((await run(`useradd -m ${user}`)).exitCode).toBe(0)
    const asBox = (script: string) => run(boxUserShell(user, script, [home, outside]))
    const before = await outsideState()

    await asBox('mkdir -m 700 "$1/.ficus"; ln -s "$2/server.env" "$1/.ficus/server.env"')
    const linked = await run(readBoxServerEnvCommand(user))
    expect(linked).toMatchObject({ exitCode: 1, stdout: '' })
    await asBox('rm "$1/.ficus/server.env"; echo TOKEN=box >"$1/.ficus/server.env"')
    expect(await run(readBoxServerEnvCommand(user))).toEqual({ exitCode: 0, stdout: 'TOKEN=box\n', stderr: '' })

    const prepare = () =>
      prepareMigrationSource(runner, {} as Machine, sandboxId, { generatedEnv: async () => Buffer.from('CLEAN=1\n') })
    await asBox('ln -s "$2" "$1/workspace"; mkdir "$1/.private"')
    await expect(prepare()).rejects.toThrow('root-symlink')
    await asBox('rm "$1/workspace"; mkdir -p "$1/workspace/.ficus"; ln -s "$2/server.env" "$1/workspace/.ficus/.env"')
    await prepare()
    expect(
      (await run(`cat ${home}/workspace/.ficus/.env; stat -c '%F %U %a' ${home}/workspace/.ficus/.env`)).stdout
    ).toBe(`CLEAN=1\nregular file ${user} 600\n`)

    await asBox('rm -r "$1/.private"; ln -s "$2" "$1/.private"')
    const scan = await run(buildMigrationScanCommand(home, user))
    expect(scan.exitCode).toBe(40)
    expect(scan.stdout).not.toContain('agent-secrets')
    expect(await outsideState()).toBe(before)
  } finally {
    await run(`userdel -r ${user}; rm -rf ${outside}`)
  }
})
