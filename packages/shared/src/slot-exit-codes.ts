/**
 * Exit codes of the `ficus slot` commands that acquire capacity (`claim`, `subscribe`, `run`).
 * 0 means the protected work may start: the claim is granted, or the pool is disabled and so not
 * enforced. Errors exit 1, so a script can tell "wait for your turn" from "this went wrong".
 */

/** Queued for the slot: not an error, but nothing may start until the grant (sysexits EX_TEMPFAIL). */
export const SLOT_QUEUED_EXIT_CODE = 75

/**
 * No slot and no place in the queue: `--no-subscribe` found no free capacity, or `ficus slot run`
 * lost its claim and stopped the command.
 */
export const SLOT_NOT_HELD_EXIT_CODE = 76

/** Opens the explanation of a queued claim in the CLI's human output. */
export const SLOT_QUEUED_HEADLINE = 'QUEUED, NOT GRANTED.'

// One `ficus … slot claim|subscribe|run`, with no command separator in between.
const ACQUIRES_SLOT = /(?:^|[\s;&|(`$/])ficus\s(?:[^\n;&|]*\s)?slot\s+(?:claim|subscribe|run)\b/
const QUEUED_JSON = /"outcome":\s*"queued"/

/**
 * Whether a shell command ended because a slot claim was queued. The exit code alone is not enough:
 * `ficus slot run` passes on its command's own code, and other programs use 75 too.
 */
export function endedQueuedForSlot(command: string, exitCode: number, output: string): boolean {
  return (
    exitCode === SLOT_QUEUED_EXIT_CODE &&
    ACQUIRES_SLOT.test(command) &&
    (output.includes(SLOT_QUEUED_HEADLINE) || QUEUED_JSON.test(output))
  )
}
