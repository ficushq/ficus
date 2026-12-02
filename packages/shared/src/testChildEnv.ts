/**
 * Environment for a child `bun test` whose per-test output a caller reads.
 *
 * Bun switches `bun test` to a quiet reporter when it sees it is running
 * under an AI agent, which it detects from these variables (CLAUDECODE=1 from
 * Claude Code, for example). The quiet reporter prints only the banner,
 * failures and the final summary, with no file headers and no (pass), (skip)
 * or (todo) lines. CI sets none of them, so a test or script that parses those
 * lines passes in CI and fails when someone runs it from an agent session
 * (Bun 1.4.2).
 */
export const BUN_AGENT_REPORTER_VARIABLES = ['CLAUDECODE', 'AGENT', 'REPL_ID'] as const

/**
 * A copy of `env` (default: this process's environment) without the variables
 * that select Bun's quiet agent reporter. Spread it first and add overrides
 * after it. The input is never modified.
 */
export function bunTestChildEnv(
  env: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const child = { ...env }
  for (const name of BUN_AGENT_REPORTER_VARIABLES) delete child[name]
  return child
}
