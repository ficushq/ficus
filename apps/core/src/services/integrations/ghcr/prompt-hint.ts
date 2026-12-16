import { createLogger } from '../../../lib/infra/logger'
import { squadHasManagedGhcrPulls } from './accounts'

const log = createLogger('ghcr-prompt-hint')

/**
 * Whether a squad agent gets the managed GHCR skill and prompt hint. A failed read omits
 * the hint rather than failing session setup; each pull still checks its own grant.
 */
export async function managedGhcrPullsForPrompt(squadId: string): Promise<boolean> {
  try {
    return await squadHasManagedGhcrPulls(squadId)
  } catch (error) {
    log.warn('Managed GHCR prompt hint unavailable', { squadId, error })
    return false
  }
}
