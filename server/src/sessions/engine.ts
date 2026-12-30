import type { CheckDef } from '../checks/index.js'
import type { App } from '../context.js'
import { newId, now } from '../db/index.js'
import { logEvent } from '../events.js'
import { blockedFindings, getFinding, GONE_AFTER_MISSES, lastDecision, markProposed, parseJson, reconcile, retryFinding, unblockFindings, type FindingRow, type Probe } from '../findings/index.js'
import { applyRules, enqueueArbitration, pendingCount } from '../admission/index.js'
import { forgeRow } from '../forges/index.js'
import { commitIdentity, writeAccess } from '../repos/access.js'
import { git } from '../forges/gitcli.js'
import { ownBranch, TRAILER_CHECK, TRAILER_ROUND } from '../forges/refs.js'
import { driverFor } from '../inference/index.js'
import { InferenceError } from '../inference/types.js'
import { addItem, blockedAlertCode, openAlert, openCount, resolveAlerts } from '../activity/index.js'
import { getGroup, getRepo, settingsFor, standardsFor, type RepoRow } from '../repos/registry.js'
import { authorPrompt, confirmPrompt, repairPrompt, roundPrompt } from './prompt.js'
import type { Session } from './session.js'
import { execTool, toolSpecs } from '../tools/workspace.js'
import { detect, hasImageDetectors } from '../sandbox/detect.js'
import { applyStandards, keepHinted } from '../checks/standards.js'
import { isSandbox, openWorkspace, SandboxError, sandboxRuntime, type SessionWorkspace } from '../sandbox/index.js'
import { mechanical, renderMechanical, renderScan, scanCheck } from '../sandbox/validate.js'
import { installFixTools } from '../sandbox/workspace.js'
import { LineMovedError } from '../repos/push.js'
import { afterReady, awaitingCiRepair, ciFailureReason, ciOf, failProposal, getProposal, IN_FLIGHT_SQL, PATCH_MAX, resolveLanding, resolveNotedPush, type ProposalRow } from '../delivery/index.js'
import { recordUsage, type UsageKind } from '../usage/index.js'
import { enqueueRound } from '../scheduler/index.js'

export interface QueueRow {
  id: string
  job: 'round' | 'author' | 'arbitrate'
  repo_key: string
  check_kind: string
  scope: 'diff' | 'full'
  base_sha: string | null
  head_sha: string | null
  foreground: number
  tier: number
  trigger: string
  state: string
  created_at: string
  started_at: string | null
  /** JSON `Probe`: a probe round over a lead's files (§6.6). */
  probe?: string | null
}

function checkOf(app: App, kind: string): CheckDef {
  const def = app.checks.get(kind)
  if (!def) throw new Error(`no check "${kind}" on the volume`)
  return def
}

export function insertRound(
  app: App,
  r: { id: string; repo: string; def: { kind: string; revision: number }; kind: 'round' | 'author' | 'confirm' | 'arbitrate'; scope: 'diff' | 'full'; base?: string | null; head: string; proposal?: string; trigger: string },
) {
  app.db
    .prepare(
      `INSERT INTO rounds (id, repo_key, check_kind, check_revision, kind, scope, base_sha, head_sha, proposal_id, trigger, status, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
    )
    .run(r.id, r.repo, r.def.kind, r.def.revision, r.kind, r.scope, r.base ?? null, r.head, r.proposal ?? null, r.trigger, now())
}

export function endRound(app: App, id: string, f: { status: 'done' | 'blocked' | 'failed'; summary?: string; report?: string; error?: string; usage?: unknown }) {
  app.db
    .prepare('UPDATE rounds SET status = ?, summary = ?, report = ?, error = ?, usage_json = ?, ended_at = ? WHERE id = ?')
    .run(f.status, f.summary ?? null, f.report ?? null, f.error ?? null, f.usage ? JSON.stringify(f.usage) : null, now(), id)
}

/** Run one session through whichever driver is configured, and account for it. */
export async function drive(app: App, s: Session, prompt: string, roundId: string) {
  const driver = driverFor(app.config.current, app.db)
  const cfg = app.config.current
  const result = await driver.runSession({
    sessionId: s.agentSessionId,
    prompt,
    timeoutS: cfg.inference.timeout_s,
    tools: toolSpecs(s),
    exec: (name, args) => execTool(s, name, args),
    callback: { url: `${cfg.public_url.replace(/\/$/, '')}/api/v1/ws`, token: s.token },
    isDone: () => !!s.done,
  })
  const kind = (app.db.prepare('SELECT kind FROM rounds WHERE id = ?').get(roundId) as { kind: UsageKind } | undefined)?.kind ?? 'round'
  recordUsage(app.db, result.usage, { kind, roundId, agent: true })
  // An agentic backend that never reached the workspace did no review at all — that is an
  // environment fault (wrong public_url, no network), not a clean repository (invariant 6).
  if (s.calls === 0) {
    throw new InferenceError(`the model made no workspace call (is public_url ${cfg.public_url} reachable from the backend?). It said: ${result.text.slice(0, 300)}`, 'missing')
  }
  // The backend answered and worked: an outage alert from before is over.
  resolveAlerts(app.db, ['inference.missing', 'inference.auth'], 'recovered', 'the inference backend answered again')
  return result
}

/** Infra, not the repository (invariant 6): the round is blocked, nothing about the findings is concluded. */
export function isInfra(err: unknown): err is InferenceError | SandboxError {
  return err instanceof InferenceError || err instanceof SandboxError
}

export function infraAlert(app: App, err: unknown) {
  if (err instanceof InferenceError && (err.kind === 'auth' || err.kind === 'missing')) {
    openAlert(app.db, `inference.${err.kind}`, `Inference backend ${err.kind === 'auth' ? 'refused credentials' : 'unreachable'}`, err.message)
  }
  // A scanner that crashed blocks its round but says nothing about the box: no sandbox-wide alert.
  if (err instanceof SandboxError && err.kind !== 'scanner') {
    openAlert(app.db, `sandbox.${err.kind}`, err.kind === 'image' ? 'Sandbox image unavailable' : 'Sandbox unavailable', err.message)
  }
}

function sandboxOf(app: App) {
  const rt = sandboxRuntime(app)
  return rt ? { rt, cfg: app.config.current.sandbox } : undefined
}

/** What the prompt says about the sandbox, when the session has one. */
function sandboxInfo(ws: SessionWorkspace) {
  return isSandbox(ws) ? { install: ws.env.install, test: ws.env.test } : undefined
}

/** What a round holds while it runs; the body sets each as it opens it. */
interface RoundResources {
  worktree?: string
  ws?: SessionWorkspace
  session?: Session
}

/**
 * The lifecycle every round shares: on a throw the round ends blocked (infra) or failed, then the
 * caller's `onError` runs and the error is rethrown; whatever the body opened is closed after.
 */
async function inRound<T>(
  app: App,
  repo: RepoRow,
  roundId: string,
  onError: (err: unknown, infra: boolean) => void,
  body: (r: RoundResources) => Promise<T>,
): Promise<T> {
  const r: RoundResources = {}
  try {
    return await body(r)
  } catch (err) {
    const infra = isInfra(err)
    endRound(app, roundId, { status: infra ? 'blocked' : 'failed', error: (err as Error).message })
    onError(err, infra)
    throw err
  } finally {
    if (r.session) app.sessions.close(r.session)
    await r.ws?.dispose?.()
    if (r.worktree) await app.mirrors.removeWorktree(repo, r.worktree)
  }
}

function existingFindings(app: App, repo: string, check: string) {
  const rows = app.db
    .prepare("SELECT * FROM findings WHERE repo_key = ? AND check_kind = ? AND state IN ('open','admitted','deferred','declined','dismissed','proposed') ORDER BY updated_at DESC LIMIT 80")
    .all(repo, check) as FindingRow[]
  const putAside = ['dismissed', 'deferred', 'declined']
  return rows.map((finding) => ({ finding, reason: putAside.includes(finding.state) ? lastDecision(app.db, finding.id)?.rationale : undefined }))
}

function renderFindings(rows: FindingRow[]): string {
  if (!rows.length) return '_No findings._'
  return rows.map((f) => `- **${f.title}** — \`${f.anchor}\` · ${f.category} · ${f.severity} · ${f.state}`).join('\n')
}

/** What a round's detectors measured. */
type Detected = Awaited<ReturnType<typeof detect>>

/** What a round raised, before the filters decide what it records. */
type Recorded = Parameters<typeof applyStandards>[1]

/**
 * The round's review: a session that reads the repository, with the detectors' findings as hints,
 * and records what it judges.
 */
async function reviewSession(
  app: App,
  r: RoundResources,
  { id, repo, def, job, worktree, head, scope, probe, det }: {
    id: string; repo: RepoRow; def: CheckDef; job: QueueRow; worktree: string; head: string; scope: 'diff' | 'full'; probe?: Probe; det?: Detected
  },
) {
  const group = getGroup(app.db, repo.group_id)
  const ws = (r.ws ??= await openWorkspace(app, { sessionId: id, worktree, head }))
  const session = (r.session = app.sessions.open({
    id, kind: 'round', repo, check: def, worktree, ws, head, base: scope === 'diff' && !probe ? job.base_sha! : undefined, allowWrite: false,
    timeoutS: app.config.current.inference.timeout_s, runTimeoutS: app.config.current.sandbox.run_timeout_s,
  }))
  const prompt = roundPrompt({ repo, check: def, worktree, sandbox: sandboxInfo(ws), hints: det, scope, base: session.base, head, groupPolicy: group.policy, existing: existingFindings(app, repo.key, def.kind), probe, standards: standardsFor(app, repo) })
  const result = await drive(app, session, prompt, id)
  let narrative = session.done?.text ?? (result.text || '_The model ended without a report._')
  if (session.done?.status === 'cannot') narrative = `**The model could not complete the review:** ${session.done.text}`
  return { recorded: session.findings, narrative, usage: result.usage }
}

/**
 * What the round records of what was raised, with a note on what it drops: a `record: hinted`
 * review keeps only what a detector measured, and every check only what the standard asks for (§5.5).
 */
function recordable(app: App, repo: RepoRow, def: CheckDef, raised: Recorded, det?: Detected) {
  let recorded = raised
  let notes = ''
  // A `record: hinted` check measures against the standard: what no detector raised is opinion (§5.5).
  if (def.record === 'hinted' && def.agent !== 'none') {
    const h = keepHinted(recorded, det?.findings ?? [])
    recorded = h.kept
    if (h.dropped.length) notes += `\n\n## Not measured, so not recorded\n\n${h.dropped.map((f) => `- ${f.title} (\`${f.anchor}\`)`).join('\n')}`
  }
  // What the repo's standard does not ask for is not a finding, whatever was recorded (§5.5).
  const gate = applyStandards(def.kind, recorded, standardsFor(app, repo))
  recorded = gate.kept
  if (gate.dropped.length) notes += `\n\n## Not asked by the standard\n\n${gate.dropped.map((d) => `- ${d.finding.title} (\`${d.finding.anchor}\`): ${d.why}`).join('\n')}`
  return { recorded, notes }
}

/** The round's summary line and its report: the narrative, then the findings the round touched. */
function roundReport(
  app: App,
  rec: Awaited<ReturnType<typeof reconcile>>,
  { repo, def, job, head, scope, probe, narrative, raised }: {
    repo: RepoRow; def: CheckDef; job: QueueRow; head: string; scope: 'diff' | 'full'; probe?: Probe; narrative: string; raised: number
  },
) {
  const touched = rec.ids.length
    ? (app.db.prepare(`SELECT * FROM findings WHERE id IN (${rec.ids.map(() => '?').join(',')})`).all(...rec.ids) as FindingRow[])
    : []
  const summary = `${raised} raised · ${rec.created} new · ${rec.reopened} reopened · ${rec.stillDismissed} still dismissed · ${rec.held} still not now · ${rec.gone} gone${rec.missed ? ` · ${rec.missed} missed once, kept` : ''}`
  const report = `# ${def.title} — ${scope} round\n\n${repo.key} @ \`${head.slice(0, 10)}\`${probe ? ` (probe for ${probe.parent})` : scope === 'diff' ? ` (since \`${job.base_sha!.slice(0, 10)}\`)` : ''}\n\n${narrative}\n\n## Findings this round\n\n${renderFindings(touched)}\n\n_${summary}_`
  return { summary, report }
}

export async function runRound(app: App, job: QueueRow): Promise<string> {
  const repo = getRepo(app.db, job.repo_key)
  const def = checkOf(app, job.check_kind)
  const head = job.head_sha ?? (await app.mirrors.fetch(repo))
  const probe = parseJson<Probe>(job.probe)
  // A probe is diff-sized (its files, no range): never a full round, so it retires nothing (§6.6).
  const scope: 'diff' | 'full' = probe || (job.scope === 'diff' && job.base_sha && def.scopes.includes('diff')) ? 'diff' : 'full'
  const id = newId('r')
  insertRound(app, { id, repo: repo.key, def, kind: 'round', scope, base: scope === 'diff' ? job.base_sha : null, head, trigger: job.trigger })
  const onError = (err: unknown, infra: boolean) => {
    logEvent(app.db, { level: infra ? 'warn' : 'error', code: infra ? 'ROUND_BLOCKED' : 'ROUND_FAILED', repo: repo.key, message: `${def.kind} round: ${(err as Error).message}`, detail: { round: id } })
    infraAlert(app, err)
  }
  return inRound(app, repo, id, onError, async (r) => {
    const worktree = (r.worktree = await app.mirrors.addWorktree(repo, id, head))
    let ws: SessionWorkspace | undefined
    let recorded
    let narrative: string
    let usage
    if (def.agent !== 'none' || hasImageDetectors(def)) ws = r.ws = await openWorkspace(app, { sessionId: id, worktree, head })
    // Before the model or anything else touches the clone (§10.1: nothing installed yet).
    // A probe checks one claim: the detectors' whole-repo hints are not what it asked.
    const det = def.detectors.length && !probe ? await detect(def, worktree, ws, sandboxOf(app), standardsFor(app, repo)) : undefined
    // A check that records only what its detectors measured has nothing to judge when they could
    // not run: no session is spent, and nothing is retired as if it were clean (invariant 6).
    if (def.record === 'hinted' && hasImageDetectors(def) && !(ws && isSandbox(ws))) {
      const summary = 'not measured: its detectors need the sandbox, which is off'
      endRound(app, id, { status: 'done', summary, report: `# ${def.title}\n\n${summary}. Known findings are kept as they are.` })
      return id
    }
    // A review is not shown hints its repo's standard does not ask for (hadolint's pinning rules
    // without pins_required, R6): it would only spend the session on findings the gate drops.
    if (det && def.agent !== 'none') det.findings = applyStandards(def.kind, det.findings, standardsFor(app, repo)).kept
    if (def.agent === 'none') {
      recorded = det!.findings
      narrative = det!.notes.map((n) => `- ${n}`).join('\n')
    } else {
      const review = await reviewSession(app, r, { id, repo, def, job, worktree, head, scope, probe, det })
      recorded = review.recorded
      narrative = review.narrative
      usage = review.usage
    }
    const kept = recordable(app, repo, def, recorded, det)
    recorded = kept.recorded
    narrative += kept.notes
    const rec = await reconcile(app.db, {
      repo: repo.key, check: def.kind, revision: def.revision, cadenceDays: settingsFor(app, repo, def).cadence_days, roundId: id, scope,
      sensitive: def.sensitive === 'always', worktree, commit: head, recorded,
      // A review weighs the detectors as hints and records what it judged; only a detector-only
      // check's findings stand or fall with what the detectors could look at.
      unchecked: def.agent === 'none' ? det?.unchecked : undefined,
      // Detectors alone are deterministic: one full round without a finding proves it gone (§6.2).
      deterministic: def.agent === 'none',
      source: probe ? { kind: 'lead', ref: probe.parent } : undefined,
    })
    applyRules(app, repo, rec.ids)
    const { summary, report } = roundReport(app, rec, { repo, def, job, head, scope, probe, narrative, raised: recorded.length })
    endRound(app, id, { status: 'done', summary, report, usage })
    logEvent(app.db, { code: 'ROUND_DONE', repo: repo.key, message: `${def.kind} ${scope} round: ${summary}`, detail: { round: id } })
    maybeReport(app, repo, def, { id, scope, summary, fresh: rec.created + rec.reopened })
    maybePropose(app, repo, def)
    if (pendingCount(app, repo.key)) enqueueArbitration(app, repo.key, 'round')
    return id
  })
}

/**
 * Delivery `report`, whatever the check: the round itself is what a person gets, as an Activity
 * item. One per round that surfaced something (new or reopened findings), plus every full LLM
 * review, whose narrative is worth reading on its own. A newer report supersedes the unread one
 * for the same repo and check, so a daily check does not stack items.
 */
function maybeReport(app: App, repo: RepoRow, def: CheckDef, r: { id: string; scope: 'diff' | 'full'; summary: string; fresh: number }) {
  const s = settingsFor(app, repo, def)
  if (!s.enabled || s.delivery !== 'report') return
  if (r.fresh === 0 && !(r.scope === 'full' && def.agent !== 'none')) return
  app.db
    .prepare(
      `UPDATE activity SET state = 'resolved', resolution = 'superseded', resolved_at = ?
        WHERE kind = 'report' AND state = 'open' AND repo_key = ?
          AND ref_id IN (SELECT id FROM rounds WHERE repo_key = ? AND check_kind = ?)`,
    )
    .run(now(), repo.key, repo.key, def.kind)
  addItem(app.db, { kind: 'report', repo: repo.key, ref: r.id, title: `${def.title} — ${repo.key}`, body: r.summary, sensitive: def.sensitive === 'always' })
}

/** Why each finding's last attempt did not land (the failed, rejected or reverted proposal's error). */
export function lastAttempts(app: App, findings: FindingRow[]): Record<string, string> {
  const out: Record<string, string> = {}
  const q = app.db.prepare('SELECT state, error FROM proposals WHERE id = ?')
  for (const f of findings) {
    if (!f.failed_by) continue
    const p = q.get(f.failed_by) as { state: string; error: string | null } | undefined
    if (p) out[f.id] = `${p.state}${p.error ? `: ${p.error}` : ''}`
  }
  return out
}

function proposalCandidates(app: App, repo: string, check: string): FindingRow[] {
  return app.db
    .prepare(
      `SELECT * FROM findings WHERE repo_key = ? AND check_kind = ? AND state = 'admitted' AND proposal_id IS NULL
         AND (blocked_input IS NULL OR blocked_input != input_hash)
       ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'major' THEN 1 ELSE 2 END, created_at LIMIT 8`,
    )
    .all(repo, check) as FindingRow[]
}

/** Why a check's fix does not start, as a code the UI keys on and a sentence a person reads. */
export type GateCode = 'off' | 'report' | 'no-write' | 'not-armed' | 'in-flight' | 'cap' | 'nothing' | 'queued'
export interface Gate {
  code: GateCode
  text: string
  /** The in-flight proposal, for `in-flight`. */
  proposal?: string
}

/**
 * Whether Lamplighter may start a fix for this check now, and if not, why. No side effects: the
 * repo page's "why not green" line (repos/status.ts) is this same answer, so it cannot drift
 * from what actually holds a fix back.
 */
export function fixGate(app: App, repo: RepoRow, def: CheckDef, foreground = false): Gate | undefined {
  const s = settingsFor(app, repo, def)
  if (!s.enabled) return { code: 'off', text: 'check disabled' }
  if (s.delivery === 'report') return { code: 'report', text: 'delivery is report: findings are reported, never fixed' }
  const access = writeAccess(app, repo)
  if (!access.ok) return { code: 'no-write', text: `blocked: ${access.why}` }
  if (!foreground && !s.armed) return { code: 'not-armed', text: 'check not armed: a fix starts only from the Fix button' }
  const inflight = app.db
    .prepare(`SELECT id, state FROM proposals WHERE repo_key = ? AND check_kind = ? AND state IN (${IN_FLIGHT_SQL})`)
    .get(repo.key, def.kind) as { id: string; state: string } | undefined
  if (inflight) return { code: 'in-flight', text: `a fix is ${inflight.state}`, proposal: inflight.id }
  const cap = app.config.current.schedule.open_items_per_repo
  const open = openCount(app.db, repo.key)
  if (!foreground && open >= cap) return { code: 'cap', text: `attention cap: ${open} item(s) wait on a person in Activity (cap ${cap})` }
  if (!proposalCandidates(app, repo.key, def.kind).length) return { code: 'nothing', text: 'nothing to fix' }
  const queued = app.db.prepare("SELECT id FROM queue WHERE job = 'author' AND repo_key = ? AND check_kind = ? AND state IN ('queued','running')").get(repo.key, def.kind)
  if (queued) return { code: 'queued', text: 'a fix is queued' }
  return undefined
}

/** After a round: is there something to fix, and may Lamplighter start fixing it by itself? */
export function maybePropose(app: App, repo: RepoRow, def: CheckDef, foreground = false): 'queued' | string {
  const gate = fixGate(app, repo, def, foreground)
  if (gate) return gate.text
  app.db
    .prepare("INSERT INTO queue (id, job, repo_key, check_kind, scope, foreground, tier, trigger, created_at) VALUES (?, 'author', ?, ?, 'full', ?, 2, ?, ?)")
    .run(newId('q'), repo.key, def.kind, foreground ? 1 : 0, foreground ? 'request' : 'round', now())
  app.kick()
  return 'queued'
}

/**
 * A person retries a check (the Retry button, `retry_fix`): the findings a failed attempt blocked
 * become eligible again before their code changes (invariant 7 overridden for this check), a fix is
 * asked for, and the alert that reported the failed fix is closed: retrying is its answer.
 */
export function retryFix(app: App, repo: RepoRow, def: CheckDef, by: string, note?: string): { unblocked: number; result: string } {
  // A note goes to the next author beside each finding, as a single finding's retry does.
  const withNote = note?.trim() ? blockedFindings(app.db, repo.key, def.kind).filter((f) => retryFinding(app.db, f.id, note)).length : 0
  const unblocked = withNote + unblockFindings(app.db, repo.key, def.kind)
  logEvent(app.db, { code: 'FINDINGS_RETRIED', repo: repo.key, message: `${unblocked} blocked ${def.kind} finding(s) made eligible again by ${by}${withNote ? ' with a note' : ''}` })
  resolveAlerts(app.db, [`job.${def.kind}`, blockedAlertCode(def.kind)], 'retried', `retried by ${by}`, repo.key, by)
  return { unblocked, result: maybePropose(app, repo, def, true) }
}

/**
 * A person retries one finding (Retry on the repo page, `retry_finding`), optionally with a note
 * the next author follows: it must be admitted and in no proposal. A fix is asked for.
 */
export function retryOneFinding(app: App, id: string, by: string, note?: string): { result: string } {
  const before = getFinding(app.db, id)
  if (!before) throw Object.assign(new Error(`no finding ${id}`), { statusCode: 404 })
  if (!retryFinding(app.db, id, note)) throw Object.assign(new Error(`finding is ${before.state}${before.proposal_id ? ', in a proposal' : ''}: nothing to retry`), { statusCode: 409 })
  const def = app.checks.get(before.check_kind)
  if (!def) throw new Error(`no check ${before.check_kind}`)
  logEvent(app.db, { code: 'FINDING_RETRIED', repo: before.repo_key, message: `${before.title}: retried by ${by}${note?.trim() ? ' with a note' : ''}`, detail: { finding: id } })
  return { result: maybePropose(app, getRepo(app.db, before.repo_key), def, true) }
}

/**
 * The author changed nothing: most often it found the finding already fixed or no longer true
 * ("already fixed on main", "no longer a dependency"). Its findings stay blocked (invariant 7), and
 * a full round of the check is queued at once to confirm: a full round is authoritative, so what
 * it no longer raises goes `gone` and the lamp clears; what it raises again stays blocked, with
 * its alert, for a person. Without this, a stale finding held its lamp dim until its code changed,
 * which for a finding about code already fixed is never.
 *
 * The author's reading counts as the first miss (§6.2): with the confirming round's, a review
 * check's finding has the two it needs to be gone, so the lamp still clears in one round.
 */
function verifyAfterNoChange(app: App, repo: RepoRow, def: CheckDef, ids: string[]): void {
  const mark = app.db.prepare('UPDATE findings SET missed = MAX(missed, ?) WHERE id = ?')
  for (const id of ids) mark.run(GONE_AFTER_MISSES - 1, id)
  const { coalesced } = enqueueRound(app, { repo: repo.key, check: def.kind, scope: 'full', foreground: true, tier: 0, trigger: 'verify' })
  logEvent(app.db, { code: 'NO_CHANGE_VERIFY', repo: repo.key, message: `${def.kind}: the fix changed nothing for ${ids.length} finding(s); a full round checks whether they still hold${coalesced ? ' (joined a queued round)' : ''}` })
}

/**
 * How long after a failed attempt the sweep leaves a check alone. A failure that blocked its
 * findings is not retried at all until their input changes; one that did not (the inference
 * backend was down, the line moved) released them, and without this pause the next tick would
 * try again at once, and again on every tick while the cause lasts.
 */
export const FIX_RETRY_BACKOFF_MS = 30 * 60_000

/** When the sweep may try this check again after a recent failure, or undefined if it may now. */
export function retryAfter(app: App, repo: string, check: string, at = Date.now()): string | undefined {
  const last = app.db
    .prepare("SELECT updated_at FROM proposals WHERE repo_key = ? AND check_kind = ? AND state = 'failed' ORDER BY updated_at DESC LIMIT 1")
    .get(repo, check) as { updated_at: string } | undefined
  if (!last) return undefined
  const until = Date.parse(last.updated_at) + FIX_RETRY_BACKOFF_MS
  return until > at ? new Date(until).toISOString() : undefined
}

/**
 * The scheduler's pass over fixes that are free to start. A round's end is not the only moment a
 * fix can become possible: a person resolving an Activity item frees the attention cap, a proposal
 * that ends lets the next one start, an arming or settings change opens the gate. Each tick looks
 * for checks with eligible admitted findings and asks the same gate a round's end asks.
 */
export function sweepFixes(app: App, at = Date.now()): string[] {
  const pairs = app.db
    .prepare(
      `SELECT DISTINCT repo_key, check_kind FROM findings
        WHERE state = 'admitted' AND proposal_id IS NULL AND (blocked_input IS NULL OR blocked_input != input_hash)`,
    )
    .all() as { repo_key: string; check_kind: string }[]
  const started: string[] = []
  for (const p of pairs) {
    const def = app.checks.get(p.check_kind)
    if (!def) continue
    if (retryAfter(app, p.repo_key, p.check_kind, at)) continue
    let repo: RepoRow
    try {
      repo = getRepo(app.db, p.repo_key)
    } catch {
      continue
    }
    if (maybePropose(app, repo, def) === 'queued') started.push(`${p.repo_key}/${p.check_kind}`)
  }
  return started
}

const SUBJECT_MAX = 72
const AFTER_REVIEW = ' (after review)'

/** A commit subject from a summary's first line, as the author's commit is titled. */
function subjectOf(summary: string): string {
  return (summary.trim().split('\n')[0] ?? '').replace(/^#+\s*/, '').trim()
}

/**
 * The repair commit's subject: the fix's own subject marked "(after review)", so on the line it
 * reads as the second half of that fix, not as an anonymous follow-up.
 */
export function repairSubject(proposalSummary: string | null): string {
  const title = subjectOf(proposalSummary ?? '')
  if (!title) return 'Address the review of the change'
  const room = SUBJECT_MAX - AFTER_REVIEW.length
  return `${title.length > room ? `${title.slice(0, room - 1).trimEnd()}…` : title}${AFTER_REVIEW}`
}

function commitMessage(def: CheckDef, summary: string, sensitive: boolean, roundId: string, findings: FindingRow[]): string {
  const trailers = `${TRAILER_ROUND}: ${roundId}\n${TRAILER_CHECK}: ${def.kind}`
  // A sensitive fix says nothing about what it fixes (invariant 5).
  if (sensitive) return `chore: maintenance\n\n${trailers}\n`
  const lines = summary.trim().split('\n')
  const title = (subjectOf(summary) || 'Maintenance').slice(0, SUBJECT_MAX)
  const body = lines.slice(1).join('\n').trim()
  return `${title}\n\n${body ? `${body}\n\n` : ''}Addresses: ${findings.map((f) => f.id).join(', ')}\n\n${trailers}\n`
}

/**
 * The session's change in the worktree, as `git status --porcelain` (empty when it made none). A
 * sandbox's change comes back as a patch and is applied here, by the backend (invariant 1).
 */
async function collectChange(ws: SessionWorkspace, worktree: string): Promise<string> {
  if (isSandbox(ws)) {
    const patch = await ws.exportPatch()
    if (patch) await git(['apply', '--index', '-'], { cwd: worktree, input: patch })
  }
  return (await git(['status', '--porcelain'], { cwd: worktree })).trim()
}

/** Commits the worktree as Lamplighter and points the proposal's branch at it: the commit, and its diff from `base`. */
async function commitToBranch(app: App, repo: RepoRow, worktree: string, branch: string, base: string, message: string): Promise<{ head: string; patch: string }> {
  const id = commitIdentity(app, repo)
  await git(['add', '-A'], { cwd: worktree })
  await git(['commit', '-q', '-F', '-'], {
    cwd: worktree,
    config: { 'user.name': id.name, 'user.email': id.email, 'commit.gpgsign': 'false' },
    input: message,
  })
  const head = (await git(['rev-parse', 'HEAD'], { cwd: worktree })).trim()
  await git(['update-ref', `refs/heads/${branch}`, head], { gitDir: app.mirrors.gitDir(repo) })
  const patch = await git(['diff', base, head], { cwd: worktree })
  return { head, patch }
}

export async function runAuthor(app: App, job: QueueRow): Promise<string | undefined> {
  const repo = getRepo(app.db, job.repo_key)
  const def = checkOf(app, job.check_kind)
  // A fix the repository's CI refused holds this check: its repair turn comes before any new fix.
  const refused = awaitingCiRepair(app, repo.key, def.kind)
  if (refused) return repairAfterCi(app, refused, repo, job.trigger)
  const findings = proposalCandidates(app, repo.key, def.kind)
  if (!findings.length) return undefined
  // Queued before access was lost: drop it rather than author a fix nobody can deliver.
  if (!writeAccess(app, repo).ok) return undefined
  const base = await app.mirrors.fetch(repo)
  const s = settingsFor(app, repo, def)
  const forge = forgeRow(app.db, repo.forge_id)
  const delivery = s.delivery === 'pr' && forge.kind === 'git' ? 'branch' : s.delivery
  const sensitive = def.sensitive === 'always'
  const pid = newId('p')
  const branch = ownBranch(def.kind, sensitive ? 'maintenance' : findings[0]!.title, new Date(), pid)
  const t = now()
  app.db
    .prepare(
      `INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, state, delivery, sensitive, finding_ids, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'drafting', ?, ?, ?, ?, ?)`,
    )
    .run(pid, repo.key, def.kind, branch, base, delivery, sensitive ? 1 : 0, JSON.stringify(findings.map((f) => f.id)), t, t)
  markProposed(app.db, findings.map((f) => f.id), pid, t)
  logEvent(app.db, { code: 'PROPOSAL_STARTED', repo: repo.key, message: `${def.kind}: fixing ${findings.length} finding(s)`, detail: { proposal: pid } })

  const roundId = newId('r')
  // An infra failure says nothing about the findings: release them without blocking a retry.
  const onError = (err: unknown, infra: boolean) => {
    infraAlert(app, err)
    failProposal(app, pid, (err as Error).message, { block: !infra })
  }
  const noChange = await inRound(app, repo, roundId, onError, async (r) => {
    insertRound(app, { id: roundId, repo: repo.key, def, kind: 'author', scope: 'full', head: base, proposal: pid, trigger: job.trigger })
    const worktree = (r.worktree = await app.mirrors.addWorktree(repo, roundId, base))
    const ws = (r.ws = await openWorkspace(app, { sessionId: roundId, worktree, head: base }))
    const sb = sandboxOf(app)
    if (sb && isSandbox(ws) && def.fix_tools.length) await installFixTools(sb.rt, sb.cfg, ws, def.fix_tools)
    const session = (r.session = app.sessions.open({
      id: roundId, kind: 'author', repo, check: def, worktree, ws, head: base, allowWrite: true,
      timeoutS: app.config.current.inference.timeout_s, runTimeoutS: app.config.current.sandbox.run_timeout_s,
    }))
    const group = getGroup(app.db, repo.group_id)
    const result = await drive(app, session, authorPrompt({ repo, check: def, worktree, sandbox: sandboxInfo(ws), groupPolicy: group.policy, findings, lastAttempt: lastAttempts(app, findings), standards: standardsFor(app, repo) }), roundId)
    const status = await collectChange(ws, worktree)
    if (session.done?.status === 'cannot' || !status) {
      const why = session.done?.status === 'cannot' ? session.done.text : 'the session made no change'
      endRound(app, roundId, { status: 'done', summary: `no change: ${why}`, report: why, usage: result.usage })
      failProposal(app, pid, why)
      verifyAfterNoChange(app, repo, def, findings.map((f) => f.id))
      return true
    }
    const summary = session.done?.text ?? result.text
    const { head, patch } = await commitToBranch(app, repo, worktree, branch, base, commitMessage(def, summary, sensitive, roundId, findings))
    app.db
      .prepare("UPDATE proposals SET state = 'validating', head_sha = ?, summary = ?, patch = ?, updated_at = ? WHERE id = ?")
      .run(head, summary, patch.slice(0, PATCH_MAX), now(), pid)
    endRound(app, roundId, { status: 'done', summary: `changed ${status.split('\n').length} file(s)`, report: summary, usage: result.usage })
    return false
  })
  if (noChange) return pid
  await validate(app, getProposal(app.db, pid)!, job.trigger)
  return pid
}

/**
 * The addressed findings a rejection is about, when it is about nothing else: the validator said
 * which ones are not fixed, so only those are blocked and the next attempt takes the rest without
 * them (invariant 7). Undefined (the whole attempt is blocked) when it recorded a problem of the
 * change itself, or nothing.
 */
export function unfixedOnly(remaining: { existing_id?: string }[], addressed: { id: string }[]): string[] | undefined {
  const ids = new Set(addressed.map((f) => f.id))
  const hit = remaining.map((f) => f.existing_id).filter((id): id is string => !!id && ids.has(id))
  return hit.length && hit.length === remaining.length ? [...new Set(hit)] : undefined
}

/** A rejection the author can act on: a repair turn while some are left, else `fail`. */
type Reject = (objections: string, fail: () => void) => void

/**
 * The review, once the tests and the scanners pass: a fresh session, which did not write the
 * change, reviews it as a diff (for delivery auto, or a push that follows a person's note, it also
 * judges how it lands). What it records is rejected; nothing recorded makes the proposal ready.
 */
async function confirmSession(
  app: App,
  r: RoundResources,
  { repo, def, p, roundId, addressed, tests, scan, reject, reports }: {
    repo: RepoRow; def: CheckDef; p: ProposalRow; roundId: string; addressed: FindingRow[]
    tests: Awaited<ReturnType<typeof mechanical>>; scan: Awaited<ReturnType<typeof scanCheck>>; reject: Reject; reports: string
  },
) {
  const worktree = (r.worktree = await app.mirrors.addWorktree(repo, roundId, p.head_sha!))
  const ws = (r.ws = await openWorkspace(app, { sessionId: roundId, worktree, head: p.head_sha! }))
  // Delivery auto: the validator, who did not write the change, also judges how it lands (§9.2).
  // So it does for a push that follows a person's note, which may go past what the check allows.
  const auto = p.delivery === 'auto'
  const noted = p.delivery === 'push' && addressed.some((f) => f.guidance)
  const judges = auto || noted
  const session = (r.session = app.sessions.open({
    id: roundId, kind: 'confirm', repo, check: def, worktree, ws, base: p.base_sha, head: p.head_sha!, allowWrite: false,
    ...(judges ? { landing: {} } : {}),
    timeoutS: app.config.current.inference.timeout_s, runTimeoutS: app.config.current.sandbox.run_timeout_s,
  }))
  const landingArgs = judges ? { line: repo.line, review: forgeRow(app.db, repo.forge_id).kind === 'git' ? ('a branch' as const) : ('a pull request' as const), noted } : undefined
  const result = await drive(app, session, confirmPrompt({ repo, check: def, sandbox: sandboxInfo(ws), base: p.base_sha, head: p.head_sha!, addressed, landing: landingArgs, standards: standardsFor(app, repo) }), roundId)
  const remaining = session.findings
  const ok = remaining.length === 0 && session.done?.status !== 'cannot'
  const verdict = session.done?.text ?? result.text
  const validation = { ok, round: roundId, verdict, remaining, mechanical: tests, scan }
  app.db.prepare('UPDATE proposals SET validation = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(validation), now(), p.id)
  const judged = session.landing?.verdict
  const landingReport = judges && ok ? `\n\n## Landing\n\n${judged ? `**${judged.landing}**: ${judged.why}` : 'No verdict: a person reviews it.'}` : ''
  endRound(app, roundId, {
    status: 'done',
    summary: ok ? 'validated' : `${remaining.length} problem(s) remain`,
    report: `# Validation of ${p.id}\n\n${verdict}\n\n${remaining.map((f) => `- **${f.title}** (${f.category} @ ${f.anchor})\n  ${f.body}`).join('\n')}${landingReport}\n\n${reports}`,
    usage: result.usage,
  })
  if (ok && auto) resolveLanding(app, p.id, judged)
  else if (ok && noted) resolveNotedPush(app, p.id, judged)
  if (!ok) {
    const blockOnly = unfixedOnly(remaining, addressed)
    const fail = () => failProposal(app, p.id, `validation: ${remaining.map((f) => f.title).join('; ') || verdict}`, { blockOnly })
    if (remaining.length) {
      reject(`${remaining.map((f) => `- **${f.title}** (${f.category} @ ${f.anchor})\n  ${f.body}`).join('\n')}\n\nThe validator's summary: ${verdict.slice(0, 2000)}`, fail)
    } else fail()
    return
  }
  app.db.prepare("UPDATE proposals SET state = 'ready', updated_at = ? WHERE id = ?").run(now(), p.id)
  logEvent(app.db, { code: 'PROPOSAL_READY', repo: repo.key, message: `${def.kind} proposal validated`, detail: { proposal: p.id } })
  await afterReady(app, p.id)
}

/**
 * The fixer never judges its own work (invariant 2). First the repository's own tests, on base and
 * on the proposal in fresh sandboxes (§7.3 step 1); then a fresh session, which did not write the
 * change, reviews it as a diff. A test that passed on base and fails on the proposal, or any
 * finding the review records — a claimed fix that is not one, or a new problem — fails the
 * proposal (no regression, invariant 3).
 */
export async function validate(app: App, p: ProposalRow, trigger: string): Promise<void> {
  const repo = getRepo(app.db, p.repo_key)
  const def = checkOf(app, p.check_kind)
  const addressed = (JSON.parse(p.finding_ids) as string[])
    .map((id) => app.db.prepare('SELECT * FROM findings WHERE id = ?').get(id) as FindingRow | undefined)
    .filter((f): f is FindingRow => !!f)
  const roundId = newId('r')
  const onError = (err: unknown, infra: boolean) => {
    infraAlert(app, err)
    // The line moving under the proposal says nothing about the fix: its findings stay eligible.
    failProposal(app, p.id, `validation could not run: ${(err as Error).message}`, { block: !infra && !(err instanceof LineMovedError) })
  }
  // A rejection the author can act on gets a repair turn (while it has some left) instead of
  // failing the proposal: most rejections are one wrong line in an otherwise good change.
  let rejected: { objections: string; fail: () => void } | undefined
  const reject = (objections: string, fail: () => void) => {
    if (p.repairs < app.config.current.schedule.repair_turns) rejected = { objections, fail }
    else fail()
  }
  await inRound(app, repo, roundId, onError, async (r) => {
    insertRound(app, { id: roundId, repo: repo.key, def, kind: 'confirm', scope: 'diff', base: p.base_sha, head: p.head_sha!, proposal: p.id, trigger })
    const tests = await mechanical(app, repo, p.base_sha, p.head_sha!)
    const testsReport = `## Tests\n\n${renderMechanical(tests)}`
    if (!tests.ok) {
      const broken = tests.results.filter((r) => r.regression).map((r) => r.command)
      const verdict = `${broken.map((c) => `\`${c}\``).join(', ')} pass${broken.length === 1 ? 'es' : ''} on the base and fail${broken.length === 1 ? 's' : ''} on the proposal`
      app.db.prepare('UPDATE proposals SET validation = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ok: false, round: roundId, verdict, remaining: [], mechanical: tests }), now(), p.id)
      endRound(app, roundId, { status: 'done', summary: 'tests regressed', report: `# Validation of ${p.id}\n\n${verdict}\n\n${testsReport}` })
      reject(`The repository's tests regressed: ${verdict}.\n\n${testsReport}`, () => failProposal(app, p.id, `validation: ${verdict}`))
      return
    }
    // The proposal's own check, plus cve whatever the kind: a refactor can pull in a dependency.
    const cve = app.checks.get('cve')
    const scanned = [def, ...(cve && cve.kind !== def.kind ? [cve] : [])]
    const scan = await scanCheck(app, repo, scanned, p.base_sha, p.head_sha!, addressed.map((f) => ({ check: f.check_kind, category: f.category, anchor: f.anchor })))
    const scanReport = `## Scanners\n\n${renderScan(scan)}`
    if (!scan.ok) {
      const verdict = [scan.unfixed.length ? `still reported: ${scan.unfixed.join('; ')}` : '', scan.introduced.length ? `new: ${scan.introduced.join('; ')}` : ''].filter(Boolean).join(' · ')
      app.db.prepare('UPDATE proposals SET validation = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ok: false, round: roundId, verdict, remaining: [], mechanical: tests, scan }), now(), p.id)
      endRound(app, roundId, { status: 'done', summary: 'scanners disagree', report: `# Validation of ${p.id}\n\n${verdict}\n\n${testsReport}\n\n${scanReport}` })
      // Only the findings the scanners still report were shown not to be fixed by this attempt;
      // the others go back unblocked, so the next attempt can take them without the hard one.
      // A change that introduced something blocks them all: the attempt as a whole was wrong.
      const stillReported = new Set(scan.unfixedKeys)
      const blockOnly = scan.introduced.length ? undefined : addressed.filter((f) => stillReported.has(`${f.check_kind}|${f.category}|${f.anchor}`)).map((f) => f.id)
      const fail = () => failProposal(app, p.id, `validation: ${verdict}`, { blockOnly })
      // A finding the change did not fix is not one line to correct (a major upgrade, a hard
      // vulnerability): only what the change introduced gets a repair turn.
      if (scan.introduced.length) reject(`The scanners report what your change introduced: ${scan.introduced.join('; ')}.${scan.unfixed.length ? ` Still reported: ${scan.unfixed.join('; ')}.` : ''}`, fail)
      else fail()
      return
    }
    await confirmSession(app, r, { repo, def, p, roundId, addressed, tests, scan, reject, reports: `${testsReport}\n\n${scanReport}` })
  })
  if (!rejected) return
  const { objections, fail } = rejected
  const changed = await repairProposal(app, getProposal(app.db, p.id)!, objections)
  if (changed) await validate(app, getProposal(app.db, p.id)!, trigger)
  // No change, or the repair itself failed (it then already failed the proposal).
  else if (getProposal(app.db, p.id)!.state !== 'failed') fail()
}

/**
 * The repair turn after the repository's CI failed (§7.3 step 4): the author gets what the CI said,
 * and the result goes through the whole validation and the CI again.
 */
async function repairAfterCi(app: App, p: ProposalRow, repo: RepoRow, trigger: string): Promise<string> {
  const why = ciFailureReason(ciOf(p)!)
  if (!writeAccess(app, repo).ok) {
    failProposal(app, p.id, why, { block: false })
    return p.id
  }
  app.db.prepare('UPDATE proposals SET ci_repairs = ci_repairs + 1 WHERE id = ?').run(p.id)
  const changed = await repairProposal(app, p, `${why}\n\n${ciOf(p)!.log ?? 'Its log could not be read: work out the cause from the change, the repository and its workflow files.'}`, 'ci')
  if (changed) await validate(app, getProposal(app.db, p.id)!, trigger)
  else if (getProposal(app.db, p.id)!.state !== 'failed') failProposal(app, p.id, why)
  return p.id
}

/**
 * One repair turn: an author session on top of the rejected commit, told what the validator
 * objected to. Returns true when it committed a change (validation then runs again), false when
 * it made none. The turn counts against `schedule.repair_turns` whatever it does.
 */
async function repairProposal(app: App, p: ProposalRow, objections: string, by: 'validator' | 'ci' = 'validator'): Promise<boolean> {
  const repo = getRepo(app.db, p.repo_key)
  const def = checkOf(app, p.check_kind)
  const findings = (JSON.parse(p.finding_ids) as string[])
    .map((id) => app.db.prepare('SELECT * FROM findings WHERE id = ?').get(id) as FindingRow | undefined)
    .filter((f): f is FindingRow => !!f)
  app.db.prepare("UPDATE proposals SET state = 'drafting', repairs = repairs + 1, updated_at = ? WHERE id = ?").run(now(), p.id)
  logEvent(app.db, { code: 'PROPOSAL_REPAIR', repo: repo.key, message: `${def.kind} proposal ${by === 'ci' ? "failed the repository's CI" : 'rejected by validation'}: the author gets a repair turn with ${by === 'ci' ? 'its log' : 'the objections'}`, detail: { proposal: p.id } })
  const roundId = newId('r')
  const onError = (err: unknown, infra: boolean) => {
    infraAlert(app, err)
    failProposal(app, p.id, (err as Error).message, { block: !infra })
  }
  return inRound(app, repo, roundId, onError, async (r) => {
    insertRound(app, { id: roundId, repo: repo.key, def, kind: 'author', scope: 'full', base: p.base_sha, head: p.head_sha!, proposal: p.id, trigger: 'repair' })
    const worktree = (r.worktree = await app.mirrors.addWorktree(repo, roundId, p.head_sha!))
    const ws = (r.ws = await openWorkspace(app, { sessionId: roundId, worktree, head: p.head_sha! }))
    const sb = sandboxOf(app)
    if (sb && isSandbox(ws) && def.fix_tools.length) await installFixTools(sb.rt, sb.cfg, ws, def.fix_tools)
    const session = (r.session = app.sessions.open({
      id: roundId, kind: 'author', repo, check: def, worktree, ws, head: p.head_sha!, allowWrite: true,
      timeoutS: app.config.current.inference.timeout_s, runTimeoutS: app.config.current.sandbox.run_timeout_s,
    }))
    const group = getGroup(app.db, repo.group_id)
    const prompt = repairPrompt({ repo, check: def, worktree, sandbox: sandboxInfo(ws), groupPolicy: group.policy, findings, lastAttempt: lastAttempts(app, findings), objections, by, standards: standardsFor(app, repo) })
    const result = await drive(app, session, prompt, roundId)
    const status = await collectChange(ws, worktree)
    if (session.done?.status === 'cannot' || !status) {
      const why = session.done?.status === 'cannot' ? session.done.text : 'the repair turn made no change'
      endRound(app, roundId, { status: 'done', summary: `no repair: ${why}`, report: why, usage: result.usage })
      return false
    }
    const said = session.done?.text ?? result.text
    const { head, patch } = await commitToBranch(app, repo, worktree, p.branch, p.base_sha, commitMessage(def, `${repairSubject(p.summary)}\n\n${said}`, def.sensitive === 'always', roundId, findings))
    app.db
      .prepare("UPDATE proposals SET state = 'validating', head_sha = ?, summary = ?, patch = ?, updated_at = ? WHERE id = ?")
      .run(head, `${p.summary ?? ''}\n\n## After review\n\n${said}`.trim(), patch.slice(0, PATCH_MAX), now(), p.id)
    endRound(app, roundId, { status: 'done', summary: `repaired: changed ${status.split('\n').length} file(s)`, report: said, usage: result.usage })
    return true
  })
}
