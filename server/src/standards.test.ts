import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CheckDef } from './checks/index.js'
import type { RepoRow } from './repos/registry.js'
import { arbiterPrompt, authorPrompt, confirmPrompt, roundPrompt } from './sessions/prompt.js'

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
