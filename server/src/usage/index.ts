import type { Db } from '../db/index.js'
import { now } from '../db/index.js'
import type { App } from '../context.js'
import type { Usage } from '../inference/types.js'
import { logEvent } from '../events.js'

/**
 * Token usage: what the model spent, per day, as the backend reported it (Touchstone §25).
 *
 * One `usage` row per model call that does work: every agent session (`drive`, agent = 1, which is
 * also what the hourly budget reads) and every chat answer (agent = 0, kind `chat`, outside the
 * budget). It is **observation, not judgement**: nothing here reaches the scheduler; the budget
 * keeps its own query over the same rows.
 *
 * A call the backend reported nothing for is counted as a call, never as zero tokens: a zero
 * would draw as a cheap day.
 */

export type UsageKind = 'round' | 'author' | 'confirm' | 'arbitrate' | 'chat'
export const USAGE_KINDS: readonly UsageKind[] = ['round', 'author', 'confirm', 'arbitrate', 'chat']

const DAY_MS = 86_400_000
/** The costliest repos and checks the summary lists. */
export const TOP = 10

/** Stores one call's usage. Accounting never fails the call it accounts for. */
export function recordUsage(db: Db, usage: Usage, tag: { kind: UsageKind; roundId?: string; agent: boolean }): void {
  try {
    db.prepare(
      `INSERT INTO usage (at, round_id, agent, kind, tokens_in, tokens_out, cache_read, cache_write, cost_usd, turns, models, wall_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      now(),
      tag.roundId ?? null,
      tag.agent ? 1 : 0,
      tag.kind,
      usage.tokens_in ?? null,
      usage.tokens_out ?? null,
      usage.cache_read ?? null,
      usage.cache_write ?? null,
      usage.cost_usd ?? null,
      usage.turns ?? null,
      usage.models?.length ? JSON.stringify(usage.models) : null,
      usage.wall_ms,
    )
  } catch (err) {
    // Never fail the call, but say so: agent rows are all the hourly budget reads.
    const message = `usage of a ${tag.kind} call not recorded: ${(err as Error).message}`
    try {
      logEvent(db, { level: 'warn', code: 'USAGE_NOT_RECORDED', message, detail: { kind: tag.kind, round: tag.roundId ?? null, agent: tag.agent } })
    } catch {
      console.warn(message)
    }
  }
}

/** One stored row, joined to its round for the repo and check. */
export interface UsageRow {
  at: string
  kind: string | null
  repo_key: string | null
  check_kind: string | null
  tokens_in: number | null
  tokens_out: number | null
  cache_read: number | null
  cache_write: number | null
  cost_usd: number | null
}

export interface UsageDay {
  /** `YYYY-MM-DD`, UTC. */
  day: string
  calls: number
  /** Calls whose backend reported no token counts: not in `in`/`out`. */
  unreported: number
  in: number
  out: number
  cache_read: number
  cost_usd: number
  by_kind: Partial<Record<UsageKind, { in: number; out: number }>>
}

export interface UsageSubject {
  name: string
  calls: number
  in: number
  out: number
  cost_usd: number
}

export interface UsageSummary {
  days: UsageDay[]
  /** The costliest repos and checks in the window, most tokens first. Chat has neither. */
  repos: UsageSubject[]
  checks: UsageSubject[]
  totals: { calls: number; unreported: number; in: number; out: number; cache_read: number; cache_write: number; cost_usd: number }
  /** When a row with token counts was first written, so the page can say where history starts. */
  since: string | null
}

const KINDS = new Set<string>(USAGE_KINDS)

/** One empty bucket per day of the `span` days that end on `at`'s UTC day, oldest first. */
function emptyDays(span: number, at: Date): Map<string, UsageDay> {
  const today = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate())
  const buckets = new Map<string, UsageDay>()
  for (let t = today - (span - 1) * DAY_MS; t <= today; t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10)
    buckets.set(day, { day, calls: 0, unreported: 0, in: 0, out: 0, cache_read: 0, cost_usd: 0, by_kind: {} })
  }
  return buckets
}

/** Folds a row with token counts into its day, its kind and the totals (its call is already counted). */
function addRow(b: UsageDay, totals: UsageSummary['totals'], r: UsageRow): void {
  const tin = r.tokens_in ?? 0
  const tout = r.tokens_out ?? 0
  const cost = r.cost_usd ?? 0
  b.in += tin
  b.out += tout
  b.cache_read += r.cache_read ?? 0
  b.cost_usd += cost
  const kind = (r.kind && KINDS.has(r.kind) ? r.kind : 'round') as UsageKind
  const k = (b.by_kind[kind] ??= { in: 0, out: 0 })
  k.in += tin
  k.out += tout
  totals.in += tin
  totals.out += tout
  totals.cache_read += r.cache_read ?? 0
  totals.cache_write += r.cache_write ?? 0
  totals.cost_usd += cost
}

/** Pure: rows in, the per-day summary out. Every day of the window gets a bucket, empty ones too. */
export function summarizeUsage(rows: readonly UsageRow[], days: number, at: Date, since: string | null = null): UsageSummary {
  const span = Math.max(1, Math.min(365, Math.floor(days) || 1))
  const buckets = emptyDays(span, at)
  const totals = { calls: 0, unreported: 0, in: 0, out: 0, cache_read: 0, cache_write: 0, cost_usd: 0 }
  const repos = new Map<string, UsageSubject>()
  const checks = new Map<string, UsageSubject>()
  const add = (m: Map<string, UsageSubject>, name: string, r: UsageRow) => {
    const s = m.get(name) ?? { name, calls: 0, in: 0, out: 0, cost_usd: 0 }
    s.calls += 1
    s.in += r.tokens_in ?? 0
    s.out += r.tokens_out ?? 0
    s.cost_usd += r.cost_usd ?? 0
    m.set(name, s)
  }

  for (const r of rows) {
    const b = buckets.get(String(r.at).slice(0, 10))
    if (!b) continue
    b.calls += 1
    totals.calls += 1
    if (r.tokens_in === null && r.tokens_out === null) {
      b.unreported += 1
      totals.unreported += 1
      continue
    }
    addRow(b, totals, r)
    if (r.repo_key) add(repos, r.repo_key, r)
    if (r.check_kind) add(checks, r.check_kind, r)
  }

  const top = (m: Map<string, UsageSubject>) => [...m.values()].sort((a, b) => b.in + b.out - (a.in + a.out)).slice(0, TOP)
  return { days: [...buckets.values()], repos: top(repos), checks: top(checks), totals, since }
}

/** `GET /api/v1/usage?days=N[&repo=]`: the window's rows, summarized. A repo filter drops chat. */
export function usageSummary(app: App, opts: { days?: number; repo?: string } = {}): UsageSummary {
  const days = Math.max(1, Math.min(365, Math.floor(opts.days ?? 30) || 30))
  const at = new Date()
  const from = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()) - (days - 1) * DAY_MS).toISOString()
  const rows = app.db
    .prepare(
      `SELECT u.at, COALESCE(u.kind, r.kind) AS kind, r.repo_key, r.check_kind,
              u.tokens_in, u.tokens_out, u.cache_read, u.cache_write, u.cost_usd
         FROM usage u LEFT JOIN rounds r ON r.id = u.round_id
        WHERE u.at >= ? ${opts.repo ? 'AND r.repo_key = ?' : ''}`,
    )
    .all(...(opts.repo ? [from, opts.repo] : [from])) as UsageRow[]
  const first = app.db.prepare('SELECT MIN(at) AS at FROM usage WHERE tokens_in IS NOT NULL OR tokens_out IS NOT NULL').get() as { at: string | null }
  return summarizeUsage(rows, days, at, first.at)
}
