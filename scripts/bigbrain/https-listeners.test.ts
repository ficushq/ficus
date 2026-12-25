import { expect, test } from 'bun:test'
import { HTTPS_LISTENERS_ARGV, judgeHttpsListeners } from './https-listeners'

// Lines as `ss -Htlnpe` printed them on hosted runners.
const RUNNER_PROXY =
  'LISTEN 0      4096   127.0.0.2:443 0.0.0.0:* users:(("outbound-proxy",pid=1865,fd=4)) ino:14603 sk:1 cgroup:/system.slice/egress-outbound-proxy.service <->'
const CADDY =
  'LISTEN 0      4096   127.0.0.1:443 0.0.0.0:* users:(("caddy",pid=3940,fd=7)) uid:999 ino:40896 sk:1003 cgroup:/system.slice/caddy.service <->'
const lines = (...all: string[]) => `${all.join('\n')}\n`

test('Caddy alone on loopback passes', () => {
  expect(judgeHttpsListeners('', lines(CADDY))).toEqual({
    ok: true,
    caddyOnLoopback: true,
    strays: [],
    excluded: [],
  })
})

test('a listener that was there before the job is left out and reported, in either order', () => {
  for (const now of [lines(CADDY, RUNNER_PROXY), lines(RUNNER_PROXY, CADDY)]) {
    const verdict = judgeHttpsListeners(lines(RUNNER_PROXY), now)
    expect(verdict.ok).toBe(true)
    expect(verdict.excluded).toEqual([RUNNER_PROXY.replace(/\s+/g, ' ')])
  }
})

test('the same listener fails the check when it was not there before the job', () => {
  const verdict = judgeHttpsListeners('', lines(CADDY, RUNNER_PROXY))
  expect(verdict.ok).toBe(false)
  expect(verdict.strays).toEqual([RUNNER_PROXY.replace(/\s+/g, ' ')])
})

test('a new socket at the address and under the name of an excluded one is still judged', () => {
  for (const later of [
    RUNNER_PROXY.replace('sk:1 ', 'sk:2004 '),
    RUNNER_PROXY.replace('ino:14603', 'ino:50000'),
    RUNNER_PROXY.replace('127.0.0.2', '127.0.0.3'),
    RUNNER_PROXY.replace(' ino:14603 sk:1', ''),
  ])
    expect(judgeHttpsListeners(lines(RUNNER_PROXY), lines(CADDY, later)).ok).toBe(false)
  const unidentified = RUNNER_PROXY.replace(' ino:14603 sk:1', '')
  expect(judgeHttpsListeners(lines(unidentified), lines(CADDY, unidentified)).ok).toBe(false)
})

test('Caddy beyond 127.0.0.1 fails, even if it was recorded as already there', () => {
  for (const address of ['*', '0.0.0.0', '10.1.0.4', '127.0.0.2', '[::]', '[::1]']) {
    const elsewhere = CADDY.replace('127.0.0.1', address).replace('sk:1003', 'sk:1004')
    expect(judgeHttpsListeners('', lines(CADDY, elsewhere)).ok).toBe(false)
    expect(judgeHttpsListeners(lines(elsewhere), lines(CADDY, elsewhere)).ok).toBe(false)
  }
})

test('a Ficus unit is never left out, whatever its process is called', () => {
  const gateway = RUNNER_PROXY.replace('egress-outbound-proxy.service', 'ficus-bigbrain-gateway.service')
  const vault = RUNNER_PROXY.replace(
    '/system.slice/egress-outbound-proxy.service',
    '/ficus.slice/ficus-bigbrain@0368fe04-8454-4472-bea1-db8ea4ca9ba3.service'
  )
  for (const ours of [gateway, vault]) expect(judgeHttpsListeners(lines(ours), lines(CADDY, ours)).ok).toBe(false)
})

test('Caddy must hold loopback HTTPS itself', () => {
  expect(judgeHttpsListeners(lines(RUNNER_PROXY), lines(RUNNER_PROXY)).ok).toBe(false)
  expect(judgeHttpsListeners('', '').ok).toBe(false)
  expect(judgeHttpsListeners('', lines(CADDY.replace('"caddy"', '"bun"').replace('caddy.', 'other.'))).ok).toBe(false)
  expect(judgeHttpsListeners('', lines(CADDY.replace('))', '),("bun",pid=9,fd=3))'))).ok).toBe(false)
})

test('CI records the listeners as the first step of the job, with the same ss query, and passes them on', async () => {
  const workflow = Bun.YAML.parse(await Bun.file(`${import.meta.dir}/../../.github/workflows/ci.yml`).text()) as {
    jobs: Record<string, { steps: { run?: string }[] }>
  }
  const steps = workflow.jobs['bigbrain-linux-containment']!.steps
  const [, flags, filter] = HTTPS_LISTENERS_ARGV
  expect(steps[0]!.run).toContain(`sudo ss ${flags} '${filter}' | tee "$RUNNER_TEMP/https-before.txt"`)
  const acceptance = steps.filter((step) => step.run?.includes('linux-acceptance.ts'))
  expect(acceptance).toHaveLength(1)
  expect(acceptance[0]!.run).toContain('"$RUNNER_TEMP/https-before.txt"')
})
