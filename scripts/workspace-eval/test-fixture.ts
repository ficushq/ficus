export const owner = 'a'.repeat(43)
export const operator = 'b'.repeat(43)
export const fakeKey = 'sk-ant-fake-not-a-real-credential-1982'
export const origin = 'https://eval.example.test'
const tools = [
  { name: 'deliver', description: 'Synthetic reply tool', input_schema: { type: 'object', properties: {} } },
]
export const fixture = {
  version: 1,
  id: 'routing-demo',
  baseline: '1'.repeat(40),
  candidate: '2'.repeat(40),
  candidateRef: 'refs/remotes/origin/work/routing-demo',
  harness: '2'.repeat(40),
  tiers: ['standard'],
  repeats: 1,
  budget: { requests: 4, outputTokensPerRequest: 1024, deadlineMs: 1000 },
  cases: [
    {
      id: 'report-route',
      must: true,
      maxTurns: 2,
      variants: {
        baseline: { system: 'Baseline exact prompt', user: 'Synthetic request', tools },
        candidate: { system: 'Candidate exact prompt', user: 'Synthetic request', tools },
      },
      fixtures: [{ id: 'deliver-to-origin', tool: 'deliver', input: { target: 'fixture-origin' }, reply: 'received' }],
      expected: ['deliver-to-origin'],
    },
  ],
}
