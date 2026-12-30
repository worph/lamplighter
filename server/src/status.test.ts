import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { addItem, listItems, openAlert, openCount, recoverJobAlerts, resolveAlerts, resolveItem } from './activity/index.js'
import { lamps, recordLamps, trimLampHistory } from './repos/lamps.js'
import { Checks } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { afterReady, failProposal } from './delivery/index.js'
import { decide, getFinding, reconcile, retryFinding, unblockFindings } from './findings/index.js'
import { Mirrors } from './repos/mirror.js'
import { getRepo } from './repos/registry.js'
import { FIX_RETRY_BACKOFF_MS, fixGate, lastAttempts, sweepFixes } from './sessions/engine.js'
import { authorPrompt } from './sessions/prompt.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-status-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))

/** A bare-git repo with a finished docs round, so its lamp has a verdict. */
function setup(config: Record<string, unknown> = {}) {
  const origin = tmp()
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: origin, encoding: 'utf8' }).trim()
  g('init', '-q', '-b', 'main')
  writeFileSync(join(origin, 'README.md'), '# fx\n')
  g('add', '-A')
  g('commit', '-qm', 'base')
  const data = tmp()
  const db = openDb(join(data, 'db.sqlite'))
  db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
  db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r',?,'main','now')").run(origin)
  db.prepare("INSERT INTO rounds (id, repo_key, check_kind, check_revision, kind, scope, head_sha, trigger, status, started_at) VALUES ('r0','f~r','docs',1,'round','full','abc','cadence','done','2026-12-01')").run()
  const app = {
    db, config: { current: configSchema.parse(config) }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), kick: () => undefined,
  } as unknown as App
  let n = 0
  const finding = (o: { blocked?: boolean; state?: string } = {}) => {
    const id = `f${++n}`
    db.prepare(
      `INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, sensitive, state, input_hash, blocked_input, first_round, last_round, source, created_at, updated_at)
       VALUES (?, 'f~r', 'docs', ?, 'c', ?, ?, '', 'minor', 0, ?, 'h', ?, 'r0', 'r0', 'round', ?, 'now')`,
    ).run(id, `fp_${id}`, `README.md#${id}`, `finding ${id}`, o.state ?? 'admitted', o.blocked ? 'h' : null, `2026-01-0${n}`)
    return id
  }
  const proposal = (id: string, findingIds: string[], state = 'validating') =>
    db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, state, delivery, finding_ids, created_at, updated_at) VALUES (?, 'f~r', 'docs', 'lamplighter/docs/x', 'abc', ?, 'push', ?, 'now', 'now')").run(id, state, JSON.stringify(findingIds))
  const reason = () => lamps(app, 'f~r').docs!.reason
  return { app, db, finding, proposal, reason, repo: () => getRepo(db, 'f~r') }
}

describe('the attention cap', () => {
  it('counts what waits on a person, not records of what landed or reports', () => {
    const { db } = setup()
    for (let i = 0; i < 6; i++) addItem(db, { kind: 'pushed', repo: 'f~r', title: `pushed ${i}` })
    addItem(db, { kind: 'report', repo: 'f~r', title: 'report' })
    expect(openCount(db, 'f~r')).toBe(0)
    addItem(db, { kind: 'proposal-ready', repo: 'f~r', title: 'approve me' })
    addItem(db, { kind: 'pr-open', repo: 'f~r', title: 'review me' })
    expect(openCount(db, 'f~r')).toBe(2)
  })

  it("a failed job's alert belongs to its repo and check", () => {
    const { db } = setup()
    openAlert(db, 'job.docs', 'A author job failed', 'boom', 'f~r')
    openAlert(db, 'job.docs', 'A author job failed', 'boom again', 'f~r')
    openAlert(db, 'inference.missing', 'Inference backend unreachable', 'x')
    const items = listItems(db, { state: 'open', repo: 'f~r' })
    expect(items).toHaveLength(1)
    expect(items[0]!.check_kind).toBe('docs')
    expect(openCount(db, 'f~r')).toBe(1)
    expect(listItems(db, { state: 'open', check: 'docs' }).map((i) => i.title)).toEqual(['A author job failed'])
  })

  it("a failed job's alert closes once the same job on the same check has since ended well", () => {
    const { db } = setup()
    const round = (id: string, check: string, kind: string, status: string, at: string) =>
      db.prepare("INSERT INTO rounds (id, repo_key, check_kind, check_revision, kind, scope, head_sha, trigger, status, started_at) VALUES (?, 'f~r', ?, 1, ?, 'full', 'abc', 'round', ?, ?)").run(id, check, kind, status, at)
    openAlert(db, 'job.docs', 'A author job failed', 'too big', 'f~r')
    openAlert(db, 'job.cve', 'A author job failed', 'too big', 'f~r')
    const at = listItems(db, { state: 'open' })[0]!.created_at
    const later = new Date(Date.parse(at) + 1000).toISOString()
    // A review round, another check's author, or a failed author does not end a docs author alert.
    round('ra', 'docs', 'round', 'done', later)
    round('rb', 'quality', 'author', 'done', later)
    round('rc', 'docs', 'author', 'failed', later)
    round('rd', 'cve', 'author', 'done', '2000-01-01')
    expect(recoverJobAlerts(db)).toBe(0)
    expect(openCount(db, 'f~r')).toBe(2)
    round('re', 'docs', 'author', 'done', later)
    expect(recoverJobAlerts(db)).toBe(1)
    const [cve] = listItems(db, { state: 'open', repo: 'f~r' })
    expect(cve!.check_kind).toBe('cve')
    expect(listItems(db, { state: 'resolved' })[0]).toMatchObject({ check_kind: 'docs', resolution: 'recovered' })
  })

  it('a later failure restarts the alert, so only a job that ended well after it closes it', () => {
    const { db } = setup()
    const round = (id: string, check: string, kind: string, status: string, at: string) =>
      db.prepare("INSERT INTO rounds (id, repo_key, check_kind, check_revision, kind, scope, head_sha, trigger, status, started_at) VALUES (?, 'f~r', ?, 1, ?, 'full', 'abc', 'round', ?, ?)").run(id, check, kind, status, at)
    // Author job N failed; author job N+1's round ended done, then its validation threw.
    openAlert(db, 'job.docs', 'A author job failed', 'job N', 'f~r')
    db.prepare("UPDATE activity SET created_at = '2020-01-01T00:00:00.000Z'").run()
    round('ra', 'docs', 'author', 'done', '2020-01-01T00:00:01.000Z')
    openAlert(db, 'job.docs', 'A author job failed', 'job N+1', 'f~r')
    // A round job failed, then an author job on the same check: the alert names the author job.
    openAlert(db, 'job.cve', 'A round job failed', 'round', 'f~r')
    openAlert(db, 'job.cve', 'A author job failed', 'author', 'f~r')
    round('rb', 'cve', 'round', 'done', new Date(Date.now() + 60_000).toISOString())
    expect(recoverJobAlerts(db)).toBe(0)
    expect(listItems(db, { state: 'open', repo: 'f~r' }).map((i) => [i.check_kind, i.title, i.body]).sort()).toEqual([
      ['cve', 'A author job failed', 'author'],
      ['docs', 'A author job failed', 'job N+1'],
    ])
  })

  it('box-wide alerts close by code, and a repo alert with the same code is left alone', () => {
    const { db } = setup()
    openAlert(db, 'inference.missing', 'Inference backend unreachable', 'x')
    openAlert(db, 'job.docs', 'A author job failed', 'x', 'f~r')
    expect(resolveAlerts(db, ['inference.missing', 'inference.auth'], 'recovered', 'answered')).toBe(1)
    expect(resolveAlerts(db, ['job.docs'], 'retried', 'by me')).toBe(0)
    expect(resolveAlerts(db, ['job.docs'], 'retried', 'by me', 'f~r')).toBe(1)
    expect(listItems(db, { state: 'open' })).toEqual([])
  })
})

describe('a failed fix blocks only what it was shown not to fix', () => {
  it('blockOnly blocks those findings and releases the rest', () => {
    const { app, finding, proposal } = setup()
    const a = finding()
    const b = finding()
    proposal('p1', [a, b])
    app.db.prepare("UPDATE findings SET state = 'proposed', proposal_id = 'p1' WHERE id IN (?, ?)").run(a, b)
    failProposal(app, 'p1', 'validation: still reported: a', { blockOnly: [a] })
    expect(getFinding(app.db, a)!.blocked_input).toBe('h')
    expect(getFinding(app.db, b)!.blocked_input).toBeNull()
    expect([getFinding(app.db, a)!.state, getFinding(app.db, b)!.state]).toEqual(['admitted', 'admitted'])
  })

  it('without blockOnly, a failure blocks every finding, and block: false none', () => {
    const { app, finding, proposal } = setup()
    const a = finding()
    proposal('p1', [a])
    app.db.prepare("UPDATE findings SET state = 'proposed', proposal_id = 'p1' WHERE id = ?").run(a)
    failProposal(app, 'p1', 'the line moved', { block: false })
    expect(getFinding(app.db, a)!.blocked_input).toBeNull()
    proposal('p2', [a])
    app.db.prepare("UPDATE findings SET state = 'proposed', proposal_id = 'p2' WHERE id = ?").run(a)
    failProposal(app, 'p2', 'validation: regressed')
    expect(getFinding(app.db, a)!.blocked_input).toBe('h')
  })
})

describe('why a lamp is not green', () => {
  it('lit when nothing admitted is left', () => {
    const { reason } = setup()
    expect(reason().code).toBe('lit')
  })

  it('the attention cap, with the items to review', () => {
    const { db, finding, reason } = setup()
    finding()
    for (let i = 0; i < 5; i++) addItem(db, { kind: 'alert', repo: 'f~r', ref: `job.x${i}`, title: 'x' })
    const r = reason()
    expect(r.code).toBe('cap')
    expect(r.action).toBe('review-items')
    expect(r.text).toMatch(/5 item\(s\).*cap 5/)
  })

  it('blocked findings, with when and why, and a retry that makes them eligible', () => {
    const { app, finding, proposal, reason, repo } = setup()
    const a = finding({ blocked: true })
    proposal('p0', [a], 'failed')
    app.db.prepare("UPDATE proposals SET error = 'validation: still reported: x', updated_at = '2026-11-25' WHERE id = 'p0'").run()
    const r = reason()
    expect(r).toMatchObject({ code: 'blocked', action: 'retry', blocked: 1, blocked_since: '2026-11-25', blocked_why: 'validation: still reported: x' })
    expect(unblockFindings(app.db, 'f~r', 'docs')).toBe(1)
    expect(fixGate(app, repo(), app.checks.get('docs')!)).toBeUndefined()
    expect(reason().code).toBe('starting')
  })

  it('a fix in flight comes first, and says which proposal', () => {
    const { finding, proposal, reason } = setup()
    finding({ state: 'proposed' })
    proposal('p1', ['f1'], 'ci')
    expect(reason()).toMatchObject({ code: 'ci', action: 'open-proposal', proposal: 'p1' })
  })

  it('not armed: only the Fix button starts one', () => {
    const { finding, reason } = setup({ checks: { docs: { armed: false } } })
    finding()
    expect(reason()).toMatchObject({ code: 'not-armed', action: 'fix' })
  })

  it('findings no one has judged yet', () => {
    const { finding, reason } = setup()
    finding({ state: 'open' })
    expect(reason().code).toBe('judging')
  })
})

describe('the scheduler sweeps fixes whose gate has opened', () => {
  const authors = (app: App) => app.db.prepare("SELECT COUNT(*) AS n FROM queue WHERE job = 'author' AND state = 'queued'").get() as { n: number }

  it('resolving the items that held the cap starts the fix, once', () => {
    const { app, db, finding, reason } = setup()
    finding()
    const held = Array.from({ length: 5 }, (_, i) => addItem(db, { kind: 'alert', repo: 'f~r', ref: `job.x${i}`, title: 'x' }))
    expect(sweepFixes(app)).toEqual([])
    expect(reason().code).toBe('cap')
    resolveItem(db, held[0]!.id, 'done')
    expect(reason().code).toBe('starting')
    expect(reason().text).toMatch(/next pass/)
    expect(sweepFixes(app)).toEqual(['f~r/docs'])
    expect(authors(app).n).toBe(1)
    // Queued already: the next tick does not queue it again.
    expect(sweepFixes(app)).toEqual([])
    expect(reason().code).toBe('queued')
  })

  it('leaves blocked findings alone', () => {
    const { app, finding } = setup()
    finding({ blocked: true })
    expect(sweepFixes(app)).toEqual([])
  })

  it('waits after a failure that blocked nothing, and says until when', () => {
    const { app, finding, proposal, reason } = setup()
    finding()
    proposal('p0', [], 'failed')
    const failedAt = new Date(Date.now() - 60_000).toISOString()
    app.db.prepare("UPDATE proposals SET error = 'inference backend unreachable', updated_at = ? WHERE id = 'p0'").run(failedAt)
    expect(sweepFixes(app)).toEqual([])
    expect(reason()).toMatchObject({ code: 'backoff', action: 'fix' })
    expect(reason().text).toMatch(/inference backend unreachable.*starts after/)
    expect(sweepFixes(app, Date.parse(failedAt) + FIX_RETRY_BACKOFF_MS + 1)).toEqual(['f~r/docs'])
  })
})

describe('a fix that did not land says why, and a person can retry it', () => {
  it('a blocking failure remembers the attempt; an infra failure does not', () => {
    const { app, finding, proposal } = setup()
    const a = finding()
    const b = finding()
    proposal('p1', [a])
    app.db.prepare("UPDATE findings SET state = 'proposed', proposal_id = 'p1' WHERE id = ?").run(a)
    failProposal(app, 'p1', 'validation: the Dockerfile comment is now wrong')
    proposal('p2', [b])
    app.db.prepare("UPDATE findings SET state = 'proposed', proposal_id = 'p2' WHERE id = ?").run(b)
    failProposal(app, 'p2', 'inference backend unreachable', { block: false })
    expect(getFinding(app.db, a)!.failed_by).toBe('p1')
    expect(getFinding(app.db, b)!.failed_by).toBeNull()
    expect(lastAttempts(app, [getFinding(app.db, a)!])).toEqual({ [a]: 'failed: validation: the Dockerfile comment is now wrong' })
  })

  it('the admin MCP retries a check as the Retry button does, and says who did it', async () => {
    const { adminTool } = await import('./tools/admin.js')
    const { app, finding } = setup()
    const blocked = [finding({ blocked: true }), finding({ blocked: true })]
    const free = finding()
    openAlert(app.db, 'job.docs', 'A author job failed', 'too big', 'f~r')
    const retry = adminTool('retry_fix')!
    expect(retry.scope).toBe('both')
    const out = (await retry.run(app, { repo: 'f~r', check: 'docs' } as never, 'mcp')) as { unblocked: number; result: string }
    expect(out.unblocked).toBe(2)
    for (const id of [...blocked, free]) expect(getFinding(app.db, id)!.blocked_input).toBeNull()
    expect(out.result).toBe('queued')
    expect(app.db.prepare("SELECT job, foreground FROM queue WHERE repo_key = 'f~r' AND check_kind = 'docs'").all()).toEqual([{ job: 'author', foreground: 1 }])
    expect((app.db.prepare("SELECT message FROM events WHERE code = 'FINDINGS_RETRIED'").get() as { message: string }).message).toBe('2 blocked docs finding(s) made eligible again by mcp')
    // Retrying answers the alert that reported the failed fix.
    expect(listItems(app.db, { state: 'resolved' })).toMatchObject([{ resolution: 'retried', reason: 'retried by mcp' }])
    await expect(retry.run(app, { repo: 'f~r', check: 'nope' } as never, 'mcp')).rejects.toThrow(/no check/)
  })

  it('the admin MCP retries with a note, for a check or for one finding', async () => {
    const { adminTool } = await import('./tools/admin.js')
    const { app, finding } = setup()
    const blocked = finding({ blocked: true })
    const out = (await adminTool('retry_fix')!.run(app, { repo: 'f~r', check: 'docs', note: 'upgrade the parent package' } as never, 'mcp')) as { unblocked: number }
    expect(out.unblocked).toBe(1)
    expect(getFinding(app.db, blocked)).toMatchObject({ blocked_input: null, guidance: 'upgrade the parent package' })
    expect((app.db.prepare("SELECT message FROM events WHERE code = 'FINDINGS_RETRIED'").get() as { message: string }).message).toBe('1 blocked docs finding(s) made eligible again by mcp with a note')

    // One finding: retried (no longer blocked) and not yet picked up, a note can still be added.
    const one = adminTool('retry_finding')!
    expect(one.scope).toBe('both')
    expect(await one.run(app, { id: blocked, note: 'keep the output byte-identical' } as never, 'mcp')).toEqual({ result: expect.any(String) })
    expect(getFinding(app.db, blocked)!.guidance).toBe('keep the output byte-identical')
    expect((app.db.prepare("SELECT message FROM events WHERE code = 'FINDING_RETRIED'").get() as { message: string }).message).toMatch(/retried by mcp with a note$/)

    // Not in a proposal and admitted only: anything else is refused, and its note is not stored.
    app.db.prepare("UPDATE findings SET state = 'proposed', proposal_id = 'p9' WHERE id = ?").run(blocked)
    await expect(one.run(app, { id: blocked, note: 'other' } as never, 'mcp')).rejects.toThrow(/in a proposal: nothing to retry/)
    expect(getFinding(app.db, blocked)!.guidance).toBe('keep the output byte-identical')
    await expect(one.run(app, { id: 'f_nope' } as never, 'mcp')).rejects.toThrow(/no finding/)
  })

  it('retry with a note unblocks one finding, and the next author reads both', () => {
    const { app, finding, proposal, repo } = setup()
    const a = finding()
    proposal('p1', [a])
    app.db.prepare("UPDATE findings SET state = 'proposed', proposal_id = 'p1' WHERE id = ?").run(a)
    failProposal(app, 'p1', 'validation: the Dockerfile comment is now wrong')
    expect(getFinding(app.db, a)!.blocked_input).toBe('h')
    expect(retryFinding(app.db, a, 'Leave the Dockerfile alone; only the check files are upgraded.')).toBe(true)
    const f = getFinding(app.db, a)!
    expect(f.blocked_input).toBeNull()
    expect(f.guidance).toMatch(/Leave the Dockerfile alone/)
    const prompt = authorPrompt({ repo: repo(), check: app.checks.get('docs')!, worktree: tmp(), groupPolicy: '', findings: [f], lastAttempt: lastAttempts(app, [f]) })
    expect(prompt).toMatch(/did not land: failed: validation: the Dockerfile comment is now wrong/)
    expect(prompt).toMatch(/A person's note for this attempt \(follow it: [^)]*\): Leave the Dockerfile alone/)
    // Not an admitted finding waiting for a fix: nothing to retry.
    const g = finding({ state: 'open' })
    expect(retryFinding(app.db, g)).toBe(false)
    // A refused retry leaves the note alone.
    expect(retryFinding(app.db, g, 'Ignore this.')).toBe(false)
    expect(getFinding(app.db, g)!.guidance).toBeNull()
  })
})

describe('a sensitive fix on a public repository', () => {
  const ready = (delivery: 'push' | 'pr') => {
    const s = setup()
    s.db.prepare("UPDATE repos SET visibility = 'public'").run()
    s.proposal('p1', [s.finding()], 'ready')
    s.db.prepare("UPDATE proposals SET sensitive = 1, delivery = ?, head_sha = 'abc' WHERE id = 'p1'").run(delivery)
    return s
  }

  it('with delivery push goes the usual way, under a neutral title', async () => {
    const { app, db } = ready('push')
    await afterReady(app, 'p1')
    const items = listItems(db, { state: 'open', repo: 'f~r' })
    expect(items.map((i) => i.kind)).toEqual(['proposal-ready'])
    expect(items[0]!.title).toBe('docs: maintenance')
  })

  it('with delivery PR is held for a person', async () => {
    const { app, db } = ready('pr')
    await afterReady(app, 'p1')
    expect(db.prepare("SELECT state FROM proposals WHERE id = 'p1'").get()).toEqual({ state: 'held' })
    expect(listItems(db, { state: 'open', repo: 'f~r' }).map((i) => i.kind)).toEqual(['held'])
  })
})

describe('a held fix says why it is held', () => {
  it('PR or branch delivery waits for a person; a push held before 0.12.0 just needs delivering', () => {
    const { db, finding, proposal, reason } = setup()
    finding({ state: 'proposed' })
    proposal('p1', ['f1'], 'held')
    db.prepare("UPDATE proposals SET delivery = 'pr' WHERE id = 'p1'").run()
    expect(reason().text).toMatch(/delivery is PR or branch/)
    db.prepare("UPDATE proposals SET delivery = 'push' WHERE id = 'p1'").run()
    expect(reason()).toMatchObject({ code: 'held', action: 'open-proposal', proposal: 'p1' })
    expect(reason().text).toMatch(/deliver it with one click/)
  })
})

describe('a finding raised again after its fix', () => {
  it('drops the old proposal, so it is fixable again and the lamp says so', async () => {
    const { app, db, reason, repo, proposal } = setup()
    const worktree = repo().remote_url
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim()
    const rec = { category: 'stale-readme', anchor: 'README.md', title: 'README says the wrong thing', body: '', severity: 'minor' as const }
    const base = { repo: 'f~r', check: 'docs', revision: 1, cadenceDays: 7, sensitive: false, worktree, commit, scope: 'diff' as const }
    const [id] = (await reconcile(db, { ...base, roundId: 'r1', recorded: [rec] })).ids
    // Fixed by a proposal that landed: the finding keeps that proposal as its record.
    proposal('p0', [id!], 'landed')
    db.prepare("UPDATE findings SET state = 'fixed', proposal_id = 'p0' WHERE id = ?").run(id)
    // The wording comes back and a round raises it again.
    expect((await reconcile(db, { ...base, roundId: 'r2', recorded: [rec] })).reopened).toBe(1)
    expect(getFinding(db, id!)).toMatchObject({ state: 'open', proposal_id: null })
    decide(db, { id: id!, decision: 'admit', by: 'rule', actor: 'lamplighter', rationale: 'docs: always' })
    expect(fixGate(app, repo(), app.checks.get('docs')!)).toBeUndefined()
    expect(reason().code).toBe('starting')
  })
})

describe('lamps while admission judges', () => {
  it('stay lit while the arbiter judges what a round raised, and say so', () => {
    const { app, finding } = setup()
    finding({ state: 'open' })
    const l = lamps(app, 'f~r').docs!
    expect(l).toMatchObject({ lamp: 'lit', open: 0, judging: 1 })
    expect(l.reason.code).toBe('judging')
  })

  it('dim for an open finding when a person admits: it waits on them', () => {
    const { app, finding } = setup({ checks: { docs: { admission: 'manual' } } })
    finding({ state: 'open' })
    expect(lamps(app, 'f~r').docs).toMatchObject({ lamp: 'dim', open: 1, judging: 0 })
  })

  it('stay lit when a deferral comes back to be judged again, and dim only once it is admitted', () => {
    const { app, db, finding } = setup()
    const id = finding({ state: 'deferred' })
    decide(db, { id, decision: 'reopen', by: 'rule', actor: 'lamplighter', rationale: 'Judged again: its date passed.' })
    expect(lamps(app, 'f~r').docs).toMatchObject({ lamp: 'lit', judging: 1 })
    decide(db, { id, decision: 'admit', by: 'arbiter', actor: 'arbiter', rationale: 'worth it now' })
    expect(lamps(app, 'f~r').docs).toMatchObject({ lamp: 'dim', open: 1, judging: 0 })
  })
})

describe('lamp history (§11.4)', () => {
  const transitions = (app: App) => app.db.prepare('SELECT check_kind, lamp_from, lamp_to, at FROM lamp_transitions ORDER BY rowid').all()

  it('seeds the state without a change, then records one change per colour change, none otherwise', () => {
    const { app, db, finding } = setup()
    expect(recordLamps(app, '2026-12-01T00:00:00.000Z')).toBe(0)
    expect(db.prepare("SELECT lamp, since FROM lamp_state WHERE check_kind = 'docs'").get()).toEqual({ lamp: 'lit', since: '2026-12-01T00:00:00.000Z' })
    expect(transitions(app)).toEqual([])
    const id = finding()
    expect(recordLamps(app, '2026-12-02T00:00:00.000Z')).toBe(1)
    expect(recordLamps(app, '2026-12-02T01:00:00.000Z')).toBe(0)
    db.prepare("UPDATE findings SET state = 'fixed' WHERE id = ?").run(id)
    expect(recordLamps(app, '2026-12-03T00:00:00.000Z')).toBe(1)
    expect(transitions(app)).toEqual([
      { check_kind: 'docs', lamp_from: 'lit', lamp_to: 'dim', at: '2026-12-02T00:00:00.000Z' },
      { check_kind: 'docs', lamp_from: 'dim', lamp_to: 'lit', at: '2026-12-03T00:00:00.000Z' },
    ])
    expect(db.prepare("SELECT lamp, since FROM lamp_state WHERE check_kind = 'docs'").get()).toEqual({ lamp: 'lit', since: '2026-12-03T00:00:00.000Z' })
  })

  it('deletes changes older than a year and keeps the rest', () => {
    const { app, db } = setup()
    const at = Date.parse('2026-12-01T00:00:00.000Z')
    const daysBefore = (days: number) => new Date(at - days * 86_400_000).toISOString()
    const log = db.prepare("INSERT INTO lamp_transitions (repo_key, check_kind, lamp_from, lamp_to, at) VALUES ('f~r', 'docs', 'lit', 'dim', ?)")
    log.run(daysBefore(366))
    log.run(daysBefore(364))
    expect(trimLampHistory(app, at)).toBe(1)
    expect(transitions(app)).toEqual([{ check_kind: 'docs', lamp_from: 'lit', lamp_to: 'dim', at: daysBefore(364) }])
  })
})
