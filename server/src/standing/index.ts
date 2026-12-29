import { addItem, BLOCKED_PREFIX, resolveItem } from '../activity/index.js'
import type { App } from '../context.js'
import type { Db } from '../db/index.js'
import { newId, now } from '../db/index.js'
import { AUTO_PUSH_MAX_FILES, AUTO_PUSH_MAX_LINES, diffStats, evidenceOf, PATCH_MAX, visibility, type ProposalRow } from '../delivery/index.js'
import { logEvent } from '../events.js'
import { blockedFindings, decide, decidedBy, fingerprint, getFinding, retryFinding, type FindingRow } from '../findings/index.js'
import { git } from '../forges/gitcli.js'
import { personDecides } from '../admission/index.js'
import { getRepo, settingsFor, type RepoRow } from '../repos/registry.js'

/**
 * Standing answers (§9.3): a person's answer to one recurring reason for asking, on one
 * repository, applied until it is withdrawn. Nothing reads the fix to guess the click, and
 * nothing switches by itself: a person gives the answer, with a button or by accepting an offer.
 *
 * `untested`: a fix neither CI nor tests ran on is pushed all the same.
 * `failed-fix`: a fix that failed is retried once; when it fails again, its alert is marked seen.
 */
export const STANDING_REASONS = ['untested', 'failed-fix'] as const
export type StandingReason = (typeof STANDING_REASONS)[number]

export const STANDING_TEXT: Record<StandingReason, string> = {
  untested: 'push fixes that neither CI nor tests ran on',
  'failed-fix': 'retry a failed fix once, then mark it seen',
}

/** Who acted, on an item or a delivery, when it was a standing answer. */
export const BY_STANDING = 'standing answer'

/** Plain answers in a row, for one reason on one repository, before Lamplighter offers to take over; and after a no. */
export const OFFER_AFTER = 5
export const OFFER_AGAIN_AFTER = 20

export interface StandingRow {
  id: string
  repo_key: string
  reason: StandingReason
  given_by: string
  given_at: string
  /** The proposal it was given on, when it was. */
  proposal_id: string | null
  withdrawn_at: string | null
  withdrawn_by: string | null
  withdrawn_why: string | null
}

export function activeAnswer(db: Db, repo: string, reason: StandingReason): StandingRow | undefined {
  return db.prepare('SELECT * FROM standing_answers WHERE repo_key = ? AND reason = ? AND withdrawn_at IS NULL').get(repo, reason) as StandingRow | undefined
}

/** Giving one lets Lamplighter push on its own, so only a person may (invariant 9). */
function assertPerson(by: string) {
  if (by === 'mcp') throw Object.assign(new Error('a standing answer is a person’s to give: in the UI, or in the chat'), { statusCode: 403 })
}

export function giveAnswer(app: App, repo: string, reason: StandingReason, by: string, proposal?: string): StandingRow {
  assertPerson(by)
  getRepo(app.db, repo)
  const active = activeAnswer(app.db, repo, reason)
  if (active) return active
  app.db.prepare('INSERT INTO standing_answers (id, repo_key, reason, given_by, given_at, proposal_id) VALUES (?, ?, ?, ?, ?, ?)').run(newId('s'), repo, reason, by, now(), proposal ?? null)
  app.db.prepare('DELETE FROM standing_declined WHERE repo_key = ? AND reason = ?').run(repo, reason)
  logEvent(app.db, { code: 'STANDING_GIVEN', repo, message: `standing answer given by ${by}: ${STANDING_TEXT[reason]}`, detail: proposal ? { proposal } : undefined })
  return activeAnswer(app.db, repo, reason)!
}

export function withdrawAnswer(app: App, id: string, by: string, why?: string): StandingRow {
  const row = app.db.prepare('SELECT * FROM standing_answers WHERE id = ?').get(id) as StandingRow | undefined
  if (!row) throw Object.assign(new Error(`no standing answer ${id}`), { statusCode: 404 })
  if (row.withdrawn_at) return row
  app.db.prepare('UPDATE standing_answers SET withdrawn_at = ?, withdrawn_by = ?, withdrawn_why = ? WHERE id = ?').run(now(), by, why ?? null, id)
  logEvent(app.db, { code: 'STANDING_WITHDRAWN', repo: row.repo_key, message: `standing answer withdrawn by ${by} (${STANDING_TEXT[row.reason]})${why ? `: ${why}` : ''}` })
  return { ...row, withdrawn_at: now(), withdrawn_by: by, withdrawn_why: why ?? null }
}

/** A person reverted a push: when it went out under a standing answer, that answer is over. */
export function withdrawOnRevert(app: App, p: ProposalRow, title: string, by: string): void {
  if (!p.standing_id) return
  const row = app.db.prepare('SELECT * FROM standing_answers WHERE id = ?').get(p.standing_id) as StandingRow | undefined
  if (!row || row.withdrawn_at) return
  withdrawAnswer(app, row.id, by, `${p.id} was reverted`)
  addItem(app.db, {
    kind: 'report', repo: p.repo_key,
    title: `Standing answer withdrawn: untested fixes ask you again on ${p.repo_key}`,
    body: `You reverted "${title}", which was pushed under it. It can be given again from the next untested fix.`,
  })
}

// ── untested fixes ──────────────────────────────────────────────────────────────────────────

/** Whether the line's own CI failed when it was last read (`watchLines`), whatever became of the alert. */
export function lineIsRed(app: App, repo: RepoRow): boolean {
  return app.config.current.ci.enabled && repo.line_ci === 'failure'
}

/** Why the standing answer does not cover this untested fix, from what is stored; undefined when it does. */
function heldFor(app: App, p: ProposalRow, repo: RepoRow): string | undefined {
  const def = app.checks.get(p.check_kind)
  const s = def ? settingsFor(app, repo, def) : undefined
  if (!s?.auto_submit) return 'auto-submit is off for this check'
  if (p.delivery !== 'push' || !['push', 'auto'].includes(s.delivery)) return `delivery is ${p.delivery !== 'push' ? p.delivery : s.delivery}, not push`
  if (p.sensitive && repo.visibility !== 'private') return 'it is sensitive and the repository is public'
  const patch = p.patch ?? ''
  const stats = diffStats(patch, patch.length >= PATCH_MAX)
  if (stats.truncated) return 'the diff is too large to store whole'
  if (stats.lines > AUTO_PUSH_MAX_LINES) return `${stats.lines} lines changed (at most ${AUTO_PUSH_MAX_LINES})`
  if (stats.files > AUTO_PUSH_MAX_FILES) return `${stats.files} files changed (at most ${AUTO_PUSH_MAX_FILES})`
  if (lineIsRed(app, repo)) return `CI is red on ${repo.line}`
  return undefined
}

/** The answer that lets this untested fix go out now, or why it still asks (`held` only when there is an answer). */
export async function untestedAnswer(app: App, p: ProposalRow): Promise<{ answer?: StandingRow; held?: string }> {
  const repo = getRepo(app.db, p.repo_key)
  const answer = activeAnswer(app.db, repo.key, 'untested')
  if (!answer) return {}
  const held = heldFor(app, p, repo)
  if (held) return { held }
  // A repository may have gone public since its visibility was stored (§9.1).
  if (p.sensitive && (await visibility(app, repo)) !== 'private') return { held: 'it is sensitive and the repository is public' }
  return { answer }
}

/** Proposals whose open approval item asks only because nothing tested them. */
function askingUntested(db: Db, repo?: string): ProposalRow[] {
  return db
    .prepare(
      `SELECT p.* FROM proposals p JOIN activity a ON a.ref_id = p.id
        WHERE a.kind = 'proposal-ready' AND a.state = 'open' AND a.ask = 'untested' AND p.state = 'ready' ${repo ? 'AND p.repo_key = ?' : ''}
        ORDER BY p.updated_at`,
    )
    .all(...(repo ? [repo] : [])) as ProposalRow[]
}

/**
 * Untested fixes that wait on a person and that a standing answer now covers: it was just given,
 * or the line's CI passes again. Their items close and the tick delivers them, at the pace of the
 * hourly delivery cap (`retryAutoSubmits`). Returns how many.
 */
export async function releaseUntested(app: App, repo?: string): Promise<number> {
  // Without the tick nothing would deliver them: they stay with the person.
  if (!app.config.current.schedule.enabled) return 0
  let n = 0
  for (const p of askingUntested(app.db, repo)) {
    if (!(await untestedAnswer(app, p)).answer) continue
    const marked = app.db.prepare("UPDATE proposals SET auto_waiting = 1 WHERE id = ? AND state = 'ready'").run(p.id).changes
    if (!marked) continue
    const item = app.db.prepare("SELECT id FROM activity WHERE ref_id = ? AND kind = 'proposal-ready' AND state = 'open'").get(p.id) as { id: string } | undefined
    if (item) resolveItem(app.db, item.id, 'released', 'covered by your standing answer', BY_STANDING)
    n++
  }
  return n
}

/**
 * What the approval of one proposal can offer beside Approve: why it asks, whether an *always*
 * button applies (and how many waiting fixes it would release), why an answer that exists does
 * not cover it, and whether the repository has CI at all.
 */
export interface UntestedAsk {
  always: boolean
  /** Other fixes waiting on this repository that the answer would release. */
  waiting: number
  /** Why this one still asks (or would) under a standing answer. */
  held?: string
  given: boolean
  has_ci: boolean
}

export async function untestedAsk(app: App, p: ProposalRow): Promise<UntestedAsk | null> {
  if (p.state !== 'ready' || evidenceOf(p) !== 'untested') return null
  const repo = getRepo(app.db, p.repo_key)
  const def = app.checks.get(p.check_kind)
  const s = def ? settingsFor(app, repo, def) : undefined
  // Without auto-submit it asks for approval whatever was tested.
  if (!s?.auto_submit || p.delivery !== 'push') return null
  const given = !!activeAnswer(app.db, repo.key, 'untested')
  const held = heldFor(app, p, repo)
  const sensitive = !!p.sensitive && repo.visibility !== 'private'
  return {
    given, ...(held && { held }),
    // Never offered on a sensitive fix of a public repository: the answer would not cover it.
    always: !given && !sensitive,
    waiting: askingUntested(app.db, repo.key).filter((o) => o.id !== p.id && !heldFor(app, o, repo)).length,
    has_ci: await hasWorkflows(app, repo),
  }
}

// ── failed fixes ────────────────────────────────────────────────────────────────────────────

/** Remember that these findings had their one retry, on the input they have now. */
export function markRetried(db: Db, findings: FindingRow[]): void {
  const mark = db.prepare('UPDATE findings SET auto_retried = input_hash WHERE id = ?')
  for (const f of findings) mark.run(f.id)
}

/** Findings a *failed* fix blocked: a rejected, reverted or reported one was a person's or the validator's no. */
export function failedFixFindings(db: Db, repo: string, check: string): FindingRow[] {
  const state = db.prepare('SELECT state FROM proposals WHERE id = ?')
  return blockedFindings(db, repo, check).filter((f) => f.failed_by && (state.get(f.failed_by) as { state: string } | undefined)?.state === 'failed')
}

/**
 * The tick's half of the `failed-fix` answer: findings blocked by a failed fix are eligible again
 * once per input (the sweep starts the fix, after its usual pause), and an alert whose findings
 * all had their retry is marked seen. They stay blocked until their code changes.
 */
export function applyFailedFixAnswers(app: App): void {
  const open = app.db
    .prepare(
      `SELECT a.id, a.repo_key, substr(a.ref_id, ?) AS check_kind FROM activity a
         JOIN standing_answers s ON s.repo_key = a.repo_key AND s.reason = 'failed-fix' AND s.withdrawn_at IS NULL
        WHERE a.kind = 'alert' AND a.state = 'open' AND a.ref_id LIKE ?`,
    )
    .all(BLOCKED_PREFIX.length + 1, `${BLOCKED_PREFIX}%`) as { id: string; repo_key: string; check_kind: string }[]
  for (const a of open) {
    const def = app.checks.get(a.check_kind)
    const s = def ? settingsFor(app, getRepo(app.db, a.repo_key), def) : undefined
    // Nothing would start the retry: the alert stays with the person.
    if (!s?.enabled || !s.armed || s.delivery === 'report') continue
    const blocked = blockedFindings(app.db, a.repo_key, a.check_kind)
    const failed = failedFixFindings(app.db, a.repo_key, a.check_kind)
    const fresh = failed.filter((f) => f.auto_retried !== f.input_hash)
    if (fresh.length) {
      markRetried(app.db, fresh)
      for (const f of fresh) retryFinding(app.db, f.id)
      logEvent(app.db, { code: 'FINDINGS_RETRIED', repo: a.repo_key, message: `${fresh.length} blocked ${a.check_kind} finding(s) made eligible again by a standing answer (once)` })
      if (fresh.length === blocked.length) resolveItem(app.db, a.id, 'retried', 'retried once by your standing answer', BY_STANDING)
    } else if (failed.length && failed.length === blocked.length) {
      resolveItem(app.db, a.id, 'seen', 'failed again after its one retry; blocked until the code changes', BY_STANDING)
      logEvent(app.db, { code: 'STANDING_SEEN', repo: a.repo_key, message: `${blocked.length} ${a.check_kind} finding(s) failed again after one retry: marked seen by a standing answer, blocked until their code changes` })
    }
  }
}

// ── offers ──────────────────────────────────────────────────────────────────────────────────

export interface StandingOffer {
  repo: string
  reason: StandingReason
  text: string
  /** Plain answers in a row. */
  count: number
}

const NOT_A_PERSON = `('auto', 'mcp', '${BY_STANDING}')`

/** The plain yes and the no of each reason, as resolved Activity items (`a`). A yes counts only where the answer could apply: pushes. */
const YES: Record<StandingReason, string> = {
  untested: "kind = 'proposal-ready' AND ask = 'untested' AND sensitive = 0 AND resolution = 'delivered' AND EXISTS (SELECT 1 FROM proposals p WHERE p.id = a.ref_id AND p.delivery = 'push')",
  'failed-fix': `kind = 'alert' AND ref_id LIKE '${BLOCKED_PREFIX}%' AND resolution = 'retried'`,
}
const NO: Record<StandingReason, string> = {
  untested: "kind = 'proposal-ready' AND ask = 'untested' AND resolution = 'rejected'",
  'failed-fix': `kind = 'alert' AND ref_id LIKE '${BLOCKED_PREFIX}%' AND resolution IN ('seen', 'dismissed')`,
}

/** Repositories where a person gave the same answer often enough in a row to be asked once for all. */
export function offers(app: App, repo?: string): StandingOffer[] {
  const out: StandingOffer[] = []
  for (const reason of STANDING_REASONS) {
    const rows = app.db
      .prepare(
        `SELECT r.key AS repo, d.at AS declined, (
            SELECT COUNT(*) FROM activity a WHERE a.repo_key = r.key AND a.state = 'resolved' AND ${YES[reason]}
              AND a.resolved_by IS NOT NULL AND a.resolved_by NOT IN ${NOT_A_PERSON}
              AND a.resolved_at > MAX(
                COALESCE(d.at, ''),
                COALESCE((SELECT MAX(withdrawn_at) FROM standing_answers WHERE repo_key = r.key AND reason = ?), ''),
                COALESCE((SELECT MAX(resolved_at) FROM activity WHERE repo_key = r.key AND state = 'resolved' AND ${NO[reason]}), ''),
                ${reason === 'untested' ? "COALESCE((SELECT MAX(updated_at) FROM proposals WHERE repo_key = r.key AND state = 'reverted'), '')" : "''"})
          ) AS n
           FROM repos r LEFT JOIN standing_declined d ON d.repo_key = r.key AND d.reason = ?
          WHERE NOT EXISTS (SELECT 1 FROM standing_answers s WHERE s.repo_key = r.key AND s.reason = ? AND s.withdrawn_at IS NULL)
            ${repo ? 'AND r.key = ?' : ''}
          ORDER BY r.key`,
      )
      .all(reason, reason, reason, ...(repo ? [repo] : [])) as { repo: string; declined: string | null; n: number }[]
    for (const r of rows) {
      if (r.n >= (r.declined ? OFFER_AGAIN_AFTER : OFFER_AFTER)) out.push({ repo: r.repo, reason, text: STANDING_TEXT[reason], count: r.n })
    }
  }
  return out
}

/** A person said no to the offer: it comes back after `OFFER_AGAIN_AFTER` more answers, not after a while. */
export function declineOffer(app: App, repo: string, reason: StandingReason, by: string): void {
  assertPerson(by)
  getRepo(app.db, repo)
  app.db.prepare('INSERT INTO standing_declined (repo_key, reason, at) VALUES (?, ?, ?) ON CONFLICT (repo_key, reason) DO UPDATE SET at = excluded.at').run(repo, reason, now())
  logEvent(app.db, { code: 'STANDING_DECLINED', repo, message: `standing answer declined by ${by}: ${STANDING_TEXT[reason]}` })
}

// ── what a person sees ──────────────────────────────────────────────────────────────────────

const LISTED_PUSHES = 50

export interface StandingView {
  id: string
  repo: string
  reason: StandingReason
  text: string
  given_by: string
  given_at: string
  proposal_id: string | null
  /** Why it is not applied right now. */
  paused?: string
  /** Untested fixes pushed under it: how many, and the latest. */
  pushed: number
  pushes: { id: string; title: string; check: string; state: string; at: string }[]
}

export function standingAnswers(app: App, repo?: string): StandingView[] {
  const rows = app.db.prepare(`SELECT * FROM standing_answers WHERE withdrawn_at IS NULL ${repo ? 'AND repo_key = ?' : ''} ORDER BY repo_key, reason`).all(...(repo ? [repo] : [])) as StandingRow[]
  return rows.map((r) => {
    const where = "FROM proposals WHERE standing_id = ? AND state IN ('landed', 'reverted')"
    const { n } = app.db.prepare(`SELECT COUNT(*) AS n ${where}`).get(r.id) as { n: number }
    const pushes = app.db.prepare(`SELECT id, summary, sensitive, check_kind, state, updated_at ${where} ORDER BY updated_at DESC LIMIT ${LISTED_PUSHES}`).all(r.id) as Pick<ProposalRow, 'id' | 'summary' | 'sensitive' | 'check_kind' | 'state' | 'updated_at'>[]
    const target = getRepo(app.db, r.repo_key)
    return {
      id: r.id, repo: r.repo_key, reason: r.reason, text: STANDING_TEXT[r.reason], given_by: r.given_by, given_at: r.given_at, proposal_id: r.proposal_id,
      ...(r.reason === 'untested' && lineIsRed(app, target) && { paused: `CI is red on ${target.line}: untested fixes ask again until it passes` }),
      pushed: n,
      pushes: pushes.map((p) => ({ id: p.id, title: p.sensitive ? `${p.check_kind}: maintenance` : (p.summary ?? '').split('\n')[0]!.replace(/^#+\s*/, '').slice(0, 100) || p.check_kind, check: p.check_kind, state: p.state, at: p.updated_at })),
    }
  })
}

// ── CI on Lamplighter's branches ────────────────────────────────────────────────────────────

/** Whether the repository has workflow files on its line, so CI that never reports is told from no CI. */
async function hasWorkflows(app: App, repo: RepoRow): Promise<boolean> {
  try {
    const out = await git(['ls-tree', '-r', '--name-only', `refs/remotes/origin/${repo.line}`, '--', '.github/workflows', '.gitea/workflows', '.forgejo/workflows'], { gitDir: app.mirrors.gitDir(repo) })
    return out.split('\n').some((f) => /\.ya?ml$/.test(f.trim()))
  } catch {
    // Unreadable mirror: only the wording of a button depends on it.
    return false
  }
}

const CI_CATEGORY = 'missing-ci'
const CI_ANCHOR = 'lamplighter-branches'

/**
 * A person asks for CI that covers Lamplighter's fixes. It becomes an admitted `build` finding,
 * so the workflow is written, validated and delivered like any fix. A `pull_request` trigger alone
 * would not do: a fix delivered as a push is a branch with no pull request.
 */
export async function requestCi(app: App, key: string, by: string): Promise<{ finding: string; result: string }> {
  const repo = getRepo(app.db, key)
  const print = fingerprint('build', CI_CATEGORY, CI_ANCHOR)
  const known = app.db.prepare("SELECT * FROM findings WHERE repo_key = ? AND check_kind = 'build' AND fingerprint = ?").get(key, print) as FindingRow | undefined
  if (known && ['admitted', 'proposed'].includes(known.state)) return { finding: known.id, result: 'already asked for' }
  const has = await hasWorkflows(app, repo)
  const title = has ? "CI does not run on Lamplighter's branches" : 'No CI runs the tests or the build'
  const body = [
    has ? "The repository has CI, but it reports nothing on the branches Lamplighter pushes its fixes to, so each fix lands untested." : 'Nothing runs the tests or the build, so each fix lands untested.',
    'Run the tests, or the build where there are no tests, on every push to `lamplighter/**` branches and on pull requests.',
    'A `pull_request` trigger alone is not enough: Lamplighter pushes a branch and reads its result without opening a pull request.',
    'Do not publish, release or deploy from these branches, and give the job read-only permissions.',
  ].join('\n\n')
  const t = now()
  const id = known?.id ?? newId('f')
  // Together, so a refused decision leaves nothing half-written.
  app.db.transaction(() => {
    if (known) app.db.prepare('UPDATE findings SET title = ?, body = ?, updated_at = ? WHERE id = ?').run(title, body, t, known.id)
    else {
      app.db
        .prepare(
          `INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, input_hash, state, first_round, last_round, source, created_at, updated_at)
           VALUES (?, ?, 'build', ?, ?, ?, ?, ?, 'major', ?, 'open', '', '', 'feedback', ?, ?)`,
        )
        .run(id, key, print, CI_CATEGORY, CI_ANCHOR, title, body, print, t, t)
    }
    if (known && ['fixed', 'gone'].includes(known.state)) {
      // Settled once and asked for again: new work, held by no old proposal and blocked by no old attempt.
      decide(app.db, { id, decision: 'reopen', by: decidedBy(by), actor: by, rationale: `Asked for again after it was ${known.state}.`, checkRevision: app.checks.get('build')?.revision })
      app.db.prepare('UPDATE findings SET blocked_input = NULL WHERE id = ?').run(id)
    }
    personDecides(app, id, 'take', "Asked for CI on Lamplighter's branches.", by)
  })()
  const state = getFinding(app.db, id)!.state
  return { finding: id, result: state === 'admitted' ? 'a fix is on its way when the build check is armed' : state }
}
