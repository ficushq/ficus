import { StreamRingSection } from './StreamRingSection'
import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { queryKeys } from '../../queryKeys'
import { approveDeviceAuthorization, revokeDevice } from '../../api/devices'
import { queries } from '../../queryOptions'
import { getApiUrl } from '../../api/client'
import { useLoadingShapeCount } from '../../hooks/useLoadingShapeCount'
import { CollectionSkeleton } from '../loading/Skeleton'
import { DeviceAuthorizationApproval } from './DeviceAuthorizationApproval'
import { PairingCode } from './PairingCode'
import { usePhonePairing } from './usePhonePairing'
import {
  approveDeviceRequest,
  deviceApprovalErrorMessage,
  devicePlatformLabel,
  inspectedPlatform,
  parseDeviceRequest,
} from './deviceAuthorizationApprovalLogic'

function getDeviceRequest(): string {
  return typeof window === 'undefined' ? '' : parseDeviceRequest(window.location.hash)
}

export function DevicesSection() {
  const queryClient = useQueryClient()
  const [deviceRequest] = useState(getDeviceRequest)
  const { devicesQuery, pairing, error, start, starting, clear } = usePhonePairing()
  const { data: devices = [], isLoading, isSuccess } = devicesQuery
  const deviceSkeletonCount = useLoadingShapeCount('settings:paired-devices', isSuccess ? devices.length : undefined, {
    fallbackCount: 2,
    maxCount: 8,
  })

  // Refresh the device list and anything derived from it (Stream Ring's Paper
  // display), but never the approval preview: a spent code answers 401.
  const refreshDevices = () =>
    queryClient.invalidateQueries({
      queryKey: queryKeys.devices.all,
      predicate: (query) => query.queryKey[1] !== 'authorization',
    })

  const approveMutation = useMutation({
    mutationFn: () =>
      approveDeviceRequest({
        verificationCode: deviceRequest,
        approve: approveDeviceAuthorization,
        clearFragment: () =>
          window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`),
      }),
    // Not awaited, so the mutation reads as succeeded (and the preview below stops
    // fetching) as soon as the approval lands, not after the device list reloads.
    onSuccess: () => void refreshDevices(),
  })

  // Once approved, the code is spent: inspecting it again answers 401, so the
  // preview is kept as loaded and never refetched.
  const authorization = useQuery({
    ...queries.devices.authorization(deviceRequest),
    enabled: deviceRequest.length > 0 && !approveMutation.isSuccess,
  })

  const revokeMutation = useMutation({
    mutationFn: (id: string) => revokeDevice(id),
    onSuccess: () => refreshDevices(),
  })

  return (
    <div>
      <div className="pb-2">
        <h2 className="text-lg font-semibold text-primary">Paired Devices</h2>
        <p className="text-sm text-muted mt-1">
          Connect the Ficus CLI or mobile app. Each paired client gets its own access token you can revoke here.
        </p>
      </div>

      {deviceRequest && (
        <div className="py-4">
          <DeviceAuthorizationApproval
            preview={authorization.data}
            isLoading={authorization.isLoading}
            invalid={authorization.isError}
            isPending={approveMutation.isPending}
            isSuccess={approveMutation.isSuccess}
            error={
              approveMutation.isError
                ? deviceApprovalErrorMessage(approveMutation.error, inspectedPlatform(authorization.data))
                : null
            }
            onApprove={() => approveMutation.mutate()}
          />
        </div>
      )}

      <div className="border-b border-panel-border py-4 space-y-2">
        <h3 data-setting-target="connect-the-ficus-cli" className="text-sm font-medium text-primary">
          Connect the Ficus CLI
        </h3>
        <p className="text-sm text-muted">Run this command, then approve the request opened in your browser.</p>
        <code className="block rounded bg-surface-hover p-2 text-xs select-all">
          ficus auth login --api-url {getApiUrl()}
        </code>
      </div>

      {/* Pair */}
      <div className="border-b border-panel-border py-4 space-y-3">
        <h3 data-setting-target="pair-the-ficus-mobile-app" className="text-sm font-medium text-primary">
          Pair the Ficus mobile app
        </h3>
        {pairing ? (
          <PairingCode pairing={pairing} onExpired={clear} onRegenerate={start} regenerating={starting} />
        ) : (
          <button
            onClick={start}
            disabled={starting}
            className="ficus-button ficus-button-primary px-3 py-1.5 text-sm font-medium rounded-md disabled:opacity-50"
          >
            {starting ? 'Generating…' : 'Generate pairing QR'}
          </button>
        )}
        {error && <p className="text-sm text-status-danger-600 dark:text-status-danger-400">{error}</p>}
      </div>

      {/* List */}
      <div className="py-4 space-y-2">
        <h3 className="text-sm font-medium text-primary">Paired devices</h3>
        {isLoading ? (
          <CollectionSkeleton label="Loading paired devices" count={deviceSkeletonCount} />
        ) : devices.length === 0 ? (
          <p className="text-sm text-muted italic">No paired devices.</p>
        ) : (
          <div className="space-y-1.5">
            {devices.map((d) => (
              <div
                key={d.id}
                className="border-b border-panel-border last:border-b-0 flex items-center justify-between gap-3 p-3"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium text-primary">
                    {d.name}
                    <span className="ml-2 text-xs font-normal text-muted">({devicePlatformLabel(d.platform)})</span>
                  </p>
                  <p className="text-xs text-placeholder mt-0.5">
                    Paired {new Date(d.createdAt).toLocaleDateString()}
                    {d.lastUsedAt ? ` · last used ${new Date(d.lastUsedAt).toLocaleDateString()}` : ' · never used'}
                  </p>
                </div>
                <button
                  onClick={() => revokeMutation.mutate(d.id)}
                  disabled={revokeMutation.isPending}
                  className="ficus-button ficus-button-danger px-2 py-1 text-xs font-medium rounded disabled:opacity-50 shrink-0"
                >
                  Revoke
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <StreamRingSection devices={devices} />
    </div>
  )
}
