import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * The delivery modes pr-merge and pr-auto-merge are now reviewed-merge and auto-merge, and a flow no
 * longer selects local-merge. The former names are input spellings only: they may appear where they
 * are read or migrated and in the tests that prove they still work, never in anything Ficus writes or
 * shows (code paths, prompts, skills, presets, the editor).
 */
const root = resolve(import.meta.dir, '..')
const FORMER = /\bpr-(?:auto-)?merge\b(?!-)|localMergeFallback/

const ALLOWED = new Set([
  // Where the former names are defined, read and migrated.
  'packages/shared/src/completion-modes.ts',
  'packages/shared/src/local-merge.ts',
  'packages/shared/src/schemas.ts',
  'packages/shared/src/workflows.ts',
  'apps/core/src/db/delivery-mode-rename-backfill.ts',
  'apps/core/drizzle/0280_delivery_mode_names.sql',
  'apps/core/src/services/workflows/catalog.ts',
  'apps/core/src/services/integrations/outputs/delivery-binding.ts',
  'apps/cli/src/commands/workstream.ts',
  // Tests that prove the former names are still accepted, unchanged in behaviour.
  'packages/shared/src/completion-modes.test.ts',
  'packages/shared/src/local-merge.test.ts',
  'packages/shared/src/workflows.test.ts',
  // Proves the assistant editor's model-facing schema names none of them.
  'packages/shared/src/assistant-editors.test.ts',
  'apps/core/src/db/delivery-mode-rename-backfill.test.ts',
  'apps/core/src/db/delivery-mode-rename-migration.test.ts',
  'apps/core/src/db/work-stream-schedule-migration.test.ts',
  'apps/core/src/db/terminal-completion-backfill-migration.test.ts',
  'apps/core/src/entities/WorkStream.test.ts',
  'apps/core/src/routes/work-streams.test.ts',
  'apps/core/src/services/integrations/outputs/delivery-binding.test.ts',
  'apps/core/src/services/workflows/local-merge.test.ts',
  'apps/core/src/services/workflows/merge-review.test.ts',
  'apps/cli/src/commands/workstream.test.ts',
  'apps/web/src/components/WorkStreamApprovalConfirmation.test.tsx',
  'apps/web/src/components/WorkStreamList.test.tsx',
  'apps/web/src/components/WorkflowGraph.test.tsx',
  'scripts/delivery-mode-names.guard.test.ts',
  // Recorded agent output, kept as it was recorded.
  'apps/core/src/services/agent-evals/recordings/2026-11-19-17-06-49.json',
  // Documentation of the former names, and the manager prompt's one sentence about them.
  'docs/wiki/workflows.md',
  'docs/wiki/work-streams.md',
  'docs/wiki/database.md',
  'apps/docs/src/content/docs/reference/workflow-definition.mdx',
  'config/skills/setup-workflows/SKILL.md',
  'config/agent-types/manager.yaml',
])

function trackedFiles(): string[] {
  const result = Bun.spawnSync(['git', 'ls-files', '-co', '--exclude-standard'], { cwd: root })
  return new TextDecoder()
    .decode(result.stdout)
    .split('\n')
    .filter((file) => file && !file.startsWith('docs/plans/'))
}

test('former delivery mode names appear only where they are read, migrated, tested or documented', () => {
  const offending = trackedFiles().filter((file) => {
    if (ALLOWED.has(file) || /\.(png|jpe?g|gif|webp|ico|woff2?|lockb|zip|gz)$/.test(file)) return false
    let text: string
    try {
      text = readFileSync(join(root, file), 'utf8')
    } catch {
      return false
    }
    return FORMER.test(text)
  })
  expect(offending).toEqual([])
})

test('bundled workflow presets use only the current delivery mode names', () => {
  const dir = join(root, 'config/workflows')
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.yaml')))
    expect(readFileSync(join(dir, file), 'utf8')).not.toMatch(/mode:\s*(?:pr-merge|pr-auto-merge|local-merge)\b/)
})

test('the manager prompt names the former delivery modes only in the sentence that says they still work', () => {
  const lines = readFileSync(join(root, 'config/agent-types/manager.yaml'), 'utf8').split('\n')
  const mentions = lines.filter((line) => FORMER.test(line) || /\blocal-merge\b/.test(line))
  expect(mentions.map((line) => line.trim())).toEqual([
    'ask for one to be attached. Former names still work: pr-merge is',
    'reviewed-merge; pr-auto-merge and local-merge are auto-merge.',
  ])
})
