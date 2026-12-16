import { createServer, type Server } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { listItems, openAlert } from './activity/index.js'
import type { CheckDef } from './checks/index.js'
import { configSchema } from './config/index.js'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import type { RepoRow } from './repos/registry.js'
import { detect } from './sandbox/detect.js'
import { openWorkspace, SandboxError } from './sandbox/index.js'
import type { SandboxRuntime } from './sandbox/runtime.js'
import { drive, infraAlert, isInfra } from './sessions/engine.js'
import { SessionRegistry } from './sessions/session.js'
import type { Workspace } from './sessions/workspace.js'
import { LocalWorkspace } from './sessions/workspace.js'
import { InferenceError } from './inference/types.js'

// No Docker here: the container itself is stood in for, so openWorkspace's own bookkeeping is what runs.
let sandboxFails: SandboxError | undefined
vi.mock('./sandbox/workspace.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sandbox/workspace.js')>()),
  openSandbox: async () => {
    if (sandboxFails) throw sandboxFails
    return { dispose: async () => undefined }
  },
}))

const tmp = () => mkdtempSync(join(tmpdir(), 'll-rec-'))

/** A model that either calls `finish` (one workspace call) or only talks (none). */
let mode: 'work' | 'talk' = 'work'
let server: Server
let port = 0

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.setHeader('content-type', 'application/json')
      const message =
        mode === 'work'
          ? { role: 'assistant', content: null, tool_calls: [{ id: 'f', type: 'function', function: { name: 'finish', arguments: '{"summary":"done"}' } }] }
          : { role: 'assistant', content: 'I reviewed nothing.' }
      res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as { port: number }).port
})
afterAll(() => server?.close())

function setup(extra: Record<string, unknown> = {}) {
  const data = tmp()
  const db = openDb(join(data, 'db.sqlite'))
  const config = configSchema.parse({ public_url: 'http://127.0.0.1:1', inference: { driver: 'openai', url: `http://127.0.0.1:${port}/v1`, timeout_s: 60 }, ...extra })
  const app = { db, config: { current: config } } as unknown as App
  const worktree = tmp()
  const session = () =>
    new SessionRegistry().open({ id: 'r1', kind: 'round', repo: {} as RepoRow, worktree, ws: new LocalWorkspace(worktree), head: 'abc', allowWrite: false, timeoutS: 60, runTimeoutS: 60 })
  return { app, db, session, worktree }
}

describe('an inference outage alert closes when the backend works again', () => {
  it('the alert infraAlert opens is resolved by a session that reached the workspace', async () => {
    const { app, db, session } = setup()
    // Opened the way a blocked round opens it, so a renamed kind breaks this test.
    infraAlert(app, new InferenceError('cannot reach', 'missing'))
    infraAlert(app, new InferenceError('refused', 'auth'))
    expect(listItems(db, { state: 'open' })).toHaveLength(2)
    mode = 'work'
    await drive(app, session(), 'review', 'r1')
    expect(listItems(db, { state: 'open' })).toEqual([])
    const resolved = listItems(db, { state: 'resolved' })
    expect(resolved.map((i) => i.ref_id).sort()).toEqual(['inference.auth', 'inference.missing'])
    for (const i of resolved) expect(i).toMatchObject({ resolution: 'recovered' })
  })

  it('a backend that answered but made no workspace call does not close it', async () => {
    const { app, db, session } = setup()
    openAlert(db, 'inference.missing', 'Inference backend unreachable', 'x')
    mode = 'talk'
    await expect(drive(app, session(), 'review', 'r1')).rejects.toThrow(/no workspace call/)
    expect(listItems(db, { state: 'open' }).map((i) => i.ref_id)).toEqual(['inference.missing'])
  })
})

describe('a sandbox outage alert closes when a sandbox opens again', () => {
  it('closes the unreachable and container alerts, and leaves an image alert for a person', async () => {
    const { app, db, worktree } = setup({ sandbox: { enabled: true } })
    // Opened the way a blocked round opens them, so a renamed kind breaks this test.
    for (const kind of ['unreachable', 'container', 'image'] as const) infraAlert(app, new SandboxError('down', kind))
    expect(listItems(db, { state: 'open' })).toHaveLength(3)
    sandboxFails = new SandboxError('still down', 'unreachable')
    await expect(openWorkspace(app, { sessionId: 's1', worktree, head: 'abc' })).rejects.toThrow(/still down/)
    expect(listItems(db, { state: 'open' })).toHaveLength(3)
    sandboxFails = undefined
    await openWorkspace(app, { sessionId: 's2', worktree, head: 'abc' })
    expect(listItems(db, { state: 'open' }).map((i) => i.ref_id)).toEqual(['sandbox.image'])
    const resolved = listItems(db, { state: 'resolved' })
    expect(resolved.map((i) => i.ref_id).sort()).toEqual(['sandbox.container', 'sandbox.unreachable'])
    for (const i of resolved) expect(i).toMatchObject({ resolution: 'recovered' })
  })

  it('a scanner that crashed in an open sandbox is not reported as recovered by the next sandbox that opens', async () => {
    const { app, db, worktree } = setup({ sandbox: { enabled: true } })
    const rt = {
      ensureImage: async () => undefined,
      runCapture: async () => ({ code: 2, stdout: '', stderr: 'scanner crashed', timedOut: false }),
    } as unknown as SandboxRuntime
    const check = {
      kind: 'cve',
      categories: ['cve'],
      detectors: [{ name: 'osv-scanner', image: 'osv:broken', run: ['scan'], ok_exit: [1], format: 'osv-json' }],
    } as unknown as CheckDef
    const ws = { sessionId: 's1', exportPatch: async () => '' } as unknown as Workspace
    let err: unknown
    try {
      await detect(check, worktree, ws, { rt, cfg: app.config.current.sandbox })
    } catch (e) {
      err = e
    }
    // The round is still blocked: a scanner that crashed says nothing about the repository.
    expect(isInfra(err)).toBe(true)
    infraAlert(app, err)
    sandboxFails = undefined
    await openWorkspace(app, { sessionId: 's2', worktree, head: 'abc' })
    expect(listItems(db, { state: 'resolved' })).toEqual([])
  })
})
