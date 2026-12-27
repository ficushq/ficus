import { expect, test } from 'bun:test'
import {
  boxCallLimitSeconds,
  boxHostLockScript,
  boxLockWaitSeconds,
  boxProvisionLockArgs,
  withBoxHostLock,
} from './box-host-lock'

for (const [timeoutMs, seconds] of [
  [2_000, 0],
  [30_000, 7],
  [120_000, 30],
  [180_000, 45],
  [300_000, 75],
  [1_800_000, 180],
] as const) {
  test(`host wait is bounded within the unchanged ${timeoutMs}ms caller budget`, () => {
    expect(boxLockWaitSeconds(timeoutMs)).toBe(seconds)
    expect(seconds * 1_000).toBeLessThanOrEqual(timeoutMs / 4)
    expect(boxProvisionLockArgs(timeoutMs)).toBe(`--lock-wait-seconds ${seconds}`)
  })
}

for (const timeout of [0, -1, NaN, Infinity]) {
  test(`invalid caller deadline refuses before building remote work: ${timeout}`, () => {
    expect(() => boxProvisionLockArgs(timeout)).toThrow('Invalid box SSH timeout')
    expect(() => withBoxHostLock('box_aaaaaaaaaaaa', 'exit 0', timeout)).toThrow('Invalid box SSH timeout')
  })
}

test('standalone locking preserves the stable inode and refuses injected account names', () => {
  for (const user of ['../escape', 'box_x; id', 'bad\nname']) {
    expect(() => boxHostLockScript(user, 30_000)).toThrow('Invalid box unix user')
  }
  const command = withBoxHostLock('box_aaaaaaaaaaaa', 'systemctl restart fixture.service')
  expect(command).toContain('ficus-box-box_aaaaaaaaaaaa.lock')
  expect(command).toContain('exec 200<>')
  expect(command).toContain('FICUS_BOX_LOCK_TIMEOUT')
  expect(command).toContain('box_lock_wait=7\n')
  expect(command.indexOf('flock -x -w $box_lock_wait 200')).toBeLessThan(command.indexOf('systemctl restart'))
  expect(command).not.toContain('rm ')
})

test('a waiter whose lock file was unlinked by a removal reopens the path', async () => {
  const { mkdtempSync, rmSync, existsSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'box-host-lock-'))
  try {
    const dir = join(root, 'run/ficus-box-locks')
    const lock = join(dir, 'ficus-box-box_aaaaaaaaaaaa.lock')
    const go = join(root, 'go')
    // A removal: holds the lock, unlinks the file while holding it, then exits.
    const removal = Bun.spawn([
      'bash',
      '-c',
      `mkdir -p "${dir}"; exec 7<>"${lock}"; flock -x 7; touch "${root}/locked"; ` +
        `while [ ! -e "${go}" ]; do sleep 0.01; done; rm -f "${lock}"`,
    ])
    while (!existsSync(join(root, 'locked'))) await Bun.sleep(10)
    const waiter = Bun.spawn(
      [
        'bash',
        '-c',
        `set -e\n${boxHostLockScript('box_aaaaaaaaaaaa', 30_000)}` +
          `[ "$(stat -c %i "$box_lock_path")" = "$(stat -L -c %i /dev/fd/200)" ] && echo same-inode`,
      ],
      { env: { ...process.env, FICUS_HOST_ROOT: root }, stdout: 'pipe', stderr: 'pipe' }
    )
    await Bun.sleep(200)
    await Bun.write(go, '')
    await removal.exited
    expect(await waiter.exited).toBe(0)
    expect((await new Response(waiter.stdout).text()).trim()).toBe('same-inode')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a locked command ends on the machine before its caller stops waiting', () => {
  for (const timeoutMs of [2_000, 4_000, 10_000, 30_000, 120_000]) {
    const limit = boxCallLimitSeconds(timeoutMs)
    expect(limit).toBeGreaterThanOrEqual(1)
    expect(limit * 1_000).toBeLessThan(timeoutMs)
    expect(boxLockWaitSeconds(timeoutMs)).toBeLessThanOrEqual(limit)
  }
  expect([30_000, 120_000].map(boxCallLimitSeconds)).toEqual([25, 115])
})

/** Runs a locked command on a synthetic host, with sudo stubbed. */
async function onHost(body: (host: { root: string; run: typeof runOn; lockIsFree: () => boolean }) => Promise<void>) {
  const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'box-host-limit-'))
  mkdirSync(join(root, 'bin'))
  writeFileSync(join(root, 'bin/sudo'), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 })
  const lock = join(root, 'run/ficus-box-locks/ficus-box-box_aaaaaaaaaaaa.lock')
  try {
    await body({
      root,
      run: (command, timeoutMs, stdin) => runOn(command, timeoutMs, stdin, root),
      lockIsFree: () => Bun.spawnSync(['flock', '-x', '-n', lock, 'true']).exitCode === 0,
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function runOn(command: string, timeoutMs: number, stdin = '', root = '') {
  const child = Bun.spawn(['bash', '-c', withBoxHostLock('box_aaaaaaaaaaaa', command, timeoutMs)], {
    env: { PATH: `${root}/bin:${process.env.PATH}`, FICUS_HOST_ROOT: root },
    stdin: new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const stderr = new Response(child.stderr).text()
  const stdout = new Response(child.stdout).text()
  return { exitCode: await child.exited, stdout, stderr }
}

test('a locked command passes its input, output and status through', async () => {
  await onHost(async ({ run }) => {
    const result = await run(`read -r word; echo "got '$word'"; echo why >&2; exit 74`, 30_000, 'input\n')
    expect({ ...result, stdout: await result.stdout, stderr: await result.stderr }).toEqual({
      exitCode: 74,
      stdout: "got 'input'\n",
      stderr: 'why\n',
    })
    // `set -e` still ends the command at its first failure.
    const failed = await run('false\necho reached', 30_000)
    expect([failed.exitCode, await failed.stdout]).toEqual([1, ''])
  })
})

test('a command that never ends is ended at the limit, names the box, and gives the lock back', async () => {
  await onHost(async ({ run, lockIsFree }) => {
    // The TERM is ignored by the call, and by the shell that waits for it.
    const result = await run(`trap '' TERM; (trap '' TERM; exec sleep 60 >/dev/null 2>&1)`, 4_000)
    expect([124, 137]).toContain(result.exitCode)
    expect(await result.stderr).toContain(
      'box box_aaaaaaaaaaaa: its commands on the machine did not finish within 2s\n'
    )
    expect(lockIsFree()).toBe(true)
  })
}, 15_000)

test('a process that outlives the command cannot keep the lock', async () => {
  await onHost(async ({ root, run, lockIsFree }) => {
    const pidFile = `${root}/survivor`
    try {
      const result = await run(
        `setsid sh -c 'echo $$ >"${pidFile}"; exec sleep 60' >/dev/null 2>&1 &
while [ ! -s "${pidFile}" ]; do sleep 0.01; done`,
        30_000
      )
      expect(result.exitCode).toBe(0)
      const pid = Number(await Bun.file(pidFile).text())
      expect(() => process.kill(pid, 0)).not.toThrow()
      expect(lockIsFree()).toBe(true)
    } finally {
      if (await Bun.file(pidFile).exists()) process.kill(Number(await Bun.file(pidFile).text()), 'SIGKILL')
    }
  })
})
