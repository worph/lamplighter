import Fastify from 'fastify'
import { createHmac } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { App } from './context.js'
import { openDb } from './db/index.js'
import { registerHooks } from './hooks/index.js'

const SECRET = 'hook-secret'
const sign = (body: string, secret = SECRET) => createHmac('sha256', secret).update(body).digest('hex')

function setup() {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'll-hooks-')), 'db.sqlite'))
  db.prepare("INSERT INTO forges (id, kind, name, webhook_secret, created_at) VALUES ('gh','github','gh',?,'1'), ('gt','gitea','gt',?,'2'), ('bare','github','bare',NULL,'3')").run(SECRET, SECRET)
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default','Default','')").run()
  for (const [key, forge] of [['gh~o~r', 'gh'], ['gt~o~r', 'gt'], ['bare~o~r', 'bare']])
    db.prepare("INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, last_fetch_at, created_at) VALUES (?, ?, 'default', 'o', 'r', 'x', 'main', 'then', 'now')").run(key, forge)
  let kicks = 0
  let polls = 0
  const app = { db, kick: () => void kicks++ } as unknown as App
  const f = Fastify()
  registerHooks(f, app, () => void polls++)
  const lastFetch = (key: string) => (db.prepare('SELECT last_fetch_at FROM repos WHERE key = ?').get(key) as { last_fetch_at: string | null }).last_fetch_at
  return { f, lastFetch, kicks: () => kicks, polls: () => polls }
}

// Pretty-printed on purpose: a signature over re-serialised JSON would not match these bytes.
const push = (ref: string, owner: Record<string, string>) => JSON.stringify({ ref, repository: { name: 'r', owner } }, null, 2)

const ROUTES = [
  { kind: 'github', forge: 'gh', repo: 'gh~o~r', sigHeader: 'x-hub-signature-256', eventHeader: 'x-github-event', prefix: 'sha256=', owner: { login: 'o' } },
  { kind: 'gitea', forge: 'gt', repo: 'gt~o~r', sigHeader: 'x-gitea-signature', eventHeader: 'x-gitea-event', prefix: '', owner: { username: 'o' } },
] as const

describe.each(ROUTES)('$kind push webhook', (r) => {
  const send = (f: ReturnType<typeof setup>['f'], body: string, headers: Record<string, string>, forge: string = r.forge) =>
    f.inject({ method: 'POST', url: `/hooks/${r.kind}/${forge}`, headers: { 'content-type': 'application/json', ...headers }, payload: body })

  it('refuses a missing, wrong or wrongly prefixed signature, and changes nothing', async () => {
    const s = setup()
    const body = push('refs/heads/main', r.owner)
    const otherPrefix = r.prefix ? '' : 'sha256='
    for (const sig of [undefined, '', `${r.prefix}${sign(body, 'not-the-secret')}`, `${otherPrefix}${sign(body)}`, `${r.prefix}${sign(JSON.stringify(JSON.parse(body)))}`]) {
      const res = await send(s.f, body, { [r.eventHeader]: 'push', ...(sig === undefined ? {} : { [r.sigHeader]: sig }) })
      expect(res.statusCode, String(sig)).toBe(401)
    }
    expect(s.lastFetch(r.repo)).toBe('then')
    expect(s.polls()).toBe(0)
    expect(s.kicks()).toBe(0)
  })

  it('makes the repo due on a signed push to its line, and only then', async () => {
    const s = setup()
    const other = push('refs/heads/feature', r.owner)
    const off = await send(s.f, other, { [r.eventHeader]: 'push', [r.sigHeader]: `${r.prefix}${sign(other)}` })
    expect(off.statusCode).toBe(200)
    expect(off.json()).toEqual({ matched: false })
    expect(s.lastFetch(r.repo)).toBe('then')
    expect(s.polls()).toBe(0)

    const body = push('refs/heads/main', r.owner)
    const ping = await send(s.f, body, { [r.eventHeader]: 'ping', [r.sigHeader]: `${r.prefix}${sign(body)}` })
    expect(ping.json()).toEqual({ ignored: 'ping' })
    expect(s.lastFetch(r.repo)).toBe('then')

    const res = await send(s.f, body, { [r.eventHeader]: 'push', [r.sigHeader]: `${r.prefix}${sign(body)}` })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ matched: true })
    expect(s.lastFetch(r.repo)).toBeNull()
    expect(s.polls()).toBe(1)
    expect(s.kicks()).toBe(1)
  })

  it('answers 404 for a forge of the other kind or one without a secret', async () => {
    const s = setup()
    const body = push('refs/heads/main', r.owner)
    const headers = { [r.eventHeader]: 'push', [r.sigHeader]: `${r.prefix}${sign(body)}` }
    expect((await send(s.f, body, headers, r.forge === 'gh' ? 'gt' : 'gh')).statusCode).toBe(404)
    if (r.kind === 'github') expect((await send(s.f, body, headers, 'bare')).statusCode).toBe(404)
    expect(s.lastFetch('gh~o~r')).toBe('then')
    expect(s.lastFetch('gt~o~r')).toBe('then')
    expect(s.lastFetch('bare~o~r')).toBe('then')
    expect(s.polls()).toBe(0)
  })
})
