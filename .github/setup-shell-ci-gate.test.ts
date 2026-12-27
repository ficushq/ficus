import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const workflow = readFileSync(join(import.meta.dir, 'workflows/ci.yml'), 'utf8')

describe('setup helper CI gate', () => {
  test('runs the complete setup shell suite on Linux with real yq coverage', () => {
    const start = workflow.indexOf('- name: Run setup helper suite')
    expect(start).toBeGreaterThan(-1)
    const nextStep = workflow.indexOf('\n      - name:', start + 1)
    const step = workflow.slice(start, nextStep === -1 ? undefined : nextStep)
    expect(step).toContain('ensure_yq')
    expect(step).toContain('bash scripts/setup/lib.test.sh')
    // The summary line is gated, not just the exit code: a `set -e` abort
    // mid-suite exits without printing "N passed, 0 failed", and an exit-code
    // mask must not be able to turn that green.
    expect(step).toContain('passed, 0 failed')
    expect(step).not.toContain('continue-on-error')
    expect(step).not.toContain('if:')
  })

  test('runs the box provisioning shell suite with a completion guard', () => {
    const start = workflow.indexOf('- name: Run box provisioning shell suite')
    expect(start).toBeGreaterThan(-1)
    const nextStep = workflow.indexOf('\n      - name:', start + 1)
    const step = workflow.slice(start, nextStep === -1 ? undefined : nextStep)
    expect(step).toContain('bash scripts/machine/box-provision.test.sh')
    expect(step).toContain('passed, 0 failed')
    expect(step).toContain('if (( status != 0 ))')
    expect(step).not.toContain('continue-on-error')
    expect(step).not.toContain('if:')
  })

  test('runs the Nix store cleanup suite, gated on its summary line', () => {
    const start = workflow.indexOf('- name: Run Nix store cleanup suite')
    expect(start).toBeGreaterThan(-1)
    const step = workflow.slice(start, workflow.indexOf('\n      - name:', start + 1))
    expect(step).toContain('bash scripts/machine/nix-store-cleanup.test.sh')
    expect(step).toContain('passed, 0 failed')
    expect(step).toContain('if (( status != 0 ))')
    expect(step).not.toContain('continue-on-error')
    expect(step).not.toContain('if:')
  })

  test('runs the box home suite as root, gated on its summary line', () => {
    const start = workflow.indexOf('- name: Run box home suite (root)')
    expect(start).toBeGreaterThan(-1)
    const step = workflow.slice(start, workflow.indexOf('\n      - name:', start + 1))
    expect(step).toContain('FICUS_TEST_DISPOSABLE_ROOT=1 bash scripts/machine/box-home.root.test.sh')
    expect(step).toContain('passed, 0 failed')
    expect(step).toContain('if (( status != 0 ))')
    expect(step).not.toContain('continue-on-error')
    expect(step).not.toContain('if:')
  })

  test('runs the CLI installer suite, gated on its summary line', () => {
    const start = workflow.indexOf('- name: Run CLI installer suite')
    expect(start).toBeGreaterThan(-1)
    const nextStep = workflow.indexOf('\n      - name:', start + 1)
    const step = workflow.slice(start, nextStep === -1 ? undefined : nextStep)
    expect(step).toContain('bash scripts/install.test.sh')
    expect(step).toContain('passed, 0 failed')
    expect(step).not.toContain('continue-on-error')
    expect(step).not.toContain('if:')
  })

  test('runs the setup shell suite AS ROOT so the root-install assertions execute, gated on its summary line', () => {
    const start = workflow.indexOf('- name: Run setup helper suite (root install)')
    expect(start).toBeGreaterThan(-1)
    const nextStep = workflow.indexOf('\n      - name:', start + 1)
    const step = workflow.slice(start, nextStep === -1 ? undefined : nextStep)
    expect(step).toContain('sudo env "PATH=$PATH" bash scripts/setup/lib.test.sh')
    expect(step).toContain('passed, 0 failed') // summary-line gate
    // The root step must ALSO positively prove the root-install sections
    // executed (see the marker test below) — a green summary alone cannot
    // tell "executed" from "self-skipped again under sudo".
    expect(step).toContain('FICUS root-install sections: ENABLED')
    expect(step).not.toContain('continue-on-error')
    expect(step).not.toContain('if:')
  })

  test('runs the retarget-origin mutation-phase suite AS ROOT so its steps 1-6 execute for real, gated on its summary line', () => {
    const start = workflow.indexOf('- name: Run retarget-origin mutation-phase suite (root)')
    expect(start).toBeGreaterThan(-1)
    const nextStep = workflow.indexOf('\n      - name:', start + 1)
    const step = workflow.slice(start, nextStep === -1 ? undefined : nextStep)
    expect(step).toContain('sudo env "PATH=$PATH" bash scripts/setup/retarget-origin.test.sh')
    expect(step).toContain('passed, 0 failed') // summary-line gate
    // Same reasoning as the lib.test.sh root marker above: retarget-origin.sh
    // has no sudo fallback (hard EUID check), so its mutation-phase section
    // self-skips unless the WHOLE process is root — a green summary alone
    // cannot tell "executed" from "self-skipped again".
    expect(step).toContain('FICUS retarget-origin mutation-phase section: ENABLED')
    expect(step).not.toContain('continue-on-error')
    expect(step).not.toContain('if:')
  })

  test('runs the retarget-backup mutation-phase suite AS ROOT so its real run and failure injection execute, gated on its summary line', () => {
    const start = workflow.indexOf('- name: Run retarget-backup mutation-phase suite (root)')
    expect(start).toBeGreaterThan(-1)
    const nextStep = workflow.indexOf('\n      - name:', start + 1)
    const step = workflow.slice(start, nextStep === -1 ? undefined : nextStep)
    expect(step).toContain('sudo env "PATH=$PATH" bash scripts/setup/retarget-backup.test.sh')
    expect(step).toContain('passed, 0 failed') // summary-line gate
    // retarget-backup.sh has no sudo fallback either, so a green summary alone
    // cannot tell "executed" from "self-skipped again".
    expect(step).toContain('FICUS retarget-backup mutation-phase section: ENABLED')
    expect(step).not.toContain('continue-on-error')
    expect(step).not.toContain('if:')
  })

  test('runs the host layout suite AS ROOT, gated on its summary line', () => {
    const start = workflow.indexOf('- name: Run host layout suite (root)')
    expect(start).toBeGreaterThan(-1)
    // Right after the retarget-backup step, like the other root suites.
    expect(start).toBeGreaterThan(workflow.indexOf('- name: Run retarget-backup mutation-phase suite (root)'))
    const nextStep = workflow.indexOf('\n      - name:', start + 1)
    const step = workflow.slice(start, nextStep === -1 ? undefined : nextStep)
    expect(step).toContain('sudo env "PATH=$PATH" bash scripts/setup/host-layout.test.sh')
    expect(step).toContain("grep -Eq '^[0-9]+ passed, 0 failed$'") // summary-line gate
    expect(step).not.toContain('continue-on-error')
    expect(step).not.toContain('if:')
  })

  test('runs the host-migration e2e suite AS ROOT after the host layout suite, gated on its summary line and marker', () => {
    const start = workflow.indexOf('- name: Run host-migration e2e suite (root)')
    expect(start).toBeGreaterThan(-1)
    expect(start).toBeGreaterThan(workflow.indexOf('- name: Run host layout suite (root)'))
    const nextStep = workflow.indexOf('\n      - name:', start + 1)
    const step = workflow.slice(start, nextStep === -1 ? undefined : nextStep)
    expect(step).toContain('sudo env "PATH=$PATH" bash scripts/setup/host-migrate-e2e.test.sh')
    expect(step).toContain("grep -Eq '^[0-9]+ passed, 0 failed$'") // summary-line gate
    // The suite self-skips without real root and the toolchain, so a green
    // summary alone cannot tell "executed" from "self-skipped again".
    expect(step).toContain('FICUS host-migration e2e section: ENABLED')
    expect(step).not.toContain('continue-on-error')
    expect(step).not.toContain('if:')
  })
})

describe('shared Nix cache suite CI gate', () => {
  const jobs = (Bun.YAML.parse(workflow) as { jobs: Record<string, { steps: Array<Record<string, string>> }> }).jobs
  const step = jobs['test-gates']!.steps.find((candidate) => candidate.name === 'Run shared Nix cache suite')!

  /** Runs the real step against a stand-in for the suite. */
  function runStep(suite: string): number {
    const dir = mkdtempSync(join(tmpdir(), 'nix-cache-gate-'))
    try {
      mkdirSync(join(dir, 'scripts/machine'), { recursive: true })
      writeFileSync(join(dir, 'scripts/machine/nix-cache.test.sh'), suite)
      return Bun.spawnSync(['bash', '-e', '-c', step.run!], { cwd: dir }).exitCode
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // No other lane runs this suite, so the step has to hold everything it proves.
  test('passes only a complete, clean run that exits 0', () => {
    const done = "echo '11 cache integration checks passed'"
    expect(step['continue-on-error']).toBeUndefined()
    expect(step.if).toBeUndefined()
    expect(runStep(`echo 'PASS one'\n${done}\n`)).toBe(0)
    expect(runStep("echo 'PASS one'\n")).not.toBe(0)
    expect(runStep("echo 'PASS one'\necho '10 cache integration checks passed'\n")).not.toBe(0)
    expect(runStep(`echo 'PASS one'\necho 'fatal: bad object' >&2\n${done}\n`)).not.toBe(0)
    expect(runStep(`echo 'PASS one'\n${done}\nexit 3\n`)).not.toBe(0)
  })
})

describe('run-user switch suite CI gate', () => {
  test('runs switch-run-user.test.sh AS ROOT, gated on its summary line and marker', () => {
    const start = workflow.indexOf('- name: Run run-user switch suite (root)')
    expect(start).toBeGreaterThan(-1)
    const nextStep = workflow.indexOf('\n      - name:', start + 1)
    const step = workflow.slice(start, nextStep === -1 ? undefined : nextStep)
    expect(step).toContain('sudo env "PATH=$PATH" bash scripts/setup/switch-run-user.test.sh')
    expect(step).toContain("grep -Eq '^[0-9]+ passed, 0 failed$'")
    expect(step).toContain('FICUS run-user switch section: ENABLED')
    expect(step).not.toContain('continue-on-error')
    expect(step).not.toContain('if:')
  })

  test('the suite emits its marker exactly once, only after every self-skip check', () => {
    const suite = readFileSync(join(import.meta.dir, '../scripts/setup/switch-run-user.test.sh'), 'utf8')
    const marker = "echo 'FICUS run-user switch section: ENABLED'"
    expect(suite.split(marker).length - 1).toBe(1)
    const skipExit = suite.indexOf('if [[ -n ${skip_reason} ]]; then')
    const markerAt = suite.indexOf(marker)
    expect(skipExit).toBeGreaterThan(-1)
    expect(markerAt).toBeGreaterThan(skipExit)
    expect(suite.lastIndexOf('skip_reason=', markerAt)).toBeLessThan(skipExit)
    expect(suite.lastIndexOf('\nsummary\n')).toBeGreaterThan(markerAt)
  })
})

describe('lib.test.sh root-install marker', () => {
  const libTest = readFileSync(join(import.meta.dir, '../scripts/setup/lib.test.sh'), 'utf8')

  // The root CI step greps for this exact token; lib.test.sh must emit it
  // ONLY when the capability probe passed, or the gate proves nothing. If
  // either side drifts, this test fails before CI ever lies.
  test('emits the exact token the root gate greps, inside the probe-success branch only', () => {
    const marker = "echo 'FICUS root-install sections: ENABLED'"
    expect(libTest).toContain(marker)
    expect(libTest.split(marker).length - 1).toBe(1) // exactly once
    // Structurally inside the probe's success branch: after the success
    // assignment, before the failure assignment.
    const probeIf = libTest.indexOf('FICUS_TEST_ROOT_INSTALL=1')
    const probeElse = libTest.indexOf('FICUS_TEST_ROOT_INSTALL=0')
    expect(probeIf).toBeGreaterThan(-1)
    expect(probeElse).toBeGreaterThan(probeIf)
    const markerAt = libTest.indexOf(marker)
    expect(markerAt).toBeGreaterThan(probeIf)
    expect(markerAt).toBeLessThan(probeElse)
    // And the unprivileged run must stay quiet: the marker echo sits before
    // the summary line (tail -n 1 gates are unaffected by construction).
    const summaryAt = libTest.indexOf('passed, %d failed')
    expect(summaryAt).toBeGreaterThan(markerAt)
  })
})

describe('retarget-origin.test.sh mutation-phase marker', () => {
  const retargetTest = readFileSync(join(import.meta.dir, '../scripts/setup/retarget-origin.test.sh'), 'utf8')

  // The root CI step greps for this exact token; retarget-origin.test.sh must
  // emit it ONLY inside the branch gated on BOTH real root and a real caddy
  // system user (checked via `command -p id`, bypassing the test's own `id`
  // PATH shim — the shim always reports caddy as present, so gating on the
  // shimmed check would never actually skip when it should).
  test('emits the exact token the root gate greps, only inside the real-root + real-caddy-user branch', () => {
    const marker = "echo 'FICUS retarget-origin mutation-phase section: ENABLED'"
    expect(retargetTest).toContain(marker)
    expect(retargetTest.split(marker).length - 1).toBe(1) // exactly once
    const gate = retargetTest.indexOf('if [[ ${EUID} -eq 0 ]] && command -p id -u caddy')
    expect(gate).toBeGreaterThan(-1)
    const markerAt = retargetTest.indexOf(marker)
    expect(markerAt).toBeGreaterThan(gate)
    // The marker must precede the FINAL "N passed, M failed" summary — using
    // the LAST occurrence deliberately: an earlier, unrelated "yq missing"
    // skip-and-exit-0 path prints the same-shaped line first, and checking
    // the first occurrence here would wrongly fail against that path.
    const summaryAt = retargetTest.lastIndexOf('passed, %d failed')
    expect(summaryAt).toBeGreaterThan(markerAt)
  })
})

describe('retarget-backup.test.sh mutation-phase marker', () => {
  const backupTest = readFileSync(join(import.meta.dir, '../scripts/setup/retarget-backup.test.sh'), 'utf8')

  // Same contract as retarget-origin's marker: emitted exactly once, only
  // inside the real-root branch, and before the final summary line.
  test('emits the exact token the root gate greps, only inside the real-root branch', () => {
    const marker = "echo 'FICUS retarget-backup mutation-phase section: ENABLED'"
    expect(backupTest).toContain(marker)
    expect(backupTest.split(marker).length - 1).toBe(1) // exactly once
    const gate = backupTest.indexOf(
      "if [[ ${EUID} -eq 0 ]]; then\n  echo 'FICUS retarget-backup mutation-phase section: ENABLED'"
    )
    expect(gate).toBeGreaterThan(-1)
    const markerAt = backupTest.indexOf(marker)
    expect(markerAt).toBeGreaterThan(gate)
    // LAST summary: the "yq missing" skip path prints the same-shaped line first.
    const summaryAt = backupTest.lastIndexOf('passed, %d failed')
    expect(summaryAt).toBeGreaterThan(markerAt)
  })
})

describe('host-migrate-e2e.test.sh marker', () => {
  const e2eTest = readFileSync(join(import.meta.dir, '../scripts/setup/host-migrate-e2e.test.sh'), 'utf8')

  // Same contract as the other root markers: emitted exactly once, only after
  // every self-skip check passed (the skip branch exits before it), and
  // before the final summary line.
  test('emits the exact token the root gate greps, only after the self-skip checks', () => {
    const marker = "echo 'FICUS host-migration e2e section: ENABLED'"
    expect(e2eTest).toContain(marker)
    expect(e2eTest.split(marker).length - 1).toBe(1) // exactly once
    const skipExit = e2eTest.indexOf('if [[ -n ${skip_reason} ]]; then')
    expect(skipExit).toBeGreaterThan(-1)
    const skipBranch = e2eTest.slice(skipExit, e2eTest.indexOf('\nfi\n', skipExit))
    expect(skipBranch).toContain('exit 0')
    const markerAt = e2eTest.indexOf(marker)
    expect(markerAt).toBeGreaterThan(skipExit + skipBranch.length)
    // Every check that sets skip_reason comes before the marker.
    expect(e2eTest.lastIndexOf('skip_reason=', markerAt)).toBeLessThan(skipExit)
    // The final `summary` call (the last "N passed, M failed" line) follows it.
    expect(e2eTest.lastIndexOf('\nsummary\n')).toBeGreaterThan(markerAt)
  })
})
