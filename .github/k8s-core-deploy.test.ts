import { describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const digest = 'sha256:' + '17'.repeat(32)
const configId = 'sha256:' + 'a3'.repeat(32)
const registry = '123456789012.dkr.ecr.us-east-2.amazonaws.com'
const image = `${registry}/ficus-core@${digest}`

function deploy(
  target: 'core' | 'api' | 'worker',
  pushResult: string,
  pushedConfig = configId,
  skipBuild = false,
  buildInfo = '{"schemaContract":null}'
) {
  const dir = mkdtempSync(join(tmpdir(), 'ficus-deploy-test-'))
  try {
    const stub = (name: string, code: string) => {
      const path = join(dir, name)
      writeFileSync(path, `#!/bin/bash\nset -eu\n${code}\n`)
      chmodSync(path, 0o700)
    }
    stub('uname', 'echo Linux')
    stub('aws', `case "$1" in sts) echo 123456789012 ;; ecr) echo fixture ;; *) exit 12 ;; esac`)
    stub(
      'docker',
      `case "$1" in
        login) cat >/dev/null ;;
        build)
          shift
          while [[ $# -gt 0 ]]; do
            if [[ $1 == --iidfile ]]; then printf '%s\\n' "$TEST_BUILT_CONFIG" > "$2"; break; fi
            shift
          done ;;
        push) printf '%s\\n' "$TEST_PUSH" ;;
        pull) [[ $2 == --platform && $3 == linux/amd64 && $4 == "$TEST_PINNED_IMAGE" ]] ;;
        run)
          [[ $* == *'--network none'* && $* == *'--read-only'* && $* == *"$TEST_PINNED_IMAGE"* ]]
          if [[ $TEST_BUILD_INFO == error ]]; then exit 7; fi
          printf '%s\\n' "$TEST_BUILD_INFO" ;;
        image)
          [[ $2 == inspect && $3 == --format && $4 == '{{.Id}}' ]]
          case "$5" in
            "$TEST_TAGGED_IMAGE") [[ $SKIP_BUILD == 1 ]]; printf '%s\\n' "$TEST_BUILT_CONFIG" ;;
            "$TEST_PINNED_IMAGE") printf '%s\\n' "$TEST_PUSHED_CONFIG" ;;
            *) exit 12 ;;
          esac ;;
        *) exit 12 ;;
      esac`
    )
    stub('kubectl', `echo "$*" >> "$TEST_KUBE_CALLS"`)
    const kubeconfig = join(dir, 'kubeconfig')
    const calls = join(dir, 'kubectl') + '.calls'
    writeFileSync(kubeconfig, '')
    writeFileSync(calls, '')
    const result = Bun.spawnSync(['bash', join(root, 'scripts/deploy.sh'), '--target', target, '--tag', 'next'], {
      env: {
        PATH: `${dir}:/usr/bin:/bin`,
        HOME: dir,
        KUBECONFIG: kubeconfig,
        K8S_NAMESPACE: 'fixture',
        SKIP_BUILD: skipBuild ? '1' : '0',
        TEST_PUSH: pushResult,
        TEST_TAGGED_IMAGE: `${registry}/ficus-core:next`,
        TEST_BUILT_CONFIG: configId,
        TEST_PUSHED_CONFIG: pushedConfig,
        TEST_PINNED_IMAGE: image,
        TEST_BUILD_INFO: buildInfo,
        TEST_KUBE_CALLS: calls,
      },
    })
    return { code: result.exitCode, stderr: result.stderr.toString(), calls: readFileSync(calls, 'utf8') }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('Kubernetes Core image activation', () => {
  test('updates both templates with the manifest digest returned by this push', () => {
    const result = deploy('core', `next: digest: ${digest} size: 1573`)
    expect(result.code).toBe(0)
    expect(result.calls.trim().split('\n')).toEqual([
      `-n fixture set image deployment/ficus-api ficus-api=${image}`,
      `-n fixture set image deployment/ficus-worker ficus-worker=${image}`,
      '-n fixture rollout status deployment ficus-api --timeout=300s',
      '-n fixture rollout status deployment ficus-worker --timeout=300s',
    ])
  })

  for (const target of ['api', 'worker'] as const) {
    test(`preserves ordinary deployments of just the ${target}`, () => {
      const result = deploy(target, `next: digest: ${digest} size: 1573`)
      expect(result.code).toBe(0)
      expect(result.calls.trim().split('\n')).toEqual([
        `-n fixture set image deployment/ficus-${target} ficus-${target}=${image}`,
        `-n fixture rollout status deployment ficus-${target} --timeout=300s`,
      ])
    })
  }

  test('does not turn a marked release into an independent API, worker, or pair rollout', () => {
    for (const target of ['api', 'worker', 'core'] as const) {
      const result = deploy(
        target,
        `next: digest: ${digest} size: 1573`,
        configId,
        false,
        '{"schemaContract":"work-stream-assignees-v1"}'
      )
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('guarded Core release coordinator')
      expect(result.calls).toBe('')
    }
  })

  test('preserves an ordinary image from before the floor inspector', () => {
    const result = deploy('core', `next: digest: ${digest} size: 1573`, configId, true, 'legacy')
    expect(result.code).toBe(0)
    expect(result.calls).toContain(`deployment/ficus-worker ficus-worker=${image}`)
  })

  test('refuses an unknown or failed inspection instead of treating it as ordinary', () => {
    for (const info of [
      '{"schemaContract":"unknown"}',
      '{"badField":null}',
      '{"schemaContract":null}\nlegacy',
      'error',
    ]) {
      const result = deploy('core', `next: digest: ${digest} size: 1573`, configId, false, info)
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('Could not verify the schema floor')
      expect(result.calls).toBe('')
    }
  })

  test('checks a selected prebuilt local image against the remote manifest too', () => {
    const result = deploy('core', `next: digest: ${digest} size: 1573`, configId, true)
    expect(result.code).toBe(0)
    expect(result.calls).toContain(`deployment/ficus-worker ficus-worker=${image}`)
  })

  test('does not change workloads if the locally built image differs from the image behind the pushed digest', () => {
    const result = deploy('core', `next: digest: ${digest} size: 1573`, `sha256:${'b'.repeat(64)}`)
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('does not match the selected build')
    expect(result.calls).toBe('')
  })

  test('does not change the workload if the push did not identify a unique valid digest for the requested tag', () => {
    for (const output of [
      '127c42b83adb: Layer already exists',
      `other: digest: ${digest} size: 1573`,
      'next: digest: sha256:short size: 1573',
      `next: digest: ${digest} size: 1573\nnext: digest: sha256:${'a'.repeat(64)} size: 1573`,
    ]) {
      const result = deploy('core', output)
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('unique Core manifest digest')
      expect(result.calls).toBe('')
    }
  })
})
