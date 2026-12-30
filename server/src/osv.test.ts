import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { osv } from './checks/detectors/index.js'

describe('osv details', () => {
  it('keeps a vulnerability whose details could not be read, and names it in a note', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'll-osv-'))
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/a': { version: '1.0.0' }, 'node_modules/b': { version: '2.0.0' } } }))
    const fetchImpl = (async (url: string | URL | Request) => {
      const u = String(url)
      if (u.endsWith('/querybatch')) return Response.json({ results: [{ vulns: [{ id: 'GHSA-read' }] }, { vulns: [{ id: 'GHSA-refused' }, { id: 'GHSA-down' }] }] })
      if (u.endsWith('/GHSA-read')) return Response.json({ id: 'GHSA-read', summary: 'bad', database_specific: { severity: 'CRITICAL' } })
      if (u.endsWith('/GHSA-refused')) return Response.json({ code: 13, message: 'internal' }, { status: 500 })
      throw new Error('unreachable')
    }) as typeof fetch
    const r = await osv(dir, fetchImpl)
    expect(r.findings.map((f) => [f.anchor, f.severity])).toEqual([['npm:a@1.0.0', 'critical'], ['npm:b@2.0.0', 'minor']])
    expect(r.findings[1]!.body).toContain('**GHSA-refused**')
    expect(r.notes).toEqual(['severity unknown, counted as minor (OSV details could not be read): GHSA-down, GHSA-refused', '2 packages checked against OSV'])
  })
})
