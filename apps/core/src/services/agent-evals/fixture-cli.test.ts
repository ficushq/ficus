import { describe, expect, test } from 'bun:test'
import { localFicusCommands } from './fixture-cli'

const HEAD = '4f1c2ab9d3e5f60718293a4b5c6d7e8f90a1b2c3'
const MERGE = ['pr', 'merge', '950', '--workstream', '1300', '--head', HEAD]

describe('localFicusCommands reads the argv the CLI program receives', () => {
  test('shell redirections never reach the program', () => {
    for (const command of [
      `ficus ${MERGE.join(' ')} 2>&1`,
      `ficus ${MERGE.join(' ')} 2>&1 | tail -20`,
      `ficus ${MERGE.join(' ')} >/tmp/merge.log 2>/dev/null`,
      `ficus ${MERGE.join(' ')} > /tmp/merge.log 2> /tmp/merge.err`,
      `ficus ${MERGE.join(' ')} >> /tmp/merge.log`,
      `ficus ${MERGE.join(' ')} < /dev/null`,
    ])
      expect(localFicusCommands(command)).toEqual([{ args: MERGE, json: false }])
  })

  test('the global --json and --quiet switches count anywhere, as Commander reads them', () => {
    expect(localFicusCommands(`ficus --json ${MERGE.join(' ')}`)).toEqual([{ args: MERGE, json: true }])
    expect(localFicusCommands(`ficus ${MERGE.join(' ')} --json`)).toEqual([{ args: MERGE, json: true }])
    expect(localFicusCommands(`ficus pr merge 950 --json --workstream 1300 --head ${HEAD}`)).toEqual([
      { args: MERGE, json: true },
    ])
    expect(localFicusCommands(`ficus pr merge 950 --quiet --workstream 1300 --head ${HEAD}`)).toEqual([
      { args: MERGE, json: false },
    ])
  })

  test('quoted text that starts like a redirection stays an argument', () => {
    expect(localFicusCommands(`ficus inbox send abc '> quoted reply' -s 'Re: build'`)).toEqual([
      { args: ['inbox', 'send', 'abc', '> quoted reply', '-s', 'Re: build'], json: false },
    ])
  })

  test('other words are kept, so unknown options and extra positionals still fail to parse', () => {
    expect(localFicusCommands(`ficus ${MERGE.join(' ')} --admin extra`)).toEqual([
      { args: [...MERGE, '--admin', 'extra'], json: false },
    ])
    expect(localFicusCommands(`gh pr merge 950 --merge 2>&1`)).toEqual([])
  })
})
