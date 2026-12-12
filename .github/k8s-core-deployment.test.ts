import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

interface Manifest {
  kind: string
  metadata: { name: string }
  spec: {
    template?: {
      spec: {
        containers: Array<{
          name: string
          image: string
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

const template = await Bun.file(new URL('../k8s/core-deployment.yaml', import.meta.url)).text()
const manifests = Bun.YAML.parse(template) as Manifest[]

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

const guide = await Bun.file(new URL('../docs/wiki/k8s/deployment.md', import.meta.url)).text()
const exampleContaining = (text: string) =>
  [...guide.matchAll(/```bash\n([\s\S]*?)\n```/g)].find((match) => match[1]?.includes(text))?.[1]

function renderAsDocumented(image?: string, source = template) {
  const cwd = mkdtempSync(join(tmpdir(), 'ficus-k8s-guide-'))
  try {
    mkdirSync(join(cwd, 'k8s'))
    writeFileSync(join(cwd, 'k8s/core-deployment.yaml'), source)
    const captured = join(cwd, 'applied.yaml')
    writeFileSync(
      join(cwd, 'kubectl'),
      '#!/bin/sh\nif [ "$1" = apply ]; then\n  if [ "$3" = - ]; then cat > "$CAPTURED"; else cp "$3" "$CAPTURED"; fi\nfi\n',
      { mode: 0o700 }
    )
    const run = Bun.spawnSync(['bash', '-c', exampleContaining('IMAGE_PLACEHOLDER')!], {
      cwd,
      env: { PATH: `${cwd}:${process.env.PATH ?? ''}`, CAPTURED: captured, ...(image ? { CORE_IMAGE: image } : {}) },
    })
    return { code: run.exitCode, manifest: existsSync(captured) ? readFileSync(captured, 'utf8') : undefined }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

const pinnedImage = `registry.example.com/team/ficus-core@sha256:${'a'.repeat(64)}`

describe('Kubernetes deployment guide', () => {
  test('fails before applying an unset or unpinned image reference', () => {
    for (const image of [
      undefined,
      'registry.example.com/ficus-core:latest',
      'registry.example.com/ficus-core@sha256:short',
    ]) {
      const result = renderAsDocumented(image)
      expect(result.code).not.toBe(0)
      expect(result.manifest).toBeUndefined()
    }
  })

  test('applies the exact digest to both Core deployments, but not a mismatched render', () => {
    const result = renderAsDocumented(pinnedImage)
    expect(result.code).toBe(0)
    const deployed = (Bun.YAML.parse(result.manifest!) as Manifest[]).filter((entry) => entry.kind === 'Deployment')
    expect(deployed.map((entry) => [entry.metadata.name, entry.spec.template?.spec.containers[0]?.image])).toEqual([
      ['ficus-api', pinnedImage],
      ['ficus-worker', pinnedImage],
    ])
    const incomplete = renderAsDocumented(
      pinnedImage,
      template.replace('image: IMAGE_PLACEHOLDER', 'image: stale:latest')
    )
    expect(incomplete.code).not.toBe(0)
    expect(incomplete.manifest).toBeUndefined()
  })

  test('requires an operator password file before creating the bootstrap secret', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'ficus-k8s-bootstrap-guide-'))
    try {
      const captured = join(cwd, 'kubectl-args')
      const passwordFile = join(cwd, 'operator password')
      writeFileSync(join(cwd, 'kubectl'), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$CAPTURED"\n', { mode: 0o700 })
      const provision = (file?: string) =>
        Bun.spawnSync(['bash', '-c', exampleContaining('create secret generic ficus-core-secrets')!], {
          cwd,
          env: {
            PATH: `${cwd}:${process.env.PATH ?? ''}`,
            CAPTURED: captured,
            ...(file ? { FICUS_BOOTSTRAP_PASSWORD_FILE: file } : {}),
          },
        })
      expect(provision().exitCode).not.toBe(0)
      expect(existsSync(captured)).toBe(false)
      writeFileSync(passwordFile, 'test-only bootstrap password', { mode: 0o600 })
      expect(provision(passwordFile).exitCode).toBe(0)
      const args = readFileSync(captured, 'utf8').split('\n')
      expect(args).toContain(`--from-file=FICUS_PASSWORD=${passwordFile}`)
      expect(args.some((arg) => arg.includes('test-only bootstrap password'))).toBe(false)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})
