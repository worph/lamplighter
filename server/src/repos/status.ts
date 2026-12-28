import type { CheckDef } from '../checks/index.js'
import type { App } from '../context.js'
import { IN_FLIGHT_SQL } from '../delivery/index.js'
import { fixGate, retryAfter, type Gate, type GateCode } from '../sessions/engine.js'
import type { RepoRow } from './registry.js'

/**
 * "Why is this lamp not green?" in one line, per check and repo. Built from the same gate that
 * decides whether a fix starts (`fixGate`), plus what the gate does not cover: rounds that have
 * not run or failed, findings no one has judged yet, and findings a failed attempt blocked.
 *
 * `action` says what a person can do about it, so the UI can offer the button next to the line.
 */
export type ReasonCode =
  | 'off' | 'never-run' | 'round-failed' | 'lit'
  | 'judging' | 'blocked' | 'fixing' | 'ci' | 'awaiting-you' | 'held'
  | 'report' | 'no-write' | 'not-armed' | 'cap' | 'queued' | 'backoff' | 'starting'

export type ReasonAction = 'review-items' | 'retry' | 'fix' | 'open-proposal' | 'run-round' | 'settings'

export interface Reason {
  code: ReasonCode
  text: string
  action?: ReasonAction
  /** The proposal the line is about, when there is one. */
  proposal?: string
  /** Admitted findings no attempt will take until their input changes, or a person retries. */
  blocked: number
  /** When the oldest of those was blocked (the failed proposal's time), and why it failed. */
  blocked_since?: string
  blocked_why?: string
}

type BlockedInfo = Pick<Reason, 'blocked' | 'blocked_since' | 'blocked_why'>

const PROPOSAL_REASON: Record<string, { code: ReasonCode; text: string; action: ReasonAction }> = {
  drafting: { code: 'fixing', text: 'a fix is being written', action: 'open-proposal' },
  validating: { code: 'fixing', text: 'a fix is being validated', action: 'open-proposal' },
  ci: { code: 'ci', text: "a fix is waiting for the repository's CI", action: 'open-proposal' },
  ready: { code: 'awaiting-you', text: 'a validated fix waits for your approval', action: 'open-proposal' },
  submitted: { code: 'awaiting-you', text: 'a fix is out for review on the forge (PR or branch)', action: 'open-proposal' },
  held: { code: 'held', text: 'a sensitive fix is held: the repository is public and delivery is PR or branch, so it waits for you', action: 'open-proposal' },
  // A push held before 0.12.0, when every sensitive fix on a public repo was held.
  'held-push': { code: 'held', text: 'a sensitive fix is held (from before push delivery released them): deliver it with one click', action: 'open-proposal' },
}

/**
 * Fix gates explained by the gate's own sentence, keyed by gate code (which is also the reason
 * code): what a person can do, whether the blocked findings are appended to the text, and whether
 * the blocked count is reported at all (a disabled check blocks nothing).
 */
const GATE_REASON: Record<Exclude<GateCode, 'in-flight' | 'nothing'>, { action?: ReasonAction; withExtra?: boolean; noBlocked?: boolean }> = {
  cap: { action: 'review-items', withExtra: true },
  'not-armed': { action: 'fix', withExtra: true },
  report: { action: 'settings' },
  'no-write': { action: 'settings' },
  queued: { withExtra: true },
  off: { action: 'settings', noBlocked: true },
}

interface Counts {
  open: number
  admitted: number
  blocked: number
}

function counts(app: App, repo: string, check: string): Counts {
  const r = app.db
    .prepare(
      `SELECT
         SUM(state = 'open') AS open,
         SUM(state = 'admitted' AND proposal_id IS NULL) AS admitted,
         SUM(state = 'admitted' AND proposal_id IS NULL AND blocked_input IS NOT NULL AND blocked_input = input_hash) AS blocked
       FROM findings WHERE repo_key = ? AND check_kind = ?`,
    )
    .get(repo, check) as { open: number | null; admitted: number | null; blocked: number | null }
  return { open: r.open ?? 0, admitted: r.admitted ?? 0, blocked: r.blocked ?? 0 }
}

/** The last attempt that blocked findings: a failed fix, or an overhaul delivery auto reported (§9.2). */
function lastFailure(app: App, repo: string, check: string): { at: string; why: string; reported: boolean } | undefined {
  const p = app.db
    .prepare("SELECT updated_at, error, state FROM proposals WHERE repo_key = ? AND check_kind = ? AND state IN ('failed','reported') ORDER BY updated_at DESC LIMIT 1")
    .get(repo, check) as { updated_at: string; error: string | null; state: string } | undefined
  return p ? { at: p.updated_at, why: (p.error ?? '').slice(0, 300), reported: p.state === 'reported' } : undefined
}

/** The reason for a lamp that is not dim: off, never run, failed, or lit. Undefined when dim. */
function lampReason(lamp: string, lastStatus?: string, lastError?: string | null): Reason | undefined {
  if (lamp === 'off') return { code: 'off', text: 'check disabled', action: 'settings', blocked: 0 }
  if (lamp === 'unlit') return { code: 'never-run', text: lastStatus === 'running' ? 'first round running' : 'never run on this repository', action: 'run-round', blocked: 0 }
  if (lamp === 'out') return { code: 'round-failed', text: `the last round ${lastStatus}${lastError ? `: ${lastError.slice(0, 200)}` : ''}`, action: 'run-round', blocked: 0 }
  if (lamp === 'lit') return { code: 'lit', text: 'nothing admitted is left', blocked: 0 }
  return undefined
}

/**
 * The reason when no admitted finding is eligible for a fix: they are all blocked after a failed
 * (or reported) attempt, or none is admitted yet because admission has not judged the open ones.
 * Undefined when neither holds, and the fix gate explains it.
 */
function noEligibleReason(app: App, repo: RepoRow, def: CheckDef, c: Counts, blockedInfo: () => BlockedInfo): Reason | undefined {
  if (c.blocked) {
    if (lastFailure(app, repo.key, def.kind)?.reported) {
      return { code: 'blocked', text: `${c.blocked} finding(s) need an overhaul: the fix was reported in Activity, not delivered (mark it seen, dismiss them, or retry)`, action: 'retry', ...blockedInfo() }
    }
    return { code: 'blocked', text: `${c.blocked} finding(s) blocked after a failed attempt: not retried until their code changes`, action: 'retry', ...blockedInfo() }
  }
  if (c.open) return { code: 'judging', text: `${c.open} finding(s) not judged yet: admission (rule or arbiter) decides which become work`, blocked: 0 }
  return undefined
}

/** The reason a fix gate gives. `extra` says how many findings are blocked, for the gates that append it. */
function gateReason(gate: Gate, c: Counts, extra: string, blockedInfo: () => BlockedInfo): Reason {
  if (gate.code === 'in-flight') return { code: 'fixing', text: gate.text, action: 'open-proposal', proposal: gate.proposal, ...blockedInfo() }
  if (gate.code === 'nothing') {
    // Admitted findings exist but none is a candidate: all blocked (handled above) or all
    // taken by a proposal that has since ended without releasing them. Say what is open.
    if (c.open) return { code: 'judging', text: `${c.open} finding(s) not judged yet`, ...blockedInfo() }
    if (c.blocked) return { code: 'blocked', text: `${c.blocked} finding(s) blocked after a failed attempt`, action: 'retry', ...blockedInfo() }
    return { code: 'judging', text: 'findings are open, but none is waiting for a fix: the next round settles them', action: 'run-round', blocked: 0 }
  }
  const g = GATE_REASON[gate.code]
  return {
    code: gate.code,
    text: g.withExtra ? gate.text + extra : gate.text,
    ...(g.action && { action: g.action }),
    ...(g.noBlocked ? { blocked: 0 } : blockedInfo()),
  }
}

/**
 * The reason when no gate holds the fix back: it waits out the backoff after a failed attempt, or
 * it starts (at the scheduler's next pass, or from the Fix button when the scheduler is off).
 */
function readyReason(app: App, repo: RepoRow, def: CheckDef, eligible: number, extra: string, blockedInfo: () => BlockedInfo): Reason {
  const wait = retryAfter(app, repo.key, def.kind)
  if (wait) {
    const f = lastFailure(app, repo.key, def.kind)
    return {
      code: 'backoff',
      text: `the last attempt failed${f?.why ? `: ${f.why.slice(0, 160)}` : ''}; the next one starts after ${wait.slice(11, 16)} UTC${extra}`,
      action: 'fix', ...blockedInfo(),
    }
  }
  const tick = app.config.current.schedule
  return {
    code: 'starting',
    text: tick.enabled
      ? `a fix for ${eligible} finding(s) is queued at the scheduler's next pass (every ${tick.tick_s}s), then runs within the hourly token budget${extra}`
      : `a fix for ${eligible} finding(s) is ready, but the scheduler is off: only the Fix button starts it${extra}`,
    action: tick.enabled ? undefined : 'fix',
    ...blockedInfo(),
  }
}

/**
 * The reason for one check on one repo. `lamp` and `lastStatus` come from the caller (the lamp
 * is computed there from rounds and findings); this only explains it.
 */
export function checkReason(app: App, repo: RepoRow, def: CheckDef, lamp: string, lastStatus?: string, lastError?: string | null): Reason {
  const c = counts(app, repo.key, def.kind)
  const blockedInfo = (): BlockedInfo => {
    if (!c.blocked) return { blocked: 0 }
    const f = lastFailure(app, repo.key, def.kind)
    return { blocked: c.blocked, blocked_since: f?.at, blocked_why: f?.why }
  }
  // Lit while admission judges what a round raised: the colour waits for the verdict (§2, "lamp").
  if (lamp === 'lit' && c.open) return { code: 'judging', text: `nothing admitted is left; ${c.open} finding(s) being judged: admission (rule or arbiter) decides which become work`, blocked: 0 }
  const notDim = lampReason(lamp, lastStatus, lastError)
  if (notDim) return notDim

  // Dim: findings are open. What is in flight comes first: it is the next thing that happens.
  const inflight = app.db
    .prepare(`SELECT id, state, delivery, json_extract(ci, '$.state') AS ci FROM proposals WHERE repo_key = ? AND check_kind = ? AND state IN (${IN_FLIGHT_SQL}) ORDER BY created_at DESC LIMIT 1`)
    .get(repo.key, def.kind) as { id: string; state: string; delivery: string; ci: string | null } | undefined
  if (inflight?.state === 'ci' && inflight.ci === 'failure') {
    return { code: 'fixing', text: "the repository's CI failed on a fix: the author's repair turn is queued", action: 'open-proposal', proposal: inflight.id, ...blockedInfo() }
  }
  if (inflight) {
    const r = PROPOSAL_REASON[inflight.state === 'held' && inflight.delivery === 'push' ? 'held-push' : inflight.state] ?? { code: 'fixing' as const, text: `a fix is ${inflight.state}`, action: 'open-proposal' as const }
    return { ...r, proposal: inflight.id, ...blockedInfo() }
  }

  const eligible = c.admitted - c.blocked
  if (!eligible) {
    const r = noEligibleReason(app, repo, def, c, blockedInfo)
    if (r) return r
  }

  const gate = fixGate(app, repo, def)
  const extra = c.blocked ? ` (and ${c.blocked} blocked after a failed attempt)` : ''
  if (gate) return gateReason(gate, c, extra, blockedInfo)
  return readyReason(app, repo, def, eligible, extra, blockedInfo)
}
