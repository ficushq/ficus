import type { Context } from 'hono'

declare module 'hono' {
  interface ContextVariableMap {
    accessChecks?: (() => Promise<boolean>)[]
  }
}

/**
 * Remembers a permission check this request passed, so a response that stays open can ask it again.
 * Route guards call it; a handler that authorizes by itself calls it when it then streams.
 */
export function rememberAccessCheck(c: Context, check: () => Promise<boolean>): void {
  c.set('accessChecks', [...(c.get('accessChecks') ?? []), check])
}

/** Asks every check the request passed again. */
export function requestStillAuthorized(c: Context): () => Promise<boolean> {
  const checks = c.get('accessChecks') ?? []
  return async () => {
    for (const check of checks) if (!(await check())) return false
    return true
  }
}
