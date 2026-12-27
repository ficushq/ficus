/**
 * Why Core ended an open WebSocket, as the client reads it from the close frame.
 * See docs/wiki/connection-access.md.
 */

/** The credential that opened the connection ended: reconnecting with it cannot work. */
export const ACCESS_ENDED_CLOSE_CODE = 4401
/** The credential still works, but no longer reaches what this connection shows. */
export const ACCESS_REMOVED_CLOSE_CODE = 4403

/** Whether retrying the same connection is pointless until the person signs in again or gets access back. */
export function isAccessClose(code: number): boolean {
  return code === ACCESS_ENDED_CLOSE_CODE || code === ACCESS_REMOVED_CLOSE_CODE
}
