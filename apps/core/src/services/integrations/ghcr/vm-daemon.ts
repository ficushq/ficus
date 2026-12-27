import { ghcrImportBudget } from '@ficus/shared'
import { withBoxHostLock } from '../../machines/box-host-lock'
import { boxUnixUser } from '../../machines/box-paths'
import type { MachineBox } from '../../machines/queries'
import type { SshResult } from '../../machines/ssh'
import type { VerifiedImage } from './registry'

export type VmSquadTarget = {
  sandboxId: string
  machineId: string
  unixUser: string
  /** The machine's recorded architecture, when known; selects the platform from a multi-platform index. */
  architecture?: VerifiedImage['architecture']
}
type BoxRecord = Pick<MachineBox, 'sandboxId' | 'machineId' | 'unixUser' | 'status' | 'migrating'>

export function vmTargetForBox(sandboxId: string, box: BoxRecord | null): VmSquadTarget | null {
  if (
    !sandboxId.startsWith('squad_') ||
    box?.sandboxId !== sandboxId ||
    box.status !== 'ready' ||
    box.migrating ||
    box.unixUser !== boxUnixUser(sandboxId)
  )
    return null
  return { sandboxId, machineId: box.machineId, unixUser: box.unixUser }
}

export async function resolveVmSquad(
  runtime: string | undefined,
  squadId: string,
  getBox: (id: string) => Promise<BoxRecord | null>
): Promise<VmSquadTarget | null> {
  if (runtime !== 'vm') return null
  // Same canonical box id used by Squad.getSandboxId and squad_bash; never the caller's agent box.
  const sandboxId = `squad_${squadId}`
  return vmTargetForBox(sandboxId, await getBox(sandboxId))
}

function quote(arg: string): string {
  return `'${arg.replace(/'/g, `'"'"'`)}'`
}

/** Map the machine's recorded `uname -m` (or OCI name) to an image architecture. */
export function ghcrArchitectureForMachine(machineArch: string | undefined): VerifiedImage['architecture'] | undefined {
  if (machineArch === 'x86_64' || machineArch === 'amd64') return 'amd64'
  if (machineArch === 'aarch64' || machineArch === 'arm64') return 'arm64'
  return undefined
}

/** Machine bootstrap records uname -m, while image configs use OCI architecture names. */
export function ghcrMachineArchitectureMatches(
  architecture: VerifiedImage['architecture'],
  machineArch: string
): boolean {
  return machineArch === architecture || machineArch === (architecture === 'amd64' ? 'x86_64' : 'aarch64')
}

export async function loadIntoVmSquad(
  target: VmSquadTarget,
  image: VerifiedImage,
  ssh: (command: string, archivePath: string) => Promise<SshResult>
): Promise<void> {
  if (!target.sandboxId.startsWith('squad_') || target.unixUser !== boxUnixUser(target.sandboxId))
    throw new Error('Invalid squad target')
  // SSH speaks a shell protocol, not argv. Quote the fixed argv and keep the only
  // expansions (the box UID and derived socket) in the static host script.
  const { dockerSeconds, sshTimeoutMs } = ghcrImportBudget(image.archiveBytes)
  const hostArch = image.architecture === 'amd64' ? 'x86_64' : 'aarch64'
  const command = withBoxHostLock(
    target.unixUser,
    [
      `[ "$(/usr/bin/uname -m)" = ${quote(hostArch)} ]`,
      `user=${quote(target.unixUser)}`,
      'uid=$(/usr/bin/id -u -- "$user")',
      '[ "$uid" -gt 0 ]',
      'socket="/run/user/$uid/docker.sock"',
      '[ -S "$socket" ]',
      'docker=(/usr/bin/sudo -n -u "$user" -- /usr/bin/env -i PATH=/usr/bin:/bin HOME=/ /usr/bin/docker --config /nonexistent --host "unix://$socket")',
      `/usr/bin/timeout -k 5 ${dockerSeconds} "\${docker[@]}" image load --quiet >/dev/null 2>&1`,
      `loaded=$(/usr/bin/timeout -k 2 5 "\${docker[@]}" image inspect --format ${quote('{{.Id}}')} -- ${quote(image.localImage)} </dev/null 2>/dev/null)`,
      `[ "$loaded" = ${quote(image.manifestDigest)} ] || [ "$loaded" = ${quote(image.configDigest)} ]`,
    ].join('\n'),
    40_000,
    sshTimeoutMs
  )
  const { exitCode } = await ssh(command, image.archivePath)
  if (exitCode !== 0) throw new Error('Squad Docker import failed')
}
