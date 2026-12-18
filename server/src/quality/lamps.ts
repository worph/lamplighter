import type { Db } from '../db/index.js'

const HOUR_MS = 3_600_000
const WEEK_MS = 7 * 24 * HOUR_MS

/**
 * How steady a check's lamps were over a window (§11.4), from the lamp changes `recordLamps` keeps.
 * The goal is a lamp that reaches green and stays there; a lamp that goes green, then yellow, then
 * green again without the code changing is jitter, and these numbers make it visible.
 */
export interface LampMetrics {
  /** Green to yellow (lit → dim) changes in the window. */
  flips: number
  /** `flips` per week of the window. */
  flips_per_week: number
  /**
   * Share of the observed time the lamps were lit, counting only time they were lit, dim or out
   * (never run and disabled are left out), or null when nothing was observed.
   */
  time_in_green: number | null
  /** Median hours of a dim or out spell that ended lit in the window, or null when none did. */
  time_to_green_hours: number | null
}

interface StateRow {
  repo_key: string
  check_kind: string
  lamp: string
  first_seen: string
}

interface TransitionRow {
  repo_key: string
  check_kind: string
  lamp_from: string
  lamp_to: string
  at: string
}

const COUNTED = new Set(['lit', 'dim', 'out'])

class Tally {
  flips = 0
  lit = 0
  observed = 0
  spells: number[] = []

  view(windowMs: number): LampMetrics {
    const median = (xs: number[]) => {
      if (!xs.length) return null
      const s = [...xs].sort((a, b) => a - b)
      const m = Math.floor(s.length / 2)
      return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2
    }
    const spell = median(this.spells)
    return {
      flips: this.flips,
      flips_per_week: Math.round((this.flips / (windowMs / WEEK_MS)) * 100) / 100,
      time_in_green: this.observed ? Math.round((this.lit / this.observed) * 1000) / 1000 : null,
      time_to_green_hours: spell === null ? null : Math.round((spell / HOUR_MS) * 10) / 10,
    }
  }
}

/** Green to yellow: the jitter `flips` counts. */
const isFlip = (t: TransitionRow) => t.lamp_from === 'lit' && t.lamp_to === 'dim'
/** Back to green from a dim or out spell. */
const endsSpell = (t: TransitionRow) => t.lamp_to === 'lit' && (t.lamp_from === 'dim' || t.lamp_from === 'out')
/** A spell starts when the lamp leaves green (or an uncounted colour), not on a move between dim and out. */
const startsSpell = (t: TransitionRow) => (t.lamp_to === 'dim' || t.lamp_to === 'out') && (t.lamp_from === 'lit' || !COUNTED.has(t.lamp_from))

/** Replays one lamp's timeline over the window (its changes, oldest first) into each of `tallies`. */
function walkLamp(s: StateRow, changes: TransitionRow[], w: { since: string; at: Date }, tallies: Tally[]): void {
  const start = s.first_seen > w.since ? s.first_seen : w.since
  const before = changes.filter((t) => t.at <= start)
  const inside = changes.filter((t) => t.at > start)
  let colour = before.length ? before[before.length - 1]!.lamp_to : inside.length ? inside[0]!.lamp_from : s.lamp
  let from = Date.parse(start)
  // When the lamp last left green, so a dim spell begun before the window still has its length.
  let leftGreen: number | null = null
  if (colour !== 'lit') {
    const lastLeft = [...before].reverse().find((t) => t.lamp_from === 'lit' || !COUNTED.has(t.lamp_from))
    leftGreen = lastLeft ? Date.parse(lastLeft.at) : null
  }
  const span = (until: number) => {
    if (!COUNTED.has(colour)) return
    for (const t of tallies) {
      t.observed += until - from
      if (colour === 'lit') t.lit += until - from
    }
  }
  for (const t of inside) {
    const when = Date.parse(t.at)
    span(when)
    if (isFlip(t)) for (const x of tallies) x.flips++
    if (endsSpell(t) && leftGreen !== null) for (const x of tallies) x.spells.push(when - leftGreen)
    if (startsSpell(t)) leftGreen = when
    if (t.lamp_to === 'lit' || !COUNTED.has(t.lamp_to)) leftGreen = null
    colour = t.lamp_to
    from = when
  }
  span(w.at.getTime())
}

/**
 * Per check, and for the whole fleet (or the one repo asked for), over `since`..`at`. Each lamp's
 * timeline is rebuilt from its changes: its colour at the start of the window is the last change
 * before it, or the first change's `from` after it, or its current colour when it never changed.
 * Time before a lamp was first seen is not counted, nor are changes older than the history kept.
 */
export function lampMetrics(db: Db, w: { since: string; at: Date; repo: string | null }): { checks: Map<string, LampMetrics>; fleet: LampMetrics } {
  const atIso = w.at.toISOString()
  const windowMs = w.at.getTime() - Date.parse(w.since)
  const repoClause = w.repo ? ' WHERE repo_key = ?' : ''
  const args = w.repo ? [w.repo] : []
  const states = db.prepare(`SELECT repo_key, check_kind, lamp, first_seen FROM lamp_state${repoClause}`).all(...args) as StateRow[]
  const transitions = db
    .prepare(`SELECT repo_key, check_kind, lamp_from, lamp_to, at FROM lamp_transitions WHERE at <= ?${w.repo ? ' AND repo_key = ?' : ''} ORDER BY at, rowid`)
    .all(atIso, ...args) as TransitionRow[]
  const byLamp = new Map<string, TransitionRow[]>()
  for (const t of transitions) {
    const k = `${t.repo_key}|${t.check_kind}`
    let list = byLamp.get(k)
    if (!list) byLamp.set(k, (list = []))
    list.push(t)
  }
  const perCheck = new Map<string, Tally>()
  const fleet = new Tally()
  for (const s of states) {
    if (s.first_seen > atIso) continue
    const tally = perCheck.get(s.check_kind) ?? new Tally()
    perCheck.set(s.check_kind, tally)
    walkLamp(s, byLamp.get(`${s.repo_key}|${s.check_kind}`) ?? [], w, [tally, fleet])
  }
  return { checks: new Map([...perCheck].map(([k, t]) => [k, t.view(windowMs)])), fleet: fleet.view(windowMs) }
}
