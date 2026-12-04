import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { registerGateGuard } from './api/gate.js'

function setup(hosts: string[] | undefined, resolve?: (h: string) => Promise<string[]>) {
  const f = Fastify()
  registerGateGuard(f, hosts, resolve)
  f.get('/api/v1/settings/mcp-token', async () => ({ token: 'secret' }))
  f.post('/api/v1/ws/:tool', async () => 'ws')
  f.post('/api/v1/mcp/workspace', async () => 'mcp')
  f.get('/healthz', async () => ({ ok: true }))
  return f
}

describe('gate guard on /api/v1', () => {
  it('refuses a caller that is not the gate, even with a forged X-Forwarded-For', async () => {
    const f = setup(['10.9.9.9'])
    const res = await f.inject({ method: 'GET', url: '/api/v1/settings/mcp-token', headers: { 'x-forwarded-for': '10.9.9.9' } })
    expect(res.statusCode).toBe(403)
    expect(res.body).not.toContain('secret')
  })

  it('serves the gate, resolved by name', async () => {
    const f = setup(['gate'], async (h) => (h === 'gate' ? ['127.0.0.1'] : []))
    expect((await f.inject({ method: 'GET', url: '/api/v1/settings/mcp-token' })).statusCode).toBe(200)
  })

  it('fails closed when the gate name does not resolve', async () => {
    const f = setup(['gate'], async () => {
      throw new Error('ENOTFOUND')
    })
    expect((await f.inject({ method: 'GET', url: '/api/v1/settings/mcp-token' })).statusCode).toBe(403)
  })

  it('leaves session-token routes and health alone', async () => {
    const f = setup(['10.9.9.9'])
    expect((await f.inject({ method: 'POST', url: '/api/v1/ws/read_file', payload: {} })).statusCode).toBe(200)
    expect((await f.inject({ method: 'POST', url: '/api/v1/mcp/workspace', payload: {} })).statusCode).toBe(200)
    expect((await f.inject({ method: 'GET', url: '/healthz' })).statusCode).toBe(200)
  })

  it('does nothing when no gate is configured', async () => {
    const f = setup(undefined)
    expect((await f.inject({ method: 'GET', url: '/api/v1/settings/mcp-token' })).statusCode).toBe(200)
  })
})
