import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { App } from '../context.js'
import { git, GitError } from '../forges/gitcli.js'
import { TRAILER_ROUND } from '../forges/refs.js'
import { IN_FLIGHT, type ProposalState } from '../delivery/index.js'
import type { RepoRow } from '../repos/registry.js'
import type { UntilKind } from '../findings/index.js'
import { capacityMet, heldFindings, kindOf, metCondition } from '../admission/until.js'
import { lampMetrics, type LampMetrics } from './lamps.js'

/**
 * How good the work of each check is (architecture §11.4): what its findings became, what its
 * fixes became, what a person did to them afterwards, and what it cost. Everything is derived
 * from rows Lamplighter keeps anyway, plus one `git log` per landed fix on the repository's
 * mirror for the follow-ups; nothing is stored.
 */

/** A landed fix counts as followed up when a commit that is not Lamplighter's changes or removes a line the fix added within this. */
export const FOLLOW_UP_DAYS = 7
const DAY_MS = 86_400_000
/** A check's lean is flagged once a person took at least this many of what admission set aside, */
const LEAN_WARN_MIN = 5
/** and more than this share of it. */
const LEAN_WARN_SHARE = 0.3
/** At most this many landed fixes are checked against git per report. */
const FOLLOW_UP_CHECKS = 500
/** At most this many follow-ups are listed. */
const FOLLOW_UP_LIST = 50
/** One report spends at most this long on follow-up checks; landed fixes not reached by then are left unchecked. */
const FOLLOW_UP_DEADLINE_MS = 60_000
/** One fix's `git log` gets at most this long (and never more than what is left of the deadline). */
const FOLLOW_UP_GIT_TIMEOUT_MS = 30_000
/** What git says when the line's ref is not in the mirror (the line is gone, or was never fetched). */
const UNKNOWN_REF = /unknown revision|bad revision|ambiguous argument/i

export interface CheckQuality {
  check: string
  /** Findings raised in the window, by the state they are in now. */
  findings: {
    raised: number
    open: number
    admitted: number
    not_now: number
    proposed: number
    fixed: number
    gone: number
    dismissed: number
  }
  /** Judgements a person (or an MCP caller) made in the window. */
  person: {
    /** Findings dismissed: a check raising what is not worth fixing. */
    dismissed: number
    /** Findings taken after admission put them aside: admission too cautious. */
    taken: number
  }
  /** Findings admission (rule or arbiter) put aside in the window. */
  set_aside: number
  /**
   * Taken after being set aside is high (at least LEAN_WARN_MIN, and over LEAN_WARN_SHARE of what
   * was set aside): the check's lean is likely too cautious, so suggest `admit` (§6.6).
   */
  lean_warning: boolean
  /** Not now right now, by what each deferral waits for (§6.6), with its median age in days. */
  waiting: Partial<Record<UntilKind | 'declined' | 'none', { n: number; median_days: number }>>
  /** Deferrals whose condition is met but which are still held: should be zero (§6.6). */
  met_not_judged: number
  /** Proposals started in the window, by what became of them. */
  proposals: {
    total: number
    landed: number
    in_flight: number
    /** Refused by a person (or a PR closed without merge). */
    rejected: number
    /** Landed, then reverted by a person. */
    reverted: number
    /** The line moved under it and it could not be replayed. */
    stale: number
    failed: {
      /** Inference or sandbox trouble, or a restart: says nothing about the fix. */
      infra: number
      /** Validation still objected after the repair turns. */
      validation: number
      /** The repository's CI failed on it. */
      ci: number
      /** The author made no change or said it could not. */
      author: number
    }
  }
  /** Landed without a repair turn. */
  first_pass: number
  /** Proposals that had a repair turn, and how many of those landed. */
  repaired: { total: number; landed: number }
  /** Landed fixes with a line that a commit not by Lamplighter changed or removed within FOLLOW_UP_DAYS. */
  followed_up: { checked: number; touched: number }
  /** Model tokens (in + out) spent in the window. */
  tokens: { review: number; fix: number; per_landed: number | null }
  /** How steady the check's lamps were: flips, time in green, time to green (§11.4). */
  lamps: LampMetrics
}

export interface FollowUp {
  proposal: string
  repo: string
  check: string
  title: string
  landed_at: string
  /** Commits not by Lamplighter that changed or removed a line the fix added, oldest first. */
  commits: { sha: string; subject: string }[]
}

export interface QualityReport {
  days: number
  since: string
  repo: string | null
  follow_up_days: number
  checks: CheckQuality[]
  /** The same lamp metrics over every lamp in the report (the fleet, or the one repo). */
  lamps: LampMetrics
  /** Tokens the per-repo arbiter spent deciding admission (not one check's). */
  admission_tokens: number
  follow_ups: FollowUp[]
  /**
   * Landed fixes whose follow-up check failed for a reason other than a missing mirror or line
   * (a git timeout, an oversized log, a broken mirror): left out of `followed_up.checked`.
   */
  follow_up_errors: number
  /** Landed fixes left out of `followed_up.checked` because the report's follow-up deadline passed. */
  follow_up_unchecked: number
}

type ProposalLite = {
  id: string
  repo_key: string
  check_kind: string
  state: ProposalState
  error: string | null
  repairs: number
  sensitive: number
  summary: string | null
  patch: string | null
  updated_at: string
}

/** The report's window: from `since` to `at`, on one repository or (null) all of them. */
interface Window {
  since: string
  at: Date
  repo: string | null
}

/** The row of one check, created on first use. */
type Row = (check: string) => CheckQuality

/** The SQL that narrows a query to the window's repository, on column `col`. */
const byRepo = (w: Window, col: string) => (w.repo ? ` AND ${col} = ?` : '')
/** The parameters of a query narrowed by `created_at >= ?` (or similar) and `byRepo`. */
const sinceArgs = (w: Window): unknown[] => (w.repo ? [w.since, w.repo] : [w.since])

function empty(check: string): CheckQuality {
  return {
    check,
    findings: { raised: 0, open: 0, admitted: 0, not_now: 0, proposed: 0, fixed: 0, gone: 0, dismissed: 0 },
    person: { dismissed: 0, taken: 0 },
    set_aside: 0,
    lean_warning: false,
    waiting: {},
    met_not_judged: 0,
    proposals: { total: 0, landed: 0, in_flight: 0, rejected: 0, reverted: 0, stale: 0, failed: { infra: 0, validation: 0, ci: 0, author: 0 } },
    first_pass: 0,
    repaired: { total: 0, landed: 0 },
    followed_up: { checked: 0, touched: 0 },
    tokens: { review: 0, fix: 0, per_landed: null },
    lamps: { flips: 0, flips_per_week: 0, time_in_green: null, time_to_green_hours: null },
  }
}

/** Why a failed proposal failed, from its error and whether one of its sessions was blocked. */
export function failureKind(p: Pick<ProposalLite, 'error'>, blocked: boolean): keyof CheckQuality['proposals']['failed'] {
  const e = p.error ?? ''
  if (blocked || e === 'interrupted by a restart' || e.startsWith('validation could not run')) return 'infra'
  if (e.startsWith('CI failed')) return 'ci'
  if (e.startsWith('validation:')) return 'validation'
  return 'author'
}

/** The files a unified diff changes (both sides of a rename). */
export function patchFiles(patch: string): string[] {
  const files = new Set<string>()
  for (const m of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)) {
    files.add(m[1]!)
    files.add(m[2]!)
  }
  return [...files]
}

function title(p: ProposalLite): string {
  if (p.sensitive) return `${p.check_kind}: maintenance`
  return (p.summary ?? '').split('\n')[0]!.replace(/^#+\s*/, '').slice(0, 100) || `${p.check_kind} fix`
}

/** A line worth tracking: one with a letter or digit, so `}` or a blank line matches nothing. */
const meaningful = (l: string) => l.length >= 3 && /[A-Za-z0-9]/.test(l)

/** The lines a unified diff adds (`+`), or removes (`-`), trimmed and meaningful. */
export function changedLines(patch: string, sign: '+' | '-'): Set<string> {
  const out = new Set<string>()
  for (const raw of patch.split('\n')) {
    if (!raw.startsWith(sign) || raw.startsWith(sign.repeat(3))) continue
    const l = raw.slice(1).trim()
    if (meaningful(l)) out.add(l)
  }
  return out
}

/**
 * Commits not by Lamplighter on the line, in (from, to], that changed or removed a line the fix
 * added. Matching lines, not files: a release that bumps a version in a README the fix also
 * edited is not a follow-up of the fix; rewriting the sentence it wrote is.
 */
async function foreignTouches(app: App, repo: RepoRow, files: string[], added: Set<string>, from: string, to: string, timeoutMs: number): Promise<FollowUp['commits']> {
  const out = await git(
    ['log', '--reverse', '-p', '-U0', '--no-color', '--format=%x1e%H%x1f%s%x1f%B%x1f', `--since=${from}`, `--until=${to}`, `refs/remotes/origin/${repo.line}`, '--', ...files],
    { gitDir: app.mirrors.gitDir(repo), timeoutMs },
  )
  const touched: FollowUp['commits'] = []
  for (const rec of out.split('\x1e')) {
    const [sha, subject, body, diff] = rec.split('\x1f') as [string, string?, string?, string?]
    if (!sha?.trim() || body === undefined || body.includes(`${TRAILER_ROUND}:`)) continue
    const removed = changedLines(diff ?? '', '-')
    for (const l of removed) {
      if (added.has(l)) {
        touched.push({ sha: sha.trim(), subject: subject ?? '' })
        break
      }
    }
  }
  return touched
}

/**
 * The commits that followed up one landed fix within FOLLOW_UP_DAYS (capped at `at`), or why that
 * is not known: `unknown` (no mirror yet, or the line is gone from it, as expected) or `error`
 * (a timeout, an oversized log, a broken mirror: unknown too, but counted so the report says so).
 */
async function landedTouches(app: App, rp: RepoRow, p: ProposalLite & { patch: string }, files: string[], at: Date, timeoutMs: number): Promise<FollowUp['commits'] | 'unknown' | 'error'> {
  const added = changedLines(p.patch, '+')
  // A fix that only removed lines (dead code) has nothing a person could rework: untouched.
  if (!added.size) return []
  // No mirror (yet): unknown, not "untouched".
  if (!existsSync(join(app.mirrors.gitDir(rp), 'HEAD'))) return 'unknown'
  const to = new Date(Math.min(at.getTime(), new Date(p.updated_at).getTime() + FOLLOW_UP_DAYS * DAY_MS)).toISOString()
  try {
    return await foreignTouches(app, rp, files, added, p.updated_at, to, timeoutMs)
  } catch (err) {
    return err instanceof GitError && UNKNOWN_REF.test(err.stderr) ? 'unknown' : 'error'
  }
}

/** Findings raised in the window, by the state they are in now. */
function tallyFindings(app: App, w: Window, row: Row): void {
  const fs = app.db
    .prepare(`SELECT check_kind, state, COUNT(*) AS n FROM findings WHERE created_at >= ?${byRepo(w, 'repo_key')} GROUP BY check_kind, state`)
    .all(...sinceArgs(w)) as { check_kind: string; state: string; n: number }[]
  for (const f of fs) {
    const r = row(f.check_kind).findings
    r.raised += f.n
    if (f.state === 'deferred' || f.state === 'declined') r.not_now += f.n
    else if (f.state in r) r[f.state as keyof typeof r] += f.n
  }
}

/**
 * What a person decided in the window, and what admission set aside. Dismissals count only findings
 * raised in the window: the page shows them as a share of those.
 */
function tallyDecisions(app: App, w: Window, row: Row): void {
  // A take counts against admission only when admission had put the finding aside just before
  // (not a take of a finding not judged yet, nor of one a person dismissed).
  const before = `(SELECT p.decision FROM decisions p WHERE p.finding_id = d.finding_id AND (p.at < d.at OR (p.at = d.at AND p.rowid < d.rowid)) ORDER BY p.at DESC, p.rowid DESC LIMIT 1)`
  const ds = app.db
    .prepare(
      `SELECT f.check_kind, d.decision, COUNT(DISTINCT d.finding_id) AS n FROM decisions d JOIN findings f ON f.id = d.finding_id
        WHERE d.by IN ('user','mcp') AND (d.decision = 'dismiss' OR (d.decision = 'take' AND ${before} IN ('defer','decline')))
          AND d.at >= ? AND (d.decision <> 'dismiss' OR f.created_at >= ?)${byRepo(w, 'f.repo_key')} GROUP BY f.check_kind, d.decision`,
    )
    .all(w.since, ...sinceArgs(w)) as { check_kind: string; decision: 'dismiss' | 'take'; n: number }[]
  for (const d of ds) row(d.check_kind).person[d.decision === 'dismiss' ? 'dismissed' : 'taken'] += d.n
  const aside = app.db
    .prepare(
      `SELECT f.check_kind, COUNT(DISTINCT d.finding_id) AS n FROM decisions d JOIN findings f ON f.id = d.finding_id
        WHERE d.by IN ('rule','arbiter') AND d.decision IN ('defer','decline') AND d.at >= ?${byRepo(w, 'f.repo_key')} GROUP BY f.check_kind`,
    )
    .all(...sinceArgs(w)) as { check_kind: string; n: number }[]
  for (const a of aside) row(a.check_kind).set_aside += a.n
}

/** Not now right now, by what it waits for (§6.6). */
function tallyWaiting(app: App, w: Window, row: Row): void {
  const ages = new Map<string, number[]>()
  const t = w.at.getTime()
  for (const h of heldFindings(app, w.repo ?? undefined)) {
    const kind = h.f.state === 'declined' ? 'declined' : kindOf(h)
    const key = `${h.f.check_kind}|${kind}`
    const list = ages.get(key) ?? []
    list.push((t - Date.parse(h.at)) / DAY_MS)
    ages.set(key, list)
    if (h.f.duplicate_of ? false : metCondition(app, h, { at: t, capacity: (r, since) => capacityMet(app, r, since) })) row(h.f.check_kind).met_not_judged++
  }
  for (const [key, list] of ages) {
    const [check, kind] = key.split('|') as [string, UntilKind | 'declined' | 'none']
    list.sort((a, b) => a - b)
    row(check).waiting[kind] = { n: list.length, median_days: Math.round(list[Math.floor(list.length / 2)]!) }
  }
}

/** Proposals started in the window, oldest first. */
function proposalsIn(app: App, w: Window): ProposalLite[] {
  return app.db
    .prepare(
      `SELECT id, repo_key, check_kind, state, error, repairs, sensitive, summary, patch, updated_at FROM proposals
        WHERE created_at >= ?${byRepo(w, 'repo_key')} ORDER BY created_at`,
    )
    .all(...sinceArgs(w)) as ProposalLite[]
}

/** What became of the proposals started in the window. */
function tallyProposals(app: App, ps: ProposalLite[], row: Row): void {
  const blocked = new Set(
    (app.db.prepare("SELECT DISTINCT proposal_id AS id FROM rounds WHERE status = 'blocked' AND proposal_id IS NOT NULL").all() as { id: string }[]).map((x) => x.id),
  )
  const inFlight = new Set<string>(IN_FLIGHT)
  for (const p of ps) {
    const r = row(p.check_kind)
    r.proposals.total++
    if (p.repairs > 0) r.repaired.total++
    if (p.state === 'landed') {
      r.proposals.landed++
      if (p.repairs === 0) r.first_pass++
      else r.repaired.landed++
    } else if (p.state === 'reverted') r.proposals.reverted++
    else if (p.state === 'rejected') r.proposals.rejected++
    else if (p.state === 'stale') r.proposals.stale++
    else if (p.state === 'failed') r.proposals.failed[failureKind(p, blocked.has(p.id))]++
    else if (inFlight.has(p.state)) r.proposals.in_flight++
  }
}

/** Tokens spent in the window, per check; returns what the arbiter spent on admission. */
function tallyTokens(app: App, w: Window, row: Row): number {
  const us = app.db
    .prepare(
      `SELECT r.check_kind, r.kind, SUM(COALESCE(u.tokens_in, 0) + COALESCE(u.tokens_out, 0)) AS n FROM usage u JOIN rounds r ON r.id = u.round_id
        WHERE u.at >= ?${byRepo(w, 'r.repo_key')} GROUP BY r.check_kind, r.kind`,
    )
    .all(...sinceArgs(w)) as { check_kind: string; kind: string; n: number | null }[]
  let admission = 0
  for (const u of us) {
    const n = u.n ?? 0
    if (u.kind === 'arbitrate') admission += n
    else if (u.kind === 'round') row(u.check_kind).tokens.review += n
    else row(u.check_kind).tokens.fix += n
  }
  return admission
}

/** Follow-ups: did a person change or remove a line a landed fix added soon after? */
async function followUps(app: App, w: Window, ps: ProposalLite[], row: Row): Promise<{ list: FollowUp[]; errors: number; unchecked: number }> {
  const list: FollowUp[] = []
  const repos = new Map<string, RepoRow | null>()
  const repoOf = (key: string) => {
    if (!repos.has(key)) repos.set(key, (app.db.prepare('SELECT * FROM repos WHERE key = ?').get(key) as RepoRow | undefined) ?? null)
    return repos.get(key)!
  }
  const deadline = Date.now() + FOLLOW_UP_DEADLINE_MS
  let checks = 0
  let errors = 0
  let unchecked = 0
  for (const p of ps) {
    if (p.state !== 'landed' || !p.patch || checks >= FOLLOW_UP_CHECKS) continue
    const rp = repoOf(p.repo_key)
    const files = patchFiles(p.patch)
    if (!rp || !files.length) continue
    const left = deadline - Date.now()
    if (left <= 0) {
      unchecked++
      continue
    }
    checks++
    const commits = await landedTouches(app, rp, { ...p, patch: p.patch }, files, w.at, Math.min(FOLLOW_UP_GIT_TIMEOUT_MS, left))
    if (commits === 'error') errors++
    if (typeof commits === 'string') continue
    const r = row(p.check_kind)
    r.followed_up.checked++
    if (!commits.length) continue
    r.followed_up.touched++
    if (list.length < FOLLOW_UP_LIST) {
      list.push({ proposal: p.id, repo: p.repo_key, check: p.check_kind, title: title(p), landed_at: p.updated_at, commits })
    }
  }
  return { list, errors, unchecked }
}

/** Whether a check did anything in the window worth a line in the report. */
const active = (r: CheckQuality) =>
  r.findings.raised || r.proposals.total || r.tokens.review || r.tokens.fix || r.person.dismissed || r.person.taken || Object.keys(r.waiting).length || r.lamps.flips

export async function qualityReport(app: App, opts: { days?: number; repo?: string; at?: Date } = {}): Promise<QualityReport> {
  const days = Math.max(1, Math.min(365, Math.floor(opts.days ?? 30)))
  const at = opts.at ?? new Date()
  const w: Window = { since: new Date(at.getTime() - days * DAY_MS).toISOString(), at, repo: opts.repo ?? null }
  const rows = new Map<string, CheckQuality>()
  const row: Row = (check) => {
    let r = rows.get(check)
    if (!r) rows.set(check, (r = empty(check)))
    return r
  }
  for (const c of app.checks.list()) row(c.kind)

  tallyFindings(app, w, row)
  tallyDecisions(app, w, row)
  tallyWaiting(app, w, row)
  const ps = proposalsIn(app, w)
  tallyProposals(app, ps, row)
  const admission = tallyTokens(app, w, row)
  const follow = await followUps(app, w, ps, row)
  const steady = lampMetrics(app.db, w)
  for (const [check, m] of steady.checks) row(check).lamps = m

  for (const r of rows.values()) {
    r.lean_warning = r.person.taken >= LEAN_WARN_MIN && r.person.taken > r.set_aside * LEAN_WARN_SHARE
    r.tokens.per_landed = r.proposals.landed ? Math.round(r.tokens.fix / r.proposals.landed) : null
  }
  const checksOut = [...rows.values()]
    .filter(active)
    .sort((a, b) => b.proposals.total - a.proposals.total || b.findings.raised - a.findings.raised || a.check.localeCompare(b.check))
  return {
    days,
    since: w.since,
    repo: w.repo,
    follow_up_days: FOLLOW_UP_DAYS,
    checks: checksOut,
    lamps: steady.fleet,
    admission_tokens: admission,
    follow_ups: follow.list.reverse(),
    follow_up_errors: follow.errors,
    follow_up_unchecked: follow.unchecked,
  }
}
