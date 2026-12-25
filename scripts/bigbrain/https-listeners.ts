/** Who listens on HTTPS during the containment acceptance run (linux-acceptance.ts, CI only).
 *
 * Some hosted runners come with a listener of their own on :443 (seen: the image's
 * egress-outbound-proxy.service on 127.0.0.2). Only a socket that already existed before the job
 * created anything may be left out of the verdict. It is recognised by the kernel's socket cookie,
 * never by address or process name, so a listener opened later is judged wherever it listens. */

/** `ss` arguments for both the recording made at the start of the job (ci.yml) and every later read:
 * -e prints the inode, the socket cookie and the owning cgroup. */
export const HTTPS_LISTENERS_ARGV = ['/usr/bin/ss', '-Htlnpe', 'sport = :443']
const EXPECTED_ADDRESS = '127.0.0.1:443'

interface Listener {
  line: string
  address: string
  processes: string[]
  /** Address, inode and cookie of this one socket; null when ss did not print them. */
  identity: string | null
  cgroup: string
}

function parse(ss: string): Listener[] {
  return ss
    .split('\n')
    .map((line) => line.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .map((line) => {
      const address = line.split(' ')[3] ?? ''
      const inode = / ino:(\d+)/.exec(line)?.[1]
      const cookie = / sk:([0-9a-f]+)/.exec(line)?.[1]
      return {
        line,
        address,
        processes: [...line.matchAll(/\("([^"]*)",pid=\d+/g)].map((match) => match[1]!),
        identity: inode && cookie ? `${address} ${inode} ${cookie}` : null,
        cgroup: / cgroup:(\S+)/.exec(line)?.[1] ?? '',
      }
    })
}

/** Caddy and Ficus units are judged even if the recording was wrongly made after they started. */
const isOurs = (listener: Listener) =>
  listener.processes.includes('caddy') || /\/(caddy|ficus-[^/]*)\.service(\/|$)/.test(listener.cgroup)

/** `before` and `now` are `ss` output. Every listener not left out must be Caddy on loopback. */
export function judgeHttpsListeners(before: string, now: string) {
  const known = new Set(parse(before).flatMap((listener) => listener.identity ?? []))
  const excluded: string[] = []
  const strays: string[] = []
  let caddyOnLoopback = false
  for (const listener of parse(now)) {
    if (listener.identity && known.has(listener.identity) && !isOurs(listener)) excluded.push(listener.line)
    else if (
      listener.address === EXPECTED_ADDRESS &&
      listener.processes.length > 0 &&
      listener.processes.every((name) => name === 'caddy')
    )
      caddyOnLoopback = true
    else strays.push(listener.line)
  }
  return { ok: caddyOnLoopback && strays.length === 0, caddyOnLoopback, strays, excluded }
}
