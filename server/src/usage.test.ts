import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { usageOf } from './inference/claude-code.js'
import type { postJson } from './inference/http.js'
import { createOpenAiDriver } from './inference/openai.js'
import { createTextDriver } from './inference/text.js'
import { addCompletion, type CompletionUsage, type Driver } from './inference/types.js'
import { sessionsThisHour, tokensThisHour, UNREPORTED_SESSION_TOKENS } from './scheduler/index.js'
import { recordUsage, summarizeUsage, TOP, usageSummary, type UsageRow } from './usage/index.js'

const row = (o: Partial<UsageRow> & { at: string }): UsageRow => ({
  kind: 'round', repo_key: null, check_kind: null, tokens_in: 0, tokens_out: 0, cache_read: null, cache_write: null, cost_usd: null, ...o,
})

describe('usage capture', () => {
  it('keeps the cache split, turns and models from claude-code `_meta.usage`', () => {
    const u = usageOf(
      { result: { content: [], _meta: { usage: { input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 40, total_cost_usd: 0.12, num_turns: 7, models: { 'claude-opus-5-5': {}, 'claude-haiku-5-5': {} } } } } },
      1500,
    )
    expect(u).toEqual({ wall_ms: 1500, tokens_in: 1000, tokens_out: 40, cache_read: 900, cache_write: 90, cost_usd: 0.12, turns: 7, models: ['claude-opus-5-5', 'claude-haiku-5-5'] })
  })

  it('leaves the counts absent when the agent sent no usage, so it is never a free call', () => {
    expect(usageOf({ result: { content: [] } }, 5)).toEqual({ wall_ms: 5 })
    expect(addCompletion({ wall_ms: 5 }, {})).toEqual({ wall_ms: 5, turns: 1 })
  })

  it('sums OpenAI-style completions, cached prompt tokens and distinct models', () => {
    const u = { wall_ms: 0, tokens_in: 0, tokens_out: 0 }
    addCompletion(u, { model: 'm1', usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } } })
    addCompletion(u, { model: 'm1', usage: { prompt_tokens: 120, completion_tokens: 7 } })
    expect(u).toEqual({ wall_ms: 0, tokens_in: 220, tokens_out: 12, cache_read: 80, turns: 2, models: ['m1'] })
  })
})

/**
 * The tool-calling loops' session usage: the rows the hourly budget reads. Only the transport is
 * scripted (`fetchImpl`); the drivers' own loops and `addCompletion` run for real.
 */
describe('tool-calling session usage', () => {
  const fence = '`'.repeat(3)
  // Two turns: the model reads a file, then calls `finish`.
  const openAiTurns: unknown[] = [
    { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] },
    { content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'finish', arguments: '{"summary":"ok"}' } }] },
  ]
  const textTurns: unknown[] = [
    { content: `${fence}tool\n[{"tool": "read_file", "args": {"path": "a"}}]\n${fence}` },
    { content: `${fence}tool\n[{"tool": "finish", "args": {"summary": "ok"}}]\n${fence}` },
  ]

  function scripted(turns: unknown[], usage: (CompletionUsage | undefined)[]): typeof postJson {
    let i = 0
    return async () => {
      const n = i++
      const body: Record<string, unknown> = { model: 'm1', choices: [{ message: { role: 'assistant', ...(turns[n] as object) } }] }
      if (usage[n]) body.usage = usage[n]
      return { status: 200, text: JSON.stringify(body) }
    }
  }

  async function run(driver: Driver) {
    let done = false
    const r = await driver.runSession({
      sessionId: 's', prompt: 'review', timeoutS: 60, tools: [], callback: { url: 'http://x', token: 't' },
      isDone: () => done,
      exec: async (name) => {
        if (name === 'finish') done = true
        return 'ok'
      },
    })
    return r.usage
  }

  const reported: CompletionUsage[] = [
    { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 80 } },
    { prompt_tokens: 120, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 90 } },
  ]
  const drivers: [string, (f: typeof postJson) => Driver, unknown[]][] = [
    ['openai', (fetchImpl) => createOpenAiDriver({ url: 'http://x', model: 'm1', maxRounds: 5, fetchImpl }), openAiTurns],
    ['text', (fetchImpl) => createTextDriver({ url: 'http://x', model: 'm1', maxRounds: 5, fetchImpl }), textTurns],
  ]

  for (const [name, make, turns] of drivers) {
    it(`${name}: sums the turns' reported tokens and cache reads`, async () => {
      const u = await run(make(scripted(turns, reported)))
      expect(u).toMatchObject({ tokens_in: 220, tokens_out: 12, cache_read: 170, turns: 2, models: ['m1'] })
    })

    it(`${name}: leaves the counts absent when the backend reports no usage, so the budget charges it`, async () => {
      const u = await run(make(scripted(turns, [undefined, undefined])))
      expect(u.turns).toBe(2)
      expect(u.tokens_in).toBeUndefined()
      expect(u.tokens_out).toBeUndefined()
      expect(u.cache_read).toBeUndefined()
    })
  }
})

describe('summarizeUsage', () => {
  const at = new Date('2026-12-11T15:00:00Z')

  it('gives every day of the window a bucket, the quiet ones too, and drops rows outside it', () => {
    const s = summarizeUsage([row({ at: '2026-12-10T08:00:00Z', tokens_in: 100, tokens_out: 3 }), row({ at: '2026-11-01T00:00:00Z', tokens_in: 9e9 })], 7, at)
    expect(s.days.map((d) => d.day)).toEqual(['2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'])
    expect(s.days[5]).toMatchObject({ calls: 1, in: 100, out: 3 })
    expect(s.totals.in).toBe(100)
  })

  it('splits by kind, counts unreported calls apart, and ranks repos and checks by tokens', () => {
    const s = summarizeUsage(
      [
        row({ at: '2026-12-11T01:00:00Z', kind: 'round', repo_key: 'gh~a', check_kind: 'docs', tokens_in: 1000, tokens_out: 10, cache_read: 800, cost_usd: 0.5 }),
        row({ at: '2026-12-11T02:00:00Z', kind: 'author', repo_key: 'gh~b', check_kind: 'deps', tokens_in: 5000, tokens_out: 50, cost_usd: 1 }),
        row({ at: '2026-12-11T03:00:00Z', kind: 'chat', tokens_in: 200, tokens_out: 20 }),
        row({ at: '2026-12-11T04:00:00Z', kind: 'confirm', repo_key: 'gh~a', check_kind: 'docs', tokens_in: null, tokens_out: null }),
      ],
      1,
      at,
      '2026-10-01T00:00:00Z',
    )
    const d = s.days[0]!
    expect(d).toMatchObject({ calls: 4, unreported: 1, in: 6200, out: 80, cache_read: 800, cost_usd: 1.5 })
    expect(d.by_kind).toEqual({ round: { in: 1000, out: 10 }, author: { in: 5000, out: 50 }, chat: { in: 200, out: 20 } })
    expect(s.repos.map((r) => r.name)).toEqual(['gh~b', 'gh~a'])
    // The unreported call adds no tokens, so it does not count toward the repo either.
    expect(s.repos[1]).toMatchObject({ calls: 1, in: 1000 })
    expect(s.checks.map((c) => c.name)).toEqual(['deps', 'docs'])
    expect(s.since).toBe('2026-10-01T00:00:00Z')
  })

  it(`lists at most ${TOP} repos`, () => {
    const rows = Array.from({ length: TOP + 5 }, (_, i) => row({ at: '2026-12-11T01:00:00Z', repo_key: `r${i}`, tokens_in: i }))
    expect(summarizeUsage(rows, 1, at).repos).toHaveLength(TOP)
  })
})

describe('usageSummary', () => {
  it('reads recorded rows, takes the kind from the round for old rows, and filters by repo', () => {
    const db = openDb(join(mkdtempSync(join(tmpdir(), 'll-usage-')), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','x','main','now')").run()
    db.prepare(
      `INSERT INTO rounds (id, repo_key, check_kind, check_revision, kind, scope, head_sha, trigger, status, started_at)
       VALUES ('r1', 'f~r', 'docs', 1, 'author', 'full', 'h', 't', 'done', ?)`,
    ).run(new Date().toISOString())
    // A row from before the kind column: its round says what it was.
    db.prepare('INSERT INTO usage (at, round_id, agent, tokens_in, tokens_out, wall_ms) VALUES (?, ?, 1, 300, 3, 1)').run(new Date().toISOString(), 'r1')
    recordUsage(db, { wall_ms: 1, tokens_in: 100, tokens_out: 1, cache_read: 60 }, { kind: 'chat', agent: false })
    const app = { db } as unknown as App

    const all = usageSummary(app, { days: 7 })
    expect(all.totals).toMatchObject({ calls: 2, in: 400, out: 4, cache_read: 60 })
    expect(all.days.at(-1)!.by_kind).toEqual({ author: { in: 300, out: 3 }, chat: { in: 100, out: 1 } })
    expect(all.since).not.toBeNull()

    const one = usageSummary(app, { days: 7, repo: 'f~r' })
    expect(one.totals).toMatchObject({ calls: 1, in: 300 })
    // The chat row is not an agent session: the hourly budget never reads it.
    expect((db.prepare('SELECT agent FROM usage WHERE kind = ?').get('chat') as { agent: number }).agent).toBe(0)
  })
})

describe('hourly budget over recorded usage', () => {
  const freshApp = () => ({ db: openDb(join(mkdtempSync(join(tmpdir(), 'll-budget-')), 'db.sqlite')) }) as unknown as App

  it('counts what recordUsage stores for an agent session toward tokensThisHour and sessionsThisHour', () => {
    const app = freshApp()
    expect(tokensThisHour(app)).toBe(0)
    expect(sessionsThisHour(app)).toBe(0)
    recordUsage(app.db, { wall_ms: 1, tokens_in: 1000, tokens_out: 10 }, { kind: 'round', roundId: 'r1', agent: true })
    expect(tokensThisHour(app)).toBe(1010)
    expect(sessionsThisHour(app)).toBe(1)
  })

  it('charges a session that reported no counts as UNREPORTED_SESSION_TOKENS', () => {
    const app = freshApp()
    recordUsage(app.db, { wall_ms: 1, tokens_in: 1000, tokens_out: 10 }, { kind: 'round', roundId: 'r1', agent: true })
    recordUsage(app.db, { wall_ms: 1 }, { kind: 'author', roundId: 'r2', agent: true })
    expect(tokensThisHour(app)).toBe(1010 + UNREPORTED_SESSION_TOKENS)
    expect(sessionsThisHour(app)).toBe(2)
  })

  it('leaves chat answers out of the budget', () => {
    const app = freshApp()
    recordUsage(app.db, { wall_ms: 1, tokens_in: 500, tokens_out: 5 }, { kind: 'chat', agent: false })
    recordUsage(app.db, { wall_ms: 1 }, { kind: 'chat', agent: false })
    expect(tokensThisHour(app)).toBe(0)
    expect(sessionsThisHour(app)).toBe(0)
  })
})
