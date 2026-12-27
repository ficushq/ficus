// `docker compose up -d` for the development stack, with the PostgreSQL image
// that matches the data already in its volume. Extra arguments go to compose.
import { instanceNames, DEFAULT_INSTANCE } from '../apps/cli/src/local-server/instance'
import { postgresImage, volumePostgresMajor } from '../apps/cli/src/local-server/postgres'
import { defaultRunner, type Runner } from '../apps/cli/src/local-server/runner'

export async function composeUp(runner: Runner, args: string[], env: Record<string, string | undefined>) {
  let image = env.FICUS_POSTGRES_IMAGE
  if (!image) {
    // A new volume leaves the choice to docker-compose.yml.
    const major = await volumePostgresMajor(runner, instanceNames(DEFAULT_INSTANCE).volume, { inherit: true })
    if (major !== undefined) image = postgresImage(major)
  }
  return runner(['docker', 'compose', 'up', '-d', ...args], {
    inherit: true,
    env: image ? { FICUS_POSTGRES_IMAGE: image } : {},
  })
}

if (import.meta.main) {
  try {
    process.exitCode = (await composeUp(defaultRunner, process.argv.slice(2), process.env)).code
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
