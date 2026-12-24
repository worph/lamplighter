import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Checks } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { Mirrors } from './repos/mirror.js'
import type { RepoRow } from './repos/registry.js'
import { scanCheck } from './sandbox/validate.js'
import { runRound, type QueueRow } from './sessions/engine.js'
import { SessionRegistry } from './sessions/session.js'

/**
 * What a detector could not look at (a registry that failed) is neither new, nor fixed, nor gone
 * (invariant 6, 0.15.1): through the re-scan of a proposal and through a detector-only round.
 * Nor does the re-scan count what the standard does not ask for (R6).
 */

const tmp = () => mkdtempSync(join(tmpdir(), 'll-u-'))

/** Most of these fixtures are about majors; the standard follows them only when asked (R6). */
function setup(config: object = { standards: { majors_required: true } }) {
  const origin = tmp()
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: origin, encoding: 'utf8' }).trim()
  g('init', '-q', '-b', 'main')
  writeFileSync(join(origin, 'package.json'), JSON.stringify({ name: 'fx', version: '1.0.0', dependencies: { a: '^1.0.0', b: '^1.0.0' } }))
  g('add', '-A')
  g('commit', '-qm', 'base')
  const head = g('rev-parse', 'HEAD')
  const data = tmp()
  const db = openDb(join(data, 'db.sqlite'))
  db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
  db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r',?,'main','now')").run(origin)
  const repo = db.prepare("SELECT * FROM repos WHERE key = 'f~r'").get() as RepoRow
  const seed = fileURLToPath(new URL('../../seed', import.meta.url))
  const app = { db, config: { current: configSchema.parse(config) }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), sessions: new SessionRegistry(), kick: () => {} } as unknown as App
  return { app, db, repo, head }
}

/** The npm registry: each package answers from its own list, one entry per lookup (the last repeats). */
function registry(answers: Record<string, ('fail' | string)[]>) {
  const calls: Record<string, number> = {}
  vi.stubGlobal('fetch', async (u: string | URL | Request) => {
    const name = /registry\.npmjs\.org\/([^/]+)\/latest/.exec(String(u))?.[1]
    const list = name ? answers[name] : undefined
    if (!name || !list) return new Response('not found', { status: 404 })
    const n = (calls[name] = (calls[name] ?? 0) + 1)
    const a = list[Math.min(n, list.length) - 1]!
    return a === 'fail' ? new Response('busy', { status: 503 }) : new Response(JSON.stringify({ version: a }), { status: 200 })
  })
}

afterEach(() => vi.unstubAllGlobals())

describe('re-scan of a proposal with unchecked anchors', () => {
  it('counts neither what base could not check as new, nor what the proposal could not check as fixed', async () => {
    const { app, repo, head } = setup()
    await app.mirrors.fetch(repo)
    // Base, then the proposal: `a` fails on base and is outdated on the proposal; `b` the other way round.
    registry({ a: ['fail', '2.0.0'], b: ['2.0.0', 'fail'] })
    const s = await scanCheck(app, repo, [app.checks.get('deps')!], head, head, [{ check: 'deps', category: 'outdated-major', anchor: 'npm:b' }])
    expect(s.ran).toBe(true)
    expect(s.introduced).toEqual([])
    expect(s.unfixed).toEqual([])
    expect(s.ok).toBe(true)
    expect(s.notes.join(' ')).toMatch(/not proven fixed: npm:b/)
  })
})

describe('re-scan of a proposal under the standard', () => {
  /** Two majors behind (past major_lag): `a` only on the proposal, `b` on both sides and addressed. */
  const rescan = async (config: object) => {
    const { app, repo, head } = setup(config)
    await app.mirrors.fetch(repo)
    registry({ a: ['1.0.0', '3.0.0'], b: ['3.0.0'] })
    return scanCheck(app, repo, [app.checks.get('deps')!], head, head, [{ check: 'deps', category: 'outdated-major', anchor: 'npm:b' }])
  }

  it('counts new majors as neither introduced nor unfixed by default', async () => {
    expect(await rescan({})).toMatchObject({ ran: true, ok: true, introduced: [], unfixed: [], unfixedKeys: [] })
  })

  it('counts them when the standard follows majors', async () => {
    expect(await rescan({ standards: { majors_required: true } })).toMatchObject({
      ran: true,
      ok: false,
      introduced: ['a ^1.0.0 → 3.0.0'],
      unfixed: ['b ^1.0.0 → 3.0.0'],
      unfixedKeys: ['deps|outdated-major|npm:b'],
    })
  })
})

describe('detector-only round with a registry failure', () => {
  it('keeps the finding a detector could not check again', async () => {
    const { app, db, repo, head } = setup()
    await app.mirrors.fetch(repo)
    const job = (id: string): QueueRow => ({ id, job: 'round', repo_key: 'f~r', check_kind: 'deps', scope: 'full', base_sha: null, head_sha: head, foreground: 0, tier: 2, trigger: 'test', state: 'running', created_at: 'now', started_at: null })
    const stateOf = () => (db.prepare("SELECT state FROM findings WHERE check_kind = 'deps' AND anchor = 'npm:a'").get() as { state: string } | undefined)?.state

    registry({ a: ['3.0.0'], b: ['1.0.0'] })
    await runRound(app, job('q1'))
    const before = stateOf()
    expect(before).toBeDefined()
    expect(before).not.toBe('gone')

    vi.unstubAllGlobals()
    registry({ a: ['fail'], b: ['1.0.0'] })
    await runRound(app, job('q2'))
    expect(stateOf()).toBe(before)

    // The control: a registry that answers and no longer reports it retires it.
    vi.unstubAllGlobals()
    registry({ a: ['1.0.0'], b: ['1.0.0'] })
    await runRound(app, job('q3'))
    expect(stateOf()).toBe('gone')
  })
})
