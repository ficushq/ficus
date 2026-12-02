// Dependency-free so the host runtime env can use it without importing the DB-backed resolver.
/**
 * The last-resort author, used only for a half of the identity that nothing
 * else resolved (squad metadata, the GIT_USER_* secrets, the GitHub
 * connection, the Core host's git config). Without it a box on an install with
 * no GitHub connection and no git config cannot commit at all ("Author
 * identity unknown"). The email is on a domain Ficus controls, so nobody else
 * can claim those commits.
 */
export const FICUS_FALLBACK_GIT_IDENTITY = {
  gitUserName: 'Ficus',
  gitUserEmail: 'ficus@noreply.ficus.sh',
} as const
