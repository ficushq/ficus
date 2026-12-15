// A real fresh runtime for lifecycle tests. Port 0 is deliberately unavailable in managed startup.
import { serve } from './server'

// Keep even a regressed build from opening a non-loopback listener on the shared VM.
Bun.serve = new Proxy(Bun.serve, {
  apply(target, receiver, args) {
    if (args[0]?.hostname !== '127.0.0.1') throw new Error('Verification runner attempted a non-loopback bind')
    return Reflect.apply(target, receiver, args)
  },
})
const server = serve(process.argv[2]!, 0, '/', true)
process.once('SIGTERM', () => {
  void server.stop()
})
console.log(server.port)
