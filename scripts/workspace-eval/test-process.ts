// A real fresh runtime for lifecycle tests. Port 0 is deliberately unavailable in managed startup.
import { serve } from './server'
import { loadReviewedBundle } from './bundle'
const server = serve(process.argv[2]!, 0, '/', false, (path, pin, repo) => ({
  job: { bundle: loadReviewedBundle(path, pin, repo) },
  clean: () => {},
}))
process.once('SIGTERM', () => {
  void server.stop()
})
console.log(server.port)
