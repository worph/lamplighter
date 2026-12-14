import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CheckDef } from './checks/index.js'
import { arbiterPrompt, authorPrompt, confirmPrompt, roundPrompt, standardsBlock } from './sessions/prompt.js'
import { applyStandards } from './checks/standards.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { narrowStandards, parseRepoConfig } from './repos/inrepo.js'
import { getRepo, setStandards, standardsDetail, standardsFor, type RepoRow } from './repos/registry.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-std-'))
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
