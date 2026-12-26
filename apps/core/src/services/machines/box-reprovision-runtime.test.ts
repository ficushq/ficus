import { describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MachineBox } from './queries'
import { boxUnixUser } from './box-paths'
import {
  createReprovisionJournal,
  reprovisionJournalRoot,
  validateMaintenanceEvidence,
  REPROVISION_ALLOW_START,
  REPROVISION_GUARD_NAME,
  captureRuntimeCommand,
  restoreRuntimeCommand,
  readReprovisionEnvCommand,
  runningReprovisionProbeCommand,
  verifyInstalledCommand,
} from './box-reprovision-runtime'
import type { ReprovisionJournal } from './box-reprovision'

const sandboxId = 'agent_fixture'
const box = { sandboxId, unixUser: boxUnixUser(sandboxId), port: 50111 } as MachineBox

describe('offline reprovision maintenance guard', () => {
  const guard = `/run/systemd/system/ficus-api.service.d/${REPROVISION_GUARD_NAME}`
  const props = `LoadState=loaded\nActiveState=inactive\nDropInPaths=${guard}\n`
  const conditions = { type: 'a(sbbsi)', data: [['ConditionPathExists', false, false, REPROVISION_ALLOW_START, -1]] }
  it('accepts real systemd 255 busctl JSON for the effective non-trigger, non-negated condition', () => {
    expect(() => validateMaintenanceEvidence(props, conditions, guard)).not.toThrow()
  })
  it('refuses a live process, missing effective dropin, absent/reset condition, or negated/trigger guard', () => {
    expect(() => validateMaintenanceEvidence(props.replace('inactive', 'active'), conditions, guard)).toThrow()
    expect(() => validateMaintenanceEvidence(props.replace(guard, ''), conditions, guard)).toThrow()
    for (const data of [
      [],
      [['ConditionPathExists', false, true, REPROVISION_ALLOW_START, -1]],
      [['ConditionPathExists', true, false, REPROVISION_ALLOW_START, -1]],
      [['ConditionPathExists', false, false, '/different', -1]],
    ])
      expect(() => validateMaintenanceEvidence(props, { data }, guard)).toThrow()
  })
})

describe('durable reprovision journal', () => {
  it('atomically preserves original intent without storing env or bearer tokens', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'box-reprovision-journal-'))
    try {
      const root = join(temp, 'private')
      const journal = createReprovisionJournal(root)
      expect(await journal.read(sandboxId)).toBeNull()
      const value: ReprovisionJournal = {
        version: 1,
        identity: 'fixed identity plus token digest',
        done: false,
        runtime: {
          server: false,
          socket: false,
          proxy: false,
          docker: false,
          manager: false,
          linger: false,
          serverEnabled: false,
          socketEnabled: true,
          dockerEnabled: false,
        },
      }
      await journal.write(sandboxId, value)
      expect(await journal.read(sandboxId)).toEqual(value)
      expect((await stat(root)).mode & 0o077).toBe(0)
      const [name] = await readdir(root)
      expect((await stat(join(root, name!))).mode & 0o077).toBe(0)
      await journal.write(sandboxId, { ...value, done: true })
      expect((await journal.read(sandboxId))?.done).toBe(true)
      expect((await readdir(root)).length).toBe(1)
      expect(await readFile(join(root, name!), 'utf8')).not.toContain('authToken')
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  })
})

describe('reprovision journal location', () => {
  it('lives under Core HOME (owned by the account Core runs as), not in a root-only system directory', () => {
    expect(reprovisionJournalRoot('/home/ficus/.ficus')).toBe('/home/ficus/.ficus/box-reprovision')
    expect(createReprovisionJournal.toString()).toContain('reprovisionJournalRoot(getHomeDir())')
  })
})

describe('reprovision remote commands', () => {
  it('reads only the expected nonsymlink env file and does not source it', () => {
    const command = readReprovisionEnvCommand(box)
    expect(command).toContain('realpath -e')
    expect(command).toContain('[ ! -L "$file" ]')
    expect(command).not.toContain('source ')
    expect(command).not.toContain('. "$file"')
  })
  it('requires canonical environment and runtime units without legacy fallback', () => {
    const command = readReprovisionEnvCommand(box)
    expect(command).toContain(`/.ficus/server.env`)
    expect(command).toContain('[ -f "$file" ]')
    expect(captureRuntimeCommand(box)).not.toContain('unit=$old')
  })
  it('requires canonical real HOME and alias-free owned units after install', () => {
    for (const sandboxId of ['agent_fixture', 'squad_fixture']) {
      const command = verifyInstalledCommand({ ...box, sandboxId, unixUser: boxUnixUser(sandboxId) })
      expect(command).toContain('^Alias=')
      expect(command).toContain('[ ! -L "$1/.ficus" ]')
      expect(command).toContain('= "$2:644" ]')
      expect(command).toContain(sandboxId.startsWith('agent_') ? 'owner=0' : 'owner=$uid')
    }
  })
  it('puts show before the unit argument for both system and user controllers', () => {
    expect(captureRuntimeCommand(box)).toContain('"$controller" show --property=ActiveState --value "$target"')
  })
  it('probes an active server over its Unix socket without waking the TCP proxy', () => {
    const command = runningReprovisionProbeCommand(box)
    expect(command).toContain('--unix-socket "$sock"')
    expect(command).toContain(`/run/ficus-box-${box.unixUser}/server.sock`)
    expect(command).not.toContain(`127.0.0.1:${box.port}`)
    expect(command).toContain('--config -')
  })
})

it('serializes standalone runtime capture and restore with the provision inode inside120s SSH', () => {
  const runtime = {
    server: false,
    socket: true,
    proxy: false,
    docker: false,
    manager: false,
    linger: false,
    serverEnabled: false,
    socketEnabled: true,
    dockerEnabled: false,
  }
  for (const command of [captureRuntimeCommand(box), restoreRuntimeCommand(box, runtime)]) {
    expect(command).toContain('ficus-box-locks')
    expect(command).toContain(`ficus-box-${box.unixUser}.lock`)
    expect(command).toContain('box_lock_wait=30\n')
    expect(command.indexOf('flock -x')).toBeLessThan(command.indexOf('userctl()'))
  }
})

it('reaches the box user manager without opening a logind session', async () => {
  const squad = { sandboxId: 'squad_fixture', unixUser: boxUnixUser('squad_fixture'), port: 50112 } as MachineBox
  const runtime = {
    server: true,
    socket: true,
    proxy: false,
    docker: true,
    manager: true,
    linger: true,
    serverEnabled: false,
    socketEnabled: true,
    dockerEnabled: true,
  }
  for (const command of [captureRuntimeCommand(squad), restoreRuntimeCommand(squad, runtime)]) {
    expect(command).not.toMatch(/--machine|@\.host|machinectl|systemd-run|\bsu\b|runuser -l|--login/)
  }
  // Run the generated userctl against stubs: PID1 starts (or waits for) the
  // manager first, then systemctl --user runs as the box user against its
  // runtime directory, without the caller's session bus.
  const userctl = captureRuntimeCommand(squad)
    .replaceAll(`'\\''`, `'`)
    .match(/^userctl\(\) \{.*?(?=^boxctl\(\))/ms)?.[0]
  expect(userctl).toBeDefined()
  const dir = await mkdtemp(join(tmpdir(), 'reprovision-userctl-'))
  try {
    const stub = async (name: string, body: string) => {
      await Bun.write(join(dir, name), `#!/bin/sh\n${body}\n`)
      await Bun.spawn(['chmod', '755', join(dir, name)]).exited
    }
    await stub('sudo', 'exec "$@"')
    await stub('id', 'echo 1001')
    await stub(
      'runuser',
      '[ "$1" = -u ] && [ "$3" = -- ] || exit 97\nSTUB_AS_USER=$2; export STUB_AS_USER; shift 3\nexec "$@"'
    )
    await stub(
      'systemctl',
      'printf "%s|%s|%s|%s\\n" "${STUB_AS_USER:-root}" "${XDG_RUNTIME_DIR:-}" "${DBUS_SESSION_BUS_ADDRESS:-}" "$*" >>"$CALLS"'
    )
    const calls = join(dir, 'calls')
    const child = Bun.spawn(
      [
        'bash',
        '-c',
        `set -eu\nu=${squad.unixUser}\nuid=1001\n${userctl}\nuserctl show -p ActiveState --value docker.service`,
      ],
      {
        env: { PATH: `${dir}:/usr/bin:/bin`, CALLS: calls, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/0/bus' },
        stdout: 'pipe',
        stderr: 'pipe',
      }
    )
    expect(await child.exited).toBe(0)
    expect((await readFile(calls, 'utf8')).trim().split('\n')).toEqual([
      'root||unix:path=/run/user/0/bus|start user@1001.service',
      `${squad.unixUser}|/run/user/1001||--user show -p ActiveState --value docker.service`,
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
