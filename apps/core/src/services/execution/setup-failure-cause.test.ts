import { describe, expect, it, spyOn } from 'bun:test'
import * as contentSafety from '../security/content-safety-registry'
import { SshTimeoutError } from '../machines/ssh'
import { attachAdmissionEffectPhase } from '../maintenance/admission-reservation'
import { routeFailure } from './failure-routing'
import { classifySetupFailure } from './failure-classification'
import { describeErrorCauseChain, describeSetupPhaseFailure } from './setup-failure-cause'

describe('setup failure cause chain', () => {
  it('names each error in the chain, outermost first', () => {
    const timeout = new SshTimeoutError('ssh command timed out after 30000ms', 30_000)
    const wrapped = new Error('ensure box failed', { cause: timeout })
    expect(describeErrorCauseChain(wrapped)).toBe(
      'ensure box failed <- caused by SshTimeoutError: ssh command timed out after 30000ms'
    )
  })

  it('records the phase with the cause, as the sandbox-ensure incidents should have', () => {
    const err = attachAdmissionEffectPhase(new SshTimeoutError('ssh command timed out after 30000ms'), 'sandbox-ensure')
    expect(classifySetupFailure(err)).toEqual({
      failureClass: 'platform_pre_tool_refusal',
      failureReason: 'phase_sandbox-ensure',
    })
    expect(describeSetupPhaseFailure('sandbox-ensure', err)).toBe(
      'Sandbox setup failed in phase sandbox-ensure: SshTimeoutError: ssh command timed out after 30000ms'
    )
  })

  it('redacts registered secrets and internal paths, and bounds the text', () => {
    const registry = contentSafety.getContentSafetyRegistry()
    const redact = spyOn(registry, 'redact').mockImplementation(
      <T>(input: T) => String(input).replaceAll('hunter2', '[REDACTED]') as T
    )
    try {
      const err = new Error('box-provision failed: token=hunter2', {
        cause: new Error('cannot open /home/ficus/.ficus/machines/key-123\nsecond line'),
      })
      const text = describeErrorCauseChain(err)
      expect(text).toBe('box-provision failed: token=[REDACTED] <- caused by cannot open [internal path] second line')
      expect(text).not.toContain('hunter2')
      expect(describeErrorCauseChain(new Error('x'.repeat(5_000))).length).toBeLessThanOrEqual(300)
      let deep: Error = new Error('root')
      for (let i = 0; i < 10; i++) deep = new Error(`layer ${i} ${'y'.repeat(400)}`, { cause: deep })
      expect(describeErrorCauseChain(deep).length).toBeLessThanOrEqual(1_000)
      expect(describeErrorCauseChain(deep).split(' <- caused by ')).toHaveLength(4)
    } finally {
      redact.mockRestore()
    }
  })

  it('stops on cyclic causes and describes non-Error throws', () => {
    const a = new Error('a')
    const b = new Error('b', { cause: a })
    ;(a as Error & { cause?: unknown }).cause = b
    expect(describeErrorCauseChain(b)).toBe('b <- caused by a')
    expect(describeErrorCauseChain('plain string')).toBe('plain string')
    expect(describeErrorCauseChain(new Error('outer', { cause: 42 }))).toBe('outer <- caused by 42')
  })

  it('is routed as a sandbox failure, never as a provider rate limit hidden in its cause', () => {
    const stored = describeSetupPhaseFailure(
      'sandbox-ensure',
      new Error('box setup failed', { cause: new Error('upstream said: rate limit exceeded') })
    )
    expect(routeFailure(stored).disposition.status).toBe('idle')
    // The same text without the setup prefix would be read as a rate limit.
    expect(routeFailure('upstream said: rate limit exceeded').disposition.status).toBe('waiting-input')
    // A typed SSH timeout anywhere in the cause is sandbox infrastructure too.
    expect(
      routeFailure('rate limit exceeded', undefined, new Error('wrapped', { cause: new SshTimeoutError('slow') }))
        .disposition.status
    ).toBe('idle')
  })
})
