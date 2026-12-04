import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { FastifyInstance } from 'fastify'

/** /api/v1 routes that authenticate each call themselves (per-session tokens). */
const OWN_AUTH = new Set(['/api/v1/ws/:tool', '/api/v1/mcp/workspace'])

const TTL_MS = 10_000

function bare(addr: string | undefined): string {
  return (addr ?? '').replace(/^::ffff:/i, '')
}

export type Resolve = (host: string) => Promise<string[]>

const dnsResolve: Resolve = async (host) => (await lookup(host, { all: true })).map((a) => bare(a.address))

/**
 * The admin REST API has no login of its own: the gate (AppShield) owns access. The backend still
 * sits on the shared network, where other containers (the claude-code agent among them) could call
 * it directly. With `hosts` set, an /api/v1 request is served only when the TCP peer is one of those
 * hosts — the socket address, never X-Forwarded-For. Unset (local dev): no restriction.
 */
export function registerGateGuard(f: FastifyInstance, hosts: string[] | undefined, resolve: Resolve = dnsResolve): void {
  if (!hosts?.length) return
  const cache = new Map<string, { addrs: string[]; at: number }>()
  const addrsOf = async (host: string): Promise<string[]> => {
    if (isIP(host)) return [bare(host)]
    const hit = cache.get(host)
    if (hit && Date.now() - hit.at < TTL_MS) return hit.addrs
    const addrs = await resolve(host).catch(() => [] as string[])
    cache.set(host, { addrs, at: Date.now() })
    return addrs
  }

  f.addHook('onRequest', async (req, reply) => {
    const route = req.routeOptions.url
    if (!route || !route.startsWith('/api/v1/') || OWN_AUTH.has(route)) return
    const from = bare(req.socket.remoteAddress)
    for (const host of hosts) if (from && (await addrsOf(host)).includes(from)) return
    reply.code(403).send({ error: 'the admin API is served through the gate only' })
    return reply
  })
}
