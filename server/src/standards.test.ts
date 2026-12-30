import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Checks, type CheckDef } from './checks/index.js'
import { csvFields, fromJscpdJson, fromLizardCsv } from './checks/detectors/formats.js'
import { lag, npmOutdated } from './checks/detectors/index.js'
import { cycleOf, imageRef, runtimeEol, runtimeRefs, target } from './checks/detectors/runtime.js'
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
  it('asks for CI that reaches the branches Lamplighter pushes, not pull requests alone', () => {
    expect(prompts.arbiter).toContain("Run CI on pull requests and on Lamplighter's branches?")
    expect(prompts.arbiter).toContain('`lamplighter/**`')
    expect(readFileSync(join(seed, 'checks', 'build.md'), 'utf8')).toContain('`lamplighter/**`')
  })
})

describe('standards (§5.5)', () => {
  const defaults = configSchema.parse({}).standards

  it('have finite defaults', () => {
    expect(defaults).toEqual({ complexity_max: 15, duplication_min_tokens: 100, majors_required: false, major_lag: 1, runtime_eol_days: 90, ci_required: true, tests_required: true, pins_required: false })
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
    // R6's switches: a repository can turn majors and pins off, not on.
    const strict = { ...defaults, majors_required: true, pins_required: true }
    expect(narrowStandards(strict, { majors_required: false, pins_required: false }).settings).toMatchObject({ majors_required: false, pins_required: false })
    expect(narrowStandards(defaults, { majors_required: true, pins_required: true }).ignored.map((i) => i.key)).toEqual(['majors_required', 'pins_required'])
  })

  it('leave majors and pins out by default (study R6)', () => {
    const f = (category: string, anchor: string) => ({ category, anchor, title: category, body: '', severity: 'minor' as const })
    const deps = [f('outdated-major', 'npm:a'), f('outdated-minor', 'npm:b'), f('eol-runtime', 'package.json#nodejs')]
    const d = applyStandards('deps', deps, defaults)
    expect(d.kept.map((x) => x.category)).toEqual(['outdated-minor', 'eol-runtime'])
    expect(d.dropped[0]!.why).toMatch(/majors are not followed/)
    expect(applyStandards('deps', deps, { ...defaults, majors_required: true }).kept).toHaveLength(3)

    const build = [f('unreproducible-build', 'Dockerfile#DL3008'), f('unreproducible-build', 'api/Dockerfile#dl3018'), f('unreproducible-build', 'Dockerfile#DL3007'), f('dockerfile-issue', 'Dockerfile#DL3002'), f('unreproducible-build', '.github/workflows/ci.yml')]
    expect(applyStandards('build', build, defaults).kept.map((x) => x.anchor)).toEqual(['Dockerfile#DL3002', '.github/workflows/ci.yml'])
    expect(applyStandards('build', build, { ...defaults, pins_required: true }).kept).toHaveLength(5)

    const tell = (s: typeof defaults, kind: string) => standardsBlock(s, kind)
    expect(tell(defaults, 'deps')).toMatch(/New majors are not followed/)
    expect(tell({ ...defaults, majors_required: true }, 'deps')).toMatch(/up to 1 major version behind/)
    expect(tell(defaults, 'build')).toMatch(/Version pins are not required/)
    expect(tell({ ...defaults, pins_required: true }, 'build')).toMatch(/Versions are pinned/)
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
    const p = roundPrompt({ repo, check: deps, worktree: tmp(), scope: 'full', head: 'a'.repeat(40), groupPolicy: '', existing: [], standards: { ...defaults, majors_required: true, major_lag: 2 } })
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

describe('deps under the support policy (§5.5)', () => {
  it('follow minors, and move a major only past the lag', () => {
    expect(lag('~1.2.0', '1.5.0', 1)).toEqual({ kind: 'minor', behind: 0 })
    expect(lag('1.2.0', '1.5.0', 1)).toEqual({ kind: 'minor', behind: 0 })
    expect(lag('^1.2.0', '1.5.0', 1)).toBeNull() // the range takes it: lockfile only
    expect(lag('^1.2.0', '2.0.0', 1)).toBeNull() // one major behind: within the lag
    expect(lag('^1.2.0', '3.1.0', 1)).toEqual({ kind: 'major', behind: 2 })
    expect(lag('^1.2.0', '2.0.0', 0)).toEqual({ kind: 'major', behind: 1 })
    expect(lag('^0.3.0', '0.4.0', 1)).toBeNull() // below 1.0 a minor is a major
    expect(lag('^0.3.0', '0.6.0', 1)).toEqual({ kind: 'major', behind: 3 })
    expect(lag('^0.3.0', '1.0.0', 1)).toEqual({ kind: 'major', behind: 2 }) // leaving 0.x is a step of its own
    expect(lag('^0.3.0', '1.5.0', 1)).toEqual({ kind: 'major', behind: 2 })
    expect(lag('^0.3.0', '2.0.0', 1)).toEqual({ kind: 'major', behind: 3 })
    expect(lag('^0.3.0', '1.0.0', 0)).toEqual({ kind: 'major', behind: 1 })
    expect(lag('^0.3.0', '0.6.0', 2)).toEqual({ kind: 'major', behind: 3 })
    expect(lag('^0.3.0', '1.0.0', 2)).toEqual({ kind: 'major', behind: 3 }) // leaving 0.x is past any lag
    expect(lag('^0.3.0', '1.5.0', 2)).toEqual({ kind: 'major', behind: 3 })
    expect(lag('^0.3.0', '2.0.0', 3)).toEqual({ kind: 'major', behind: 5 })
    expect(lag('^2.0.0', '2.0.4', 1)).toBeNull() // patch drift
  })

  it('count what is within the lag in the notes', async () => {
    const dir = tmp()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { one: '^1.0.0', two: '^1.0.0' } }))
    const reg = (async (u: string | URL | Request) => new Response(JSON.stringify({ version: String(u).includes('/one/') ? '2.0.0' : '3.0.0' }))) as typeof fetch
    const r = await npmOutdated(dir, reg, 1)
    expect(r.findings.map((f) => f.anchor)).toEqual(['npm:two'])
    expect(r.notes.join(' ')).toMatch(/1 behind by no more than the standard's 1 major/)
  })
})

describe('runtime-eol (§5.5)', () => {
  const node = [
    { cycle: '26', lts: '2026-10-28', eol: '2029-04-30' },
    { cycle: '25', lts: false, eol: '2026-06-01' },
    { cycle: '24', lts: '2025-10-28', eol: '2028-04-30' },
    { cycle: '22', lts: '2024-10-29', eol: '2027-02-10' },
    { cycle: '18', lts: '2022-10-25', eol: '2025-04-30' },
  ]
  const python = [{ cycle: '3.13', eol: '2029-10-31' }, { cycle: '3.9', eol: '2025-10-31' }]
  const debian = [{ cycle: '13', codename: 'Trixie', eol: '2030-06-30' }, { cycle: '11', codename: 'Bullseye', eol: '2026-08-31' }]
  const eol = (fail: string[] = []) =>
    (async (u: string | URL | Request) => {
      const p = /api\/([^/]+)\.json/.exec(String(u))![1]!
      if (fail.includes(p)) return new Response('down', { status: 503 })
      return new Response(JSON.stringify({ nodejs: node, python, debian, go: [{ cycle: '1.27', eol: false }] }[p] ?? []))
    }) as typeof fetch

  function fixture() {
    const dir = tmp()
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ engines: { node: '>=22' } }))
    writeFileSync(join(dir, '.nvmrc'), 'v24.1.0\n')
    writeFileSync(join(dir, 'Dockerfile'), 'FROM --platform=$BUILDPLATFORM node:18-alpine AS build\nFROM python:3.9-slim@sha256:abc\nFROM debian:bullseye-slim\nFROM scratch\n')
    writeFileSync(join(dir, 'go.mod'), 'module x\n\ngo 1.27\n')
    return dir
  }

  it('find where a runtime is named', () => {
    const refs = runtimeRefs(fixture()).map((r) => `${r.file}#${r.product}@${r.version}`).sort()
    expect(refs).toEqual(['.nvmrc#nodejs@24.1', 'Dockerfile#debian@bullseye', 'Dockerfile#nodejs@18', 'Dockerfile#python@3.9', 'go.mod#go@1.27', 'package.json#nodejs@22'])
    expect(imageRef('ghcr.io/x/node:lts')).toBeUndefined()
    expect(imageRef('postgres:13.4')).toEqual({ product: 'postgresql', version: '13.4' })
    expect(cycleOf(node, '18.19')?.cycle).toBe('18')
  })

  it('report a release past, or within the window of, its end of life, and name where to go', async () => {
    const r = await runtimeEol(fixture(), { days: 90, today: '2026-12-14', fetchImpl: eol() })
    expect(r.findings.map((f) => `${f.anchor} ${f.severity}`)).toEqual(['Dockerfile#debian major', 'Dockerfile#nodejs major', 'Dockerfile#python major', 'package.json#nodejs minor'])
    const n = r.findings.find((f) => f.anchor === 'Dockerfile#nodejs')!
    expect(n.title).toBe('nodejs 18 in Dockerfile reached its end of life on 2025-04-30')
    // R6: the nearest LTS past the window (22 ends inside it), not the newest.
    expect(n.body).toMatch(/nearest release supported past the next 90 days with long-term support is 24/)
    // 22 ends 2027-02-10, inside 90 days; 24 does not.
    expect(r.findings.find((f) => f.anchor === 'package.json#nodejs')!.title).toMatch(/reaches its end of life on 2027-02-10/)
    expect((await runtimeEol(fixture(), { days: 30, today: '2026-12-14', fetchImpl: eol() })).findings.map((f) => f.anchor)).not.toContain('package.json#nodejs')
  })

  it('leave what it could not look up unchecked, never clean', async () => {
    const r = await runtimeEol(fixture(), { days: 90, today: '2026-12-14', fetchImpl: eol(['nodejs']) })
    expect(r.findings.map((f) => f.anchor)).not.toContain('Dockerfile#nodejs')
    expect(r.unchecked).toEqual(expect.arrayContaining(['Dockerfile#nodejs', 'package.json#nodejs', '.nvmrc#nodejs']))
    expect(r.notes.join(' ')).toMatch(/endoflife.date failed: nodejs/)
  })

  it('pick the nearest supported release after the current one past the window, an LTS one where there is LTS (R6)', () => {
    const n18 = node.find((c) => c.cycle === '18')!
    const n22 = node.find((c) => c.cycle === '22')!
    // From 18: 22 still has life past 2026-11-01, so the smallest step is 22.
    expect(target(node, '2026-11-01', n18)?.cycle).toBe('22')
    // From 18 or 22 once 22 ends inside the window: 24, the oldest LTS left, not 26.
    expect(target(node, '2027-03-14', n18)?.cycle).toBe('24')
    expect(target(node, '2027-03-14', n22)?.cycle).toBe('24')
    // A non-LTS release (25) is never the target while an LTS one is supported.
    expect(target([{ cycle: '27', lts: false, eol: '2027-06-01' }, ...node], '2026-03-14', n22)?.cycle).toBe('24')
    // No LTS on the product: the oldest supported release after the current one.
    const py = [{ cycle: '3.14', eol: '2030-10-31' }, { cycle: '3.13', eol: '2029-10-31' }, { cycle: '3.10', eol: '2026-10-31' }, { cycle: '3.9', eol: '2025-10-31' }]
    expect(target(py, '2027-03-14', py[3])?.cycle).toBe('3.13')
    // Never backwards: an older release still supported is not a target.
    const ubuntu = [{ cycle: '24.04', lts: true, eol: '2029-04-25' }, { cycle: '23.10', lts: false, eol: '2024-07-11' }, { cycle: '22.04', lts: true, eol: '2027-04-01' }]
    expect(target(ubuntu, '2026-12-14', ubuntu[1])?.cycle).toBe('24.04')
  })

  it('name no release to move to when the current one is the newest', async () => {
    // Before 26 is listed, 25 is the newest: 24 and 22 are supported, but older.
    const before26 = node.slice(1)
    expect(target(before26, '2026-06-08', before26[0])).toBeUndefined()
    const dir = tmp()
    writeFileSync(join(dir, '.nvmrc'), '25\n')
    const fetchImpl = (async () => new Response(JSON.stringify(before26))) as typeof fetch
    const r = await runtimeEol(dir, { days: 90, today: '2026-03-10', fetchImpl })
    expect(r.findings.map((f) => f.title)).toEqual(['nodejs 25 in .nvmrc reaches its end of life on 2026-06-01'])
    expect(r.findings[0]!.body).not.toMatch(/nearest release/)
  })
})
