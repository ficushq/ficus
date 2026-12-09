import { useMutation, useQuery, useQueryClient } from '../../reactQueryHooks'
import { queries } from '../../queryOptions'
import { queryKeys } from '../../queryKeys'
import { usePermissions } from '../../hooks/usePermissions'
import { useSettingsApi } from './settingsApi'

export const PERSON_SUMMARIES_SETTING = 'PERSON_SUMMARIES_ENABLED'

/**
 * The instance switch for People summaries (each person's focus on a squad's People tab), which run
 * on the Lite tier.
 * `usableCandidates` is the tier's signed-in, usable models (undefined when unknown): with none,
 * no summaries are written, so say so beside the switch while leaving the saved preference alone.
 */
export function PersonSummariesSetting({ usableCandidates }: { usableCandidates?: string[] }) {
  const { can } = usePermissions()
  const client = useQueryClient()
  const { setSetting } = useSettingsApi()
  const settings = useQuery({ ...queries.settings.list(), enabled: can('settings:read') })
  const update = useMutation({
    mutationFn: (enabled: boolean) => setSetting(PERSON_SUMMARIES_SETTING, String(enabled)),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: queryKeys.settings.all })
      // Saved summaries come and go with the switch (the server leaves them out while it is off).
      void client.invalidateQueries({ queryKey: queryKeys.squads.all })
    },
  })
  const setting = settings.data?.find((item) => item.key === PERSON_SUMMARIES_SETTING)
  if (!setting) return null
  const enabled = setting.value === 'true'
  return (
    <div className="mt-4 space-y-1">
      <label className="flex items-center justify-between gap-4 text-sm font-medium text-primary">
        People summaries
        <input
          type="checkbox"
          role="switch"
          checked={enabled}
          disabled={!can('settings:write') || update.isPending}
          onChange={(event) => update.mutate(event.target.checked)}
        />
      </label>
      <p className="text-sm text-muted">
        Write a short summary of what each person is working on in a squad, from their own chats and decisions there,
        and show it on the squad&apos;s People tab. Each update is one small call to the Lite model tier, at most every
        15 minutes per active person; turning this off stops them and hides the summaries already written.
      </p>
      {enabled && usableCandidates?.length === 0 && (
        <p className="text-sm text-status-warning-600 dark:text-status-warning-400">
          No Lite model is signed in, so no summaries are written. Sign in to a provider in the Lite tier (Settings →
          Agents) to use them.
        </p>
      )}
      {update.error && (
        <p role="alert" className="text-sm text-status-danger-600 dark:text-status-danger-400">
          {update.error.message}
        </p>
      )}
    </div>
  )
}
