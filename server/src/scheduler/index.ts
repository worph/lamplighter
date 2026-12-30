import type { App } from '../context.js'
import { newId, now } from '../db/index.js'
import { logEvent } from '../events.js'
import { listRepos, getRepo, settingsFor, type RepoRow } from '../repos/registry.js'
import { runAuthor, runRound, sweepFixes, type QueueRow } from '../sessions/engine.js'
import { pollCi, pollPullRequests, retryAutoSubmits } from '../delivery/index.js'
import { checkAllForges } from '../repos/access.js'
import { openAlert, recoverBlockedAlerts, recoverJobAlerts } from '../activity/index.js'
import { runArbitration } from '../admission/arbiter.js'
import { applyFailedFixAnswers, releaseUntested } from '../standing/index.js'
import { sweepUntil } from '../admission/until.js'
import { recordLamps } from '../repos/lamps.js'
import { watchLines, type LineCiSeen } from '../repos/lineci.js'
import { liftStaleBlocks, parseJson, returnToAdmitted, type Probe } from '../findings/index.js'

/**
 * One queue, served in order (Touchstone's model): foreground (what a person asked for, first in
 * first out), then background by tier — 1 security/cve on new commits, 2 fixing what rounds
 * found (and a repo's arbitration, once its rounds have settled), 3 other diff rounds, 4 full
 * rounds whose check revision moved, 5 full rounds past their cadence. Fixing comes before
 * finding more (0.13.0): with the budget tight, a backlog drains instead of growing. Diff
 * rounds other than security and cve also wait for `quiet_min` without a push, so a burst of
 * pushes (a release, a run of landed fixes) is one round, not one per push. The budget (tokens
 * per rolling hour, since 0.14.0) gates agent sessions; detector-only rounds are free.
 */

const DAY_MS = 86_400_000
/** Tokens expire and get revoked: how often the forges' credentials are re-checked. */
const AUTH_CHECK_MS = 30 * 60_000
/** How often open pull requests are followed. */
const PR_POLL_MS = 5 * 60_000
/** How often proposals waiting on the repository's CI ask the forge for its verdict. */
const CI_POLL_MS = 60_000
/** How often the CI of each repository's line is read (a green commit only a few times, §7.3). */
const LINE_CI_MS = 10 * 60_000
/** The most repos fetched in one tick, so a large fleet does not stall the tick. */
const MAX_POLLS_PER_TICK = 20
/** The most full rounds one rotation queues; the next tick's rotation adds the rest. */
const MAX_ROUNDS_PER_ROTATION = 50
/** The most queued jobs one dispatch considers, taken from the front of the queue. */
const MAX_JOBS_PER_DISPATCH = 200
/** How often deferrals are checked for what they wait for (§6.6). */
const UNTIL_SWEEP_MS = 5 * 60_000
/** How often each lamp's colour is compared with the last one kept, to record its changes (§11.4). */
const LAMP_RECORD_MS = 60_000

export function enqueueRound(
  app: App,
  j: { repo: string; check: string; scope: 'diff' | 'full'; base?: string | null; head?: string | null; foreground?: boolean; tier?: number; trigger: string; probe?: Probe },
): { id: string; coalesced: boolean } {
  if (j.probe) return enqueueProbe(app, { ...j, probe: j.probe })
  // A queued (not started) job for the same repo, check and scope absorbs the new one: a burst of
  // pushes becomes one diff round over the whole range.
  const existing = app.db
    .prepare("SELECT * FROM queue WHERE job = 'round' AND repo_key = ? AND check_kind = ? AND scope = ? AND probe IS NULL AND state = 'queued'")
    .get(j.repo, j.check, j.scope) as QueueRow | undefined
  if (existing) {
    app.db
      .prepare('UPDATE queue SET head_sha = COALESCE(?, head_sha), foreground = MAX(foreground, ?), tier = MIN(tier, ?), created_at = CASE WHEN ? THEN created_at ELSE ? END WHERE id = ?')
      .run(j.head ?? null, j.foreground ? 1 : 0, j.tier ?? 5, j.foreground ? 1 : 0, now(), existing.id)
    return { id: existing.id, coalesced: true }
  }
  const id = newId('q')
  app.db
    .prepare(
      'INSERT INTO queue (id, job, repo_key, check_kind, scope, base_sha, head_sha, foreground, tier, trigger, created_at) VALUES (?, \'round\', ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(id, j.repo, j.check, j.scope, j.base ?? null, j.head ?? null, j.foreground ? 1 : 0, j.tier ?? 5, j.trigger, now())
  app.kick()
  return { id, coalesced: false }
}

/**
 * A probe (§6.6) is its own job: it never absorbs a round nor is absorbed by one, and the same
 * lead (parent and claim) is queued once.
 */
function enqueueProbe(app: App, j: { repo: string; check: string; foreground?: boolean; tier?: number; trigger: string; probe: Probe }): { id: string; coalesced: boolean } {
  const same = (app.db
    .prepare("SELECT id, probe FROM queue WHERE job = 'round' AND repo_key = ? AND check_kind = ? AND probe IS NOT NULL AND state = 'queued'")
    .all(j.repo, j.check) as { id: string; probe: string }[]).find((q) => {
    const p = parseJson<Probe>(q.probe)
    return p?.parent === j.probe.parent && p.brief === j.probe.brief
  })
  if (same) return { id: same.id, coalesced: true }
  const id = newId('q')
  app.db
    .prepare("INSERT INTO queue (id, job, repo_key, check_kind, scope, foreground, tier, trigger, created_at, probe) VALUES (?, 'round', ?, ?, 'diff', ?, ?, ?, ?, ?)")
    .run(id, j.repo, j.check, j.foreground ? 1 : 0, j.tier ?? 0, j.trigger, now(), JSON.stringify(j.probe))
  app.kick()
  return { id, coalesced: false }
}

export function sessionsThisHour(app: App): number {
  const since = new Date(Date.now() - 3600_000).toISOString()
  return (app.db.prepare('SELECT COUNT(*) AS n FROM usage WHERE agent = 1 AND at > ?').get(since) as { n: number }).n
}

/**
 * A session whose driver reported no token counts still spent some: it counts as this many, so
 * a driver without usage reporting cannot run past the budget unseen.
 */
export const UNREPORTED_SESSION_TOKENS = 250_000

/** Tokens (in + out) the model spent in agent sessions over the last rolling hour (§8.3). */
export function tokensThisHour(app: App): number {
  const since = new Date(Date.now() - 3600_000).toISOString()
  const r = app.db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN tokens_in IS NULL AND tokens_out IS NULL THEN ?
                               ELSE COALESCE(tokens_in, 0) + COALESCE(tokens_out, 0) END), 0) AS n
       FROM usage WHERE agent = 1 AND at > ?`,
    )
    .get(UNREPORTED_SESSION_TOKENS, since) as { n: number }
  return r.n
}

/**
 * What Lamplighter is doing right now, for the UI's "working" indicators: each running round
 * (review, fix, validation, repair, arbitration) with its phase and, while a model session is
 * open, its tool calls so far, plus running jobs that have not opened a round yet (fetching).
 */
export interface WorkItem {
  /** The round, or the queue job while it has none yet. */
  id: string
  round_id: string | null
  kind: 'round' | 'author' | 'confirm' | 'arbitrate' | 'fetch'
  repo_key: string
  check_kind: string
  proposal_id: string | null
  started_at: string
  phase: string
  calls?: number
  last_tool?: string
  last_call_at?: string
}

export function workingNow(app: App, runningJobs: QueueRow[]): WorkItem[] {
  const rounds = app.db
    .prepare("SELECT id, repo_key, check_kind, kind, trigger, proposal_id, started_at FROM rounds WHERE status = 'running' ORDER BY started_at ASC")
    .all() as { id: string; repo_key: string; check_kind: string; kind: WorkItem['kind']; trigger: string; proposal_id: string | null; started_at: string }[]
  const items: WorkItem[] = rounds.map((r) => {
    const s = app.sessions.byId(r.id)
    const phase =
      r.kind === 'round' ? (s ? 'reviewing' : 'running detectors')
      : r.kind === 'author' ? (s ? (r.trigger === 'repair' ? 'repairing the fix' : 'writing a fix') : 'preparing the worktree')
      : r.kind === 'confirm' ? (s ? 'reviewing the fix' : 'running tests and scanners')
      : 'judging admission'
    return {
      id: r.id, round_id: r.id, kind: r.kind, repo_key: r.repo_key, check_kind: r.check_kind, proposal_id: r.proposal_id, started_at: r.started_at, phase,
      ...(s ? { calls: s.calls, last_tool: s.lastTool, last_call_at: s.lastCallAt ? new Date(s.lastCallAt).toISOString() : undefined } : {}),
    }
  })
  // A running job before its round exists is fetching the repository (or about to give up).
  for (const j of runningJobs) {
    if (rounds.some((r) => r.repo_key === j.repo_key && r.check_kind === j.check_kind)) continue
    items.push({ id: j.id, round_id: null, kind: 'fetch', repo_key: j.repo_key, check_kind: j.check_kind, proposal_id: null, started_at: j.started_at ?? j.created_at, phase: 'fetching' })
  }
  return items
}

export interface ScheduleView {
  /** What is being worked on now (rounds and their phase); `running` is the queue's view of it. */
  working: WorkItem[]
  running: QueueRow[]
  queued: (QueueRow & { waiting?: string })[]
  budget: { tokens_this_hour: number; tokens_per_hour: number; sessions_this_hour: number; slots: number }
  enabled: boolean
  rotation: boolean
}

/** Why a push or an arbitration is still in its debounce (or quiet period), or undefined once it is past. */
function debounceReason(j: QueueRow, cfg: App['config']['current']['schedule']): string | undefined {
  if (j.trigger !== 'push' && j.job !== 'arbitrate') return undefined
  // A queued push round's created_at moves with every coalesced push, so this is a quiet period.
  const wait = j.trigger === 'push' && j.job === 'round' && j.tier > 1 ? Math.max(cfg.debounce_min, cfg.quiet_min) : cfg.debounce_min
  if (Date.now() - Date.parse(j.created_at) < wait * 60_000) return wait > cfg.debounce_min ? `waiting for ${wait} min without a push` : 'debounce'
  return undefined
}

export class Scheduler {
  private timer: NodeJS.Timeout | undefined
  private ticking = false
  private running = new Map<string, Promise<void>>()
  private lastPrPoll = 0
  private lastUntilSweep = 0
  private lastLampRecord = 0
  private lastCiPoll = 0
  private lastAuthCheck = 0
  /** The credential re-check in flight, if any: it runs beside the tick, never inside it. */
  private authCheck: Promise<void> | undefined
  private lastLineCi = 0
  private lineCi: Promise<void> | undefined
  private readonly lineCiSeen: LineCiSeen = new Map()

  constructor(private readonly app: App) {
    // A job that was running when the process died never finished: put it back in line.
    app.db.prepare("UPDATE queue SET state = 'queued', started_at = NULL WHERE state = 'running'").run()
    app.db.prepare("UPDATE rounds SET status = 'failed', error = 'interrupted by a restart', ended_at = ? WHERE status = 'running'").run(now())
    // A proposal being drafted or validated died with the process: fail it and hand its findings
    // back (unblocked: the restart, not the attempt, ended it), or they stay held forever.
    const interrupted = app.db
      .prepare("SELECT id, finding_ids FROM proposals WHERE state IN ('drafting','validating')")
      .all() as { id: string; finding_ids: string }[]
    app.db.prepare("UPDATE proposals SET state = 'failed', error = 'interrupted by a restart' WHERE state IN ('drafting','validating')").run()
    const t = now()
    for (const p of interrupted) {
      for (const fid of JSON.parse(p.finding_ids) as string[]) returnToAdmitted(app.db, fid, { proposalId: p.id, block: false, t })
    }
  }

  start(): void {
    const loop = () => {
      // A failed tick (a database error, say) is logged, not left to end the process: the next
      // tick usually recovers.
      void this.tick()
        .catch((err) => this.reportFailure('TICK_FAILED', err))
        .finally(() => {
          this.timer = setTimeout(loop, this.app.config.current.schedule.tick_s * 1000)
        })
    }
    this.timer = setTimeout(loop, 2000)
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
  }

  /** Called by `app.kick()`: dispatch without waiting for the next tick. */
  nudge(): void {
    setImmediate(() => {
      try {
        this.dispatch()
      } catch (err) {
        this.reportFailure('DISPATCH_FAILED', err)
      }
    })
  }

  /** Logs a failure of the scheduler itself; if the log cannot be written either, to stderr. */
  private reportFailure(code: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err)
    try {
      logEvent(this.app.db, { level: 'error', code, message })
    } catch {
      console.error(`${code}: ${message}`)
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      const cfg = this.app.config.current.schedule
      if (!cfg.enabled) return
      await this.poll()
      if (cfg.rotation) this.rotate()
      // Tokens expire and get revoked: re-check every half hour (and on the first tick), so the
      // alert opens before a delivery finds out. It asks the forge about every repo, so it is not
      // awaited here: dispatch does not wait for it, and a check still in flight is not restarted.
      if (!this.authCheck && Date.now() - this.lastAuthCheck > AUTH_CHECK_MS) {
        this.lastAuthCheck = Date.now()
        // Best effort: a failed check is retried on the next due tick.
        this.authCheck = checkAllForges(this.app)
          .catch(() => undefined)
          .finally(() => {
            this.authCheck = undefined
          })
      }
      // Beside the tick for the same reason: it asks the forge about every repo's line.
      if (!this.lineCi && Date.now() - this.lastLineCi > LINE_CI_MS) {
        this.lastLineCi = Date.now()
        this.lineCi = watchLines(this.app, this.lineCiSeen)
          .catch((err) => this.reportFailure('LINE_CI_FAILED', err))
          .finally(() => {
            this.lineCi = undefined
          })
      }
      if (Date.now() - this.lastPrPoll > PR_POLL_MS) {
        this.lastPrPoll = Date.now()
        // Best effort: pollPullRequests logs per-PR failures itself; the next due tick tries again.
        await pollPullRequests(this.app).catch(() => undefined)
      }
      if (Date.now() - this.lastCiPoll > CI_POLL_MS) {
        this.lastCiPoll = Date.now()
        // Best effort: pollCi logs per-proposal failures itself; the next due tick tries again.
        await pollCi(this.app).catch(() => undefined)
      }
      // Standing answers (§9.3): untested fixes one now covers join the auto-submits below, and
      // failed fixes get their one retry. A failure here must not stop the rest of the tick.
      await releaseUntested(this.app).catch((err) => this.reportFailure('STANDING_FAILED', err))
      try {
        applyFailedFixAnswers(this.app)
      } catch (err) {
        this.reportFailure('STANDING_FAILED', err)
      }
      // Best effort: retryAutoSubmits logs each failed delivery itself; the next tick tries again.
      await retryAutoSubmits(this.app).catch(() => undefined)
      // A failed job's alert closes once the same job has since ended well, freeing the attention cap.
      const recovered = recoverJobAlerts(this.app.db)
      if (recovered) logEvent(this.app.db, { code: 'ALERTS_RECOVERED', message: `${recovered} job alert(s) closed: a later job on the same check succeeded` })
      // A blocked-findings alert closes once nothing of its check is blocked (retried, dismissed, gone, changed).
      const unblocked = recoverBlockedAlerts(this.app.db)
      if (unblocked) logEvent(this.app.db, { code: 'ALERTS_RECOVERED', message: `${unblocked} blocked-findings alert(s) closed: nothing of their check is blocked any more` })
      // Deferrals whose condition was met go back to the arbiter; duplicates follow their twins (§6.6).
      if (Date.now() - this.lastUntilSweep > UNTIL_SWEEP_MS) {
        this.lastUntilSweep = Date.now()
        sweepUntil(this.app)
      }
      // Fixes a round's end did not start because something held them then (the attention cap,
      // a fix in flight, the check not armed): start the ones whose gate has since opened.
      const swept = sweepFixes(this.app)
      if (swept.length) logEvent(this.app.db, { code: 'FIXES_SWEPT', message: `fix queued for ${swept.join(', ')}` })
      // Keep each lamp's colour and its changes, so flips and time in green can be measured (§11.4).
      if (Date.now() - this.lastLampRecord > LAMP_RECORD_MS) {
        this.lastLampRecord = Date.now()
        try {
          recordLamps(this.app)
        } catch (err) {
          // Best effort: a metric must never stop the tick; the next one records the change.
          logEvent(this.app.db, { level: 'warn', code: 'LAMPS_NOT_RECORDED', message: (err as Error).message })
        }
      }
      this.dispatch()
    } finally {
      this.ticking = false
    }
  }

  /** Fetch every remote that is due; new foreign commits become diff rounds. */
  private async poll(): Promise<void> {
    const cfg = this.app.config.current.schedule
    const due = listRepos(this.app.db).filter((r) => !r.last_fetch_at || Date.now() - Date.parse(r.last_fetch_at) > cfg.poll_min * 60_000)
    // Best effort per repo: pollOne logs a failed fetch itself; one repo must not stop the others.
    for (const repo of due.slice(0, MAX_POLLS_PER_TICK)) await this.pollOne(repo).catch(() => undefined)
  }

  async pollOne(repo: RepoRow): Promise<void> {
    let head: string
    try {
      head = await this.app.mirrors.fetch(repo)
    } catch (err) {
      logEvent(this.app.db, { level: 'warn', code: 'FETCH_FAILED', repo: repo.key, message: (err as Error).message })
      return
    }
    // At every fetch, not only when the line moved: it may have moved while the failed fix was
    // being written, before there was a block to lift. `sweepFixes` then starts the next fix.
    const lifted = await liftStaleBlocks(this.app.db, repo.key, this.app.mirrors.gitDir(repo), head)
    if (lifted.length) {
      logEvent(this.app.db, { code: 'BLOCKS_LIFTED', repo: repo.key, message: `${lifted.length} blocked finding(s) can be fixed again: their file changed since the fix that failed`, detail: { findings: lifted.map((f) => f.id) } })
    }
    if (!repo.last_head) {
      this.app.db.prepare('UPDATE repos SET last_head = ? WHERE key = ?').run(head, repo.key)
      logEvent(this.app.db, { code: 'REPO_ENROLLED', repo: repo.key, message: `tracking ${repo.line} at ${head.slice(0, 10)}` })
      return
    }
    if (head === repo.last_head) return
    const advanced = await this.app.mirrors.isAncestor(repo, repo.last_head, head)
    const foreign = advanced ? await this.app.mirrors.foreignCommits(repo, repo.last_head, head) : ['history-rewritten']
    this.app.db.prepare('UPDATE repos SET last_head = ? WHERE key = ?').run(head, repo.key)
    if (!foreign.length) {
      logEvent(this.app.db, { code: 'OWN_COMMITS', repo: repo.key, message: `${repo.line} moved to ${head.slice(0, 10)} by Lamplighter's own commits — no round (loop guard)` })
      return
    }
    logEvent(this.app.db, { code: 'NEW_COMMITS', repo: repo.key, message: `${foreign.length} new commit(s) on ${repo.line}, now ${head.slice(0, 10)}` })
    for (const def of this.app.checks.list()) {
      if (!def.scopes.includes('diff')) continue
      if (!settingsFor(this.app, repo, def).enabled) continue
      enqueueRound(this.app, {
        repo: repo.key, check: def.kind, scope: advanced ? 'diff' : 'full', base: advanced ? repo.last_head : null, head,
        tier: def.kind === 'security' || def.kind === 'cve' ? 1 : 3, trigger: 'push',
      })
    }
  }

  /** Full rounds that are due by cadence (or because the check's revision moved), stalest first. */
  private rotate(): void {
    const added: string[] = []
    for (const repo of listRepos(this.app.db)) {
      if (!repo.last_head) continue
      for (const def of this.app.checks.list()) {
        const s = settingsFor(this.app, repo, def)
        if (!s.enabled || !def.scopes.includes('full')) continue
        const last = this.app.db
          .prepare("SELECT started_at, check_revision FROM rounds WHERE repo_key = ? AND check_kind = ? AND kind = 'round' AND scope = 'full' AND status = 'done' ORDER BY started_at DESC LIMIT 1")
          .get(repo.key, def.kind) as { started_at: string; check_revision: number } | undefined
        const stale = !last || Date.now() - Date.parse(last.started_at) > s.cadence_days * DAY_MS
        const moved = !!last && last.check_revision < def.revision
        if (!stale && !moved) continue
        const queued = this.app.db.prepare("SELECT 1 FROM queue WHERE repo_key = ? AND check_kind = ? AND state IN ('queued','running')").get(repo.key, def.kind)
        if (queued) continue
        enqueueRound(this.app, { repo: repo.key, check: def.kind, scope: 'full', tier: moved ? 4 : 5, trigger: moved ? 'revision' : 'cadence' })
        added.push(`${repo.key}/${def.kind}`)
        if (added.length >= MAX_ROUNDS_PER_ROTATION) return
      }
    }
  }

  private nextJobs(): QueueRow[] {
    return this.app.db
      .prepare("SELECT * FROM queue WHERE state = 'queued' ORDER BY foreground DESC, tier ASC, created_at ASC LIMIT ?")
      .all(MAX_JOBS_PER_DISPATCH) as QueueRow[]
  }

  private waitingReason(j: QueueRow): string | undefined {
    const cfg = this.app.config.current.schedule
    const debounce = debounceReason(j, cfg)
    if (debounce) return debounce
    if (j.job === 'arbitrate' && this.app.db.prepare("SELECT 1 FROM queue WHERE job = 'round' AND repo_key = ? AND state IN ('queued','running')").get(j.repo_key)) {
      return "the repo's rounds are still settling"
    }
    const def = this.app.checks.get(j.check_kind)
    const agent = j.job === 'author' || def?.agent !== 'none'
    // A job that starts under the budget runs to its end (author, validation, repairs), so an hour
    // can overshoot by one job; the next ones wait until the hour's spend ages out.
    if (agent && !j.foreground && tokensThisHour(this.app) >= cfg.tokens_per_hour) return 'hourly token budget spent'
    for (const r of this.running.keys()) {
      const row = this.app.db.prepare('SELECT repo_key, check_kind FROM queue WHERE id = ?').get(r) as { repo_key: string; check_kind: string } | undefined
      if (row && row.repo_key === j.repo_key && row.check_kind === j.check_kind) return 'same repo and check already running'
    }
    return undefined
  }

  dispatch(): void {
    if (!this.app.config.current.schedule.enabled) return
    const slots = this.app.config.current.schedule.slots
    for (const j of this.nextJobs()) {
      if (this.running.size >= slots) return
      if (this.waitingReason(j)) continue
      this.app.db.prepare("UPDATE queue SET state = 'running', started_at = ? WHERE id = ?").run(now(), j.id)
      const p = this.run(j).finally(() => {
        this.running.delete(j.id)
        this.nudge()
      })
      this.running.set(j.id, p)
    }
  }

  private async run(j: QueueRow): Promise<void> {
    try {
      getRepo(this.app.db, j.repo_key)
      if (j.job === 'author') await runAuthor(this.app, j)
      else if (j.job === 'arbitrate') await runArbitration(this.app, j)
      else await runRound(this.app, j)
      this.app.db.prepare("UPDATE queue SET state = 'done' WHERE id = ?").run(j.id)
    } catch (err) {
      this.app.db.prepare("UPDATE queue SET state = 'failed' WHERE id = ?").run(j.id)
      if (!(err instanceof Error && err.name === 'InferenceError')) {
        openAlert(this.app.db, `job.${j.check_kind}`, `A ${j.job} job failed`, `${j.repo_key} / ${j.check_kind}: ${(err as Error).message}`, j.repo_key)
      }
    } finally {
      // Done rows are history the queue view does not need beyond a day.
      this.app.db.prepare("DELETE FROM queue WHERE state IN ('done','failed') AND created_at < ?").run(new Date(Date.now() - DAY_MS).toISOString())
    }
  }

  view(): ScheduleView {
    const cfg = this.app.config.current.schedule
    const all = this.app.db.prepare("SELECT * FROM queue WHERE state IN ('queued','running') ORDER BY foreground DESC, tier ASC, created_at ASC").all() as QueueRow[]
    const running = all.filter((j) => j.state === 'running')
    return {
      working: workingNow(this.app, running),
      running,
      queued: all.filter((j) => j.state === 'queued').map((j) => ({ ...j, waiting: this.waitingReason(j) })),
      budget: { tokens_this_hour: tokensThisHour(this.app), tokens_per_hour: cfg.tokens_per_hour, sessions_this_hour: sessionsThisHour(this.app), slots: cfg.slots },
      enabled: cfg.enabled,
      rotation: cfg.rotation,
    }
  }
}
