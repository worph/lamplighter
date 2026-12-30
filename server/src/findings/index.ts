import { createHash } from 'node:crypto'
import type { Db } from '../db/index.js'
import { newId, now } from '../db/index.js'
import { git } from '../forges/gitcli.js'

/** A finding as a round reports it (a model's `record_finding`, or a detector), before reconcile. */
export interface RecordedFinding {
  category: string
  anchor: string
  title: string
  body: string
  severity: 'critical' | 'major' | 'minor'
  existing_id?: string
}

/**
 * `open` is raised and not judged yet; admission (§6.4) moves it to `admitted` (work), `deferred`
 * (not now) or `declined`. Only an admitted finding enters a proposal.
 */
export type FindingState = 'open' | 'admitted' | 'deferred' | 'declined' | 'dismissed' | 'proposed' | 'fixed' | 'gone'
export const FINDING_STATES: FindingState[] = ['open', 'admitted', 'deferred', 'declined', 'dismissed', 'proposed', 'fixed', 'gone']

export type DecisionKind = 'admit' | 'defer' | 'decline' | 'dismiss' | 'take' | 'reopen'
export type DecidedBy = 'rule' | 'arbiter' | 'user' | 'mcp'

/** What each decision leaves the finding as. */
const AFTER: Record<DecisionKind, FindingState> = {
  admit: 'admitted', take: 'admitted', defer: 'deferred', decline: 'declined', dismiss: 'dismissed', reopen: 'open',
}

/** Which states a decision may be taken from: admission judges what is open; a person may take back what was put aside. */
const FROM: Record<DecisionKind, FindingState[]> = {
  admit: ['open'],
  defer: ['open'],
  decline: ['open'],
  take: ['open', 'deferred', 'declined', 'dismissed'],
  dismiss: ['open', 'admitted', 'deferred', 'declined'],
  reopen: ['admitted', 'deferred', 'declined', 'dismissed', 'gone', 'fixed'],
}

export interface DecisionRow {
  id: string
  finding_id: string
  decision: DecisionKind
  by: DecidedBy
  actor: string
  rationale: string
  precedents: string
  input_hash: string
  check_revision: number
  session_id: string | null
  at: string
  /** JSON `Until`: what a deferral waits for (§6.6). Null for every other decision. */
  until: string | null
  /** JSON `Lead`: a suspected finding the arbiter named, for a probe round (§6.6). */
  lead: string | null
}

/**
 * What a deferral waits for (§6.6, D13). At most one of `lands`, `capacity` and `person` names
 * the condition; `date` is the backstop every arbiter deferral carries (and alone, the condition).
 */
export interface Until {
  /** Judged again once every one of these findings is fixed, gone or dismissed, or its fix was rejected. */
  lands?: string[]
  /** Judged again once the repo's backlog is clear and it is under its attention cap. */
  capacity?: true
  /**
   * A choice between behaviours that only a person makes: the question, its options, and the option
   * the arbiter recommends (one of `options`, word for word) with why, so a person can accept a default.
   */
  person?: { question?: string; options?: string[]; recommended?: string; why?: string }
  /** Judged again once this passes (ISO date). */
  date?: string
}

export type UntilKind = 'lands' | 'capacity' | 'person' | 'date'

export function untilKind(u: Until): UntilKind {
  return u.lands?.length ? 'lands' : u.capacity ? 'capacity' : u.person ? 'person' : 'date'
}

/** A suspected finding the arbiter saw inside another one: it never records it, a probe round may (invariant 11). */
export interface Lead {
  check: string
  category: string
  anchor: string
  claim: string
}

/** A probe round (§6.6): one check over a lead's files, with its claim as the brief. */
export interface Probe {
  files: string[]
  brief: string
  /** The finding whose arbitration named the lead. */
  parent: string
}

export function parseJson<T>(s: string | null | undefined): T | undefined {
  if (!s) return undefined
  try {
    return JSON.parse(s) as T
  } catch {
    return undefined
  }
}

export interface FindingRow {
  id: string
  repo_key: string
  check_kind: string
  fingerprint: string
  category: string
  anchor: string
  title: string
  body: string
  severity: string
  sensitive: number
  input_hash: string
  state: FindingState
  first_round: string
  last_round: string
  proposal_id: string | null
  blocked_input: string | null
  /** The last proposal for it that did not land (failed, rejected, reverted): its error is why. */
  failed_by: string | null
  /** A person's note for the next attempt, given with Retry. */
  guidance: string | null
  source: string
  source_ref: string | null
  /** Declined as the same as this finding: it follows its twin (§6.6). */
  duplicate_of: string | null
  /** Full rounds in a row that did not raise it; a review check's finding is gone at `GONE_AFTER_MISSES` (§6.2). */
  missed: number
  /** The input a standing answer (or a person giving one) had it retried on: once per input (§9.3). */
  auto_retried: string | null
  created_at: string
  updated_at: string
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24)

/** The path part of an anchor: `src/a.ts#foo` → `src/a.ts`, `src/a.ts:12-20` → `src/a.ts`. */
export function anchorPath(anchor: string): string {
  return anchor.split('#')[0]!.replace(/:\d+(-\d+)?$/, '').trim()
}

/** Line numbers move, case drifts; the identity is check + category + what it is about. */
export function fingerprint(check: string, category: string, anchor: string): string {
  const a = anchor.trim().toLowerCase().replace(/:\d+(-\d+)?(?=#|$)/, '').replace(/\s+/g, ' ')
  return sha(`${check}|${category}|${a}`)
}

/**
 * What a finding is *about*, as bytes: the blob id of its file at the reviewed commit, or the
 * anchor itself when it is not a file (a package, a module). A dismissal holds while this holds.
 */
export async function inputHash(worktree: string, commit: string, anchor: string): Promise<string> {
  const p = anchorPath(anchor)
  if (p && !p.includes(':')) {
    try {
      return (await git(['rev-parse', `${commit}:${p}`], { cwd: worktree })).trim()
    } catch {
      /* not a file at that commit */
    }
  }
  return sha(`anchor|${anchor}`)
}

export function getFinding(db: Db, id: string): FindingRow | undefined {
  return db.prepare('SELECT * FROM findings WHERE id = ?').get(id) as FindingRow | undefined
}

export function listFindings(db: Db, f: { repo?: string; check?: string; state?: string; limit?: number } = {}): FindingRow[] {
  const where: string[] = []
  const args: unknown[] = []
  if (f.repo) where.push('repo_key = ?'), args.push(f.repo)
  if (f.check) where.push('check_kind = ?'), args.push(f.check)
  if (f.state) where.push('state = ?'), args.push(f.state)
  const sql = `SELECT * FROM findings ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY CASE state WHEN 'open' THEN 0 WHEN 'admitted' THEN 0 WHEN 'proposed' THEN 1 WHEN 'deferred' THEN 2 WHEN 'declined' THEN 2 WHEN 'dismissed' THEN 3 ELSE 4 END,
      CASE severity WHEN 'critical' THEN 0 WHEN 'major' THEN 1 ELSE 2 END, updated_at DESC LIMIT ?`
  return db.prepare(sql).all(...args, Math.min(f.limit ?? 500, 2000)) as FindingRow[]
}

export interface ReconcileResult {
  ids: string[]
  created: number
  updated: number
  reopened: number
  stillDismissed: number
  /** Deferred or declined, re-raised against the same facts: the decision stands (invariant 12). */
  held: number
  gone: number
  /** Not raised by this full round, but kept: one miss of a review is not proof it is gone (§6.2). */
  missed: number
}

const DAY_MS = 86_400_000

/**
 * Full rounds in a row a review check's finding must be missing from before it is gone. A review
 * is a model's reading, and one reading can skip what the next one sees: a single miss would turn
 * the lamp green and the next round yellow again (§6.2). A detector's result is deterministic, so
 * a detector-only check's finding is gone at its first miss.
 */
export const GONE_AFTER_MISSES = 2

/**
 * Fold one round's findings into the table. Same fingerprint (or the `existing_id` the model gave)
 * is the same finding; a dismissed one stays dismissed unless its input changed (invariant 7), and a
 * deferred or declined one stays so unless its input, the check's revision or the check's cadence
 * moved past its decision (invariant 12). A full round is authoritative for its check: what it no
 * longer raises is gone, among the findings rounds raised (an issue's are its own), at once for a
 * detector-only check and after `GONE_AFTER_MISSES` full rounds in a row for a review.
 */
export async function reconcile(
  db: Db,
  args: {
    repo: string; check: string; revision: number; cadenceDays: number; roundId: string; scope: 'diff' | 'full'; sensitive: boolean
    worktree: string; commit: string; recorded: RecordedFinding[]
    /** Who raises what this round creates: `round` by default; `lead` for a probe, with its parent finding (§6.6). */
    source?: { kind: string; ref: string | null }
    /** Anchors the round's detectors could not check: a full round leaves their findings as they are. */
    unchecked?: string[]
    /** The findings come from detectors only (no review): one full round without one is proof it is gone. */
    deterministic?: boolean
  },
): Promise<ReconcileResult> {
  const r: ReconcileResult = { ids: [], created: 0, updated: 0, reopened: 0, stillDismissed: 0, held: 0, gone: 0, missed: 0 }
  const t = now()
  for (const f of args.recorded) {
    const fp = fingerprint(args.check, f.category, f.anchor)
    const hash = await inputHash(args.worktree, args.commit, f.anchor)
    const existing = matchFinding(db, args.repo, args.check, f.existing_id, fp)
    if (!existing) {
      const id = newId('f')
      db.prepare(
        `INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, sensitive, input_hash, state, first_round, last_round, source, source_ref, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`,
      ).run(
        id, args.repo, args.check, fp, f.category, f.anchor, f.title, f.body, f.severity, args.sensitive ? 1 : 0, hash, args.roundId, args.roundId,
        args.source?.kind ?? 'round', args.source?.ref ?? null, t, t,
      )
      r.ids.push(id)
      r.created++
      continue
    }
    r.ids.push(existing.id)
    // Only a finding in a proposal keeps that proposal. One raised again after it was fixed (or
    // gone) is new work: holding on to the old proposal would make it look taken, so it would never
    // be fixed again, nor counted as waiting (0.13.1).
    const refresh = (state: FindingState) =>
      db.prepare("UPDATE findings SET state = ?, title = ?, body = ?, severity = ?, input_hash = ?, last_round = ?, missed = 0, proposal_id = CASE WHEN ? = 'proposed' THEN proposal_id ELSE NULL END, updated_at = ? WHERE id = ?").run(
        state, f.title, f.body, f.severity, hash, args.roundId, state, t, existing.id,
      )
    if (existing.state === 'dismissed' || existing.state === 'deferred' || existing.state === 'declined') {
      const why = reopenReason(existing, lastDecision(db, existing.id), hash, args)
      if (!why) {
        db.prepare('UPDATE findings SET last_round = ?, missed = 0 WHERE id = ?').run(args.roundId, existing.id)
        if (existing.state === 'dismissed') r.stillDismissed++
        else r.held++
        continue
      }
      refresh('open')
      // Raised again on new facts, a duplicate is a finding of its own again (invariant 7, §6.6).
      db.prepare('UPDATE findings SET duplicate_of = NULL WHERE id = ?').run(existing.id)
      insertDecision(db, { id: existing.id, decision: 'reopen', by: 'rule', actor: 'lamplighter', rationale: `Raised again: ${why}.`, inputHash: hash, checkRevision: args.revision })
      r.reopened++
      continue
    }
    const state = existing.state === 'gone' || existing.state === 'fixed' ? 'open' : existing.state
    refresh(state)
    if (state !== existing.state) {
      // Recorded, so a lamp that turns yellow again for something it had settled can be counted (§11.4).
      insertDecision(db, { id: existing.id, decision: 'reopen', by: 'rule', actor: 'lamplighter', rationale: `Raised again after it was ${existing.state}.`, inputHash: hash, checkRevision: args.revision })
      r.reopened++
    } else r.updated++
  }
  if (args.scope === 'full') retireMissing(db, args, new Set(r.ids), t, r)
  return r
}

/** The finding a recorded one is: the one the model named, if it is this repo's and check's, else the one with its fingerprint. */
function matchFinding(db: Db, repo: string, check: string, existingId: string | undefined, fp: string): FindingRow | undefined {
  const byId = existingId ? getFinding(db, existingId) : undefined
  if (byId && byId.repo_key === repo && byId.check_kind === check) return byId
  return db.prepare('SELECT * FROM findings WHERE repo_key = ? AND check_kind = ? AND fingerprint = ?').get(repo, check, fp) as FindingRow | undefined
}

/**
 * Why a put-aside finding raised again is open again, or undefined when its decision stands: a
 * dismissal holds while its input holds (invariant 7); a deferral or decline also yields to the
 * check's revision and to its cadence (invariant 12).
 */
function reopenReason(existing: FindingRow, d: DecisionRow | undefined, hash: string, args: { revision: number; cadenceDays: number }): string | undefined {
  if (!d || d.input_hash !== hash) return 'what it is about changed'
  if (existing.state === 'dismissed') return undefined
  if (d.check_revision < args.revision) return 'the check was revised'
  // A deferral that waits only for a date is not revived by age alone (study R6): on the same
  // input and revision, judging it again only moves a lamp with no change in the repository.
  const u = d.until ? (JSON.parse(d.until) as Until) : undefined
  if (existing.state === 'deferred' && u && untilKind(u) === 'date') return undefined
  if (Date.now() - Date.parse(d.at) > args.cadenceDays * DAY_MS) return "the check's cadence passed"
  return undefined
}

/**
 * The full-round sweep (§6.2): what a round raised and this full round did not is gone, at once for
 * a detector-only check and after `GONE_AFTER_MISSES` full rounds in a row for a review.
 */
function retireMissing(db: Db, args: { repo: string; check: string; unchecked?: string[]; deterministic?: boolean }, seen: Set<string>, t: string, r: ReconcileResult): void {
  const unchecked = new Set(args.unchecked ?? [])
  const left = db
    .prepare("SELECT id, anchor, missed FROM findings WHERE repo_key = ? AND check_kind = ? AND source IN ('round','lead') AND state IN ('open','admitted','deferred','declined')")
    .all(args.repo, args.check) as { id: string; anchor: string; missed: number }[]
  for (const { id, anchor, missed } of left) {
    // Not raised because it could not be looked at (invariant 6) is not gone.
    if (seen.has(id) || unchecked.has(anchor)) continue
    if (args.deterministic || missed + 1 >= GONE_AFTER_MISSES) {
      db.prepare("UPDATE findings SET state = 'gone', missed = ?, updated_at = ? WHERE id = ?").run(missed + 1, t, id)
      r.gone++
    } else {
      db.prepare('UPDATE findings SET missed = ? WHERE id = ?').run(missed + 1, id)
      r.missed++
    }
  }
}

export interface DecisionInput {
  id: string
  decision: DecisionKind
  by: DecidedBy
  actor: string
  rationale: string
  checkRevision?: number
  precedents?: string[]
  session?: string
  /** What a deferral waits for (§6.6); ignored on other decisions. */
  until?: Until
  /** On a defer or decline: a suspected finding for a probe round (§6.6). */
  lead?: Lead
  /** On a decline: the finding this one is the same as; it follows that twin (§6.6). */
  duplicateOf?: string
}

function insertDecision(db: Db, d: Omit<DecisionInput, 'checkRevision' | 'duplicateOf'> & { inputHash: string; checkRevision: number }): void {
  db.prepare(
    `INSERT INTO decisions (id, finding_id, decision, by, actor, rationale, precedents, input_hash, check_revision, session_id, at, until, lead)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId('d'), d.id, d.decision, d.by, d.actor, d.rationale, JSON.stringify(d.precedents ?? []), d.inputHash, d.checkRevision, d.session ?? null, now(),
    d.until ? JSON.stringify(d.until) : null, d.lead ? JSON.stringify(d.lead) : null,
  )
}

export class DecisionError extends Error {}

/**
 * The one way a finding is judged: a decision row, and the state it leaves the finding in. A person
 * may dismiss, take back or reopen; rules and the arbiter only judge what is open, and nobody but a
 * person puts a sensitive finding aside for good (§6.4).
 */
export function decide(db: Db, d: DecisionInput): FindingRow {
  const f = getFinding(db, d.id)
  if (!f) throw new DecisionError(`no finding ${d.id}`)
  if (!FROM[d.decision].includes(f.state)) throw new DecisionError(`a ${f.state} finding cannot be given "${d.decision}"`)
  if ((d.decision === 'dismiss' || d.by === 'arbiter') && !d.rationale.trim()) throw new DecisionError(`a ${d.decision} needs a reason`)
  if (d.decision === 'decline' && f.sensitive && d.by !== 'user') throw new DecisionError('a sensitive finding is not declined: defer it, so a person sees it')
  if (d.duplicateOf && d.decision !== 'decline') throw new DecisionError('only a decline names a duplicate')
  const until = d.decision === 'defer' ? d.until : undefined
  const lead = d.decision === 'defer' || d.decision === 'decline' ? d.lead : undefined
  db.transaction(() => {
    insertDecision(db, { ...d, until, lead, rationale: d.rationale.trim(), inputHash: f.input_hash, checkRevision: d.checkRevision ?? 0 })
    // A finding judged anew is nobody's duplicate any more, unless this decision says it is.
    db.prepare('UPDATE findings SET state = ?, proposal_id = CASE WHEN ? THEN NULL ELSE proposal_id END, duplicate_of = ?, updated_at = ? WHERE id = ?').run(
      AFTER[d.decision], d.decision === 'reopen' ? 1 : 0, d.duplicateOf ?? null, now(), d.id,
    )
  })()
  return getFinding(db, d.id)!
}

/** Who calls is who decides: the MCP is not a person (invariant 9). */
export function decidedBy(caller: string): DecidedBy {
  return caller === 'mcp' ? 'mcp' : 'user'
}

export function dismiss(db: Db, id: string, reason: string, by: string): FindingRow {
  return decide(db, { id, decision: 'dismiss', by: decidedBy(by), actor: by, rationale: reason })
}

export function lastDecision(db: Db, id: string): DecisionRow | undefined {
  return db.prepare('SELECT * FROM decisions WHERE finding_id = ? ORDER BY at DESC, rowid DESC LIMIT 1').get(id) as DecisionRow | undefined
}

export function decisionsOf(db: Db, id: string): DecisionRow[] {
  return db.prepare('SELECT * FROM decisions WHERE finding_id = ? ORDER BY at DESC, rowid DESC LIMIT 50').all(id) as DecisionRow[]
}

// ── proposal-driven transitions (§6.2): admitted → proposed → fixed | back to admitted ───────────────

/**
 * An admitted finding a failed fix blocked (invariant 7): no fix takes it until its input changes
 * or a person retries it. It waits on a person, not on the pipeline, so it is not backlog.
 */
export const BLOCKED_SQL = "state = 'admitted' AND proposal_id IS NULL AND blocked_input IS NOT NULL AND blocked_input = input_hash"

/** Findings of one check on one repo that a failed fix blocked. */
export function blockedFindings(db: Db, repo: string, check: string): FindingRow[] {
  return db.prepare(`SELECT * FROM findings WHERE repo_key = ? AND check_kind = ? AND ${BLOCKED_SQL} ORDER BY updated_at`).all(repo, check) as FindingRow[]
}

/** A proposal took these findings on. */
export function markProposed(db: Db, ids: string[], proposalId: string, t: string = now()): void {
  const mark = db.prepare("UPDATE findings SET state = 'proposed', proposal_id = ?, updated_at = ? WHERE id = ?")
  for (const id of ids) mark.run(proposalId, t, id)
}

/** The proposal landed: its finding is fixed (only while that proposal still holds it). */
export function markFixed(db: Db, id: string, proposalId: string, t: string = now()): void {
  db.prepare("UPDATE findings SET state = 'fixed', updated_at = ? WHERE id = ? AND proposal_id = ?").run(t, id, proposalId)
}

/**
 * Hand a finding back to admitted: the work was wanted, this attempt was not. `block` remembers that this input was tried (invariant 7), so it
 * is not proposed again until what it is about changes. With `proposalId`, only while that
 * proposal still holds it.
 */
export function returnToAdmitted(db: Db, id: string, opts: { proposalId?: string; attempt?: string; block: boolean; t?: string }): void {
  const blocked = opts.block ? 'input_hash' : 'blocked_input'
  // A blocking return remembers the attempt, so a person sees why and the next author reads it.
  const attempt = opts.block ? (opts.attempt ?? opts.proposalId ?? null) : null
  const t = opts.t ?? now()
  const set = `state = 'admitted', proposal_id = NULL, blocked_input = ${blocked}, failed_by = COALESCE(?, failed_by), updated_at = ?`
  if (opts.proposalId !== undefined) {
    db.prepare(`UPDATE findings SET ${set} WHERE id = ? AND proposal_id = ?`).run(attempt, t, id, opts.proposalId)
  } else {
    db.prepare(`UPDATE findings SET ${set} WHERE id = ?`).run(attempt, t, id)
  }
}

/**
 * A person retries one finding: it is eligible again whatever blocked it, and `note` (when given;
 * empty clears it) goes to the next author. Returns false when it is not an admitted finding
 * waiting for a fix.
 */
export function retryFinding(db: Db, id: string, note?: string): boolean {
  const t = now()
  // One guarded statement: a refused retry must not store (or clear) the note.
  const eligible = "WHERE id = ? AND state = 'admitted' AND proposal_id IS NULL"
  if (note === undefined) return db.prepare(`UPDATE findings SET blocked_input = NULL, updated_at = ? ${eligible}`).run(t, id).changes > 0
  return db.prepare(`UPDATE findings SET blocked_input = NULL, guidance = ?, updated_at = ? ${eligible}`).run(note.trim() || null, t, id).changes > 0
}

/**
 * A person overrides invariant 7 for one check on one repo: findings a failed attempt blocked are
 * eligible again, before their code changes. Returns how many were unblocked.
 */
export function unblockFindings(db: Db, repo: string, check: string): number {
  return db
    .prepare(
      `UPDATE findings SET blocked_input = NULL, updated_at = ?
        WHERE repo_key = ? AND check_kind = ? AND state = 'admitted' AND proposal_id IS NULL
          AND blocked_input IS NOT NULL AND blocked_input = input_hash`,
    )
    .run(now(), repo, check).changes
}

/** The blob id of a file at a commit, or '' when that path is not there. Throws when git cannot tell (a missing commit). */
async function blobAt(gitDir: string, commit: string, path: string): Promise<string> {
  const line = (await git(['--literal-pathspecs', 'ls-tree', commit, '--', path], { gitDir })).split('\n')[0]!
  return line.split(/\s+/)[2] ?? ''
}

/**
 * Lift the blocks whose file has changed on the line since the attempt that failed (invariant 7).
 * A round only refreshes what it raises again, so without this a block outlived its reason: the
 * loop guard starts no round for Lamplighter's own commits, and a diff round may not raise the
 * finding again. The comparison is with the commit the failed fix was written on, not with
 * `input_hash`, which is as old as the last round that raised the finding.
 *
 * Only a failed attempt's block is lifted: one a person rejected or reverted, or an overhaul that
 * became a report, is not tried again because a neighbouring line moved. A finding that is not
 * about a file, or whose attempt's commit is gone, stays blocked. Returns the lifted findings.
 */
export async function liftStaleBlocks(db: Db, repo: string, gitDir: string, head: string): Promise<FindingRow[]> {
  const blocked = db
    .prepare(
      `SELECT f.*, p.base_sha AS tried_on FROM findings f JOIN proposals p ON p.id = f.failed_by
        WHERE f.repo_key = ? AND p.state = 'failed' AND f.state = 'admitted' AND f.proposal_id IS NULL
          AND f.blocked_input IS NOT NULL AND f.blocked_input = f.input_hash`,
    )
    .all(repo) as (FindingRow & { tried_on: string })[]
  // `updated_at` stays: `metCondition` reads a later one, with `failed_by` set, as a fix turned down since.
  const lift = db.prepare(`UPDATE findings SET blocked_input = NULL, input_hash = ? WHERE id = ? AND failed_by = ? AND ${BLOCKED_SQL}`)
  const lifted: FindingRow[] = []
  for (const f of blocked) {
    // Without a trailing slash, or ls-tree lists what a folder holds instead of the folder.
    const path = anchorPath(f.anchor).replace(/\/+$/, '')
    if (!path || path.includes(':') || f.tried_on === head) continue
    try {
      const [tried, current] = [await blobAt(gitDir, f.tried_on, path), await blobAt(gitDir, head, path)]
      if (tried === current) continue
      // The hash a round at `head` would store for it (`inputHash`).
      if (lift.run(current || sha(`anchor|${f.anchor}`), f.id, f.failed_by).changes) lifted.push(f)
    } catch {
      /* git could not compare: the block stands, and a person may still retry it */
    }
  }
  return lifted
}
