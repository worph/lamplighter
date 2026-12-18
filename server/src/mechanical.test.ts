import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { Mirrors } from './repos/mirror.js'
import type { RepoRow } from './repos/registry.js'
import type { RepoEnv } from './sandbox/repo.js'
import { mechanical } from './sandbox/validate.js'

/**
 * mechanical() end to end with a fake sandbox (0.15.2): a run where no side gets past the install
 * is "tests not run", never a pass, and an install failure is never cached against a base sha.
 */

/** The fake sandbox: exit code of the install and of the test command, per sha; every exec seen as `sha:command`. */
const sb = vi.hoisted(() => ({ install: {} as Record<string, number>, test: {} as Record<string, number>, calls: [] as string[] }))

vi.mock('./sandbox/index.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('./sandbox/index.js')>()), sandboxRuntime: () => ({}) }))
vi.mock('./sandbox/workspace.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sandbox/workspace.js')>()),
  openSandbox: async (_rt: unknown, _cfg: unknown, o: { head: string; env: RepoEnv }) => ({
    exec: async (command: string) => {
      sb.calls.push(`${o.head}:${command}`)
      const install = command !== 'mise install' && o.env.install.includes(command)
      const isTest = o.env.test.includes(command)
      const code = install ? (sb.install[o.head] ?? 0) : isTest ? (sb.test[o.head] ?? 0) : 0
      return { code, stdout: '', stderr: '', output: code ? 'ENOENT: no such file' : 'ok', timedOut: false }
    },
    dispose: async () => {},
  }),
}))

const tmp = () => mkdtempSync(join(tmpdir(), 'll-m-'))
const NPM_INSTALL = 'npm install --no-audit --no-fund'

async function setup() {
  const origin = tmp()
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: origin, encoding: 'utf8' }).trim()
  g('init', '-q', '-b', 'main')
  writeFileSync(join(origin, 'package.json'), JSON.stringify({ name: 'fx', version: '1.0.0', scripts: { test: 'vitest run' } }))
  g('add', '-A')
  g('commit', '-qm', 'base')
  const base = g('rev-parse', 'HEAD')
  writeFileSync(join(origin, 'index.js'), 'export const x = 1\n')
  g('add', '-A')
  g('commit', '-qm', 'proposal')
  const head = g('rev-parse', 'HEAD')
  const data = tmp()
  const db = openDb(join(data, 'db.sqlite'))
  db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
  db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r',?,'main','now')").run(origin)
  const repo = db.prepare("SELECT * FROM repos WHERE key = 'f~r'").get() as RepoRow
  const app = { db, config: { current: configSchema.parse({ sandbox: { enabled: true } }) }, mirrors: new Mirrors(db, data) } as unknown as App
  await app.mirrors.fetch(repo)
  const rows = (sha: string) => db.prepare("SELECT ok, tail FROM command_runs WHERE repo_key = 'f~r' AND sha = ?").all(sha) as { ok: number; tail: string }[]
  return { app, db, repo, base, head, rows }
}

beforeEach(() => {
  sb.install = {}
  sb.test = {}
  sb.calls = []
})

describe('mechanical() when the install fails', () => {
  it('reports tests not run, not a pass, when neither side gets past the install', async () => {
    const { app, repo, base, head, rows } = await setup()
    sb.install = { [base]: 1, [head]: 1 }
    const m = await mechanical(app, repo, base, head)
    expect(m).toMatchObject({ ran: false, ok: true, results: [] })
    expect(m.reason).toMatch(/install failed on the base and on the proposal/)
    expect(m.reason).toContain(`install step \`${NPM_INSTALL}\` exited 1`)
    // The failure is the sandbox's as much as the code's: nothing is kept against the base.
    expect(rows(base)).toEqual([])
  })

  it('raises the toolchain alert when the install exits 127 on both sides, and closes it once an install gets through', async () => {
    const { app, db, repo, base, head } = await setup()
    const alert = () => db.prepare("SELECT state, resolution FROM activity WHERE kind = 'alert' AND ref_id = 'sandbox.toolchain'").get() as { state: string; resolution: string | null } | undefined
    // An ordinary install failure (a lockfile out of date) is the repository's: no alert.
    sb.install = { [base]: 1, [head]: 1 }
    await mechanical(app, repo, base, head)
    expect(alert()).toBeUndefined()
    // 127, as when Node 26 cannot load libatomic: the image's, whatever the repository.
    sb.install = { [base]: 127, [head]: 127 }
    const m = await mechanical(app, repo, base, head)
    expect(m.reason).toContain('exited 127)')
    expect(alert()).toEqual({ state: 'open', resolution: null })
    sb.install = {}
    await mechanical(app, repo, base, head)
    expect(alert()).toEqual({ state: 'resolved', resolution: 'recovered' })
  })

  it('judges as usual when the proposal gets past the install', async () => {
    const { app, repo, base, head, rows } = await setup()
    sb.install = { [base]: 1 }
    sb.test = { [head]: 1 }
    const m = await mechanical(app, repo, base, head)
    expect(m.ran).toBe(true)
    expect(m.results).toHaveLength(1)
    expect(m.results[0]).toMatchObject({ command: 'npm test', base: { installFailed: true }, head: { ok: false, exit: 1 }, regression: false })
    expect(rows(base)).toEqual([])
  })
})

describe('the command_runs cache', () => {
  it('does not keep an install failure: the base runs again once the install passes, and that result is kept', async () => {
    const { app, repo, base, head, rows } = await setup()
    sb.install = { [base]: 1, [head]: 1 }
    await mechanical(app, repo, base, head)
    expect(rows(base)).toEqual([])

    sb.install = {}
    sb.calls = []
    const m = await mechanical(app, repo, base, head)
    expect(sb.calls).toContain(`${base}:npm test`)
    expect(m).toMatchObject({ ran: true, ok: true })
    expect(m.results[0]!.base.cached).toBeUndefined()
    expect(rows(base)).toEqual([{ ok: 1, tail: 'ok' }])

    // A command that ran is kept: the next validation on this base does not run it again.
    sb.calls = []
    const again = await mechanical(app, repo, base, head)
    expect(sb.calls).not.toContain(`${base}:npm test`)
    expect(again.results[0]!.base).toMatchObject({ ok: true, cached: true })
  })

  it('ignores a legacy install-failure row and runs the base command again', async () => {
    const { app, db, repo, base, head, rows } = await setup()
    const image = app.config.current.sandbox.base_image
    db.prepare('INSERT INTO command_runs (repo_key, sha, command, image, ok, exit, ms, timed_out, tail, created_at) VALUES (?, ?, ?, ?, 0, 1, 0, 0, ?, ?)').run(
      'f~r',
      base,
      'npm test',
      image,
      'install step `npm ci --no-audit --no-fund` exited 1:\nENOENT: no such file, lstat /usr/local/bin/pnpm',
      'now',
    )
    const m = await mechanical(app, repo, base, head)
    expect(sb.calls).toContain(`${base}:npm test`)
    expect(m).toMatchObject({ ran: true, ok: true })
    expect(m.results[0]!.base).toMatchObject({ ok: true, exit: 0 })
    expect(m.results[0]!.base.cached).toBeUndefined()
    expect(rows(base)).toEqual([{ ok: 1, tail: 'ok' }])
  })
})
