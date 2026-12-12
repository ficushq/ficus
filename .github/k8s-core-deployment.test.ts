import { describe, expect, test } from 'bun:test'

interface Manifest {
  kind: string
  metadata: { name: string }
  spec: {
    template?: {
      spec: {
        containers: Array<{
          name: string
          ports: Array<{ name: string }>
          readinessProbe: { httpGet?: { path: string; port: string } }
          livenessProbe: { httpGet?: { path: string; port: string } }
          volumeMounts: Array<{ name: string; mountPath: string }>
        }>
        volumes?: Array<{ name: string; persistentVolumeClaim: { claimName: string } }>
      }
    }
  }
}

const manifests = Bun.YAML.parse(
  await Bun.file(new URL('../k8s/core-deployment.yaml', import.meta.url)).text()
) as Manifest[]

describe('Kubernetes Core startup', () => {
  for (const name of ['ficus-api', 'ficus-worker']) {
    const workload = manifests.find((manifest) => manifest.kind === 'Deployment' && manifest.metadata.name === name)
    const pod = workload?.spec.template?.spec
    const container = pod?.containers.find((entry) => entry.name === name)

    test(`${name} does not advertise readiness until Core has initialized`, () => {
      const port = name === 'ficus-api' ? 'http' : 'worker'
      expect(container?.ports).toContainEqual(expect.objectContaining({ name: port }))
      expect(container?.readinessProbe.httpGet).toEqual({ path: '/ready', port })
      expect(container?.livenessProbe.httpGet).toEqual({ path: '/health', port })
    })

    test(`${name} mounts the documented persistent data claim`, () => {
      expect(container?.volumeMounts).toContainEqual({ name: 'core-data', mountPath: '/data' })
      expect(pod?.volumes).toContainEqual({
        name: 'core-data',
        persistentVolumeClaim: { claimName: 'ficus-core-data' },
      })
    })
  }
})
