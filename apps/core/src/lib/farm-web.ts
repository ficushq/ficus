/**
 * Whether this server's origin serves the farm page Ficus Mobile's Farm tab
 * opens (`<server URL>/farm/`), advertised as the `farm.web` server
 * capability (docs/wiki/server-compatibility.md). It is a property of the
 * deployment, not the release: Core serves the farm only when it serves the
 * web UI and has a farm build, and a proxy or CDN may serve it instead.
 */

let servedByCore = false

/** Set by `maybeMountWebUi` once it knows whether it mounted the farm at `/farm`. */
export function setFarmServedByCore(served: boolean): void {
  servedByCore = served
}

export function isFarmServedByCore(): boolean {
  return servedByCore
}

/**
 * `FICUS_ADVERTISE_FARM` overrides what Core saw: `1`/`true`/`yes` when a proxy
 * or CDN serves `/farm/` on this origin, `0`/`false`/`no` to never advertise.
 * Unset (or anything else) advertises exactly when Core serves it.
 */
export function isFarmWebAdvertised(): boolean {
  const value = process.env.FICUS_ADVERTISE_FARM?.toLowerCase()
  if (value === '1' || value === 'true' || value === 'yes') return true
  if (value === '0' || value === 'false' || value === 'no') return false
  return servedByCore
}
