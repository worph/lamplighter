import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { listItems } from './activity/index.js'
import { dismissReport } from './admission/index.js'
import { Checks } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { AUTO_PUSH_MAX_FILES, AUTO_PUSH_MAX_LINES, diffStats, getProposal, judgeLanding, landingOf } from './delivery/index.js'
import { getFinding } from './findings/index.js'
import { narrow } from './repos/inrepo.js'
import { Mirrors } from './repos/mirror.js'
import type { RepoRow } from './repos/registry.js'
import { validate } from './sessions/engine.js'
import { SessionRegistry } from './sessions/session.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-auto-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))

const patchOf = (files: { path: string; lines: number }[]) =>
  files.map((f) => `diff --git a/${f.path} b/${f.path}\n--- a/${f.path}\n+++ b/${f.path}\n@@ -1 +1 @@\n${'+x\n'.repeat(f.lines)}`).join('')

describe('delivery auto: how a validated fix lands (§9.2)', () => {
  const small = diffStats(patchOf([{ path: 'README.md', lines: 10 }]))

  it('counts files and changed lines, leaving lockfiles out', () => {
    const s = diffStats(patchOf([{ path: 'src/a.ts', lines: 4 }, { path: 'package-lock.json', lines: 5000 }, { path: 'sub/yarn.lock', lines: 900 }]))
    expect(s).toEqual({ files: 1, lines: 4, truncated: false })
  })

  it('counts changed lines whose content starts with "-- " or "++ " inside a hunk', () => {
    const patch = 'diff --git a/m.sql b/m.sql\n--- a/m.sql\n+++ b/m.sql\n@@ -1,3 +1,2 @@\n--- a comment\n-x\n+++ y\n keep\n'
    expect(diffStats(patch)).toEqual({ files: 1, lines: 3, truncated: false })
  })

  it('follows the validator: push, review (a PR, a branch on bare git), report', () => {
    expect(judgeLanding({ landing: 'push', why: 'a plain typo fix' }, small, 'github').delivery).toBe('push')
    expect(judgeLanding({ landing: 'review', why: 'changes the public API' }, small, 'gitea').delivery).toBe('pr')
    expect(judgeLanding({ landing: 'review', why: 'changes the public API' }, small, 'git').delivery).toBe('branch')
    const r = judgeLanding({ landing: 'report', why: 'rewrites the scheduler' }, small, 'github')
    expect(r).toMatchObject({ verdict: 'report', delivery: 'report', why: 'rewrites the scheduler' })
  })

  it('no verdict is a doubt: a person reviews it', () => {
    expect(judgeLanding(undefined, small, 'github')).toMatchObject({ verdict: 'none', delivery: 'pr' })
  })

  it('never pushes a large diff, whatever the validator says', () => {
    const lines = diffStats(patchOf([{ path: 'a.ts', lines: AUTO_PUSH_MAX_LINES + 1 }]))
    expect(judgeLanding({ landing: 'push', why: 'a long rename' }, lines, 'github')).toMatchObject({ verdict: 'push', delivery: 'pr', capped: expect.stringMatching(/lines changed/) })
    const files = diffStats(patchOf(Array.from({ length: AUTO_PUSH_MAX_FILES + 1 }, (_, i) => ({ path: `f${i}.ts`, lines: 1 }))))
    expect(judgeLanding({ landing: 'push', why: 'one import per file' }, files, 'git')).toMatchObject({ delivery: 'branch', capped: expect.stringMatching(/files changed/) })
    expect(judgeLanding({ landing: 'push', why: 'x'.repeat(10) }, { ...small, truncated: true }, 'github').delivery).toBe('pr')
  })

  it('ranks between pr and push for a repository narrowing it (§5.4)', () => {
    const op = { enabled: true, auto_submit: true, armed: true, cadence_days: 1, admission: 'arbiter' as const, lean: 'admit' as const }
    expect(narrow({ ...op, delivery: 'push' }, { delivery: 'auto' }).settings.delivery).toBe('auto')
    expect(narrow({ ...op, delivery: 'auto' }, { delivery: 'pr' }).settings.delivery).toBe('pr')
    const wider = narrow({ ...op, delivery: 'auto' }, { delivery: 'push' })
    expect(wider.settings.delivery).toBe('auto')
    expect(wider.ignored.map((i) => i.key)).toEqual(['delivery'])
    expect(narrow({ ...op, delivery: 'pr' }, { delivery: 'auto' }).settings.delivery).toBe('pr')
  })
})

type Msg = { role: string; content?: string | null }
const call = (name: string, args: unknown) => ({
  choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: `${name}-${Math.random()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
})

/** A scripted validator: its answer to the n-th turn (n = tool results it has seen so far). */
function fakeValidator(script: (n: number, messages: Msg[]) => unknown) {
  const prompts: string[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const messages = (JSON.parse(body) as { messages: Msg[] }).messages
      const n = messages.filter((m) => m.role === 'tool').length
      if (n === 0) prompts.push(messages.map((m) => m.content ?? '').join('\n'))
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(script(n, messages)))
    })
  })
  return { server, prompts }
}

/** Judge, then finish. */
const judging = (landing: 'push' | 'review' | 'report', why: string) => (n: number) =>
  n === 0 ? call('judge_landing', { landing, why }) : call('finish', { summary: 'The change is correct.' })

/** A bare-git repo, a docs finding and a validating proposal with delivery auto that edits README.md. */
async function setup(model: ReturnType<typeof fakeValidator>, opts: { delivery?: string; guidance?: string } = {}) {
  await new Promise<void>((r) => model.server.listen(0, '127.0.0.1', r))
  const port = (model.server.address() as { port: number }).port
  const origin = tmp()
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: origin, encoding: 'utf8' }).trim()
  g('init', '-q', '-b', 'main')
  writeFileSync(join(origin, 'README.md'), '# fx\n')
  g('add', '-A')
  g('commit', '-qm', 'base')
  const base = g('rev-parse', 'HEAD')
  writeFileSync(join(origin, 'README.md'), '# fx\n\nAccurate.\n')
  g('commit', '-qam', 'docs: fix')
  const head = g('rev-parse', 'HEAD')
  g('reset', '-q', '--hard', base)
  g('branch', '-q', 'keep', head)

  const data = tmp()
  const db = openDb(join(data, 'db.sqlite'))
  db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
  db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r',?,'main','now')").run(origin)
  const config = configSchema.parse({
    public_url: 'http://unused',
    inference: { driver: 'openai', url: `http://127.0.0.1:${port}/v1`, model: 'm', timeout_s: 60 },
    // A person approves: the test looks at what is offered, not at the push itself.
    checks: { docs: { delivery: 'auto', auto_submit: false } },
  })
  const app = { db, config: { current: config }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), sessions: new SessionRegistry(), kick: () => undefined } as unknown as App
  await app.mirrors.fetch(db.prepare("SELECT * FROM repos WHERE key = 'f~r'").get() as RepoRow)
  const patch = execFileSync('git', ['diff', base, head], { cwd: origin, encoding: 'utf8' })
  db.prepare("INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, state, input_hash, first_round, last_round, proposal_id, created_at, updated_at) VALUES ('f1', 'f~r', 'docs', 'fp1', 'stale', 'README.md', 't', '', 'minor', 'proposed', 'h', 'r0', 'r0', 'p1', 'now', 'now')").run()
  db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, head_sha, state, delivery, summary, patch, finding_ids, created_at, updated_at) VALUES ('p1', 'f~r', 'docs', 'lamplighter/docs/p1', ?, ?, 'validating', 'auto', 'docs: fix', ?, '[\"f1\"]', 'now', 'now')").run(base, head, patch)
  if (opts.delivery) db.prepare('UPDATE proposals SET delivery = ?').run(opts.delivery)
  if (opts.guidance) db.prepare('UPDATE findings SET guidance = ?').run(opts.guidance)
  return { app, db }
}


describe('delivery auto, end to end through validation', () => {
  const servers: Server[] = []
  afterAll(() => servers.forEach((s) => s.close()))
  const start = async (script: Parameters<typeof fakeValidator>[0], opts?: Parameters<typeof setup>[1]) => {
    const model = fakeValidator(script)
    servers.push(model.server)
    const env = await setup(model, opts)
    await validate(env.app, getProposal(env.db, 'p1')!, 'test')
    return { ...env, model }
  }

  it('the validator is told how to judge, and a plain fix is offered as a push', async () => {
    const { db, model } = await start(judging('push', 'one stale sentence, nothing to decide'))
    expect(model.prompts[0]).toMatch(/## How it lands/)
    const p = getProposal(db, 'p1')!
    expect(p.state).toBe('ready')
    expect(p.delivery).toBe('push')
    expect(landingOf(p)).toMatchObject({ verdict: 'push', delivery: 'push', stats: { files: 1, lines: 2 } })
    const item = listItems(db, { state: 'open' }).find((i) => i.ref_id === 'p1')!
    expect(item.kind).toBe('proposal-ready')
    expect(item.body).toMatch(/auto → push: one stale sentence/)
  })

  it('a design decision goes to review: a branch on bare git', async () => {
    const { db } = await start(judging('review', 'it picks one of two documented behaviours'))
    const p = getProposal(db, 'p1')!
    expect(p.delivery).toBe('branch')
    expect(p.state).toBe('ready')
  })

  it('an overhaul is reported, not delivered: findings wait blocked, a report item carries it', async () => {
    const { app, db } = await start(judging('report', 'it rewrites the whole docs tree'))
    const p = getProposal(db, 'p1')!
    expect(p.state).toBe('reported')
    expect(p.delivery).toBe('report')
    expect(p.error).toMatch(/judged an overhaul: it rewrites the whole docs tree/)
    const f = getFinding(db, 'f1')!
    expect(f).toMatchObject({ state: 'admitted', proposal_id: null, failed_by: 'p1' })
    expect(f.blocked_input).toBe(f.input_hash)
    const items = listItems(db, { state: 'open' })
    expect(items.map((i) => i.kind)).toEqual(['report'])
    expect(items[0]).toMatchObject({ ref_id: 'p1', ref_kind: 'proposal', check_kind: 'docs' })

    // Dismissing it dismisses the findings it held, and resolves the item.
    expect(dismissReport(app, 'p1', 'we will redo the docs by hand', 'operator').dismissed).toEqual(['f1'])
    expect(getFinding(db, 'f1')!.state).toBe('dismissed')
    expect(listItems(db, { state: 'open' })).toEqual([])
    expect(listItems(db, { state: 'resolved' })[0]).toMatchObject({ resolution: 'dismissed', reason: 'we will redo the docs by hand' })
    expect(() => dismissReport(app, 'p1', '', 'operator')).not.toThrow()
  })

  it('finish without a landing is refused until the validator judges', async () => {
    let refusal = ''
    const { db } = await start((n, messages) => {
      if (n === 1) refusal = messages.filter((m) => m.role === 'tool').at(-1)?.content ?? ''
      return n === 0 ? call('finish', { summary: 'Correct.' }) : n === 1 ? call('judge_landing', { landing: 'push', why: 'a plain one-line fix' }) : call('finish', { summary: 'Correct.' })
    })
    expect(refusal).toMatch(/call judge_landing first/)
    expect(getProposal(db, 'p1')!.delivery).toBe('push')
  })

  const note = 'Fix the client so uploads resume, and word the README to match'

  it("the validator sees a person's note, and what only the note allows goes to review, not to a push", async () => {
    const { db, model } = await start(judging('review', 'it changes code, which only the note allows'), { delivery: 'push', guidance: note })
    expect(model.prompts[0]).toMatch(/## What a person decided/)
    expect(model.prompts[0]).toContain(`[f1] ${note}`)
    const p = getProposal(db, 'p1')!
    expect(p).toMatchObject({ state: 'ready', delivery: 'branch' })
    expect(landingOf(p)).toMatchObject({ from: 'push', verdict: 'review' })
    expect(listItems(db, { state: 'open' }).find((i) => i.ref_id === 'p1')!.body).toMatch(/push → branch: it changes code/)
  })

  it('a noted fix the check allows anyway stays a push', async () => {
    const { db } = await start(judging('push', 'it only corrects the README'), { delivery: 'push', guidance: note })
    const p = getProposal(db, 'p1')!
    expect(p).toMatchObject({ state: 'ready', delivery: 'push' })
    expect(landingOf(p)).toBeUndefined()
  })

  it('a noted fix judged an overhaul goes to review: a person asked for it', async () => {
    const { db } = await start(judging('report', 'it rewrites the upload client'), { delivery: 'push', guidance: note })
    expect(getProposal(db, 'p1')!).toMatchObject({ state: 'ready', delivery: 'branch' })
  })

  it('a noted fix whose validator stops without a verdict goes to review, not to a push', async () => {
    // It reads a file, then answers in plain text: the session ends with no finish and no judge_landing.
    const text = { choices: [{ message: { role: 'assistant', content: 'The change looks correct.' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
    const { db } = await start((n) => (n === 0 ? call('read_file', { path: 'README.md' }) : text), { delivery: 'push', guidance: note })
    const p = getProposal(db, 'p1')!
    expect(p).toMatchObject({ state: 'ready', delivery: 'branch' })
    expect(landingOf(p)).toMatchObject({ from: 'push', verdict: 'none' })
  })

  it('a push without a note is not judged, and a gentler delivery is left alone', async () => {
    const finish = () => call('finish', { summary: 'The change is correct.' })
    const plain = await start(finish, { delivery: 'push' })
    expect(plain.model.prompts[0]).not.toMatch(/## (What a person decided|How it lands)/)
    expect(getProposal(plain.db, 'p1')!).toMatchObject({ state: 'ready', delivery: 'push' })
    const pr = await start(finish, { delivery: 'branch', guidance: note })
    expect(pr.model.prompts[0]).toMatch(/## What a person decided/)
    expect(pr.model.prompts[0]).not.toMatch(/## How it lands/)
    expect(getProposal(pr.db, 'p1')!).toMatchObject({ state: 'ready', delivery: 'branch' })
  })
})
