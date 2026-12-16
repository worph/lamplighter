import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { backfillBlockedAlerts, listItems, openCount, recoverBlockedAlerts } from './activity/index.js'
import { personDecides } from './admission/index.js'
import { Checks } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { failProposal } from './delivery/index.js'
import { getFinding, reconcile } from './findings/index.js'
import { Mirrors } from './repos/mirror.js'
import { getRepo, type RepoRow } from './repos/registry.js'
import { retryFix, runAuthor, type QueueRow } from './sessions/engine.js'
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
  return { app, db, finding, proposal, alerts, repo: () => getRepo(db, 'f~r') as RepoRow }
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
    expect(getFinding(db, a)).toMatchObject({ state: 'admitted', blocked_input: 'h' })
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

