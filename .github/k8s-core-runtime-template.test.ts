import { describe, expect, test } from 'bun:test'
import { planGuardedK8sRuntime } from '../scripts/k8s-core-runtime-template'

const operationId = '1d44ddaf-bc88-4698-88c6-d5f64480cd6d'
const digest = 'sha256:' + 'e1'.repeat(32)
const image = `registry.example/ficus-core@${digest}`
const namespace = 'ficus-core-test'
const runtimeSecret = {
  metadata: { name: `ficus-core-runtime-${operationId}`, namespace },
  immutable: true,
  hasDatabaseUrl: true,
}
const workloads = ['ficus-api', 'ficus-worker'].map((name) => ({
  metadata: { name, namespace, uid: `${name}-uid`, resourceVersion: '52' },
  spec: {
    template: {
      spec: {
        containers: [
          { name: 'sidecar', image: 'sidecar:existing' },
          {
            name,
            image: 'registry.example/ficus-core:legacy',
            envFrom: [{ secretRef: { name: 'ficus-core-secrets' } }],
            env: [
              { name: 'DATABASE_URL', value: 'legacy-config' },
              { name: 'KEEP', value: 'existing' },
            ],
          },
        ],
      },
    },
  },
}))
const proof = {
  contract: 'work-stream-assignees-v1',
  phase: 'reopened',
  operationId,
  artifact: { digest },
  image,
  namespace,
  namespaceUid: 'test-cluster-namespace-uid',
}

describe('guarded Kubernetes Core runtime templates', () => {
  test('binds each digest and the new immutable runtime credential in one template change', () => {
    const patches = planGuardedK8sRuntime({ proof, liveNamespaceUid: proof.namespaceUid, workloads, runtimeSecret })
    expect(patches.map(({ deployment }) => deployment)).toEqual(['ficus-api', 'ficus-worker'])
    for (const [i, { patch }] of patches.entries()) {
      const deploy = workloads[i]!
      expect(patch.slice(0, 2)).toEqual([
        { op: 'test', path: '/metadata/uid', value: deploy.metadata.uid },
        { op: 'test', path: '/metadata/resourceVersion', value: '52' },
      ])
      expect(patch[2]).toEqual({
        op: 'replace',
        path: '/spec/template/spec/containers/1',
        value: {
          name: deploy.metadata.name,
          image,
          envFrom: [{ secretRef: { name: 'ficus-core-secrets' } }],
          env: [
            { name: 'KEEP', value: 'existing' },
            ...['DATABASE_URL', 'DATABASE_DIRECT_URL'].map((name) => ({
              name,
              valueFrom: {
                secretKeyRef: { name: runtimeSecret.metadata.name, key: 'DATABASE_URL' },
              },
            })),
            { name: 'DATABASE_POOL_MODE', value: 'direct' },
          ],
        },
      })
      expect(deploy.spec.template.spec.containers[1]?.image).toBe('registry.example/ficus-core:legacy')
    }
  })

  test('does not render changes for a still-fenced release, stale namespace, mutable image or shared secret', () => {
    const input = { proof, liveNamespaceUid: proof.namespaceUid, workloads, runtimeSecret }
    expect(() => planGuardedK8sRuntime({ ...input, proof: { ...proof, phase: 'fenced' } })).toThrow('reopened release')
    expect(() => planGuardedK8sRuntime({ ...input, liveNamespaceUid: 'different' })).toThrow('reopened release')
    expect(() => planGuardedK8sRuntime({ ...input, proof: { ...proof, image: image.replace('@', ':') } })).toThrow(
      'reopened release'
    )
    expect(() => planGuardedK8sRuntime({ ...input, runtimeSecret: { ...runtimeSecret, immutable: false } })).toThrow(
      'release-scoped runtime secret'
    )
    expect(() =>
      planGuardedK8sRuntime({
        ...input,
        runtimeSecret: { ...runtimeSecret, metadata: { namespace, name: 'ficus-core-secrets' } },
      })
    ).toThrow('release-scoped runtime secret')
  })
})
