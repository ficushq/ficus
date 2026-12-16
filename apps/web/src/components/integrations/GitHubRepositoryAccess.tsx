import { useQuery } from '@tanstack/react-query'
import clsx from 'clsx'
import type { GitHubRepositoryAccess as Access } from '@ficus/shared'
import { integrationQueries } from '../../queryOptions'
import { ConnectionDisclosure, ConnectionSection } from './ConnectionRow'

type Installation = Access['installations'][number]

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** Whether an installation's line reports something to fix: suspended, unverified or missing a permission. */
const needsAttention = (installation: Installation) =>
  installation.suspended ||
  installation.repositoryCount === null ||
  (installation.repositoryCount !== 0 && (!installation.contentsWrite || !installation.workflowsWrite))

function installationLine(installation: Installation) {
  const count = installation.suspended
    ? 'installation suspended'
    : installation.repositoryCount === null
      ? 'access not verified'
      : `${plural(installation.repositoryCount, 'accessible repository', 'accessible repositories')}`
  const missing =
    installation.suspended || installation.repositoryCount === 0
      ? ''
      : `${!installation.contentsWrite ? ' · Contents: write permission missing' : ''}${!installation.workflowsWrite ? ' · Workflows: write permission missing' : ''}`
  return `${installation.account}: ${count}${missing}`
}

/**
 * Repository access for one GitHub account: one status line that summarizes its installations,
 * which opens onto the per-installation counts. The row offers Grant repository access only when
 * this account is missing access; otherwise the card's own link covers adding repositories.
 */
export function GitHubRepositoryAccess({
  connectionId,
  login,
  usesFicusApp,
}: {
  connectionId: string
  login: string
  usesFicusApp: boolean
}) {
  const access = useQuery(integrationQueries.githubRepositoryAccess(connectionId))
  // Only the first load replaces the results. Background refreshes (window focus, integration
  // changes) keep the last results on screen, so the row neither collapses nor shifts what is below.
  const firstLoad = access.isPending
  const refreshing = access.isFetching && !firstLoad
  const result = access.isError ? undefined : access.data
  const uncertain = access.isError || result?.status === 'unknown'
  const needsAccess = result?.status === 'missing' || result?.personalAccountInstalled === false
  const installationUrl = usesFicusApp
    ? 'https://github.com/apps/ficus-integration/installations/new'
    : 'https://github.com/settings/installations'
  const installations = result?.installations ?? []
  const flagged = installations.filter(needsAttention).length
  const repositories = installations.reduce(
    (total, installation) => total + (installation.suspended ? 0 : (installation.repositoryCount ?? 0)),
    0
  )
  const counts = `${plural(installations.length, 'installation', 'installations')}, ${plural(repositories, 'repository', 'repositories')}`
  return (
    <ConnectionSection
      title="Repository access"
      label={`Repository access for ${login}`}
      action={
        <button
          type="button"
          className="ficus-button ficus-button-ghost -my-1 px-2 py-1 text-xs"
          disabled={access.isFetching}
          aria-busy={access.isFetching}
          onClick={() => void access.refetch()}
        >
          {/* Both labels share one cell, so the button keeps its width while it checks. The hidden
              one is invisible, which also leaves it out of the button's accessible name. */}
          <span className="grid">
            <span className={clsx('col-start-1 row-start-1', refreshing && 'invisible')}>Check again</span>
            <span className={clsx('col-start-1 row-start-1', !refreshing && 'invisible')}>Checking…</span>
          </span>
        </button>
      }
    >
      {firstLoad ? (
        <p role="status" className="text-muted">
          Checking repository access…
        </p>
      ) : (
        <>
          {uncertain && (
            <p role="status" className="text-muted">
              Could not fully verify repository access. Try checking again.
            </p>
          )}
          {result?.status === 'missing' && (
            <p role="status" className="text-status-attention-600 dark:text-status-attention-400">
              Setup needs repository access. Install the App and choose the repositories Ficus can use.
            </p>
          )}
          {result?.personalAccountInstalled === false && (
            <p className="text-status-attention-600 dark:text-status-attention-400">
              The App is not installed on {login}. Repositories and forks owned by this account are not available
              through the App.
            </p>
          )}
          {installations.length > 0 ? (
            <ConnectionDisclosure
              quiet
              defaultOpen={flagged > 0}
              summary={
                <span>
                  {result?.status === 'verified' ? `Verified: ${counts}` : counts}
                  {flagged > 0 && (
                    <span className="text-status-attention-600 dark:text-status-attention-400">
                      {` · ${flagged} ${flagged === 1 ? 'needs' : 'need'} attention`}
                    </span>
                  )}
                </span>
              }
            >
              <ul className="mt-1.5 space-y-1 border-l border-panel-border pl-3" aria-label="Installations">
                {installations.map((installation) => (
                  <li
                    key={installation.account}
                    className={
                      needsAttention(installation)
                        ? 'text-status-attention-600 dark:text-status-attention-400'
                        : 'text-muted'
                    }
                  >
                    {installationLine(installation)}
                  </li>
                ))}
              </ul>
              {result?.status === 'verified' && (
                <p className="mt-1.5 text-muted">
                  Access to a particular repository still depends on its selection and your account’s permissions.
                </p>
              )}
            </ConnectionDisclosure>
          ) : (
            result?.status === 'verified' && <p className="text-muted">Verified.</p>
          )}
          {result && !result.complete && result.status !== 'unknown' && (
            <p className="text-muted">Some installations could not be checked. The list may be incomplete.</p>
          )}
        </>
      )}
      {needsAccess && (
        <>
          <a
            className="ficus-button ficus-button-primary inline-flex px-3 py-1.5 text-xs"
            href={installationUrl}
            target="_blank"
            rel="noreferrer"
          >
            Grant repository access
          </a>
          <p className="text-muted">
            Sign in to the intended GitHub account, grant access, then return here. Reconnecting the account alone does
            not install the App.
          </p>
        </>
      )}
    </ConnectionSection>
  )
}
