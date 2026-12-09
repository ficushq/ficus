import { getSettingsStore } from '../settings'

/** Settings key for the instance-wide switch (kept here too so reading it needs no service import). */
const SETTING = 'PERSON_SUMMARIES_ENABLED'

/** Whether the instance switch for People summaries is on. While off, saved summaries are hidden too. */
export function personSummariesEnabled(): boolean {
  return getSettingsStore().getTyped(SETTING) === true
}
