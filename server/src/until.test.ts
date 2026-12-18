import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { addItem } from './activity/index.js'
import { personDecides } from './admission/index.js'
import { backfillUntil, metNotJudged, sweepUntil } from './admission/until.js'
import { Checks } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { decide, decisionsOf, getFinding, type FindingRow, type Until } from './findings/index.js'
import { Mirrors } from './repos/mirror.js'
import { SessionRegistry } from './sessions/session.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-until-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))
const later = (ms = 1000) => new Date(Date.now() + ms).toISOString()

/** Two repos in one group and a third in another; findings inserted open, judged with `put`. */
function setup() {
  const data = tmp()
  const db = openDb(join(data, 'db.sqlite'))
  db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
  db.prepare("INSERT INTO groups (id, name, policy) VALUES ('other','Other','')").run()
  for (const [key, group] of [['f~r', 'default'], ['f~s', 'default'], ['f~t', 'other']]) {
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES (?,'f',?,'',?,'x','main','now')").run(key, group, key.slice(2))
  }
  const app = {
    db, config: { current: configSchema.parse({}) }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data),
    sessions: new SessionRegistry(), kick: () => undefined,
  } as unknown as App
  let n = 0
  const finding = (f: Partial<FindingRow> = {}) => {
    const id = f.id ?? `f_${++n}`
    db.prepare(
      `INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, sensitive, state, input_hash, first_round, last_round, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'README.md', ?, '', 'minor', 0, ?, 'h', 'r0', 'r0', 'now', '2026-01-01T00:00:00.000Z')`,
    ).run(id, f.repo_key ?? 'f~r', f.check_kind ?? 'docs', `fp_${id}`, f.category ?? 'c', `finding ${id}`, f.state ?? 'open')
    return id
  }
  const put = (id: string, until?: Until, extra: { rationale?: string; precedents?: string[]; decision?: 'defer' | 'decline'; duplicateOf?: string; by?: 'arbiter' | 'rule' } = {}) =>
    decide(db, {
      id, decision: extra.decision ?? 'defer', by: extra.by ?? 'arbiter', actor: 'arbiter', rationale: extra.rationale ?? 'Not now, for a reason.', until, precedents: extra.precedents, duplicateOf: extra.duplicateOf,
      checkRevision: app.checks.get(getFinding(db, id)!.check_kind)?.revision,
    })
  const set = (id: string, state: string, more: Record<string, unknown> = {}) => {
    const cols = Object.keys(more).map((k) => `, ${k} = ?`).join('')
    db.prepare(`UPDATE findings SET state = ?, updated_at = ?${cols} WHERE id = ?`).run(state, later(), ...Object.values(more), id)
  }
  const state = (id: string) => getFinding(db, id)!.state
  const arbitrations = () => (db.prepare("SELECT repo_key FROM queue WHERE job = 'arbitrate' AND state = 'queued'").all() as { repo_key: string }[]).map((r) => r.repo_key)
  return { app, db, finding, put, set, state, arbitrations }
}

describe('not now, until (§6.6)', () => {
  it('lands: judged again once every finding it waits for has ended, and not before', () => {
    const { app, finding, put, set, state, arbitrations, db } = setup()
    const a = finding({ state: 'admitted' })
    const b = finding({ state: 'admitted' })
    const c = finding()
    put(c, { lands: [a, b], date: '2099-01-01' })
    expect(sweepUntil(app)).toBe(0)
    set(a, 'fixed')
    expect(sweepUntil(app)).toBe(0)
    // Its fix turned down since the deferral: what it waited for is over too.
    set(b, 'admitted', { failed_by: 'p1' })
    expect(sweepUntil(app)).toBe(1)
    expect(state(c)).toBe('open')
    expect(decisionsOf(db, c)[0]).toMatchObject({ decision: 'reopen', by: 'rule' })
    expect(decisionsOf(db, c)[0]!.rationale).toContain(a)
    expect(arbitrations()).toEqual(['f~r'])
    // Judged again once: the reopen is newer than what it waited for.
    expect(sweepUntil(app)).toBe(0)
  })

  it('date: judged again once it passes, only if what it is about changed since (R6)', () => {
    const { app, db, finding, put, set, state } = setup()
    const past = finding()
    const future = finding()
    put(past, { date: '2020-01-01' })
    put(future, { date: '2099-01-01' })
    // Same input, same revision: judging it again would only move a lamp with no change.
    expect(sweepUntil(app)).toBe(0)
    expect(metNotJudged(app)).toBe(0)
    set(past, 'deferred', { input_hash: 'h2' })
    set(future, 'deferred', { input_hash: 'h2' })
    expect(sweepUntil(app)).toBe(1)
    expect([state(past), state(future)]).toEqual(['open', 'deferred'])
    expect(decisionsOf(db, past)[0]!.rationale).toMatch(/what it is about changed since/)
  })

  it('date: the check revised since counts as a change', () => {
    const { app, db, finding, put, state } = setup()
    const f = finding()
    put(f, { date: '2020-01-01' })
    db.prepare('UPDATE decisions SET check_revision = check_revision - 1 WHERE finding_id = ?').run(f)
    expect(sweepUntil(app)).toBe(1)
    expect(state(f)).toBe('open')
  })

  it('date: as the backstop behind another condition, it still fires on its own', () => {
    const { app, finding, put, state } = setup()
    const f = finding({ repo_key: 'f~s' })
    // A capacity deferral whose backlog never moved would otherwise wait for ever.
    put(f, { capacity: true, date: '2020-01-01' })
    expect(sweepUntil(app)).toBe(1)
    expect(state(f)).toBe('open')
  })

  it('capacity: judged again as soon as the backlog it sat behind clears, not a day later', () => {
    const { app, finding, put, set, state } = setup()
    const busy = finding({ repo_key: 'f~s', state: 'admitted' })
    const wait = finding({ repo_key: 'f~s' })
    put(wait, { capacity: true })
    expect(sweepUntil(app)).toBe(0)
    set(busy, 'fixed')
    expect(sweepUntil(app)).toBe(1)
    expect(state(wait)).toBe('open')
  })

  it('capacity: a deferral made while the repo had room waits for its backlog to move', () => {
    const { app, finding, put, set, state } = setup()
    const wait = finding({ repo_key: 'f~s' })
    // Deferred with nothing in flight (the arbiter admitted others, since landed, beside it):
    // without the backlog moving after the decision it would come straight back every sweep.
    put(wait, { capacity: true })
    expect(sweepUntil(app)).toBe(0)
    const other = finding({ repo_key: 'f~s', state: 'admitted' })
    set(other, 'fixed')
    expect(sweepUntil(app)).toBe(1)
    expect(state(wait)).toBe('open')
  })

  it('capacity: a finding a failed fix blocked does not hold the backlog', () => {
    const { app, db, finding, put, set, state } = setup()
    const blocked = finding({ repo_key: 'f~s', state: 'admitted' })
    db.prepare("UPDATE findings SET blocked_input = input_hash, failed_by = 'p1' WHERE id = ?").run(blocked)
    const busy = finding({ repo_key: 'f~s', state: 'admitted' })
    const wait = finding({ repo_key: 'f~s' })
    put(wait, { capacity: true })
    set(busy, 'fixed')
    expect(sweepUntil(app)).toBe(1)
    expect([state(wait), state(blocked)]).toEqual(['open', 'admitted'])
  })

  it('capacity: judged again when the proposal it sat behind ends without settling its finding', () => {
    const { app, db, finding, put, state } = setup()
    const work = finding({ repo_key: 'f~s', state: 'proposed' })
    db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, state, delivery, finding_ids, created_at, updated_at) VALUES ('p1', 'f~s', 'docs', 'lamplighter/docs/x', 'abc', 'validating', 'push', ?, 'now', 'now')").run(JSON.stringify([work]))
    db.prepare("UPDATE findings SET proposal_id = 'p1' WHERE id = ?").run(work)
    const wait = finding({ repo_key: 'f~s' })
    put(wait, { capacity: true })
    expect(sweepUntil(app)).toBe(0)
    expect(metNotJudged(app)).toBe(0)
    // The fix fails: its finding goes back admitted and blocked, not settled (0.21.3).
    db.prepare("UPDATE proposals SET state = 'failed', updated_at = ? WHERE id = 'p1'").run(later())
    db.prepare("UPDATE findings SET state = 'admitted', proposal_id = NULL, blocked_input = input_hash, failed_by = 'p1' WHERE id = ?").run(work)
    expect(metNotJudged(app)).toBe(1)
    expect(sweepUntil(app)).toBe(1)
    expect([state(wait), state(work)]).toEqual(['open', 'admitted'])
    expect(metNotJudged(app)).toBe(0)
  })

  it('capacity: judged again when a person resolves an item that held the repo at its attention cap', () => {
    const { app, db, finding, put, state } = setup()
    const cap = app.config.current.schedule.open_items_per_repo
    const items = Array.from({ length: cap }, (_, i) => addItem(db, { kind: 'alert', repo: 'f~s', ref: `a.${i}`, title: `alert ${i}` }))
    const wait = finding({ repo_key: 'f~s' })
    put(wait, { capacity: true })
    expect(sweepUntil(app)).toBe(0)
    expect(metNotJudged(app)).toBe(0)
    db.prepare("UPDATE activity SET state = 'resolved', resolution = 'done', resolved_at = ? WHERE id = ?").run(later(), items[0]!.id)
    expect(metNotJudged(app)).toBe(1)
    expect(sweepUntil(app)).toBe(1)
    expect(state(wait)).toBe('open')
    expect(metNotJudged(app)).toBe(0)
  })

  it('a finding the decision cites, settled since, revives it; settled before, does not', () => {
    const { app, finding, put, set, state, db } = setup()
    const auth = finding({ state: 'admitted' })
    const old = finding({ state: 'fixed' })
    const xss = finding()
    const other = finding()
    put(xss, { date: '2099-01-01' }, { rationale: `The API is unauthenticated anyway (${auth}).` })
    put(other, { date: '2099-01-01' }, { rationale: `Same call as ${old}, which is done.` })
    expect(sweepUntil(app)).toBe(0)
    set(auth, 'fixed')
    expect(sweepUntil(app)).toBe(1)
    expect([state(xss), state(other)]).toEqual(['open', 'deferred'])
    expect(decisionsOf(db, xss)[0]!.rationale).toContain(`cited is fixed since (${auth})`)
  })

  it('a rule deferral waits for a person, whatever the clock', () => {
    const { app, finding, put, state } = setup()
    const f = finding()
    put(f, { person: {}, date: '2020-01-01' }, { by: 'rule' })
    expect(sweepUntil(app)).toBe(0)
    expect(state(f)).toBe('deferred')
  })

  it('a duplicate follows its twin, and stays declined while the twin still carries the work', () => {
    const { app, finding, put, set, state, db } = setup()
    const twins = ['fixed', 'gone', 'dismissed', 'admitted'].map((s) => {
      const twin = finding({ state: 'admitted' })
      const dup = finding()
      put(dup, undefined, { decision: 'decline', duplicateOf: twin })
      return { s, twin, dup }
    })
    for (const { s, twin } of twins) {
      if (s === 'fixed') set(twin, 'fixed', { proposal_id: 'p9' })
      else if (s === 'dismissed') decide(db, { id: twin, decision: 'dismiss', by: 'user', actor: 'me', rationale: 'Not for this repo.' })
      else if (s === 'gone') set(twin, 'gone')
      else set(twin, 'admitted', { failed_by: 'p8' })
    }
    expect(metNotJudged(app)).toBe(3)
    sweepUntil(app)
    expect(twins.map(({ dup }) => state(dup))).toEqual(['fixed', 'gone', 'dismissed', 'declined'])
    expect(getFinding(db, twins[0]!.dup)!.proposal_id).toBe('p9')
    expect(decisionsOf(db, twins[2]!.dup)[0]).toMatchObject({ decision: 'dismiss', by: 'rule' })
    expect(metNotJudged(app)).toBe(0)
  })

  it('back-fills deferrals from before 0.20.0 once', () => {
    const { app, finding, put, db } = setup()
    const a = finding()
    const r = finding()
    put(a)
    put(r, undefined, { by: 'rule' })
    expect(backfillUntil(app)).toBe(2)
    expect(backfillUntil(app)).toBe(0)
    const until = (id: string) => JSON.parse(decisionsOf(db, id)[0]!.until!) as Until
    expect(until(r)).toEqual({ person: {} })
    // docs' cadence, capped at 30 days, from the decision.
    expect(Date.parse(until(a).date!) - Date.now()).toBeGreaterThan(0)
    expect(Date.parse(until(a).date!) - Date.now()).toBeLessThanOrEqual(30 * 86_400_000)
  })

  it("a person's take re-judges the arbiter's put-asides of that category across the group", () => {
    const { app, finding, put, state } = setup()
    const taken = finding({ category: 'ci' })
    const sameGroup = finding({ repo_key: 'f~s', category: 'ci' })
    const otherGroup = finding({ repo_key: 'f~t', category: 'ci' })
    const otherCategory = finding({ repo_key: 'f~s', category: 'style' })
    for (const id of [taken, sameGroup, otherGroup, otherCategory]) put(id, { date: '2099-01-01' })
    personDecides(app, taken, 'take', '', 'me')
    expect([state(taken), state(sameGroup), state(otherGroup), state(otherCategory)]).toEqual(['admitted', 'open', 'deferred', 'deferred'])
  })
})

describe('needs your call (§6.6)', () => {
  const ask = { question: 'Run CI on pull requests?', options: ['Yes, on every pull request', 'No, on pushes only'], recommended: 'Yes, on every pull request', why: 'a fix should be tested before it lands' }

  it('groups the same question across repos, and an answer for the group takes them with its guidance', async () => {
    const { app, finding, put, state, db } = setup()
    const { questions, answer } = await import('./admission/questions.js')
    const r = finding({ check_kind: 'build', category: 'missing-ci' })
    const s = finding({ check_kind: 'build', category: 'missing-ci', repo_key: 'f~s' })
    const t = finding({ check_kind: 'build', category: 'missing-ci', repo_key: 'f~t' })
    put(r, { person: ask, date: '2099-01-01' })
    put(s, { person: { ...ask, question: 'run CI on pull requests' }, date: '2099-01-01' })
    put(t, { person: ask, date: '2099-01-01' })
    const qs = questions(app)
    expect(qs).toHaveLength(1)
    expect(qs[0]).toMatchObject({ recommended: 'Yes, on every pull request', why: 'a fix should be tested before it lands' })
    expect(qs[0]!.findings.map((f) => f.id).sort()).toEqual([r, s, t].sort())
    expect(questions(app, { repo: 'f~s' })).toHaveLength(1)
    expect(() => answer(app, r, { option: 'Maybe' }, 'group', 'me')).toThrow(/not one of the options/)
    const out = answer(app, r, { option: 'Yes, on every pull request' }, 'group', 'me')
    expect(out.taken.sort()).toEqual([r, s].sort())
    expect(out.policy_line).toBe('build/missing-ci: Run CI on pull requests? Yes, on every pull request')
    expect([state(r), state(s), state(t)]).toEqual(['admitted', 'admitted', 'deferred'])
    expect(getFinding(db, s)!.guidance).toBe('Run CI on pull requests? Yes, on every pull request')
    expect(questions(app).flatMap((q) => q.findings.map((f) => f.id))).toEqual([t])
  })

  // 'First' is heldFindings' row order: it has no ORDER BY, so SQLite returns these rows in insertion order.
  it("a group's recommendation is the first one among the group's options, after legacy members without one", async () => {
    const { app, finding, put } = setup()
    const { questions } = await import('./admission/questions.js')
    const legacy = finding({ check_kind: 'build', category: 'missing-ci' })
    const offOptions = finding({ check_kind: 'build', category: 'missing-ci', repo_key: 'f~s' })
    const recommends = finding({ check_kind: 'build', category: 'missing-ci', repo_key: 'f~t' })
    // Asked before 0.21.1: a question and options, no recommendation.
    put(legacy, { person: { question: ask.question, options: ask.options }, date: '2099-01-01' })
    // Its own options differ: its recommendation is not one of the group's.
    put(offOptions, { person: { question: 'run CI on pull requests', options: ['Maybe later', 'Never'], recommended: 'Maybe later', why: 'not one the group can take' }, date: '2099-01-01' })
    put(recommends, { person: ask, date: '2099-01-01' })
    // Asked later, with the group's options but another recommendation: the earlier one stands.
    const laterPick = finding({ check_kind: 'build', category: 'missing-ci', repo_key: 'f~s' })
    put(laterPick, { person: { ...ask, recommended: ask.options[1], why: 'a later recommendation' }, date: '2099-01-01' })
    const qs = questions(app)
    expect(qs).toHaveLength(1)
    expect(qs[0]!.findings.map((f) => f.id).sort()).toEqual([legacy, offOptions, recommends, laterPick].sort())
    expect(qs[0]!.options).toEqual(ask.options)
    expect(qs[0]!.recommended).toBe(ask.recommended)
    expect(qs[0]!.why).toBe(ask.why)
  })

  it('no dismisses, with the reason; a deferral without a question is not asked', async () => {
    const { app, finding, put, state, db } = setup()
    const { questions, answer } = await import('./admission/questions.js')
    const a = finding({ check_kind: 'build', category: 'missing-ci' })
    const b = finding()
    put(a, { person: ask, date: '2099-01-01' })
    put(b, { person: {} }, { by: 'rule' })
    expect(questions(app).flatMap((q) => q.findings.map((f) => f.id))).toEqual([a])
    expect(() => answer(app, b, { no: 'not here' }, 'repo', 'me')).toThrow(/not waiting/)
    expect(answer(app, a, { no: 'CI runs elsewhere' }, 'repo', 'me')).toEqual({ taken: [], dismissed: [a] })
    expect(state(a)).toBe('dismissed')
    expect(decisionsOf(db, a)[0]!.rationale).toContain('CI runs elsewhere')
  })
})
