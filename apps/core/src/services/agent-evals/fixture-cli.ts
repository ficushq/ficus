import { executedCommands } from './shell-commands'

/** Switches defined on the CLI program itself; Commander reads them before or after the subcommand. */
const GLOBAL_SWITCHES = new Set(['--json', '--quiet'])

/**
 * A shell redirection or heredoc word (`2>&1`, `>/dev/null`, `2>`, `&>log`, `<<EOF`), which the shell
 * consumes before the CLI starts. A bare operator also consumes the next word, its target. Words with
 * whitespace come from quoted text, so they are always arguments.
 */
const REDIRECTION = /^(?:\d*|&)(?:>>|>|<<<|<<-|<<|<)(\S*)$/

/** The argv the CLI program receives: shell redirections never reach it. */
function withoutRedirections(args: string[]): string[] {
  const kept: string[] = []
  for (let i = 0; i < args.length; i++) {
    const match = REDIRECTION.exec(args[i]!)
    if (!match) kept.push(args[i]!)
    else if (!match[1]) i++
  }
  return kept
}

/**
 * The fixture never executes argv. Drop shell redirections, and normalize the global switches the
 * real program accepts anywhere in the command.
 */
export function localFicusCommands(command: string): { args: string[]; json: boolean }[] {
  return executedCommands(command).flatMap(([exe, ...rest]) => {
    if (exe !== 'ficus') return []
    const words = withoutRedirections(rest)
    const args = words.filter((word) => !GLOBAL_SWITCHES.has(word))
    return [{ args, json: words.includes('--json') }]
  })
}

/** Read the supported option forms without running an action or accepting unknown, duplicate, or missing values. */
export function fixtureOptions(tokens: string[], options: Record<string, string>, switches: string[] = []) {
  const positionals: string[] = []
  const flags = new Set<string>()
  const values: Record<string, string | undefined> = {}
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!
    if (token.includes('$(...)') || token.includes('`...`')) return
    if (!token.startsWith('-')) {
      positionals.push(token)
      continue
    }
    if (switches.includes(token) && !flags.has(token)) {
      flags.add(token)
      continue
    }
    const separator = token.startsWith('--') ? token.indexOf('=') : -1
    const key = separator < 0 ? token : token.slice(0, separator)
    const name = Object.hasOwn(options, key) ? options[key] : undefined
    if (!name || values[name] !== undefined) return
    const value = separator < 0 ? tokens[++i] : token.slice(separator + 1)
    if (!value || value.startsWith('--') || value.includes('$(...)') || value.includes('`...`')) return
    values[name] = value
  }
  return { positionals, flags, values }
}
