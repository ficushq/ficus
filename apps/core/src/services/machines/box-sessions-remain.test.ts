import { describe, expect, it } from 'bun:test'
import { removeBoxUserOnMachine } from './box-manager'
import { BOX_SESSIONS_REMAIN_EXIT_CODE, BoxSessionsRemainError } from './box-sessions-remain'
import type { Machine } from './queries'
import type { SshResult, SshRunner } from './ssh'

const machine = { id: 'm1', name: 'mh-test' } as Machine
const marker =
  'box-provision.sh: FICUS_BOX_SESSIONS_REMAIN box=box_abc123abc123 uid=33262 sessions=375496,375500 processes=none wait_seconds=10'

function runnerExiting(exitCode: number, stderr = ''): SshRunner {
  return {
    async run(): Promise<SshResult> {
      return { exitCode, stdout: '', stderr }
    },
  }
}

describe('removeBoxUserOnMachine when the box user still has sessions', () => {
  it('names the kept account and carries the script diagnostics', async () => {
    const error = await removeBoxUserOnMachine(machine, 'box_abc123abc123', {
      runner: runnerExiting(BOX_SESSIONS_REMAIN_EXIT_CODE, `${marker}\n`),
    }).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(BoxSessionsRemainError)
    const remain = error as BoxSessionsRemainError
    expect(remain.unixUser).toBe('box_abc123abc123')
    expect(remain.machineName).toBe('mh-test')
    expect(remain.message).toContain('was not deleted')
    expect(remain.message).toContain('sessions=375496,375500')
  })

  it('keeps other --remove failures generic', async () => {
    const error = await removeBoxUserOnMachine(machine, 'box_abc123abc123', {
      runner: runnerExiting(1, 'archive FAILED'),
    }).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(BoxSessionsRemainError)
    expect((error as Error).message).toContain('(exit 1)')
  })
})
