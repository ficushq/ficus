import {
  GHCR_MAX_APPROVED_IMAGES,
  parseGhcrReference,
  type GitHubGhcrSettings as Settings,
  type GitHubGhcrUpdate,
} from '@ficus/shared'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState, type FormEvent } from 'react'
import { ApiError } from '../../api/client'
import { updateGitHubGhcrSettings } from '../../api/integrations'
import { integrationQueries } from '../../queryOptions'
import { ConfirmButton } from '../ConfirmButton'
import { ConnectionDisclosure } from './ConnectionRow'

export function GitHubGhcrSettings({ connectionId, canWrite }: { connectionId: string; canWrite: boolean }) {
  const [open, setOpen] = useState(false)
  // Settings load only once opened, so a row with many accounts makes no GHCR requests until asked.
  return (
    <ConnectionDisclosure summary="GHCR image pulls" onToggle={setOpen}>
      {open && <GhcrDetails connectionId={connectionId} canWrite={canWrite} />}
    </ConnectionDisclosure>
  )
}

function GhcrDetails({ connectionId, canWrite }: { connectionId: string; canWrite: boolean }) {
  const query = integrationQueries.githubGhcr(connectionId)
  const settings = useQuery(query)
  const client = useQueryClient()
  const [notice, setNotice] = useState('')
  if (settings.isPending)
    return (
      <p role="status" className="mt-2 text-xs text-muted">
        Loading GHCR settings…
      </p>
    )
  // Only a failed first load replaces the panel. Once settings are on screen, a failed background
  // refresh keeps them, so the editor and anything typed into it stay put.
  if (settings.isError && !settings.data)
    return (
      <div className="mt-2 space-y-1">
        <p role="alert" className="text-xs text-status-danger-600">
          {settings.error instanceof ApiError && settings.error.status === 404
            ? 'GHCR settings are unavailable for this account or on this Core version.'
            : 'Could not load GHCR settings.'}
        </p>
        <button
          type="button"
          className="ficus-button ficus-button-ghost px-2 py-1 text-xs"
          onClick={() => void settings.refetch()}
        >
          Retry
        </button>
      </div>
    )
  const value = settings.data
  return (
    <div className="ficus-inset mt-2 space-y-2 p-3 text-xs">
      <p>
        Squads using this GitHub account can load private <code>ghcr.io</code> images. This does not change Git or
        GitHub App access.
      </p>
      <p>
        {!value.enabled
          ? 'GHCR pulls are off.'
          : value.images.length === 0
            ? 'GHCR pulls are enabled for every image the registry token can read.'
            : `GHCR pulls are enabled for ${value.images.length} approved ${value.images.length === 1 ? 'image' : 'images'}.`}
      </p>
      {!value.connectionAvailable && (
        <p className="text-muted">GitHub and this account must be enabled and connected before squads can pull.</p>
      )}
      <p className="text-muted">
        {!value.credential.present
          ? 'No registry token is stored. Set one before enabling pulls.'
          : value.credential.expiresAt === null
            ? 'Token expiry: No expiration'
            : `${value.credential.expired ? 'Token expired' : 'Token expires'}: ${new Date(value.credential.expiresAt).toLocaleString()}`}
      </p>
      {value.assignments.length > 0 ? (
        <div>
          <p className="font-medium">Affected squads</p>
          <ul className="list-disc pl-5 text-muted">
            {value.assignments.map((item) => (
              <li key={item.squadId} className="break-words">
                {item.name}
                {item.isDefault ? ' (default account)' : ' (additional account)'}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-muted">No squad is assigned. Attach this account to a squad before it can pull.</p>
      )}
      {value.images.length === 0 && value.assignments.some((item) => item.isDefault) && (
        <p className="text-muted">
          With no approved images, this account takes precedence over the other accounts of the squads that use it as
          their default, so their image lists are not used.
        </p>
      )}
      {value.isGlobalDefault && (
        <p className="text-muted">
          This is the global default; squads that inherit it, including future squads, can use these settings.
        </p>
      )}
      {canWrite ? (
        <GhcrEditor
          key={value.revision ?? 'unconfigured'}
          settings={value}
          onSaved={(result, message) => {
            client.setQueryData(query.queryKey, result)
            setNotice(message)
          }}
          onReload={() => void settings.refetch()}
          onStart={() => setNotice('')}
        />
      ) : (
        <>
          {value.username && <p>Registry login: {value.username}</p>}
          {value.images.length === 0 ? (
            <p>Approved images: all images the registry token can read</p>
          ) : (
            <ul className="space-y-1" aria-label="Approved images">
              {value.images.map((ref) => (
                <li className="break-all font-mono text-xs" key={ref}>
                  {ref}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {notice && (
        <p role="status" className="text-muted">
          {notice}
        </p>
      )}
    </div>
  )
}

function GhcrEditor({
  settings,
  onSaved,
  onReload,
  onStart,
}: {
  settings: Settings
  onSaved: (value: Settings, message: string) => void
  onReload: () => void
  onStart: () => void
}) {
  const [enabled, setEnabled] = useState(settings.enabled)
  // The connected account is the usual reader; a token owned by another account can replace it.
  const [username, setUsername] = useState(settings.username ?? settings.accountLogin ?? '')
  const [allowlist, setAllowlist] = useState(settings.images.join('\n'))
  const [expiry, setExpiry] = useState('')
  const patField = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState('')
  const [conflict, setConflict] = useState(false)

  async function save(update: GitHubGhcrUpdate, message: string) {
    setBusy(true)
    setFailure('')
    setConflict(false)
    onStart()
    try {
      const result = await updateGitHubGhcrSettings(settings.connectionId, {
        ...update,
        expectedRevision: settings.revision,
      })
      onSaved(result, message)
    } catch (error) {
      // Server errors are deliberately content-free. Do not render an arbitrary
      // intermediary's response to a request that may have contained a token.
      if (error instanceof ApiError && error.status === 409) {
        setConflict(true)
        setFailure('The settings changed or could not be applied. Reload settings before trying again.')
      } else {
        setFailure('Could not save GHCR settings. Check your access and try again.')
      }
    } finally {
      setBusy(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || conflict) return
    onStart()
    const images = allowlist
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const pat = patField.current?.value ?? ''
    const registryLogin = username.trim() || null
    const expires = new Date(expiry)
    if (
      images.length > GHCR_MAX_APPROVED_IMAGES ||
      new Set(images).size !== images.length ||
      images.some((ref) => !parseGhcrReference(ref))
    ) {
      setFailure(
        `Enter up to ${GHCR_MAX_APPROVED_IMAGES} distinct ghcr.io tag or digest references, one per line, or leave the list empty.`
      )
      return
    }
    if (registryLogin && !/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(registryLogin)) {
      setFailure('Enter a valid GitHub login for the registry reader.')
      return
    }
    if (
      pat &&
      (!/^ghp_[A-Za-z0-9]{20,128}$/.test(pat) || !registryLogin || (expiry && !(expires.getTime() > Date.now())))
    ) {
      setFailure('Enter a registry login, a classic PAT and, if the token expires, a future expiry.')
      return
    }
    if (settings.credential.present && !pat && registryLogin !== settings.username) {
      setFailure('Replace or clear the token before changing the registry login.')
      return
    }
    if (enabled && (!registryLogin || (!pat && (!settings.credential.present || settings.credential.expired)))) {
      setFailure('To enable pulls, provide a registry login and an unexpired token.')
      return
    }
    if (patField.current) patField.current.value = ''
    setExpiry('')
    void save(
      {
        enabled,
        username: registryLogin,
        images,
        ...(pat ? { credential: expiry ? { pat, expiresAt: expires.toISOString() } : { pat } } : {}),
      },
      'GHCR settings saved.'
    )
  }

  const box = 'ficus-field mt-1 block w-full min-w-0 px-2 py-1.5'
  const field = `${box} text-sm`
  return (
    <>
      <form className="space-y-2" onSubmit={submit} autoComplete="off">
        <fieldset className="min-w-0 space-y-2" disabled={busy || conflict}>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
            Enable managed GHCR pulls
          </label>
          <label className="block">
            Registry reader login
            <input
              className={field}
              maxLength={39}
              value={username}
              aria-describedby={`ghcr-login-help-${settings.connectionId}`}
              onChange={(event) => setUsername(event.target.value)}
            />
          </label>
          <p id={`ghcr-login-help-${settings.connectionId}`} className="text-xs text-muted">
            The GitHub username that owns the PAT below, used as the <code>ghcr.io</code> login. It defaults to this
            connected account; change it if the token belongs to another GitHub account.
          </p>
          <label className="block">
            Approved images (optional)
            <textarea
              className={`${box} font-mono text-xs`}
              rows={3}
              maxLength={GHCR_MAX_APPROVED_IMAGES * 321}
              value={allowlist}
              onChange={(event) => setAllowlist(event.target.value)}
            />
          </label>
          <p className="text-xs text-muted">
            Leave empty to allow every image the token can read. Otherwise list one{' '}
            <code>ghcr.io/owner/package:tag</code> or <code>ghcr.io/owner/package@sha256:…</code> per line; agents can
            pull only references that match a line exactly. Use a classic PAT with only <code>read:packages</code>; an
            expiring token is recommended.
          </p>
          <label className="block">
            {settings.credential.present ? 'Replacement classic PAT' : 'Classic PAT'}
            <input className={field} ref={patField} type="password" autoComplete="new-password" maxLength={132} />
          </label>
          <label className="block">
            New token expiry (optional, local time)
            <input
              className={field}
              type="datetime-local"
              value={expiry}
              onChange={(event) => setExpiry(event.target.value)}
            />
          </label>
          <button
            type="submit"
            className="ficus-button ficus-button-primary px-3 py-1.5 text-xs"
            disabled={busy || conflict}
          >
            Save GHCR settings
          </button>
        </fieldset>
      </form>
      {settings.credential.present && (
        <ConfirmButton
          label="Clear registry token"
          confirmLabel="Clear token and turn off pulls?"
          disabled={busy || conflict}
          onConfirm={() => {
            if (patField.current) patField.current.value = ''
            void save({ credential: null }, 'Registry token cleared. Managed GHCR pulls are off.')
          }}
        />
      )}
      {failure && (
        <p role="alert" className="text-status-danger-600">
          {failure}
        </p>
      )}
      {conflict && (
        <button
          type="button"
          className="ficus-button ficus-button-secondary px-2 py-1"
          onClick={() => {
            setConflict(false)
            setFailure('')
            onReload()
          }}
        >
          Reload GHCR settings
        </button>
      )}
    </>
  )
}
