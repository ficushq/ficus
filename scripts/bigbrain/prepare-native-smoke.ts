#!/usr/bin/env bun
import { resolve } from 'node:path'
import { prepareBigbrainNativeSmoke } from './artifact'
import { formatBuildFailure } from './build-failure'

if (import.meta.main) {
  try {
    const [artifact, destination, ...extra] = process.argv.slice(2)
    if (!artifact || !destination || extra.length)
      throw new Error('invalid_request: usage: prepare-native-smoke.ts <artifact-dir> <out-dir>')
    await prepareBigbrainNativeSmoke({ artifactDir: resolve(artifact), outDir: resolve(destination) })
    console.log('Pinned native BigBrain fixture dependencies prepared')
  } catch (error) {
    // Stage, message and cause chain, failing command, exit code and stderr tail; credentials redacted.
    console.error(formatBuildFailure(error, process.env, 'Native BigBrain fixture preparation failed'))
    process.exitCode = 1
  }
}
