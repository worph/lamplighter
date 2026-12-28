import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { anchorPath, fingerprint, reconcile, decide, dismiss, getFinding, lastDecision } from './findings/index.js'
import { asOwnBranch, isOwnBranch, ownBranch } from './forges/refs.js'
import { checkRel } from './sessions/workspace.js'
import { drift, lockPackages } from './checks/detectors/index.js'
import { classify, lastMessage, createClaudeCodeDriver } from './inference/claude-code.js'
import { createOpenAiDriver, completionsUrl } from './inference/openai.js'
import { createTextDriver, parseToolCalls } from './inference/text.js'
import { extractJson } from './inference/index.js'
import { resolveSettings, type CheckDef } from './checks/index.js'
import { configSchema } from './config/index.js'
import { openDb } from './db/index.js'
import { GiteaForge } from './forges/gitea.js'
import { GitHubForge } from './forges/github.js'
import type { CredentialRow, ForgeRow } from './forges/types.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-'))
const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd, encoding: 'utf8' }).trim()

describe('fingerprints', () => {
  it('ignore line numbers and case', () => {
    expect(fingerprint('docs', 'stale-readme', 'README.md:12')).toBe(fingerprint('docs', 'stale-readme', 'readme.md'))
    expect(fingerprint('docs', 'stale-readme', 'src/a.ts:3-9#foo')).toBe(fingerprint('docs', 'stale-readme', 'src/a.ts#foo'))
  })
  it('separate checks and categories', () => {
    expect(fingerprint('docs', 'a', 'x')).not.toBe(fingerprint('quality', 'a', 'x'))
    expect(fingerprint('docs', 'a', 'x')).not.toBe(fingerprint('docs', 'b', 'x'))
  })
  it('anchorPath strips symbol and lines', () => {
    expect(anchorPath('src/a.ts:12#foo')).toBe('src/a.ts')
    expect(anchorPath('npm:lodash@4.17.15')).toBe('npm:lodash@4.17.15')
  })
})

describe('own branches', () => {
  it('are always under lamplighter/', () => {
    const b = ownBranch('dead-code', 'Remove the unused file!', new Date('2026-11-19'), 'p_abcdef123456')
    expect(b).toBe('lamplighter/dead-code/remove-the-unused-file-20261119-123456')
    expect(isOwnBranch(b)).toBe(true)
  })
  it('refuse anything else', () => {
    expect(() => asOwnBranch('main')).toThrow()
    expect(() => asOwnBranch('lamplighter/../main')).toThrow()
    expect(() => asOwnBranch('feature/lamplighter/x')).toThrow()
  })
  it('the push module cannot force', () => {
    const src = readFileSync(new URL('./repos/push.ts', import.meta.url), 'utf8').split('\n').filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//')).join('\n')
    expect(src).not.toMatch(/--force|-f['"]|force-with-lease|['"`]\+/)
  })
})

describe('workspace paths', () => {
  // A real directory: the check resolves symlinks, so the worktree has to exist, as a session's does.
  const wt = tmp()
  it('stay inside the worktree', () => {
    expect(checkRel(wt, 'src/a.ts')).toBe(join(wt, 'src/a.ts'))
    expect(checkRel(wt, './README.md')).toBe(join(wt, 'README.md'))
    expect(() => checkRel(wt, '../s2/a')).toThrow()
    expect(() => checkRel(wt, '/etc/passwd')).toThrow()
    expect(() => checkRel(wt, '.git/config')).toThrow()
    expect(() => checkRel(wt, 'src/../../x')).toThrow()
  })
  it('refuse a symlink that leads out of it', () => {
    const outside = tmp()
    writeFileSync(join(outside, 'secret'), 'x')
    symlinkSync(outside, join(wt, 'out'))
    symlinkSync(join(outside, 'secret'), join(wt, 'leak'))
    mkdirSync(join(wt, 'docs'), { recursive: true })
    symlinkSync(join(wt, 'docs'), join(wt, 'inside'))
    expect(() => checkRel(wt, 'out/secret')).toThrow(/escapes/)
    expect(() => checkRel(wt, 'leak')).toThrow(/escapes/)
    expect(() => checkRel(wt, 'out/new-file')).toThrow(/escapes/) // a write through the link, too
    expect(checkRel(wt, 'inside/a.md')).toBe(join(wt, 'inside/a.md')) // a link that stays inside is fine
  })
})

describe('detectors', () => {
  it('read lockfile v3 packages', () => {
    const m = lockPackages({ packages: { '': { version: '1.0.0' }, 'node_modules/a': { version: '1.2.3' }, 'node_modules/@s/b/node_modules/c': { version: '0.1.0' } } })
    expect([...m.keys()].sort()).toEqual(['@s/b/node_modules/c@0.1.0'.replace('@s/b/node_modules/', ''), 'a@1.2.3'].sort())
  })
  it('skip the root, workspace folders and links', () => {
    const m = lockPackages({ packages: { '': { version: '1.0.0' }, server: { version: '0.2.0' }, 'node_modules/@x/server': { version: '0.2.0', link: true }, 'node_modules/zod': { version: '3.25.76' } } })
    expect([...m.keys()]).toEqual(['zod@3.25.76'])
  })
  it('report major/minor drift only', () => {
    expect(drift('^4.17.1', '5.3.0')).toBe('major')
    expect(drift('4.17.15', '4.18.1')).toBe('minor')
    expect(drift('~1.2.3', '1.2.9')).toBeNull()
  })
})

describe('claude-code driver', () => {
  it('parses SSE and classifies failures', () => {
    const sse = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"hi"}]}}\n\n'
    expect(lastMessage(sse)?.result?.content?.[0]?.text).toBe('hi')
    expect(classify(200, sse)).toBeUndefined()
    expect(classify(401, '')?.kind).toBe('auth')
    expect(classify(200, '{"jsonrpc":"2.0","id":1,"error":{"code":-32001,"message":"Unauthorized"}}')?.kind).toBe('auth')
    expect(classify(200, '{"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"Unknown tool: x"}]}}')?.kind).toBe('missing')
  })
  it('wraps the call for a Beacon and treats a dead login as auth', async () => {
    let sent: { params: { name: string; arguments: { tool_name: string; arguments: Record<string, unknown> } } } | undefined
    const d = createClaudeCodeDriver({
      url: 'http://b/mcp', tool: 'claude-code__query_claude', via: 'beacon',
      fetchImpl: async (_u, body) => {
        sent = body as typeof sent
        return { status: 200, text: '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"Failed to authenticate: OAuth session expired"}]}}' }
      },
    })
    await expect(d.complete({ prompt: 'x' })).rejects.toMatchObject({ kind: 'auth' })
    expect(sent!.params.name).toBe('call')
    expect(sent!.params.arguments.tool_name).toBe('claude-code__query_claude')
    expect(sent!.params.arguments.arguments.prompt).toBe('x')
  })
})

describe('openai driver', () => {
  it('runs the tool loop until finish', async () => {
    const calls: string[] = []
    let done = false
    let turn = 0
    const d = createOpenAiDriver({
      url: 'http://x/v1', model: 'm', maxRounds: 10,
      fetchImpl: async (url, body) => {
        expect(url).toBe('http://x/v1/chat/completions')
        const b = body as { messages: { role: string }[]; tools: unknown[] }
        expect(b.tools.length).toBe(2)
        turn++
        const tc = turn === 1 ? { id: 'a', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } } : { id: 'b', type: 'function', function: { name: 'finish', arguments: '{"summary":"ok"}' } }
        return { status: 200, text: JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [tc] } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }) }
      },
    })
    const r = await d.runSession({
      sessionId: 's', prompt: 'p', timeoutS: 30, callback: { url: '', token: '' },
      tools: [{ name: 'read_file', description: '', parameters: {} }, { name: 'finish', description: '', parameters: {} }],
      exec: async (name) => { calls.push(name); if (name === 'finish') done = true; return 'ok' },
      isDone: () => done,
    })
    expect(calls).toEqual(['read_file', 'finish'])
    expect(r.usage.tokens_in).toBe(10)
    expect(completionsUrl('http://x/v1/')).toBe('http://x/v1/chat/completions')
  })
})

describe('text driver', () => {
  it('reads tool calls from a fenced block, runs them in order, and sends the results back', async () => {
    const calls: string[] = []
    const sent: { messages: { role: string; content: string }[]; permission_mode?: string; disallowed_tools?: string[]; tools?: unknown }[] = []
    let done = false
    const answers = [
      'Let me look.\n```tool\n[{"tool": "read_file", "args": {"path": "README.md"}}, {"tool": "grep", "args": {"pattern": "x"}}]\n```',
      '```tool\n{not json}\n```',
      'Done.\n```tool\n{"tool": "finish", "args": {"summary": "ok"}}\n```',
    ]
    const d = createTextDriver({
      url: 'http://x/v1', model: 'sonnet', maxRounds: 10,
      fetchImpl: async (url, body) => {
        expect(url).toBe('http://x/v1/chat/completions')
        sent.push(JSON.parse(JSON.stringify(body)))
        return { status: 200, text: JSON.stringify({ choices: [{ message: { role: 'assistant', content: answers[sent.length - 1] } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }) }
      },
    })
    const r = await d.runSession({
      sessionId: 's', prompt: 'p', timeoutS: 30, callback: { url: '', token: '' },
      tools: ['read_file', 'grep', 'finish'].map((name) => ({ name, description: '', parameters: {} })),
      exec: async (name) => { calls.push(name); if (name === 'finish') done = true; return `${name} out` },
      isDone: () => done,
    })
    expect(calls).toEqual(['read_file', 'grep', 'finish'])
    expect(r.usage.tokens_in).toBe(15)
    // The tools travel in the prompt, never as function definitions.
    expect(sent[0]!.tools).toBeUndefined()
    expect(sent[0]!.messages[0]).toMatchObject({ role: 'system', content: expect.stringContaining('`read_file`') })
    expect(sent[1]!.messages.at(-1)!.content).toMatch(/<result n="1" tool="read_file">\nread_file out[\s\S]*<result n="2" tool="grep">/)
    // A broken block is answered, not fatal.
    expect(sent[2]!.messages.at(-1)!.content).toMatch(/not valid JSON/)
    // Every request narrows Claude Code: no permission bypass, none of its own tools.
    expect(sent.every((b) => b.permission_mode === 'default' && b.disallowed_tools!.includes('Bash'))).toBe(true)
  })

  it('parses the last block, single calls, and nothing', () => {
    expect(parseToolCalls('no block')).toBeUndefined()
    expect(parseToolCalls('```tool\n{"tool":"a","args":{"k":1}}\n```')).toEqual([{ tool: 'a', args: { k: 1 } }])
    expect(parseToolCalls('```json\n[{"tool":"a"}]\n```\nthen\n```tool\n[{"name":"b","arguments":{}}]\n```')).toEqual([{ tool: 'b', args: {} }])
    expect(parseToolCalls('```tool\n[{"args":{}}]\n```')).toEqual({ error: expect.stringMatching(/tool/) })
  })
})

describe('extractJson', () => {
  it('finds the object in prose and fences', () => {
    expect(extractJson('Sure!\n```json\n{"say":"a {b}","call":null}\n```')).toEqual({ say: 'a {b}', call: null })
    expect(extractJson('no json')).toBeUndefined()
  })
})

describe('settings precedence', () => {
  it('default → config → group → repo', () => {
    const def = { kind: 'docs', defaults: { enabled: true, delivery: 'push', auto_submit: true, armed: true, cadence_days: 7 } } as unknown as CheckDef
    const config = configSchema.parse({ checks: { docs: { delivery: 'pr' } } })
    const s = resolveSettings(def, config, { checks: { docs: { armed: false } } }, { checks: { docs: { delivery: 'branch' } } })
    expect(s).toMatchObject({ delivery: 'branch', armed: false, auto_submit: true, cadence_days: 7 })
    // No check is locked to `report`: a legacy `fixable: false` is ignored.
    const legacy = resolveSettings({ ...def, fixable: false } as unknown as CheckDef, config, {}, { checks: { docs: { delivery: 'pr' } } })
    expect(legacy.delivery).toBe('pr')
  })
})

describe('reconcile', () => {
  it('links repeats, keeps dismissals until the file changes, and retires what a full round no longer sees', async () => {
    const repo = tmp()
    sh(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'README.md'), 'v1\n')
    sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'one')
    const c1 = sh(repo, 'rev-parse', 'HEAD')
    const db = openDb(join(tmp(), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT INTO groups (id, name) VALUES ('default','default')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','x','main','now')").run()
    const rec = (title: string, anchor = 'README.md') => ({ category: 'stale-readme', anchor, title, body: '', severity: 'minor' as const })
    // Detector-only semantics: one full round without a finding retires it (a review needs two, below).
    const base = { repo: 'f~r', check: 'docs', revision: 1, cadenceDays: 7, sensitive: false, worktree: repo, deterministic: true }
    const r1 = await reconcile(db, { ...base, roundId: 'r1', scope: 'full', commit: c1, recorded: [rec('old command'), rec('other', 'docs/x.md')] })
    expect(r1.created).toBe(2)
    const r2 = await reconcile(db, { ...base, roundId: 'r2', scope: 'full', commit: c1, recorded: [rec('old command, reworded')] })
    expect(r2.created).toBe(0)
    expect(r2.updated).toBe(1)
    expect(r2.gone).toBe(1)
    const id = r2.ids[0]!
    dismiss(db, id, 'intentional', 'test')
    const r3 = await reconcile(db, { ...base, roundId: 'r3', scope: 'diff', commit: c1, recorded: [rec('old command')] })
    expect(r3.stillDismissed).toBe(1)
    expect(getFinding(db, id)!.state).toBe('dismissed')
    mkdirSync(join(repo, 'docs'), { recursive: true })
    writeFileSync(join(repo, 'README.md'), 'v2\n')
    sh(repo, 'commit', '-qam', 'two')
    const c2 = sh(repo, 'rev-parse', 'HEAD')
    const r4 = await reconcile(db, { ...base, roundId: 'r4', scope: 'diff', commit: c2, recorded: [rec('old command')] })
    expect(r4.reopened).toBe(1)
    expect(getFinding(db, id)!.state).toBe('open')
    // A detector that could not look at an anchor (the registry failed) does not retire its finding.
    const r5 = await reconcile(db, { ...base, roundId: 'r5', scope: 'full', commit: c2, recorded: [], unchecked: ['README.md'] })
    expect(r5.gone).toBe(0)
    expect(getFinding(db, id)!.state).toBe('open')
    const r6 = await reconcile(db, { ...base, roundId: 'r6', scope: 'full', commit: c2, recorded: [] })
    expect(r6.gone).toBe(1)
  })
  it('retires a finding a probe raised once a full round no longer sees it', async () => {
    const repo = tmp()
    sh(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'README.md'), 'v1\n')
    sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'one')
    const c1 = sh(repo, 'rev-parse', 'HEAD')
    const db = openDb(join(tmp(), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','x','main','now')").run()
    const base = { repo: 'f~r', check: 'docs', revision: 1, cadenceDays: 7, sensitive: false, worktree: repo, commit: c1 }
    const rec = { category: 'stale-readme', anchor: 'README.md', title: 'old command', body: '', severity: 'minor' as const }
    // A probe is diff-sized and raises its finding as a lead (§6.6).
    const p = await reconcile(db, { ...base, roundId: 'p1', scope: 'diff', recorded: [rec], source: { kind: 'lead', ref: 'f_parent' } })
    const id = p.ids[0]!
    expect(getFinding(db, id)!.source).toBe('lead')
    // A review's finding survives one missed full round, and is gone after the second (§6.2).
    const r = await reconcile(db, { ...base, roundId: 'r1', scope: 'full', recorded: [] })
    expect(r).toMatchObject({ gone: 0, missed: 1 })
    expect(getFinding(db, id)!.state).toBe('open')
    const r2 = await reconcile(db, { ...base, roundId: 'r2', scope: 'full', recorded: [] })
    expect(r2.gone).toBe(1)
    expect(getFinding(db, id)!.state).toBe('gone')
  })

  it("keeps a review's finding through one missed full round; raising it resets the count; its return is recorded", async () => {
    const repo = tmp()
    sh(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'README.md'), 'v1\n')
    sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'one')
    const c1 = sh(repo, 'rev-parse', 'HEAD')
    const db = openDb(join(tmp(), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','x','main','now')").run()
    const base = { repo: 'f~r', check: 'docs', revision: 1, cadenceDays: 7, sensitive: false, worktree: repo, commit: c1, scope: 'full' as const }
    const rec = { category: 'stale-readme', anchor: 'README.md', title: 'old command', body: '', severity: 'minor' as const }
    const id = (await reconcile(db, { ...base, roundId: 'r1', recorded: [rec] })).ids[0]!
    expect(await reconcile(db, { ...base, roundId: 'r2', recorded: [] })).toMatchObject({ gone: 0, missed: 1 })
    // Raised again: the miss is forgotten, so the next miss is a first one again.
    await reconcile(db, { ...base, roundId: 'r3', recorded: [rec] })
    expect(getFinding(db, id)!.missed).toBe(0)
    expect(await reconcile(db, { ...base, roundId: 'r4', recorded: [] })).toMatchObject({ gone: 0, missed: 1 })
    expect(await reconcile(db, { ...base, roundId: 'r5', recorded: [] })).toMatchObject({ gone: 1, missed: 0 })
    expect(getFinding(db, id)!.state).toBe('gone')
    // Coming back from gone is a reopen on record, so lamps that settle and unsettle can be counted.
    const back = await reconcile(db, { ...base, roundId: 'r6', recorded: [rec] })
    expect(back.reopened).toBe(1)
    expect(getFinding(db, id)!.state).toBe('open')
    expect(lastDecision(db, id)).toMatchObject({ decision: 'reopen', by: 'rule', rationale: 'Raised again after it was gone.' })
  })

  it('forgets the misses of a deferral raised again on the same facts', async () => {
    const repo = tmp()
    sh(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'README.md'), 'v1\n')
    sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'one')
    const c1 = sh(repo, 'rev-parse', 'HEAD')
    const db = openDb(join(tmp(), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','x','main','now')").run()
    const base = { repo: 'f~r', check: 'docs', revision: 1, cadenceDays: 7, sensitive: false, worktree: repo, commit: c1, scope: 'full' as const }
    const rec = { category: 'stale-readme', anchor: 'README.md', title: 'old command', body: '', severity: 'minor' as const }
    const id = (await reconcile(db, { ...base, roundId: 'r1', recorded: [rec] })).ids[0]!
    // Deferred on this input and revision: raising it again holds the deferral (invariant 12).
    decide(db, { id, decision: 'defer', by: 'arbiter', actor: 'arbiter', rationale: 'later', checkRevision: 1 })
    expect(await reconcile(db, { ...base, roundId: 'r2', recorded: [] })).toMatchObject({ gone: 0, missed: 1 })
    expect(await reconcile(db, { ...base, roundId: 'r3', recorded: [rec] })).toMatchObject({ held: 1, reopened: 0 })
    expect(getFinding(db, id)!.missed).toBe(0)
    // So the next miss is a first one again, and the deferral is not retired.
    expect(await reconcile(db, { ...base, roundId: 'r4', recorded: [] })).toMatchObject({ gone: 0, missed: 1 })
    expect(getFinding(db, id)!.state).toBe('deferred')
  })

  it('does not revive a deferral that waits only for a date on age alone; one behind another condition still does (R6)', async () => {
    const repo = tmp()
    sh(repo, 'init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'README.md'), 'v1\n')
    writeFileSync(join(repo, 'b.md'), 'v1\n')
    sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', 'one')
    const c1 = sh(repo, 'rev-parse', 'HEAD')
    const db = openDb(join(tmp(), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','x','main','now')").run()
    const base = { repo: 'f~r', check: 'docs', revision: 1, cadenceDays: 7, sensitive: false, worktree: repo, commit: c1, scope: 'full' as const }
    const a = { category: 'stale-readme', anchor: 'README.md', title: 'a', body: '', severity: 'minor' as const }
    const b = { category: 'stale-readme', anchor: 'b.md', title: 'b', body: '', severity: 'minor' as const }
    const [ida, idb] = (await reconcile(db, { ...base, roundId: 'r1', recorded: [a, b] })).ids
    decide(db, { id: ida!, decision: 'defer', by: 'arbiter', actor: 'arbiter', rationale: 'later', until: { date: '2020-01-01' }, checkRevision: 1 })
    decide(db, { id: idb!, decision: 'defer', by: 'arbiter', actor: 'arbiter', rationale: 'later', until: { capacity: true, date: '2020-01-01' }, checkRevision: 1 })
    // Both decisions are older than the cadence.
    db.prepare("UPDATE decisions SET at = '2020-01-01T00:00:00.000Z' WHERE decision = 'defer'").run()
    const r = await reconcile(db, { ...base, roundId: 'r2', recorded: [a, b] })
    expect(r).toMatchObject({ held: 1, reopened: 1 })
    expect(getFinding(db, ida!)!.state).toBe('deferred')
    expect(getFinding(db, idb!)!.state).toBe('open')
    // What it is about changed: it comes back.
    writeFileSync(join(repo, 'README.md'), 'v2\n')
    sh(repo, 'commit', '-qam', 'two')
    const c2 = sh(repo, 'rev-parse', 'HEAD')
    expect((await reconcile(db, { ...base, commit: c2, roundId: 'r3', recorded: [a] })).reopened).toBe(1)
    expect(lastDecision(db, ida!)!.rationale).toBe('Raised again: what it is about changed.')
  })
})

describe('admin MCP', () => {
  it('may reject an undelivered proposal, never a delivered one, and still cannot approve', async () => {
    const { ADMIN_TOOLS, adminTool } = await import('./tools/admin.js')
    const mcp = ADMIN_TOOLS.filter((t) => t.scope === 'both').map((t) => t.name)
    expect(mcp).toContain('reject_proposal')
    for (const decisive of ['approve_proposal', 'merge_branch', 'revert_push', 'give_standing_answer']) expect(mcp).not.toContain(decisive)
    const db = openDb(join(tmp(), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','x','main','now')").run()
    db.prepare("INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, state, input_hash, first_round, last_round, created_at, updated_at) VALUES ('f1','f~r','patterns','fp','c','a.ts','t','','minor','proposed','h','r0','r0','now','now')").run()
    const proposal = (id: string, state: string) =>
      db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, head_sha, state, delivery, finding_ids, created_at, updated_at) VALUES (?, 'f~r', 'patterns', 'lamplighter/patterns/x', 'b', 'h', ?, 'push', '[\"f1\"]', 'now', 'now')").run(id, state)
    proposal('p_ready', 'ready')
    proposal('p_sent', 'submitted')
    db.prepare("UPDATE findings SET proposal_id = 'p_ready' WHERE id = 'f1'").run()
    const app = { db, config: { current: configSchema.parse({}) } } as unknown as import('./context.js').App
    const reject = adminTool('reject_proposal')!
    await expect(reject.run(app, { id: 'p_sent', reason: 'not this one' } as never, 'mcp')).rejects.toThrow(/Activity/)
    expect((db.prepare("SELECT state FROM proposals WHERE id = 'p_sent'").get() as { state: string }).state).toBe('submitted')
    expect(await reject.run(app, { id: 'p_ready', reason: 'a broader fix is coming' } as never, 'mcp')).toEqual({ id: 'p_ready', state: 'rejected' })
    // Its finding stays wanted (admitted), blocked until its input changes.
    expect(db.prepare("SELECT state, blocked_input FROM findings WHERE id = 'f1'").get()).toEqual({ state: 'admitted', blocked_input: 'h' })
  })
})

describe('hourly budget', () => {
  it('counts only the last hour, and delivers a capped auto-submit once the hour allows', async () => {
    const { deliveriesThisHour, retryAutoSubmits } = await import('./delivery/index.js')
    const { sessionsThisHour } = await import('./scheduler/index.js')
    const db = openDb(join(tmp(), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','x','main','now')").run()
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
    for (const at of [ago(90), ago(20), ago(5)]) {
      db.prepare("INSERT INTO events (at, level, code, message) VALUES (?, 'info', 'DELIVERED', 'x')").run(at)
      db.prepare('INSERT INTO usage (at, agent) VALUES (?, 1)').run(at)
    }
    db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, head_sha, state, delivery, finding_ids, auto_waiting, validation, created_at, updated_at) VALUES ('p1', 'f~r', 'docs', 'lamplighter/docs/x', 'b', 'h', 'ready', 'push', '[]', 1, ?, 'now', 'now')").run(JSON.stringify({ mechanical: { ran: true } }))
    const app = { db, config: { current: configSchema.parse({}) } } as unknown as import('./context.js').App
    expect(deliveriesThisHour(app)).toBe(2)
    expect(sessionsThisHour(app)).toBe(2)
    const waiting = () => (db.prepare("SELECT auto_waiting FROM proposals WHERE id = 'p1'").get() as { auto_waiting: number }).auto_waiting
    const items = () => db.prepare("SELECT body FROM activity WHERE kind = 'proposal-ready' AND ref_id = 'p1' AND state = 'open'").all() as { body: string }[]
    await retryAutoSubmits(app)
    expect(waiting()).toBe(1)
    // Held only by the cap, it delivers itself later: nothing waits on a person.
    expect(items()).toEqual([])
    // Once a delivery ages out of the hour, the tick tries it (here the push itself fails, so it stays ready for a person).
    db.prepare("DELETE FROM events WHERE code = 'DELIVERED' AND at > ?").run(ago(10))
    await retryAutoSubmits(app)
    expect(waiting()).toBe(0)
    expect(db.prepare("SELECT code FROM events WHERE code = 'DELIVERY_FAILED'").get()).toBeTruthy()
    // Now it is a person's, asked once.
    expect(items()).toHaveLength(1)
    expect(items()[0]!.body).toContain('auto-submit failed')
  })

  it('counts tokens in and out over the last hour, and a session without counts as a fixed cost', async () => {
    const { tokensThisHour, UNREPORTED_SESSION_TOKENS } = await import('./scheduler/index.js')
    const db = openDb(join(tmp(), 'db.sqlite'))
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
    const use = db.prepare('INSERT INTO usage (at, agent, tokens_in, tokens_out) VALUES (?, ?, ?, ?)')
    use.run(ago(90), 1, 900_000, 1_000) // older than the hour
    use.run(ago(30), 1, 400_000, 20_000)
    use.run(ago(10), 1, 100_000, null)
    use.run(ago(5), 1, null, null) // a driver that reports no usage
    use.run(ago(5), 0, 50_000, 0) // not an agent session
    const app = { db, config: { current: configSchema.parse({}) } } as unknown as import('./context.js').App
    expect(tokensThisHour(app)).toBe(420_000 + 100_000 + UNREPORTED_SESSION_TOKENS)
  })

  it('replaces the old session budget key in config.yaml with the token budget', async () => {
    const { ConfigStore } = await import('./config/index.js')
    const file = join(tmp(), 'config.yaml')
    writeFileSync(file, 'schedule:\n  slots: 2\n  sessions_per_hour: 6  # old\n')
    const store = new ConfigStore(file, { seed: {} } as unknown as import('./env.js').Env)
    expect(store.current.schedule.tokens_per_hour).toBe(5_000_000)
    const text = readFileSync(file, 'utf8')
    expect(text).not.toContain('sessions_per_hour')
    expect(text).toContain('tokens_per_hour: 5000000')
    expect(text).toContain('slots: 2')
  })
})

describe('mirrors', () => {
  it('let rounds of one repo fetch and check out at the same moment', async () => {
    const { Mirrors } = await import('./repos/mirror.js')
    const origin = tmp()
    sh(origin, 'init', '-q', '-b', 'main')
    writeFileSync(join(origin, 'README.md'), 'v1\n')
    sh(origin, 'add', '-A'); sh(origin, 'commit', '-qm', 'one')
    const head = sh(origin, 'rev-parse', 'HEAD')
    const data = tmp()
    const db = openDb(join(data, 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r',?,'main','now')").run(origin)
    const repo = db.prepare("SELECT * FROM repos WHERE key = 'f~r'").get() as import('./repos/registry.js').RepoRow
    const m = new Mirrors(db, data)
    await m.fetch(repo) // the mirror already exists, so the next fetches take the existing-clone branch (get-url check only)
    // Checks start together, as a "run every check" does: each fetches, then checks out.
    const runs = await Promise.all(Array.from({ length: 4 }, async (_, i) => {
      const sha = await m.fetch(repo)
      const wt = await m.addWorktree(repo, `s${i}`, sha)
      const seen = readFileSync(join(wt, 'README.md'), 'utf8')
      await m.removeWorktree(repo, wt)
      return { sha, seen }
    }))
    expect(runs.every((r) => r.sha === head && r.seen === 'v1\n')).toBe(true)
    // A failure on one operation does not wedge the ones queued behind it.
    await expect(m.addWorktree(repo, 'bad', 'not-a-sha')).rejects.toThrow()
    expect(await m.fetch(repo)).toBe(head)
  }, 120_000)
})

describe('forge REST clients', () => {
  const row = (kind: 'github' | 'gitea', base: string | null): ForgeRow => ({ id: kind, kind, name: kind, base_url: base, webhook_secret: null, created_at: '' })
  const cred: CredentialRow = { id: 'c', forge_id: 'f', label: 'c', username: 'u', token: 't', token_set_at: null, auth_json: null, commit_name: null, commit_email: null, is_default: 1, created_at: '' }
  it('Gitea opens a labelled PR', async () => {
    const seen: string[] = []
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push(`${init.method} ${new URL(url).pathname}`)
      expect((init.headers as Record<string, string>).authorization).toBe('token t')
      const p = new URL(url).pathname
      const body = p.endsWith('/labels') && init.method === 'GET' ? [] : p.endsWith('/labels') ? { id: 7 } : { number: 3, html_url: 'http://g/pr/3' }
      if (p.endsWith('/pulls')) expect(JSON.parse(init.body as string).labels).toEqual([7])
      return new Response(JSON.stringify(body), { status: 200 })
    }) as unknown as typeof fetch
    const pr = await new GiteaForge(row('gitea', 'http://g'), cred, fetchImpl).openPr('o', 'r', { head: 'lamplighter/x/y', base: 'main', title: 't', body: 'b' })
    expect(pr).toEqual({ number: 3, url: 'http://g/pr/3' })
    expect(seen).toEqual(['GET /api/v1/repos/o/r/labels', 'POST /api/v1/repos/o/r/labels', 'POST /api/v1/repos/o/r/pulls'])
  })
  it('GitHub reads visibility and PR state', async () => {
    const fetchImpl = (async (url: string) => {
      const p = new URL(url).pathname
      const body = p.endsWith('/pulls/9') ? { state: 'closed', merged: true } : { name: 'r', owner: { login: 'o' }, default_branch: 'dev', private: false, clone_url: 'x' }
      return new Response(JSON.stringify(body), { status: 200 })
    }) as unknown as typeof fetch
    const gh = new GitHubForge(row('github', null), cred, fetchImpl)
    expect(await gh.repoInfo('o', 'r')).toMatchObject({ defaultBranch: 'dev', visibility: 'public' })
    expect(await gh.prState('o', 'r', 9)).toBe('merged')
    expect(gh.gitAuth()['http.extraHeader']).toMatch(/^Authorization: Basic /)
  })
})

describe('forge credentials and write access', () => {
  const setup = () => {
    const db = openDb(join(tmp(), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('github','github','GitHub','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    const addRepo = (owner: string, name: string) =>
      db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, visibility, created_at) VALUES (?, 'github', 'default', ?, ?, 'x', 'main', 'public', 'now')").run(`github~${owner}/${name}`, owner, name)
    addRepo('o', 'r')
    const app = { db, config: { current: configSchema.parse({}) } } as unknown as import('./context.js').App
    const repoRow = (key = 'github~o/r') => db.prepare('SELECT * FROM repos WHERE key = ?').get(key) as { forge_id: string; owner: string; name: string; group_id: string; credential_id: string | null }
    return { db, app, addRepo, repoRow }
  }
  /**
   * GitHub as seen by each token: `who` maps a token to its account and, per `owner/name`, whether
   * the account may push and whether the token was given Contents. Anything else is a 404.
   */
  const fakeGitHub = (who: Record<string, { login: string; id: number; repos: Record<string, [accountPush: boolean, contents: boolean]> }>) =>
    (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
      const token = ((init?.headers as Record<string, string> | undefined)?.authorization ?? '').replace(/^Bearer /, '')
      const me = who[token]
      if (!me) return json(401, { message: 'Bad credentials' })
      if (path === '/user') return json(200, { login: me.login, id: me.id })
      const m = /^\/repos\/([^/]+\/[^/]+)(\/git\/blobs)?$/.exec(path)
      const grant = m ? me.repos[m[1]!] : undefined
      if (!grant) return json(404, { message: 'Not Found' })
      const [owner, name] = m![1]!.split('/')
      if (!m![2]) return json(200, { permissions: { push: grant[0] }, owner: { login: owner }, name, default_branch: 'main', private: false, clone_url: `https://github.com/${m![1]}.git` })
      return grant[1] ? json(422, { message: 'Invalid request' }) : json(403, { message: 'Resource not accessible by personal access token' })
    }) as typeof fetch
  const openAlerts = (db: ReturnType<typeof setup>['db']) => (db.prepare("SELECT COUNT(*) AS n FROM activity WHERE kind = 'alert' AND state = 'open'").get() as { n: number }).n

  it('normalizes a pasted token and refuses what is not one', async () => {
    const { normalizeToken } = await import('./forges/auth.js')
    expect(normalizeToken('  github_pat_abc \n')).toBe('github_pat_abc')
    expect(() => normalizeToken('two words')).toThrow(/one word/)
    expect(() => normalizeToken('')).toThrow(/required|empty/)
  })

  it('blocks fixing without a token, and until the token may push to the repo', async () => {
    const { addCredential, forgeView } = await import('./forges/auth.js')
    const { setCredentialToken, writeAccess, deliveryBlocker, commitIdentity } = await import('./repos/access.js')
    const { forgeRow } = await import('./forges/index.js')
    const { db, app, repoRow } = setup()
    expect(writeAccess(app, repoRow())).toMatchObject({ ok: false, why: expect.stringMatching(/no credential/) })
    const bot = addCredential(app, 'github', { label: 'Bot' })
    expect(bot.is_default).toBe(1) // the forge's first credential is its default
    expect(writeAccess(app, repoRow())).toMatchObject({ ok: false, why: expect.stringMatching(/no token/) })

    const real = globalThis.fetch
    try {
      globalThis.fetch = fakeGitHub({ pat_x: { login: 'bot', id: 42, repos: { 'o/r': [true, false] } } })
      const failing = await setCredentialToken(app, bot.id, 'pat_x', 'test')
      expect(failing.state).toBe('ok') // the token works; it just cannot write here
      expect(writeAccess(app, repoRow())).toMatchObject({ ok: false, why: expect.stringMatching(/Contents/) })
      expect(deliveryBlocker(app, repoRow())).toMatch(/Contents/)
      expect(openAlerts(db)).toBe(1) // one alert per forge

      globalThis.fetch = fakeGitHub({ pat_y: { login: 'bot', id: 42, repos: { 'o/r': [true, true] } } })
      await setCredentialToken(app, bot.id, 'pat_y', 'test')
      expect(writeAccess(app, repoRow()).ok).toBe(true)
      expect(deliveryBlocker(app, repoRow())).toBeUndefined()
      expect(openAlerts(db)).toBe(0)
      // The default identity gives way to the token account's noreply address.
      expect(commitIdentity(app, repoRow())).toEqual({ name: 'Lamplighter', email: '42+bot@users.noreply.github.com' })

      globalThis.fetch = fakeGitHub({ pat_z: { login: 'bot', id: 42, repos: { 'o/r': [false, true] } } })
      await setCredentialToken(app, bot.id, 'pat_z', 'test')
      expect(writeAccess(app, repoRow())).toMatchObject({ ok: false, why: expect.stringMatching(/account cannot push/) })

      globalThis.fetch = fakeGitHub({})
      const refused = await setCredentialToken(app, bot.id, 'pat_gone', 'test')
      expect(refused).toMatchObject({ state: 'failing', problems: [expect.stringMatching(/refused the token/)] })
    } finally {
      globalThis.fetch = real
    }
    // Tokens never leave the server: the view the Settings page gets has no token in it.
    expect(JSON.stringify(forgeView(db, forgeRow(db, 'github')))).not.toMatch(/pat_/)
  })

  it('checks write access to a repo added from the admin MCP or the chat at once', async () => {
    const { addCredential } = await import('./forges/auth.js')
    const { setCredentialToken, writeAccess } = await import('./repos/access.js')
    const { adminTool } = await import('./tools/admin.js')
    const { db, app, repoRow } = setup()
    const bot = addCredential(app, 'github', { label: 'Bot' })
    const real = globalThis.fetch
    try {
      globalThis.fetch = fakeGitHub({ pat_x: { login: 'bot', id: 42, repos: { 'o/r': [true, true], 'o/new': [true, true] } } })
      await setCredentialToken(app, bot.id, 'pat_x', 'test')
      const withPoll = { ...app, pollNow: async () => undefined } as typeof app
      await adminTool('add_repo')!.run(withPoll, { forge_id: 'github', owner: 'o', name: 'new', line: 'main', visibility: 'public' } as never, 'mcp')
      // Not left "not checked yet" until the next periodic check: fixing may start right away.
      await vi.waitFor(() => expect(writeAccess(app, repoRow('github~o/new')).ok).toBe(true))
    } finally {
      globalThis.fetch = real
    }
  })

  it('gives each repo the credential that may push there, unless one is pinned', async () => {
    const { addCredential, credentialFor, patchCredential } = await import('./forges/auth.js')
    const { setCredentialToken, writeAccess, commitIdentity } = await import('./repos/access.js')
    const { db, app, addRepo, repoRow } = setup()
    addRepo('acme', 'site')
    const me = addCredential(app, 'github', { label: 'Me' })
    const org = addCredential(app, 'github', { label: 'Acme org', commit_name: 'Acme Bot', commit_email: 'bot@acme.example' })
    const real = globalThis.fetch
    try {
      // One fine-grained token per resource owner: neither reaches the other's repos.
      globalThis.fetch = fakeGitHub({
        pat_me: { login: 'me', id: 1, repos: { 'o/r': [true, true] } },
        pat_org: { login: 'me', id: 1, repos: { 'acme/site': [true, true] } },
      })
      await setCredentialToken(app, me.id, 'pat_me', 'test')
      await setCredentialToken(app, org.id, 'pat_org', 'test')
      const mine = repoRow('github~o/r')
      const theirs = repoRow('github~acme/site')
      expect(credentialFor(db, mine)).toMatchObject({ cred: { id: me.id }, via: 'auto' })
      expect(credentialFor(db, theirs)).toMatchObject({ cred: { id: org.id }, via: 'auto' })
      expect(writeAccess(app, mine).ok && writeAccess(app, theirs).ok).toBe(true)
      expect(openAlerts(db)).toBe(0) // a token that cannot reach the other owner is not a fault
      // Each credential signs its own commits; one without a name of its own uses the global one.
      expect(commitIdentity(app, theirs)).toEqual({ name: 'Acme Bot', email: 'bot@acme.example' })
      expect(commitIdentity(app, mine)).toEqual({ name: 'Lamplighter', email: '1+me@users.noreply.github.com' })

      // A pin wins over auto, even when it cannot push — and says so.
      db.prepare('UPDATE repos SET credential_id = ? WHERE key = ?').run(me.id, 'github~acme/site')
      expect(credentialFor(db, repoRow('github~acme/site'))).toMatchObject({ cred: { id: me.id }, via: 'repo' })
      expect(writeAccess(app, repoRow('github~acme/site'))).toMatchObject({ ok: false, why: expect.stringMatching(/pinned on the repository/) })
      // A group pin applies below the repo's own.
      db.prepare('UPDATE repos SET credential_id = NULL').run()
      db.prepare("UPDATE groups SET credential_id = ? WHERE id = 'default'").run(org.id)
      expect(credentialFor(db, repoRow('github~o/r'))).toMatchObject({ cred: { id: org.id }, via: 'group' })
      db.prepare("UPDATE groups SET credential_id = NULL WHERE id = 'default'").run()

      // A repo nobody can push to names what every credential answered.
      addRepo('elsewhere', 'x')
      await setCredentialToken(app, me.id, 'pat_me', 'test')
      expect(writeAccess(app, repoRow('github~elsewhere/x'))).toMatchObject({ ok: false, why: expect.stringMatching(/no GitHub credential may push.*Me.*Acme org/) })
      expect(openAlerts(db)).toBe(1)
      // Making another credential the default moves the fallback, not the auto choices.
      patchCredential(app, org.id, { is_default: true })
      expect(credentialFor(db, repoRow('github~elsewhere/x'))).toMatchObject({ cred: { id: org.id }, via: 'default' })
      expect(credentialFor(db, repoRow('github~o/r'))).toMatchObject({ cred: { id: me.id }, via: 'auto' })
    } finally {
      globalThis.fetch = real
    }
  })
})
