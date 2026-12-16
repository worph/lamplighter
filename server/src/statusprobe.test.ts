import Fastify from 'fastify'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { addItem, resolveItem } from './activity/index.js'
import { registerStatus } from './api/status.js'
import { openDb } from './db/index.js'

describe('/status/activity', () => {
  it('is 200 with nothing awaiting a person, 503 once something does, and counts only', async () => {
    const db = openDb(join(mkdtempSync(join(tmpdir(), 'll-status-')), 'db.sqlite'))
    const f = Fastify()
    registerStatus(f, db)
    const get = () => f.inject({ method: 'GET', url: '/status/activity' })

    expect((await get()).statusCode).toBe(200)
    expect((await get()).json()).toEqual({ ok: true, awaiting: 0, by_kind: {} })

    // Records ask for nothing.
    addItem(db, { kind: 'pushed', title: 'landed' })
    addItem(db, { kind: 'report', title: 'round report' })
    expect((await get()).statusCode).toBe(200)

    const item = addItem(db, { kind: 'proposal-ready', title: 'secret-repo: fix', repo: 'gh~o~secret-repo' })
    addItem(db, { kind: 'alert', title: 'blocked' })
    const res = await get()
    expect(res.statusCode).toBe(503)
    expect(res.json()).toEqual({ ok: false, awaiting: 2, by_kind: { 'proposal-ready': 1, alert: 1 } })
    expect(res.body).not.toContain('secret-repo')

    resolveItem(db, item.id, 'approved')
    expect((await get()).json().awaiting).toBe(1)
  })
})
