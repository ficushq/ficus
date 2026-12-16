import { expect, test } from 'bun:test'
import {
  GHCR_BASH_TIMEOUT_S,
  GHCR_CLI_TIMEOUT_MS,
  GHCR_DOWNLOAD_TIMEOUT_MS,
  GHCR_MAX_IMAGE_BYTES,
  GHCR_SERVER_TIMEOUT_S,
  ghcrImportBudget,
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

test('the configuration and pull surfaces share the exact canonical GHCR reference grammar', () => {
  const digest = `sha256:${'a'.repeat(64)}`
  const reference = `ghcr.io/example-org/nested/example-image@${digest}`
  expect(parseGhcrReference(reference)).toMatchObject({
    ref: reference,
    digest,
    repository: 'example-org/nested/example-image',
  })
  for (const invalid of [
    'ghcr.io/example-org/example-image:latest',
    `${reference}\n`,
    `${reference}?extra`,
    `https://${reference}`,
    reference.replace('ghcr.io', 'example.invalid'),
    reference.replace('nested', 'Nested'),
    reference.replace(digest, 'sha256:1234'),
  ])
    expect(parseGhcrReference(invalid)).toBeNull()
})
