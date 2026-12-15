import { executedCommands } from './shell-commands'

/** The fixture never executes argv. Normalize the global JSON switch before, or after, the command. */
export function localFicusCommands(command: string): { args: string[]; json: boolean }[] {
  return executedCommands(command).flatMap(([exe, ...args]) => {
    if (exe !== 'ficus') return []
    const json = args[0] === '--json' || args.at(-1) === '--json'
    if (args[0] === '--json') args.shift()
    else if (args.at(-1) === '--json') args.pop()
    return [{ args, json }]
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
