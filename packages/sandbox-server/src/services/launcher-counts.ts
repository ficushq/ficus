import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { WorkloadCgroups } from './workload-cgroup'

/** A read-only local socket, separate from executor auth. Only the box user can enter its directory. */
export async function serveLauncherCounts(home: string, workloads: WorkloadCgroups) {
  const dir = join(home, '.ficus/runtime/launcher-counts')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const unix = join(dir, 'counts.sock')
  await rm(unix, { force: true }) // stale socket after a server restart
  return Bun.serve({
    unix,
    fetch(req) {
      const name = new URL(req.url).pathname.slice(1)
      const count = req.method === 'GET' ? workloads.launcherOomdCount(name) : undefined
      return count === undefined ? new Response(null, { status: 404 }) : new Response(String(count))
    },
  })
}
