import { describe, expect, test } from 'bun:test'
import { recordingRunner } from './runner'
import { verifySettingsSourceCaller, type SourceCaller } from './source-update-caller'

const root = '/home/fixture/install with spaces'
const fixture: SourceCaller = {
  root,
  label: 'ficus',
  supervisor: 'systemd-user',
  uid: 1000,
  bunPath: '/home/fixture/.bun/bin/bun',
  pid: 505,
}
const ps = {
  'ps -p 505 -o ppid= -o uid=': { stdout: '503 1000' },
  'ps -p 503 -o ppid= -o uid=': { stdout: '500 1000' },
  'ps -p 500 -o ppid= -o uid=': { stdout: '1 1000' },
}

describe('source Settings updater invocation', () => {
  test('recognizes a build descended from the live registered Linux user unit, not merely any shell in the checkout', async () => {
    const { runner } = recordingRunner({
      ...ps,
      'systemctl --user show ficus-api.service': {
        stdout: `ActiveState=active\nSubState=running\nMainPID=500\nWorkingDirectory=${root}\n`,
      },
    })
    expect(await verifySettingsSourceCaller(fixture, runner)).toBe(true)
    expect(await verifySettingsSourceCaller({ ...fixture, pid: 519 }, runner)).toBe(false)
  })

  test('rejects foreign roots and process ancestry that crosses another UID', async () => {
    const foreign = recordingRunner({
      ...ps,
      'systemctl --user show ficus-api.service': {
        stdout: 'ActiveState=active\nSubState=running\nMainPID=500\nWorkingDirectory=/elsewhere\n',
      },
    })
    expect(await verifySettingsSourceCaller(fixture, foreign.runner)).toBe(false)
    const uid = recordingRunner({
      ...ps,
      'ps -p 503 -o ppid= -o uid=': { stdout: '500 999' },
      'systemctl --user show ficus-api.service': {
        stdout: `ActiveState=active\nSubState=running\nMainPID=500\nWorkingDirectory=${root}\n`,
      },
    })
    expect(await verifySettingsSourceCaller(fixture, uid.runner)).toBe(false)
  })

  test('uses the actual loaded launchd root and program or the PM2 process cwd', async () => {
    const launchd = recordingRunner({
      ...ps,
      'launchctl print gui/1000/sh.ficus.ficus-worker': {
        stdout: `state = running\npid = 500\nworking directory = ${root}\nprogram = ${fixture.bunPath}\n`,
      },
    })
    expect(await verifySettingsSourceCaller({ ...fixture, supervisor: 'launchd' }, launchd.runner)).toBe(true)
    const pm2 = recordingRunner({
      ...ps,
      'bunx --no-install pm2 jlist': {
        stdout: JSON.stringify([{ name: 'ficus-api', pid: 500, pm2_env: { status: 'online', pm_cwd: root } }]),
      },
    })
    expect(await verifySettingsSourceCaller({ ...fixture, supervisor: 'pm2' }, pm2.runner)).toBe(true)
  })
})
