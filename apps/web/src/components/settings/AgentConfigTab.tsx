import { useQuery } from '../../reactQueryHooks'
import { queries } from '../../queryOptions'
import { usePermissions } from '../../hooks/usePermissions'
import { FormSkeleton } from '../loading/Skeleton'
import { NumberSetting } from './FeaturesSection'

export const COMPACTION_CEILING_SETTING = 'COMPACTION_CEILING_TOKENS'

/**
 * The Config tab under Settings → Work → Agents: instance-wide agent settings.
 * Today that is the hard compaction ceiling, which the server validates and
 * applies to running agents at their next compaction check.
 */
export function AgentConfigTab() {
  const { can } = usePermissions()
  const canRead = can('settings:read')
  const settings = useQuery({ ...queries.settings.list(), enabled: canRead })
  if (!canRead) return <p className="text-sm text-muted">Requires the settings:read permission.</p>
  if (settings.isLoading) return <FormSkeleton label="Loading agent settings" sections={1} />
  if (settings.isError)
    return (
      <p role="alert" className="text-sm text-status-danger-600 dark:text-status-danger-400">
        Unable to load agent settings.
      </p>
    )
  const ceiling = settings.data?.find((item) => item.key === COMPACTION_CEILING_SETTING)
  // Absent on a server that predates the setting.
  if (!ceiling) return <p className="text-sm text-muted">This server has no agent settings to change.</p>
  return (
    <div data-setting-target="compaction-ceiling" className="ficus-section py-5">
      <NumberSetting
        setting={ceiling}
        label="Compaction ceiling (tokens)"
        canWrite={can('settings:write')}
        min={100_000}
      />
    </div>
  )
}
