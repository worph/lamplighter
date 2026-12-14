import { execFileSync } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { Checks } from './checks/index.js'
import { DEFAULT_STANDARDS } from './checks/detectors/index.js'
import { configSchema, sandboxSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { Mirrors } from './repos/mirror.js'
import { getRepo } from './repos/registry.js'
import { detect } from './sandbox/detect.js'
import type { SandboxRuntime } from './sandbox/runtime.js'
import type { SandboxWorkspace } from './sandbox/workspace.js'
import { runRound, type QueueRow } from './sessions/engine.js'
import { SessionRegistry } from './sessions/session.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-hint-'))
const seed = fileURLToPath(new URL('../../seed', import.meta.url))

describe('the standard reaches the image detectors (§5.5)', () => {
  // Only the container is stubbed: detect() and runImage() run as they do in a round.
  const csv = '40,22,300,2,60,"branchy@10-70@./src/a.ts","./src/a.ts","branchy","branchy( x )",10,70'
  const report = JSON.stringify({ duplicates: [{ tokens: 120, lines: 8, firstFile: { name: 'src/b.ts', start: 1, end: 8 }, secondFile: { name: 'src/c.ts', start: 1, end: 8 } }] })
  const rt = {
    ensureImage: async () => undefined,
    runCapture: async (spec: { Image: string }) => ({ code: 0, stdout: spec.Image.includes('python') ? csv : report, stderr: '', timedOut: false }),
  } as unknown as SandboxRuntime
  const ws = { sessionId: 's1', exportPatch: async () => '' } as unknown as SandboxWorkspace
  const cfg = sandboxSchema.parse({ enabled: true })
  const def = new Checks(join(tmp(), 'checks'), seed).get('refactor')!
  const found = async (standards = DEFAULT_STANDARDS) => (await detect(def, tmp(), ws, { rt, cfg }, standards)).findings.map((f) => `${f.category} ${f.anchor}`)

  it('measures lizard and jscpd against the defaults', async () => {
    expect(await found()).toEqual(['complexity src/a.ts#branchy', 'duplication src/b.ts#clone:src/c.ts'])
  })

  it("measures them against the repository's own thresholds", async () => {
    expect(await found({ ...DEFAULT_STANDARDS, complexity_max: 30 })).toEqual(['duplication src/b.ts#clone:src/c.ts'])
    expect(await found({ ...DEFAULT_STANDARDS, duplication_min_tokens: 150 })).toEqual(['complexity src/a.ts#branchy'])
  })
})

describe('a review round filters what it recorded before reconciling (§5.5)', () => {
  const servers: Server[] = []
  afterAll(() => servers.forEach((s) => s.close()))
  let n = 0
  const call = (name: string, args: unknown) => ({
    choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: `c${n++}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  })
  type Step = ReturnType<typeof call>

  /** A scripted model: after k tool results it gives step k (the last one from then on). */
  async function model(steps: Step[]): Promise<number> {
    const server = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        const answered = (JSON.parse(body) as { messages: { role: string }[] }).messages.filter((m) => m.role === 'tool').length
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(steps[Math.min(answered, steps.length - 1)]))
      })
    })
    servers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    return (server.address() as { port: number }).port
  }

  async function round(o: { kind: string; files: Record<string, string>; steps: Step[]; checkFile?: string; standards?: Record<string, unknown> }) {
    const port = await model(o.steps)
    const origin = tmp()
    const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@x', ...args], { cwd: origin, encoding: 'utf8' }).trim()
    g('init', '-q', '-b', 'main')
    for (const [f, c] of Object.entries(o.files)) writeFileSync(join(origin, f), c)
    g('add', '-A')
    g('commit', '-qm', 'base')
    const head = g('rev-parse', 'HEAD')
    const data = tmp()
    if (o.checkFile) {
      mkdirSync(join(data, 'checks'), { recursive: true })
      writeFileSync(join(data, 'checks', `${o.kind}.md`), o.checkFile)
    }
    const db = openDb(join(data, 'db.sqlite'))
    db.prepare("INSERT INTO forges (id, kind, name, created_at) VALUES ('f','git','f','now')").run()
    db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, created_at) VALUES ('f~r','f','default','','r',?,'main','now')").run(origin)
    const config = configSchema.parse({
      public_url: 'http://unused',
      inference: { driver: 'openai', url: `http://127.0.0.1:${port}/v1`, model: 'm', timeout_s: 60 },
      standards: o.standards ?? {},
    })
    const app = { db, config: { current: config }, checks: new Checks(join(data, 'checks'), seed), mirrors: new Mirrors(db, data), sessions: new SessionRegistry(), kick: () => undefined } as unknown as App
    await app.mirrors.fetch(getRepo(db, 'f~r'))
    const job: QueueRow = { id: 'q1', job: 'round', repo_key: 'f~r', check_kind: o.kind, scope: 'full', base_sha: null, head_sha: head, foreground: 0, tier: 2, trigger: 'test', state: 'running', created_at: 'now', started_at: null }
    const id = await runRound(app, job)
    const r = db.prepare('SELECT status, report FROM rounds WHERE id = ?').get(id) as { status: string; report: string }
    const anchors = (db.prepare('SELECT anchor FROM findings WHERE repo_key = ? AND check_kind = ? ORDER BY anchor').all('f~r', o.kind) as { anchor: string }[]).map((f) => f.anchor)
    return { ...r, anchors }
  }

  const finding = (category: string, anchor: string) => call('record_finding', { category, anchor, title: `about ${anchor}`, body: 'b', severity: 'minor' })

  it('record: hinted keeps what a detector measured, and reports the rest as not measured', async () => {
    // npm-lockfile is built in and offline: it raises npm:left, whose "*" is not pinned; npm:right is pinned.
    const checkFile = [
      '---', 'kind: refactor', 'title: Hinted', 'revision: 1', 'scopes: [full]', 'agent: review', 'record: hinted', 'detectors: [npm-lockfile]',
      'categories: [unpinned-dependency]', 'defaults: { enabled: true, delivery: report, auto_submit: false, armed: false, cadence_days: 30 }', '---', 'Find unpinned dependencies.', '',
    ].join('\n')
    const r = await round({
      kind: 'refactor', checkFile,
      files: { 'package.json': JSON.stringify({ name: 'fx', private: true, dependencies: { left: '*', right: '1.0.0' } }), 'package-lock.json': '{}' },
      steps: [finding('unpinned-dependency', 'npm:left'), finding('unpinned-dependency', 'npm:right'), call('finish', { summary: 'Two.' })],
    })
    expect(r.status).toBe('done')
    expect(r.anchors).toEqual(['npm:left'])
    expect(r.report).toContain('## Not measured, so not recorded\n\n- about npm:right (`npm:right`)')
  })

  const build = (standards?: Record<string, unknown>) => round({
    kind: 'build', standards,
    files: { 'package.json': JSON.stringify({ name: 'fx', scripts: { test: 'node --test' } }) },
    steps: [finding('missing-ci', 'package.json'), call('finish', { summary: 'No CI.' })],
  })

  it('the standards gate drops missing-ci where CI is not required', async () => {
    const lax = await build({ ci_required: false })
    expect(lax.status).toBe('done')
    expect(lax.anchors).toEqual([])
    expect(lax.report).toContain('## Not asked by the standard\n\n- about package.json (`package.json`): CI is not required')
  })

  it('and keeps it where CI is required', async () => {
    expect((await build()).anchors).toEqual(['package.json'])
  })
})
