import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { Checks } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { Mirrors } from './repos/mirror.js'
import type { RepoRow } from './repos/registry.js'
import { changedLines, failureKind, patchFiles, qualityReport } from './quality/index.js'
import { lampMetrics } from './quality/lamps.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-quality-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()
const HOUR = 3600_000
const DAY = 24 * HOUR

/** A fix's patch that replaced a file's first line with `fixed line in <file>`. */
const patch = (file: string) => `diff --git a/${file} b/${file}\nindex 1..2 100644\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old line\n+fixed line in ${file}\n`

async function setup() {
  const origin = tmp()
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: origin, encoding: 'utf8' }).trim()
  g('init', '-q', '-b', 'main')
  // The line as the fixes left it: each file holds the line its fix wrote.
  for (const f of ['README.md', 'a.ts', 'b.ts']) writeFileSync(join(origin, f), `fixed line in ${f}\nversion 1\n`)
  g('add', '-A')
  // The base predates every fix the tests land (2 h ago), so it is never a follow-up.
  const before = iso(3 * HOUR)
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', 'commit', '-qm', 'base'], { cwd: origin, env: { ...process.env, GIT_AUTHOR_DATE: before, GIT_COMMITTER_DATE: before } })

  const data = tmp()
  const db = openDb(join(data, 'db.sqlite'))
  db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
  db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r',?,'main','now')").run(origin)
  const config = configSchema.parse({ public_url: 'http://unused' })
  const app = { db, config: { current: config }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data) } as unknown as App
  const repo = () => db.prepare("SELECT * FROM repos WHERE key = 'f~r'").get() as RepoRow

  let n = 0
  const finding = (check: string, state: string, createdAgo = HOUR) => {
    const id = `f${++n}`
    db.prepare(
      `INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, state, input_hash, first_round, last_round, created_at, updated_at)
       VALUES (?, 'f~r', ?, ?, 'c', 'a', 't', '', 'minor', ?, 'h', 'r0', 'r0', ?, ?)`,
    ).run(id, check, `fp${n}`, state, iso(createdAgo), iso(createdAgo))
    return id
  }
  const decide = (fid: string, decision: string, by: string) =>
    db.prepare("INSERT INTO decisions (id, finding_id, decision, by, actor, rationale, input_hash, check_revision, at) VALUES (?, ?, ?, ?, 'x', 'r', 'h', 1, ?)").run(`d${++n}`, fid, decision, by, iso(HOUR))
  const proposal = (id: string, check: string, state: string, o: { error?: string; repairs?: number; patch?: string; updatedAgo?: number; createdAgo?: number; summary?: string; sensitive?: number } = {}) =>
    db.prepare(
      `INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, state, delivery, sensitive, finding_ids, summary, patch, error, repairs, created_at, updated_at)
       VALUES (?, 'f~r', ?, 'lamplighter/x', 'b', ?, 'push', ?, '[]', ?, ?, ?, ?, ?, ?)`,
    ).run(id, check, state, o.sensitive ?? 0, o.summary ?? `${id} title\n\nbody`, o.patch ?? null, o.error ?? null, o.repairs ?? 0, iso(o.createdAgo ?? 2 * HOUR), iso(o.updatedAgo ?? HOUR))
  const round = (id: string, check: string, kind: string, tokensIn: number, o: { proposal?: string; status?: string } = {}) => {
    db.prepare(
      `INSERT INTO rounds (id, repo_key, check_kind, check_revision, kind, scope, head_sha, proposal_id, trigger, status, started_at)
       VALUES (?, 'f~r', ?, 1, ?, 'full', 'h', ?, 't', ?, ?)`,
    ).run(id, check, kind, o.proposal ?? null, o.status ?? 'done', iso(HOUR))
    db.prepare('INSERT INTO usage (at, round_id, agent, tokens_in, tokens_out) VALUES (?, ?, 1, ?, 0)').run(iso(HOUR), id, tokensIn)
  }
  return { app, g, origin, repo, finding, decide, proposal, round }
}

describe('the quality report', () => {
  it('counts what findings and fixes became, a person’s judgements, follow-ups and tokens, per check', async () => {
    const s = await setup()
    // bugs: three findings, one dismissed by a person; one taken back by a person after admission set it aside.
    const f1 = s.finding('bugs', 'dismissed')
    const f2 = s.finding('bugs', 'fixed')
    const f3 = s.finding('bugs', 'admitted')
    s.decide(f1, 'dismiss', 'user')
    s.decide(f3, 'defer', 'arbiter')
    s.decide(f3, 'take', 'user')
    // A take of a finding admission had not judged is not admission being too cautious.
    s.decide(f2, 'take', 'user')
    s.decide(s.finding('bugs', 'deferred'), 'defer', 'arbiter') // the arbiter's own: not a person's
    s.finding('bugs', 'open', 40 * DAY) // outside the window

    // bugs proposals: landed first pass (later touched by a person), landed after a repair
    // (touched only by Lamplighter), rejected, reverted, and every kind of failure.
    s.proposal('p1', 'bugs', 'landed', { patch: patch('a.ts'), updatedAgo: 2 * HOUR })
    s.proposal('p2', 'bugs', 'landed', { patch: patch('b.ts'), updatedAgo: 2 * HOUR, repairs: 1 })
    s.proposal('p3', 'bugs', 'rejected')
    s.proposal('p4', 'bugs', 'reverted')
    s.proposal('p5', 'bugs', 'failed', { error: 'interrupted by a restart' })
    s.proposal('p6', 'bugs', 'failed', { error: 'claude exited with code 1' })
    s.proposal('p7', 'bugs', 'failed', { error: 'validation: still wrong', repairs: 1 })
    s.proposal('p8', 'bugs', 'failed', { error: 'CI failed on abc: test' })
    s.proposal('p9', 'bugs', 'failed', { error: 'the session made no change' })
    s.proposal('p10', 'bugs', 'ci')
    s.proposal('p11', 'bugs', 'stale')
    s.proposal('old', 'bugs', 'landed', { createdAgo: 40 * DAY, updatedAgo: 40 * DAY })
    s.round('r6', 'bugs', 'author', 10, { proposal: 'p6', status: 'blocked' })
    s.round('ra', 'bugs', 'author', 3000, { proposal: 'p1' })
    s.round('rc', 'bugs', 'confirm', 1000, { proposal: 'p1' })
    s.round('rr', 'bugs', 'round', 500)
    s.round('rx', '*', 'arbitrate', 70)

    // On the line after the fixes landed: a person rewrites a.ts's fixed line; Lamplighter's own
    // commit rewrites b.ts's.
    writeFileSync(join(s.origin, 'a.ts'), 'a person rewrote it\nversion 1\n')
    s.g('commit', '-qam', 'tidy what the fix left')
    writeFileSync(join(s.origin, 'b.ts'), 'the bot rewrote it\nversion 1\n')
    s.g('commit', '-qam', 'another fix\n\nLamplighter-Round: r_z\nLamplighter-Check: bugs')
    await s.app.mirrors.fetch(s.repo())

    const r = await qualityReport(s.app, { days: 30 })
    const bugs = r.checks.find((c) => c.check === 'bugs')!
    expect(bugs.findings).toMatchObject({ raised: 4, dismissed: 1, fixed: 1, admitted: 1, not_now: 1 })
    expect(bugs.person).toEqual({ dismissed: 1, taken: 1 })
    expect(bugs.set_aside).toBe(2)
    expect(bugs.lean_warning).toBe(false)
    // The deferral without an until predates 0.20.0: it waits on nothing the sweep checks.
    expect(bugs.waiting).toEqual({ none: { n: 1, median_days: 0 } })
    expect(bugs.met_not_judged).toBe(0)
    expect(bugs.proposals).toEqual({
      total: 11, landed: 2, in_flight: 1, rejected: 1, reverted: 1, stale: 1,
      failed: { infra: 2, validation: 1, ci: 1, author: 1 },
    })
    expect(bugs.first_pass).toBe(1)
    expect(bugs.repaired).toEqual({ total: 2, landed: 1 })
    expect(bugs.followed_up).toEqual({ checked: 2, touched: 1 })
    expect(bugs.tokens).toEqual({ review: 500, fix: 4010, per_landed: 2005 })
    expect(r.admission_tokens).toBe(70)
    expect(r.follow_ups).toEqual([
      expect.objectContaining({ proposal: 'p1', check: 'bugs', title: 'p1 title', commits: [expect.objectContaining({ subject: 'tidy what the fix left' })] }),
    ])
    // Checks with nothing in the window are left out.
    expect(r.checks.map((c) => c.check)).toEqual(['bugs'])
  })

  it('a capacity deferral made while the repo had room is not met until its backlog moves', async () => {
    const s = await setup()
    // The arbiter deferred it until the repo has room, while it already had room.
    const f = s.finding('bugs', 'deferred')
    s.app.db
      .prepare("INSERT INTO decisions (id, finding_id, decision, by, actor, rationale, input_hash, check_revision, until, at) VALUES ('dc', ?, 'defer', 'arbiter', 'x', 'r', 'h', 1, ?, ?)")
      .run(f, JSON.stringify({ capacity: true }), iso(HOUR))
    const met = async () => (await qualityReport(s.app, { days: 30 })).checks.find((c) => c.check === 'bugs')!.met_not_judged
    // The sweep leaves it alone: the backlog has not moved since the decision.
    expect(await met()).toBe(0)
    // Once a finding of the repo settles after the decision, and the repo has room, it is due.
    s.finding('bugs', 'fixed', 1000)
    expect(await met()).toBe(1)
  })

  it('counts dismissals over the findings raised in the window, as the page shows them as a share of those', async () => {
    const s = await setup()
    s.finding('bugs', 'open')
    // A backlog raised last month, dismissed by a person in the window.
    for (let i = 0; i < 3; i++) s.decide(s.finding('bugs', 'dismissed', 40 * DAY), 'dismiss', 'user')
    const r = await qualityReport(s.app, { days: 30 })
    const bugs = r.checks.find((c) => c.check === 'bugs')!
    expect(bugs.findings.raised).toBe(1)
    expect(bugs.person.dismissed).toBe(0)
  })

  it('narrows to one repo, and a sensitive fix keeps its neutral title', async () => {
    const s = await setup()
    s.proposal('p1', 'security', 'landed', { patch: patch('a.ts'), updatedAgo: 2 * HOUR, sensitive: 1, summary: 'Close the symlink escape' })
    writeFileSync(join(s.origin, 'a.ts'), 'a person rewrote it\nversion 1\n')
    s.g('commit', '-qam', 'follow-up')
    await s.app.mirrors.fetch(s.repo())
    const r = await qualityReport(s.app, { repo: 'f~r', days: 7 })
    expect(r.repo).toBe('f~r')
    expect(r.follow_ups[0]!.title).toBe('security: maintenance')
    expect((await qualityReport(s.app, { repo: 'other~x' })).checks).toEqual([])
  })

  it('a commit that edits another line of the fix\'s file is not a follow-up', async () => {
    const s = await setup()
    s.proposal('p1', 'docs', 'landed', { patch: patch('README.md'), updatedAgo: 2 * HOUR })
    writeFileSync(join(s.origin, 'README.md'), 'fixed line in README.md\nversion 2\n')
    s.g('commit', '-qam', 'release: 2')
    await s.app.mirrors.fetch(s.repo())
    const r = await qualityReport(s.app)
    expect(r.checks.find((c) => c.check === 'docs')!.followed_up).toEqual({ checked: 1, touched: 0 })
    expect(r.follow_ups).toEqual([])
  })

  it('only a commit between the fix landing and 7 days later is a follow-up', async () => {
    const s = await setup()
    // A person's commit, dated (msAgo < 0 is in the future), on the line in date order.
    const commitAt = (msAgo: number, file: string, msg: string) => {
      writeFileSync(join(s.origin, file), `a person rewrote it\nversion 1\n`)
      const when = iso(msAgo)
      execFileSync('git', ['-c', 'user.name=P', '-c', 'user.email=p@x', 'commit', '-qam', msg], { cwd: s.origin, env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } })
    }
    // before: b.ts's fixed line is rewritten 30 min before its fix lands.
    s.proposal('p1', 'before', 'landed', { patch: patch('b.ts'), createdAgo: 2 * HOUR, updatedAgo: HOUR })
    // inside: README.md's fixed line is rewritten 6 days after its fix lands.
    s.proposal('p2', 'inside', 'landed', { patch: patch('README.md'), updatedAgo: 2 * HOUR })
    // after: a.ts's fixed line is rewritten 8 days after its fix lands.
    s.proposal('p3', 'after', 'landed', { patch: patch('a.ts'), updatedAgo: 2 * HOUR })
    commitAt(HOUR + HOUR / 2, 'b.ts', 'early edit')
    commitAt(-6 * DAY, 'README.md', 'rework within the week')
    commitAt(-8 * DAY, 'a.ts', 'rework weeks later')
    await s.app.mirrors.fetch(s.repo())

    const r = await qualityReport(s.app, { days: 30, at: new Date(Date.now() + 10 * DAY) })
    const followed = (check: string) => r.checks.find((c) => c.check === check)!.followed_up
    expect(followed('before')).toEqual({ checked: 1, touched: 0 })
    expect(followed('inside')).toEqual({ checked: 1, touched: 1 })
    expect(followed('after')).toEqual({ checked: 1, touched: 0 })
    expect(r.follow_ups).toEqual([
      expect.objectContaining({ proposal: 'p2', commits: [expect.objectContaining({ subject: 'rework within the week' })] }),
    ])
  })

  it('a landed fix with no mirror is unknown, not untouched', async () => {
    const s = await setup()
    s.proposal('p1', 'docs', 'landed', { patch: patch('README.md') })
    const r = await qualityReport(s.app)
    expect(r.checks.find((c) => c.check === 'docs')!.followed_up).toEqual({ checked: 0, touched: 0 })
  })

  it('a landed fix whose git check fails for another reason is counted as an error, not untouched', async () => {
    const s = await setup()
    s.proposal('p1', 'docs', 'landed', { patch: patch('README.md') })
    // A mirror directory that exists but is not a repository: git fails, and not for a missing ref.
    const dir = s.app.mirrors.gitDir(s.repo())
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'HEAD'), 'garbage')
    const r = await qualityReport(s.app)
    expect(r.checks.find((c) => c.check === 'docs')!.followed_up).toEqual({ checked: 0, touched: 0 })
    expect(r.follow_up_errors).toBe(1)
    expect(r.follow_up_unchecked).toBe(0)
  })

  it('reads why a fix failed and which files a patch touched', () => {
    expect(failureKind({ error: 'validation could not run: claude exited' }, false)).toBe('infra')
    expect(failureKind({ error: 'anything' }, true)).toBe('infra')
    expect(failureKind({ error: null }, false)).toBe('author')
    expect(patchFiles(`${patch('a.ts')}diff --git a/old.ts b/new.ts\nsimilarity index 90%\n`)).toEqual(['a.ts', 'old.ts', 'new.ts'])
    // Header lines and lines with no letter or digit are not tracked.
    expect([...changedLines(`${patch('a.ts')}+}\n+  \n`, '+')]).toEqual(['fixed line in a.ts'])
    expect([...changedLines(patch('a.ts'), '-')]).toEqual(['old line'])
  })
})

describe('lamp metrics (§11.4)', () => {
  it('counts flips, time in green and time to green from the lamp changes kept', () => {
    const db = openDb(join(tmp(), 'db.sqlite'))
    const at = new Date('2026-12-15T00:00:00.000Z')
    const t = (day: number, hour = 0) => new Date(Date.UTC(2026, 11, day, hour)).toISOString()
    const state = db.prepare('INSERT INTO lamp_state (repo_key, check_kind, lamp, since, first_seen) VALUES (?, ?, ?, ?, ?)')
    const change = db.prepare('INSERT INTO lamp_transitions (repo_key, check_kind, lamp_from, lamp_to, at) VALUES (?, ?, ?, ?, ?)')
    // docs on a: green before the window, then twice yellow for 12 h, green at the end.
    state.run('a', 'docs', 'lit', t(10, 12), t(1))
    change.run('a', 'docs', 'lit', 'dim', t(9))
    change.run('a', 'docs', 'dim', 'lit', t(9, 12))
    change.run('a', 'docs', 'lit', 'dim', t(10))
    change.run('a', 'docs', 'dim', 'lit', t(10, 12))
    // deps on a: dim from before the window to its end, never green in it.
    state.run('a', 'deps', 'dim', t(1), t(1))
    change.run('a', 'deps', 'lit', 'dim', t(1))
    // refactor on a: first seen inside the window, never changed: green the whole time seen.
    state.run('a', 'refactor', 'lit', t(12), t(12))
    // A lamp first seen after the report's end is not counted.
    state.run('a', 'cve', 'dim', t(20), t(20))

    const { checks, fleet } = lampMetrics(db, { since: t(8), at, repo: null })
    // Window: 7 days. docs: 2 flips; dim 24 h out of 168 h; two spells of 12 h.
    expect(checks.get('docs')).toEqual({ flips: 2, flips_per_week: 2, time_in_green: Math.round((144 / 168) * 1000) / 1000, time_to_green_hours: 12 })
    expect(checks.get('deps')).toEqual({ flips: 0, flips_per_week: 0, time_in_green: 0, time_to_green_hours: null })
    expect(checks.get('refactor')).toMatchObject({ time_in_green: 1 })
    expect(checks.has('cve')).toBe(false)
    // Fleet: lit 144 (docs) + 72 (refactor) of 168 + 168 + 72 observed.
    expect(fleet).toEqual({ flips: 2, flips_per_week: 2, time_in_green: Math.round((216 / 408) * 1000) / 1000, time_to_green_hours: 12 })
    // A dim spell begun before the window counts its whole length once it ends lit inside it.
    change.run('a', 'deps', 'dim', 'lit', t(14))
    expect(lampMetrics(db, { since: t(8), at, repo: null }).checks.get('deps')!.time_to_green_hours).toBe(13 * 24)
    // Narrowed to another repo: nothing.
    expect(lampMetrics(db, { since: t(8), at, repo: 'b' }).fleet).toEqual({ flips: 0, flips_per_week: 0, time_in_green: null, time_to_green_hours: null })
  })

  it('does not start a spell on a move between dim and out', () => {
    const db = openDb(join(tmp(), 'db.sqlite'))
    const at = new Date('2026-12-15T00:00:00.000Z')
    const t = (day: number, hour = 0) => new Date(Date.UTC(2026, 11, day, hour)).toISOString()
    const state = db.prepare('INSERT INTO lamp_state (repo_key, check_kind, lamp, since, first_seen) VALUES (?, ?, ?, ?, ?)')
    const change = db.prepare('INSERT INTO lamp_transitions (repo_key, check_kind, lamp_from, lamp_to, at) VALUES (?, ?, ?, ?, ?)')
    // First seen dim: when its spell began is unknown, so it never counts, failed round or not.
    state.run('a', 'docs', 'lit', t(12), t(9))
    change.run('a', 'docs', 'dim', 'out', t(10))
    change.run('a', 'docs', 'out', 'dim', t(11))
    change.run('a', 'docs', 'dim', 'lit', t(12))
    expect(lampMetrics(db, { since: t(8), at, repo: null }).checks.get('docs')!.time_to_green_hours).toBeNull()
  })
})
