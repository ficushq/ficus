// A real fresh runtime for lifecycle tests. Port 0 is deliberately unavailable in managed startup.
import { serve } from './server'
const server = serve(process.argv[2]!, 0, '/', true)
process.once('SIGTERM', () => {
  void server.stop()
})
console.log(server.port)
