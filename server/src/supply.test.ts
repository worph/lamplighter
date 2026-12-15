import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BUILTIN_DETECTORS, Checks } from './checks/index.js'
import { licenseVerdict, npmLicenses, npmLockfile, npmMaintained, unpinned } from './checks/detectors/supply.js'
import { npmOutdated, rangeAllows, runDetectors } from './checks/detectors/index.js'

const repo = (files: Record<string, unknown>) => {
  const dir = mkdtempSync(join(tmpdir(), 'll-supply-'))
  for (const [f, body] of Object.entries(files)) writeFileSync(join(dir, f), typeof body === 'string' ? body : JSON.stringify(body))
  return dir
}

/** A registry that answers from a table of URL suffixes; anything else is a 404. */
const registry = (routes: Record<string, unknown>) =>
  (async (url: string | URL | Request) => {
    const u = String(url).replace('https://registry.npmjs.org/', '')
    if (!(u in routes)) return new Response('not found', { status: 404 })
    const body = routes[u]
    if (body instanceof Response) return body
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 })
  }) as typeof fetch

const DAY = 86_400_000
const NOW = Date.parse('2026-12-01T00:00:00Z')

describe('supply chain: pinning', () => {
  it('accepts what a lockfile holds still, and names what it cannot', () => {
    for (const ok of ['^1.2.3', '~1.2.3', '1.2.3', '>=1.2.0 <2', 'file:../x', 'workspace:*', 'npm:other@^2.0.0', 'user/repo#0123abcd', 'git+https://h/x.git#0123456789abcdef0123456789abcdef01234567'])
      expect(unpinned(ok), ok).toBeNull()
    for (const bad of ['*', '', 'latest', 'x', '>=2', '> 1.0', 'user/repo', 'user/repo#main', 'github:user/repo#v1.0.0', 'https://example.com/x.tgz', 'npm:other@*'])
      expect(unpinned(bad), bad).toBeTruthy()
  })

  it('reads an npm alias without a version as accepting any version', () => {
    expect(unpinned('npm:foo')).toMatch(/accepts any version/)
    expect(unpinned('npm:@scope/pkg')).toMatch(/accepts any version/)
    expect(unpinned('npm:@scope/pkg@^1.0.0')).toBeNull()
    expect(unpinned('npm:@scope/pkg@latest')).toMatch(/accepts any version/)
  })

  it('reports a missing lockfile, as major for an application', () => {
    const app = npmLockfile(repo({ 'package.json': { private: true, dependencies: { a: '^1.0.0' } } }))
    expect(app.findings).toEqual([expect.objectContaining({ category: 'missing-lockfile', anchor: 'package.json', severity: 'major' })])
    const lib = npmLockfile(repo({ 'package.json': { dependencies: { a: '^1.0.0' } } }))
    expect(lib.findings[0]).toMatchObject({ severity: 'minor' })
    expect(npmLockfile(repo({ 'package.json': { name: 'empty' } })).findings).toEqual([])
    expect(npmLockfile(repo({ 'package.json': { dependencies: { a: '^1.0.0' } }, 'pnpm-lock.yaml': '' })).findings).toEqual([])
  })

  it('reports unpinned specs, as major without a lockfile', () => {
    const r = npmLockfile(repo({ 'package.json': { dependencies: { a: '*', b: '^1.0.0' }, devDependencies: { c: 'latest' } }, 'package-lock.json': {} }))
    expect(r.findings.map((f) => [f.category, f.anchor, f.severity])).toEqual([
      ['unpinned-dependency', 'npm:a', 'minor'],
      ['unpinned-dependency', 'npm:c', 'minor'],
    ])
    const bare = npmLockfile(repo({ 'package.json': { dependencies: { a: '*', b: '^1.0.0' }, devDependencies: { c: 'latest' } } }))
    expect(bare.findings.map((f) => [f.category, f.anchor, f.severity])).toEqual([
      ['unpinned-dependency', 'npm:a', 'major'],
      ['unpinned-dependency', 'npm:c', 'major'],
      ['missing-lockfile', 'package.json', 'minor'],
    ])
  })
})

describe('supply chain: npm workspaces', () => {
  it('reads each workspace package.json, and skips dependencies between workspaces', async () => {
    const dir = repo({ 'package.json': { private: true, workspaces: ['server', 'packages/*'], devDependencies: { typescript: '^5.0.0' } }, 'package-lock.json': {} })
    for (const [d, pkg] of [
      ['server', { name: '@me/server', dependencies: { matter: '^4.0.0', '@me/ui': '*' } }],
      ['packages/ui', { name: '@me/ui', dependencies: { loose: '>=1', '@me/server': '*' } }],
    ] as const) {
      mkdirSync(join(dir, d), { recursive: true })
      writeFileSync(join(dir, d, 'package.json'), JSON.stringify(pkg))
    }
    const pins = npmLockfile(dir)
    expect(pins.findings.map((f) => [f.anchor, f.body])).toEqual([['npm:loose', expect.stringMatching(/^packages\/ui\/package\.json asks for/)]])
    const seen: string[] = []
    const r = await npmMaintained(dir, (async (u: string | URL | Request) => (seen.push(String(u)), new Response('', { status: 404 }))) as typeof fetch, NOW)
    expect(r.findings).toEqual([])
    expect(seen.map((u) => u.replace('https://registry.npmjs.org/', '')).sort()).toEqual(['loose', 'matter', 'typescript'])
  })
})

describe('supply chain: licenses', () => {
  it('judges an SPDX expression against the project', () => {
    expect(licenseVerdict('MIT', 'UNLICENSED')).toBe('ok')
    expect(licenseVerdict('GPL-3.0-only', 'MIT')).toBe('conflict')
    expect(licenseVerdict('GPL-3.0-or-later', undefined)).toBe('conflict')
    expect(licenseVerdict('GPL-3.0-only', 'GPL-3.0-or-later')).toBe('ok')
    expect(licenseVerdict('AGPL-3.0', 'AGPL-3.0')).toBe('ok')
    expect(licenseVerdict('SSPL-1.0', 'AGPL-3.0')).toBe('conflict')
    expect(licenseVerdict('(MIT OR GPL-2.0)', 'MIT')).toBe('ok')
    expect(licenseVerdict('MIT AND GPL-2.0', 'MIT')).toBe('conflict')
    expect(licenseVerdict('GPL-2.0 WITH Classpath-exception-2.0', 'MIT')).toBe('conflict')
    expect(licenseVerdict('LGPL-3.0', 'MIT')).toBe('ok')
    expect(licenseVerdict('MPL-2.0', 'Apache-2.0')).toBe('ok')
    expect(licenseVerdict('LGPL-2.1', 'MIT')).toBe('ok')
    expect(licenseVerdict(undefined, 'MIT')).toBe('unknown')
    expect(licenseVerdict('SEE LICENSE IN LICENSE.md', 'MIT')).toBe('unknown')
  })

  it('keeps SPDX parentheses: an AND over a grouped OR still requires its other part', () => {
    expect(licenseVerdict('GPL-3.0-only AND (MIT OR Apache-2.0)', 'MIT')).toBe('conflict')
    expect(licenseVerdict('(MIT OR Apache-2.0) AND GPL-3.0-only', 'MIT')).toBe('conflict')
    expect(licenseVerdict('(MIT OR Apache-2.0) AND BSD-3-Clause', 'MIT')).toBe('ok')
    expect(licenseVerdict('(GPL-2.0 AND MIT) OR Apache-2.0', 'MIT')).toBe('ok')
    expect(licenseVerdict('MIT AND GPL-2.0 OR Apache-2.0', 'MIT')).toBe('ok')
    expect(licenseVerdict('(GPL-2.0 WITH Classpath-exception-2.0 OR MIT) AND SSPL-1.0', 'MIT')).toBe('conflict')
  })

  it('checks what ships, not dev dependencies, and asks the registry when the lockfile has no license', async () => {
    const dir = repo({
      'package.json': { license: 'MIT', dependencies: { a: '^1.0.0' } },
      'package-lock.json': {
        packages: {
          '': { license: 'MIT' },
          'node_modules/a': { version: '1.0.0', license: 'MIT' },
          'node_modules/gpl': { version: '2.0.0', license: 'GPL-3.0' },
          'node_modules/devgpl': { version: '1.0.0', license: 'GPL-3.0', dev: true },
          'node_modules/old': { version: '1.17.0' },
          'node_modules/gone': { version: '0.0.1' },
          'node_modules/@me/server': { link: true },
        },
      },
    })
    const r = await npmLicenses(dir, registry({ 'old/1.17.0': { licenses: [{ type: 'MIT' }] } }))
    expect(r.findings.map((f) => [f.category, f.anchor, f.severity])).toEqual([
      ['unknown-license', 'npm:gone', 'minor'],
      ['license-conflict', 'npm:gpl', 'major'],
    ])
  })

  it('judges every version of a package, not only the first the lockfile lists', async () => {
    const dir = repo({
      'package.json': { license: 'MIT', dependencies: { foo: '^1.0.0', bar: '^1.0.0' } },
      'package-lock.json': {
        packages: {
          '': { license: 'MIT' },
          'node_modules/foo': { version: '1.0.0', license: 'MIT' },
          'node_modules/bar': { version: '1.0.0', license: 'MIT' },
          'node_modules/bar/node_modules/foo': { version: '2.0.0', license: 'GPL-3.0-only' },
        },
      },
    })
    const r = await npmLicenses(dir, registry({}))
    expect(r.findings.map((f) => [f.category, f.anchor, f.severity])).toEqual([['license-conflict', 'npm:foo', 'major']])
    expect(r.findings[0]!.title).toContain('foo@2.0.0 is GPL-3.0-only')
  })

  it('accepts UNLICENSED packages in a private project, as its own organisation’s', async () => {
    const lock = { packages: { 'node_modules/@org/lib': { version: '1.0.0', license: 'UNLICENSED' } } }
    const priv = await npmLicenses(repo({ 'package.json': { private: true, license: 'UNLICENSED' }, 'package-lock.json': lock }), registry({}))
    expect(priv.findings).toEqual([])
    const open = await npmLicenses(repo({ 'package.json': { license: 'MIT' }, 'package-lock.json': lock }), registry({}))
    expect(open.findings[0]).toMatchObject({ category: 'unknown-license' })
  })

  it('does not report a license the registry could not be asked about', async () => {
    const dir = repo({ 'package.json': { license: 'MIT' }, 'package-lock.json': { packages: { 'node_modules/x': { version: '1.0.0' } } } })
    const r = await npmLicenses(dir, registry({ 'x/1.0.0': new Response('busy', { status: 503 }) }))
    expect(r.findings).toEqual([])
    expect(r.notes.join(' ')).toMatch(/x: registry → 503/)
    expect(r.unchecked).toEqual(['npm:x'])
  })
})

describe('supply chain: maintenance', () => {
  const lock = (deps: Record<string, string>) => ({ packages: Object.fromEntries(Object.entries(deps).map(([n, v]) => [`node_modules/${n}`, { version: v }])) })
  const doc = (latest: string, published: string, versions: Record<string, { deprecated?: string }> = {}) => ({ 'dist-tags': { latest }, time: { [latest]: published }, versions: { [latest]: {}, ...versions } })

  it('reports a deprecated installed version, an end-of-life package and an abandoned one', async () => {
    const dir = repo({
      'package.json': { dependencies: { req: '^2.0.0', eol: '^1.0.0', stale: '^1.0.0', fresh: '^3.0.0' }, devDependencies: { '@types/old': '^1.0.0', devdep: '^1.0.0' } },
      'package-lock.json': lock({ req: '2.88.0', eol: '1.0.0', stale: '1.0.0', fresh: '3.1.0', '@types/old': '1.0.0', devdep: '1.0.0' }),
    })
    const r = await npmMaintained(
      dir,
      registry({
        req: doc('2.88.2', '2020-02-11T00:00:00Z', { '2.88.0': { deprecated: 'request has been deprecated' } }),
        eol: { 'dist-tags': { latest: '1.1.0' }, time: { '1.1.0': '2026-01-01T00:00:00Z' }, versions: { '1.0.0': {}, '1.1.0': { deprecated: 'use other instead' } } },
        stale: doc('1.0.0', new Date(NOW - 800 * DAY).toISOString()),
        fresh: doc('3.1.0', new Date(NOW - 30 * DAY).toISOString()),
        '@types%2Fold': doc('1.0.0', '2018-01-01T00:00:00Z'),
        devdep: doc('1.0.0', '2026-01-01T00:00:00Z', { '1.0.0': { deprecated: 'gone' } }),
      }),
      NOW,
    )
    expect(r.findings.map((f) => [f.category, f.anchor, f.severity])).toEqual([
      ['deprecated-package', 'npm:devdep', 'minor'],
      ['deprecated-package', 'npm:eol', 'major'],
      ['deprecated-package', 'npm:req', 'major'],
      ['unmaintained-package', 'npm:stale', 'minor'],
    ])
    expect(r.findings.find((f) => f.anchor === 'npm:req')!.body).toMatch(/request has been deprecated/)
    expect(r.findings.find((f) => f.anchor === 'npm:stale')!.title).toMatch(/no release for 2 years/)
  })

  it('reads only the version document of a package too large to read whole', async () => {
    const dir = repo({ 'package.json': { dependencies: { big: '^5.0.0', bigdep: '^1.0.0' } }, 'package-lock.json': lock({ big: '5.0.0', bigdep: '1.0.0' }) })
    const huge = JSON.stringify({ 'dist-tags': { latest: '5.0.0' }, time: { '5.0.0': '2010-01-01T00:00:00Z' }, pad: 'x'.repeat(2_100_000) })
    const r = await npmMaintained(
      dir,
      registry({ big: huge, 'big/5.0.0': { version: '5.0.0' }, bigdep: huge, 'bigdep/1.0.0': { version: '1.0.0', deprecated: 'moved' } }),
      NOW,
    )
    expect(r.findings.map((f) => [f.category, f.anchor])).toEqual([['deprecated-package', 'npm:bigdep']])
  })

  it('notes a failed version lookup for a package too large to read whole', async () => {
    const dir = repo({ 'package.json': { dependencies: { big: '^5.0.0' } }, 'package-lock.json': lock({ big: '5.0.0' }) })
    const huge = JSON.stringify({ pad: 'x'.repeat(2_100_000) })
    const r = await npmMaintained(dir, registry({ big: huge, 'big/5.0.0': new Response('busy', { status: 503 }) }), NOW)
    expect(r.findings).toEqual([])
    expect(r.notes.join(' ')).toMatch(/big: registry → 503, deprecation not checked/)
    expect(r.unchecked).toEqual(['npm:big'])
  })

  it('does not take a malformed package.json or lockfile for a missing one', async () => {
    expect(() => npmLockfile(repo({ 'package.json': '{ not json' }))).toThrow(/package\.json is not valid JSON/)
    const dir = repo({ 'package.json': { dependencies: { a: '^1.0.0' } }, 'package-lock.json': '{ not json' })
    await expect(npmLicenses(dir, registry({}))).rejects.toThrow(/package-lock\.json is not valid JSON/)
    await expect(npmMaintained(dir, registry({}), NOW)).rejects.toThrow(/package-lock\.json is not valid JSON/)
  })

  it('skips local, git and unknown packages, and notes a registry failure', async () => {
    const dir = repo({ 'package.json': { dependencies: { local: 'file:../x', fork: 'user/repo#0123abc', private: '^1.0.0', down: '^1.0.0' } } })
    const r = await npmMaintained(dir, registry({ down: new Response('oops', { status: 500 }) }), NOW)
    expect(r.findings).toEqual([])
    expect(r.notes.join(' ')).toMatch(/down: registry → 500/)
    // A 404 is an answer (nothing to check); a failure is not, so `down` keeps any finding it had.
    expect(r.unchecked).toEqual(['npm:down'])
    expect(r.notes[0]).toMatch(/^2 direct dependencies/)
  })
})

describe('registry failures', () => {
  it('npm-outdated names what it could not compare, so a full deps round keeps its findings', async () => {
    const dir = repo({ 'package.json': { dependencies: { old: '^1.0.0', down: '^1.0.0', gone: '^1.0.0', flaky: '^1.0.0' } } })
    const flaky = (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch
    const reg = registry({ 'old/latest': { version: '3.0.0' }, 'down/latest': new Response('busy', { status: 503 }) })
    const r = await npmOutdated(dir, (async (u: string | URL | Request) => (String(u).includes('/flaky/') ? flaky(u) : reg(u))) as typeof fetch)
    expect(r.findings.map((f) => f.anchor)).toEqual(['npm:old'])
    expect([...r.unchecked!].sort()).toEqual(['npm:down', 'npm:flaky'])
    expect(r.notes.join(' ')).toMatch(/not checked, the registry failed: down, flaky/)
  })
})

describe('in-range bumps (§6.6)', () => {
  it('npm-outdated does not raise a version the declared range already takes', async () => {
    const dir = repo({ 'package.json': { dependencies: { caret: '^1.2.0', tilde: '~1.2.0', zero: '^0.3.0', exact: '1.2.0', major: '^1.0.0' } } })
    const reg = registry({ 'caret/latest': { version: '1.9.0' }, 'tilde/latest': { version: '1.9.0' }, 'zero/latest': { version: '0.5.0' }, 'exact/latest': { version: '1.9.0' }, 'major/latest': { version: '3.0.0' } })
    const r = await npmOutdated(dir, reg)
    expect(r.findings.map((f) => f.anchor)).toEqual(['npm:exact', 'npm:major', 'npm:tilde', 'npm:zero'])
    expect([rangeAllows('^1.2.0', '1.9.0'), rangeAllows('~1.2.0', '1.2.9'), rangeAllows('^0.3.0', '0.3.9'), rangeAllows('^0.3.0', '0.4.0'), rangeAllows('1.2.0', '1.2.0')]).toEqual([true, true, true, false, false])
  })
})

describe('detector dispatch', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('runs every detector a seeded check names, and finds a missing lockfile through it', async () => {
    const checks = new Checks(mkdtempSync(join(tmpdir(), 'll-supply-')), fileURLToPath(new URL('../../seed', import.meta.url)))
    const named = new Set<string>(BUILTIN_DETECTORS)
    for (const c of checks.list())
      for (const d of c.detectors as (string | { fallback?: string })[]) {
        if (typeof d === 'string') named.add(d)
        else if (d.fallback) named.add(d.fallback)
      }
    expect([...named]).toEqual(expect.arrayContaining(['npm-lockfile', 'npm-licenses', 'npm-maintained', 'npm-outdated', 'osv']))
    // A local dependency and no lockfile: nothing to ask a registry about, so no detector goes online.
    const fetched: string[] = []
    vi.stubGlobal('fetch', async (u: string | URL | Request) => (fetched.push(String(u)), new Response('', { status: 500 })))
    const dir = repo({ 'package.json': { private: true, dependencies: { local: 'file:../x' } } })
    for (const name of named) {
      const r = await runDetectors([name], dir)
      expect(r.notes.join(' '), name).not.toMatch(/unknown detector/)
      if (name === 'npm-lockfile') expect(r.findings).toEqual([expect.objectContaining({ category: 'missing-lockfile', anchor: 'package.json', severity: 'major' })])
    }
    expect(fetched).toEqual([])
    expect((await runDetectors(['nope'], dir)).notes).toEqual(['unknown detector nope'])
  })
})
