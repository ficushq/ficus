import type { AgentStatus } from './types'

/** Agent whose personal box home a storage folder measures. Dates are ISO strings. */
export interface StorageAgent {
  id: string
  /** Display label (purpose · name, else name, else type). */
  label: string
  agentTypeId: string
  status: AgentStatus
  lastMessageAt: string | null
  dormantAt: string | null
  createdAt: string | null
  /** An operator asked to remove this dormant agent now; the background sweep has not finished yet. */
  removalPending?: boolean
  /** The last "remove now" request for this dormancy was given up after repeated failures. */
  removalError?: string
  /**
   * Backs a Slack, Discord or Telegram conversation. Never removed: dormant retention (or
   * "remove now") only frees its storage, and a new channel message wakes it again.
   */
  channelBound?: boolean
  /** A dormant channel-bound agent whose storage was already freed in this dormancy. */
  storageReclaimed?: boolean
}

/** Read-only, approximate allocated-byte accounting for VM sandbox machines. */
export interface StorageFolder {
  name: string
  path: string
  /** Measured allocation, or null when no part of this directory was measured. */
  bytes: number | null
  status: 'available' | 'partial' | 'unavailable'
  children: StorageFolder[]
  /** Top-level box homes only. Absent on snapshots saved before agent attribution. */
  kind?: 'squad-workspace' | 'agent'
  /** Present on agent box homes whose agent still exists. */
  agent?: StorageAgent
  /** Top-level box homes: when this value was measured (ISO). Absent before incremental scanning. */
  measuredAt?: string
  /** Top-level box homes: measured in the current pass, or carried over from a previous pass. */
  freshness?: 'current' | 'previous'
  /**
   * Top-level box homes: true when bytes came from one measurement of the whole home (a file
   * hard-linked into several folders counted once); false when it is the sum of separately measured
   * folders, where such a file may be counted more than once. Absent before exact totals.
   */
  totalExact?: boolean
  /** Top-level box homes: change against an earlier retained measurement. */
  growth?: StorageGrowth
}

/** Change in measured bytes since an earlier measurement (negative when it shrank). */
export interface StorageGrowth {
  bytes: number
  /** When the earlier measurement was taken (ISO). */
  since: string
}

/** Progress of a machine's continuous, incremental storage scan. */
export interface StorageScanProgress {
  /** running: a pass is measuring; idle: waiting for the next pass. */
  state: 'running' | 'idle'
  /** Pass number, increasing per machine. */
  generation: number
  passStartedAt: string
  /** When the most recent complete pass finished, if any. */
  lastCompletedAt: string | null
  /** Box homes fully measured in this pass. */
  measuredHomes: number
  /** Box homes queued in this pass. */
  totalHomes: number
}

export interface StorageSquad {
  id: string
  name: string
  bytes: number | null
  status: 'available' | 'partial' | 'unavailable'
  folders: StorageFolder[]
  /** False when any of its box homes' totals is approximate (see StorageFolder.totalExact). */
  totalExact?: boolean
  /** Sum of the box homes' growth, since the earliest of their baselines. */
  growth?: StorageGrowth
}

/**
 * What the machine's own cleanup of its shared Nix store last found
 * (docs/wiki/machines/nix-store-cleanup.md). Sizes are null when that run could not measure them.
 */
export interface NixStoreStatus {
  /** `dry-run` (the default) only reports; `auto` also deletes. */
  mode: 'dry-run' | 'auto'
  /** How the last run ended; only `cleaned` and `partial` deleted packages. */
  result:
    | 'dry-run'
    | 'below-threshold'
    | 'too-little'
    | 'incomplete'
    | 'busy'
    | 'cleaned'
    | 'partial'
    | 'interrupted'
    | 'failed'
  /** When the last run ended (ISO). */
  checkedAt: string
  /** Size and number of all packages in the store. */
  bytes: number | null
  paths: number | null
  /** Packages nothing on the machine needs. */
  unusedBytes: number | null
  unusedPaths: number | null
  /** The part of the unused packages that has been unused long enough to delete. */
  readyBytes: number | null
  /** The last run that deleted packages, or null when none has. */
  lastCleanup: { at: string; freedBytes: number; paths: number } | null
  /** What could not be read in the last run (at most five), each naming the box or path; nothing is deleted then. */
  incomplete: string[]
  /** How many such problems there were in all. */
  incompleteCount: number
  /**
   * The largest unused packages, all versions of a name together. `mentionedIn` lists up to three
   * homes with a file that names one without keeping it, such as a project's JSON configuration.
   */
  largestUnused: Array<{ name: string; bytes: number; paths: number; mentionedIn: string[] }>
  /** False when not every file that could mention a package was read in time. */
  mentionsComplete: boolean
  /** Archives of removed boxes kept on the machine. */
  boxArchives: { count: number; bytes: number }
}

export interface StorageMachine {
  id: string
  name: string
  status: 'available' | 'partial' | 'unavailable'
  usedBytes: number | null
  totalBytes: number | null
  squads: StorageSquad[]
  unattributedBytes: number | null
  /** When usedBytes/totalBytes were read (ISO). */
  diskMeasuredAt?: string | null
  /** Change in used disk bytes since an earlier reading. */
  diskGrowth?: StorageGrowth
  /** Absent until the machine's Nix store cleanup has run and a scan has read its result. */
  nixStore?: NixStoreStatus
  scan?: StorageScanProgress
  diagnostics?: {
    exitCode: number | null
    reasons: Array<
      | 'scan_timeout'
      | 'permission_denied'
      | 'scan_failed'
      | 'incomplete_output'
      | 'missing_home_totals'
      | 'disk_usage_unavailable'
      | 'ssh_timeout'
      | 'ssh_failed'
      | 'machine_not_ready'
    >
    expectedHomes: number
    measuredHomes: number
    missingHomes: string[]
  }
}

export interface StorageSnapshot {
  monitoring?: StorageMonitoring
  /** AGENT_DORMANT_RETENTION_DAYS at read time: dormant agents are removed this long after dormantAt. */
  dormantRetentionDays?: number
  warnings?: StorageWarning[]
  supported: boolean
  scanning: boolean
  scannedAt: string | null
  error: string | null
  machines: StorageMachine[]
}

/** A machine's warning level holds until usage drops this many percentage points below it. */
export const STORAGE_ALERT_HYSTERESIS_POINTS = 3

export interface StorageWarning {
  machineId: string
  machineName: string
  percent: number
  threshold: number
  measuredAt: string
  stale: boolean
}

export interface StorageMonitoring {
  intervalHours: number
  alertsEnabled: boolean
  thresholds: number[]
  nextScanAt: string | null
}

export type StorageStatus = Pick<StorageSnapshot, 'supported' | 'scanning' | 'scannedAt' | 'error'> & {
  monitoring: StorageMonitoring
  warnings: StorageWarning[]
}

/**
 * Agent types never offered manual "Make dormant" from the storage view. The same
 * roles automatic dormancy leaves alone, minus consultants (which may be made dormant).
 */
export const STORAGE_DORMANCY_EXEMPT_AGENT_TYPES: readonly string[] = [
  'manager',
  'system-manager',
  'assistant',
  'assistant-worker',
]

/**
 * Default idle threshold, in days, for making idle consultants dormant. Every squad starts
 * with this value (the `squads.consultant_idle_dormancy_days` column default; keep in sync);
 * null there means the squad turned the sweep off.
 */
export const DEFAULT_CONSULTANT_IDLE_DORMANCY_DAYS = 30

/** One source of files Ficus stores on the core host (counted from database rows, not a disk scan). */
export interface StoredFileSource {
  key: string
  label: string
  /** Whether these bytes count toward INBOX_MAX_TOTAL_STORAGE_BYTES. */
  countsTowardQuota: boolean
  bytes: number
}

export interface StoredFilesSquad {
  id: string
  name: string
  bytes: number
  /** Bytes per source key. */
  sources: Record<string, number>
}

export interface StoredFilesSummary {
  sources: StoredFileSource[]
  squads: StoredFilesSquad[]
  /** Files not attributable to a squad (e.g. user or system inbox attachments). */
  unattributed: { bytes: number; sources: Record<string, number> }
  totalBytes: number
  /** Bytes counted against the quota (sources with countsTowardQuota). */
  quotaUsedBytes: number
  quotaBytes: number
}

/** One squad's share of the stored files: per source, only bytes attributed to that squad. */
export interface SquadStoredFiles {
  bytes: number
  sources: StoredFileSource[]
}

/**
 * Scan timing for a machine that holds one of the squad's box homes. Home counts are
 * omitted: they cover every squad on the machine.
 */
export type SquadStorageScan = Pick<StorageScanProgress, 'state' | 'generation' | 'passStartedAt' | 'lastCompletedAt'>

/** The squad's box homes on one machine. Host disk totals and other squads are never included. */
export interface SquadStorageMachine {
  id: string
  name: string
  /** Only this squad: its workspace box and its agents' box homes on this machine. */
  storage: StorageSquad
  scan?: SquadStorageScan
}

/**
 * GET /api/squads/:id/storage (storage:read in that squad). The latest persisted storage
 * measurements filtered to one squad, plus its stored files. Read-only: it never starts
 * or requests a scan. It omits everything instance-wide that reveals other tenants'
 * usage: host used/total bytes, unattributed bytes, capacity warnings, other squads,
 * scan home counts and missing-home diagnostics, and the instance attachment quota.
 */
export interface SquadStorageView {
  squad: { id: string; name: string }
  /** False outside the VM runtime: box measurements are unavailable, stored files still count. */
  supported: boolean
  /** A storage pass is running or has been requested on the instance. */
  scanning: boolean
  /** Newest measurement among this squad's box homes (ISO), or null when none is measured yet. */
  scannedAt: string | null
  /** Oldest measurement among this squad's box homes (ISO): how stale the least recent value is. */
  oldestMeasuredAt: string | null
  error: string | null
  monitoring: Pick<StorageMonitoring, 'intervalHours' | 'nextScanAt'>
  /** Dormant agents are removed this many days after dormantAt. */
  dormantRetentionDays: number
  /** Sum of the squad's measured box homes across machines, or null when none is measured. */
  bytes: number | null
  machines: SquadStorageMachine[]
  storedFiles: SquadStoredFiles
}

export interface IdleConsultant {
  id: string
  label: string
  status: AgentStatus
  lastMessageAt: string | null
  createdAt: string
  /** Latest measured size of the consultant's box home, or null when not measured. */
  bytes: number | null
}

export interface IdleConsultantsPreview {
  days: number
  agents: IdleConsultant[]
}

export interface IdleConsultantsDormancyResult {
  dormant: string[]
  deferred: string[]
  skipped: Array<{ id: string; reason: string }>
}

/** Accepted agents are removed in the background by the next dormant-retention sweep ticks. */
export interface RemoveDormantAgentsResult {
  accepted: string[]
  skipped: Array<{ id: string; reason: string }>
}
