import { mkdtempSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { getProposal, pollCi } from './delivery/index.js'
import { watchLines, type LineCiSeen } from './repos/lineci.js'

/** What the CI polls do when they cannot get on: a CI that cannot be read, a check that is not loaded. */
describe('CI polls that cannot get on', () => {
  let server: Server
  let base = ''
  let answer = 200

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.statusCode = answer
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(answer === 200 ? { statuses: [{ context: 'test', status: 'success' }] } : { message: 'refused' }))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  })
  afterAll(() => {
    server.close()
  })

  function setup() {
    const db = openDb(join(mkdtempSync(join(tmpdir(), 'll-ciwatch-')), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, base_url, created_at) VALUES ('g','gitea','Gitea',?,'now')").run(base)
    db.prepare("INSERT INTO credentials (id, forge_id, label, token, is_default, created_at) VALUES ('c','g','bot','t',1,'now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, visibility, last_head, created_at) VALUES ('g~o/r','g','default','o','r','x','main','private','aaa','now')").run()
    const loaded = new Set<string>()
    const app = {
      db, config: { current: configSchema.parse({}) }, checks: { get: (kind: string) => (loaded.has(kind) ? { kind } : undefined) }, kick: () => undefined,
    } as unknown as App
    return { app, db, loaded }
  }

  it('an unreadable line is logged once per error, and again after it was readable', async () => {
    const { app, db } = setup()
    const seen: LineCiSeen = new Map()
    const events = () => db.prepare("SELECT level, repo_key FROM events WHERE code = 'LINE_CI_UNREADABLE'").all()
    answer = 403
    await watchLines(app, seen)
    // A new commit with the same refusal is the same error.
    db.prepare("UPDATE repos SET last_head = 'bbb'").run()
    await watchLines(app, seen)
    expect(events()).toEqual([{ level: 'warn', repo_key: 'g~o/r' }])
    answer = 404
    await watchLines(app, seen)
    expect(events()).toHaveLength(2)
    answer = 200
    await watchLines(app, seen)
    expect(seen.get('g~o/r')).toEqual({ sha: 'bbb', quiet: 1 })
    answer = 404
    await watchLines(app, seen)
    expect(events()).toHaveLength(3)
  })

  it('a database error while recording the line reaches the caller', async () => {
    const { app, db } = setup()
    answer = 200
    db.exec("CREATE TRIGGER no_line_ci BEFORE UPDATE OF line_ci ON repos BEGIN SELECT RAISE(ABORT, 'disk trouble'); END")
    await expect(watchLines(app, new Map())).rejects.toThrow('disk trouble')
  })

  it('a CI repair is not queued while its check is not loaded, and is once it is back', async () => {
    const { app, db, loaded } = setup()
    const ci = JSON.stringify({ state: 'failure', sha: 'abc', branch_pushed: false, started_at: new Date().toISOString(), checks: [{ name: 'test', state: 'failure' }], failing: ['test'] })
    db.prepare(
      "INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, head_sha, state, delivery, finding_ids, ci, created_at, updated_at) VALUES ('p1', 'g~o/r', 'docs', 'lamplighter/docs/x', 'aaa', 'abc', 'ci', 'push', '[]', ?, 'now', 'now')",
    ).run(ci)
    const jobs = () => db.prepare('SELECT job, check_kind, trigger FROM queue').all()
    await pollCi(app)
    await pollCi(app)
    expect(jobs()).toEqual([])
    expect(getProposal(db, 'p1')!.state).toBe('ci')
    loaded.add('docs')
    await pollCi(app)
    expect(jobs()).toEqual([{ job: 'author', check_kind: 'docs', trigger: 'ci' }])
  })
})
