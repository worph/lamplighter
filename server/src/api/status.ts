import type { FastifyInstance } from 'fastify'
import { AWAITING_KINDS } from '../activity/index.js'
import type { Db } from '../db/index.js'

/**
 * Open Activity items that wait on a person, by kind. Records (`pushed`, `report`) are left out:
 * they ask for nothing (the same split as the Activity page and the inbox badge).
 */
export function awaitingByKind(db: Db): Record<string, number> {
  const rows = db
    .prepare(`SELECT kind, COUNT(*) AS n FROM activity WHERE state = 'open' AND kind IN (${AWAITING_KINDS.map((k) => `'${k}'`).join(',')}) GROUP BY kind`)
    .all() as { kind: string; n: number }[]
  return Object.fromEntries(rows.map((r) => [r.kind, r.n]))
}

/**
 * A public probe for an uptime monitor: 200 while nothing in Activity waits on a person, 503 as
 * soon as something does. Outside /api/v1 (no gate guard) and opened in the AppShield gate by
 * ALLOWED_PATHS=status, so it carries counts only: no titles, repos or links.
 */
export function registerStatus(f: FastifyInstance, db: Db): void {
  f.get('/status/activity', async (_req, reply) => {
    const by_kind = awaitingByKind(db)
    const awaiting = Object.values(by_kind).reduce((a, b) => a + b, 0)
    reply.header('cache-control', 'no-store')
    return reply.code(awaiting ? 503 : 200).send({ ok: awaiting === 0, awaiting, by_kind })
  })
}
