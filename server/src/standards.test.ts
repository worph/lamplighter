import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Checks, type CheckDef } from './checks/index.js'
import { csvFields, fromJscpdJson, fromLizardCsv } from './checks/detectors/formats.js'
import { Mirrors } from './repos/mirror.js'
import { runRound, type QueueRow } from './sessions/engine.js'
import { SessionRegistry } from './sessions/session.js'
import { fileURLToPath } from 'node:url'
import { arbiterPrompt, authorPrompt, confirmPrompt, roundPrompt, standardsBlock } from './sessions/prompt.js'
import { applyStandards, keepHinted } from './checks/standards.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { narrowStandards, parseRepoConfig } from './repos/inrepo.js'
import { getRepo, setStandards, standardsDetail, standardsFor, type RepoRow } from './repos/registry.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-std-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))
const repo = { key: 'git~o/r', owner: 'o', name: 'r', line: 'main', policy: '' } as unknown as RepoRow
const check = { kind: 'quality', title: 'Code quality', prompt: 'Find things.', categories: ['leftover-debug'] } as unknown as CheckDef

describe('the scope (invariant 14) reaches every session', () => {
  const wt = tmp()
  const prompts = {
    reviewer: roundPrompt({ repo, check, worktree: wt, scope: 'full', head: 'a'.repeat(40), groupPolicy: '', existing: [] }),
    author: authorPrompt({ repo, check, worktree: wt, groupPolicy: '', findings: [] }),
    validator: confirmPrompt({ repo, check, base: 'a'.repeat(40), head: 'b'.repeat(40), addressed: [] }),
    arbiter: arbiterPrompt({ repo, worktree: wt, groupPolicy: '', candidates: [], precedents: [], backlog: {}, inFlight: 0, openItems: 0, openItemsCap: 5 }),
  }
  for (const [role, text] of Object.entries(prompts)) {
    it(`in the ${role}'s prompt`, () => {
      expect(text).toContain('## Scope (what Lamplighter does)')
      expect(text).toContain('without changing what it does')
    })
  }
  it('in the words each role needs', () => {
    expect(prompts.reviewer).toContain('is not a finding')
    expect(prompts.arbiter).toContain('out of scope: invariant 14')
    expect(prompts.author).toContain('change nothing for it')
    expect(prompts.validator).toContain('is not a fix')
  })
})

describe('standards (§5.5)', () => {
  const defaults = configSchema.parse({}).standards

  it('have finite defaults', () => {
    expect(defaults).toEqual({ complexity_max: 15, duplication_min_tokens: 100, major_lag: 1, runtime_eol_days: 90, ci_required: true, tests_required: true })
  })

  it('resolve config → group → repo, and the repository file may only relax them', () => {
    const db = openDb(join(tmp(), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('b','git','bare','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, visibility, created_at) VALUES ('b~r','b','default','','r','x','main','private','now')").run()
    const app = { db, config: { current: configSchema.parse({ standards: { complexity_max: 20 } }) } } as unknown as App

    expect(standardsFor(app, getRepo(db, 'b~r')).complexity_max).toBe(20)
    setStandards(db, 'group', 'default', { complexity_max: 25, major_lag: 2 })
    setStandards(db, 'repo', 'b~r', { complexity_max: 30 })
    expect(standardsFor(app, getRepo(db, 'b~r'))).toMatchObject({ complexity_max: 30, major_lag: 2 })
    setStandards(db, 'repo', 'b~r', { complexity_max: null })
    expect(standardsFor(app, getRepo(db, 'b~r')).complexity_max).toBe(25)
    expect(() => setStandards(db, 'repo', 'b~r', { complexity_max: -1 })).toThrow()

    const file = parseRepoConfig('standards:\n  complexity_max: 40\n  major_lag: 0\n  ci_required: false\n')
    expect(file.unknown).toBeUndefined()
    db.prepare('UPDATE repos SET repo_config = ? WHERE key = ?').run(JSON.stringify({ sha: 'x', ...file }), 'b~r')
    const d = standardsDetail(app, getRepo(db, 'b~r'))
    expect(d.settings).toMatchObject({ complexity_max: 40, major_lag: 2, ci_required: false })
    expect(d.applied.sort()).toEqual(['ci_required', 'complexity_max'])
    expect(d.ignored.map((i) => i.key)).toEqual(['major_lag'])
    expect(d.ignored[0]!.why).toMatch(/relax a standard, not tighten it/)
  })

  it('narrow by relaxing only', () => {
    const n = narrowStandards(defaults, { complexity_max: 10, duplication_min_tokens: 200, runtime_eol_days: 30, tests_required: false })
    expect(n.settings).toMatchObject({ complexity_max: 15, duplication_min_tokens: 200, runtime_eol_days: 30, tests_required: false })
    expect(n.ignored.map((i) => i.key)).toEqual(['complexity_max'])
  })

  it('gate what the standard does not ask for', () => {
    const f = (category: string, anchor: string) => ({ category, anchor, title: category, body: '', severity: 'minor' as const })
    const lax = { ...defaults, ci_required: false, tests_required: false }
    expect(applyStandards('build', [f('missing-ci', 'package.json'), f('dockerfile-issue', 'Dockerfile#DL3002')], lax).kept.map((x) => x.category)).toEqual(['dockerfile-issue'])
    const t = applyStandards('tests', [f('untested-critical-path', 'package.json'), f('untested-critical-path', 'src/pay.ts#charge')], lax)
    expect(t.kept.map((x) => x.anchor)).toEqual(['src/pay.ts#charge'])
    expect(t.dropped[0]!.why).toMatch(/not required/)
    expect(applyStandards('build', [f('missing-ci', 'package.json')], defaults).kept).toHaveLength(1)
  })

  it('reach the prompts of the checks that measure them', () => {
    const deps = { ...check, kind: 'deps' } as CheckDef
    const p = roundPrompt({ repo, check: deps, worktree: tmp(), scope: 'full', head: 'a'.repeat(40), groupPolicy: '', existing: [], standards: { ...defaults, major_lag: 2 } })
    expect(p).toContain('## The standard this repository is held to')
    expect(p).toContain('up to 2 major versions behind')
    expect(standardsBlock(defaults, 'docs')).toBe('')
    expect(standardsBlock({ ...defaults, ci_required: false }, 'build')).toContain('do not report missing-ci')
  })
})

describe('refactor measured against the standard (§5.5)', () => {
  const root = '/work/repo'

  it('lizard: a finding per function over the complexity standard, anchored path#function', () => {
    const csv = [
      '4,2,30,1,5,"small@1-5@./src/a.ts","./src/a.ts","small","small( x )",1,5',
      '40,22,300,2,60,"branchy@10-70@./src/a.ts","./src/a.ts","branchy","branchy( x , y )",10,70',
      '30,18,200,1,40,"branchy@80-120@./src/a.ts","./src/a.ts","branchy","branchy( z )",80,120',
      '50,35,400,3,90,"K::run@5-95@/work/repo/lib/k.go","/work/repo/lib/k.go","K::run","K::run( )",5,95',
    ].join('\n')
    const r = fromLizardCsv(csv, { category: 'complexity', root, tool: 'lizard', max: 15 })
    expect(r.findings.map((f) => f.anchor)).toEqual(['lib/k.go#K::run', 'src/a.ts#branchy'])
    expect(r.findings[1]!.title).toBe('branchy in src/a.ts: complexity 22 (at most 15)')
    expect(r.findings[0]!.severity).toBe('major')
    expect(r.notes[0]).toMatch(/4 function\(s\) measured, 2 over complexity 15/)
    expect(fromLizardCsv(csv, { category: 'complexity', root, tool: 'lizard', max: 40 }).findings).toEqual([])
    expect(csvFields('1,"a,""b""",c')).toEqual(['1', 'a,"b"', 'c'])
  })

  it('jscpd: a finding per pair of files, over the duplication standard, whichever side comes first', () => {
    const report = JSON.stringify({
      duplicates: [
        { tokens: 176, lines: 11, firstFile: { name: 'src\\c.ts', start: 1, end: 11 }, secondFile: { name: 'src\\b.ts', start: 1, end: 11 } },
        { tokens: 120, lines: 8, firstFile: { name: 'src/b.ts', start: 20, end: 27 }, secondFile: { name: 'src/c.ts', start: 30, end: 37 } },
        { tokens: 40, lines: 3, firstFile: { name: 'src/d.ts', start: 1, end: 3 }, secondFile: { name: 'src/e.ts', start: 1, end: 3 } },
      ],
    })
    const r = fromJscpdJson(report, { category: 'duplication', root, tool: 'jscpd', minTokens: 100 })
    expect(r.findings.map((f) => f.anchor)).toEqual(['src/b.ts#clone:src/c.ts'])
    expect(r.findings[0]!.body).toMatch(/2 block\(s\)/)
    expect(fromJscpdJson(report, { category: 'duplication', root, tool: 'jscpd', minTokens: 30 }).findings).toHaveLength(2)
    expect(fromJscpdJson('nope', { category: 'duplication', root, tool: 'jscpd', minTokens: 30 }).notes[0]).toMatch(/not JSON/)
  })

  it('the seed check records only what its detectors measured', () => {
    const checks = new Checks(join(tmp(), 'checks'), seed)
    expect(checks.errors).toEqual([])
    const def = checks.get('refactor')!
    expect(def.record).toBe('hinted')
    expect(def.categories).toEqual(['complexity', 'duplication'])
    expect(def.detectors.map((d) => (typeof d === 'string' ? d : d.format))).toEqual(['lizard-csv', 'jscpd-json'])
  })

  it('without the sandbox, a round measures nothing, spends no session and retires nothing', async () => {
    const origin = tmp()
    const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: origin, encoding: 'utf8' }).trim()
    g('init', '-q', '-b', 'main')
    writeFileSync(join(origin, 'a.ts'), 'export const a = 1\n')
    g('add', '-A')
    g('commit', '-qm', 'base')
    const head = g('rev-parse', 'HEAD')
    const data = tmp()
    const db = openDb(join(data, 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r',?,'main','now')").run(origin)
    db.prepare("INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, sensitive, input_hash, state, first_round, last_round, source, created_at, updated_at) VALUES ('f1','f~r','refactor','fp','complexity','a.ts#a','t','b','minor',0,'h','admitted','r0','r0','round','now','now')").run()
    const app = { db, config: { current: configSchema.parse({}) }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), sessions: new SessionRegistry(), kick: () => {} } as unknown as App
    const repoRow = getRepo(db, 'f~r')
    await app.mirrors.fetch(repoRow)
    const job: QueueRow = { id: 'q1', job: 'round', repo_key: 'f~r', check_kind: 'refactor', scope: 'full', base_sha: null, head_sha: head, foreground: 0, tier: 2, trigger: 'test', state: 'running', created_at: 'now', started_at: null }
    const id = await runRound(app, job)
    const round = db.prepare('SELECT status, summary FROM rounds WHERE id = ?').get(id) as { status: string; summary: string }
    expect(round).toEqual({ status: 'done', summary: 'not measured: its detectors need the sandbox, which is off' })
    expect((db.prepare("SELECT state FROM findings WHERE id = 'f1'").get() as { state: string }).state).toBe('admitted')
  })
})

describe('record: hinted', () => {
  it('keeps only what a detector measured', () => {
    const f = (anchor: string) => ({ category: 'complexity', anchor, title: anchor, body: '', severity: 'minor' as const })
    const h = keepHinted([f('src/a.ts#Branchy'), f('src/b.ts#tangled')], [f('src/a.ts#branchy')])
    expect(h.kept.map((x) => x.anchor)).toEqual(['src/a.ts#Branchy'])
    expect(h.dropped.map((x) => x.anchor)).toEqual(['src/b.ts#tangled'])
  })
})
