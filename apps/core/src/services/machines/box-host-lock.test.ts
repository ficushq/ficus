import { expect, test } from 'bun:test'
import { boxHostLockScript, boxLockWaitSeconds, boxProvisionLockArgs, withBoxHostLock } from './box-host-lock'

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
