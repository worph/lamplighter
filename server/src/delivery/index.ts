import type { App } from '../context.js'
import { newId, now } from '../db/index.js'
import { logEvent } from '../events.js'
import { markFixed, returnToAdmitted } from '../findings/index.js'
import { forgeRow } from '../forges/index.js'
import { apiFor } from '../forges/auth.js'
import { assertCanDeliver, commitIdentity, deliveryBlocker } from '../repos/access.js'
import { git } from '../forges/gitcli.js'
import { asOwnBranch, TRAILER_CHECK, TRAILER_ROUND } from '../forges/refs.js'
import { addItem, alertBlocked, openItemFor, recordOverride, resolveFor, type AskReason } from '../activity/index.js'
import { getRepo, settingsFor, type RepoRow } from '../repos/registry.js'
import { deleteOwnBranch, fastForwardLine, LineMovedError, pushOwnBranch } from '../repos/push.js'
import { renderMechanical, type Mechanical } from '../sandbox/validate.js'
import { BY_STANDING, untestedAnswer, withdrawOnRevert, type StandingRow } from '../standing/index.js'
import type { CiCheck, CiStatus } from '../forges/types.js'

/**
 * `reported`: delivery `auto` judged the validated change an overhaul. Nothing is delivered; a
 * report item in Activity shows it, and its findings wait (blocked until their input changes) for
 * a person to read it, dismiss them, or retry.
 */
export type ProposalState =
  | 'drafting' | 'validating' | 'ci' | 'ready' | 'held' | 'submitted' | 'landed' | 'rejected' | 'failed' | 'stale' | 'reverted' | 'reported'

/** States in which a proposal is still in flight for its (repo, check): no second one is started. */
export const IN_FLIGHT = ['drafting', 'validating', 'ci', 'ready', 'held', 'submitted'] as const
export const IN_FLIGHT_SQL = IN_FLIGHT.map((s) => `'${s}'`).join(',')

// ── delivery auto (§9.2) ────────────────────────────────────────────────────────────────────

/**
 * The most a fix may change and still be pushed by `auto`, lockfiles not counted: past either,
 * a push verdict becomes a review. "Simple to medium" is the validator's judgement; this is the
 * floor under it, so a model's misjudgement never fast-forwards a large change onto the line.
 */
export const AUTO_PUSH_MAX_LINES = 300
export const AUTO_PUSH_MAX_FILES = 15

/** Generated lockfiles: their churn says nothing about how much a change decides. */
const LOCKFILE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock|flake\.lock)$/

export interface DiffStats {
  files: number
  lines: number
  /** The stored patch was cut (over 400 000 chars): the counts are a lower bound. */
  truncated: boolean
}

/** Files and lines (added + removed) a unified diff changes, lockfiles left out. */
export function diffStats(patch: string, truncated = false): DiffStats {
  let files = 0
  let lines = 0
  let lock = false
  // `---`/`+++` are file headers only before a file's first `@@`; inside a hunk they are changed
  // lines whose content starts with `-- ` or `++ ` (SQL comments, signature separators).
  let inHunk = false
  for (const l of patch.split('\n')) {
    if (l.startsWith('diff --git ')) {
      const path = / b\/(.+)$/.exec(l)?.[1] ?? ''
      lock = LOCKFILE.test(path)
      if (!lock) files++
      inHunk = false
    } else if (l.startsWith('@@')) inHunk = true
    else if (inHunk && !lock && (l.startsWith('+') || l.startsWith('-'))) lines++
  }
  return { files, lines, truncated }
}

/** How a proposal was judged to land, kept on the proposal (`landing`). */
export interface Landing {
  /** The mode it was judged from, when that is not `auto`: a push that follows a person's note. */
  from?: 'push'
  /** What the validator said; `none` when it gave no verdict. */
  verdict: 'push' | 'review' | 'report' | 'none'
  /** The mode it resolved to. */
  delivery: 'push' | 'pr' | 'branch' | 'report'
  why: string
  /** Set when the size cap overrode a push verdict. */
  capped?: string
  stats: DiffStats
}

/**
 * Resolve `auto` for one validated proposal: the validator's verdict, under the size cap. No
 * verdict is a doubt, and a doubt goes to review. Review is a PR, or a branch where the forge has
 * no PRs (bare git).
 */
export function judgeLanding(verdict: { landing: 'push' | 'review' | 'report'; why: string } | undefined, stats: DiffStats, forgeKind: string): Landing {
  const review = forgeKind === 'git' ? 'branch' : 'pr'
  if (!verdict) return { verdict: 'none', delivery: review, why: 'the validator did not say how it should land, so a person reviews it', stats }
  if (verdict.landing === 'report') return { verdict: 'report', delivery: 'report', why: verdict.why, stats }
  if (verdict.landing === 'review') return { verdict: 'review', delivery: review, why: verdict.why, stats }
  const over = [
    stats.truncated && 'the diff is too large to store whole',
    stats.lines > AUTO_PUSH_MAX_LINES && `${stats.lines} lines changed (push takes at most ${AUTO_PUSH_MAX_LINES})`,
    stats.files > AUTO_PUSH_MAX_FILES && `${stats.files} files changed (push takes at most ${AUTO_PUSH_MAX_FILES})`,
  ].filter(Boolean) as string[]
  if (over.length) return { verdict: 'push', delivery: review, why: verdict.why, capped: over.join('; '), stats }
  return { verdict: 'push', delivery: 'push', why: verdict.why, stats }
}

export function landingOf(p: ProposalRow): Landing | undefined {
  return p.landing ? (JSON.parse(p.landing) as Landing) : undefined
}

/** One line for an Activity item: how the validator's judgement decided, or nothing for a fixed mode. */
function landingNote(p: ProposalRow): string {
  const l = landingOf(p)
  if (!l) return ''
  return `\n${l.from ?? 'auto'} → ${l.delivery}: ${l.why}${l.capped ? ` (pushed only below the size cap: ${l.capped})` : ''}`
}

/**
 * Apply the judgement to a validated `auto` proposal: its `delivery` becomes the mode it resolved
 * to, so everything after (sensitive hold, CI gate, approval or auto-submit) treats it as that mode.
 */
export function resolveLanding(app: App, id: string, verdict: { landing: 'push' | 'review' | 'report'; why: string } | undefined): Landing {
  const p = mustGet(app, id)
  const repo = getRepo(app.db, p.repo_key)
  const patch = p.patch ?? ''
  const landing = judgeLanding(verdict, diffStats(patch, patch.length >= PATCH_MAX), forgeRow(app.db, repo.forge_id).kind)
  return recordLanding(app, p, landing)
}

/**
 * The same for a `push` proposal that follows a person's note. The operator already chose push, so
 * a push verdict changes nothing (no size cap); anything else, a missing verdict included, goes to
 * review. Never a report: a person asked for this change.
 */
export function resolveNotedPush(app: App, id: string, verdict: { landing: 'push' | 'review' | 'report'; why: string } | undefined): Landing | undefined {
  if (verdict?.landing === 'push') return undefined
  const p = mustGet(app, id)
  const patch = p.patch ?? ''
  const kind = forgeRow(app.db, getRepo(app.db, p.repo_key).forge_id).kind
  const landing = judgeLanding(verdict && { ...verdict, landing: 'review' }, diffStats(patch, patch.length >= PATCH_MAX), kind)
  return recordLanding(app, p, { from: 'push', ...landing })
}

function recordLanding(app: App, p: ProposalRow, landing: Landing): Landing {
  app.db.prepare('UPDATE proposals SET delivery = ?, landing = ?, updated_at = ? WHERE id = ?').run(landing.delivery, JSON.stringify(landing), now(), p.id)
  logEvent(app.db, {
    code: 'LANDING_JUDGED', repo: p.repo_key,
    message: `${p.check_kind} proposal: ${landing.from ?? 'auto'} → ${landing.delivery} (${landing.verdict === 'none' ? 'no verdict' : `validator: ${landing.verdict}`}${landing.capped ? `; capped: ${landing.capped}` : ''})`,
    detail: { proposal: p.id },
  })
  return landing
}

/** What the engine keeps of a proposal's patch; a patch this long was cut. */
export const PATCH_MAX = 400_000

/**
 * The validator judged an overhaul: deliver nothing. The proposal ends `reported`, its findings go
 * back admitted and blocked until their input changes (so the same overhaul is not written again
 * every round), and a report item in Activity carries it: a person marks it seen, dismisses the
 * findings, or retries them.
 */
function reportOverhaul(app: App, p: ProposalRow, repo: RepoRow) {
  setState(app, p.id, 'reported', { error: `judged an overhaul: ${landingOf(p)?.why ?? 'too large to land as maintenance'}` })
  releaseFindings(app, p, 'admitted', true)
  addItem(app.db, {
    kind: 'report', repo: repo.key, ref: p.id, sensitive: !!p.sensitive,
    title: `Overhaul, not delivered: ${title(p)}`,
    body: `${p.check_kind} · ${JSON.parse(p.finding_ids).length} finding(s) · validated, then judged too large to land as maintenance.${landingNote(p)}\nMark it seen to keep the findings as known work, or dismiss them. A retry writes the fix again.`,
  })
  logEvent(app.db, { code: 'PROPOSAL_REPORTED', repo: repo.key, message: `${p.check_kind} proposal judged an overhaul: reported, not delivered`, detail: { proposal: p.id } })
}

/**
 * The CI gate's record on a proposal (§7.3 step 4). `success`/`failure`: what the repository's CI
 * said on the branch (a failure the base shares does not count). `none`: nothing reported within
 * `ci.appear_min`. `timeout`: still running after `ci.timeout_min`. `error`: the branch could not be
 * pushed or the CI could not be read. The last three leave the decision to a person.
 */
export interface CiGate {
  state: 'pending' | 'success' | 'failure' | 'none' | 'timeout' | 'error'
  sha: string
  branch_pushed: boolean
  started_at: string
  checked_at?: string
  checks: CiCheck[]
  /** Failing checks that fail on the base too: shown, not gating. */
  base_failing?: string[]
  /** On `failure`: the checks held against the fix, and the end of their log when the forge gave it. */
  failing?: string[]
  log?: string
  detail?: string
}

export interface ProposalRow {
  /** Repair turns spent after validation rejected it (0.13.0). */
  repairs: number
  /** Those of them that followed a CI failure: counted apart, so a turn validation used leaves one for the CI. */
  ci_repairs: number
  /** Times it was replayed on a moved line (0.15.2). */
  rebases: number
  id: string
  repo_key: string
  check_kind: string
  branch: string
  base_sha: string
  head_sha: string | null
  state: ProposalState
  /** `auto` until validation resolves it (§9.2); then the mode it resolved to. */
  delivery: 'branch' | 'pr' | 'push' | 'report' | 'auto'
  /** JSON `Landing`, once validation judged an `auto` proposal. */
  landing: string | null
  sensitive: number
  finding_ids: string
  summary: string | null
  patch: string | null
  validation: string | null
  submitted_ref: string | null
  /** Ready, auto-submit on, held back only by the hourly delivery cap: the tick retries it. */
  auto_waiting: number
  /** JSON `CiGate`, once the CI gate ran or started. */
  ci: string | null
  /** Who delivered it (`auto`: auto-submit), and the standing answer it was pushed under (§9.3). */
  delivered_by: string | null
  standing_id: string | null
  error: string | null
  created_at: string
  updated_at: string
}

export function getProposal(db: App['db'], id: string): ProposalRow | undefined {
  return db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as ProposalRow | undefined
}

function mustGet(app: App, id: string): ProposalRow {
  const p = getProposal(app.db, id)
  if (!p) throw new Error(`no proposal ${id}`)
  return p
}

function setState(app: App, id: string, state: ProposalState, extra: { error?: string; submitted_ref?: string } = {}) {
  app.db
    .prepare('UPDATE proposals SET state = ?, error = COALESCE(?, error), submitted_ref = COALESCE(?, submitted_ref), updated_at = ? WHERE id = ?')
    .run(state, extra.error ?? null, extra.submitted_ref ?? null, now(), id)
}

/** The proposal's change is on the line: its findings are fixed and its item is done. */
function markLanded(app: App, p: ProposalRow, resolution: string, by?: string) {
  setState(app, p.id, 'landed')
  releaseFindings(app, p, 'fixed', false)
  resolveFor(app.db, p.id, resolution, undefined, by)
}

/** The line moved under the proposal: its findings go back to admitted, without blocking a retry. */
function markStale(app: App, p: ProposalRow, message: string) {
  setState(app, p.id, 'stale', { error: message })
  releaseFindings(app, p, 'admitted', false)
  resolveFor(app.db, p.id, 'stale', message)
}

/**
 * Hand the proposal's findings back. Back to `admitted`, not `open`: the work was wanted, this
 * attempt was not (§6.2). `block` remembers that this input was tried, so the same findings are
 * not proposed again until what they are about changes.
 */
function releaseFindings(app: App, p: ProposalRow, to: 'admitted' | 'fixed', block: boolean | ((id: string) => boolean)) {
  const t = now()
  for (const id of JSON.parse(p.finding_ids) as string[]) {
    if (to === 'fixed') markFixed(app.db, id, p.id, t)
    else returnToAdmitted(app.db, id, { proposalId: p.id, block: typeof block === 'function' ? block(id) : block, t })
  }
}

/**
 * `block` (default true) remembers the attempt on every finding it covered; `blockOnly` on just
 * those findings, the rest going back unblocked (a partly failed fix).
 */
export function failProposal(app: App, id: string, reason: string, opts: { block?: boolean; blockOnly?: string[] } = {}) {
  const p = mustGet(app, id)
  setState(app, id, 'failed', { error: reason })
  const only = opts.blockOnly ? new Set(opts.blockOnly) : undefined
  releaseFindings(app, p, 'admitted', only ? (fid) => only.has(fid) : (opts.block ?? true))
  alertBlocked(app.db, p.repo_key, p.check_kind, reason)
  logEvent(app.db, { level: 'warn', code: 'PROPOSAL_FAILED', repo: p.repo_key, message: `${p.check_kind} proposal failed: ${reason.slice(0, 300)}`, detail: { proposal: id } })
}

export function deliveriesThisHour(app: App): number {
  const since = new Date(Date.now() - 3600_000).toISOString()
  return (app.db.prepare("SELECT COUNT(*) AS n FROM events WHERE code = 'DELIVERED' AND at > ?").get(since) as { n: number }).n
}

function title(p: ProposalRow): string {
  if (p.sensitive) return `${p.check_kind}: maintenance`
  return (p.summary ?? '').split('\n')[0]!.replace(/^#+\s*/, '').slice(0, 100) || `${p.check_kind} maintenance`
}

export async function visibility(app: App, repo: RepoRow): Promise<RepoRow['visibility']> {
  const forge = forgeRow(app.db, repo.forge_id)
  if (forge.kind === 'git') return repo.visibility
  try {
    const info = await apiFor(app.db, repo).repoInfo(repo.owner, repo.name)
    if (info.visibility !== repo.visibility) app.db.prepare('UPDATE repos SET visibility = ? WHERE key = ?').run(info.visibility, repo.key)
    return info.visibility
  } catch {
    /* forge unreachable: keep the last known visibility */
    return repo.visibility
  }
}

export function ciOf(p: ProposalRow): CiGate | undefined {
  return p.ci ? (JSON.parse(p.ci) as CiGate) : undefined
}

function setCi(app: App, id: string, ci: CiGate) {
  app.db.prepare('UPDATE proposals SET ci = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(ci), now(), id)
}

/**
 * A validated proposal: hold it, or send it through the CI gate, then ask for approval or deliver
 * it per the switches. A sensitive fix on a public repo whose delivery would leave it open for
 * review (PR, branch) is held *before* anything is pushed; with delivery push it goes the usual
 * way, under a neutral branch name and commit message, and is fixed on the line within minutes.
 */
export async function afterReady(app: App, id: string): Promise<void> {
  // Validation resolves `auto` before this; one that reaches here unjudged is a doubt: review.
  if (mustGet(app, id).delivery === 'auto') resolveLanding(app, id, undefined)
  const p = mustGet(app, id)
  const repo = getRepo(app.db, p.repo_key)
  // An overhaul stays in Lamplighter: nothing reaches the forge, so nothing needs holding either.
  if (p.delivery === 'report') return reportOverhaul(app, p, repo)
  if (p.sensitive && p.delivery !== 'push' && (await visibility(app, repo)) === 'public') {
    setState(app, id, 'held')
    addItem(app.db, {
      kind: 'held', repo: repo.key, ref: id, sensitive: true,
      title: `Sensitive ${p.check_kind} fix held for ${repo.key}`,
      body: `The repository is public and delivery is ${p.delivery}: an open ${p.delivery === 'pr' ? 'PR' : 'branch'} would show the hole before it is fixed. Review the patch and deliver it (neutral title and message), or reject it. With delivery push, such a fix lands by itself.`,
    })
    return
  }
  if ((await startCi(app, p, repo)) === 'waiting') return
  await offer(app, id)
}

/**
 * Step 4 of validation: push the proposal's own branch and let the repository's CI run on it.
 * Lamplighter runs none of the workflows; it reads what the forge reports (`pollCi`). Skipped on
 * bare git (no CI to read) and when `ci.enabled` is off.
 */
async function startCi(app: App, p: ProposalRow, repo: RepoRow): Promise<'waiting' | 'skipped'> {
  if (!app.config.current.ci.enabled || !p.head_sha || forgeRow(app.db, repo.forge_id).kind === 'git') return 'skipped'
  if (!apiFor(app.db, repo).ciStatus) return 'skipped'
  const gate: CiGate = { state: 'pending', sha: p.head_sha, branch_pushed: false, started_at: now(), checks: [] }
  try {
    assertCanDeliver(app, repo)
    await pushOwnBranch(app.mirrors, repo, asOwnBranch(p.branch), p.head_sha)
  } catch (err) {
    setCi(app, p.id, { ...gate, state: 'error', detail: `the branch could not be pushed for CI: ${(err as Error).message.slice(0, 300)}` })
    return 'skipped'
  }
  setCi(app, p.id, { ...gate, branch_pushed: true })
  setState(app, p.id, 'ci')
  logEvent(app.db, { code: 'CI_WAITING', repo: repo.key, message: `${p.check_kind} proposal: ${p.branch} pushed, waiting for the repository's CI`, detail: { proposal: p.id } })
  return 'waiting'
}

/** How long after the push a green result is trusted: workflows that start a little late are not missed. */
const CI_SETTLE_MS = 60_000

/** The tick's half of the CI gate: read the forge's verdict for every proposal waiting on it. */
export async function pollCi(app: App): Promise<void> {
  const cfg = app.config.current.ci
  const waiting = app.db.prepare("SELECT * FROM proposals WHERE state = 'ci'").all() as ProposalRow[]
  for (const p of waiting) {
    try {
      const gate = ciOf(p)
      // Refused already, waiting for its repair turn: make sure the job for it exists.
      if (gate?.state === 'failure') {
        queueCiRepair(app, p)
        continue
      }
      if (!gate) {
        await settleCi(app, p, { state: 'error', sha: p.head_sha ?? '', branch_pushed: false, started_at: now(), checks: [], detail: 'no CI record' })
        continue
      }
      const repo = getRepo(app.db, p.repo_key)
      const api = apiFor(app.db, repo)
      const elapsed = Date.now() - Date.parse(gate.started_at)
      let status
      try {
        status = await api.ciStatus!(repo.owner, repo.name, gate.sha)
      } catch (err) {
        const code = (err as { status?: number }).status
        // Refused or not found will not get better by waiting; anything else is retried until the timeout.
        if (code === 401 || code === 403 || code === 404 || elapsed > cfg.timeout_min * 60_000) {
          await settleCi(app, p, { ...gate, state: 'error', checked_at: now(), detail: `the CI could not be read: ${(err as Error).message.slice(0, 300)}${code === 403 ? ' (a fine-grained GitHub token needs Checks and Commit statuses, read-only)' : ''}` })
        }
        continue
      }
      await judgeCi(app, p, repo, api, gate, status, elapsed)
    } catch (err) {
      logEvent(app.db, { level: 'warn', code: 'CI_POLL_FAILED', repo: p.repo_key, message: (err as Error).message, detail: { proposal: p.id } })
    }
  }
}

/** The verdict on one read of a proposal's CI: it failed, it is settled, or it goes on waiting. */
async function judgeCi(app: App, p: ProposalRow, repo: RepoRow, api: ReturnType<typeof apiFor>, gate: CiGate, status: CiStatus, elapsed: number): Promise<void> {
  const cfg = app.config.current.ci
  const next: CiGate = { ...gate, checks: status.checks, checked_at: now() }
  if (status.state === 'failure') {
    const failing = status.checks.filter((c) => c.state === 'failure').map((c) => c.name)
    const onBase = await baseFailing(api, repo, p.base_sha)
    const own = failing.filter((n) => !onBase.has(n))
    if (own.length) await ciFailed(app, p, repo, api, { ...next, state: 'failure' }, own)
    else if (status.checks.some((c) => c.state === 'pending')) {
      if (elapsed >= cfg.timeout_min * 60_000) await settleCi(app, p, { ...next, state: 'timeout', base_failing: failing, detail: `CI still running after ${cfg.timeout_min} min` })
      else setCi(app, p.id, { ...next, base_failing: failing })
    } else await settleCi(app, p, { ...next, state: 'success', base_failing: failing, detail: `failing on the base too, so not counted: ${failing.join(', ')}` })
  } else if (status.state === 'success' && elapsed >= CI_SETTLE_MS) {
    await settleCi(app, p, { ...next, state: 'success' })
  } else if (status.state === 'none' && elapsed >= cfg.appear_min * 60_000) {
    await settleCi(app, p, { ...next, state: 'none', detail: `no CI reported on the branch within ${cfg.appear_min} min` })
  } else if (elapsed >= cfg.timeout_min * 60_000) {
    await settleCi(app, p, { ...next, state: 'timeout', detail: `CI still running after ${cfg.timeout_min} min` })
  } else {
    setCi(app, p.id, next)
  }
}

/** Names of the checks failing on the base commit. Unreadable counts as none: the proposal is then judged on its own. */
async function baseFailing(api: ReturnType<typeof apiFor>, repo: RepoRow, base: string): Promise<Set<string>> {
  try {
    const s = await api.ciStatus!(repo.owner, repo.name, base)
    return new Set(s.checks.filter((c) => c.state === 'failure').map((c) => c.name))
  } catch {
    return new Set()
  }
}

/** The gate is done without a failure: the proposal is ready, and goes on to approval or auto-submit. */
async function settleCi(app: App, p: ProposalRow, gate: CiGate) {
  setCi(app, p.id, gate)
  setState(app, p.id, 'ready')
  logEvent(app.db, {
    level: gate.state === 'success' || gate.state === 'none' ? 'info' : 'warn',
    code: `CI_${gate.state.toUpperCase()}`,
    repo: p.repo_key,
    message: `${p.check_kind} proposal: CI ${gate.state}${gate.detail ? ` (${gate.detail})` : ''}`,
    detail: { proposal: p.id },
  })
  await offer(app, p.id)
}

/** Why a proposal the CI refused failed: the failing checks, with their links. */
export function ciFailureReason(gate: CiGate): string {
  const links = gate.checks.filter((c) => gate.failing?.includes(c.name)).map((c) => (c.url ? `${c.name} (${c.url})` : c.name))
  return `CI failed on ${gate.sha.slice(0, 10)}: ${links.join(', ')}`
}

/** The proposal of this check the CI refused and whose repair turn has not started. */
export function awaitingCiRepair(app: App, repo: string, check: string): ProposalRow | undefined {
  return app.db
    .prepare("SELECT * FROM proposals WHERE repo_key = ? AND check_kind = ? AND state = 'ci' AND json_extract(ci, '$.state') = 'failure' ORDER BY created_at LIMIT 1")
    .get(repo, check) as ProposalRow | undefined
}

/** The repair is an author session, so it goes through the queue (slots, token budget) like one. */
function queueCiRepair(app: App, p: ProposalRow): void {
  // Without its check loaded the job fails before the turn is counted, and every poll would queue
  // another: the proposal waits in `ci` until the check is back (or a person rejects it).
  if (!app.checks.get(p.check_kind)) return
  if (app.db.prepare("SELECT 1 FROM queue WHERE job = 'author' AND repo_key = ? AND check_kind = ? AND state IN ('queued','running')").get(p.repo_key, p.check_kind)) return
  app.db
    .prepare("INSERT INTO queue (id, job, repo_key, check_kind, scope, foreground, tier, trigger, created_at) VALUES (?, 'author', ?, ?, 'full', 0, 2, 'ci', ?)")
    .run(newId('q'), p.repo_key, p.check_kind, now())
  app.kick()
}

/**
 * Red where the base was not: the author gets a repair turn with the CI's log while one is left
 * (the proposal stays in `ci` until it starts), else the proposal fails like a failed validation.
 * Either way its branch goes: a repaired one is pushed again.
 */
async function ciFailed(app: App, p: ProposalRow, repo: RepoRow, api: ReturnType<typeof apiFor>, gate: CiGate, failing: string[]) {
  // Best effort: a leftover own branch is harmless; the CI's logs stay on the forge under the commit.
  await deleteOwnBranch(app.mirrors, repo, asOwnBranch(p.branch)).catch(() => undefined)
  const repair = p.ci_repairs < app.config.current.schedule.repair_turns
  // Best effort: without its log the author still knows which checks failed.
  const log = repair ? await api.ciFailure?.(repo.owner, repo.name, gate.sha, failing).catch(() => undefined) : undefined
  const refused: CiGate = { ...gate, branch_pushed: false, failing, ...(log ? { log } : {}) }
  setCi(app, p.id, refused)
  if (!repair) return failProposal(app, p.id, ciFailureReason(refused))
  logEvent(app.db, { level: 'warn', code: 'CI_FAILURE', repo: repo.key, message: `${p.check_kind} proposal: ${ciFailureReason(refused)}; a repair turn is queued`, detail: { proposal: p.id } })
  queueCiRepair(app, p)
}

/** Ask a person, or deliver by itself when the check auto-submits and the evidence allows it. */
async function offer(app: App, id: string): Promise<void> {
  const p = mustGet(app, id)
  const repo = getRepo(app.db, p.repo_key)
  const def = app.checks.get(p.check_kind)
  const s = def ? settingsFor(app, repo, def) : undefined
  const ci = ciOf(p)
  let waiting = ''
  let ask: AskReason = 'approval'
  if (s?.auto_submit) {
    // Passing validation is the approval only with machine evidence (§7.3): the repository's CI
    // passed, or, where the repository has no CI for the branch, its tests ran in the sandbox.
    // Where nothing ran, a person's standing answer for the repository stands in for it (§9.3).
    const evidence = evidenceOf(p)
    const { answer, held } = evidence === 'untested' ? await untestedAnswer(app, p) : {}
    if (evidence === 'tested' || answer) {
      const r = await autoSubmit(app, id, answer)
      // Held only by the hourly cap, it delivers itself on a later tick: nothing for a person to do.
      if (r === 'delivered' || r === CAP_WAIT) return
      waiting = r
      ask = 'delivery'
    } else if (evidence === 'untested') {
      waiting = untestedNote(held)
      ask = 'untested'
    } else {
      waiting = ` (not auto-submitted: CI ${ci!.state}${ci!.detail ? `, ${ci!.detail}` : ''})`
      ask = 'ci-unread'
    }
  }
  askPerson(app, p, waiting, ask)
}

/**
 * What vouches for a validated fix besides the review: the repository's CI, or, where it has none
 * for the branch, its tests in the sandbox (`tested`); nothing at all (`untested`); or a CI that
 * timed out or could not be read (`ci-unread`), which is not the same as having none.
 */
export function evidenceOf(p: ProposalRow): 'tested' | 'untested' | 'ci-unread' {
  const ci = ciOf(p)
  if (ci?.state === 'success') return 'tested'
  if (ci && ci.state !== 'none') return 'ci-unread'
  return testsOf(p)?.ran ? 'tested' : 'untested'
}

function untestedNote(held?: string): string {
  return ` (not auto-submitted: neither CI nor tests ran on it${held ? `; your standing answer does not cover it: ${held}` : ''})`
}

/** The approval item: once per proposal while it is open (the tick may come back to one many times). */
function askPerson(app: App, p: ProposalRow, waiting: string, ask: AskReason) {
  if (openItemFor(app.db, p.id)) return
  const ci = ciOf(p)
  addItem(app.db, {
    kind: 'proposal-ready', repo: p.repo_key, ref: p.id, sensitive: !!p.sensitive, ask,
    title: title(p),
    body: `${p.check_kind} · ${JSON.parse(p.finding_ids).length} finding(s) · delivery: ${p.delivery}${ci ? ` · CI: ${ci.state}` : ''}${waiting}${landingNote(p)}`,
  })
}

/** The branch pushed for CI, if it is still there: removed once the proposal lands, goes stale or is rejected. */
async function dropCiBranch(app: App, p: ProposalRow, repo: RepoRow) {
  const ci = ciOf(p)
  if (!ci?.branch_pushed) return
  // Best effort: a leftover own branch is harmless.
  await deleteOwnBranch(app.mirrors, repo, asOwnBranch(p.branch)).catch(() => undefined)
  setCi(app, p.id, { ...ci, branch_pushed: false })
}

/** What autoSubmit returns for a proposal held only by the hourly delivery cap. */
const CAP_WAIT = ' (auto-submit waiting on the hourly delivery cap)'

/**
 * Deliver a ready proposal whose check auto-submits. Returns 'delivered', CAP_WAIT, or why it waits
 * for a person (for the approval item). Waiting on the cap marks it, and the tick tries again; no
 * item is raised for it, since it needs no one (it was 200 of the week's 400 approval items).
 */
async function autoSubmit(app: App, id: string, standing?: StandingRow): Promise<string> {
  const repo = getRepo(app.db, mustGet(app, id).repo_key)
  const blocker = deliveryBlocker(app, repo)
  if (blocker) return ` (auto-submit waiting: ${blocker})`
  if (deliveriesThisHour(app) >= app.config.current.schedule.deliveries_per_hour) {
    app.db.prepare('UPDATE proposals SET auto_waiting = 1 WHERE id = ?').run(id)
    return CAP_WAIT
  }
  app.db.prepare('UPDATE proposals SET auto_waiting = 0 WHERE id = ?').run(id)
  try {
    await deliver(app, id, standing ? BY_STANDING : 'auto', { standing })
    return 'delivered'
  } catch (err) {
    // The fix is validated; a failed push says nothing about it. It stays ready for a person.
    if (mustGet(app, id).state !== 'ready') throw err
    logEvent(app.db, { level: 'warn', code: 'DELIVERY_FAILED', repo: repo.key, message: `${mustGet(app, id).check_kind} auto-delivery: ${(err as Error).message}`, detail: { proposal: id } })
    return ` (auto-submit failed: ${(err as Error).message.slice(0, 300)})`
  }
}

/** The tick's half of the delivery cap: deliver what waited on it, oldest first, while it allows. */
export async function retryAutoSubmits(app: App): Promise<void> {
  const waiting = app.db.prepare("SELECT id FROM proposals WHERE state = 'ready' AND auto_waiting = 1 ORDER BY updated_at ASC").all() as { id: string }[]
  for (const { id } of waiting) {
    if (deliveriesThisHour(app) >= app.config.current.schedule.deliveries_per_hour) return
    try {
      const p = mustGet(app, id)
      const untested = evidenceOf(p) === 'untested'
      const { answer, held } = untested ? await untestedAnswer(app, p) : {}
      if (untested && !answer) {
        // The standing answer it waited under was withdrawn or paused meanwhile: it asks again.
        app.db.prepare('UPDATE proposals SET auto_waiting = 0 WHERE id = ?').run(id)
        askPerson(app, p, untestedNote(held), 'untested')
        continue
      }
      const r = await autoSubmit(app, id, answer)
      // Something other than the cap stopped it (a failed push, no way to push): now it is a person's.
      if (r !== 'delivered' && r !== CAP_WAIT) askPerson(app, mustGet(app, id), r, 'delivery')
    } catch (err) {
      // autoSubmit rethrows only when the proposal left 'ready': log it and go on to the next one.
      logEvent(app.db, { level: 'warn', code: 'DELIVERY_FAILED', repo: getProposal(app.db, id)?.repo_key, message: `auto-submit retry for proposal ${id}: ${(err as Error).message}`, detail: { proposal: id } })
    }
  }
}

export async function deliver(app: App, id: string, by: string, opts: { standing?: StandingRow } = {}): Promise<ProposalRow> {
  const p = mustGet(app, id)
  if (p.state !== 'ready' && p.state !== 'held') throw new Error(`proposal is ${p.state}, not ready`)
  if (!p.head_sha) throw new Error('proposal has no commit')
  if (p.delivery === 'report' || p.delivery === 'auto') throw new Error(`delivery is ${p.delivery}: nothing to deliver`)
  const repo = getRepo(app.db, p.repo_key)
  const forge = forgeRow(app.db, repo.forge_id)
  assertCanDeliver(app, repo)
  const branch = asOwnBranch(p.branch)
  try {
    if (p.delivery === 'push') {
      await fastForwardLine(app.mirrors, repo, p.head_sha)
      await dropCiBranch(app, p, repo)
      markLanded(app, p, 'delivered', by)
      addItem(app.db, { kind: 'pushed', repo: repo.key, ref: id, sensitive: !!p.sensitive, title: `Pushed to ${repo.line}: ${title(p)}`, body: `${p.head_sha.slice(0, 10)} fast-forwarded ${repo.line}. Revert is one click.${opts.standing ? `\nUntested: neither CI nor tests ran on it. Pushed under your standing answer of ${opts.standing.given_at.slice(0, 10)}; reverting it withdraws that answer.` : evidenceOf(p) === 'untested' ? '\nUntested: neither CI nor tests ran on it.' : ''}${landingNote(p)}` })
    } else if (p.delivery === 'pr' && forge.kind !== 'git') {
      await pushOwnBranch(app.mirrors, repo, branch, p.head_sha)
      const api = apiFor(app.db, repo)
      let pr
      try {
        pr = await api.openPr!(repo.owner, repo.name, { head: branch, base: repo.line, title: title(p), body: prBody(p) })
      } catch (err) {
        // Best effort: a leftover own branch is harmless, and the PR failure is what the caller must see.
        await deleteOwnBranch(app.mirrors, repo, branch).catch(() => undefined)
        throw err
      }
      setState(app, id, 'submitted', { submitted_ref: JSON.stringify(pr) })
      resolveFor(app.db, id, 'delivered', undefined, by)
      addItem(app.db, { kind: 'pr-open', repo: repo.key, ref: id, url: pr.url, sensitive: !!p.sensitive, title: `PR #${pr.number}: ${title(p)}`, body: `Review it on the forge. Lamplighter follows it and cleans up its branch when it is merged or closed.${landingNote(p)}` })
    } else {
      await pushOwnBranch(app.mirrors, repo, branch, p.head_sha)
      setState(app, id, 'submitted', { submitted_ref: JSON.stringify({ branch }) })
      resolveFor(app.db, id, 'delivered', undefined, by)
      addItem(app.db, { kind: 'branch-open', repo: repo.key, ref: id, sensitive: !!p.sensitive, title: `Branch ${branch}: ${title(p)}`, body: `Pushed to ${repo.key}. Merge fast-forwards ${repo.line}; Close deletes the branch.${landingNote(p)}` })
    }
  } catch (err) {
    if (err instanceof LineMovedError) {
      await dropCiBranch(app, p, repo)
      if (p.delivery === 'push' && (await rebaseOnLine(app, p, repo, err.head))) return mustGet(app, id)
      markStale(app, p, err.message)
      logEvent(app.db, { level: 'warn', code: 'PROPOSAL_STALE', repo: repo.key, message: err.message, detail: { proposal: id } })
    }
    throw err
  }
  app.db.prepare('UPDATE proposals SET delivered_by = ?, standing_id = ? WHERE id = ?').run(by, opts.standing?.id ?? null, id)
  logEvent(app.db, { code: 'DELIVERED', repo: repo.key, message: `${p.check_kind} delivered as ${p.delivery} by ${by}`, detail: { proposal: id } })
  return mustGet(app, id)
}

/** How many times one proposal may be replayed on a moved line before it is left stale. */
export const MAX_REBASES = 3

/**
 * The line moved while a push waited (another fix landed, a person pushed). Instead of throwing a
 * validated fix away, replay its commits on the new head. When they apply cleanly the proposal
 * goes back through the repository's CI on the new commit, and on to auto-submit or approval as
 * before; when they conflict, or after MAX_REBASES, it is stale and its findings get a fresh
 * attempt. Returns whether the proposal was rebased.
 */
async function rebaseOnLine(app: App, p: ProposalRow, repo: RepoRow, head: string): Promise<boolean> {
  if (!p.head_sha || p.rebases >= MAX_REBASES) return false
  const wt = await app.mirrors.addWorktree(repo, newId('rb'), head)
  const ident = commitIdentity(app, repo)
  const config = { 'user.name': ident.name, 'user.email': ident.email, 'commit.gpgsign': 'false' }
  let sha: string | undefined
  try {
    // Committer is Lamplighter, author and message (trailers included) are the proposal's.
    await git(['cherry-pick', '--allow-empty', '--keep-redundant-commits', `${p.base_sha}..${p.head_sha}`], { cwd: wt, config })
    sha = (await git(['rev-parse', 'HEAD'], { cwd: wt })).trim()
  } catch {
    // Best effort: the worktree is removed below either way.
    await git(['cherry-pick', '--abort'], { cwd: wt, config }).catch(() => undefined)
  } finally {
    await app.mirrors.removeWorktree(repo, wt)
  }
  if (!sha) return false
  app.db.prepare('UPDATE proposals SET base_sha = ?, head_sha = ?, ci = NULL, auto_waiting = 0, rebases = rebases + 1, updated_at = ? WHERE id = ?').run(head, sha, now(), p.id)
  resolveFor(app.db, p.id, 'rebased', `replayed on ${head.slice(0, 10)}`)
  logEvent(app.db, { code: 'PROPOSAL_REBASED', repo: repo.key, message: `${p.check_kind} proposal: ${repo.line} moved to ${head.slice(0, 10)}; the fix was replayed on it cleanly, and goes through CI again`, detail: { proposal: p.id } })
  const fresh = mustGet(app, p.id)
  if ((await startCi(app, fresh, repo)) === 'waiting') return true
  // No CI to wait for: offered again as it is (approval, or auto-submit with the sandbox tests).
  setState(app, p.id, 'ready')
  await offer(app, p.id)
  return true
}

function testsOf(p: ProposalRow): Mechanical | undefined {
  if (!p.validation) return undefined
  try {
    return (JSON.parse(p.validation) as { mechanical?: Mechanical }).mechanical
  } catch {
    return undefined
  }
}

function prBody(p: ProposalRow): string {
  if (p.sensitive) return 'Maintenance change prepared by Lamplighter.'
  const body = (p.summary ?? '').split('\n').slice(1).join('\n').trim()
  const tests = testsOf(p)
  const ci = ciOf(p)
  const ciPassed = ci?.state === 'success'
  let evidence = tests?.ran ? `\n\n### Tests, base and proposal, each in a fresh sandbox\n\n${renderMechanical(tests)}` : ''
  if (ciPassed) {
    evidence += `\n\n### The repository's CI on ${ci.sha.slice(0, 10)}\n\n${ci.checks.map((c) => `- ${c.state === 'success' ? '✅' : c.state === 'failure' ? '❌' : '➖'} ${c.url ? `[${c.name}](${c.url})` : c.name}`).join('\n')}`
    if (ci.base_failing?.length) evidence += `\n\nFailing on the base too, so not counted: ${ci.base_failing.join(', ')}.`
  }
  const proofs = [ciPassed && "the repository's CI", tests?.ran && "the repository's tests in a sandbox"].filter(Boolean)
  const by = [...proofs, 'an independent review session'].join(', ')
  const l = landingOf(p)
  if (l) evidence += `\n\n### Why this is a pull request\n\n${l.capped ? `The validator judged it plain enough to push, but it is past the size Lamplighter pushes by itself: ${l.capped}.` : l.why}`
  return `${body}${evidence}\n\n---\n_Prepared by Lamplighter (${p.check_kind}), validated by ${by}. Proposal \`${p.id}\`._`
}

/** Bare-git review: fast-forward the line to the delivered branch, then remove the branch. */
export async function mergeBranch(app: App, id: string, by: string): Promise<ProposalRow> {
  const p = mustGet(app, id)
  if (p.state !== 'submitted' || !p.head_sha) throw new Error(`proposal is ${p.state}`)
  const repo = getRepo(app.db, p.repo_key)
  try {
    await fastForwardLine(app.mirrors, repo, p.head_sha)
  } catch (err) {
    if (err instanceof LineMovedError) {
      markStale(app, p, err.message)
    }
    throw err
  }
  // Best effort: a leftover own branch is harmless; the merge is what gets recorded.
  await deleteOwnBranch(app.mirrors, repo, asOwnBranch(p.branch)).catch(() => undefined)
  markLanded(app, p, 'merged', by)
  recordOverride(app.db, { activity: openItemFor(app.db, id)?.id, proposed: { proposal: id }, decided: 'merged' })
  logEvent(app.db, { code: 'MERGED', repo: repo.key, message: `${p.check_kind} branch merged into ${repo.line} by ${by}`, detail: { proposal: id } })
  return mustGet(app, id)
}

/**
 * A person says no — to a proposal waiting on CI, a ready one, a held one, or a delivered branch.
 * `forge: false` (the MCP, invariant 9) leaves a branch pushed for CI where it is.
 */
export async function rejectProposal(app: App, id: string, reason: string, by: string, opts: { forge?: boolean } = {}): Promise<ProposalRow> {
  const p = mustGet(app, id)
  if (!['ci', 'ready', 'held', 'submitted'].includes(p.state)) throw new Error(`proposal is ${p.state}`)
  const repo = getRepo(app.db, p.repo_key)
  // Best effort: a leftover own branch is harmless; the rejection is recorded either way.
  if (p.state === 'submitted') await deleteOwnBranch(app.mirrors, repo, asOwnBranch(p.branch)).catch(() => undefined)
  else if (opts.forge !== false) await dropCiBranch(app, p, repo)
  const item = openItemFor(app.db, id)
  recordOverride(app.db, { activity: item?.id, proposed: { proposal: id, summary: p.summary }, decided: 'rejected', reason })
  setState(app, id, 'rejected', { error: reason || undefined })
  releaseFindings(app, p, 'admitted', true)
  resolveFor(app.db, id, 'rejected', reason, by)
  logEvent(app.db, { code: 'REJECTED', repo: repo.key, message: `${p.check_kind} proposal rejected by ${by}: ${reason}`, detail: { proposal: id } })
  return mustGet(app, id)
}

/** Undo a push: a revert commit on top of the line, fast-forwarded like any push. */
export async function revertPush(app: App, id: string, by: string): Promise<ProposalRow> {
  const p = mustGet(app, id)
  if (p.state !== 'landed' || p.delivery !== 'push' || !p.head_sha) throw new Error('only a pushed proposal can be reverted')
  const repo = getRepo(app.db, p.repo_key)
  assertCanDeliver(app, repo)
  const head = await app.mirrors.fetch(repo)
  const wtId = newId('rv')
  const wt = await app.mirrors.addWorktree(repo, wtId, head)
  try {
    const ident = commitIdentity(app, repo)
    await git(['revert', '--no-commit', `${p.base_sha}..${p.head_sha}`], { cwd: wt, config: { 'user.name': ident.name, 'user.email': ident.email } })
    await git(['commit', '-q', '-F', '-'], {
      cwd: wt,
      config: { 'user.name': ident.name, 'user.email': ident.email, 'commit.gpgsign': 'false' },
      input: `Revert Lamplighter ${p.check_kind} change ${p.head_sha.slice(0, 10)}\n\nRequested by ${by}.\n\n${TRAILER_ROUND}: ${wtId}\n${TRAILER_CHECK}: ${p.check_kind}\n`,
    })
    const sha = (await git(['rev-parse', 'HEAD'], { cwd: wt })).trim()
    await fastForwardLine(app.mirrors, repo, sha)
  } finally {
    await app.mirrors.removeWorktree(repo, wt)
  }
  setState(app, id, 'reverted')
  const t = now()
  for (const fid of JSON.parse(p.finding_ids) as string[]) returnToAdmitted(app.db, fid, { block: true, attempt: p.id, t })
  recordOverride(app.db, { activity: openItemFor(app.db, id)?.id, proposed: { proposal: id }, decided: 'reverted' })
  resolveFor(app.db, id, 'reverted', undefined, by)
  withdrawOnRevert(app, p, title(p), by)
  logEvent(app.db, { code: 'REVERTED', repo: repo.key, message: `${p.check_kind} push reverted by ${by}`, detail: { proposal: id } })
  return mustGet(app, id)
}

/** Follow open PRs: merged → landed and the branch goes; closed → rejected and the branch goes. */
export async function pollPullRequests(app: App): Promise<void> {
  const open = app.db.prepare("SELECT * FROM proposals WHERE state = 'submitted' AND delivery = 'pr'").all() as ProposalRow[]
  for (const p of open) {
    const ref = JSON.parse(p.submitted_ref ?? '{}') as { number?: number }
    if (!ref.number) continue
    try {
      const repo = getRepo(app.db, p.repo_key)
      const api = apiFor(app.db, repo)
      const state = await api.prState!(repo.owner, repo.name, ref.number)
      if (state === 'open') continue
      // Best effort: a leftover own branch is harmless; the PR outcome is recorded either way.
      await deleteOwnBranch(app.mirrors, repo, asOwnBranch(p.branch)).catch(() => undefined)
      if (state === 'merged') {
        markLanded(app, p, 'merged')
      } else {
        setState(app, p.id, 'rejected', { error: 'PR closed without merge' })
        releaseFindings(app, p, 'admitted', true)
        recordOverride(app.db, { proposed: { proposal: p.id }, decided: 'pr-closed' })
        resolveFor(app.db, p.id, 'closed')
      }
      logEvent(app.db, { code: state === 'merged' ? 'MERGED' : 'PR_CLOSED', repo: repo.key, message: `PR #${ref.number} ${state}; branch ${p.branch} deleted`, detail: { proposal: p.id } })
    } catch (err) {
      logEvent(app.db, { level: 'warn', code: 'PR_POLL_FAILED', repo: p.repo_key, message: (err as Error).message })
    }
  }
}
