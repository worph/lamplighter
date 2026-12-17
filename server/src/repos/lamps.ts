import type { CheckDef } from '../checks/index.js'
import type { App } from '../context.js'
import { now } from '../db/index.js'
import { checkReason, type Reason } from './status.js'
import { getRepo, listRepos, settingsFor, type RepoRow } from './registry.js'

export type Lamp = 'lit' | 'dim' | 'out' | 'unlit' | 'off'

export interface LampView {
  lamp: Lamp
  /** Work left, in the lamp: admitted, or in a proposal (and open findings when a person admits). */
  open: number
  /** Raised and being judged by admission (rule or arbiter): does not change the colour. */
  judging: number
  /** Put aside by admission (deferred or declined): does not dim the lamp. */
  later: number
  last?: string
  status?: string
  reason: Reason
}

interface LampColour extends Omit<LampView, 'reason'> {
  /** The last finished round (the one the colour comes from), when the last round is still running. */
  done?: { status: string; error: string | null }
}

/**
 * The colour of one (repo, check) light and the counts behind it, without the reason sentence: what
 * `recordLamps` needs every minute, and what `lamps` builds its view on.
 */
function lampColour(app: App, repo: RepoRow, def: CheckDef): LampColour {
  const last = app.db
    .prepare("SELECT status, started_at, error FROM rounds WHERE repo_key = ? AND check_kind = ? AND kind = 'round' ORDER BY started_at DESC LIMIT 1")
    .get(repo.key, def.kind) as { status: string; started_at: string; error: string | null } | undefined
  const count = (states: string) =>
    (app.db.prepare(`SELECT COUNT(*) AS n FROM findings WHERE repo_key = ? AND check_kind = ? AND state IN (${states})`).get(repo.key, def.kind) as { n: number }).n
  const settings = settingsFor(app, repo, def)
  const raised = count("'open'")
  const personAdmits = settings.admission === 'manual'
  const open = count("'admitted','proposed'") + (personAdmits ? raised : 0)
  const judging = personAdmits ? 0 : raised
  const later = count("'deferred','declined'")
  // A running round has no verdict yet: the light is the last finished round's, so a check's first
  // round shows unlit, not lit with nothing found.
  const done = last?.status === 'running'
    ? (app.db
        .prepare("SELECT status, error FROM rounds WHERE repo_key = ? AND check_kind = ? AND kind = 'round' AND status != 'running' ORDER BY started_at DESC LIMIT 1")
        .get(repo.key, def.kind) as { status: string; error: string | null } | undefined)
    : last
  const lamp: Lamp = !settings.enabled ? 'off' : !done ? 'unlit' : done.status === 'blocked' || done.status === 'failed' ? 'out' : open ? 'dim' : 'lit'
  return { lamp, open, judging, later, last: last?.started_at, status: last?.status, done }
}

/**
 * One light per (repo, check): never run, last round broken, work left, or clean. Work left is what
 * admission made work (admitted, or in a proposal). A finding still being judged does not change the
 * colour: the arbiter declines or defers many of them, and a lamp that went yellow until it did would
 * flicker for nothing (§2, "lamp"). Under `manual` admission an open finding waits on a person, so it
 * is work left and dims the lamp. What admission put aside does not dim it either (§6.4); `later`
 * counts it, so green cannot be reached by deferring quietly.
 */
export function lamps(app: App, repoKey: string): Record<string, LampView> {
  const repo = getRepo(app.db, repoKey)
  const out: Record<string, LampView> = {}
  for (const def of app.checks.list()) {
    const { done, ...view } = lampColour(app, repo, def)
    out[def.kind] = { ...view, reason: checkReason(app, repo, def, view.lamp, done?.status ?? view.status, done?.error) }
  }
  return out
}

interface LampStateRow {
  repo_key: string
  check_kind: string
  lamp: string
  since: string
  first_seen: string
}

/**
 * Keep each lamp's colour and every change of it (§11.4), so how often lamps flip and how long they
 * stay green can be measured. The first sight of a lamp only seeds its state: there is no change to
 * record. A lamp that is no longer computed (its repo or check removed) is left as it was. Returns the
 * number of changes recorded. Only the colour is computed: the reason sentence `lamps` adds is not read.
 */
export function recordLamps(app: App, at = now()): number {
  const state = new Map<string, LampStateRow>()
  for (const r of app.db.prepare('SELECT * FROM lamp_state').all() as LampStateRow[]) state.set(`${r.repo_key}|${r.check_kind}`, r)
  const seed = app.db.prepare('INSERT INTO lamp_state (repo_key, check_kind, lamp, since, first_seen) VALUES (?, ?, ?, ?, ?)')
  const move = app.db.prepare('UPDATE lamp_state SET lamp = ?, since = ? WHERE repo_key = ? AND check_kind = ?')
  const log = app.db.prepare('INSERT INTO lamp_transitions (repo_key, check_kind, lamp_from, lamp_to, at) VALUES (?, ?, ?, ?, ?)')
  const checks = app.checks.list()
  let changes = 0
  for (const repo of listRepos(app.db)) {
    const current = checks.map((def) => [def.kind, lampColour(app, repo, def).lamp] as const)
    app.db.transaction(() => {
      for (const [check, lamp] of current) {
        const before = state.get(`${repo.key}|${check}`)
        if (!before) {
          seed.run(repo.key, check, lamp, at, at)
          continue
        }
        if (before.lamp === lamp) continue
        move.run(lamp, at, repo.key, check)
        log.run(repo.key, check, before.lamp, lamp, at)
        changes++
      }
    })()
  }
  return changes
}

const DAY_MS = 86_400_000

/** The longest window the quality report reads (`get_quality`'s `days`, at most 365). */
export const LAMP_HISTORY_DAYS = 365

/** Retention: lamp changes older than the longest window a report can ask for are deleted. */
export function trimLampHistory(app: Pick<App, 'db'>, at = Date.now()): number {
  const before = new Date(at - LAMP_HISTORY_DAYS * DAY_MS).toISOString()
  return app.db.prepare('DELETE FROM lamp_transitions WHERE at < ?').run(before).changes
}
