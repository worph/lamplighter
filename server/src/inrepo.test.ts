import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { Checks, type ResolvedSettings } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { checkGuidance, narrow, parseRepoConfig, repoConfigOf } from './repos/inrepo.js'
import { Mirrors } from './repos/mirror.js'
import { getRepo, settingsDetail, settingsFor } from './repos/registry.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-inrepo-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))

const operator: ResolvedSettings = { enabled: true, delivery: 'pr', auto_submit: true, armed: true, cadence_days: 7, admission: 'arbiter', lean: 'admit' }

describe('.lamplighter/config.yaml', () => {
  it('parses per-check settings and reports what it cannot use', () => {
    expect(parseRepoConfig('checks:\n  docs: { enabled: false }\n')).toEqual({ checks: { docs: { enabled: false } } })
    expect(parseRepoConfig('')).toEqual({ checks: {} })
    expect(parseRepoConfig('checks: {}\nrunner: x\n').unknown).toEqual(['runner'])
    expect(parseRepoConfig('checks:\n  docs: { delivery: fax }\n').error).toMatch(/checks\.docs\.delivery/)
    expect(parseRepoConfig('checks: [').error).toMatch(/config\.yaml/)
  })

  it('narrows, never widens, what the operator set', () => {
    const n = narrow(operator, { enabled: false, delivery: 'branch', auto_submit: false, armed: false, cadence_days: 30, admission: 'manual', lean: 'defer' })
    expect(n.settings).toEqual({ enabled: false, delivery: 'branch', auto_submit: false, armed: false, cadence_days: 30, admission: 'manual', lean: 'defer' })
    expect(n.ignored).toEqual([])
    expect(n.applied.sort()).toEqual(['admission', 'armed', 'auto_submit', 'cadence_days', 'delivery', 'enabled', 'lean'])

    const careful: ResolvedSettings = { ...operator, enabled: false, delivery: 'report', auto_submit: false, armed: false, admission: 'manual', lean: 'defer' }
    const w = narrow(careful, { enabled: true, delivery: 'push', auto_submit: true, armed: true, cadence_days: 1, admission: 'always', lean: 'admit' })
    expect(w.settings).toEqual(careful)
    expect(w.applied).toEqual([])
    expect(w.ignored.map((i) => i.key).sort()).toEqual(['admission', 'armed', 'auto_submit', 'cadence_days', 'delivery', 'enabled', 'lean'])

    // The same value as the operator's is neither applied nor ignored.
    expect(narrow(operator, { delivery: 'pr', enabled: true })).toEqual({ settings: operator, applied: [], ignored: [] })
  })

  it('is read from the line at every fetch, and narrows the effective settings', async () => {
    const work = tmp()
    const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: work, encoding: 'utf8' }).trim()
    g('init', '-q', '-b', 'main')
    writeFileSync(join(work, 'README.md'), '# fx\n')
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
      db, config: { current: configSchema.parse({ checks: { docs: { delivery: 'push', auto_submit: true } } }) }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data),
    } as unknown as App
    const docs = app.checks.get('docs')!

    // No file: a cached "none", and the operator's settings as they are.
    const first = await app.mirrors.fetch(getRepo(db, 'b~r'))
    expect(repoConfigOf(getRepo(db, 'b~r').repo_config)).toEqual({ sha: first, checks: null })
    expect(settingsFor(app, getRepo(db, 'b~r'), docs).delivery).toBe('push')

    mkdirSync(join(work, '.lamplighter'))
    writeFileSync(join(work, '.lamplighter', 'config.yaml'), 'checks:\n  docs: { delivery: pr, auto_submit: true }\n  security: { enabled: false }\n')
    g('add', '-A')
    g('commit', '-qm', 'lamplighter config')
    g('push', '-q', 'origin', 'main')
    const second = await app.mirrors.fetch(getRepo(db, 'b~r'))
    const repo = getRepo(db, 'b~r')
    expect(repoConfigOf(repo.repo_config)?.sha).toBe(second)
    const d = settingsDetail(app, repo, docs)
    expect(d.settings.delivery).toBe('pr')
    expect(d.settings.auto_submit).toBe(true)
    expect(d.applied).toEqual(['delivery'])
    expect(settingsFor(app, repo, app.checks.get('security')!).enabled).toBe(false)

    // A broken file is reported and changes nothing.
    writeFileSync(join(work, '.lamplighter', 'config.yaml'), 'checks: [\n')
    g('commit', '-qam', 'broken')
    g('push', '-q', 'origin', 'main')
    await app.mirrors.fetch(getRepo(db, 'b~r'))
    const broken = getRepo(db, 'b~r')
    expect(repoConfigOf(broken.repo_config)?.error).toMatch(/config\.yaml/)
    expect(settingsFor(app, broken, docs).delivery).toBe('push')
    expect(settingsFor(app, broken, app.checks.get('security')!).enabled).toBe(true)
  })

  it('adds the repository guidance for one check from the worktree', () => {
    const wt = tmp()
    expect(checkGuidance(wt, 'docs')).toBe('')
    mkdirSync(join(wt, '.lamplighter', 'checks'), { recursive: true })
    writeFileSync(join(wt, '.lamplighter', 'checks', 'docs.md'), 'The French docs are generated: never edit docs/fr.\n')
    expect(checkGuidance(wt, 'docs')).toContain('never edit docs/fr')
    expect(checkGuidance(wt, 'security')).toBe('')
  })
})
