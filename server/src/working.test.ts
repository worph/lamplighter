import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { workingNow } from './scheduler/index.js'
import type { QueueRow } from './sessions/engine.js'
import { SessionRegistry } from './sessions/session.js'
import { execTool } from './tools/workspace.js'
import { LocalWorkspace } from './sessions/workspace.js'
import type { RepoRow } from './repos/registry.js'

describe('what Lamplighter is working on now', () => {
  it('lists running rounds with their phase and live tool calls, and running jobs that have no round yet', async () => {
    const db = openDb(join(mkdtempSync(join(tmpdir(), 'll-working-')), 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    for (const k of ['f~a', 'f~b']) {
      db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, last_head, created_at) VALUES (?, 'f','default','',?, '/x','main','abc','now')").run(k, k)
    }
    const round = (id: string, repo: string, check: string, kind: string, status = 'running') =>
      db.prepare("INSERT INTO rounds (id, repo_key, check_kind, check_revision, kind, scope, head_sha, trigger, status, started_at) VALUES (?, ?, ?, 1, ?, 'full', 'abc', 'cadence', ?, ?)").run(id, repo, check, kind, status, `2026-12-12T00:00:0${id.length}Z`)
    round('r1', 'f~a', 'docs', 'round')
    round('r22', 'f~a', 'cve', 'confirm')
    round('r333', 'f~b', 'docs', 'round', 'done')
    const sessions = new SessionRegistry()
    const app = { db, sessions } as unknown as App
    const s = sessions.open({ id: 'r1', kind: 'round', repo: { key: 'f~a' } as RepoRow, worktree: '/nowhere', ws: new LocalWorkspace('/nowhere'), head: 'abc', allowWrite: false, runTimeoutS: 10, timeoutS: 60 })
    await execTool(s, 'list_files', {}).catch(() => undefined)

    const job = (id: string, repo: string, check: string): QueueRow =>
      ({ id, job: 'round', repo_key: repo, check_kind: check, scope: 'full', base_sha: null, head_sha: null, foreground: 0, tier: 5, trigger: 'cadence', state: 'running', created_at: 'c', started_at: 's' })
    const w = workingNow(app, [job('q1', 'f~a', 'docs'), job('q2', 'f~b', 'deps')])

    expect(w.map((x) => [x.id, x.kind, x.phase])).toEqual([
      ['r1', 'round', 'reviewing'],
      ['r22', 'confirm', 'running tests and scanners'],
      ['q2', 'fetch', 'fetching'],
    ])
    expect(s.calls).toBe(1)
    expect(w[0]).toMatchObject({ calls: 1, last_tool: 'list_files' })
    expect(w[1]!.calls).toBeUndefined()
  })
})
