/** Core refused to start a voice call. Signed out or not allowed to use voice: retrying cannot help. */
export class VoiceSessionError extends Error {
  readonly final: boolean

  constructor(
    readonly status: number,
    detail: string
  ) {
    const reason =
      status === 401
        ? 'Your session ended. Sign in again to use voice.'
        : status === 403
          ? 'You no longer have access to voice.'
          : null
    super(reason ?? `Voice session failed: ${detail}`)
    this.final = reason !== null
  }
}

export function isRecoverableVoiceConnectionError(message: string | null | undefined): boolean {
  if (!message) return false
  const normalized = message.toLowerCase()
  if (
    normalized.includes('microphone access denied') ||
    normalized.includes('no microphone found') ||
    normalized.includes('microphone is in use') ||
    normalized.includes('missing api key') ||
    normalized.includes('voice not configured')
  ) {
    return false
  }

  return (
    /\b(?:502|503|504|520|521|522|523|524)\b/.test(normalized) ||
    normalized.includes('peer connection') ||
    normalized.includes('data channel') ||
    normalized.includes('connection failed') ||
    normalized.includes('failed to connect') ||
    normalized.includes('voice session failed') ||
    normalized.includes('timeout') ||
    normalized.includes('timed out') ||
    normalized.includes('failed to fetch') ||
    normalized.includes('networkerror') ||
    normalized.includes('load failed')
  )
}
