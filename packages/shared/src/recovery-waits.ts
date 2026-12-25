import { z } from 'zod'
import type { QuestionItem } from './types'

export const RECOVERY_ATTEMPT_BUDGET = 3
export const RECOVERY_MANAGER_CYCLES = 1

export type RecoveryAction = 'continue' | 'stop' | 'forward'

/** A recovery hold that stops work in a stream now, as the flow output reports it. */
export interface WorkflowRecoveryHold {
  recoveryId: string
  /** The `expectedVersion` a decision needs. */
  version: number
  /** The held agent. */
  agentId: string
  /** The wait to decide; null until the agent's next call or run is refused. */
  waitId: string | null
  flowAttemptId: number | null
  /** The wait holds every participant, not one attempt. */
  wholeStream: boolean
  decidedBy: 'manager' | 'owner'
  actions: RecoveryAction[]
  message: string
}
/** Existing server-owned work-stream settings; never arbitrary platform evidence. */
export const WORK_STREAM_CONFIG_DECLARATION = 'ficus:work-stream' as const
export const WORK_STREAM_CONFIG_INPUT_KEYS: readonly string[] = ['git.worktree', 'git.branch', 'git.baseBranch']
export const FORENSIC_ASK_REFUSAL =
  'Ask only for a task file, configuration value or product choice; logs, journal output, registry/host state and human-run commands are not valid input requests.'
/** Appended to a located forensic refusal so the asking agent can rephrase. */
export const FORENSIC_ASK_HINT =
  'To ask approval for an action you will perform yourself, describe that action in plain words (for example "May I restart the service once?") instead of asking the person to run a command, and do not ask for logs, status output or host state.'

export const CREDENTIAL_INPUT_REFUSAL =
  'Use the protected credential or integration input surface, not a plaintext task response.'
function isCredentialInputName(text: string): boolean {
  const normalized = text
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .toLowerCase()
    .replace(/[_-]/g, ' ')
  return /\b(?:passwords?|credentials?|secrets?|api keys?|private keys?|tokens?(?!\s+(?:budget|limit|count|size)))\b/.test(
    normalized
  )
}

function isPlaintextCredentialRequest(text: string): boolean {
  const request = text.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '')
  return /\b(?:paste|send|provide|enter|share|upload)\b/i.test(request) && isCredentialInputName(request)
}

/** Lowercased text with compatibility forms and whitespace runs folded and zero-width characters removed. */
function foldedText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .toLowerCase()
    .replace(/\s+/g, (space) => (space.includes('\n') ? '\n' : ' '))
    .trim()
}

function normalizedWording(text: string): string {
  return foldedText(text).replace(/[_-]+/g, ' ').trim()
}

// These checks run synchronously on agent text of any length, so each pattern must read a
// text about once. A pattern that starts at many places and then scans ahead for its ending
// is written as a global pattern instead: where the ending is missing, it takes the text
// that later starts would only scan again and leaves its group unset. See {@link matchIn}.

/** The first match. A global pattern matches only where its group took part. */
function matchIn(text: string, pattern: RegExp): RegExpExecArray | undefined {
  if (!pattern.global) return pattern.exec(text) ?? undefined
  for (const match of text.matchAll(pattern)) if (match[1] !== undefined) return match
  return undefined
}

// Service lifecycle actions an agent may ask permission to perform itself. Read-only
// subcommands (status, show, is-active, list-units, ...) are host forensics instead.
const SYSTEMCTL_LIFECYCLE =
  '(?:start|stop|restart|reload|try-restart|reload-or-restart|try-reload-or-restart|enable|disable)'
const SYSTEMCTL_FLAGS = '(?:\\s+-\\S+)*'
const SYSTEMCTL_LIFECYCLE_COMMAND = new RegExp(`\\bsystemctl${SYSTEMCTL_FLAGS}(\\s+${SYSTEMCTL_LIFECYCLE}\\b)?`, 'g')
const SYSTEMCTL_STATE_COMMAND = new RegExp(
  `\\bsystemctl${SYSTEMCTL_FLAGS}(\\s+(?:status|show|cat|is-active|is-enabled|is-failed|list-[a-z-]+)\\b)?`,
  'g'
)
const JOURNALCTL_WITH_FLAGS = /\bjournalctl\s+-\S+\b/
/** Running systemctl for anything other than a lifecycle action (status, bare systemctl, ...). */
const SYSTEMCTL_NON_LIFECYCLE_RUN = new RegExp(
  `(?:\\b(?:run|execute|invoke|use)\\s+[\`'"]?(?:sudo\\s+)?|^[\`'"]?)systemctl\\b(?!${SYSTEMCTL_FLAGS}\\s+${SYSTEMCTL_LIFECYCLE}\\b)`
)

// ssh, sudo, systemctl and journalctl name both a command and a topic ("SSH keys",
// "a systemctl wrapper"). Each mention is read from the words around it, and topics are
// masked before the rules below run, so those rules only ever see commands.
const COMMAND_WORD = /\b(?:ssh|sudo|systemctl|journalctl)\b/g

const HOST_NOUN = '(?:box|host|server|machine|node|vm|prod|production|staging)'
const LOG_IN =
  '(?:log\\s?(?:in|on)(?:to)?|sign in|connect to|remote in|hop (?:in|on)(?:to)?|get (?:in|on)(?:to)?|ssh in(?:to)?)'
const HOST_ACTION = `(?:${LOG_IN}|check(?!\\s+(?:out|whether|if|with)\\b)|inspect|look|read|cat|grep|tail|view|see|verify|confirm (?:in|on|via|with)|tell me what|debug|query|test|restart|reboot|reload|start|stop|fetch|grab|collect|gather|get|find|run|execute|invoke|type|enter|issue|try|open|access|visit|become|tunnel|do (?:an? )?(?:ssh|sudo))`
/** Verbs that ask for a decision or ordinary task work rather than an action on a host. */
const DECISION =
  '(?:choose|pick|select|decide|approve|accept|reject|review|confirm(?!\\s+(?:in|on|via|with|by)\\b)|prefer|rank|answer|clarify|explain|describe|say|let me know|(?:tell|share|show)\\s+(?:me\\s+)?(?:which|whether|if|when|how|your (?:choice|preference))|like(?!\\s+to\\b)|rather|live with|merge|add|keep|wait|hold|postpone|schedule|rename)\\b'
const FILLER = '(?:(?:please|just|also|then|first|quickly|now|either|go|and)\\s+)*'
/** In a run of filler every "please" leads to the same words, so only the last one is read. */
const LAST_PLEASE = 'please(?!\\s+(?:(?:just|also|then|first|quickly|now|either|go|and)\\s+)*please\\s+[\\w`\'"])'
/** A line break stops at the next one, which starts a sentence itself. */
const SENTENCE_START =
  '(?:^|[.!?;]\\s*|\\n[^\\S\\n]*)(?:(?:[-*•]|\\d+[.)])\\s*)?(?:(?:then|also|first|next|now|just|go ahead and),?\\s+)?'
/** Asks a person to act. Only a decision verb makes it an ordinary question. */
const ASKS_TO_ACT =
  `(?:\\b(?:${LAST_PLEASE}|kindly|feel free to|go ahead and)|\\b(?:can|could|would|will) you|\\byou (?:be )?(?:able|willing) to|(?<!\\b(?:do|did|should)\\s)\\byou(?:'ll)?(?:\\s+(?:will|then|also|first|just))*\\s+(?:must|should|need to|have to)|\\bmind(?= \\w+ing)|\\bif you could|\\b(?:then|next),? you(?: can)?|\\byou to|\\bon you to|\\byour next step(?: is(?: to)?)?|\\b(?:someone|somebody|person|human|operator|admin)\\b[^.!?;\\n]{0,24}\\b(?:should|must|can|could|needs to|has to))` +
  `[\\s:,]+(?!${FILLER}${DECISION})(?=[\\w\`'"])`
/** Even a decision verb asks for host work when it points at one box: "confirm the SSH version on your box". */
const ASKED_ABOUT_HOST = new RegExp(
  `\\b(?:please|(?:can|could|would|will) you)\\b[^.!?;\\n]*\\b(?:on|in|into)\\s+(?:the|your|that|this)\\s+${HOST_NOUN}\\b`
)
/** Filler up to the end of its line; the next line starts a sentence of its own. */
const LINE_FILLER = '(?:(?:please|just|also|then|first|quickly|now|either|go|and)[^\\S\\n]+)*'
/** An imperative ("Check ...") or plain "you ..." statement, up to its verb. */
const TELLS = `(?:${SENTENCE_START}(?:(?:over|via|through|using|from|on)\\s[^,:.!?;\\n]{1,40}[,:]\\s*)?(?:you (?:can|could|may)\\s+)?|(?<!\\b(?:do|did)\\s)\\byou(?:'ll)?\\s+(?:(?:to|can|could|may|might|will|would)\\s+)*)${LINE_FILLER}`
const PERSON_ASKED = new RegExp(ASKS_TO_ACT)
const TOLD_TO_LOG_IN = new RegExp(`(?:${ASKS_TO_ACT}${FILLER}|${TELLS})${LOG_IN}\\b`)
const TOLD_TO_ACT = new RegExp(`${TELLS}${HOST_ACTION}\\b`)
const TOLD_TO_USE = new RegExp(
  `${TELLS}use\\b[^.!?;\\n]*\\b(?:(?:to|and|then)\\s+${HOST_ACTION}|(?:on|against)\\s+(?:\\w+\\s+){0,3}${HOST_NOUN})\\b|${TELLS}use\\s+(?:sudo|systemctl|journalctl)\\b(?!\\s*(?:or|vs|,|/))`
)

const CLAUSE_START = `(?:[,:;.!?\\n]|\\s[-–]|—)\\s*(?:so\\s+)?${FILLER}`
/** An instruction after another clause: "If so, log in ...", "..., so reboot the box". */
const CLAUSE_LOG_IN = new RegExp(`(?:${CLAUSE_START}|\\b(?:and|so|then)\\s+)${LOG_IN}\\b`)
const CLAUSE_HOST_ACTION = new RegExp(
  `(${CLAUSE_START}${HOST_ACTION}\\b[^.!?;\\n]*?(?:\\b(?:the|your|that|this|my|on)\\s+(?:\\w+\\s+){0,2}${HOST_NOUN}|\\bsshd)\\b)|` +
    `${CLAUSE_START}${HOST_ACTION}\\b[^.!?;\\n]*`,
  'g'
)
/** The agent is the one acting, so a list of its own steps is not an instruction. */
const AGENT_ACTS =
  /\b(?:i will|i'll|i can|may i|can i|should i|we will|shall we|me to)\b(?!\s+(?:wait|hold|continue|proceed)\b)/

function instructsAfterClause(folded: string): boolean {
  return folded.split(/[.!?;]\s+|\n/).some((sentence, index) => {
    if (AGENT_ACTS.test(sentence)) return false
    const clauses = index ? `. ${sentence}` : sentence
    return CLAUSE_LOG_IN.test(clauses) || matchIn(clauses, CLAUSE_HOST_ACTION) !== undefined
  })
}

/** What precedes a command being run or handed over: "run `", "I will", "give me", "~/." */
const COMMAND_BEFORE =
  /(?:\b(?:run|execute|invoke|type|enter|try|send|share|paste|upload|check|inspect|query|review|(?:give|send|show) (?:me|us))\s+(?:(?:an?|the|your|quick)\s+)*[`'"]?|(?:\byou|\b(?:i|we|you|they|agent|team|user)(?:'ll|\s+(?:will|can|could|should|must|may|need to|have to)))\s+(?:(?:just|then|now|also|first)\s+)?[`'"]?|[/~]\.?)$/
/** Flags, targets, subcommands and output, which a topic does not have. */
const COMMAND_AFTER = new RegExp(
  `^(?:\\s+-\\S|\\s+\\S+@\\S|-(?:keygen|keyscan|copy-id|add)\\b|\\s+(?:into|onto)\\b|\\s+in\\s*(?:$|[^\\w\\s]|(?:and|to|then|with|via|from|there|yourself)\\b)|` +
    `\\s+to\\s+\\S+\\s+(?:and|then)\\s+${HOST_ACTION}\\b|\\s+to\\s+(?:(?:the|your|my|our|that|this|each)\\s+(?:[\\w.-]+\\s+){0,2})?(?:${HOST_NOUN}\\b|[a-z][\\w-]*[\\d.-]+\\w)|,?\\s+(?:and|then)\\s+${HOST_ACTION}\\b|\\s+to\\s+(?:restart|reboot|check|inspect|read)\\b|` +
    `\\s+(?:start|stop|restart|reload|enable|disable|status|show|cat|edit|is-\\w+|list-\\w+|daemon-\\w+)\\b|[\`'"]?(?:(?:\\s+[\\w.-]+){0,3}\\s+(?:output|results?)|\\s+(?:says?|shows?|reports?|prints?|returns?|saying|showing|reporting|printing))\\b)`
)
/** A noun the command word modifies ("SSH keys"), or grammar around a noun ("SSH or HTTPS"). */
const TOPIC_NOUN =
  /^[\s-]+(?:(?:host|public|private|deploy|login)[\s-]+)?(?:keys?|certificates?|certs?|prs?|pull requests?|branch(?:es)?|changes?|fix(?:es)?|work|steps?|support|access|wrappers?|rules?|polic(?:y|ies)|permissions?|privileges?|rights|prompts?|passwords?|settings?|config(?:uration|s)?|options?|features?|integrations?|tests?|commands?|units?|hardening|cleanup|migrations?|rotation|rollout|upgrades?|releases?|signing|signatures?|algorithms?|types?|formats?|protocols?|transports?|tunnels?|connections?|connectivity|remotes?|urls?|ports?|hosts?|clients?|servers?|daemons?|agents?|forwarding|auth|authentication|logins?|users?|sessions?|docs?|pages?|parsers?|viewers?|calls?|usage|setup|free|less|only|based)\b/
const TOPIC_GRAMMAR =
  /^(?:\s*(?:$|[`'")\]/.,:;!?])|\s+(?:[(&+/]|(?:or|and|vs|versus|for|over|via|with|without|only|is|are|was|be|by|as|at|from|if|instead|rather|than|first|later|now|today|next|on|in|to|should|would|will|can|could|does|has|needs?|works?|ships?|stays?|enabled|disabled|required|needed|allowed|optional|the (?:right|best|default))\b))/
const NOUN_BEFORE = /\b(?:the|your|our|a|an|this|that|these|those|any|no|new|existing|hybrid|want|need|about)\s+$/

/**
 * Whether a mention is a command rather than a topic. It is a command when its sentence tells
 * a person to act on a host, when it is written like one, or when nothing marks it as a noun.
 */
function isCommandUse(word: string, before: string, after: string): boolean {
  const sentence =
    before.slice(before.search(/[^.!?;\n]*$/)).trimStart() + word + after.replace(/(?:[.!?;](?=\s|$)|\n)[^]*$/, '')
  if ([PERSON_ASKED, ASKED_ABOUT_HOST, TOLD_TO_USE].some((pattern) => pattern.test(sentence))) return true
  if (COMMAND_AFTER.test(after)) return true
  const session = /^\s+(?:config\w*|sessions?|shell|connection|version|access)\b/.test(after)
  if (TOPIC_NOUN.test(after) && !session) return false
  if (TOLD_TO_ACT.test(sentence) || COMMAND_BEFORE.test(before)) return true
  return !session && !TOPIC_GRAMMAR.test(after) && !NOUN_BEFORE.test(before)
}

/** Characters around a mention that decide its meaning; bounded so long messages stay cheap. */
const CONTEXT = 300

function maskCommandTopics(folded: string): string {
  // An instruction to log in or act on a host gives every mention in the text its meaning.
  if (TOLD_TO_LOG_IN.test(folded) || instructsAfterClause(folded)) return folded
  return folded.replace(COMMAND_WORD, (word, index: number) => {
    const end = index + word.length
    return isCommandUse(word, folded.slice(Math.max(0, index - CONTEXT), index), folded.slice(end, end + CONTEXT))
      ? word
      : 'topic'
  })
}

const HANDOVER = '(?:send|share|paste|upload|provide|supply|collect|gather|give|show me)'
const YOUR_EVIDENCE =
  /\byour\s+(?:(?!(?:collect|gather|share|send|provide|keep|store|show|hide|read|write|export|rotate)\b)\w+\s+){0,3}(?:logs?|log\s*files?|syslogs?|journal|stderr|stdout|dmesg|output|diagnostics)\b(?!\s+(?:pages?|panels?|viewers?|formats?|levels?|retention|rotation)\b)/
/** A sentence of its own that tells the reader to run, log in or hand something over. */
const IMPERATIVE = new RegExp(
  `${SENTENCE_START}(?:use|ssh|sudo|${HOST_ACTION})\\b|(?:${SENTENCE_START}|[,:]\\s*)${HANDOVER}\\b`
)
const PERSON_DIRECTION = [
  /\bplease\b/,
  YOUR_EVIDENCE,
  new RegExp(`${SENTENCE_START}you (?:can|could|may)\\s+${FILLER}(?:use|sudo|give me|${HOST_ACTION})\\b`),
  /\b(?:can|could|will)\s+you\b|\bwould\s+you\b(?!\s+(?:like|prefer|rather)\b(?!\s+to\b))|\b(?:need|want|ask|like)\s+you\s+to\b/,
  /\byou\s+(?:to\s+)?(?:(?:must|should|can|could|may|might|will|would|need to|have to)\s+)?(?:run|execute|invoke|ssh|log in|restart|start|stop|reload|check|inspect|look|read|tail|open|send|share|paste|upload|provide|supply|collect|gather|give|grab|copy)\b/,
]

/**
 * Second-person direction to act or hand something over ("can you run", "you check",
 * "please ...", "your logs"), as opposed to incidental prose such as "the restart you
 * accepted" or "your hosts" in an agent's own proposal.
 */
function directsPerson(normalized: string): boolean {
  if (PERSON_DIRECTION.some((pattern) => pattern.test(normalized))) return true
  return (
    /\byour\b/.test(normalized) &&
    ([IMPERATIVE, PERSON_ASKED].some((pattern) => pattern.test(normalized)) || instructsAfterClause(normalized))
  )
}

/** The first pattern's match, so a refusal can quote the words that caused it. */
function firstMatch(text: string, ...patterns: RegExp[]): string | undefined {
  for (const pattern of patterns) {
    const matched = matchIn(text, pattern)?.[0].trim()
    if (matched) return matched
  }
  return undefined
}

/** Reading a system's state or journal; quotes whichever command comes first. */
function hostStateCommand(commandText: string): string | undefined {
  const journal = matchIn(commandText, JOURNALCTL_WITH_FLAGS)
  const state = matchIn(commandText, SYSTEMCTL_STATE_COMMAND)
  return (journal && state && state.index < journal.index ? state : (journal ?? state))?.[0]
}

const LOG_VERB = '\\b(?:read|view|tail|inspect|collect|check|gather)\\b'
/** "Check the full server logs", within one sentence. */
const HOST_LOGS = new RegExp(
  `${LOG_VERB}(?:([^.!?]*\\b(?:host|server|box|system|platform)\\s+(?:logs?|journal|syslog)\\b)|[^.!?]*)`,
  'g'
)
/** "Read the logs on the host", within one sentence. */
const LOGS_ON_HOST = new RegExp(
  `${LOG_VERB}[^.!?]*?(?:\\b(?:logs?|journal|syslog)\\b(?:([^.!?]*\\b(?:on|from|of)\\s+(?:\\w+\\s+){0,4}(?:host|server|box|system|platform)\\b)|[^.!?]*)|(?=[.!?]|$))`,
  'g'
)

/** One question about what to build. "Is", "does" and "which ... running" ask for live state instead. */
const DESIGN_QUESTION =
  /^(?=[^.!?;\n]*\??$)(?:(?:which|what|where|when|how)\b[^.!?;\n]*\b)?(?:should|do you want|would you like)\b/
/** One question about what the product itself does: "Should your app collect logs?" */
const PRODUCT_SUBJECT =
  /\b(?:should|do you want|would you like)\s+(?:a|the|your|our|this)\s+(?:\w+\s+){0,3}(?:app|product|ui|cli|dashboard|feature|parser|page|panel|badge)\b/
/** Any subject that is not a person: "Should we ...", "Should your scheduler ...". */
const SYSTEM_SUBJECT =
  /\bshould we\b|\b(?:should|do you want|would you like)\s+(?:the|your|our|this)\s+(?!(?:\w+\s+)?(?:teams?|admins?|operators?|users?|persons?|people|colleagues?|engineers?|owners?)\b)\w+/

/**
 * The words that make a text a forbidden evidence request, or undefined when it is allowed.
 * Wording is a narrow secondary guard; paths and declared keys carry structure.
 */
export function forbiddenEvidenceMatch(text: string, proposedAction = false): string | undefined {
  // A choice can itself ask the person to perform host forensics. Addressing it
  // as an agent proposal does not make a host action an ordinary task decision.
  const commandText = maskCommandTopics(foldedText(text))
  const normalized = normalizedWording(commandText)
  const agentProposal = /\b(?:i will|i'll|i can|may i|can i|should i|we will|shall we)\b/.test(normalized)
  const personDirected = directsPerson(normalized)
  const designQuestion = !personDirected && DESIGN_QUESTION.test(normalized)
  // "Should your app show me the host logs?" still wants the logs for the asking agent.
  const forAgent = /\b(?:me|us|you to)\b/.test(normalized)
  const productQuestion = designQuestion && !forAgent && PRODUCT_SUBJECT.test(normalized)
  const hostTarget =
    /\b(?:on|from|against|into)\s+(?:\w+\s+){0,4}(?:host|server|box|platform|system|production|cluster)\b/
  // Docker is also something to deploy with; kubectl and operating Docker itself are not choices.
  const dockerTopic =
    designQuestion &&
    !/\bkubectl\b|\b(?:run|execute|invoke|restart|start|stop|reload|check|inspect)\s+docker\b/.test(normalized)
  // A service lifecycle command (systemctl restart, ...) is valid only as the
  // agent's own proposal: the field must say the agent will do it and must not
  // direct the person to act. Read-only systemctl and journalctl stay forbidden.
  const command =
    (!agentProposal || personDirected ? firstMatch(commandText, SYSTEMCTL_LIFECYCLE_COMMAND) : undefined) ??
    firstMatch(
      commandText,
      /\b(?:run|execute|invoke|use)\s+[`'"]?(?:sudo\s+)?journalctl\b|^[`'"]?journalctl\b/,
      SYSTEMCTL_NON_LIFECYCLE_RUN
    ) ??
    hostStateCommand(commandText) ??
    firstMatch(
      commandText,
      /\bssh\s+(?:in(?:to)?\b|\S+@\S+|-\S+)/,
      /^(?:ssh)\b|\b(?:will|run|execute|invoke|use)\s+ssh\b/
    ) ??
    (!dockerTopic && hostTarget.test(normalized) ? firstMatch(commandText, /\b(?:docker|kubectl)\b/) : undefined) ??
    firstMatch(commandText, /\b(?:docker|kubectl)\s+(?:ps|logs|inspect|stats|get|describe|exec)\b/) ??
    (productQuestion ? undefined : firstMatch(normalized, HOST_LOGS, LOGS_ON_HOST))
  if (command) return command
  const addressed = /\byou\b|\bplease\b/.test(normalized)
  const person = addressed || /\byour\b/.test(normalized)
  // Product behavior is not a request for the person to gather diagnostics.
  if (
    productQuestion ||
    (!person &&
      /^(?:which|what|where|how|should|can|does)\b.*\b(?:app|product|ui|dashboard|feature|parser)\b/.test(normalized))
  )
    return undefined
  let evidence = normalized.replace(/\blog in\b|\blog (?:format|level)s?\b/g, 'product setting')
  // "a system status page" is something to build, unless the person is asked for it.
  if (designQuestion)
    evidence = evidence.replace(
      /\b(?:(?:host|platform|server|system|sandbox)\s+)?(?:status|state|logs?)\s+(?:pages?|panels?|views?|viewers?|badges?|tabs?|endpoints?|retention|rotation)\b/g,
      'product setting'
    )
  const explicitEvidence = firstMatch(
    evidence,
    /\b(?:(?:host|platform|executor|server|box|system|sandbox)\s+(?:state|status|identity|evidence|diagnostics|forensics|logs?)|(?:invocation\s+)?registry\s+(?:records?|dump|state)|journal(?:ctl)?\s+output)\b/
  )
  // "Should we collect logs for 30 days?" asks what the system does, not for the logs.
  const systemQuestion = designQuestion && !forAgent && SYSTEM_SUBJECT.test(normalized)
  const requested = systemQuestion
    ? undefined
    : firstMatch(evidence, /\b(?:send|share|paste|upload|provide|supply|collect|gather|give)\b|\bshow me\b/)
  const diagnostics = firstMatch(
    evidence,
    /\b(?:log\s*files?|logs?|syslogs?|stderr|stdout|dmesg|journald|journalctl|forensics)\b/
  )
  const hostCommand = firstMatch(
    evidence,
    /\b(?:ssh|sudo|systemctl|journalctl)\b|\b(?:docker|kubectl)\s+(?:ps|logs|inspect|stats|get|describe|exec)\b|(?:^|\s)(?:cat|tail|grep)\s+\//
  )
  const requestedEvidence = requested && (diagnostics ?? hostCommand)
  const asksForEvidence = explicitEvidence ?? (requestedEvidence && `${requested} ... ${requestedEvidence}`)
  // An agent asking to perform an action itself is not a request for the person
  // to act, even when unrelated prose mentions "you" ("the restart you accepted").
  // Prose that addresses the person and also asks for evidence stays forbidden.
  if (agentProposal && (!person || (!personDirected && !(addressed ? asksForEvidence : explicitEvidence))))
    return undefined
  const personCommand = firstMatch(
    evidence,
    /\b(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|please\s+|(?<!\b(?:do|did)\s)you\s+(?:(?:must|should|can|may|need to|have to)\s+)?)(?:run|execute|ssh)\b/
  )
  const bareCommand = firstMatch(
    evidence,
    systemQuestion
      ? /[:,]\s*(?:run|execute)\b/
      : /(?:^|[.!?:;,]\s*|\n[^\S\n]*|\b(?:please|then|and)\s+)(?:run|execute)\b/
  )
  const choice = /\bor\b|\bshould (?:i|we)\b/.test(evidence)
  return (
    asksForEvidence ??
    personCommand ??
    (person ? hostCommand : undefined) ??
    (!proposedAction && !choice ? bareCommand : undefined)
  )
}

export function isForbiddenEvidenceRequest(text: string, proposedAction = false): boolean {
  return forbiddenEvidenceMatch(text, proposedAction) !== undefined
}

function isDiagnosticTarget(text: string): boolean {
  const normalized = normalizedWording(text)
  return (
    isForbiddenEvidenceRequest(text) ||
    /\b(?:log\s*files?|logs|syslogs?|stderr|stdout|dmesg|journald|journalctl)\b|\.log(?:$|[./])|(?:^|\/)logs?(?:\/|$)/.test(
      normalized
    )
  )
}

/** Canonical workspace-relative task references, never arbitrary host paths. */
export const workspaceTaskPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)

  .refine(
    (path) =>
      // eslint-disable-next-line no-control-regex -- Reject unsafe path controls.
      !/[\\:%*?"<>|\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(path) &&
      path
        .split('/')
        .every(
          (part) => Boolean(part) && !['.', '..', '.ficus', '.git', '.ssh'].includes(part) && part.trim() === part
        ),
    'Use a workspace-relative task path without traversal or managed-state directories'
  )
  .refine((path) => !isDiagnosticTarget(path), FORENSIC_ASK_REFUSAL)
  .refine(
    (path) =>
      !isCredentialInputName(path) &&
      !path
        .split('/')
        .some((part) => part === '.env' || (/^\.env\./.test(part) && !/\.(?:example|sample|template)$/.test(part))),
    CREDENTIAL_INPUT_REFUSAL
  )

const configurationKeySchema = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/, 'Use a declared configuration key')
  .refine((key) => !isDiagnosticTarget(key), FORENSIC_ASK_REFUSAL)
  .refine((key) => !isCredentialInputName(key), CREDENTIAL_INPUT_REFUSAL)

/** One human-facing text checked by {@link assertHumanAnswerableRequest}. */
export interface HumanRequestField {
  text: string
  /** Where the text appears, for example "the context of question 'restart'"; named in the refusal. */
  location?: string
  /** True for a choice the agent proposes to carry out (option labels), as in the typed decide schema. */
  proposedAction?: boolean
}

/** Quotes what matched, kept short because one pattern can span a long sentence. */
function matchedWords(matched: string): string {
  const words = matched.replace(/\s+/g, ' ')
  return `Matched words: "${words.length > 120 ? `${words.slice(0, 119)}…` : words}".`
}

/**
 * Refusal of a forensic or plaintext-credential ask. The message starts with the
 * stable FORENSIC_ASK_REFUSAL or CREDENTIAL_INPUT_REFUSAL text, then names the
 * offending field and, for forensic asks, the matched words and how to rephrase.
 */
export class HumanRequestRefusalError extends Error {
  readonly reason: 'forensic' | 'credential'
  readonly location: string | undefined

  constructor(reason: 'forensic' | 'credential', location?: string, matched?: string) {
    const base = reason === 'forensic' ? FORENSIC_ASK_REFUSAL : CREDENTIAL_INPUT_REFUSAL
    const located = location ? ` Rejected text: ${location}.` : ''
    super(
      `${base}${located}${matched ? ` ${matchedWords(matched)}` : ''}${reason === 'forensic' ? ` ${FORENSIC_ASK_HINT}` : ''}`
    )
    this.name = 'HumanRequestRefusalError'
    this.reason = reason
    this.location = location
  }
}

export function assertHumanAnswerableRequest(texts: readonly (string | HumanRequestField)[]): void {
  const fields = texts.map((entry) => (typeof entry === 'string' ? { text: entry } : entry))
  for (const field of fields) {
    const matched = forbiddenEvidenceMatch(field.text, field.proposedAction)
    if (matched !== undefined) throw new HumanRequestRefusalError('forensic', field.location, matched)
  }
  const credential = fields.find((field) => isPlaintextCredentialRequest(field.text))
  if (credential) throw new HumanRequestRefusalError('credential', credential.location)
}

/**
 * Checks every human-facing field of agent questions (ask_human). Options are
 * choices the agent proposes, so they are checked like typed decide option labels.
 */
export function assertHumanAnswerableQuestions(
  questions: readonly Pick<QuestionItem, 'id' | 'question' | 'context' | 'options'>[]
): void {
  assertHumanAnswerableRequest(
    questions.flatMap((question) => {
      const name = `question '${question.id}'`
      return [
        { text: question.question, location: `the text of ${name}` },
        { text: question.context ?? '', location: `the context of ${name}` },
        ...(question.options ?? []).flatMap((option) => [
          ...[option.value, option.label ?? ''].map((text) => ({
            text,
            location: `option '${option.value}' of ${name}`,
            proposedAction: true,
          })),
          { text: option.reason ?? '', location: `the recommendation reason of option '${option.value}' of ${name}` },
        ]),
      ]
    })
  )
}

const plain = (max: number, proposedAction = false) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    // eslint-disable-next-line no-control-regex -- Reject control characters in one-line input labels.
    .refine((text) => !/[\r\n\u0000-\u001f]/.test(text), 'Use a single plain-language line')
    .superRefine((text, ctx) => {
      const matched = forbiddenEvidenceMatch(text, proposedAction)
      if (matched !== undefined)
        ctx.addIssue({ code: 'custom', message: `${FORENSIC_ASK_REFUSAL} ${matchedWords(matched)}` })
    })
    .refine((text) => !isPlaintextCredentialRequest(text), CREDENTIAL_INPUT_REFUSAL)
const scope = {
  schemaVersion: z.literal(1),
  scope: z.enum(['stream', 'attempt']).optional(),
  flowAttemptId: z.int().positive().optional(),
}
const option = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  label: plain(120, true),
  consequence: plain(240, true).optional(),
})

export const manualInputRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...scope,
    kind: z.literal('continue'),
    recoveryId: z.uuid(),
    expectedRecoveryVersion: z.int().nonnegative(),
  }),
  z.strictObject({
    ...scope,
    actor: z.enum(['human', 'owner']).optional(),
    kind: z.literal('decide'),
    purpose: z.literal('task-decision'),
    subject: plain(160),
    options: z
      .array(option)
      .min(2)
      .max(8)
      .refine(
        (options) => new Set(options.map((option) => option.id)).size === options.length,
        'Option ids must be unique'
      ),
  }),
  z.strictObject({
    ...scope,
    actor: z.enum(['human', 'owner']).optional(),
    kind: z.literal('provide'),
    purpose: z.literal('task-input'),
    input: z
      .discriminatedUnion('type', [
        z.strictObject({ type: z.literal('file'), path: workspaceTaskPathSchema }),
        z.strictObject({
          type: z.literal('config-value'),
          key: configurationKeySchema,
          declaredIn: z.union([workspaceTaskPathSchema, z.literal(WORK_STREAM_CONFIG_DECLARATION)]),
        }),
      ])
      .refine(
        (input) =>
          input.type !== 'config-value' ||
          input.declaredIn !== WORK_STREAM_CONFIG_DECLARATION ||
          WORK_STREAM_CONFIG_INPUT_KEYS.includes(input.key),
        'Use a server-declared work-stream configuration key'
      ),
    use: plain(240),
  }),
])
export type ManualInputRequest = z.infer<typeof manualInputRequestSchema>
export interface RecoverySummary {
  attempted: string
  attemptCount: number
  lastError: string | null
  text: string
}
export interface StructuredManualWait {
  request: ManualInputRequest
  summary: RecoverySummary
  version: number
  stopped?: boolean
  /**
   * A recovery hold no current flow attempt owns, exposed as a whole-stream wait. Continue is
   * always refused for it; Stop is the only decision, and it retires the stale hold.
   */
  unbound?: boolean
}

export const manualWaitDecisionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('continue'), expectedVersion: z.int().nonnegative() }),
  z.strictObject({ action: z.literal('stop'), expectedVersion: z.int().nonnegative() }),
  z.strictObject({ action: z.literal('forward'), expectedVersion: z.int().nonnegative() }),
  z.strictObject({
    action: z.literal('choose'),
    expectedVersion: z.int().nonnegative(),
    optionId: z.string().min(1).max(64),
  }),
  z.strictObject({
    action: z.literal('provide'),
    expectedVersion: z.int().nonnegative(),
    value: z.string().trim().min(1).max(2000),
  }),
])
export type ManualWaitDecision = z.infer<typeof manualWaitDecisionSchema>

export function taskInputSummary(request: Exclude<ManualInputRequest, { kind: 'continue' }>): RecoverySummary {
  const attempted = request.kind === 'decide' ? request.subject : request.use
  return {
    attempted,
    attemptCount: 0,
    lastError: null,
    text:
      request.kind === 'decide'
        ? `Choose an option for: ${request.subject}.`
        : `Provide ${taskInputLabel(request.input)} to ${request.use}.`,
  }
}

export function taskInputLabel(input: Extract<ManualInputRequest, { kind: 'provide' }>['input']): string {
  return input.type === 'file' ? input.path : input.key
}
