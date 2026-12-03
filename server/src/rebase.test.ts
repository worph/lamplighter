import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { Checks } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { deliver, getProposal } from './delivery/index.js'
import { git } from './forges/gitcli.js'
import { Mirrors } from './repos/mirror.js'
import { getRepo } from './repos/registry.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-rebase-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))

/**
 * A bare origin, Lamplighter's mirror of it, and a ready push proposal whose commit edits
 * `file`. Then a person pushes `moved` to the line, so the proposal is no longer a fast-forward.
 */
async function setup(proposalEdit: { file: string; text: string }, moved: { file: string; text: string }) {
  const work = tmp()
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: work, encoding: 'utf8' }).trim()
  g('init', '-q', '-b', 'main')
  writeFileSync(join(work, 'README.md'), '# fx\n\nline one\n')
  writeFileSync(join(work, 'a.txt'), 'a\n')
  g('add', '-A')
  g('commit', '-qm', 'base')
  const origin = join(tmp(), 'origin.git')
  execFileSync('git', ['clone', '-q', '--bare', work, origin])
  g('remote', 'add', 'origin', origin)

  const data = tmp()
  const db = openDb(join(data, 'db.sqlite'))
  db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('b','git','bare','now')").run()
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
  db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, visibility, created_at) VALUES ('b~r','b','default','','r',?,'main','private','now')").run(origin)
  const app = {
    db, config: { current: configSchema.parse({}) }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), kick: () => undefined,
  } as unknown as App
  const repo = () => getRepo(db, 'b~r')
  const base = await app.mirrors.fetch(repo())

  // The proposal's commit, made in a worktree of the mirror as the author session's would be.
  const wt = await app.mirrors.addWorktree(repo(), 'p1wt', base)
  writeFileSync(join(wt, proposalEdit.file), proposalEdit.text)
  await git(['commit', '-qam', 'docs: fix\n\nLamplighter-Round: r1\nLamplighter-Check: docs'], { cwd: wt, config: { 'user.name': 'Lamplighter', 'user.email': 'll@x', 'commit.gpgsign': 'false' } })
  const head = (await git(['rev-parse', 'HEAD'], { cwd: wt })).trim()
  await app.mirrors.removeWorktree(repo(), wt)

  db.prepare(
    `INSERT INTO findings (id, repo_key, check_kind, fingerprint, category, anchor, title, body, severity, sensitive, state, input_hash, first_round, last_round, proposal_id, source, created_at, updated_at)
     VALUES ('f1', 'b~r', 'docs', 'fp1', 'c', 'README.md', 't', '', 'minor', 0, 'proposed', 'h', 'r0', 'r0', 'p1', 'round', 'now', 'now')`,
  ).run()
  db.prepare("INSERT INTO proposals (id, repo_key, check_kind, branch, base_sha, head_sha, state, delivery, finding_ids, created_at, updated_at) VALUES ('p1', 'b~r', 'docs', 'lamplighter/docs/x', ?, ?, 'ready', 'push', '[\"f1\"]', 'now', 'now')").run(base, head)

  // Someone else lands a change on the line.
  writeFileSync(join(work, moved.file), moved.text)
  g('commit', '-qam', 'moved')
  g('push', '-q', 'origin', 'main')
  const movedHead = g('rev-parse', 'HEAD')
  const originHas = (path: string) => execFileSync('git', ['show', `main:${path}`], { cwd: origin, encoding: 'utf8' })
  return { app, db, base, head, movedHead, originHas }
}

describe('a push whose line moved is replayed, not thrown away', () => {
  it('a clean replay lands on top of the new head, with its message and trailers', async () => {
    const { app, head, movedHead, originHas } = await setup({ file: 'a.txt', text: 'a fixed\n' }, { file: 'README.md', text: '# fx\n\nline one, edited by a person\n' })
    const after = await deliver(app, 'p1', 'test')
    // No CI on bare git: offered again on the new base, still ready.
    expect(after.state).toBe('ready')
    expect(after.base_sha).toBe(movedHead)
    expect(after.head_sha).not.toBe(head)
    const landed = await deliver(app, 'p1', 'test')
    expect(landed.state).toBe('landed')
    expect(originHas('a.txt')).toBe('a fixed\n')
    expect(originHas('README.md')).toMatch(/edited by a person/)
    const msg = execFileSync('git', ['log', '-1', '--format=%B', 'main'], { cwd: (app.db.prepare('SELECT remote_url FROM repos').get() as { remote_url: string }).remote_url, encoding: 'utf8' })
    expect(msg).toMatch(/Lamplighter-Round: r1/)
  })

  it('a conflict leaves it stale, and its findings go back without being blocked', async () => {
    const { app, db } = await setup({ file: 'README.md', text: '# fx\n\nline one, fixed by Lamplighter\n' }, { file: 'README.md', text: '# fx\n\nline one, edited by a person\n' })
    await expect(deliver(app, 'p1', 'test')).rejects.toThrow(/line moved/)
    expect(getProposal(db, 'p1')!.state).toBe('stale')
    expect(db.prepare("SELECT state, proposal_id, blocked_input FROM findings WHERE id = 'f1'").get()).toEqual({ state: 'admitted', proposal_id: null, blocked_input: null })
  })
})
