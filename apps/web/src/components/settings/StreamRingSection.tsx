import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type DeviceSummary } from '../../api/devices'
import { connectStream, saveStream, removeStream } from '../../api/stream-ring'
import { queries } from '../../queryOptions'
import { queryKeys } from '../../queryKeys'
import { ConfirmButton } from '../ConfirmButton'

export function StreamRingSection({ devices }: { devices: DeviceSummary[] }) {
  const client = useQueryClient()
  const status = useQuery(queries.devices.streamRing())
  const [pick, setPick] = useState<string | null | undefined>(undefined)
  const [secret, setSecret] = useState('')
  const [copied, setCopied] = useState(false)
  const link = status.data
  const paper = devices.filter((d) => d.platform === 'paper' && !d.revokedAt)
  const selected = pick === undefined ? link?.paperId : pick
  const change = useMutation({
    mutationFn: async (action: 'connect' | 'save' | 'remove') => {
      if (action === 'connect') {
        const { url } = await connectStream()
        await client.cancelQueries({ queryKey: queryKeys.devices.streamRing() })
        window.location.assign(url)
      } else if (action === 'remove') return await removeStream()
      else await saveStream({ secret: secret.trim() || undefined, paperId: selected ?? null })
    },
    onSuccess: async (_, action) => {
      // Authorization only finishes on the callback. A refetch during navigation
      // is canceled by the browser and flashes a spurious connection error.
      if (action === 'connect') return
      setSecret('')
      setPick(undefined)
      setCopied(false)
      await client.invalidateQueries({ queryKey: queryKeys.devices.streamRing() })
    },
  })
  const busy = change.isPending
  return (
    <section
      className="border-t border-panel-border py-4 space-y-3 text-sm min-w-0"
      aria-labelledby="stream-ring-label"
    >
      <h3 id="stream-ring-label" data-setting-target="sandbar-stream" className="font-medium text-primary">
        Sandbar Stream Ring
      </h3>
      <p className="text-muted">
        Start with “Ficus, what needs my attention?” For 15 minutes, you can follow up without saying “Ficus” if Stream
        confirms it’s forwarding your request. Ask “What did Ficus say?” to hear the latest reply.
      </p>
      {status.isLoading && <p role="status">Checking connection…</p>}
      {status.isLoadingError && (
        <p role="alert">Could not load Stream settings. Open Paired Devices in your browser to try again.</p>
      )}
      {link && !link.available && <p>Set a public HTTPS address for Ficus to connect Stream.</p>}
      {link?.problem && (
        <p role="alert" className="text-status-danger-600 dark:text-status-danger-400">
          {link.problem}
        </p>
      )}
      {link && !link.available && link.connected && (
        <ConfirmButton
          label="Disconnect"
          confirmLabel="Disconnect Stream?"
          disabled={busy}
          onConfirm={() => change.mutate('remove')}
        />
      )}
      {link?.available && (
        <>
          <p className="text-muted">
            Requires Stream on iPhone with Upstream. Stream sends every saved interaction to this server. During a Ficus
            conversation, up to four recent exchanges stay in memory for five minutes. On a follow-up, the Lite model
            can summarize them for your Assistant. Replies are saved as Stream notes.
          </p>
          {link.connected && link.url && (
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault()
                change.mutate('save')
              }}
            >
              <p>
                In Stream, open Settings → Other Tools → Developer (Webhook). Paste the URL below and enable{' '}
                <strong>Send interactions</strong>. Enable <strong>Sign requests</strong> to reveal the signing secret,
                then copy it into the field below.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <code className="text-xs break-all select-all bg-surface-hover rounded p-2">{link.url}</code>
                <button
                  type="button"
                  className="ficus-button ficus-button-secondary px-3 py-1.5"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(link.url!)
                      setCopied(true)
                    } catch {
                      setCopied(false)
                    }
                  }}
                >
                  {copied ? 'Copied' : 'Copy URL'}
                </button>
              </div>
              <label className="block space-y-1">
                <span>{link.signed ? 'Replace signing secret (optional)' : 'Signing secret'}</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  className="ficus-field w-full px-3 py-2"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  required={!link.signed}
                  placeholder={link.signed ? 'Saved securely' : 'swh_…'}
                />
              </label>
              <fieldset className="space-y-2">
                <legend className="font-medium mb-1">Share the current view from</legend>
                <label className="flex gap-2 items-center">
                  <input type="radio" name="paper" checked={!selected} onChange={() => setPick(null)} />
                  Ring only
                </label>
                {paper.map((d) => (
                  <label key={d.id} className="flex gap-2 items-center break-all">
                    <input type="radio" name="paper" checked={selected === d.id} onChange={() => setPick(d.id)} />
                    {d.name} · {d.id.slice(0, 8)}
                  </label>
                ))}
                {selected && !paper.some((d) => d.id === selected) && (
                  <p role="alert">Display unavailable. Choose another device or Ring only.</p>
                )}
                <p className="text-muted">
                  {paper.length
                    ? 'An awake, unlocked display can share the item you are reading and show replies. To dictate feedback, select a reply action and wait for the prompt. Say “Ficus,” followed by your feedback. Review and confirm it on Paper. Cancel the selection before asking a regular question.'
                    : 'Pair Ficus Paper to ask about what you’re reading.'}
                </p>
              </fieldset>
              <button
                className="ficus-button ficus-button-primary px-3 py-1.5"
                disabled={busy || (!link.signed && !secret.trim())}
              >
                Save Stream settings
              </button>
              <p role="status" className="text-muted">
                {link.signed ? 'Webhook configured' : 'Waiting for signing secret'}
                {link.received ? ' · Last request ' + new Date(link.received).toLocaleString() : ''}
                {link.delivered ? ' · Last note ' + new Date(link.delivered).toLocaleString() : ''}
              </p>
            </form>
          )}
          {link.signed && (
            <p className="text-muted">Reconnecting clears pending replies and requires the signing secret again.</p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              className={
                link.connected
                  ? 'ficus-button ficus-button-secondary px-3 py-1.5'
                  : 'ficus-button ficus-button-primary px-3 py-1.5'
              }
              disabled={busy}
              onClick={() => change.mutate('connect')}
            >
              {link.connected ? 'Reconnect Stream' : 'Connect Stream'}
            </button>
            {link.connected && (
              <ConfirmButton
                label="Disconnect"
                confirmLabel="Disconnect Stream?"
                disabled={busy}
                onConfirm={() => change.mutate('remove')}
              />
            )}
          </div>
        </>
      )}
      {change.data?.revoked === false && (
        <p role="alert">
          Disconnected from Ficus. Open Settings → MCP in Stream and revoke Ficus access there. Automatic revocation
          could not be confirmed.
        </p>
      )}
      {change.isError && (
        <p role="alert" className="text-status-danger-600 dark:text-status-danger-400">
          {change.error.message}
        </p>
      )}
      {change.isSuccess && change.variables === 'save' && <p role="status">Stream settings saved.</p>}
    </section>
  )
}
