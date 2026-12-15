/**
 * box-provision.sh --remove's exit status when the box user still had logind
 * sessions or processes at the end of its bounded wait (`BOX_SESSIONS_REMAIN_EXIT`).
 * The script then did not run `userdel` (it archived nothing unless only the
 * check after the archive failed): deleting an
 * account under a session that is still closing wedged systemd-logind and every
 * new SSH login on the host (2026-12-15). Running the removal again is safe.
 */
export const BOX_SESSIONS_REMAIN_EXIT_CODE = 76

export class BoxSessionsRemainError extends Error {
  constructor(
    readonly unixUser: string,
    readonly machineName: string,
    /** The script's stderr, including its FICUS_BOX_SESSIONS_REMAIN line. */
    readonly diagnostics: string
  ) {
    super(
      `box-provision --remove kept user ${unixUser} on machine ${machineName}: it still has logind sessions ` +
        `or processes, so the account was not deleted (retry the removal): ${diagnostics.trim()}`
    )
    this.name = 'BoxSessionsRemainError'
  }
}
