import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { Checks } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { getProposal } from './delivery/index.js'
import { Mirrors } from './repos/mirror.js'
import type { RepoRow } from './repos/registry.js'
import { enqueueRound, Scheduler } from './scheduler/index.js'
import { maybePropose, repairSubject, runAuthor, unfixedOnly, validate } from './sessions/engine.js'
import { SessionRegistry } from './sessions/session.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-repair-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))

type Msg = { role: string; content?: string | null }
const call = (name: string, args: unknown) => ({
  choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
})

/**
 * A scripted model. The validator rejects the first change with one objection and accepts the
 * next; the repair turn rewrites README.md. `rejectAlways` makes the validator reject every time,
 * `existingId` makes its objection about that finding, and `ciRepairIdle` makes the repair turn
 * after a CI failure change nothing.
 */
function fakeModel(category: string, opts: { rejectAlways?: boolean; existingId?: string; ciRepairIdle?: boolean } = {}) {
  let reviews = 0
  const seen: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const messages = (JSON.parse(body) as { messages: Msg[] }).messages
      const text = messages.map((m) => m.content ?? '').join('\n')
      const answered = messages.some((m) => m.role === 'tool')
      res.setHeader('content-type', 'application/json')
      if (/Your change failed the repository's CI/.test(text)) {
        if (!answered) seen.push(/setItem of undefined/.test(text) ? 'ci-repair with log' : 'ci-repair')
        res.end(JSON.stringify(answered || opts.ciRepairIdle ? call('finish', { summary: 'Made the test independent of localStorage.' }) : call('write_file', { path: 'README.md', content: '# fx\n\nWorks on CI.\n' })))
      } else if (/Your change was reviewed and rejected/.test(text)) {
        if (!answered) seen.push('repair')
        res.end(JSON.stringify(answered ? call('finish', { summary: 'Removed the wrong sentence.' }) : call('write_file', { path: 'README.md', content: '# fx\n\nAccurate now.\n' })))
      } else if (/validator/.test(text)) {
        if (!answered) {
          reviews++
          seen.push('review')
          if (reviews === 1 || opts.rejectAlways) {
            res.end(JSON.stringify(call('record_finding', { category, anchor: 'README.md', title: 'README now claims something untrue', body: 'The new sentence is wrong.', severity: 'minor', existing_id: opts.existingId })))
            return
          }
        }
        res.end(JSON.stringify(call('finish', { summary: reviews === 1 || opts.rejectAlways ? 'One problem.' : 'The change is correct.' })))
      } else {
        res.end(JSON.stringify(call('finish', { summary: 'nothing' })))
      }
    })
  })
  return { server, seen }
}

async function setup(model: ReturnType<typeof fakeModel>, repairTurns = 1) {
  await new Promise<void>((r) => model.server.listen(0, '127.0.0.1', r))
  const port = (model.server.address() as { port: number }).port
  const origin = tmp()
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: origin, encoding: 'utf8' }).trim()
  g('init', '-q', '-b', 'main')
  writeFileSync(join(origin, 'README.md'), '# fx\n')
  g('add', '-A')
  g('commit', '-qm', 'base')
  const base = g('rev-parse', 'HEAD')
  writeFileSync(join(origin, 'README.md'), '# fx\n\nAn untrue sentence.\n')
  g('commit', '-qam', 'docs: fix')
  const head = g('rev-parse', 'HEAD')
  g('reset', '-q', '--hard', base)
  g('branch', '-q', 'keep', head)

  const data = tmp()
  const db = openDb(join(data, 'db.sqlite'))
  db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
  db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r',?,'main','now')").run(origin)
  const config = configSchema.parse({
    public_url: 'http://unused',
    inference: { driver: 'openai', url: `http://127.0.0.1:${port}/v1`, model: 'm', timeout_s: 60 },
    schedule: { repair_turns: repairTurns },
  })
  const app = { db, config: { current: config }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), sessions: new SessionRegistry(), kick: () => undefined } as unknown as App
  await app.mirrors.fetch(db.prepare("SELECT * FROM repos WHERE key = 'f~r'").get() as RepoRow)
  db.prepare("INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, state, input_hash, first_round, last_round, proposal_id, created_at, updated_at) VALUES ('f1', 'f~r', 'docs', 'fp1', 'stale', 'README.md', 't', '', 'minor', 'proposed', 'h', 'r0', 'r0', 'p1', 'now', 'now')").run()
  db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, head_sha, state, delivery, summary, finding_ids, created_at, updated_at) VALUES ('p1', 'f~r', 'docs', 'lamplighter/docs/p1', ?, ?, 'validating', 'branch', 'docs: fix', '[\"f1\"]', 'now', 'now')").run(base, head)
  return { app, db, head, origin }
}

describe('a rejected fix gets a repair turn', () => {
  const servers: Server[] = []
  afterAll(() => servers.forEach((s) => s.close()))

  it('the author fixes what the validator objected to, and the second review passes', async () => {
    const seed0 = new Checks(join(tmp(), 'checks'), seed)
    const model = fakeModel(seed0.get('docs')!.categories[0]!)
    servers.push(model.server)
    const { app, db, head, origin } = await setup(model)
    await validate(app, getProposal(db, 'p1')!, 'test')
    const p = getProposal(db, 'p1')!
    expect(model.seen).toEqual(['review', 'repair', 'review'])
    expect(p.repairs).toBe(1)
    expect(p.state).toBe('ready')
    expect(p.head_sha).not.toBe(head)
    expect(p.summary).toMatch(/## After review\n\nRemoved the wrong sentence/)
    // The repair is a commit on top of the rejected one, on the proposal's own branch.
    const mirror = app.mirrors.gitDir(db.prepare("SELECT * FROM repos WHERE key = 'f~r'").get() as RepoRow)
    const show = (ref: string) => execFileSync('git', ['--git-dir', mirror, 'show', ref], { encoding: 'utf8' })
    expect(show(`${p.head_sha}:README.md`)).toBe('# fx\n\nAccurate now.\n')
    expect(execFileSync('git', ['--git-dir', mirror, 'rev-parse', `${p.head_sha}~1`], { encoding: 'utf8' }).trim()).toBe(head)
    // It carries the fix's own subject, marked as the review's half of it.
    const subject = execFileSync('git', ['--git-dir', mirror, 'log', '-1', '--format=%s', p.head_sha!], { encoding: 'utf8' }).trim()
    expect(subject).toBe('docs: fix (after review)')
    expect(origin).toBeTruthy()
  })

  it('a fix the CI refused is repaired with the log and validated again, even after validation used its turn', async () => {
    const seed0 = new Checks(join(tmp(), 'checks'), seed)
    const model = fakeModel(seed0.get('docs')!.categories[0]!)
    servers.push(model.server)
    const { app, db, head } = await setup(model)
    await validate(app, getProposal(db, 'p1')!, 'test')
    const first = getProposal(db, 'p1')!
    expect(first.repairs).toBe(1)
    db.prepare("UPDATE proposals SET state = 'ci', ci = ? WHERE id = 'p1'").run(JSON.stringify({ state: 'failure', sha: first.head_sha, branch_pushed: false, started_at: 'now', checks: [{ name: 'test', state: 'failure' }], failing: ['test'], log: 'setItem of undefined' }))
    await runAuthor(app, { repo_key: 'f~r', check_kind: 'docs', trigger: 'ci' } as Parameters<typeof runAuthor>[1])
    const p = getProposal(db, 'p1')!
    expect(model.seen).toEqual(['review', 'repair', 'review', 'ci-repair with log', 'review'])
    expect(p).toMatchObject({ state: 'ready', repairs: 2, ci_repairs: 1 })
    expect(p.head_sha).not.toBe(first.head_sha)
    expect(p.head_sha).not.toBe(head)
  })

  it('a repair turn after a CI failure that changes nothing fails the proposal, and hands its finding back', async () => {
    const seed0 = new Checks(join(tmp(), 'checks'), seed)
    const model = fakeModel(seed0.get('docs')!.categories[0]!, { ciRepairIdle: true })
    servers.push(model.server)
    const { app, db, head } = await setup(model)
    db.prepare("UPDATE proposals SET state = 'ci', ci = ? WHERE id = 'p1'").run(JSON.stringify({ state: 'failure', sha: head, branch_pushed: false, started_at: 'now', checks: [{ name: 'test', state: 'failure' }], failing: ['test'], log: 'setItem of undefined' }))
    await runAuthor(app, { repo_key: 'f~r', check_kind: 'docs', trigger: 'ci' } as Parameters<typeof runAuthor>[1])
    expect(model.seen).toEqual(['ci-repair with log'])
    const p = getProposal(db, 'p1')!
    expect(p).toMatchObject({ state: 'failed', head_sha: head, ci_repairs: 1 })
    expect(p.error).toMatch(/^CI failed on .*test/)
    expect(db.prepare("SELECT state, proposal_id FROM findings WHERE id = 'f1'").get()).toEqual({ state: 'admitted', proposal_id: null })
  })

  it('a validation that finds one finding unfixed blocks that one, and frees the other', async () => {
    const seed0 = new Checks(join(tmp(), 'checks'), seed)
    const model = fakeModel(seed0.get('docs')!.categories[0]!, { existingId: 'f2' })
    servers.push(model.server)
    const { app, db } = await setup(model, 0)
    db.prepare("INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, state, input_hash, first_round, last_round, proposal_id, created_at, updated_at) VALUES ('f2', 'f~r', 'docs', 'fp2', 'stale', 'README.md', 't2', '', 'minor', 'proposed', 'h2', 'r0', 'r0', 'p1', 'now', 'now')").run()
    db.prepare("UPDATE proposals SET finding_ids = ? WHERE id = 'p1'").run(JSON.stringify(['f1', 'f2']))
    await validate(app, getProposal(db, 'p1')!, 'test')
    expect(getProposal(db, 'p1')!.state).toBe('failed')
    expect(db.prepare('SELECT id, state, blocked_input FROM findings ORDER BY id').all()).toEqual([
      { id: 'f1', state: 'admitted', blocked_input: null },
      { id: 'f2', state: 'admitted', blocked_input: 'h2' },
    ])
  })

  it('a rejection blocks only the findings it names, unless the change itself is at fault', () => {
    const addressed = [{ id: 'f1' }, { id: 'f2' }]
    expect(unfixedOnly([{ existing_id: 'f2' }], addressed)).toEqual(['f2'])
    expect(unfixedOnly([{ existing_id: 'f2' }, {}], addressed)).toBeUndefined()
    expect(unfixedOnly([{ existing_id: 'f9' }], addressed)).toBeUndefined()
    expect(unfixedOnly([], addressed)).toBeUndefined()
  })

  it('the repair subject keeps the mark within 72 characters', () => {
    const long = `Fix ${'x'.repeat(100)}\n\nbody`
    const s = repairSubject(long)
    expect(s.length).toBeLessThanOrEqual(72)
    expect(s).toMatch(/^Fix x+… \(after review\)$/)
    expect(repairSubject('## Bump zod\n\nwhy')).toBe('Bump zod (after review)')
    expect(repairSubject(null)).toBe('Address the review of the change')
  })

  it('a second rejection fails it: one repair turn, then the usual failure', async () => {
    const seed0 = new Checks(join(tmp(), 'checks'), seed)
    const model = fakeModel(seed0.get('docs')!.categories[0]!, { rejectAlways: true })
    servers.push(model.server)
    const { app, db } = await setup(model)
    await validate(app, getProposal(db, 'p1')!, 'test')
    const p = getProposal(db, 'p1')!
    expect(model.seen).toEqual(['review', 'repair', 'review'])
    expect(p.state).toBe('failed')
    expect(p.repairs).toBe(1)
    expect(p.error).toMatch(/README now claims something untrue/)
  })

  it('with repair_turns 0 a rejection fails at once', async () => {
    const seed0 = new Checks(join(tmp(), 'checks'), seed)
    const model = fakeModel(seed0.get('docs')!.categories[0]!)
    servers.push(model.server)
    const { app, db } = await setup(model, 0)
    await validate(app, getProposal(db, 'p1')!, 'test')
    expect(model.seen).toEqual(['review'])
    expect(getProposal(db, 'p1')!.state).toBe('failed')
  })
})

describe('the queue fixes before it finds more, and waits out bursts', () => {
  it('a fix outranks a docs diff round, which waits for a quiet period; security does not', () => {
    const data = tmp()
    const db = openDb(join(data, 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, last_head, created_at) VALUES ('f~r','f','default','','r','/x','main','abc','now')").run()
    db.prepare("INSERT INTO rounds (id, repo_key, check_kind, check_revision, kind, scope, head_sha, trigger, status, started_at) VALUES ('r0','f~r','docs',1,'round','full','abc','cadence','done','2026-12-01')").run()
    db.prepare("INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, sensitive, state, input_hash, first_round, last_round, source, created_at, updated_at) VALUES ('f1','f~r','docs','fp','c','README.md','t','','minor',0,'admitted','h','r0','r0','round','now','now')").run()
    const app = {
      db, config: { current: configSchema.parse({ schedule: { tokens_per_hour: 1_000_000_000 } }) }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), kick: () => undefined,
    } as unknown as App
    enqueueRound(app, { repo: 'f~r', check: 'docs', scope: 'diff', tier: 3, trigger: 'push' })
    enqueueRound(app, { repo: 'f~r', check: 'security', scope: 'diff', tier: 1, trigger: 'push' })
    // Past the 2-minute debounce, inside the 30-minute quiet period.
    db.prepare("UPDATE queue SET created_at = ?").run(new Date(Date.now() - 5 * 60_000).toISOString())
    expect(maybePropose(app, db.prepare("SELECT * FROM repos").get() as RepoRow, app.checks.get('docs')!)).toBe('queued')
    const view = new Scheduler(app).view()
    expect(view.queued.map((j) => [j.job, j.check_kind, j.waiting ?? ''])).toEqual([
      ['round', 'security', ''],
      ['author', 'docs', ''],
      ['round', 'docs', 'waiting for 30 min without a push'],
    ])
  })
})

describe('a probe is its own job in the queue', () => {
  it('neither absorbs nor is absorbed by a diff round, and the same lead is queued once', () => {
    const db = openDb(join(tmp(), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','/x','main','now')").run()
    const app = { db, config: { current: configSchema.parse({}) }, kick: () => undefined } as unknown as App
    const probe = { files: ['src/a.ts'], brief: 'a.ts trusts its input', parent: 'f1' }

    const p = enqueueRound(app, { repo: 'f~r', check: 'docs', scope: 'diff', foreground: true, tier: 0, trigger: 'lead', probe })
    expect(p.coalesced).toBe(false)

    // A push's diff round for the same repo and check gets its own row; the probe keeps its own.
    const r = enqueueRound(app, { repo: 'f~r', check: 'docs', scope: 'diff', base: 'b1', head: 'h1', tier: 3, trigger: 'push' })
    expect(r.coalesced).toBe(false)
    expect(r.id).not.toBe(p.id)
    const rows = db.prepare("SELECT id, base_sha, head_sha, probe FROM queue WHERE state = 'queued' ORDER BY probe IS NULL").all() as { id: string; base_sha: string | null; head_sha: string | null; probe: string | null }[]
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ id: p.id, base_sha: null, head_sha: null })
    expect(JSON.parse(rows[0]!.probe!)).toEqual(probe)
    expect(rows[1]).toMatchObject({ id: r.id, base_sha: 'b1', head_sha: 'h1', probe: null })

    // The same lead again is the queued probe.
    expect(enqueueRound(app, { repo: 'f~r', check: 'docs', scope: 'diff', tier: 0, trigger: 'lead', probe: { ...probe } })).toEqual({ id: p.id, coalesced: true })

    // Another claim from the same parent is a probe of its own.
    const other = enqueueRound(app, { repo: 'f~r', check: 'docs', scope: 'diff', tier: 0, trigger: 'lead', probe: { ...probe, brief: 'a.ts leaks a handle' } })
    expect(other.coalesced).toBe(false)
    expect([p.id, r.id]).not.toContain(other.id)
    expect((db.prepare("SELECT COUNT(*) AS n FROM queue WHERE state = 'queued'").get() as { n: number }).n).toBe(3)
  })
})

describe('a restart releases what interrupted proposals held', () => {
  it('fails a drafting or validating proposal and hands its findings back unblocked; a ready one keeps its own', () => {
    const db = openDb(join(tmp(), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','/x','main','now')").run()
    const finding = (id: string, proposal: string) =>
      db.prepare("INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, sensitive, state, input_hash, blocked_input, first_round, last_round, source, proposal_id, created_at, updated_at) VALUES (?,'f~r','docs',?,'c','README.md','t','','minor',0,'proposed','h',NULL,'r0','r0','round',?,'now','now')").run(id, `fp_${id}`, proposal)
    const proposal = (id: string, state: string, findingIds: string[]) =>
      db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, state, delivery, finding_ids, created_at, updated_at) VALUES (?, 'f~r', 'docs', 'lamplighter/docs/x', 'abc', ?, 'push', ?, 'now', 'now')").run(id, state, JSON.stringify(findingIds))
    finding('f1', 'p1')
    finding('f2', 'p2')
    finding('f3', 'p3')
    proposal('p1', 'validating', ['f1'])
    proposal('p2', 'ready', ['f2'])
    proposal('p3', 'drafting', ['f3'])
    const app = { db, config: { current: configSchema.parse({}) }, kick: () => undefined } as unknown as App

    new Scheduler(app) // never started: the constructor alone recovers

    const p = (id: string) => db.prepare('SELECT state, error FROM proposals WHERE id = ?').get(id)
    const f = (id: string) => db.prepare('SELECT state, proposal_id, blocked_input FROM findings WHERE id = ?').get(id)
    expect(p('p1')).toEqual({ state: 'failed', error: 'interrupted by a restart' })
    expect(p('p3')).toEqual({ state: 'failed', error: 'interrupted by a restart' })
    expect(f('f1')).toEqual({ state: 'admitted', proposal_id: null, blocked_input: null })
    expect(f('f3')).toEqual({ state: 'admitted', proposal_id: null, blocked_input: null })
    expect(p('p2')).toEqual({ state: 'ready', error: null })
    expect(f('f2')).toEqual({ state: 'proposed', proposal_id: 'p2', blocked_input: null })
  })
})
