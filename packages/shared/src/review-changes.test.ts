import { expect, test } from 'bun:test'
import { REVIEW_CHANGES_UNAVAILABLE_REASONS, reviewChangesReasonText } from './review-changes'

test('every unavailable reason has a complete sentence that never carries git output', () => {
  for (const reason of REVIEW_CHANGES_UNAVAILABLE_REASONS) {
    const text = reviewChangesReasonText(reason)
    expect(text).toMatch(/^[A-Z].*\.$/)
    expect(text).not.toContain('fatal')
  }
})
