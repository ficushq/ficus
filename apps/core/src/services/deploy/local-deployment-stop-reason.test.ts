import { describe, expect, it } from 'bun:test'
import {
  lastStopFromRecord,
  lostSessionStop,
  parseMemoryGroupOutput,
  parseStopRecordOutput,
  requestedStop,
} from './local-deployment-stop-reason'

describe('local app stop records', () => {
  it('parses the marked stop record lines among other output', () => {
    const output = [
      'FICUS_SESSION_STOPPED',
      'FICUS_STOP_RECORD reason=stopped',
      'FICUS_STOP_RECORD exitCode=0',
      'FICUS_STOP_RECORD request=health-check-restart',
      'FICUS_STOP_RECORD forced=0',
      'FICUS_STOP_RECORD at=2026-11-30T02:14:09Z',
      'unrelated line',
    ].join('\n')
    expect(parseStopRecordOutput(output)).toEqual({
      reason: 'stopped',
      exitCode: '0',
      request: 'health-check-restart',
      forced: '0',
      at: '2026-11-30T02:14:09Z',
    })
    expect(parseStopRecordOutput('nothing here\n')).toBeNull()
  })

  it('names memory kills, signals and exits', () => {
    expect(lastStopFromRecord({ reason: 'oom-kernel', exitCode: '137', at: '2026-11-30T02:32:46Z' })).toEqual({
      reason: 'oom_kernel',
      detail: 'Killed by the kernel OOM killer: the box reached its memory limit.',
      exitCode: 137,
      at: '2026-11-30T02:32:46.000Z',
    })
    for (const reason of ['oom-systemd', 'oom-systemd-inferred']) {
      expect(lastStopFromRecord({ reason, exitCode: '137' }).detail).toContain('inferred from memory pressure')
    }
    expect(lastStopFromRecord({ reason: 'oom-systemd-confirmed', exitCode: '137' })).toMatchObject({
      reason: 'oom_systemd',
      detail: 'Killed by systemd-oomd: the memory group recorded a kill.',
    })
    expect(lastStopFromRecord({ reason: 'signal', exitCode: '137' }).detail).toContain('SIGKILL (signal 9)')
    expect(lastStopFromRecord({ reason: 'exited', exitCode: '1' }).detail).toBe(
      'The app exited on its own with status 1.'
    )
  })

  it('maps the stop Ficus asked for, and says when the app had to be force-killed', () => {
    expect(
      lastStopFromRecord({ reason: 'stopped', request: 'health-check-restart', forced: '0', exitCode: '0' })
    ).toMatchObject({
      reason: 'health_check_restart',
      detail: 'Restarted by Ficus because it stopped answering its health check. It exited after SIGTERM.',
    })
    expect(
      lastStopFromRecord({ reason: 'stopped', request: 'manual-stop', forced: '1', exitCode: '137' })
    ).toMatchObject({
      reason: 'manual_stop',
      detail: 'Stopped on request. It did not exit within 30 seconds of SIGTERM, so it was force-killed.',
      exitCode: 137,
    })
  })

  it('never reports a stop Ficus did not ask for as a Ficus stop, whatever the caller expected', () => {
    const stop = lastStopFromRecord(
      { reason: 'stopped-unrequested', request: '', signal: 'HUP', forced: '0', exitCode: '0' },
      { request: 'health-check-restart' }
    )
    expect(stop.reason).toBe('signal')
    expect(stop.detail).toBe(
      'Its launcher received SIGHUP, which Ficus did not send (for example tmux kill-server, or the box stopping), and stopped the app. It exited after SIGTERM.'
    )
    // Without a request the record is never a manual stop either.
    expect(lastStopFromRecord({ reason: 'stopped', request: '' }).reason).toBe('signal')
  })

  it('falls back to the request when the launcher left an unknown record, and describes a lost session', () => {
    expect(lastStopFromRecord({ reason: 'weird' }, { request: 'archive' })).toMatchObject({ reason: 'archived' })
    expect(lastStopFromRecord({ reason: 'weird' }).reason).toBe('session_lost')
    expect(requestedStop('restart')).toMatchObject({ reason: 'restart', exitCode: null })
    expect(lostSessionStop().reason).toBe('session_lost')
  })

  it('parses the memory group state, including why it is unavailable', () => {
    expect(parseMemoryGroupOutput('FICUS_MEMORY_GROUP isolated\n')).toEqual({ state: 'isolated', detail: null })
    expect(
      parseMemoryGroupOutput('x\nFICUS_MEMORY_GROUP unavailable\tcould not create the memory group /sys/fs/cgroup/a\n')
    ).toEqual({ state: 'unavailable', detail: 'could not create the memory group /sys/fs/cgroup/a' })
    expect(parseMemoryGroupOutput('')).toBeNull()
  })

  it('names a sandbox stop or restart, and never reports one without a request as a Ficus stop', () => {
    for (const [request, reason] of [
      ['sandbox-stop', 'sandbox_stop'],
      ['sandbox-restart', 'sandbox_restart'],
    ] as const) {
      const stop = lastStopFromRecord({ reason: 'stopped', request, exitCode: '143', forced: '0' })
      expect(stop.reason).toBe(reason)
      expect(stop.exitCode).toBe(143)
      expect(stop.detail).toContain('It exited after SIGTERM.')
      expect(requestedStop(request).reason).toBe(reason)
    }
    expect(lastStopFromRecord({ reason: 'stopped-unrequested', signal: 'TERM', exitCode: '143' }).reason).toBe('signal')
  })
})
