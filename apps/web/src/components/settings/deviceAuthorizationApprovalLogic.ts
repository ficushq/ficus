export function devicePlatformLabel(platform: string): string {
  if (platform === 'ios') return 'iOS'
  if (platform === 'android') return 'Android'
  if (platform === 'cli') return 'Ficus CLI'
  if (platform === 'desktop') return 'Ficus Desktop'
  if (platform === 'paper') return 'Ficus Paper'
  if (platform === 'pi-roam') return 'Pi Roam'
  return 'Device'
}

/**
 * The platform to phrase an approval for. Undefined until the request has been inspected (it is
 * loading, or expired first). An inspected request without a platform is a CLI login.
 */
export function inspectedPlatform(preview?: { platform?: string | null }): string | undefined {
  return preview && (preview.platform ?? 'cli')
}

export function deviceApprovalHeading(platform?: string): string {
  if (platform === 'desktop') return 'Approve Ficus Desktop sign-in'
  if (platform === 'paper') return 'Approve Ficus Paper pairing'
  if (platform === 'pi-roam') return 'Approve Pi Roam pairing'
  if (platform === 'cli') return 'Approve Ficus CLI login'
  return 'Approve device pairing'
}

export function parseDeviceRequest(hash: string): string {
  const match = hash.match(/(?:^#|&)device_request=([^&]+)/)
  if (!match) return ''
  try {
    return decodeURIComponent(match[1])
  } catch {
    return ''
  }
}

export async function approveDeviceRequest(input: {
  verificationCode: string
  approve: (input: { verificationCode: string }) => Promise<unknown>
  clearFragment: () => void
}): Promise<void> {
  await input.approve({ verificationCode: input.verificationCode })
  input.clearFragment()
}

export function deviceApprovalErrorMessage(_error: unknown, platform?: string): string {
  const retry =
    platform === 'desktop'
      ? 'Start again from Ficus Desktop.'
      : platform === 'paper'
        ? 'Scan the new code on the device.'
        : platform === 'pi-roam'
          ? 'Start pairing again from Pi Roam.'
          : platform === 'cli'
            ? 'Run ficus auth login again to create a new request.'
            : 'Start pairing again from the device or app you want to connect.'
  return `Approval failed because this request is expired or already used. ${retry}`
}
