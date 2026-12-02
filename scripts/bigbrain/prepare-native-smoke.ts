#!/usr/bin/env bun
import { resolve } from 'node:path'
import { buildDeadlineFromEnv, createBuildRunner, forwardBuildInterrupts, prepareBigbrainNativeSmoke } from './artifact'
import { formatBuildFailure, stageLogger } from './build-failure'

const HEADING = 'Native BigBrain fixture preparation'

if (import.meta.main) {
  // Ctrl-C and SIGTERM kill the running command's process group too, then exit non-zero.
  forwardBuildInterrupts(HEADING)
  try {
    const [artifact, destination, ...extra] = process.argv.slice(2)
    if (!artifact || !destination || extra.length)
      throw new Error('invalid_request: usage: prepare-native-smoke.ts <artifact-dir> <out-dir>')
    const run = createBuildRunner({ deadline: buildDeadlineFromEnv() })
    // Each stage on stderr as it starts and ends, redacted, so a log cut off by a step timeout shows where it was.
    await prepareBigbrainNativeSmoke({
      artifactDir: resolve(artifact),
      outDir: resolve(destination),
      run,
      log: stageLogger(HEADING),
    })
    console.log('Pinned native BigBrain fixture dependencies prepared')
  } catch (error) {
    // Stage, message and cause chain, failing command, exit code and stderr tail; credentials redacted.
    console.error(formatBuildFailure(error, process.env, `${HEADING} failed`))
    process.exitCode = 1
  }
}
