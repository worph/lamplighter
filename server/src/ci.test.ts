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
import { afterReady, ciOf, getProposal, pollCi, rejectProposal } from './delivery/index.js'
import { GitHubForge } from './forges/github.js'
import { GiteaForge } from './forges/gitea.js'
import { foldCi, type CredentialRow, type ForgeRow } from './forges/types.js'
import { Mirrors } from './repos/mirror.js'
import { getRepo } from './repos/registry.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-ci-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))

describe('CI results from the forges', () => {
  const row = (kind: 'github' | 'gitea', base: string | null): ForgeRow => ({ id: kind, kind, name: kind, base_url: base, webhook_secret: null, created_at: '' })
  const cred: CredentialRow = { id: 'c', forge_id: 'f', label: 'c', username: 'u', token: 't', token_set_at: null, auth_json: null, commit_name: null, commit_email: null, is_default: 1, created_at: '' }

  it('fold: a failure wins, then anything running, and all-skipped proves nothing', () => {
    expect(foldCi([]).state).toBe('none')
    expect(foldCi([{ name: 'a', state: 'skipped' }]).state).toBe('none')
    expect(foldCi([{ name: 'a', state: 'success' }, { name: 'b', state: 'skipped' }]).state).toBe('success')
    expect(foldCi([{ name: 'a', state: 'success' }, { name: 'b', state: 'pending' }]).state).toBe('pending')
    expect(foldCi([{ name: 'a', state: 'failure' }, { name: 'b', state: 'pending' }]).state).toBe('failure')
  })

  it('GitHub: check runs and commit statuses together', async () => {
    const fetchImpl = (async (url: string) => {
      const p = new URL(url).pathname
      const body = p.endsWith('/check-runs')
        ? { check_runs: [
            { name: 'test', status: 'completed', conclusion: 'success', html_url: 'https://gh/run/1' },
            { name: 'lint', status: 'in_progress', conclusion: null },
            { name: 'deploy', status: 'completed', conclusion: 'skipped' },
          ] }
        : { statuses: [{ context: 'ci/legacy', state: 'success', target_url: null }] }
      return new Response(JSON.stringify(body), { status: 200 })
    }) as unknown as typeof fetch
    const s = await new GitHubForge(row('github', null), cred, fetchImpl).ciStatus('o', 'r', 'abc')
    expect(s.state).toBe('pending')
    expect(s.checks.map((c) => `${c.name}:${c.state}`)).toEqual(['test:success', 'lint:pending', 'deploy:skipped', 'ci/legacy:success'])
    expect(s.checks[0]!.url).toBe('https://gh/run/1')
  })

  it('Gitea: commit statuses, warning counts as passed', async () => {
    const fetchImpl = (async (url: string) => {
      expect(new URL(url).pathname).toBe('/api/v1/repos/o/r/commits/abc/status')
      return new Response(JSON.stringify({ state: 'failure', statuses: [{ context: 'test', status: 'warning' }, { context: 'build', status: 'error', target_url: 'http://g/a/1' }] }), { status: 200 })
    }) as unknown as typeof fetch
    const s = await new GiteaForge(row('gitea', 'http://g'), cred, fetchImpl).ciStatus('o', 'r', 'abc')
    expect(s.state).toBe('failure')
    expect(s.checks).toEqual([{ name: 'test', state: 'success', url: undefined }, { name: 'build', state: 'failure', url: 'http://g/a/1' }])
  })
})

/**
 * The gate end to end: a bare origin the mirror pushes to, and a fake Gitea that answers what its
 * CI says per commit. Lamplighter runs no workflow; it pushes the branch and reads the status.
 */
describe('the CI gate', () => {
  const statuses = new Map<string, { context: string; status: string; target_url?: string }[]>()
  let server: Server
  let base = ''

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url!, 'http://x')
      const m = url.pathname.match(/^\/api\/v1\/repos\/o\/r\/commits\/([0-9a-f]+)\/status$/)
      res.setHeader('content-type', 'application/json')
      if (m) return res.end(JSON.stringify({ statuses: statuses.get(m[1]!) ?? [] }))
      if (url.pathname === '/api/v1/repos/o/r') return res.end(JSON.stringify({ name: 'r', owner: { login: 'o' }, default_branch: 'main', private: true, clone_url: 'x' }))
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  })
  afterAll(() => {
    server.close()
  })

  /** A repo on the fake Gitea with a base commit on main and a proposal commit only in the mirror. */
  async function setup(config: Record<string, unknown> = {}) {
    const work = tmp()
    const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: work, encoding: 'utf8' }).trim()
    g('init', '-q', '-b', 'main')
    writeFileSync(join(work, 'README.md'), '# fx\n')
    g('add', '-A')
    g('commit', '-qm', 'base')
    const baseSha = g('rev-parse', 'HEAD')
    const origin = join(tmp(), 'origin.git')
    execFileSync('git', ['clone', '-q', '--bare', work, origin])
    g('checkout', '-qb', 'fix')
    writeFileSync(join(work, 'README.md'), '# fx\n\nfixed\n')
    g('commit', '-qam', 'fix')
    const head = g('rev-parse', 'HEAD')
    g('push', '-q', origin, 'fix')

    const data = tmp()
    const db = openDb(join(data, 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, base_url, created_at) VALUES ('g','gitea','Gitea',?,'now')").run(base)
    db.prepare("INSERT INTO credentials (id, forge_id, label, token, is_default, created_at) VALUES ('c','g','bot','t',1,'now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, visibility, created_at) VALUES ('g~o/r','g','default','o','r',?,'main','private','now')").run(origin)
    const app = {
      db, config: { current: configSchema.parse(config) }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), kick: () => undefined,
    } as unknown as App
    await app.mirrors.fetch(getRepo(db, 'g~o/r'))
    execFileSync('git', ['--git-dir', origin, 'branch', '-qD', 'fix'])
    const validation = JSON.stringify({ ok: true, mechanical: { ran: false, ok: true, reason: 'the sandbox is off', results: [] } })
    db.prepare(
      "INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, head_sha, state, delivery, finding_ids, validation, created_at, updated_at) VALUES ('p1', 'g~o/r', 'docs', 'lamplighter/docs/x', ?, ?, 'ready', 'push', '[]', ?, 'now', 'now')",
    ).run(baseSha, head, validation)
    const remote = (ref: string) => {
      try {
        return execFileSync('git', ['--git-dir', origin, 'rev-parse', '--verify', '-q', ref], { encoding: 'utf8' }).trim()
      } catch {
        return null
      }
    }
    /** Pretend the gate started `min` minutes ago. */
    const age = (min: number) =>
      db.prepare("UPDATE proposals SET ci = json_set(ci, '$.started_at', ?) WHERE id = 'p1'").run(new Date(Date.now() - min * 60_000).toISOString())
    const p = () => getProposal(db, 'p1')!
    const item = () => (db.prepare("SELECT body FROM activity WHERE ref_id = 'p1' AND kind = 'proposal-ready'").get() as { body: string } | undefined)?.body
    return { app, db, baseSha, head, remote, age, p, item }
  }

  it('pushes the branch and waits; green lets auto-submit deliver, and the branch goes', async () => {
    const { app, head, baseSha, remote, age, p } = await setup()
    await afterReady(app, 'p1')
    expect(p().state).toBe('ci')
    expect(remote('refs/heads/lamplighter/docs/x')).toBe(head)
    expect(remote('refs/heads/main')).toBe(baseSha)

    statuses.set(head, [{ context: 'test', status: 'pending' }])
    age(2)
    await pollCi(app)
    expect(p().state).toBe('ci')
    expect(ciOf(p())!.checks).toEqual([{ name: 'test', state: 'pending', url: undefined }])

    statuses.set(head, [{ context: 'test', status: 'success', target_url: 'http://g/run/1' }])
    await pollCi(app)
    // No sandbox tests ran, but the repository's CI passed: that is the evidence auto-submit needs.
    expect(p().state).toBe('landed')
    expect(ciOf(p())).toMatchObject({ state: 'success', branch_pushed: false })
    expect(remote('refs/heads/main')).toBe(head)
    expect(remote('refs/heads/lamplighter/docs/x')).toBeNull()
  })

  it('does not trust a green that came in the first minute', async () => {
    const { app, head, p } = await setup()
    await afterReady(app, 'p1')
    statuses.set(head, [{ context: 'test', status: 'success' }])
    await pollCi(app)
    expect(p().state).toBe('ci')
  })

  it('fails the proposal on red where the base was green, and removes the branch', async () => {
    const { app, head, baseSha, remote, age, p } = await setup()
    await afterReady(app, 'p1')
    statuses.set(baseSha, [{ context: 'test', status: 'success' }])
    statuses.set(head, [{ context: 'test', status: 'failure', target_url: 'http://g/run/2' }, { context: 'lint', status: 'pending' }])
    age(2)
    await pollCi(app)
    expect(p().state).toBe('failed')
    expect(p().error).toMatch(/CI failed on .*test \(http:\/\/g\/run\/2\)/)
    expect(remote('refs/heads/lamplighter/docs/x')).toBeNull()
    expect(remote('refs/heads/main')).toBe(baseSha)
  })

  it('does not hold a check that is red on the base against the fix', async () => {
    const { app, head, baseSha, age, p } = await setup()
    await afterReady(app, 'p1')
    statuses.set(baseSha, [{ context: 'flaky-e2e', status: 'failure' }])
    statuses.set(head, [{ context: 'flaky-e2e', status: 'failure' }, { context: 'test', status: 'success' }])
    age(2)
    await pollCi(app)
    expect(p().state).toBe('landed')
    expect(ciOf(p())).toMatchObject({ state: 'success', base_failing: ['flaky-e2e'] })
  })

  it('no CI on the branch: ready for a person after appear_min, not auto-submitted without tests', async () => {
    const { app, head, age, p, item } = await setup({ ci: { appear_min: 5 } })
    statuses.delete(head)
    await afterReady(app, 'p1')
    age(3)
    await pollCi(app)
    expect(p().state).toBe('ci')
    age(6)
    await pollCi(app)
    expect(p().state).toBe('ready')
    expect(ciOf(p())).toMatchObject({ state: 'none', branch_pushed: true })
    expect(item()).toMatch(/CI: none \(not auto-submitted: neither CI nor tests ran on it\)/)
  })

  it('still running after timeout_min: a person decides', async () => {
    const { app, head, age, p, item } = await setup({ ci: { timeout_min: 30 } })
    await afterReady(app, 'p1')
    statuses.set(head, [{ context: 'test', status: 'pending' }])
    age(31)
    await pollCi(app)
    expect(p().state).toBe('ready')
    expect(item()).toMatch(/not auto-submitted: CI timeout/)
  })

  it('still running after timeout_min with a check red on the base too: a person decides', async () => {
    const { app, head, baseSha, age, p, item } = await setup({ ci: { timeout_min: 30 } })
    await afterReady(app, 'p1')
    statuses.set(baseSha, [{ context: 'flaky-e2e', status: 'failure' }])
    statuses.set(head, [{ context: 'flaky-e2e', status: 'failure' }, { context: 'test', status: 'pending' }])
    age(2)
    await pollCi(app)
    expect(p().state).toBe('ci')
    age(31)
    await pollCi(app)
    expect(p().state).toBe('ready')
    expect(ciOf(p())).toMatchObject({ state: 'timeout', base_failing: ['flaky-e2e'] })
    expect(item()).toMatch(/not auto-submitted: CI timeout/)
  })

  it('a rejection while waiting removes the branch; over MCP it is left', async () => {
    const one = await setup()
    await afterReady(one.app, 'p1')
    await rejectProposal(one.app, 'p1', 'not wanted', 'user')
    expect(one.p().state).toBe('rejected')
    expect(one.remote('refs/heads/lamplighter/docs/x')).toBeNull()

    const two = await setup()
    await afterReady(two.app, 'p1')
    await rejectProposal(two.app, 'p1', 'not wanted', 'mcp', { forge: false })
    expect(two.p().state).toBe('rejected')
    expect(two.remote('refs/heads/lamplighter/docs/x')).toBe(two.head)
  })

  it('is skipped when off: straight to approval, nothing pushed', async () => {
    const { app, remote, p, item } = await setup({ ci: { enabled: false } })
    await afterReady(app, 'p1')
    expect(p().state).toBe('ready')
    expect(p().ci).toBeNull()
    expect(remote('refs/heads/lamplighter/docs/x')).toBeNull()
    expect(item()).toMatch(/neither CI nor tests ran/)
  })
})
