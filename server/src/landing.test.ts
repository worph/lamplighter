import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Checks } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { deliver, getProposal, mergeBranch, pollPullRequests, revertPush } from './delivery/index.js'
import { git } from './forges/gitcli.js'
import { Mirrors } from './repos/mirror.js'
import { getRepo } from './repos/registry.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-landing-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))

const FINDING_SQL = `INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, sensitive, state, input_hash, first_round, last_round, proposal_id, source, created_at, updated_at)
  VALUES (?, ?, 'docs', ?, 'c', 'README.md', 't', '', 'minor', 0, 'proposed', ?, 'r0', 'r0', ?, 'round', 'now', 'now')`

/** A bare origin, Lamplighter's mirror of it, and a ready proposal (delivery `delivery`) whose commit edits a.txt. */
async function bareSetup(delivery: 'push' | 'branch') {
  const work = tmp()
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: work, encoding: 'utf8' }).trim()
  g('init', '-q', '-b', 'main')
  writeFileSync(join(work, 'README.md'), '# fx\n')
  writeFileSync(join(work, 'a.txt'), 'a\n')
  g('add', '-A')
  g('commit', '-qm', 'base')
  const origin = join(tmp(), 'origin.git')
  execFileSync('git', ['clone', '-q', '--bare', work, origin])
  g('remote', 'add', 'origin', origin)

  const data = tmp()
  const db = openDb(join(data, 'db.sqlite'))
  db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('b','git','bare','now')").run()
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
  db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, visibility, created_at) VALUES ('b~r','b','default','','r',?,'main','private','now')").run(origin)
  const app = {
    db, config: { current: configSchema.parse({}) }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), kick: () => undefined,
  } as unknown as App
  const repo = () => getRepo(db, 'b~r')
  const base = await app.mirrors.fetch(repo())

  const wt = await app.mirrors.addWorktree(repo(), 'p1wt', base)
  writeFileSync(join(wt, 'a.txt'), 'a fixed\n')
  await git(['commit', '-qam', 'docs: fix\n\nLamplighter-Round: r1\nLamplighter-Check: docs'], { cwd: wt, config: { 'user.name': 'Lamplighter', 'user.email': 'll@x', 'commit.gpgsign': 'false' } })
  const head = (await git(['rev-parse', 'HEAD'], { cwd: wt })).trim()
  await app.mirrors.removeWorktree(repo(), wt)

  db.prepare(FINDING_SQL).run('f1', 'b~r', 'fp1', 'h1', 'p1')
  db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, head_sha, state, delivery, finding_ids, created_at, updated_at) VALUES ('p1', 'b~r', 'docs', 'lamplighter/docs/x', ?, ?, 'ready', ?, '[\"f1\"]', 'now', 'now')").run(base, head, delivery)

  const remote = (ref: string) => {
    try {
      return execFileSync('git', ['--git-dir', origin, 'rev-parse', '--verify', '-q', ref], { encoding: 'utf8' }).trim()
    } catch {
      return null
    }
  }
  const finding = () => db.prepare("SELECT state, proposal_id, blocked_input, failed_by FROM findings WHERE id = 'f1'").get()
  /** A person lands a change on the line. */
  const movePerson = () => {
    writeFileSync(join(work, 'README.md'), '# fx\n\nedited by a person\n')
    g('commit', '-qam', 'moved')
    g('push', '-q', 'origin', 'main')
    return g('rev-parse', 'HEAD')
  }
  return { app, db, base, head, origin, remote, finding, movePerson }
}

describe('revertPush: the one-click undo of a push', () => {
  it('puts a revert commit on the line, back to the base tree, and returns the findings blocked', async () => {
    const { app, db, base, head, origin, remote, finding } = await bareSetup('push')
    expect((await deliver(app, 'p1', 'test')).state).toBe('landed')
    expect(remote('refs/heads/main')).toBe(head)

    const after = await revertPush(app, 'p1', 'operator')
    expect(after.state).toBe('reverted')

    const tip = remote('refs/heads/main')!
    expect(tip).not.toBe(head)
    expect(remote(`${tip}^`)).toBe(head)
    expect(remote(`${tip}^{tree}`)).toBe(remote(`${base}^{tree}`))
    const msg = execFileSync('git', ['--git-dir', origin, 'log', '-1', '--format=%B', 'main'], { encoding: 'utf8' })
    expect(msg.split('\n')[0]).toBe(`Revert Lamplighter docs change ${head.slice(0, 10)}`)
    expect(msg).toMatch(/Requested by operator\./)
    expect(msg).toMatch(/^Lamplighter-Round: rv/m)
    expect(msg).toMatch(/^Lamplighter-Check: docs$/m)

    expect(finding()).toEqual({ state: 'admitted', proposal_id: null, blocked_input: 'h1', failed_by: 'p1' })
    expect(db.prepare("SELECT decided FROM overrides WHERE decided = '\"reverted\"'").all()).toHaveLength(1)
  })

  it('refuses a proposal that has not landed, or did not land as a push', async () => {
    const ready = await bareSetup('push')
    await expect(revertPush(ready.app, 'p1', 'operator')).rejects.toThrow(/only a pushed proposal/)
    expect(ready.remote('refs/heads/main')).toBe(ready.base)
    expect(getProposal(ready.db, 'p1')!.state).toBe('ready')

    const branch = await bareSetup('branch')
    branch.db.prepare("UPDATE proposals SET state = 'landed' WHERE id = 'p1'").run()
    await expect(revertPush(branch.app, 'p1', 'operator')).rejects.toThrow(/only a pushed proposal/)
    expect(branch.remote('refs/heads/main')).toBe(branch.base)
    expect(getProposal(branch.db, 'p1')!.state).toBe('landed')
  })
})

describe('mergeBranch: Merge on bare git', () => {
  it('fast-forwards the line to the branch, removes the branch, and marks it landed', async () => {
    const { app, head, base, remote, finding } = await bareSetup('branch')
    expect((await deliver(app, 'p1', 'test')).state).toBe('submitted')
    expect(remote('refs/heads/lamplighter/docs/x')).toBe(head)
    expect(remote('refs/heads/main')).toBe(base)

    const after = await mergeBranch(app, 'p1', 'operator')
    expect(after.state).toBe('landed')
    expect(remote('refs/heads/main')).toBe(head)
    expect(remote('refs/heads/lamplighter/docs/x')).toBeNull()
    expect(finding()).toMatchObject({ state: 'fixed', proposal_id: 'p1' })
  })

  it('a moved line: throws, leaves the line alone, and marks the proposal stale', async () => {
    const { app, db, remote, finding, movePerson } = await bareSetup('branch')
    await deliver(app, 'p1', 'test')
    const moved = movePerson()

    await expect(mergeBranch(app, 'p1', 'operator')).rejects.toThrow(/line moved/)
    expect(remote('refs/heads/main')).toBe(moved)
    expect(getProposal(db, 'p1')!.state).toBe('stale')
    expect(finding()).toEqual({ state: 'admitted', proposal_id: null, blocked_input: null, failed_by: null })
  })
})

/** A fake Gitea answering each PR's state; a PR it does not know answers 500. */
describe('pollPullRequests: following open PRs', () => {
  const prs = new Map<number, { state: string; merged: boolean }>()
  let server: Server
  let base = ''

  beforeAll(async () => {
    server = createServer((req, res) => {
      const m = new URL(req.url!, 'http://x').pathname.match(/^\/api\/v1\/repos\/o\/r\/pulls\/(\d+)$/)
      res.setHeader('content-type', 'application/json')
      const pr = m ? prs.get(Number(m[1])) : undefined
      if (pr) return res.end(JSON.stringify(pr))
      res.statusCode = 500
      res.end('{"message":"boom"}')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  })
  afterAll(() => {
    server.close()
  })

  /** Submitted `pr` proposals, one per PR number, each holding its own finding. */
  function setup(numbers: number[]) {
    const data = tmp()
    const db = openDb(join(data, 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, base_url, created_at) VALUES ('g','gitea','Gitea',?,'now')").run(base)
    db.prepare("INSERT INTO credentials (id, forge_id, label, token, is_default, created_at) VALUES ('c','g','bot','t',1,'now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, visibility, created_at) VALUES ('g~o/r','g','default','o','r',?,'main','private','now')").run(join(data, 'missing.git'))
    const app = {
      db, config: { current: configSchema.parse({}) }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), kick: () => undefined,
    } as unknown as App
    for (const n of numbers) {
      db.prepare(FINDING_SQL).run(`f${n}`, 'g~o/r', `fp${n}`, `h${n}`, `p${n}`)
      db.prepare(
        "INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, head_sha, state, delivery, finding_ids, submitted_ref, created_at, updated_at) VALUES (?, 'g~o/r', 'docs', ?, 'b', 'h', 'submitted', 'pr', ?, ?, 'now', 'now')",
      ).run(`p${n}`, `lamplighter/docs/x${n}`, JSON.stringify([`f${n}`]), JSON.stringify({ number: n, url: 'u' }))
    }
    const p = (n: number) => getProposal(db, `p${n}`)!
    const finding = (n: number) => db.prepare('SELECT state, proposal_id, blocked_input, failed_by FROM findings WHERE id = ?').get(`f${n}`)
    const overrides = () => (db.prepare('SELECT decided FROM overrides').all() as { decided: string }[]).map((o) => JSON.parse(o.decided))
    const events = (code: string) => db.prepare('SELECT message FROM events WHERE code = ?').all(code) as { message: string }[]
    return { app, p, finding, overrides, events }
  }

  it('merged: the proposal lands and its findings are fixed', async () => {
    prs.set(11, { state: 'closed', merged: true })
    const { app, p, finding, events } = setup([11])
    await pollPullRequests(app)
    expect(p(11).state).toBe('landed')
    expect(finding(11)).toMatchObject({ state: 'fixed', proposal_id: 'p11' })
    expect(events('MERGED')).toHaveLength(1)
  })

  it('closed without merge: rejected, findings back to admitted and blocked, a pr-closed override', async () => {
    prs.set(12, { state: 'closed', merged: false })
    const { app, p, finding, overrides, events } = setup([12])
    await pollPullRequests(app)
    expect(p(12).state).toBe('rejected')
    expect(p(12).error).toBe('PR closed without merge')
    expect(finding(12)).toEqual({ state: 'admitted', proposal_id: null, blocked_input: 'h12', failed_by: 'p12' })
    expect(overrides()).toEqual(['pr-closed'])
    expect(events('PR_CLOSED')).toHaveLength(1)
    expect(events('MERGED')).toHaveLength(0)
  })

  it('open: nothing changes', async () => {
    prs.set(13, { state: 'open', merged: false })
    const { app, p, finding, overrides } = setup([13])
    await pollPullRequests(app)
    expect(p(13).state).toBe('submitted')
    expect(finding(13)).toMatchObject({ state: 'proposed', proposal_id: 'p13' })
    expect(overrides()).toEqual([])
  })

  it('a PR whose state cannot be read is logged, and the next one is still followed', async () => {
    prs.delete(14)
    prs.set(15, { state: 'closed', merged: true })
    const { app, p, events } = setup([14, 15])
    await pollPullRequests(app)
    expect(p(14).state).toBe('submitted')
    expect(events('PR_POLL_FAILED')).toHaveLength(1)
    expect(p(15).state).toBe('landed')
  })
})
