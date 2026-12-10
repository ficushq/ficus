import { describe, expect, test } from 'bun:test'
import { readFile } from 'fs/promises'
import { join } from 'path'
import type { WorkflowSource } from '@ficus/shared'
import { creationWorkflow } from '../workflows/creation-source'

const repoRoot = join(import.meta.dir, '../../../../../')

async function readRepoFile(path: string): Promise<string> {
  return readFile(join(repoRoot, path), 'utf8')
}

describe('work stream context guidance', () => {
  test('flow outcomes route work while scoped waits request input without advancing a review', async () => {
    const guidance = (await readRepoFile('config/agent-types/shared/squad-rules.md')).replace(/\s+/g, ' ')
    expect(guidance).toContain('ficus workstream advance')
    expect(guidance).toContain('expectedVersion')
    expect(guidance).toContain('attemptId')
    // The legacy-verb warnings moved to the point of use: workstream help marks the pre-flow verbs and
    // a flow refuses them naming advance or finish (scripts/legacy-workstream-guidance.test.ts).
    expect(guidance).not.toContain('legacy handoff')
    // Scope and approval-step procedures moved to request-input help. The
    // composed prompt keeps the stop rule and points to that carrier.
    for (const role of ['engineer', 'manager', 'reviewer']) {
      const config = Bun.YAML.parse(await readRepoFile(`config/agent-types/${role}.yaml`)) as {
        includes: string[]
        systemPrompt: string
      }
      const parts = await Promise.all(config.includes.map((id) => readRepoFile(`config/agent-types/shared/${id}.md`)))
      const composed = [config.systemPrompt, ...parts].join('\n\n')
      expect(composed).toContain('request-input --help')
      expect(composed).toContain('End your turn while blocked or paused')
      expect(composed).toContain('and an input answer do not resume it or approve a review gate')
    }
  })

  test('a completed attempt changes only through amend, only while the gate it feeds is open', async () => {
    const guidance = (await readRepoFile('config/agent-types/shared/squad-rules.md')).replace(/\s+/g, ' ')
    // The worker prompt assembly moved out of the runner into the pure squad-agent-prompt module.
    const worker = await readRepoFile('apps/core/src/lib/prompts/squad-agent-prompt.ts')
    expect(guidance).toContain(
      'Work only on your active attempt. The one exception: while the human approval gate that your completed attempt feeds is open, you may change that attempt only through the `amend` action of `ficus workstream advance`.'
    )
    expect(worker).toContain(
      'A completed attempt changes only through action amend, and only while the human approval gate it feeds is open.'
    )
  })

  test('flow delivery requires policy evidence, not a role-owned legacy review wait', async () => {
    const shared = (await readRepoFile('config/agent-types/shared/squad-rules.md')).replace(/\s+/g, ' ')
    const manager = (await readRepoFile('config/agent-types/manager.yaml')).replace(/\s+/g, ' ')
    expect(shared).toContain('completion-ready')
    expect(shared).toContain('ficus workstream finish')
    expect(shared).toContain('not evidence of merge')
    expect(shared).toContain('no role may grant itself that authority')
    expect(manager).toContain('No role inherently owns PR creation')
    expect(manager).toContain('metadata.policies.allowAutoMerge')
    expect(manager).toContain('metadata.policies.allowDirectMerge')
    expect(manager).not.toContain('bare done command')
    expect(manager).not.toContain('ficus workflow finish')
  })

  test('scheduled work respects flow steps and does not introduce a no-code bypass', async () => {
    const guidance = (await readRepoFile('config/agent-types/shared/squad-rules.md')).replace(/\s+/g, ' ')
    expect(guidance).toContain('scheduled')
    expect(guidance).not.toContain('explicit exception to generic handoff guidance')
    expect(guidance).toContain('required checks')
  })

  test('manager treats work stream creation as a mutation during approval-gated requests', async () => {
    const managerPrompt = (await readRepoFile('config/agent-types/manager.yaml')).replace(/\s+/g, ' ')

    expect(managerPrompt).toContain('Creating a work stream mutates platform state')
    expect(managerPrompt).toContain('read-only investigation or requires approval before mutations')
    expect(managerPrompt).toContain(
      'do not create a work stream, spawn agents, edit files, or perform any other mutation'
    )
    expect(managerPrompt).toContain('without their explicit approval')
  })

  test('manager and consultant classify read-only streams without weakening worktree safety', async () => {
    const prompts = await Promise.all([
      readRepoFile('config/agent-types/manager.yaml'),
      readRepoFile('config/agent-types/consultant.yaml'),
    ])

    for (const prompt of prompts) {
      const guidance = prompt.replace(/\s+/g, ' ')
      expect(guidance).toContain('code-producing or read-only/research')
      expect(guidance).toContain('no worktree or branch is intentionally configured')
      expect(guidance).toContain('repository mutations, commits, and PRs are prohibited')
      expect(guidance).toContain('intentional no-worktree exception')
      expect(guidance).toContain('separate worktree-backed implementation stream')
      expect(guidance).toContain(
        'Any code, configuration, or documentation mutation requires a dedicated branch and worktree'
      )
    }
  })

  test('the roles that create work streams load one description rule', async () => {
    const guidance = (await readRepoFile('config/agent-types/shared/work-descriptions.md')).replace(/\s+/g, ' ')
    expect(guidance).toContain('self-contained')
    expect(guidance).toContain('"as discussed"')
    expect(guidance).toContain('"the conversation above"')
    // Exact words are kept selectively, with traceable authority, and never copied twice.
    expect(guidance).toContain("Quote the user's exact words only where they carry a decision, an approval")
    expect(guidance).toContain('who gave a quoted decision or approval, when, and its message or question ID')
    expect(guidance).toContain('already quotes the user rather than copying it')
    expect(guidance).toContain('only the user can drop one')

    for (const role of ['manager', 'consultant']) {
      const config = Bun.YAML.parse(await readRepoFile(`config/agent-types/${role}.yaml`)) as {
        includes: string[]
        systemPrompt: string
      }
      expect({ role, included: config.includes.includes('work-descriptions') }).toEqual({ role, included: true })
      // The old verbatim-copy rule is gone from the role text.
      expect(config.systemPrompt).not.toContain('exact task text')
      expect(config.systemPrompt.replace(/\s+/g, ' ')).toContain('"Writing Work Stream Descriptions"')
    }
    const skill = (await readRepoFile('config/skills/work-stream-driven-development/SKILL.md')).replace(/\s+/g, ' ')
    expect(skill).toContain('self-contained description')
    expect(skill).toContain('"Writing Work Stream Descriptions"')
  })
})

test('workflow guidance prefers inline content and stdin rather than mandatory temp files', async () => {
  const files = [
    'config/agent-types/shared/squad-rules.md',
    'config/agent-types/manager.yaml',
    'config/agent-types/consultant.yaml',
    'config/skills/setup-workflows/SKILL.md',
    'config/skills/work-stream-driven-development/SKILL.md',
    'config/skills/roadmap-phase-loop/SKILL.md',
    // The manager runner no longer repeats manager.yaml's creation commands.
    'apps/core/src/lib/prompts/squad-agent-prompt.ts',
    'apps/docs/src/content/docs/reference/workflow-definition.mdx',
  ]
  for (const file of files) {
    const text = await readRepoFile(file)
    expect(text).toMatch(/--(?:flow-)?content/)
    expect(text).toMatch(/--(?:flow-)?stdin/)
    expect(text).not.toMatch(/tau workstream advance[^\n]*--file/)
    expect(text).not.toContain('--flow source.yaml')
  }
})

test('consultants opt into terminal observation for reporting, never management', async () => {
  const prompt = (await readRepoFile('config/agent-types/consultant.yaml')).replace(/\s+/g, ' ')
  for (const syntax of [
    '--observe terminal',
    'ficus workstream observe <id>',
    'ficus workstream unobserve <id>',
    'ficus workstream observation <id>',
  ])
    expect(prompt).toContain(syntax)
  expect(prompt).toContain('one-shot')
  expect(prompt).toContain('already terminal')
  expect(await readRepoFile('docs/wiki/consultant.md')).toContain('USER subscribe/unsubscribe')
  expect(prompt).toContain('not management instructions')
  expect(prompt).toContain('Assistant task reporting')
  expect(prompt).toContain('do not poll')
})

test('consultant observation guidance distinguishes observers from owners without implementation details', async () => {
  const prompt = (await readRepoFile('config/agent-types/consultant.yaml')).replace(/\s+/g, ' ')
  const observation = prompt.split('## Observing delegated results (opt-in)')[1]!.split('## Editing directly')[0]!
  expect(observation).toContain('The work stream owner retains responsibility')
  expect(observation).toContain('If you remain the owner')
  expect(observation).toContain('already receive owner updates and do not need to observe')
  expect(observation).not.toContain('The manager retains')
  expect(observation).not.toContain('atomic')
  expect(observation).not.toContain('fast completion')
  expect(observation).not.toContain('These commands authenticate')
  expect(observation).not.toContain('USER subscribe/unsubscribe')
})

describe('role-independent delivery guidance', () => {
  for (const role of ['engineer', 'reviewer', 'manager', 'consultant']) {
    test(`${role} composes the same generated delivery policy without role-owned merge authority`, async () => {
      const config = Bun.YAML.parse(await readRepoFile(`config/agent-types/${role}.yaml`)) as {
        includes: string[]
        systemPrompt: string
      }
      expect(config.includes.filter((id) => id === 'squad-rules')).toHaveLength(1)
      const parts = await Promise.all(config.includes.map((id) => readRepoFile(`config/agent-types/shared/${id}.md`)))
      const base = [config.systemPrompt, ...parts].join('\n\n')
      expect(base).toContain('no role may grant itself that authority')
      expect(base).toContain('A PR link, passing CI, or review approval is')
      expect(base.split('When owner instructions conflict, newer text does')).toHaveLength(2)
      const { flowCompletionInstructions } = await import('../workflows/completion-prompt')
      for (const mode of ['deliverable', 'review-approval', 'reviewed-merge', 'auto-merge', 'direct-merge'] as const) {
        const generated = flowCompletionInstructions(mode)
        const composed = `${base}\n\n${generated}`
        expect(composed.split(`Delivery policy: ${mode}`)).toHaveLength(2)
        expect(generated).toContain('The flow, not an agent role, assigns delivery')
        expect(generated.includes('metadata.policies.allowAutoMerge')).toBe(mode === 'auto-merge')
        expect(generated.includes('metadata.policies.allowDirectMerge')).toBe(mode === 'direct-merge')
        // The rework procedure and CI-reading rule moved from squad-rules into the generated
        // instructions: the composed prompt carries each exactly once, and the static rules
        // keep only the invariant.
        expect(base).not.toContain('Rework at completion-ready')
        expect(base).not.toContain('Each CI notification reports one workflow run')
        expect(base.replace(/\s+/g, ' ')).toContain('Never edit against a completed attempt')
        if (mode !== 'review-approval' && mode !== 'deliverable' && mode !== 'direct-merge')
          expect(composed.split('Each CI notification reports one workflow run')).toHaveLength(2)
        expect(composed.split('Rework at completion-ready')).toHaveLength(2)
        if (mode === 'auto-merge') {
          expect(composed).toContain('enable native auto-merge now')
          expect(composed).toContain('GitHub required CI and external PR approvals may still be pending')
          expect(composed).toContain('Do not add an independent reviewer to a Solo flow or skip a declared gate')
        }
      }
    })
  }

  test('creation guidance retains the entire squad source and explicit mode overrides', async () => {
    for (const path of [
      'config/agent-types/manager.yaml',
      'config/agent-types/consultant.yaml',
      'config/skills/work-stream-driven-development/SKILL.md',
      'config/skills/setup-workflows/SKILL.md',
    ]) {
      const text = (await readRepoFile(path)).replace(/\s+/g, ' ')
      expect(text).toContain('Preserve the full squad workflow source, including `set-completion` customizations')
      expect(text).toContain('explicit user or flow delivery choices override the default')
    }
    for (const preset of ['solo-coding', 'reviewed-coding', 'engineering', 'engineering-design-approval']) {
      const config = Bun.YAML.parse(await readRepoFile(`config/workflows/${preset}.yaml`)) as {
        definition: { completion: { mode: string } }
      }
      expect(config.definition.completion.mode).toBe('reviewed-merge')
    }
  })

  test('creation retains customized squad completion but does not override an explicit delivery choice', () => {
    const configured: WorkflowSource = {
      kind: 'preset',
      id: 'solo-coding',
      customizations: [{ op: 'set-completion', completion: { mode: 'auto-merge', followChanges: true } }],
    }
    expect(creationWorkflow(undefined, configured)).toEqual(configured)
    for (const mode of ['reviewed-merge', 'direct-merge', 'review-approval', 'deliverable'] as const) {
      const explicit: WorkflowSource = {
        kind: 'preset',
        id: 'solo-coding',
        customizations: [{ op: 'set-completion', completion: { mode, followChanges: true } }],
      }
      expect(creationWorkflow(explicit, configured)).toEqual(explicit)
    }
    expect(configured.customizations[0]).toEqual({
      op: 'set-completion',
      completion: { mode: 'auto-merge', followChanges: true },
    })
  })

  test('canonical lazy procedure and editor contract distinguish enabling from provider merge', async () => {
    const procedure = (await readRepoFile('config/skills/work-stream-driven-development/SKILL.md')).replace(/\s+/g, ' ')
    expect(procedure).toContain('`ficus pr merge <pr-number> --workstream <ws-id> --head <validated-head-sha>`')
    expect(procedure).toContain('never raw `gh pr merge`')
    expect(procedure).toContain('Do not wait for external GitHub CI or PR approval before enabling')
    expect(procedure).toContain('autoMergeRequest can be null after an immediate merge')
    expect(procedure).toContain('generated delivery instructions remain authoritative')
    expect(procedure).toContain('By default, do not use `--admin`')
    expect(procedure).toContain('explicit, direct human instruction in trusted chat')
    expect(procedure).toContain('The instruction must explicitly authorize the bypass')
    expect(procedure).toContain('a general request to merge, release, or run a workflow is insufficient')
    expect(procedure).toContain('"admin merge when CI passes" still requires CI to pass')
    expect(procedure).toContain('never describe bypassed checks as passed')
    const editor = await readRepoFile('apps/core/src/services/assistant-editors/index.ts')
    expect(editor).not.toContain('auto-merge enables auto-merge after checks')
    expect(editor).toContain(
      'after required internal workflow validation/review and explicit current allowAutoMerge=true'
    )
    expect(editor).toContain('external CI/PR approval gates may remain pending until the provider merges')
  })
})

describe('task evidence closeout guidance', () => {
  test('all coding roles receive the same artifact ownership and pre-approval checks', async () => {
    const shared = (await readRepoFile('config/agent-types/shared/squad-rules.md')).replace(/\s+/g, ' ')
    for (const role of ['architect', 'engineer', 'reviewer', 'manager']) {
      const config = Bun.YAML.parse(await readRepoFile(`config/agent-types/${role}.yaml`)) as {
        includes: string[]
        systemPrompt: string
      }
      expect(config.includes).toContain('squad-rules')
      expect(config.systemPrompt).not.toMatch(
        /do (?:NOT|not) commit (?:them|plans and decision docs) to (?:the target repo|repos)/
      )
    }
    expect(shared).toContain('outside the target repository and its worktrees')
    expect(shared).toContain('explicit requirement to commit all task-created files takes precedence')
    expect(shared).toContain('git status --short --untracked-files=all')
    expect(shared).toContain('Before implementation handoff, review approval, or delivery')
    expect(shared).toContain('Do not delete, stage, or rewrite unrelated user or teammate files')
    expect(shared).toContain('Do not move or ignore required files merely to make status look clean')
    expect(shared).toContain('Never commit secrets or private operational details')
  })

  test('planning skills and roles defer artifact placement to the task instead of conflicting defaults', async () => {
    const architect = await readRepoFile('config/agent-types/architect.yaml')
    const engineer = await readRepoFile('config/agent-types/engineer.yaml')
    for (const role of [architect, engineer]) {
      expect(role).toContain('Task artifacts and repository closeout')
      expect(role).not.toContain('Keep plans and decision docs in the workspace — do not commit them to repos')
    }
    for (const skill of ['writing-plans', 'brainstorming']) {
      const guidance = (await readRepoFile(`config/skills/${skill}/SKILL.md`)).replace(/\s+/g, ' ')
      expect(guidance).toContain('outside the target repository and its worktrees')
      expect(guidance).toContain('user or repository instructions')
      expect(guidance).toContain('Task artifacts and repository closeout')
      expect(guidance).not.toContain('Commit the design document to git')
    }
  })

  test('documentation closeout preserves review gates and does not require a new design', async () => {
    const shared = (await readRepoFile('config/agent-types/shared/squad-rules.md')).replace(/\s+/g, ' ')
    const reviewer = (await readRepoFile('config/agent-types/reviewer.yaml')).replace(/\s+/g, ' ')
    expect(reviewer).toContain('Task artifacts and repository closeout')
    expect(shared).toContain(
      'When committed delivery is required, do not approve while required task files remain uncommitted'
    )
    expect(shared).toContain('without inventing a commit requirement')
    expect(shared).toContain('documentation-only closeout')
    expect(shared).toContain('preserve prior code-review evidence')
    expect(shared).toContain('still verify the changed documentation and final repository state')
    expect(shared).toContain('Reopening a done stream starts a new pass at the flow entry')
    expect(shared).toContain('never skip a declared review gate')
  })
})
