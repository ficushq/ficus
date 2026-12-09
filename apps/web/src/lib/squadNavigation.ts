export const SQUAD_TABS = [
  { path: 'home', label: 'Home' },
  { path: 'agents', label: 'Chats' },
  { path: 'work', label: 'Work' },
  { path: 'activity', label: 'Activity' },
  { path: 'people', label: 'People' },
  { path: 'workspace', label: 'Workspace' },
  { path: 'memory', label: 'Memory' },
  { path: 'apps', label: 'Apps' },
  { path: 'schedules', label: 'Schedules' },
  { path: 'monitors', label: 'Monitors' },
  { path: 'relationships', label: 'Relationships' },
  { path: 'sharing', label: 'Sharing' },
  { path: 'graph', label: 'Graph' },
  { path: 'settings', label: 'Settings' },
] as const

export const SQUAD_SETTINGS_SECTIONS = [
  { id: 'general', label: 'General' },
  { id: 'context', label: 'Instructions' },
  // How agents write public text: commits, pull requests, review replies, issue comments, channels.
  { id: 'voice', label: 'Voice' },
  // Default workflow, work capacity and merge policies. Old 'workflows' links resolve here.
  { id: 'work', label: 'Work' },
  { id: 'integrations', label: 'Integrations' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'workspace', label: 'Workspace' },
  // Shown only to storage:read holders in the squad (SquadSettingsTab).
  { id: 'storage', label: 'Storage' },
  { id: 'memory', label: 'Memory' },
  { id: 'access', label: 'Remote access' },
] as const

export function resolveSquadSettingsSection(section: string | null, target?: string | null): string {
  if (
    (!section || section === 'general') &&
    ['max-concurrent-work-streams', 'auto-park-grace-minutes', 'default-workflow'].includes(target ?? '')
  )
    return 'work'
  if (
    (!section || section === 'integrations') &&
    ['sandbox-github-identity', 'git-author-name', 'git-author-email'].includes(target ?? '')
  )
    return 'workspace'
  if ((!section || section === 'general') && target === 'host-workspace-directory') return 'workspace'
  return (
    (
      {
        policies: 'work',
        workflows: 'work',
        sandbox: 'workspace',
        environment: 'workspace',
        ssh: 'access',
        'remote-hosts': 'access',
      } as Record<string, string>
    )[section ?? ''] ??
    section ??
    'general'
  )
}

export const PRIMARY_SQUAD_TABS = new Set(['home', 'agents', 'work', 'activity', 'workspace', 'apps'])
