import type { Db } from '../db/index.js'
import { newId, now } from '../db/index.js'
import { BLOCKED_SQL, blockedFindings } from '../findings/index.js'

export type ActivityKind = 'proposal-ready' | 'branch-open' | 'pr-open' | 'pushed' | 'held' | 'report' | 'alert'

/**
 * Why an approval item asks: the check does not auto-submit, neither CI nor tests ran on the fix
 * (what a standing answer can cover, §9.3), its CI timed out or could not be read, or auto-submit
 * could not deliver it.
 */
export type AskReason = 'approval' | 'untested' | 'ci-unread' | 'delivery'

export interface ActivityRow {
  id: string
  kind: ActivityKind
  repo_key: string | null
  ref_id: string | null
  title: string
  body: string
  url: string | null
  sensitive: number
  state: 'open' | 'resolved'
  resolution: string | null
  reason: string | null
  /** Why an approval item asks a person. */
  ask: AskReason | null
  /** Who resolved it: a person, `mcp`, `auto` (auto-submit) or a standing answer; null when its cause went away. */
  resolved_by: string | null
  created_at: string
  resolved_at: string | null
}

export function addItem(
  db: Db,
  i: { kind: ActivityKind; repo?: string; ref?: string; title: string; body?: string; url?: string; sensitive?: boolean; ask?: AskReason },
): ActivityRow {
  const id = newId('a')
  db.prepare('INSERT INTO activity (id, kind, repo_key, ref_id, title, body, url, sensitive, ask, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, i.kind, i.repo ?? null, i.ref ?? null, i.title, i.body ?? '', i.url ?? null, i.sensitive ? 1 : 0, i.ask ?? null, now(),
  )
  return getItem(db, id)!
}

export function getItem(db: Db, id: string): ActivityRow | undefined {
  return db.prepare('SELECT * FROM activity WHERE id = ?').get(id) as ActivityRow | undefined
}

export function openItemFor(db: Db, refId: string): ActivityRow | undefined {
  return db.prepare("SELECT * FROM activity WHERE ref_id = ? AND state = 'open' ORDER BY created_at DESC LIMIT 1").get(refId) as ActivityRow | undefined
}

export function resolveItem(db: Db, id: string, resolution: string, reason?: string, by?: string): void {
  db.prepare("UPDATE activity SET state = 'resolved', resolution = ?, reason = ?, resolved_by = ?, resolved_at = ? WHERE id = ? AND state = 'open'").run(resolution, reason ?? null, by ?? null, now(), id)
}

export function resolveFor(db: Db, refId: string, resolution: string, reason?: string, by?: string): void {
  db.prepare("UPDATE activity SET state = 'resolved', resolution = ?, reason = ?, resolved_by = ?, resolved_at = ? WHERE ref_id = ? AND state = 'open'").run(resolution, reason ?? null, by ?? null, now(), refId)
}

/** Whether an alert with this code is open (for this repo, when it is a repo's alert). */
export function hasOpenAlert(db: Db, code: string, repo?: string): boolean {
  return !!db.prepare("SELECT id FROM activity WHERE kind = 'alert' AND ref_id = ? AND state = 'open' AND repo_key IS ?").get(code, repo ?? null)
}

/**
 * One open alert per code (and repo), so an outage is one item rather than one per round. A
 * repo's alert (`repo` set) shows on that repo's page and counts toward its attention cap.
 * A `job.<check>` alert reports the latest failed job: a later failure takes over its title, body
 * and time, so `recoverJobAlerts` waits for a job of that kind that ended well after it.
 */
export function openAlert(db: Db, code: string, title: string, body: string, repo?: string): void {
  if (code.startsWith('job.')) {
    const open = db.prepare("SELECT id FROM activity WHERE kind = 'alert' AND ref_id = ? AND state = 'open' AND repo_key IS ?").get(code, repo ?? null) as { id: string } | undefined
    if (open) {
      db.prepare('UPDATE activity SET title = ?, body = ?, created_at = ? WHERE id = ?').run(title, body, now(), open.id)
      return
    }
  }
  if (!hasOpenAlert(db, code, repo)) addItem(db, { kind: 'alert', ref: code, title, body, repo })
}

/** Close the open alerts with these codes (box-wide ones when `repo` is not given): their cause is gone. */
export function resolveAlerts(db: Db, codes: string[], resolution: string, reason: string, repo?: string, by?: string): number {
  if (!codes.length) return 0
  return db
    .prepare(`UPDATE activity SET state = 'resolved', resolution = ?, reason = ?, resolved_by = ?, resolved_at = ? WHERE kind = 'alert' AND state = 'open' AND repo_key IS ? AND ref_id IN (${codes.map(() => '?').join(',')})`)
    .run(resolution, reason, by ?? null, now(), repo ?? null, ...codes).changes
}

/** The job a `job.<check>` alert's title names ("A author job failed"). */
const JOB_OF_TITLE = /^A (round|author|arbitrate) job failed$/

/**
 * A `job.<check>` alert reports one failed job; it is over once a job of the same kind on the same
 * repo and check has since ended well. Closing it frees the repo's attention cap, which an alert
 * nobody reads would otherwise hold forever. Returns how many were closed.
 */
export function recoverJobAlerts(db: Db): number {
  const open = db
    .prepare("SELECT id, title, repo_key, substr(ref_id, 5) AS check_kind, created_at FROM activity WHERE kind = 'alert' AND state = 'open' AND ref_id LIKE 'job.%' AND repo_key IS NOT NULL")
    .all() as { id: string; title: string; repo_key: string; check_kind: string; created_at: string }[]
  const later = db.prepare("SELECT 1 FROM rounds WHERE repo_key = ? AND check_kind = ? AND kind = ? AND status = 'done' AND started_at > ? LIMIT 1")
  let n = 0
  for (const a of open) {
    const job = JOB_OF_TITLE.exec(a.title)?.[1]
    if (!job || !later.get(a.repo_key, a.check_kind, job, a.created_at)) continue
    resolveItem(db, a.id, 'recovered', `a later ${job} job on this check succeeded`)
    n++
  }
  return n
}

/** The `ref_id` prefix of a blocked-findings alert; the SQL below derives the check from it. */
export const BLOCKED_PREFIX = 'blocked.'

/** The alert that says a check's findings are blocked after a failed fix (invariant 7). */
export const blockedAlertCode = (check: string) => `${BLOCKED_PREFIX}${check}`

/** How many blocked findings an alert lists by name; the rest are counted. */
const BLOCKED_LISTED = 10

/**
 * A failed fix blocked findings: they wait on a person (retry, perhaps with a note, or dismiss),
 * so they are an item in Action needed. Before, only the repo's lamp said so, and a finding no fix
 * could take sat there for days with nothing asking for it. One alert per repo and check, its
 * text brought up to date by each later failure; `recoverBlockedAlerts` closes it once nothing
 * is blocked any more.
 */
export function alertBlocked(db: Db, repo: string, check: string, reason: string): void {
  const blocked = blockedFindings(db, repo, check)
  if (!blocked.length) return
  const code = blockedAlertCode(check)
  const title = `${blocked.length} ${check} finding(s) blocked after a failed fix`
  const listed = blocked.slice(0, BLOCKED_LISTED).map((f) => `- ${f.title} (${f.id})`)
  if (blocked.length > BLOCKED_LISTED) listed.push(`- and ${blocked.length - BLOCKED_LISTED} more`)
  const body = [
    `Last failure: ${reason.slice(0, 600)}`,
    '',
    'No fix takes these until their code changes:',
    ...listed,
    '',
    'Retry once the cause is gone (the note goes to the next author), or dismiss them (the note is the reason).',
  ].join('\n')
  const open = db.prepare("SELECT id FROM activity WHERE kind = 'alert' AND ref_id = ? AND state = 'open' AND repo_key = ?").get(code, repo) as { id: string } | undefined
  if (open) db.prepare('UPDATE activity SET title = ?, body = ? WHERE id = ?').run(title, body, open.id)
  else addItem(db, { kind: 'alert', ref: code, title, body, repo })
}

/**
 * Findings blocked before blocked-findings alerts existed (0.21.3) never got one: raise it, with
 * the last failed fix's error as the reason. Idempotent: a check with an open alert keeps it.
 */
export function backfillBlockedAlerts(db: Db): number {
  const rows = db
    .prepare(`SELECT DISTINCT repo_key, check_kind FROM findings WHERE ${BLOCKED_SQL}`)
    .all() as { repo_key: string; check_kind: string }[]
  let n = 0
  for (const r of rows) {
    if (hasOpenAlert(db, blockedAlertCode(r.check_kind), r.repo_key)) continue
    const last = db
      .prepare("SELECT error FROM proposals WHERE repo_key = ? AND check_kind = ? AND state IN ('failed','reported') ORDER BY updated_at DESC LIMIT 1")
      .get(r.repo_key, r.check_kind) as { error: string | null } | undefined
    alertBlocked(db, r.repo_key, r.check_kind, last?.error || 'a fix failed')
    n++
  }
  return n
}

/**
 * A `blocked.<check>` alert is over once none of that check's findings on its repo is blocked:
 * retried, dismissed, gone, or their code changed. Returns how many were closed.
 */
export function recoverBlockedAlerts(db: Db): number {
  const open = db
    .prepare("SELECT id, repo_key, substr(ref_id, ?) AS check_kind FROM activity WHERE kind = 'alert' AND state = 'open' AND ref_id LIKE ? AND repo_key IS NOT NULL")
    .all(BLOCKED_PREFIX.length + 1, `${BLOCKED_PREFIX}%`) as { id: string; repo_key: string; check_kind: string }[]
  let n = 0
  for (const a of open) {
    if (blockedFindings(db, a.repo_key, a.check_kind).length) continue
    resolveItem(db, a.id, 'recovered', 'no finding of this check is blocked any more')
    n++
  }
  return n
}

/**
 * The check an item is about, derived rather than stored: a proposal's or a round's check, or the
 * check a `job.<check>` or `blocked.<check>` alert names. Null for box-wide alerts (inference, sandbox, a forge).
 */
const CHECK_OF = `COALESCE(
  (SELECT check_kind FROM proposals WHERE id = activity.ref_id),
  (SELECT check_kind FROM rounds WHERE id = activity.ref_id),
  CASE WHEN activity.kind = 'alert' AND activity.ref_id LIKE 'job.%' THEN substr(activity.ref_id, 5)
       WHEN activity.kind = 'alert' AND activity.ref_id LIKE '${BLOCKED_PREFIX}%' THEN substr(activity.ref_id, ${BLOCKED_PREFIX.length + 1}) END)`

/** What an item's `ref_id` names: a report is a round's, or (delivery auto, §9.2) a reported proposal's. */
const REF_KIND = `CASE
  WHEN EXISTS (SELECT 1 FROM proposals WHERE id = activity.ref_id) THEN 'proposal'
  WHEN EXISTS (SELECT 1 FROM rounds WHERE id = activity.ref_id) THEN 'round' END`

export type ListedItem = ActivityRow & { check_kind: string | null; ref_kind: 'proposal' | 'round' | null }

export function listItems(db: Db, f: { state?: 'open' | 'resolved'; repo?: string; check?: string; limit?: number } = {}): ListedItem[] {
  const where: string[] = []
  const args: unknown[] = []
  if (f.state) where.push('state = ?'), args.push(f.state)
  if (f.repo) where.push('repo_key = ?'), args.push(f.repo)
  if (f.check) where.push(`${CHECK_OF} = ?`), args.push(f.check)
  return db
    .prepare(`SELECT activity.*, ${CHECK_OF} AS check_kind, ${REF_KIND} AS ref_kind FROM activity ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`)
    .all(...args, Math.min(f.limit ?? 200, 1000)) as ListedItem[]
}

/**
 * What counts toward a repo's attention cap: items that wait on a person. A `pushed` item is a
 * record of what already landed (with a Revert action), not a decision, so it does not hold back
 * the next fix; neither does a report.
 */
export const AWAITING_KINDS = ['proposal-ready', 'branch-open', 'pr-open', 'held', 'alert'] as const

export function openCount(db: Db, repo: string): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM activity WHERE repo_key = ? AND state = 'open' AND kind IN (${AWAITING_KINDS.map((k) => `'${k}'`).join(',')})`).get(repo) as { n: number }).n
}

/** What the model proposed beside what the person decided — the raw material for tightening policy. */
export function recordOverride(db: Db, o: { activity?: string; proposed: unknown; decided: unknown; reason?: string }): void {
  db.prepare('INSERT INTO overrides (id, activity_id, proposed, decided, reason, at) VALUES (?, ?, ?, ?, ?, ?)').run(
    newId('o'), o.activity ?? null, JSON.stringify(o.proposed), JSON.stringify(o.decided), o.reason ?? null, now(),
  )
}
