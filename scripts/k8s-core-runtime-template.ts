interface Patch {
  op: 'test' | 'replace'
  path: string
  value: unknown
}
interface Input {
  proof: {
    contract: string
    phase: string
    operationId: string
    artifact: { digest: string }
    image: string
    namespace: string
    namespaceUid: string
  }
  liveNamespaceUid: string
  workloads: Array<{
    metadata: { name: string; namespace: string; uid: string; resourceVersion: string }
    spec: {
      template: {
        spec: {
          containers: Array<{ name: string; image: string; env?: Array<{ name: string }>; [key: string]: unknown }>
        }
      }
    }
  }>
  runtimeSecret: { metadata: { name: string; namespace: string }; immutable: boolean; hasDatabaseUrl: boolean }
}

const deploymentNames = ['ficus-api', 'ficus-worker'] as const
const runtimeKeys = new Set(['DATABASE_URL', 'DATABASE_DIRECT_URL', 'DATABASE_POOL_MODE'])

/**
 * Prepare the handoff from an already-verified reopened contract. The
 * controller must still check the authoritative phase and credential issuer;
 * this helper never creates a secret or starts a migration.
 */
export function planGuardedK8sRuntime(input: Input): Array<{ deployment: string; patch: Patch[] }> {
  const { proof, liveNamespaceUid, workloads, runtimeSecret } = input
  if (
    proof.contract !== 'work-stream-assignees-v1' ||
    !['reopened', 'active'].includes(proof.phase) ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(proof.operationId) ||
    !/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(proof.image) ||
    !proof.image.endsWith(`@${proof.artifact.digest}`) ||
    !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(proof.namespace) ||
    !proof.namespaceUid ||
    proof.namespaceUid !== liveNamespaceUid
  )
    throw new Error('Expected a verified reopened release pinned to this Kubernetes namespace')
  if (
    runtimeSecret.metadata.namespace !== proof.namespace ||
    runtimeSecret.metadata.name !== `ficus-core-runtime-${proof.operationId}` ||
    runtimeSecret.immutable !== true ||
    runtimeSecret.hasDatabaseUrl !== true
  )
    throw new Error('Expected an immutable release-scoped runtime secret in the Core namespace')

  return deploymentNames.map((deployment) => {
    const matching = workloads.filter((workload) => workload.metadata.name === deployment)
    const [workload] = matching
    if (
      matching.length !== 1 ||
      !workload ||
      workload.metadata.namespace !== proof.namespace ||
      !workload.metadata.uid ||
      !workload.metadata.resourceVersion
    ) {
      throw new Error('Could not verify both Core deployments in the pinned namespace')
    }
    const containers = workload.spec.template.spec.containers
    const indexes = containers.flatMap((container, index) => (container.name === deployment ? [index] : []))
    if (indexes.length !== 1) throw new Error('The Core deployment does not identify exactly one runtime container')
    const [index] = indexes as [number]
    const container = containers[index]!
    const credential = { secretKeyRef: { name: runtimeSecret.metadata.name, key: 'DATABASE_URL' } }
    const env = [
      ...(container.env ?? []).filter((entry) => !runtimeKeys.has(entry.name)),
      { name: 'DATABASE_URL', valueFrom: credential },
      { name: 'DATABASE_DIRECT_URL', valueFrom: credential },
      { name: 'DATABASE_POOL_MODE', value: 'direct' },
    ]
    return {
      deployment,
      patch: [
        { op: 'test', path: '/metadata/uid', value: workload.metadata.uid },
        { op: 'test', path: '/metadata/resourceVersion', value: workload.metadata.resourceVersion },
        // The image and direct DB credential must never be changed by separate
        // patches. Previous ReplicaSets keep their own original credentials.
        {
          op: 'replace',
          path: `/spec/template/spec/containers/${index}`,
          value: { ...container, image: proof.image, env },
        },
      ],
    }
  })
}
