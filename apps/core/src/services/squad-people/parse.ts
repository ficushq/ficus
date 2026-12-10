/**
 * Validation for the person summary model's answer. The answer is untrusted text: only one plain
 * paragraph of one to three sentences and at most SQUAD_PERSON_SUMMARY_MAX_CHARS characters
 * survives, and only when it talks about the work rather than counting the person's actions or
 * commenting on the prompt. Anything else is discarded whole (never cut down), and the previous
 * summary stays.
 */
import { SQUAD_PERSON_SUMMARY_MAX_CHARS } from '@ficus/shared'

// Control, zero-width and bidirectional-override characters (newlines are checked separately).
/* eslint-disable no-control-regex */
const INVISIBLE =
  /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/
/* eslint-enable no-control-regex */
const URL_LIKE = /:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|org|net|io|dev|app)\/\S/i
/** Markdown that would render as something other than plain text. */
const MARKDOWN = /`|\*\*|__|\[[^\]]*\]\(|^\s*(?:#{1,6}\s|[-*+]\s|>\s|\d+\.\s)|<\/?[a-z][^>]*>/i
const WRAPPING_QUOTES = /^["'“”‘’]+|["'“”‘’]+$/g
const LABEL_PREFIX = /^(?:summary|focus|status)\s*:\s*/i

const NUMBER = String.raw`(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|several|many|multiple|a few|a couple of)`
/** Only the Ficus actions the timeline lists: a count of these belongs there, not in the summary. */
const ACTION_NOUN = String.raw`(?:reviews?|questions?|answers?|approvals?|messages?|inputs?)`
/** "2 reviews", "three new questions", "several messages". At most a status word between. */
const ACTION_COUNT = new RegExp(String.raw`\b${NUMBER}\s+(?:(?:new|pending|open|more|other)\s+)?${ACTION_NOUN}\b`, 'i')
/** "approved a review", "answered questions", "dismissed the question": an action report, not a focus. */
const ACTION_REPORT =
  /\b(?:approv(?:ed|ing|es)|answer(?:ed|ing|s)|dismiss(?:ed|ing|es)|review(?:ed|ing|s)|resolv(?:ed|ing|es)|unblock(?:ed|ing|s))\s+(?:a |an |the |\d+ |several |two |three )?(?:reviews?|questions?|approvals?|waits?|inputs?)\b/i

/**
 * Commentary about the prompt or the task instead of the person ("Previous summary was empty, so this
 * is the first pass."). Each pattern needs the self-referential context, so ordinary work text such
 * as "a first pass at the export" or "the summary card" still passes.
 */
const META_COMMENTARY: readonly RegExp[] = [
  // The previous summary, however it is named.
  /\b(?:previous|prior|earlier|existing|old|last) summary\b/i,
  /\bno (?:previous|prior|earlier|existing)\b/i,
  // The summary talking about itself.
  /\b(?:the|this|my|that) summary (?:is|was|has|had|covers|reflects|stays|remains|now|still|above|below)\b/i,
  /\b(?:updat(?:e|ed|ing)|revis(?:e|ed|ing)|refresh(?:ed|ing)?) (?:the|this|my) summary\b/i,
  /\b(?:this|it)(?: is|'s|’s) (?:the|a|my|an) (?:first|initial|new|updated|fresh) (?:pass|summary|look|update|version)\b/i,
  /^(?:first pass|initial summary|updated summary)\b/i,
  /^here(?: is|'s|’s)\b/i,
  /\bhere(?: is|'s|’s) (?:the|a|an|my) (?:\w+ )?summary\b/i,
  // The input or the period.
  /\bbased on (?:the|their|this|these|those) (?:\w+ )?(?:activity|input|chats?|messages|data|evidence|information|decisions)\b/i,
  /\bthe (?:provided|given|above|supplied|available) (?:activity|input|chats?|messages|data|evidence|information)\b/i,
  /\b(?:the|their|this) (?:activity|input|evidence|chats?|messages) (?:shows?|suggests?|indicates?|points? to)\b/i,
  /\b(?:not enough|insufficient|too little) (?:new )?(?:activity|input|information|evidence|data)\b/i,
  /\b(?:this|that|the given|the selected) (?:time )?(?:period|window)\b/i,
]

/** Sentences in a paragraph: terminal punctuation followed by a space or the end. */
function sentenceCount(text: string): number {
  return text.split(/(?<=[.!?])\s+/).filter((part) => /\w/.test(part)).length
}

/** The summary in a model answer, or null when the answer is not a usable summary. */
export function parsePersonSummary(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /[\r\n]/.test(trimmed)) return null
  const text = trimmed
    .replace(WRAPPING_QUOTES, '')
    .trim()
    .replace(LABEL_PREFIX, '')
    .replace(WRAPPING_QUOTES, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text || INVISIBLE.test(text) || URL_LIKE.test(text) || MARKDOWN.test(text)) return null
  if ([...text].length > SQUAD_PERSON_SUMMARY_MAX_CHARS) return null
  if (sentenceCount(text) > 3) return null
  if (ACTION_COUNT.test(text) || ACTION_REPORT.test(text)) return null
  if (META_COMMENTARY.some((pattern) => pattern.test(text))) return null
  // A bare "none" or an apology is not a summary.
  if (/^(?:none|n\/a|no (?:new |recent )?(?:activity|update|focus)s?\.?)$/i.test(text)) return null
  return text
}
