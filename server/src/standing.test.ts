import Database from 'better-sqlite3'
import Fastify from 'fastify'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { alertBlocked } from './activity/index.js'
import { registerApi } from './api/index.js'
import { Checks } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { MIGRATIONS } from './db/migrations.js'
import { afterReady, AUTO_PUSH_MAX_LINES, deliver, getProposal, rejectProposal, retryAutoSubmits, revertPush } from './delivery/index.js'
import { Mirrors } from './repos/mirror.js'
import { getRepo } from './repos/registry.js'
import { Scheduler } from './scheduler/index.js'
import { activeAnswer, applyFailedFixAnswers, BY_STANDING, declineOffer, giveAnswer, OFFER_AFTER, OFFER_AGAIN_AFTER, offers, releaseUntested, requestCi, standingAnswers, untestedAnswer, untestedAsk, withdrawAnswer } from './standing/index.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-standing-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))
const KEY = 'f~r'

/** The origin with three fix branches, built once per kind (git is slow to start) and copied per test. */
const templates = new Map<boolean, { origin: string; base: string; heads: string[] }>()
function template(workflow: boolean) {
  const known = templates.get(workflow)
  if (known) return known
  const work = tmp()
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', '-c', 'core.autocrlf=false', ...args], { cwd: work, encoding: 'utf8' }).trim()
  g('init', '-q', '-b', 'main')
  writeFileSync(join(work, 'README.md'), '# fx\n')
  if (workflow) {
    mkdirSync(join(work, '.github', 'workflows'), { recursive: true })
    writeFileSync(join(work, '.github', 'workflows', 'image.yml'), 'on: { push: { branches: [main] } }\n')
  }
  g('add', '-A')
  g('commit', '-qm', 'base')
  const base = g('rev-parse', 'HEAD')
  const heads = [1, 2, 3].map((i) => {
    g('checkout', '-q', '-B', `fix${i}`, base)
    writeFileSync(join(work, `f${i}.md`), `fix ${i}\n`)
    g('add', '-A')
    g('commit', '-qm', `fix ${i}`)
    return g('rev-parse', 'HEAD')
  })
  g('checkout', '-q', 'main')
  const origin = join(tmp(), 'origin.git')
  execFileSync('git', ['clone', '-q', '--bare', work, origin])
  const t = { origin, base, heads }
  templates.set(workflow, t)
  return t
}

/** A bare-git repo with `fixes` untested proposals, each one commit on main that touches its own file. */
async function setup(o: { fixes?: number; checks?: Record<string, unknown>; schedule?: Record<string, unknown>; visibility?: string; workflow?: boolean } = {}) {
  const t = template(!!o.workflow)
  const heads = t.heads.slice(0, o.fixes ?? 1)
  const origin = join(tmp(), 'origin.git')
  cpSync(t.origin, origin, { recursive: true })
  const data = tmp()
  const db = openDb(join(data, 'db.sqlite'))
  db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
  db.prepare('INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, visibility, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(KEY, 'f', 'default', '', 'r', origin, 'main', o.visibility ?? 'private', 'now')
  const push = { enabled: true, delivery: 'push', auto_submit: true, armed: true }
  const config = { current: configSchema.parse({ schedule: { deliveries_per_hour: 20, ...o.schedule }, checks: { docs: push, bugs: push, build: push, ...o.checks } }) }
  const app = { db, config, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), kick: () => undefined } as unknown as App
  await app.mirrors.fetch(getRepo(db, KEY))
  heads.forEach((head, i) =>
    db
      .prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, head_sha, state, delivery, finding_ids, summary, patch, validation, created_at, updated_at) VALUES (?, ?, 'docs', ?, ?, ?, 'ready', 'push', '[]', ?, 'diff --git a/x b/x\n@@\n+x\n', ?, ?, ?)")
      .run(`p${i + 1}`, KEY, `lamplighter/docs/x${i + 1}`, t.base, head, `Fix ${i + 1}`, JSON.stringify({ ok: true, mechanical: { ran: false } }), `2026-01-0${i + 1}`, `2026-01-0${i + 1}`),
  )
  const p = (id = 'p1') => getProposal(db, id)!
  const item = (id = 'p1') => db.prepare("SELECT * FROM activity WHERE ref_id = ? AND kind = 'proposal-ready' ORDER BY rowid DESC LIMIT 1").get(id) as { body: string; ask: string; state: string; resolution: string; resolved_by: string } | undefined
  const line = () => execFileSync('git', ['--git-dir', origin, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim()
  const api = Fastify()
  registerApi(api, app)
  return { app, db, p, item, line, heads, api, config }
}

/** `n` resolved approval items on the repo, as a person's plain yes to an untested fix that was pushed. */
function approvals(db: App['db'], n: number, at: (i: number) => string, by = 'operator') {
  for (let i = 0; i < n; i++) {
    const id = `${by}-${at(i)}`
    db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, state, delivery, finding_ids, created_at, updated_at) VALUES (?, ?, 'docs', 'b', 'b', 'landed', 'push', '[]', 'x', ?)").run(id, KEY, at(i))
    db.prepare("INSERT INTO activity (id, kind, repo_key, ref_id, title, state, resolution, ask, resolved_by, created_at, resolved_at) VALUES (?, 'proposal-ready', ?, ?, 't', 'resolved', 'delivered', 'untested', ?, 'x', ?)").run(id, KEY, id, by, at(i))
  }
}
const day = (d: number) => new Date(Date.UTC(2020, 0, d)).toISOString()

describe('an untested fix', () => {
  it('asks without an answer, and is pushed by itself with one, marked as such', async () => {
    const asks = await setup()
    await afterReady(asks.app, 'p1')
    expect(asks.p().state).toBe('ready')
    expect(asks.item()).toMatchObject({ ask: 'untested', state: 'open' })
    expect(asks.item()!.body).toContain('neither CI nor tests ran on it')

    const s = await setup()
    const a = giveAnswer(s.app, KEY, 'untested', 'operator')
    await afterReady(s.app, 'p1')
    expect(s.p()).toMatchObject({ state: 'landed', delivered_by: BY_STANDING, standing_id: a.id })
    expect(s.line()).toBe(s.heads[0])
    expect(s.item()).toBeUndefined()
    expect((s.db.prepare("SELECT body FROM activity WHERE kind = 'pushed'").get() as { body: string }).body).toContain('Untested: neither CI nor tests ran on it. Pushed under your standing answer')
    expect(standingAnswers(s.app, KEY)[0]).toMatchObject({ pushed: 1, pushes: [{ id: 'p1', title: 'Fix 1' }] })
  })

  it('an answer covers one repository and one reason only', async () => {
    const { app, db, p } = await setup()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~other','f','default','','other','x','main','now')").run()
    giveAnswer(app, 'f~other', 'untested', 'operator')
    giveAnswer(app, KEY, 'failed-fix', 'operator')
    await afterReady(app, 'p1')
    expect(p().state).toBe('ready')
  })

  it.each([
    ['too many lines', (d: App['db']) => d.prepare('UPDATE proposals SET patch = ?').run(`diff --git a/x b/x\n@@\n${'+x\n'.repeat(AUTO_PUSH_MAX_LINES + 1)}`), 'lines changed'],
    ['too many files', (d: App['db']) => d.prepare('UPDATE proposals SET patch = ?').run('diff --git a/x b/x\n@@\n+x\n'.repeat(16)), 'files changed'],
    ['a red line', (d: App['db']) => d.prepare("UPDATE repos SET line_ci = 'failure'").run(), 'CI is red on main'],
    ['sensitive on a public repository', (d: App['db']) => (d.prepare('UPDATE proposals SET sensitive = 1').run(), d.prepare("UPDATE repos SET visibility = 'public'").run()), 'sensitive'],
    ['a fix to be delivered as a pull request', (d: App['db']) => d.prepare("UPDATE proposals SET delivery = 'pr'").run(), 'delivery is pr, not push'],
    ['a check narrowed to pull requests since', (d: App['db']) => d.prepare('UPDATE repos SET settings_json = ?').run(JSON.stringify({ checks: { docs: { delivery: 'pr' } } })), 'delivery is pr, not push'],
  ])('still asks: %s', async (_name, change, why) => {
    const { app, db, p, item } = await setup()
    giveAnswer(app, KEY, 'untested', 'operator')
    change(db)
    await afterReady(app, 'p1')
    expect(p().state).toBe('ready')
    expect(item()!.body).toContain('your standing answer does not cover it')
    expect(item()!.body).toContain(why)
  })

  it('does not cover a sensitive fix once the forge says the repository went public', async () => {
    let isPrivate = true
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/api/v1/repos/o/r') return res.end(JSON.stringify({ name: 'r', owner: { login: 'o' }, default_branch: 'main', private: isPrivate, clone_url: 'x' }))
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const { app, db, p } = await setup({ visibility: 'private' })
      db.prepare("UPDATE forges SET kind = 'gitea', base_url = ?").run(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
      db.prepare("INSERT INTO credentials (id, forge_id, label, token, is_default, created_at) VALUES ('c','f','bot','t',1,'now')").run()
      db.prepare("UPDATE repos SET owner = 'o'").run()
      db.prepare('UPDATE proposals SET sensitive = 1').run()
      const a = giveAnswer(app, KEY, 'untested', 'operator')
      expect(await untestedAnswer(app, p())).toEqual({ answer: a })
      isPrivate = false
      expect(getRepo(db, KEY).visibility).toBe('private')
      expect(await untestedAnswer(app, p())).toEqual({ held: 'it is sensitive and the repository is public' })
    } finally {
      server.close()
    }
  })

  it('does not turn auto-submit on, nor override the repository’s own file', async () => {
    const off = await setup({ checks: { docs: { enabled: true, delivery: 'push', auto_submit: false } } })
    giveAnswer(off.app, KEY, 'untested', 'operator')
    await afterReady(off.app, 'p1')
    expect(off.item()).toMatchObject({ ask: 'approval', state: 'open' })

    const own = await setup()
    own.db.prepare('UPDATE repos SET repo_config = ?').run(JSON.stringify({ sha: 'x', checks: { docs: { auto_submit: false } } }))
    giveAnswer(own.app, KEY, 'untested', 'operator')
    await afterReady(own.app, 'p1')
    expect(own.p().state).toBe('ready')
  })

  it('a CI that timed out is not "untested": it asks', async () => {
    const { app, db, p, item, config } = await setup()
    config.current.ci.enabled = false
    db.prepare('UPDATE proposals SET ci = ?').run(JSON.stringify({ state: 'timeout', checks: [] }))
    giveAnswer(app, KEY, 'untested', 'operator')
    await afterReady(app, 'p1')
    expect(p().state).toBe('ready')
    expect(item()).toMatchObject({ ask: 'ci-unread' })
  })
})

describe('giving an answer', () => {
  it('"always" on the first approval delivers it, and releases the others waiting there', async () => {
    const { app, db, p, item, api } = await setup({ fixes: 3 })
    for (const id of ['p1', 'p2', 'p3']) await afterReady(app, id)
    db.prepare("UPDATE proposals SET patch = ? WHERE id = 'p3'").run(`diff --git a/x b/x\n@@\n${'+x\n'.repeat(400)}`)
    expect(await untestedAsk(app, p())).toMatchObject({ always: true, waiting: 1, given: false, has_ci: false })

    const res = await api.inject({ method: 'POST', url: '/api/v1/proposals/p1/approve', payload: { always: true } })
    expect(res.json()).toMatchObject({ state: 'landed', released: 1 })
    expect(p()).toMatchObject({ delivered_by: 'operator', standing_id: null })
    expect(activeAnswer(db, KEY, 'untested')).toMatchObject({ given_by: 'operator', proposal_id: 'p1' })
    expect(item('p2')).toMatchObject({ state: 'resolved', resolution: 'released', resolved_by: BY_STANDING })
    expect(item('p3')).toMatchObject({ state: 'open' })
    // The tick delivers it: the line moved, so it is replayed, and still goes out.
    await retryAutoSubmits(app)
    expect(p('p2')).toMatchObject({ state: 'landed', delivered_by: BY_STANDING })
    expect(p('p3').state).toBe('ready')
  })

  it('a plain approve (no body) gives nothing, and keeps who approved', async () => {
    const { app, db, item, api } = await setup()
    await afterReady(app, 'p1')
    expect((await api.inject({ method: 'POST', url: '/api/v1/proposals/p1/approve' })).json()).toMatchObject({ state: 'landed' })
    expect(activeAnswer(db, KEY, 'untested')).toBeUndefined()
    expect(item()).toMatchObject({ resolution: 'delivered', resolved_by: 'operator' })
  })

  it('is not offered, and refused, on a sensitive fix of a public repository', async () => {
    const { app, db, p, api } = await setup({ visibility: 'public' })
    db.prepare('UPDATE proposals SET sensitive = 1').run()
    await afterReady(app, 'p1')
    expect((await untestedAsk(app, p()))!.always).toBe(false)
    expect((await api.inject({ method: 'POST', url: '/api/v1/proposals/p1/approve', payload: { always: true } })).statusCode).toBe(409)
    expect(p().state).toBe('ready')
  })

  it('is a person’s: the MCP may not give one, but may withdraw it', async () => {
    const { app, db } = await setup()
    expect(() => giveAnswer(app, KEY, 'untested', 'mcp')).toThrow(/person/)
    expect(() => declineOffer(app, KEY, 'untested', 'mcp')).toThrow(/person/)
    const a = giveAnswer(app, KEY, 'untested', 'chat')
    withdrawAnswer(app, a.id, 'mcp')
    expect(activeAnswer(db, KEY, 'untested')).toBeUndefined()
  })
})

describe('pausing and taking back', () => {
  it('a red line pauses it, and it resumes by itself once the line is green', async () => {
    const { app, db, p, item } = await setup()
    giveAnswer(app, KEY, 'untested', 'operator')
    db.prepare("UPDATE repos SET line_ci = 'failure'").run()
    await afterReady(app, 'p1')
    expect(standingAnswers(app)[0]!.paused).toMatch(/CI is red on main/)
    expect(await releaseUntested(app)).toBe(0)
    db.prepare("UPDATE repos SET line_ci = 'success'").run()
    expect(await releaseUntested(app)).toBe(1)
    expect(item()).toMatchObject({ state: 'resolved', resolution: 'released' })
    await retryAutoSubmits(app)
    expect(p().state).toBe('landed')
  })

  it('withdrawn while a fix waits on the hourly cap: the fix asks again', async () => {
    const { app, p, item } = await setup({ schedule: { deliveries_per_hour: 1 } })
    app.db.prepare("INSERT INTO events (at, level, code, message) VALUES (?, 'info', 'DELIVERED', 'x')").run(new Date().toISOString())
    const a = giveAnswer(app, KEY, 'untested', 'operator')
    await afterReady(app, 'p1')
    expect(p()).toMatchObject({ state: 'ready', auto_waiting: 1 })
    expect(item()).toBeUndefined()
    withdrawAnswer(app, a.id, 'operator')
    app.db.prepare("DELETE FROM events WHERE code = 'DELIVERED'").run()
    await retryAutoSubmits(app)
    expect(p()).toMatchObject({ state: 'ready', auto_waiting: 0 })
    expect(item()).toMatchObject({ state: 'open', ask: 'untested' })
  })

  it('a revert withdraws it and says so; reverting a fix approved by hand does not', async () => {
    const s = await setup({ fixes: 2 })
    await deliver(s.app, 'p1', 'operator')
    giveAnswer(s.app, KEY, 'untested', 'operator')
    await afterReady(s.app, 'p2')
    expect(s.p('p2').state).toBe('landed')
    await revertPush(s.app, 'p1', 'operator')
    expect(activeAnswer(s.db, KEY, 'untested')).toBeDefined()
    await revertPush(s.app, 'p2', 'operator')
    expect(activeAnswer(s.db, KEY, 'untested')).toBeUndefined()
    expect(s.db.prepare("SELECT title FROM activity WHERE kind = 'report' AND state = 'open'").get()).toMatchObject({ title: expect.stringContaining('Standing answer withdrawn') })
  })
})

describe('the offer', () => {
  it(`comes after ${OFFER_AFTER} approvals in a row by a person, and starts over at a rejection`, async () => {
    const { app, db } = await setup()
    approvals(db, OFFER_AFTER - 1, (i) => day(i + 1))
    approvals(db, 9, (i) => day(i + 1), 'auto')
    approvals(db, 9, (i) => day(i + 1), BY_STANDING)
    expect(offers(app)).toEqual([])
    approvals(db, 1, () => day(10))
    expect(offers(app)).toMatchObject([{ repo: KEY, reason: 'untested', count: OFFER_AFTER }])
    await afterReady(app, 'p1')
    await rejectProposal(app, 'p1', 'no', 'operator')
    expect(offers(app)).toEqual([])
  })

  it(`after a no, comes back only after ${OFFER_AGAIN_AFTER} more; a yes ends it`, async () => {
    const { app, db, api } = await setup()
    approvals(db, OFFER_AFTER, (i) => day(i + 1))
    const reply = (answer: string) => api.inject({ method: 'POST', url: `/api/v1/repos/${encodeURIComponent(KEY)}/standing`, payload: { reason: 'untested', answer } })
    await reply('no')
    expect(offers(app)).toEqual([])
    const later = (i: number) => new Date(Date.now() + (i + 1) * 60_000).toISOString()
    approvals(db, OFFER_AGAIN_AFTER - 1, later)
    expect(offers(app)).toEqual([])
    approvals(db, 1, () => later(OFFER_AGAIN_AFTER))
    expect(offers(app)).toHaveLength(1)
    expect((await reply('yes')).json()).toMatchObject({ given: true })
    expect(offers(app)).toEqual([])
    expect(activeAnswer(db, KEY, 'untested')).toBeDefined()
  })

  it('does not count a fix delivered as a branch, which the answer would not cover', async () => {
    const { app, db, p, item } = await setup({ checks: { docs: { enabled: true, delivery: 'pr', auto_submit: true, armed: true } } })
    db.prepare("UPDATE proposals SET delivery = 'branch'").run()
    approvals(db, OFFER_AFTER - 1, (i) => day(i + 1))
    await afterReady(app, 'p1')
    expect(item()).toMatchObject({ ask: 'untested', state: 'open' })
    expect(await untestedAsk(app, p())).toBeNull()
    await deliver(app, 'p1', 'operator')
    expect(p().state).toBe('submitted')
    expect(item()).toMatchObject({ resolution: 'delivered', resolved_by: 'operator' })
    expect(offers(app)).toEqual([])
  })
})

describe('a failed fix', () => {
  async function failed(state = 'failed', armed = true) {
    const s = await setup({ checks: { bugs: { enabled: true, delivery: 'push', auto_submit: true, armed } } })
    s.db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, state, delivery, finding_ids, created_at, updated_at) VALUES ('px', ?, 'bugs', 'b', 'b', ?, 'push', '[\"f1\"]', 'now', 'now')").run(KEY, state)
    s.db.prepare("INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, state, input_hash, blocked_input, failed_by, first_round, last_round, created_at, updated_at) VALUES ('f1', ?, 'bugs', 'fp', 'c', 'a.ts', 't', 'admitted', 'h', 'h', 'px', '', '', 'now', 'now')").run(KEY)
    alertBlocked(s.db, KEY, 'bugs', 'why')
    const f = () => s.db.prepare("SELECT blocked_input, auto_retried FROM findings WHERE id = 'f1'").get()
    const alert = () => s.db.prepare("SELECT state, resolution, resolved_by FROM activity WHERE ref_id = 'blocked.bugs' ORDER BY rowid DESC LIMIT 1").get()
    /** The retry failed too. */
    const again = () => { s.db.prepare("UPDATE findings SET blocked_input = input_hash WHERE id = 'f1'").run(); alertBlocked(s.db, KEY, 'bugs', 'why') }
    return { ...s, f, alert, again }
  }

  it('is retried once, then marked seen; new code earns a new retry', async () => {
    const { app, db, f, alert, again } = await failed()
    applyFailedFixAnswers(app)
    expect(alert()).toMatchObject({ state: 'open' })
    giveAnswer(app, KEY, 'failed-fix', 'operator')
    applyFailedFixAnswers(app)
    expect(f()).toEqual({ blocked_input: null, auto_retried: 'h' })
    expect(alert()).toEqual({ state: 'resolved', resolution: 'retried', resolved_by: BY_STANDING })
    again()
    applyFailedFixAnswers(app)
    expect(f()).toEqual({ blocked_input: 'h', auto_retried: 'h' })
    expect(alert()).toEqual({ state: 'resolved', resolution: 'seen', resolved_by: BY_STANDING })
    db.prepare("UPDATE findings SET input_hash = 'h2' WHERE id = 'f1'").run()
    again()
    applyFailedFixAnswers(app)
    expect(f()).toEqual({ blocked_input: null, auto_retried: 'h2' })
  })

  it('is retried by the scheduler tick, which also delivers the untested fixes an answer covers', async () => {
    const { app, db, p, item, f } = await failed()
    // Just failed: the sweep leaves the check alone for a while, so this tick starts no session.
    db.prepare("UPDATE proposals SET updated_at = ? WHERE id = 'px'").run(new Date().toISOString())
    await afterReady(app, 'p1')
    expect(item()).toMatchObject({ ask: 'untested', state: 'open' })
    giveAnswer(app, KEY, 'untested', 'operator')
    giveAnswer(app, KEY, 'failed-fix', 'operator')
    await new Scheduler(app).tick()
    expect(f()).toEqual({ blocked_input: null, auto_retried: 'h' })
    expect(p()).toMatchObject({ state: 'landed', delivered_by: BY_STANDING })
    expect(item()).toMatchObject({ state: 'resolved', resolution: 'released' })
  })

  it.each([['a person rejected it', 'rejected', true], ['the check is not armed', 'failed', false]])('stays with the person when %s', async (_n, state, armed) => {
    const { app, f, alert } = await failed(state, armed)
    giveAnswer(app, KEY, 'failed-fix', 'operator')
    applyFailedFixAnswers(app)
    expect(f()).toMatchObject({ blocked_input: 'h' })
    expect(alert()).toMatchObject({ state: 'open' })
  })

  it('"always retry once here" counts that retry as the one', async () => {
    const { app, db, f, alert, again, api } = await failed()
    await api.inject({ method: 'POST', url: `/api/v1/repos/${encodeURIComponent(KEY)}/checks/bugs/retry`, payload: { always: true } })
    expect(activeAnswer(db, KEY, 'failed-fix')).toBeDefined()
    expect(f()).toEqual({ blocked_input: null, auto_retried: 'h' })
    again()
    applyFailedFixAnswers(app)
    expect(alert()).toMatchObject({ resolution: 'seen' })
  })
})

describe('asking for CI', () => {
  it('tells CI that does not reach the branches from none, and makes it a build finding once', async () => {
    const { app, db, p } = await setup({ workflow: true })
    await afterReady(app, 'p1')
    expect((await untestedAsk(app, p()))!.has_ci).toBe(true)
    const { finding } = await requestCi(app, KEY, 'operator')
    const f = db.prepare('SELECT * FROM findings WHERE id = ?').get(finding) as { state: string; title: string; body: string }
    expect(f).toMatchObject({ state: 'admitted', check_kind: 'build', category: 'missing-ci', title: "CI does not run on Lamplighter's branches" })
    // A fix delivered as a push never opens a pull request, so that trigger alone would not test it.
    expect(f.body).toContain('lamplighter/**')
    expect(await requestCi(app, KEY, 'operator')).toEqual({ finding, result: 'already asked for' })
  })

  it.each(['fixed', 'gone'])('asked again once the finding is %s, it is admitted again and free for a new fix', async (state) => {
    const { app, db } = await setup()
    const { finding } = await requestCi(app, KEY, 'operator')
    db.prepare("UPDATE findings SET state = ?, proposal_id = 'p1', blocked_input = input_hash WHERE id = ?").run(state, finding)
    expect(await requestCi(app, KEY, 'operator')).toEqual({ finding, result: 'a fix is on its way when the build check is armed' })
    expect(db.prepare('SELECT state, proposal_id, blocked_input FROM findings WHERE id = ?').get(finding)).toEqual({ state: 'admitted', proposal_id: null, blocked_input: null })
  })
})

describe('0.25.0 migration', () => {
  it('reads who approved, and why it asked, back from the log and the item text', () => {
    const at = MIGRATIONS.findIndex((m) => m.includes('CREATE TABLE standing_answers'))
    const db = new Database(':memory:')
    for (const sql of MIGRATIONS.slice(0, at)) db.exec(sql)
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','x','main','now')").run()
    for (const [id, by] of [['p1', 'operator'], ['p2', 'auto']]) {
      db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, state, delivery, finding_ids, created_at, updated_at) VALUES (?, 'f~r', 'docs', 'b', 'b', 'landed', 'push', '[]', 'now', 'now')").run(id)
      db.prepare("INSERT INTO events (at, level, code, message, detail) VALUES ('now', 'info', 'DELIVERED', ?, ?)").run(`docs delivered as push by ${by}`, JSON.stringify({ proposal: id }))
      db.prepare("INSERT INTO activity (id, kind, repo_key, ref_id, title, body, state, resolution, created_at) VALUES (?, 'proposal-ready', 'f~r', ?, 't', ?, 'resolved', 'delivered', 'now')").run(`a_${id}`, id, id === 'p1' ? 'docs (not auto-submitted: neither CI nor tests ran on it)' : 'docs')
    }
    db.exec(MIGRATIONS[at]!)
    expect(db.prepare('SELECT ref_id, ask, resolved_by FROM activity ORDER BY ref_id').all()).toEqual([
      { ref_id: 'p1', ask: 'untested', resolved_by: 'operator' },
      { ref_id: 'p2', ask: null, resolved_by: 'auto' },
    ])
  })
})
