#!/usr/bin/env bun
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { buildBigbrainArtifact, buildDeadlineFromEnv, createBuildRunner, forwardBuildInterrupts } from './artifact'
import { formatBuildFailure, stageLogger } from './build-failure'

const HEADING = 'BigBrain artifact build'

if (import.meta.main) {
  // Ctrl-C and SIGTERM kill the running command's process group too, then exit non-zero.
  forwardBuildInterrupts(HEADING)
  try {
    const args = process.argv.slice(2)
    if (args.length !== 2 || args[0] !== '--out-dir' || !args[1])
      throw new Error('invalid_request: usage: build-artifact.ts --out-dir <directory>')
    const run = createBuildRunner({ deadline: buildDeadlineFromEnv() })
    const bunVersion = (await readFile(new URL('../../.bun-version', import.meta.url), 'utf8')).trim()
    // Each stage on stderr as it starts and ends, redacted, so a log cut off by a step timeout shows where it was.
    const result = await buildBigbrainArtifact({ outDir: resolve(args[1]), bunVersion, run, log: stageLogger(HEADING) })
    console.log(`BIGBRAIN_ARTIFACT_DIGEST=${result.digest}`)
  } catch (error) {
    // Stage, message and cause chain, failing command, exit code and stderr tail; credentials redacted.
    console.error(formatBuildFailure(error, process.env, `${HEADING} failed`))
    process.exitCode = 1
  }
}
