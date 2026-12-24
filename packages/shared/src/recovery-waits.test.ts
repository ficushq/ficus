import { describe, expect, test } from 'bun:test'
import { manualInputRequestSchema as requestInputWorkStreamSchema } from './recovery-waits'

const provide = {
  schemaVersion: 1,
  kind: 'provide',
  purpose: 'task-input',
  input: { type: 'config-value', key: 'RELEASE_CHANNEL', declaredIn: 'config/task-inputs.schema.json' },
  use: 'Select the deployment target',
}

describe('structured input requests', () => {
  test('accepts exact named task input without manufacturing failed attempts', () => {
    expect(requestInputWorkStreamSchema.safeParse(provide).success).toBe(true)
  })
  test('accepts a recovery reference, never caller-authored attempt counts or summaries', () => {
    const request = {
      schemaVersion: 1,
      kind: 'continue',
      recoveryId: '19e26b08-a5c1-4819-9f1d-796e27aba7ce',
      expectedRecoveryVersion: 2,
    }
    expect(requestInputWorkStreamSchema.safeParse(request).success).toBe(true)
    expect(requestInputWorkStreamSchema.safeParse({ ...request, attemptCount: 3 }).success).toBe(false)
    expect(requestInputWorkStreamSchema.safeParse({ ...request, message: 'please continue' }).success).toBe(false)
  })
  test('rejects the free-text forensic request', () => {
    expect(requestInputWorkStreamSchema.safeParse({ message: 'Send host logs' }).success).toBe(false)
  })
  test.each([
    'host logs',
    'journal output',
    'journalctl output',
    'invocation registry records',
    'host state',
    'run sudo ps aux',
    'execute this command',
    'please run npm test',
  ])('rejects a typed provide disguised as %s', (name) => {
    expect(requestInputWorkStreamSchema.safeParse({ ...provide, input: { type: 'file', path: name } }).success).toBe(
      false
    )
  })
  test('rejects forbidden asks in use, decision subject, option labels and consequences too', () => {
    expect(requestInputWorkStreamSchema.safeParse({ ...provide, use: 'Please supply logs' }).success).toBe(false)
    const decide = {
      schemaVersion: 1,
      kind: 'decide',
      purpose: 'task-decision',
      subject: 'Choose a layout',
      options: [
        { id: 'a', label: 'Compact' },
        { id: 'b', label: 'Spacious' },
      ],
    }
    expect(requestInputWorkStreamSchema.safeParse(decide).success).toBe(true)
    expect(requestInputWorkStreamSchema.safeParse({ ...decide, subject: 'Collect host state' }).success).toBe(false)
    expect(
      requestInputWorkStreamSchema.safeParse({
        ...decide,
        options: [
          { id: 'a', label: 'Send logs' },
          { id: 'b', label: 'Stop' },
        ],
      }).success
    ).toBe(false)
    expect(
      requestInputWorkStreamSchema.safeParse({
        ...decide,
        options: [
          { id: 'a', label: 'Continue', consequence: 'You run journalctl' },
          { id: 'b', label: 'Stop' },
        ],
      }).success
    ).toBe(false)
  })
  test('requires at least two unique decision options and disallows unknown provide categories', () => {
    expect(
      requestInputWorkStreamSchema.safeParse({ ...provide, input: { type: 'value', name: 'anything' } }).success
    ).toBe(false)
    expect(
      requestInputWorkStreamSchema.safeParse({
        schemaVersion: 1,
        kind: 'decide',
        purpose: 'task-decision',
        subject: 'Choice',
        options: [
          { id: 'same', label: 'A' },
          { id: 'same', label: 'B' },
        ],
      }).success
    ).toBe(false)
  })
})

test('credentials remain on protected input surfaces, not named plaintext provide responses', () => {
  for (const name of ['OPENAI_API_KEY', 'access token', 'password', 'private key', 'integration credentials']) {
    expect(
      requestInputWorkStreamSchema.safeParse({
        ...provide,
        input: { type: 'config-value', key: name, declaredIn: 'config/task-inputs.schema.json' },
      }).success
    ).toBe(false)
  }
  expect(
    requestInputWorkStreamSchema.safeParse({
      ...provide,
      input: { type: 'config-value', key: 'TOKEN_BUDGET', declaredIn: 'config/task-inputs.schema.json' },
    }).success
  ).toBe(true)
})

test('genuine product/configuration questions are not confused with forensic or human-run requests', async () => {
  const { assertHumanAnswerableRequest } = await import('./recovery-waits')
  expect(
    requestInputWorkStreamSchema.safeParse({
      ...provide,
      input: { type: 'config-value', key: 'PACKAGE_REGISTRY_URL', declaredIn: 'config/task-inputs.schema.json' },
    }).success
  ).toBe(true)
  for (const question of [
    'Which log in layout should I use?',
    'Which log format should the product display?',
    'Which CI run should the dashboard link to?',
    'May I run the approved release step?',
  ])
    expect(() => assertHumanAnswerableRequest([question])).not.toThrow()
  for (const request of [
    'invocation_registry_records',
    'host_state',
    'Could you execute the check on the host?',
    'Please run npm test',
    'Run the command',
    '  Run npm test',
    'Continue, then execute this command',
  ])
    expect(() => assertHumanAnswerableRequest([request])).toThrow('not valid')
})

test('a product-choice label or generic input name cannot disguise a plaintext credential request', () => {
  expect(
    requestInputWorkStreamSchema.safeParse({ ...provide, input: { type: 'product-choice', name: 'access token' } })
      .success
  ).toBe(false)
  expect(requestInputWorkStreamSchema.safeParse({ ...provide, use: 'Pa\u200bste your API key' }).success).toBe(false)
  expect(
    requestInputWorkStreamSchema.safeParse({ ...provide, input: { type: 'config-value', name: 'pa\u200bssword' } })
      .success
  ).toBe(false)
})

test.each([
  'Please share the logfile from the box',
  'Share the stderr and dmesg output',
  'Paste the output of docker ps from the server',
  'You SSH in and check',
  'Please upload the syslog files',
  'I will SSH into the authorized project environment and check',
])('rejects the reviewed forensic paraphrase: %s', async (text) => {
  const { isForbiddenEvidenceRequest } = await import('./recovery-waits')
  expect(isForbiddenEvidenceRequest(text)).toBe(true)
})

test.each([
  'Which container registry should we push to?',
  'Should the app show an audit log page?',
  'Run the migration now, or wait for review?',
])('allows genuine product questions and agent-proposed actions: %s', async (text) => {
  const { isForbiddenEvidenceRequest } = await import('./recovery-waits')
  expect(isForbiddenEvidenceRequest(text)).toBe(false)
})

test('provide requires a workspace-relative task path or a key with a declaration; choices use decide', () => {
  for (const path of [
    '/var/log/messages',
    '../host-state.json',
    'a/../../state',
    'C:\\logs',
    'https://host/file',
    'a//b',
    'executor stderr dump',
    '.ficus/state.json',
  ])
    expect(requestInputWorkStreamSchema.safeParse({ ...provide, input: { type: 'file', path } }).success).toBe(false)
  expect(
    requestInputWorkStreamSchema.safeParse({ ...provide, input: { type: 'file', path: 'assets/logo.svg' } }).success
  ).toBe(true)
  expect(
    requestInputWorkStreamSchema.safeParse({ ...provide, input: { type: 'config-value', key: 'PUBLIC_BASE_URL' } })
      .success
  ).toBe(false)
  expect(
    requestInputWorkStreamSchema.safeParse({ ...provide, input: { type: 'product-choice', name: 'Layout' } }).success
  ).toBe(false)
  expect(
    requestInputWorkStreamSchema.safeParse({
      schemaVersion: 1,
      kind: 'decide',
      purpose: 'task-decision',
      subject: 'Choose the migration timing',
      options: [
        { id: 'run', label: 'Run the migration' },
        { id: 'wait', label: 'Wait for review' },
      ],
    }).success
  ).toBe(true)
  expect(
    requestInputWorkStreamSchema.safeParse({
      schemaVersion: 1,
      kind: 'decide',
      purpose: 'task-decision',
      subject: 'Choose a path',
      options: [
        { id: 'host', label: 'You SSH in and check' },
        { id: 'stop', label: 'Stop' },
      ],
    }).success
  ).toBe(false)
})

test('product logging questions remain legitimate while explicit human execution requests do not', async () => {
  const { isForbiddenEvidenceRequest } = await import('./recovery-waits')
  expect(isForbiddenEvidenceRequest('Which logs should the app collect?')).toBe(false)
  expect(isForbiddenEvidenceRequest('You can run npm test and share the results')).toBe(true)
})

test('platform configuration uses only the server-declared work-stream keys', () => {
  for (const key of ['git.worktree', 'git.branch', 'git.baseBranch'])
    expect(
      requestInputWorkStreamSchema.safeParse({
        ...provide,
        input: { type: 'config-value', key, declaredIn: 'ficus:work-stream' },
      }).success
    ).toBe(true)
  expect(
    requestInputWorkStreamSchema.safeParse({
      ...provide,
      input: { type: 'config-value', key: 'HOST_STATE', declaredIn: 'ficus:work-stream' },
    }).success
  ).toBe(false)
  expect(
    requestInputWorkStreamSchema.safeParse({
      ...provide,
      input: { type: 'config-value', key: 'invented', declaredIn: 'ficus:work-stream' },
    }).success
  ).toBe(false)
})

test('host actions are forbidden in decision subjects and options regardless of addressee', () => {
  const decision = {
    schemaVersion: 1,
    kind: 'decide',
    purpose: 'task-decision',
    subject: 'Choose the next task step',
    options: [
      { id: 'go', label: 'Run the workspace tests' },
      { id: 'stop', label: 'Stop' },
    ],
  }
  for (const text of [
    'Run journalctl -u ficus on the host',
    'SSH into the box and check',
    'I will run systemctl status ficus',
    'Run docker inspect on the server',
    'Use kubectl against the production server',
    'Read the host logs',
    'I can read logs on the host',
    'journalctl -u ficus',
    'Check systemctl status ficus',
    'Inspect journalctl -u ficus',
    'ssh admin@server',
  ]) {
    expect(requestInputWorkStreamSchema.safeParse({ ...decision, subject: text }).success).toBe(false)
    expect(
      requestInputWorkStreamSchema.safeParse({
        ...decision,
        options: [
          { id: 'go', label: text },
          { id: 'stop', label: 'Stop' },
        ],
      }).success
    ).toBe(false)
  }
  for (const label of [
    'Run npm test in my workspace',
    'I will inspect the project files',
    'Run docker compose build in the workspace',
    'Build the Docker image for the app server in my workspace',
    'Which logs should the app server collect?',
    'Run the migration',
  ])
    expect(
      requestInputWorkStreamSchema.safeParse({
        ...decision,
        options: [
          { id: 'go', label },
          { id: 'stop', label: 'Stop' },
        ],
      }).success
    ).toBe(true)
})

describe('approval for an action the agent will perform itself', () => {
  // The real rejected context from an agent operating a user's Xion indexer node.
  const xionContext =
    '1. Restart it once (recommended, about the same as the restart you already accepted): run `systemctl restart xion` once. ' +
    'The graceful stop closes the FIFO, so PM2 restarts the tracer automatically (on the same bcc56f8 build), and the node ' +
    "reopens the FIFO when it starts. I'll verify replay of 19,635,624, catch-up, export continuity and queues, and stop it " +
    'gracefully again if it panics during catch-up.'

  test.each([
    xionContext,
    'May I gracefully restart xion.service once to recover it?',
    "I'll run systemctl restart xion once, as you approved yesterday.",
    'May I run `sudo systemctl --user reload indexer`?',
    'Should I stop the node with systemctl stop xion before the upgrade you scheduled?',
  ])('accepts: %s', async (text) => {
    const { isForbiddenEvidenceRequest } = await import('./recovery-waits')
    expect(isForbiddenEvidenceRequest(text)).toBe(false)
  })

  test.each([
    'Please run systemctl restart xion',
    'Can you run systemctl status xion and paste the output?',
    'SSH into the box and check the logs',
    'Run systemctl restart xion',
    'systemctl restart xion',
    'Could you restart xion with systemctl restart xion?',
    "I'll wait while you run systemctl restart xion",
    'I will run systemctl status xion',
    "I'll run systemctl --no-pager status xion and decide",
    'May I run systemctl?',
    'I will run `journalctl -u xion` and summarise it',
    'May I run systemctl restart xion? Please paste your journal output afterwards.',
    'Should I wait for you to send the host logs?',
    "I'll restart xion once you have the server logs ready",
    "I'll send you the host state before restarting",
  ])('still rejects: %s', async (text) => {
    const { isForbiddenEvidenceRequest } = await import('./recovery-waits')
    expect(isForbiddenEvidenceRequest(text)).toBe(true)
  })

  test("a typed decide option may propose a lifecycle action only as the agent's own action", () => {
    const decision = (label: string) => ({
      schemaVersion: 1,
      kind: 'decide',
      purpose: 'task-decision',
      subject: 'Recover the indexer node',
      options: [
        { id: 'go', label },
        { id: 'stop', label: 'Leave it stopped' },
      ],
    })
    expect(requestInputWorkStreamSchema.safeParse(decision("I'll run systemctl restart xion once")).success).toBe(true)
    expect(requestInputWorkStreamSchema.safeParse(decision('Run systemctl restart xion')).success).toBe(false)
    expect(requestInputWorkStreamSchema.safeParse(decision('You run systemctl restart xion')).success).toBe(false)
  })
})

describe('located refusals', () => {
  test('names the offending field and suggests a rephrasing, keeping the stable refusal prefix', async () => {
    const { assertHumanAnswerableRequest, FORENSIC_ASK_REFUSAL, HumanRequestRefusalError } =
      await import('./recovery-waits')
    let caught: unknown
    try {
      assertHumanAnswerableRequest([
        { text: 'May I restart xion.service once?', location: "the text of question 'restart'" },
        { text: 'Can you run systemctl status xion?', location: "the context of question 'restart'" },
      ])
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HumanRequestRefusalError)
    const error = caught as InstanceType<typeof HumanRequestRefusalError>
    expect(error.reason).toBe('forensic')
    expect(error.location).toBe("the context of question 'restart'")
    expect(error.message.startsWith(FORENSIC_ASK_REFUSAL)).toBe(true)
    expect(error.message).toContain("Rejected text: the context of question 'restart'.")
    expect(error.message).toContain('describe that action in plain words')
  })

  test('plain string callers keep the refusal text and hint without a location', async () => {
    const { assertHumanAnswerableRequest, FORENSIC_ASK_REFUSAL, CREDENTIAL_INPUT_REFUSAL } =
      await import('./recovery-waits')
    expect(() => assertHumanAnswerableRequest(['Send host logs'])).toThrow(FORENSIC_ASK_REFUSAL)
    expect(() => assertHumanAnswerableRequest(['Send host logs'])).not.toThrow('Rejected text')
    expect(() => assertHumanAnswerableRequest(['Paste your API key'])).toThrow(CREDENTIAL_INPUT_REFUSAL)
  })

  test('proposed-action fields are checked like typed decide option labels', async () => {
    const { assertHumanAnswerableRequest } = await import('./recovery-waits')
    expect(() =>
      assertHumanAnswerableRequest([{ text: 'Run the workspace tests', proposedAction: true }])
    ).not.toThrow()
    expect(() => assertHumanAnswerableRequest([{ text: 'Run the workspace tests' }])).toThrow('not valid')
    expect(() => assertHumanAnswerableRequest([{ text: 'You SSH in and check', proposedAction: true }])).toThrow(
      'not valid'
    )
  })
})

describe('ask_human question checks', () => {
  const xionQuestion = {
    id: 'restart',
    question: 'May I gracefully restart xion.service once to recover it?',
    context:
      '1. Restart it once (recommended, about the same as the restart you already accepted): run `systemctl restart xion` once. ' +
      'The graceful stop closes the FIFO, so PM2 restarts the tracer automatically (on the same bcc56f8 build), and the node ' +
      "reopens the FIFO when it starts. I'll verify replay of 19,635,624, catch-up, export continuity and queues, and stop it " +
      'gracefully again if it panics during catch-up.',
    options: [
      { value: 'restart', label: 'Restart it once (recommended)' },
      { value: 'leave', label: 'Leave it stopped' },
    ],
  }

  test('accepts the Xion restart approval request', async () => {
    const { assertHumanAnswerableQuestions } = await import('./recovery-waits')
    expect(() => assertHumanAnswerableQuestions([xionQuestion])).not.toThrow()
  })

  test.each([
    ['question', { question: 'Please run systemctl restart xion' }, "the text of question 'restart'"],
    [
      'context',
      { context: 'Can you run systemctl status xion and paste the output?' },
      "the context of question 'restart'",
    ],
    [
      'option',
      { options: [{ value: 'ssh', label: 'SSH into the box and check the logs' }] },
      "option 'ssh' of question 'restart'",
    ],
  ])('rejects a human-directed %s and names it', async (_field, change, location) => {
    const { assertHumanAnswerableQuestions } = await import('./recovery-waits')
    expect(() =>
      assertHumanAnswerableQuestions([
        { id: 'other', question: 'Proceed?' },
        { ...xionQuestion, ...change },
      ])
    ).toThrow(`Rejected text: ${location}.`)
  })
})

describe('command words used as topics', () => {
  const accepted = [
    // The refused fleet upgrade question and its rephrasing.
    'Start the fleet upgrade now, or wait for your hybrid SSH PRs?',
    'May I start the fleet upgrade now, without your hybrid SSH PRs?',
    'Should I use your existing SSH key type or the hybrid one?',
    'Do you want SSH support in the first release?',
    'Which SSH key type should your new hosts use?',
    'Do you want SSH in the first release?',
    'Do you prefer SSH or HTTPS for git remotes?',
    'Should your remotes move from SSH to HTTPS?',
    'Should we use SSH keys or deploy tokens?',
    'SSH keys',
    'Use SSH for your git remotes',
    'Merge your SSH PRs first',
    'Over SSH or HTTPS, which should your remotes use?',
    'On your SSH PRs, should I start with the key format?',
    'What should your SSH banner say?',
    'Can you review the hybrid SSH PRs before the upgrade?',
    'Please choose the SSH key type for your new hosts.',
    'Which sudo rules should your new hosts get?',
    'Does your team need sudo?',
    'Should your CLI ship a systemctl wrapper or a plain script?',
    'Do you want the journalctl viewer in the first release?',
    'You approved the SSH work yesterday. Should it ship with the upgrade?',
    'Should users log in with SSH or a password?',
    'Do you want your team to log in with SSH keys or passwords?',
    'Merge your SSH PRs, then start the upgrade',
    // "your" alone does not direct the person to act.
    'May I merge your SSH PRs, then restart the server?',
    'May I run systemctl restart xion on your node once?',
    'Should I share the release logs with your team?',
    // The same false positive in the other word lists.
    'Should your app collect logs?',
    'Should we collect logs for 30 days?',
    'Do you want a system status page?',
    'Should I add a system status page to your dashboard?',
    'Should the dashboard read the server logs?',
    'Do you run Postgres or MySQL in production?',
    'Should your scheduler queue and run jobs in parallel?',
    'Should I deploy your app with Docker on the production server?',
  ]
  const refused = [
    'Can you ssh into the box and send me the logs?',
    'Please run sudo systemctl status ficus',
    'Please ssh prod-1 and check the disk',
    'SSH to your box and look at the disk',
    'You should sudo reboot your box',
    'Can you use your SSH key to log in and check the disk?',
    'Use your SSH key to log in to the box and check the disk.',
    'Please check the disk over ssh',
    'Over SSH, check the disk on your box',
    'Via SSH, look at the disk on your server',
    'Is your systemctl showing ficus as active?',
    'Can you hop on the box with ssh?',
    'Can you confirm the SSH version on your box?',
    'What does your journalctl say?',
    'Share your ssh config',
    'Send me your logs',
    'Please send a screenshot of the system status page',
    'Should your dashboard show me the host logs?',
    'Please restart docker on the server',
    // Questions about live state are evidence requests, unlike questions about what to build.
    'Which docker containers are running on your server?',
    'Which containers does docker show on your server?',
    'Is docker healthy on the production server?',
    'Does your app show errors in the server logs?',
    'Which errors does your app print in the system logs?',
    'What does your dashboard show for server status?',
    // An instruction that follows another clause.
    'Do you want SSH support? If so, log in to the box and enable it.',
    'Which SSH key type should your hosts use? To find out, log in to the box and look.',
    'With your SSH key, log in to the box.',
    'You have SSH access, so log in and check the disk.',
    'Your SSH keys are on the box: log in and restart ficus.',
    'Before I continue, log in with your SSH key.',
    'After the SSH PRs merge, log in to your box and restart ficus.',
    'Grab your SSH keys and log in to the box',
    'Do you want SSH support? If yes, restart sshd on your box.',
    'Do you want SSH support? If so, check the version on your box.',
    'You have sudo rights, so reboot the box',
    'May I start the upgrade without your SSH PRs? Once it is done, log in to the box and look.',
    // A legitimate question that also tells the person to run something.
    'Do you want SSH support? If so, ssh into the box and check the version.',
    'Which SSH key type should your hosts use? Run sudo sshd -T on your box.',
    'Which SSH key type should your hosts use? Please run ssh-keygen and paste the output.',
    'Should I wait for your SSH PRs, or can you check the disk over ssh?',
    'Merge your SSH PRs, then ssh into the host',
    'SSH keys are ready on your box. Log in and check the disk.',
    'May I start the upgrade without your SSH PRs? You can use sudo to restart it.',
    'May I start the upgrade now? Paste the logs from your server.',
    'Should your app collect logs? Send me the logs.',
    'Do you want a system status page? Please send the system status.',
    'Do you run Postgres? Please run psql and paste the output.',
  ]
  const questionFields = (text: string) => [
    { id: 'q', question: text },
    { id: 'q', question: 'Proceed?', context: text },
    { id: 'q', question: 'Proceed?', options: [{ value: 'a', label: text }] },
    { id: 'q', question: 'Proceed?', options: [{ value: 'a', recommended: true, reason: text }] },
  ]
  const decide = (subject: string, label: string, consequence: string) => ({
    schemaVersion: 1,
    kind: 'decide',
    purpose: 'task-decision',
    subject,
    options: [
      { id: 'a', label, consequence },
      { id: 'b', label: 'Stop' },
    ],
  })
  const decisions = (text: string) => [
    decide(text, 'Go', 'Ships today'),
    decide('Next step', text, 'Ships today'),
    decide('Next step', 'Go', text),
  ]

  test.each(accepted)('accepts in every field: %s', async (text) => {
    const { assertHumanAnswerableQuestions } = await import('./recovery-waits')
    for (const question of questionFields(text)) expect(() => assertHumanAnswerableQuestions([question])).not.toThrow()
    for (const request of decisions(text)) expect(requestInputWorkStreamSchema.safeParse(request).success).toBe(true)
  })

  test.each(refused)('refuses in every field: %s', async (text) => {
    const { assertHumanAnswerableQuestions } = await import('./recovery-waits')
    for (const question of questionFields(text))
      expect(() => assertHumanAnswerableQuestions([question])).toThrow('Matched words: "')
    for (const request of decisions(text)) expect(requestInputWorkStreamSchema.safeParse(request).success).toBe(false)
  })

  test('an agent proposal does not cover a later instruction to run something on "your" box', async () => {
    const { isForbiddenEvidenceRequest } = await import('./recovery-waits')
    const proposal = 'May I start the upgrade without your SSH PRs?'
    expect(isForbiddenEvidenceRequest(proposal)).toBe(false)
    expect(isForbiddenEvidenceRequest(`${proposal} Run npm test on your box first.`)).toBe(true)
  })

  test('a refusal quotes the matched words next to the field and keeps its leading text', async () => {
    const { assertHumanAnswerableQuestions, FORENSIC_ASK_REFUSAL } = await import('./recovery-waits')
    const text = 'Do you want SSH keys? Please run sudo systemctl status ficus'
    expect(() => assertHumanAnswerableQuestions([{ id: 'q', question: 'Proceed?', context: text }])).toThrow(
      `${FORENSIC_ASK_REFUSAL} Rejected text: the context of question 'q'. Matched words: "run sudo systemctl".`
    )
    const parsed = requestInputWorkStreamSchema.safeParse(decide(text, 'Go', 'Ships today'))
    expect(parsed.error?.issues[0]).toMatchObject({
      path: ['subject'],
      message: `${FORENSIC_ASK_REFUSAL} Matched words: "run sudo systemctl".`,
    })
  })

  test('long matches are shortened', async () => {
    const { assertHumanAnswerableRequest } = await import('./recovery-waits')
    const filler = 'very '.repeat(60)
    expect(() => assertHumanAnswerableRequest([`Check the ${filler}full server logs`])).toThrow(
      /Matched words: "check the very [^"]{100,110}…"\./
    )
  })
})

describe('checking long repeated text', () => {
  // Each text repeats words that start a pattern whose ending never comes. Reading it once
  // takes well under a second; rescanning it from every repeat takes far longer than the bound.
  const LENGTH = 400_000
  const BOUND_MS = 5_000
  const long = (before: string, repeated: string, after: string) =>
    before + repeated.repeat(Math.ceil(LENGTH / repeated.length)) + after

  test.each([
    ['host logs, repeated verbs and logs', '', 'view logs ', 'z'],
    ['host logs, repeated verbs', '', 'view ', 'z'],
    ['logs on a host, repeated logs', 'view ', 'logs ', 'z'],
    ['design question with a second sentence', 'which ', 'should ', '. z'],
    ['sentence starts after line breaks', 'your ', '-\n', 'z'],
    ['filler words on lines of their own', 'x ', 'then\n', 'z'],
    ['bare commands after line breaks', 'z ', '-\n', 'z'],
    ['instructions after a clause', '', ', check ', 'z'],
  ])(
    '%s',
    async (_pattern, before, repeated, after) => {
      const { isForbiddenEvidenceRequest } = await import('./recovery-waits')
      const text = long(before, repeated, after)
      const started = performance.now()
      isForbiddenEvidenceRequest(text)
      expect(performance.now() - started).toBeLessThan(BOUND_MS)
    },
    600_000
  )

  // The regex engine gives up on a pattern that takes too many steps and reports no match, so
  // rescanning "please just", "then" on its own line or "systemctl -" also let the request after it through.
  test.each([
    ['view ', 'Send me the host logs'],
    ['view logs ', 'on the server'],
    ['view the page. ', 'Check the server logs'],
    ['please just ', 'choose ssh keys. You log in to the box'],
    ['then\n', 'choose ssh keys. You log in to the box'],
    ['please\n', 'choose ssh keys. You log in to the box'],
    ['systemctl -', 'a foo. Look: systemctl -q status'],
    ['systemctl -', 'a foo. Look: systemctl -q stop'],
    ['Ready, check it. ', 'If you want ssh keys, restart sshd on your box.'],
    ['-\n', 'run npm test'],
  ])('still refuses a request that follows a long run of %j: %s', async (repeated, request) => {
    const { isForbiddenEvidenceRequest } = await import('./recovery-waits')
    expect(isForbiddenEvidenceRequest(long('x ', repeated, request))).toBe(true)
  })
})

describe('a failed start does not hide a later request', () => {
  test.each([
    ['View the page. Check the server logs.', 'check the server logs'],
    ['View the logs. Read the logs on the host.', 'read the logs on the host'],
    ['Tail logs and view logs from the old host', 'tail logs and view logs from the old host'],
    ['Look: systemctl -a -x/systemctl foo, systemctl -q status', 'systemctl -q status'],
    ['Look: systemctl -a -x/journalctl -u ficus', 'journalctl -u'],
    ['Look: systemctl -a show, journalctl -u ficus', 'systemctl -a show'],
  ])('%s', async (text, matched) => {
    const { forbiddenEvidenceMatch } = await import('./recovery-waits')
    expect(forbiddenEvidenceMatch(text)).toBe(matched)
  })

  test.each(['Which keys, check them; get on box', 'Do you want keys, go and please please log in'])(
    '%s',
    async (text) => {
      const { isForbiddenEvidenceRequest } = await import('./recovery-waits')
      expect(isForbiddenEvidenceRequest(`${text} with your ssh keys`)).toBe(true)
    }
  )
})
