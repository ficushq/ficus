import { expect, test } from 'bun:test'
import {
  GHCR_BASH_TIMEOUT_S,
  GHCR_CLI_TIMEOUT_MS,
  GHCR_DOWNLOAD_TIMEOUT_MS,
  GHCR_MAX_IMAGE_BYTES,
  GHCR_SERVER_TIMEOUT_S,
  ghcrImportBudget,
  ghcrLocalImage,
  parseGhcrReference,
} from './ghcr-pull'

test('the largest accepted GHCR image gets a scaled import budget within the client and shell deadlines', () => {
  const small = ghcrImportBudget(1024)
  const maximum = ghcrImportBudget(GHCR_MAX_IMAGE_BYTES + 2 * 1024 ** 2)
  expect(small.dockerSeconds).toBe(76)
  expect(maximum.dockerSeconds - small.dockerSeconds).toBeGreaterThanOrEqual(512)
  expect(maximum.sshTimeoutMs).toBeGreaterThan(maximum.dockerSeconds * 1000)
  expect(GHCR_SERVER_TIMEOUT_S * 1000).toBeGreaterThan(maximum.sshTimeoutMs + GHCR_DOWNLOAD_TIMEOUT_MS)
  expect(GHCR_CLI_TIMEOUT_MS).toBeGreaterThan(GHCR_SERVER_TIMEOUT_S * 1000)
  expect(GHCR_BASH_TIMEOUT_S * 1000).toBeGreaterThan(GHCR_CLI_TIMEOUT_MS)
  expect(GHCR_BASH_TIMEOUT_S).toBe(960)
})

test('the configuration and pull surfaces share the canonical GHCR tag and digest grammar', () => {
  const digest = `sha256:${'a'.repeat(64)}`
  const reference = `ghcr.io/example-org/nested/example-image@${digest}`
  expect(parseGhcrReference(reference)).toEqual({
    ref: reference,
    repository: 'example-org/nested/example-image',
    tag: null,
    digest,
  })
  for (const tag of ['latest', 'v1.2.3', 'Release_2026-12', '_internal', 'a'.repeat(128)])
    expect(parseGhcrReference(`ghcr.io/example-org/example-image:${tag}`)).toEqual({
      ref: `ghcr.io/example-org/example-image:${tag}`,
      repository: 'example-org/example-image',
      tag,
      digest: null,
    })
  for (const invalid of [
    'ghcr.io/example-org/example-image',
    'ghcr.io/example-image:latest',
    'ghcr.io/example-org/example-image:',
    'ghcr.io/example-org/example-image:-latest',
    'ghcr.io/example-org/example-image:.latest',
    `ghcr.io/example-org/example-image:${'a'.repeat(129)}`,
    'ghcr.io/example-org/example-image:la/test',
    `ghcr.io/example-org/example-image:latest@${digest}`,
    'ghcr.io/example-org/example-image:latest\n',
    `${reference}\n`,
    `${reference}?extra`,
    `https://${reference}`,
    reference.replace('ghcr.io', 'example.invalid'),
    reference.replace('nested', 'Nested'),
    reference.replace(digest, 'sha256:1234'),
    `ghcr.io/${'a'.repeat(310)}/b:latest`,
  ])
    expect(parseGhcrReference(invalid)).toBeNull()
})

test('the local image tag is named by the verified manifest digest, not the requested tag', () => {
  const digest = `sha256:${'b'.repeat(64)}`
  expect(ghcrLocalImage('example-org/example-image', digest)).toBe(
    `ghcr.io/example-org/example-image:ficus-sha256-${'b'.repeat(64)}`
  )
})
