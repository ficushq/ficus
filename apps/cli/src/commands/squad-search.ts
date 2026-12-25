import { MESSAGE_SEARCH_MAX_LIMIT, type SquadMessageSearchResponse, type SquadMessageSearchResult } from '@ficus/shared'
import type { Command } from 'commander'
import { apiGet } from '../client'
import { isJsonMode, output, outputError } from '../output'
import { hitLabel, hitSnippet, printMoreMatches, searchParams } from './agent-search'

/** One line per hit: message id, timestamp, the agent it is from, who and where, then the snippet. */
export function formatSquadHitLine(hit: SquadMessageSearchResult): string {
  const agent = `${hit.agent.name ?? hit.agent.agentTypeId} [${hit.agent.id.slice(0, 8)}]`
  return `${hit.id} ${hit.createdAt} ${agent} ${hitLabel(hit)}: ${hitSnippet(hit)}`
}

export function registerSquadSearchCommand(squad: Command) {
  // ficus squad search-messages <id> <query...> [--in all|text|tools] [--role] [--before] [--after] [--limit N] [--cursor C]
  squad
    .command('search-messages <id> <query...>')
    .alias('grep')
    .description(
      [
        "Search the conversation history of a squad's live and dormant agents, newest first (not subagents or",
        'terminated agents). Matching is that of ficus agent search: a case-insensitive, literal substring of message',
        'text or tool calls. Each hit is one line: message id, timestamp, agent name and short id, who wrote it and',
        'where it matched, then a snippet. One command covers the squad, so do not loop over its agents. Put -- before',
        'a query that starts with a dash.',
      ].join(' ')
    )
    .option('--in <scope>', 'Where to search: all (message text and tool calls), text, or tools', 'all')
    .option('--role <role>', 'Only messages from human or assistant')
    .option('--before <timestamp>', 'Only messages before this ISO timestamp')
    .option('--after <timestamp>', 'Only messages after this ISO timestamp')
    .option('--limit <n>', `Hits per page (1-${MESSAGE_SEARCH_MAX_LIMIT}, default 20)`)
    .option('--cursor <cursor>', 'Next page: the cursor printed after the previous page')
    .option('--raw', 'Output full JSON')
    .action(async (id: string, queryWords: string[], options) => {
      try {
        const response = await apiGet<SquadMessageSearchResponse>(
          `/api/squads/${encodeURIComponent(id)}/messages/search?${searchParams(queryWords, options)}`
        )
        if (options.raw || isJsonMode()) {
          output(response)
          return
        }
        for (const hit of response.results) console.log(formatSquadHitLine(hit))
        printMoreMatches(response, Boolean(options.cursor))
      } catch (error) {
        outputError(error as Error)
      }
    })
}
