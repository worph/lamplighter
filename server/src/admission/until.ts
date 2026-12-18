import type { App } from '../context.js'
import { now } from '../db/index.js'
import { logEvent } from '../events.js'
import { openCount } from '../activity/index.js'
import { IN_FLIGHT_SQL } from '../delivery/index.js'
import { anchorPath, BLOCKED_SQL, decide, parseJson, untilKind, type FindingRow, type Lead, type Until, type UntilKind } from '../findings/index.js'
import { getRepo, settingsFor, type RepoRow } from '../repos/registry.js'
import { enqueueRound } from '../scheduler/index.js'
import { reopenHeld } from './index.js'

/**
 * Not now, until (§6.6, D13): every deferral names what it waits for, and comes back to the arbiter
 * when that happens, whether or not a round raises it again. A deferral that waits only for a date
 * comes back then only if its input or its check moved (R6). One sweep checks every condition, so
 * it does not matter which path moved the finding it waited for (a landing, a gone sweep, a
 * dismissal, a rejected fix). It also moves duplicates with their twin.
 */

const DAY_MS = 86_400_000
/** The backstop no deferral outlives: a deferral is judged again at the latest after this many days. */
export const MAX_WAIT_DAYS = 30

const SETTLED = new Set(['fixed', 'gone', 'dismissed'])
const CITED_ID = /\bf_[A-Za-z0-9_-]+/g

/** Every arbiter deferral carries a date: its own, or the check's cadence capped at `MAX_WAIT_DAYS`. */
export function withBackstop(u: Until, cadenceDays: number, from = Date.now()): Until {
  if (u.date) return u
  return { ...u, date: new Date(from + Math.min(cadenceDays, MAX_WAIT_DAYS) * DAY_MS).toISOString().slice(0, 10) }
}

/** A held finding with the decision that put it aside. */
export interface Held {
  f: FindingRow
  by: string
  decision: string
  rationale: string
  precedents: string[]
  until?: Until
  at: string
  /** The finding's input and its check's revision when it was put aside. */
  input: string
  revision: number
}

/**
 * Whether what a held finding is about moved since it was put aside: its input (the files it
 * anchors to) or its check's revision. A deferral that waits only for a date comes back on that
 * date only if so (study R6): judging the same thing again on the same input defers it again, or
 * admits what was deferred for no new reason, and either way a lamp moves with no change.
 */
export function inputMoved(app: App, h: Held): boolean {
  return h.f.input_hash !== h.input || (app.checks.get(h.f.check_kind)?.revision ?? 0) > h.revision
}

/** Deferred and declined findings with their latest decision. */
export function heldFindings(app: App, repo?: string): Held[] {
  const rows = app.db
    .prepare(
      `SELECT f.*, d.by AS d_by, d.decision AS d_decision, d.rationale AS d_rationale, d.precedents AS d_precedents, d.until AS d_until, d.at AS d_at,
              d.input_hash AS d_input, d.check_revision AS d_revision
         FROM findings f JOIN decisions d ON d.id = (SELECT id FROM decisions WHERE finding_id = f.id ORDER BY at DESC, rowid DESC LIMIT 1)
        WHERE f.state IN ('deferred','declined') ${repo ? 'AND f.repo_key = ?' : ''}`,
    )
    .all(...(repo ? [repo] : [])) as (FindingRow & { d_by: string; d_decision: string; d_rationale: string; d_precedents: string; d_until: string | null; d_at: string; d_input: string; d_revision: number })[]
  return rows.map(({ d_by, d_decision, d_rationale, d_precedents, d_until, d_at, d_input, d_revision, ...f }) => ({
    f, by: d_by, decision: d_decision, rationale: d_rationale, precedents: parseJson<string[]>(d_precedents) ?? [], until: parseJson<Until>(d_until), at: d_at,
    input: d_input, revision: d_revision,
  }))
}

/**
 * The repo can take more work: nothing waiting, nothing in flight, under its attention cap (§8.3).
 * A finding a failed fix blocked is not waiting on the pipeline but on a person (its alert counts
 * toward the cap instead): counting it here held every capacity deferral of its repo until the
 * backstop date, however long the person took.
 */
export function hasCapacity(app: App, repo: string): boolean {
  const busy = (app.db.prepare(`SELECT COUNT(*) AS n FROM findings WHERE repo_key = ? AND state IN ('open','admitted','proposed') AND NOT (${BLOCKED_SQL})`).get(repo) as { n: number }).n
  if (busy) return false
  const inFlight = (app.db.prepare(`SELECT COUNT(*) AS n FROM proposals WHERE repo_key = ? AND state IN (${IN_FLIGHT_SQL})`).get(repo) as { n: number }).n
  return !inFlight && openCount(app.db, repo) < app.config.current.schedule.open_items_per_repo
}

/**
 * Whether the repo's backlog moved after `since`: a proposal ended, a finding settled, or a person
 * resolved an item. A `capacity` deferral is looked at again only then, so a deferral made while
 * the repo had room (the arbiter admitted others beside it) does not come straight back on the
 * next sweep, and one made while it was full comes back as soon as the work it sat behind ends.
 */
export function backlogMovedSince(app: App, repo: string, since: string): boolean {
  return !!app.db
    .prepare(
      `SELECT 1 WHERE
         EXISTS (SELECT 1 FROM proposals WHERE repo_key = @repo AND state NOT IN (${IN_FLIGHT_SQL}) AND updated_at > @since)
         OR EXISTS (SELECT 1 FROM findings WHERE repo_key = @repo AND state IN ('fixed','gone','dismissed') AND updated_at > @since)
         OR EXISTS (SELECT 1 FROM activity WHERE repo_key = @repo AND state = 'resolved' AND resolved_at > @since)`,
    )
    .get({ repo, since })
}

/** A `capacity` deferral's condition: the backlog moved since the decision, and the repo has room now. */
export function capacityMet(app: App, repo: string, since: string): boolean {
  return backlogMovedSince(app, repo, since) && hasCapacity(app, repo)
}

/** The findings a decision cites: its precedents' findings and the `f_…` ids in its rationale, but not itself. */
function cited(app: App, h: Held): string[] {
  const ids = new Set(h.rationale.match(CITED_ID) ?? [])
  if (h.precedents.length) {
    const rows = app.db
      .prepare(`SELECT finding_id FROM decisions WHERE id IN (${h.precedents.map(() => '?').join(',')})`)
      .all(...h.precedents) as { finding_id: string }[]
    for (const r of rows) ids.add(r.finding_id)
  }
  ids.delete(h.f.id)
  return [...ids]
}

/**
 * Why a held finding is due to be judged again, or undefined while what it waits for has not
 * happened. `capacity` is asked only when the caller says the repo's backlog may be looked at,
 * with the time of the decision: the backlog has to have moved since (`capacityMet`).
 */
export function metCondition(app: App, h: Held, opts: { at?: number; capacity?: (repo: string, since: string) => boolean } = {}): string | undefined {
  // A rule's or a person's put-aside waits for a person (manual admission), not for the code.
  if (h.by !== 'arbiter') return undefined
  const at = opts.at ?? Date.now()
  const state = (id: string) => app.db.prepare('SELECT state, failed_by, updated_at FROM findings WHERE id = ?').get(id) as
    | { state: string; failed_by: string | null; updated_at: string }
    | undefined
  const u = h.until
  if (u?.lands?.length) {
    const ended = (id: string) => {
      const s = state(id)
      // Gone from the table, settled, or its fix was turned down since the deferral.
      return !s || SETTLED.has(s.state) || (s.state === 'admitted' && !!s.failed_by && s.updated_at > h.at)
    }
    if (u.lands.every(ended)) return `What it waited for has ended (${u.lands.join(', ')}).`
  }
  // What the decision rested on moved: a finding it cited is fixed, gone or dismissed since.
  for (const id of cited(app, h)) {
    const s = state(id)
    if (s && SETTLED.has(s.state) && s.updated_at > h.at) return `A finding its decision cited is ${s.state} since (${id}).`
  }
  if (u?.capacity && opts.capacity?.(h.f.repo_key, h.at)) return 'The backlog it waited for has cleared.'
  if (u?.date && Date.parse(`${u.date}T00:00:00Z`) <= at) {
    // The date as a backstop behind another condition still fires: that condition may never be
    // noticed (a capacity deferral made while nothing moved). Alone, it needs the input to have moved.
    if (untilKind(u) !== 'date') return `Its date (${u.date}) passed.`
    if (inputMoved(app, h)) return `Its date (${u.date}) passed, and what it is about changed since.`
  }
  return undefined
}

/** Where a declined duplicate's twin has gone, when the duplicate should follow it (§6.6). */
function twinEnded(app: App, h: Held): { twin?: FindingRow; to: 'fixed' | 'gone' | 'dismissed' } | undefined {
  if (h.f.state !== 'declined' || !h.f.duplicate_of) return undefined
  const twin = app.db.prepare('SELECT * FROM findings WHERE id = ?').get(h.f.duplicate_of) as FindingRow | undefined
  if (!twin || twin.state === 'gone') return { twin, to: 'gone' }
  if (twin.state === 'fixed' || twin.state === 'dismissed') return { twin, to: twin.state }
  // Admitted, proposed, open or put aside: the twin still carries the work.
  return undefined
}

/** A duplicate follows its twin (§6.6): fixed with it, gone with it, dismissed with it. */
function followTwin(app: App, h: Held): void {
  const ended = twinEnded(app, h)
  if (!ended) return
  const { twin, to } = ended
  const t = now()
  if (to === 'gone') {
    app.db.prepare("UPDATE findings SET state = 'gone', updated_at = ? WHERE id = ?").run(t, h.f.id)
  } else if (to === 'fixed') {
    app.db.prepare("UPDATE findings SET state = 'fixed', proposal_id = ?, updated_at = ? WHERE id = ?").run(twin!.proposal_id, t, h.f.id)
  } else {
    decide(app.db, { id: h.f.id, decision: 'dismiss', by: 'rule', actor: 'lamplighter', rationale: `Duplicate of ${twin!.id}, which a person dismissed.`, checkRevision: app.checks.get(h.f.check_kind)?.revision })
  }
  logEvent(app.db, { code: 'DUPLICATE_FOLLOWED', repo: h.f.repo_key, message: `${h.f.title} — follows ${twin?.id ?? h.f.duplicate_of} (${twin?.state ?? 'gone'})`, detail: { finding: h.f.id, twin: h.f.duplicate_of } })
}

/**
 * The sweep (run from the scheduler's tick): duplicates follow their twins, and deferrals whose
 * condition is met go back to the arbiter, with the condition named (invariant 12). Returns how
 * many were judged again.
 */
export function sweepUntil(app: App, at = Date.now()): number {
  const due = new Map<string, FindingRow[]>()
  // Whether a repo has room is asked once per sweep; whether it moved, per decision.
  const room = new Map<string, boolean>()
  const capacity = (repo: string, since: string) => {
    if (!backlogMovedSince(app, repo, since)) return false
    if (!room.has(repo)) room.set(repo, hasCapacity(app, repo))
    return room.get(repo)!
  }
  for (const h of heldFindings(app)) {
    if (h.f.state === 'declined' && h.f.duplicate_of) {
      followTwin(app, h)
      continue
    }
    const why = metCondition(app, h, { at, capacity })
    if (!why) continue
    const list = due.get(why) ?? []
    list.push(h.f)
    due.set(why, list)
  }
  let n = 0
  for (const [why, rows] of due) n += reopenHeld(app, rows, `Judged again: ${why}`, 'until')
  if (n) logEvent(app.db, { code: 'UNTIL_MET', message: `${n} finding(s) put aside came back to be judged: what they waited for happened` })
  return n
}

/** Deferrals whose condition is met but that are still held: should read zero (§11.4). */
export function metNotJudged(app: App): number {
  return heldFindings(app).filter((h) => (h.f.duplicate_of ? !!twinEnded(app, h) : !!metCondition(app, h, { capacity: (r, since) => capacityMet(app, r, since) }))).length
}

/**
 * Deferrals from before 0.20.0 carry no `until`: a rule's waits for a person, the arbiter's gets
 * the date its check's cadence (capped) gives from its decision. Idempotent: only rows without one.
 */
export function backfillUntil(app: App): number {
  const rows = app.db
    .prepare(
      `SELECT d.id, d.by, d.at, f.repo_key, f.check_kind FROM findings f
         JOIN decisions d ON d.id = (SELECT id FROM decisions WHERE finding_id = f.id ORDER BY at DESC, rowid DESC LIMIT 1)
        WHERE f.state = 'deferred' AND d.decision = 'defer' AND d.until IS NULL`,
    )
    .all() as { id: string; by: string; at: string; repo_key: string; check_kind: string }[]
  const set = app.db.prepare('UPDATE decisions SET until = ? WHERE id = ?')
  const repos = new Map<string, RepoRow>()
  for (const r of rows) {
    let u: Until
    if (r.by === 'arbiter') {
      const def = app.checks.get(r.check_kind)
      let repo = repos.get(r.repo_key)
      if (!repo) repos.set(r.repo_key, (repo = getRepo(app.db, r.repo_key)))
      u = withBackstop({}, def ? settingsFor(app, repo, def).cadence_days : MAX_WAIT_DAYS, Date.parse(r.at))
    } else u = { person: {} }
    set.run(JSON.stringify(u), r.id)
  }
  return rows.length
}

/** A lead becomes a probe round of its check over the anchor's file, in the foreground (§6.6). */
export function queueProbe(app: App, repo: RepoRow, parent: FindingRow, lead: Lead): void {
  const file = anchorPath(lead.anchor)
  enqueueRound(app, { repo: repo.key, check: lead.check, scope: 'diff', foreground: true, tier: 0, trigger: 'lead', probe: { files: [file], brief: lead.claim, parent: parent.id } })
  logEvent(app.db, { code: 'LEAD_PROBED', repo: repo.key, message: `${lead.check} probe of ${file}: ${lead.claim}`, detail: { finding: parent.id } })
}

/** The `until` kinds, for the Metrics page and the Not now list. */
export function kindOf(h: Held): UntilKind | 'none' {
  return h.until ? untilKind(h.until) : 'none'
}
