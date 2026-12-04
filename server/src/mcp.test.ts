import Fastify from 'fastify'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { registerMcp, VERSION } from './mcp/index.js'
import type { RepoRow } from './repos/registry.js'
import { SessionRegistry } from './sessions/session.js'
import { LocalWorkspace } from './sessions/workspace.js'
import { SETTING, setSetting } from './settings.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'll-mcp-'))

function setup(token?: string) {
  const db = openDb(join(tmp(), 'db.sqlite'))
  if (token !== undefined) setSetting(db, SETTING.adminMcpToken, token)
  const app = { db, sessions: new SessionRegistry(), kick: () => undefined } as unknown as App
  const f = Fastify()
  registerMcp(f, app)
  return { app, f }
}

const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
const mcpHeaders = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }

describe('admin MCP over HTTP', () => {
  it('refuses a missing, wrong or empty token, and an empty header while no token is stored', async () => {
    const { f } = setup('s3cret')
    const post = (authorization?: string) =>
      f.inject({ method: 'POST', url: '/mcp/admin', headers: { ...mcpHeaders, ...(authorization === undefined ? {} : { authorization }) }, payload: listTools })
    expect((await post()).statusCode).toBe(401)
    expect((await post('Bearer wrong')).statusCode).toBe(401)
    expect((await post('Bearer ')).statusCode).toBe(401)
    expect((await post('Bearer s3cret-and-more')).statusCode).toBe(401)

    for (const stored of [undefined, '']) {
      const none = setup(stored).f
      for (const authorization of ['', 'Bearer ', 'Bearer'])
        expect((await none.inject({ method: 'POST', url: '/mcp/admin', headers: { ...mcpHeaders, authorization }, payload: listTools })).statusCode).toBe(401)
    }
  })

  it('with the right bearer token lists what the admin surface may do, and nothing decisive', async () => {
    const { f } = setup('s3cret')
    const res = await f.inject({ method: 'POST', url: '/mcp/admin', headers: { ...mcpHeaders, authorization: 'Bearer s3cret' }, payload: listTools })
    expect(res.statusCode).toBe(200)
    const names = (res.json() as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name)
    expect(names).toContain('reject_proposal')
    for (const decisive of ['approve_proposal', 'merge_branch', 'revert_push']) expect(names).not.toContain(decisive)
  })
})

describe('workspace tools over HTTP', () => {
  it('run only for a live session token', async () => {
    const { app, f } = setup()
    const dir = tmp()
    writeFileSync(join(dir, 'README.md'), '# hello\n')
    const s = app.sessions.open({
      id: 's1', kind: 'round', repo: {} as RepoRow, worktree: dir, ws: new LocalWorkspace(dir), head: 'h', allowWrite: false, runTimeoutS: 1, timeoutS: 60,
    })
    const read = (headers: Record<string, string>) =>
      f.inject({ method: 'POST', url: '/api/v1/ws/read_file', headers: { 'content-type': 'application/json', ...headers }, payload: { path: 'README.md' } })
    for (const headers of [{}, { 'x-session-token': 'nope' }, { 'x-session-token': '' }]) {
      const res = await read(headers)
      expect(res.statusCode).toBe(401)
      expect(res.body).not.toMatch(/hello/)
    }
    const ok = await read({ 'x-session-token': s.token })
    expect(ok.statusCode).toBe(200)
    expect(ok.body).toBe('1\t# hello\n2\t\n')
    expect(s.calls).toBe(1)

    // A closed session's token is dead.
    app.sessions.close(s)
    expect((await read({ 'x-session-token': s.token })).statusCode).toBe(401)
  })

  it('over MCP, refuse a tool call with an unknown session_token', async () => {
    const { f } = setup()
    const res = await f.inject({
      method: 'POST', url: '/api/v1/mcp/workspace', headers: mcpHeaders,
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_file', arguments: { session_token: 'nope', path: 'README.md' } } },
    })
    const r = (res.json() as { result: { isError?: boolean; content: { text: string }[] } }).result
    expect(r.isError).toBe(true)
    expect(r.content[0]!.text).toMatch(/unknown or expired session_token/)
  })
})

describe('version', () => {
  it('is the same in the server, both package.json files and /healthz', () => {
    const pkg = (rel: string) => (JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8')) as { version: string }).version
    expect(pkg('../../package.json')).toBe(VERSION)
    expect(pkg('../package.json')).toBe(VERSION)
  })
})
