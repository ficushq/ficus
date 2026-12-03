/**
 * Where a new first admin goes once their passkey is saved.
 *
 * Usually onboarding. But an app that set this instance up on someone's behalf (Ficus Desktop without Touch ID) opens
 * the first-admin page in the browser with its own device request in the setup link:
 * `#setup=<password>&device_request=<code>`. Then the same tab continues to approving that device, and the app opens
 * Ficus (and onboarding) itself once it is approved. The request is kept for this tab only and used once.
 */
const KEY = 'ficus.firstAdminDeviceRequest'

function storage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.sessionStorage
  } catch {
    return undefined
  }
}

export function rememberFirstAdminDeviceRequest(code: string): void {
  try {
    storage()?.setItem(KEY, code)
  } catch {
    // Without storage the new admin goes to onboarding; the app's own approval link still works.
  }
}

/** The path a new first admin opens: the remembered device's approval (once), else onboarding. */
export function takeFirstAdminDestination(): string {
  let code: string | null | undefined
  try {
    code = storage()?.getItem(KEY)
    storage()?.removeItem(KEY)
  } catch {
    code = undefined
  }
  return code ? `/settings?section=devices#device_request=${encodeURIComponent(code)}` : '/onboarding'
}
