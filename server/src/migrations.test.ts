import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { MIGRATIONS } from './db/migrations.js'

describe('0.19.0: the architecture check is removed', () => {
  it("drops its queued work and marks its live findings gone, leaving a person's judgements and other checks alone", () => {
    const db = new Database(':memory:')
    // Every migration before the last, the way migrate() applies them.
    for (const sql of MIGRATIONS.slice(0, 13)) db.exec(sql)
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','x','main','now')").run()
    const finding = (id: string, check: string, state: string) =>
      db.prepare(
        `INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, sensitive, input_hash, state, first_round, last_round, created_at, updated_at)
         VALUES (?, 'f~r', ?, ?, 'c', 'a', 't', '', 'minor', 0, 'h', ?, 'r0', 'r0', '2026-01-01', '2026-01-01')`,
      ).run(id, check, `fp_${id}`, state)
    for (const state of ['open', 'admitted', 'deferred', 'dismissed', 'declined']) finding(`a_${state}`, 'architecture', state)
    finding('d_open', 'docs', 'open')
    const queue = (id: string, check: string) =>
      db.prepare("INSERT INTO queue (id, job, repo_key, check_kind, scope, trigger, created_at) VALUES (?, 'round', 'f~r', ?, 'full', 'cadence', '2026-01-01')").run(id, check)
    queue('q_arch', 'architecture')
    queue('q_docs', 'docs')

    db.exec(MIGRATIONS[13]!)

    const rows = Object.fromEntries(
      (db.prepare('SELECT id, state, updated_at FROM findings').all() as { id: string; state: string; updated_at: string }[]).map((r) => [r.id, r]),
    )
    expect(Object.fromEntries(Object.entries(rows).map(([id, r]) => [id, r.state]))).toEqual({
      a_open: 'gone',
      a_admitted: 'gone',
      a_deferred: 'gone',
      a_dismissed: 'dismissed',
      a_declined: 'declined',
      d_open: 'open',
    })
    for (const id of ['a_open', 'a_admitted', 'a_deferred']) expect(rows[id]!.updated_at).not.toBe('2026-01-01')
    for (const id of ['a_dismissed', 'a_declined', 'd_open']) expect(rows[id]!.updated_at).toBe('2026-01-01')
    expect(db.prepare('SELECT id FROM queue ORDER BY id').all()).toEqual([{ id: 'q_docs' }])
  })
})

describe('0.20.0: not now, until (§6.6)', () => {
  it('adds until and lead to decisions, duplicate_of to findings and probe to the queue, keeping what was there', () => {
    const db = new Database(':memory:')
    for (const sql of MIGRATIONS.slice(0, 14)) db.exec(sql)
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','x','main','now')").run()
    db.prepare(
      `INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, sensitive, input_hash, state, first_round, last_round, created_at, updated_at)
       VALUES ('f1', 'f~r', 'docs', 'fp', 'c', 'a', 't', '', 'minor', 0, 'h', 'deferred', 'r0', 'r0', 'now', 'now')`,
    ).run()
    db.prepare("INSERT INTO decisions (id, finding_id, decision, by, actor, rationale, input_hash, check_revision, at) VALUES ('d1','f1','defer','arbiter','arbiter','later','h',1,'now')").run()

    db.exec(MIGRATIONS[14]!)

    expect(db.prepare('SELECT decision, until, lead FROM decisions').get()).toEqual({ decision: 'defer', until: null, lead: null })
    expect(db.prepare('SELECT state, duplicate_of FROM findings').get()).toEqual({ state: 'deferred', duplicate_of: null })
    db.prepare("INSERT INTO queue (id, job, repo_key, check_kind, scope, trigger, created_at, probe) VALUES ('q', 'round', 'f~r', 'bugs', 'diff', 'lead', 'now', '{}')").run()
  })
})

describe('0.22.0: stable lamps', () => {
  it('counts no miss on the findings already there, and starts the lamp history empty', () => {
    const db = new Database(':memory:')
    for (const sql of MIGRATIONS.slice(0, -1)) db.exec(sql)
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r','x','main','now')").run()
    db.prepare(
      `INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, sensitive, input_hash, state, first_round, last_round, created_at, updated_at)
       VALUES ('f1', 'f~r', 'refactor', 'fp', 'c', 'a', 't', '', 'minor', 0, 'h', 'admitted', 'r0', 'r0', 'now', 'now')`,
    ).run()

    db.exec(MIGRATIONS[MIGRATIONS.length - 1]!)

    expect(db.prepare('SELECT state, missed FROM findings').get()).toEqual({ state: 'admitted', missed: 0 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM lamp_state').get()).toEqual({ n: 0 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM lamp_transitions').get()).toEqual({ n: 0 })
  })
})
