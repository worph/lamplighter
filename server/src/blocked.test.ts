import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import { afterAll, describe, expect, it } from 'vitest'
import { backfillBlockedAlerts, listItems, openCount, recoverBlockedAlerts } from './activity/index.js'
import { personDecides } from './admission/index.js'
import { heldFindings, metCondition } from './admission/until.js'
import { registerApi } from './api/index.js'
import { Checks } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { failProposal } from './delivery/index.js'
import { decide, decisionsOf, getFinding, liftStaleBlocks, reconcile } from './findings/index.js'
import { Mirrors } from './repos/mirror.js'
import { getRepo, type RepoRow } from './repos/registry.js'
import { retryFix, runAuthor, type QueueRow } from './sessions/engine.js'
import { Scheduler } from './scheduler/index.js'
import { SessionRegistry } from './sessions/session.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-blocked-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))

/** A model that finishes at once without touching anything, as an author that finds the work already done. */
function idleModel() {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'finish', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ summary: 'Already fixed on main: nothing to change.' }) } }] } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }))
    })
  })
  return server
}

function setup(port = 1) {
  const origin = tmp()
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: origin, encoding: 'utf8' }).trim()
  g('init', '-q', '-b', 'main')
  writeFileSync(join(origin, 'README.md'), '# fx\n')
  g('add', '-A')
  g('commit', '-qm', 'base')
  const data = tmp()
  const db = openDb(join(data, 'db.sqlite'))
  db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
  db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r',?,'main','now')").run(origin)
  const config = configSchema.parse({
    public_url: 'http://unused',
    inference: { driver: 'openai', url: `http://127.0.0.1:${port}/v1`, model: 'm', timeout_s: 60 },
    sandbox: { enabled: false },
  })
  const app = { db, config: { current: config }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), sessions: new SessionRegistry(), kick: () => undefined } as unknown as App
  let n = 0
  const finding = (o: { blocked?: boolean; state?: string; title?: string } = {}) => {
    const id = `f${++n}`
    db.prepare(
      `INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, sensitive, state, input_hash, blocked_input, first_round, last_round, source, created_at, updated_at)
       VALUES (?, 'f~r', 'docs', ?, 'c', 'README.md', ?, '', 'minor', 0, ?, 'h', ?, 'r0', 'r0', 'round', 'now', '2026-01-01T00:00:00.000Z')`,
    ).run(id, `fp_${id}`, o.title ?? `finding ${id}`, o.state ?? 'admitted', o.blocked ? 'h' : null)
    return id
  }
  const proposal = (id: string, findingIds: string[]) => {
    db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, state, delivery, finding_ids, created_at, updated_at) VALUES (?, 'f~r', 'docs', 'lamplighter/docs/x', 'abc', 'validating', 'push', ?, 'now', 'now')").run(id, JSON.stringify(findingIds))
    for (const f of findingIds) db.prepare("UPDATE findings SET state = 'proposed', proposal_id = ? WHERE id = ?").run(id, f)
  }
  const alerts = (state: 'open' | 'resolved' = 'open') => listItems(db, { state }).filter((i) => i.ref_id === 'blocked.docs')
  return { app, db, g, origin, finding, proposal, alerts, repo: () => getRepo(db, 'f~r') as RepoRow }
}

describe('findings a failed fix blocked ask a person in Activity', () => {
  it('a blocking failure raises one alert per check, kept up to date; a non-blocking one raises none', () => {
    const { app, finding, proposal, alerts } = setup()
    const a = finding({ title: 'zod@3.25.76: 1 known vulnerability' })
    proposal('p1', [a])
    failProposal(app, 'p1', 'the line moved', { block: false })
    expect(alerts()).toEqual([])
    proposal('p2', [a])
    failProposal(app, 'p2', 'validation: still reported: zod@3.25.76')
    const b = finding()
    proposal('p3', [b])
    failProposal(app, 'p3', 'validation: the fix changes what HISTORY_MAX=0 does')
    const [alert, ...more] = alerts()
    expect(more).toEqual([])
    expect(alert).toMatchObject({ kind: 'alert', repo_key: 'f~r', check_kind: 'docs', title: '2 docs finding(s) blocked after a failed fix' })
    expect(alert!.body).toMatch(/Last failure: validation: the fix changes what HISTORY_MAX=0 does/)
    expect(alert!.body).toMatch(/zod@3\.25\.76: 1 known vulnerability \(f1\)/)
    // It waits on a person, so it counts toward the attention cap.
    expect(openCount(app.db, 'f~r')).toBe(1)
  })

  it('Retry with a note unblocks them, hands the note to the next author and closes the alert', () => {
    const { app, finding, proposal, alerts, repo } = setup()
    const a = finding()
    proposal('p1', [a])
    failProposal(app, 'p1', 'validation: still reported')
    const out = retryFix(app, repo(), app.checks.get('docs')!, 'a person', 'Upgrade the SDK that pins zod.')
    expect(out.unblocked).toBe(1)
    expect(getFinding(app.db, a)).toMatchObject({ blocked_input: null, guidance: 'Upgrade the SDK that pins zod.' })
    expect(alerts()).toEqual([])
    expect(alerts('resolved')).toMatchObject([{ resolution: 'retried' }])
  })

  it('the alert closes by itself once nothing of its check is blocked', () => {
    const { app, finding, proposal, alerts } = setup()
    const a = finding()
    const b = finding()
    proposal('p1', [a, b])
    failProposal(app, 'p1', 'author: nothing to change')
    personDecides(app, a, 'dismiss', 'We keep this package on purpose.', 'operator')
    expect(recoverBlockedAlerts(app.db)).toBe(0)
    personDecides(app, b, 'dismiss', 'Redesign, not maintenance.', 'operator')
    expect(recoverBlockedAlerts(app.db)).toBe(1)
    expect(alerts()).toEqual([])
  })

  it('findings blocked before 0.21.3 get their alert once, at boot', () => {
    const { app, db, finding, alerts } = setup()
    finding({ blocked: true })
    db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, state, delivery, finding_ids, error, created_at, updated_at) VALUES ('p0', 'f~r', 'docs', 'lamplighter/docs/x', 'abc', 'failed', 'push', '[\"f1\"]', 'validation: still reported: zod', 'now', 'now')").run()
    expect(backfillBlockedAlerts(db)).toBe(1)
    expect(backfillBlockedAlerts(db)).toBe(0)
    expect(alerts()).toHaveLength(1)
    expect(alerts()[0]!.body).toMatch(/Last failure: validation: still reported: zod/)
    expect(app).toBeTruthy()
  })
})

describe('the blocked-findings actions over the API', () => {
  const api = (app: App) => {
    const f = Fastify()
    registerApi(f, app)
    return f
  }

  it('Dismiss takes every blocked finding of the check, with the reason, and closes its alert; nothing else', async () => {
    const { app, db, finding, proposal, alerts } = setup()
    const a = finding()
    const b = finding()
    proposal('p1', [a, b])
    failProposal(app, 'p1', 'validation: still reported')
    const notBlocked = finding()
    const otherCheck = finding({ blocked: true })
    db.prepare("UPDATE findings SET check_kind = 'build' WHERE id = ?").run(otherCheck)
    const f = api(app)
    const url = '/api/v1/repos/f~r/checks/docs/dismiss-blocked'
    const short = await f.inject({ method: 'POST', url, payload: { reason: 'no' } })
    expect(short.statusCode).toBe(400)
    expect([getFinding(db, a)!.state, getFinding(db, b)!.state]).toEqual(['admitted', 'admitted'])
    expect(alerts()).toHaveLength(1)
    const res = await f.inject({ method: 'POST', url, payload: { reason: 'Kept on purpose.' } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ dismissed: 2 })
    for (const id of [a, b]) {
      expect(getFinding(db, id)!.state).toBe('dismissed')
      expect(decisionsOf(db, id)[0]).toMatchObject({ decision: 'dismiss' })
      expect(decisionsOf(db, id)[0]!.rationale).toContain('Kept on purpose.')
    }
    expect(getFinding(db, notBlocked)).toMatchObject({ state: 'admitted', blocked_input: null })
    expect(getFinding(db, otherCheck)).toMatchObject({ state: 'admitted', check_kind: 'build', blocked_input: 'h' })
    expect(alerts()).toEqual([])
    expect(alerts('resolved')).toMatchObject([{ resolution: 'dismissed', reason: 'Kept on purpose.' }])
    await f.close()
  })

  it('Retry hands its note to the next author', async () => {
    const { app, db, finding, proposal } = setup()
    const a = finding()
    proposal('p1', [a])
    failProposal(app, 'p1', 'validation: still reported')
    const f = api(app)
    const res = await f.inject({ method: 'POST', url: '/api/v1/repos/f~r/checks/docs/retry', payload: { note: 'Upgrade the SDK that pins zod.' } })
    expect(res.statusCode).toBe(200)
    expect(getFinding(db, a)).toMatchObject({ blocked_input: null, guidance: 'Upgrade the SDK that pins zod.' })
    await f.close()
  })
})

describe('an author that changes nothing', () => {
  const servers: Server[] = []
  afterAll(() => servers.forEach((s) => s.close()))

  it('blocks the findings, asks a full round to confirm, and a round that no longer raises them clears the lamp', async () => {
    const server = idleModel()
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const { app, db, finding, alerts } = setup((server.address() as { port: number }).port)
    const a = finding({ title: 'Doc comments still say the old thing' })
    const job = { id: 'q1', job: 'author', repo_key: 'f~r', check_kind: 'docs', scope: 'full', base_sha: null, head_sha: null, foreground: 1, tier: 0, trigger: 'test', state: 'running', created_at: 'now', started_at: 'now' } as QueueRow
    await runAuthor(app, job)
    // The author's "nothing to change" is the first miss, so the confirming round is the second (§6.2).
    expect(getFinding(db, a)).toMatchObject({ state: 'admitted', blocked_input: 'h', missed: 1 })
    expect(alerts()).toHaveLength(1)
    expect(db.prepare("SELECT job, check_kind, scope, foreground, trigger FROM queue WHERE state = 'queued'").all()).toEqual([
      { job: 'round', check_kind: 'docs', scope: 'full', foreground: 1, trigger: 'verify' },
    ])
    // The full round does not raise it again: it is gone, and the alert closes on the next tick.
    await reconcile(db, { repo: 'f~r', check: 'docs', revision: 1, cadenceDays: 7, roundId: 'r1', scope: 'full', sensitive: false, worktree: '', commit: '', recorded: [] })
    expect(getFinding(db, a)!.state).toBe('gone')
    expect(recoverBlockedAlerts(db)).toBe(1)
  })
})

describe('a block ends when its file changes on the line', () => {
  /** A finding on README.md, blocked by a fix written on the line's first commit. */
  function blockedOnBase() {
    const s = setup()
    const base = s.g('rev-parse', 'HEAD')
    const id = s.finding()
    s.proposal('p1', [id])
    s.db.prepare("UPDATE proposals SET base_sha = ? WHERE id = 'p1'").run(base)
    failProposal(s.app, 'p1', 'validation: the change loses data')
    s.db.prepare("UPDATE repos SET last_head = ? WHERE key = 'f~r'").run(base)
    const commit = (file: string, text: string, message: string) => {
      writeFileSync(join(s.origin, file), text)
      s.g('add', '-A')
      s.g('commit', '-qm', message)
      return s.g('rev-parse', 'HEAD')
    }
    const poll = () => new Scheduler(s.app).pollOne(s.repo())
    const events = (code: string) => s.db.prepare('SELECT message FROM events WHERE code = ?').all(code)
    return { ...s, base, id, commit, poll, events }
  }
  const OWN = 'Fix it\n\nLamplighter-Round: r_x\nLamplighter-Check: bugs'

  it("Lamplighter's own commit to the file lifts it, though it starts no round, and the alert closes", async () => {
    const { app, db, g, id, commit, poll, events, alerts } = blockedOnBase()
    const head = commit('README.md', '# fixed\n', OWN)
    await poll()
    expect(events('OWN_COMMITS')).toHaveLength(1)
    expect(db.prepare('SELECT COUNT(*) AS n FROM queue').get()).toEqual({ n: 0 })
    expect(events('BLOCKS_LIFTED')).toHaveLength(1)
    // The hash is the new version's, so a failure on it is not taken for one already retried.
    expect(getFinding(db, id)).toMatchObject({ state: 'admitted', blocked_input: null, failed_by: 'p1', input_hash: g('rev-parse', 'HEAD:README.md') })
    expect(recoverBlockedAlerts(db)).toBe(1)
    expect(alerts()).toEqual([])
    // A fix written on the new version that fails blocks again, and stays blocked.
    db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, state, delivery, finding_ids, created_at, updated_at) VALUES ('p2', 'f~r', 'docs', 'lamplighter/docs/y', ?, 'validating', 'push', ?, 'now', 'now')").run(head, JSON.stringify([id]))
    db.prepare("UPDATE findings SET state = 'proposed', proposal_id = 'p2' WHERE id = ?").run(id)
    failProposal(app, 'p2', 'validation: still wrong')
    await poll()
    expect(events('BLOCKS_LIFTED')).toHaveLength(1)
    expect(getFinding(db, id)).toMatchObject({ failed_by: 'p2', blocked_input: getFinding(db, id)!.input_hash })
  })

  it('a change to another file does not', async () => {
    const { db, id, commit, poll } = blockedOnBase()
    commit('other.md', 'x\n', OWN)
    await poll()
    expect(getFinding(db, id)!.blocked_input).toBe('h')
  })

  it('a line that moved while the fix was being written lifts it at the next fetch', async () => {
    const { db, id, commit, poll } = blockedOnBase()
    // The head is already known: nothing moves at this fetch.
    db.prepare("UPDATE repos SET last_head = ? WHERE key = 'f~r'").run(commit('README.md', '# moved\n', OWN))
    await poll()
    expect(getFinding(db, id)!.blocked_input).toBeNull()
  })

  it('a deleted file lifts it', async () => {
    const { db, g, id, poll } = blockedOnBase()
    g('rm', '-q', 'README.md')
    g('commit', '-qm', OWN)
    await poll()
    const f = getFinding(db, id)!
    expect(f.blocked_input).toBeNull()
    expect(f.input_hash).not.toBe('h')
  })

  it('a change to any file of a folder lifts a finding about the folder', async () => {
    const { db, origin, id, commit, poll } = blockedOnBase()
    mkdirSync(join(origin, 'docs'))
    writeFileSync(join(origin, 'docs', 'a.md'), 'a\n')
    const tried = commit('docs/b.md', 'b\n', OWN)
    db.prepare("UPDATE proposals SET base_sha = ? WHERE id = 'p1'").run(tried)
    db.prepare("UPDATE repos SET last_head = ? WHERE key = 'f~r'").run(tried)
    db.prepare("UPDATE findings SET anchor = 'docs/' WHERE id = ?").run(id)
    // Not the first entry of the folder, which is all a listing of it would compare.
    commit('docs/b.md', 'changed\n', OWN)
    await poll()
    expect(getFinding(db, id)!.blocked_input).toBeNull()
  })

  it('lifting it does not end a deferral that waits for its fix; a later fix turned down does', async () => {
    const { app, db, id, finding, proposal, commit, poll } = blockedOnBase()
    const waiting = finding({ state: 'open' })
    decide(db, { id: waiting, decision: 'defer', by: 'arbiter', actor: 'arbiter', rationale: 'The two fixes would conflict.', until: { lands: [id] } })
    const met = () => metCondition(app, heldFindings(app).find((h) => h.f.id === waiting)!)
    expect(met()).toBeUndefined()
    commit('README.md', '# changed\n', OWN)
    await poll()
    expect(getFinding(db, id)!.blocked_input).toBeNull()
    expect(met()).toBeUndefined()
    proposal('p2', [id])
    failProposal(app, 'p2', 'validation: still wrong')
    expect(met()).toBe(`What it waited for has ended (${id}).`)
  })

  it('what a person rejected or reverted, a finding about no file, and an unknown commit stay blocked', async () => {
    const { app, db, base, id, commit, repo } = blockedOnBase()
    commit('README.md', '# changed\n', OWN)
    const head = await app.mirrors.fetch(repo())
    const lift = () => liftStaleBlocks(db, 'f~r', app.mirrors.gitDir(repo()), head)
    for (const state of ['rejected', 'reverted', 'reported']) {
      db.prepare("UPDATE proposals SET state = ? WHERE id = 'p1'").run(state)
      expect(await lift()).toEqual([])
    }
    db.prepare("UPDATE proposals SET state = 'failed', base_sha = ? WHERE id = 'p1'").run('1'.repeat(40))
    expect(await lift()).toEqual([])
    db.prepare("UPDATE proposals SET base_sha = ? WHERE id = 'p1'").run(base)
    db.prepare("UPDATE findings SET anchor = 'zod@3.25.76' WHERE id = ?").run(id)
    expect(await lift()).toEqual([])
    expect(getFinding(db, id)!.blocked_input).toBe('h')
  })
})
