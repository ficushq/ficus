import { expect, test } from 'bun:test'
import {
  GHCR_BASH_TIMEOUT_S,
  GHCR_CLI_TIMEOUT_MS,
  GHCR_DOWNLOAD_TIMEOUT_MS,
  GHCR_MAX_IMAGE_BYTES,
  GHCR_SERVER_TIMEOUT_S,
  ghcrImportBudget,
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
