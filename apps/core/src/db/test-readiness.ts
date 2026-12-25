import type { NestedPoolUse } from './pool-activity'

// The test preload registers readiness before application modules load. Keeping
// this seam dependency-free means production never imports test or Docker code.
let initialize: (() => Promise<void>) | undefined

export function registerTestDatabase(initializer: () => Promise<void>): void {
  if (initialize) throw new Error('Test database initializer already registered')
  initialize = initializer
}

/** Raw-client tests must await this before reading DATABASE_URL/pooler flags. */
export function ensureTestDatabase(): Promise<void> {
  return initialize?.() ?? Promise.resolve()
}

// The same seam for the pool's rule that work inside a transaction uses that transaction: the
// preload refuses a violation and fails the test that made it. Production only logs it.
let refuseNestedPoolUse: ((use: NestedPoolUse) => void) | undefined

export function registerNestedPoolUseCheck(check: (use: NestedPoolUse) => void): void {
  refuseNestedPoolUse = check
}

export function nestedPoolUseCheck(): ((use: NestedPoolUse) => void) | undefined {
  return refuseNestedPoolUse
}
