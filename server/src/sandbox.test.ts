import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Checks } from './checks/index.js'
import { fromOsvJson, fromSarif } from './checks/detectors/formats.js'
import { sandboxSchema } from './config/index.js'
import { fileURLToPath } from 'node:url'
import { SessionRegistry, type Session } from './sessions/session.js'
import { LocalWorkspace, lexicalRel, type Workspace } from './sessions/workspace.js'
import { execTool, toolSpecs } from './tools/workspace.js'
import type { CheckDef, ImageDetector } from './checks/index.js'
import type { RepoRow } from './repos/registry.js'
import { repoEnv } from './sandbox/repo.js'
import { SandboxRuntime } from './sandbox/runtime.js'
import { chownSpec, detectorSpec, miseDefaults, sessionSpec } from './sandbox/spec.js'
import { largestParts, NEVER_COMMITTED, openSandbox, type SandboxWorkspace } from './sandbox/workspace.js'

const cfg = sandboxSchema.parse({ enabled: true })

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'll-sb-'))
}

function write(root: string, files: Record<string, string>): string {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true })
    writeFileSync(join(root, rel), content)
  }
  return root
}

describe('sandbox specs (architecture §10.1)', () => {
  const all = [
    sessionSpec(cfg, { sessionId: 'r_abc', image: 'img' }),
    detectorSpec(cfg, { sessionId: 'r_abc', image: 'scanner', argv: ['scan'] }),
    chownSpec(cfg, { volume: 'v', image: 'img' }),
  ]

  it('never bind the host, never pass the socket, drop every capability', () => {
    for (const spec of all) {
      const hc = spec.HostConfig!
      expect(hc.Binds).toBeUndefined()
      expect(hc.CapDrop).toEqual(['ALL'])
      expect(hc.SecurityOpt).toContain('no-new-privileges')
      expect(hc.Privileged).toBeUndefined()
      for (const m of hc.Mounts ?? []) expect(m.Type).toBe('volume')
      expect(JSON.stringify(spec)).not.toMatch(/docker\.sock|\/DATA/)
    }
  })

  it('run as the sandbox uid on the sandbox network, with nothing of our environment', () => {
    const s = all[0]!
    expect(s.User).toBe('10001:10001')
    expect(s.HostConfig!.NetworkMode).toBe('lamplighter-sandbox')
    expect(s.HostConfig!.Memory).toBe(2048 * 1024 * 1024)
    expect(s.HostConfig!.PidsLimit).toBe(512)
    const env = (s.Env ?? []).join('\n')
    expect(env).not.toMatch(/TOKEN|BEARER|LAMPLIGHTER_|SECRET/i)
  })

  it('keep pnpm’s store on the cache volume, out of the repository', () => {
    expect(all[0]!.Env).toContain('npm_config_store_dir=/cache/pnpm-store')
  })

  it('keep mise’s global config in the session’s /tmp, off the shared volume', () => {
    // On /mise, one session's `mise use -g node@26` chose Node for every later session.
    const global = all[0]!.Env!.find((e) => e.startsWith('MISE_GLOBAL_CONFIG_FILE='))
    expect(global).toBe('MISE_GLOBAL_CONFIG_FILE=/tmp/.mise-global.toml')
    expect(sandboxSchema.parse({}).base_image).toMatch(/^docker\.io\/library\/buildpack-deps:bookworm@sha256:/)
  })

  it('leave installed packages and package stores out of a change', () => {
    const root = tmp()
    const g = (...a: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', ...a], { cwd: root }).toString()
    g('init', '-q')
    write(root, { 'a.js': '1\n' })
    g('add', '-A')
    g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'one')
    write(root, {
      'src/new.js': '2\n',
      '.pnpm-store/v3/files/00/abc': 'blob',
      'web/.pnpm-store/v3/files/01/def': 'blob',
      'node_modules/x/i.js': 'junk',
      'web/node_modules/y/i.js': 'junk',
      '.venv/bin/python': 'x',
      'pkg/__pycache__/m.pyc': 'x',
    })
    g('add', '-A', '--', '.', ...NEVER_COMMITTED)
    expect(g('diff', '--cached', '--name-only', 'HEAD').trim().split('\n')).toEqual(['src/new.js'])
  })

  it('name where the bulk of a change too large to keep is, largest first', () => {
    const stat = ['30000000 .yarn/cache/a.zip', '14000000 .yarn/cache/b.zip', '1200000 dist/app.js', '900 README.md', '12 src/x.ts', 'garbage'].join('\n')
    expect(largestParts(stat)).toBe('.yarn/ (44.0 MB in 2 files), dist/ (1.2 MB in 1 file), README.md (0.0 MB)')
    expect(largestParts('')).toBe('')
  })

  it('give a scanner the clone read-only, and the chown helper CHOWN alone without network', () => {
    expect(all[1]!.HostConfig!.Mounts).toEqual([expect.objectContaining({ Target: '/work', ReadOnly: true })])
    expect(all[2]!.HostConfig!.CapAdd).toEqual(['CHOWN'])
    expect(all[2]!.HostConfig!.NetworkMode).toBe('none')
  })
})

describe('repository environment', () => {
  it('detects npm install and tests, and ignores npm\'s placeholder test script', () => {
    const a = write(tmp(), { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'package-lock.json': '{}' })
    expect(repoEnv(a)).toMatchObject({ image: null, imageFrom: 'default', install: ['npm ci --no-audit --no-fund'], test: ['npm test'], testsFrom: 'detected' })
    const b = write(tmp(), { 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) })
    expect(repoEnv(b)).toMatchObject({ test: [], testsFrom: 'none', node: null })
    // The Node its CI sets up, as mise's fallback: the highest literal version, matrix expressions skipped.
    const w = tmp()
    mkdirSync(join(w, '.github/workflows'), { recursive: true })
    writeFileSync(join(w, '.github/workflows/ci.yml'), "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n        with: { node-version: 9 }\n  b:\n    steps:\n      - uses: actions/setup-node@v4\n        with: { node-version: '26.x' }\n  c:\n    steps:\n      - uses: actions/setup-node@v4\n        with: { node-version: '${{ matrix.node }}' }\n")
    writeFileSync(join(w, '.github/workflows/broken.yml'), 'jobs: [')
    expect(repoEnv(w).node).toBe('26')
    expect(miseDefaults('26')).toContain('node = "26"')
    expect(miseDefaults(null)).toContain('node = "lts"')
  })

  it('installs yarn and pnpm through corepack, creating its shim directory first', () => {
    const y = write(tmp(), { 'package.json': '{}', 'yarn.lock': '' })
    expect(repoEnv(y).install).toEqual(['mkdir -p /tmp/corepack && corepack enable --install-directory /tmp/corepack && PATH=/tmp/corepack:$PATH yarn install --frozen-lockfile'])
    const p = write(tmp(), { 'package.json': '{}', 'pnpm-lock.yaml': '', 'yarn.lock': '' })
    expect(repoEnv(p).install).toEqual(['mkdir -p /tmp/corepack && corepack enable --install-directory /tmp/corepack && PATH=/tmp/corepack:$PATH pnpm install --frozen-lockfile'])
  })

  it('detects a Python project with pytest', () => {
    const r = write(tmp(), { 'requirements.txt': 'requests==2.25.0\n', 'requirements-dev.txt': 'pytest==8.3.4\n' })
    const env = repoEnv(r)
    expect(env.install).toEqual(['python -m venv .venv && .venv/bin/pip install -q -r requirements-dev.txt -r requirements.txt'])
    expect(env.test).toEqual(['.venv/bin/python -m pytest -q'])
  })

  it('takes LAMPLIGHTER.md first, then container-use, then the devcontainer image', () => {
    const r = write(tmp(), {
      'LAMPLIGHTER.md': '---\nsandbox:\n  image: node:22-bookworm-slim\n  test: [npm run check]\n---\n# Notes\n',
      '.devcontainer/devcontainer.json': '{ // comment\n "image": "mcr.microsoft.com/devcontainers/base", }',
      'package.json': '{}',
    })
    expect(repoEnv(r)).toMatchObject({ image: 'node:22-bookworm-slim', imageFrom: 'LAMPLIGHTER.md', test: ['npm run check'], testsFrom: 'LAMPLIGHTER.md' })
    const d = write(tmp(), { '.devcontainer/devcontainer.json': '{ /* c */ "image": "mcr.microsoft.com/devcontainers/base", }' })
    expect(repoEnv(d)).toMatchObject({ image: 'mcr.microsoft.com/devcontainers/base', imageFrom: '.devcontainer' })
    const c = write(tmp(), { '.container-use/environment.json': JSON.stringify({ base_image: 'ubuntu:24.04', install_commands: ['make deps'] }) })
    expect(repoEnv(c)).toMatchObject({ image: 'ubuntu:24.04', imageFrom: '.container-use', install: ['make deps'] })
  })

  it('normalises paths lexically', () => {
    expect(lexicalRel('./src//a.ts')).toBe('src/a.ts')
    expect(() => lexicalRel('a/../../b')).toThrow(/escapes/)
    expect(() => lexicalRel('.git/config')).toThrow(/\.git/)
    expect(() => lexicalRel('/etc/passwd')).toThrow()
  })
})

describe('scanner output', () => {
  it('reads SARIF without ever copying a snippet, anchored by path and rule', () => {
    const sarif = JSON.stringify({ runs: [{ results: [
      { ruleId: 'aws-access-token', level: 'error', message: { text: 'aws-access-token has detected secret for file /work/repo/creds.txt.' }, locations: [{ physicalLocation: { artifactLocation: { uri: '/work/repo/creds.txt' }, region: { startLine: 1, snippet: { text: 'AKIAIOSFODNN7EXAMPLQ' } } } }] },
      { ruleId: 'aws-access-token', locations: [{ physicalLocation: { artifactLocation: { uri: '/work/repo/creds.txt' }, region: { startLine: 9 } } }] },
    ] }] })
    const r = fromSarif(sarif, { category: 'secret-in-code', root: '/work/repo', tool: 'gitleaks' })
    expect(r.findings).toHaveLength(1) // one finding per file and rule, whatever the line
    expect(r.findings[0]).toMatchObject({ anchor: 'creds.txt#aws-access-token', severity: 'major', category: 'secret-in-code' })
    expect(JSON.stringify(r)).not.toMatch(/AKIA|\/work\/repo/)
  })

  it('reads osv-scanner JSON with the built-in detector\'s anchors', () => {
    const json = JSON.stringify({ results: [{ source: { path: '/work/repo/package-lock.json' }, packages: [{ package: { name: 'lodash', version: '4.17.15', ecosystem: 'npm' }, groups: [{ ids: ['GHSA-x'], max_severity: '9.1' }], vulnerabilities: [{ id: 'GHSA-x', summary: 'proto pollution' }] }] }] })
    const r = fromOsvJson(json, { category: 'vulnerable-dependency', tool: 'osv-scanner' })
    expect(r.findings[0]).toMatchObject({ anchor: 'npm:lodash@4.17.15', severity: 'critical' })
    expect(fromOsvJson('', { category: 'c', tool: 'osv-scanner' }).notes[0]).toMatch(/no package sources/)
  })

  it('names the lockfiles osv-scanner read even when none has a vulnerable package', () => {
    // A clean scan: the JSON lists no source, only the log says what was read.
    const clean = JSON.stringify({ results: [] })
    const log = 'Scanning dir /work/repo\nStarting filesystem walk for root: /\nScanned /work/repo/yarn.lock file and found 318 packages\n'
    const r = fromOsvJson(clean, { category: 'c', tool: 'osv-scanner', log })
    expect(r.findings).toEqual([])
    expect(r.notes[0]).toBe('osv-scanner: scanned yarn.lock (318 packages); 0 vulnerable package version(s)')
    // Without a log, an empty result says nothing about which files were read, and never "no lockfile".
    expect(fromOsvJson(clean, { category: 'c', tool: 'osv-scanner' }).notes[0]).toBe('osv-scanner: 0 vulnerable package version(s)')
  })

  it('hands osv-scanner\'s log (stderr) to the note, in the scanner\'s own wording', async () => {
    const { detect } = await import('./sandbox/detect.js')
    const checks = new Checks(tmp(), fileURLToPath(new URL('../../seed', import.meta.url)))
    // Captured verbatim from osv-scanner 2.7.1 (the version seed/checks/cve.md pins) scanning a
    // package-lock.json that holds lodash alone. Re-capture it when the image is bumped.
    const stderr = [
      'Scanning dir /work/repo',
      'Starting filesystem walk for root: /',
      'Scanned /work/repo/package-lock.json file and found 1 package',
      'End status: 51 dirs visited, 207 inodes visited, 1 Extract calls, 14.558201ms elapsed, 14.558442ms wall time',
      '',
    ].join('\n')
    const stdout = JSON.stringify({ results: [{ source: { path: '/work/repo/package-lock.json', type: 'lockfile' }, packages: [{ package: { name: 'lodash', version: '4.17.15', ecosystem: 'npm' }, groups: [{ ids: ['GHSA-x'], max_severity: '9.1' }], vulnerabilities: [{ id: 'GHSA-x', summary: 'proto pollution' }] }] }] })
    // Only the container is stubbed: detect() and runImage() run as they do in a round.
    const rt = { ensureImage: async () => undefined, runCapture: async () => ({ code: 1, stdout, stderr, timedOut: false }) } as unknown as SandboxRuntime
    const ws = { sessionId: 's1', exportPatch: async () => '' } as unknown as SandboxWorkspace
    const r = await detect(checks.get('cve')!, tmp(), ws, { rt, cfg })
    expect(r.findings.map((f) => f.anchor)).toEqual(['npm:lodash@4.17.15'])
    expect(r.notes).toEqual(['osv-scanner: scanned package-lock.json (1 package); 1 vulnerable package version(s)'])
  })

  it('ship check files that parse', () => {
    const checks = new Checks(tmp(), fileURLToPath(new URL('../../seed', import.meta.url)))
    expect(checks.errors).toEqual([])
    expect(checks.get('cve')!.fix_tools[0]!.path).toBe('/osv-scanner')
    expect(checks.get('security')!.detectors).toEqual([expect.objectContaining({ name: 'gitleaks', format: 'sarif' })])
  })

  it.skipIf(process.platform === 'win32')('hand hadolint every Dockerfile, outside dependency folders, and empty SARIF when there is none', () => {
    const checks = new Checks(tmp(), fileURLToPath(new URL('../../seed', import.meta.url)))
    const d = checks.get('build')!.detectors[0] as ImageDetector
    expect(d).toMatchObject({ name: 'hadolint', format: 'sarif', category: 'dockerfile-issue' })
    // A stand-in hadolint that prints the files it was given, one per line.
    const bin = tmp()
    writeFileSync(join(bin, 'hadolint'), '#!/bin/sh\nfor a; do case "$a" in -*|sarif) ;; *) echo "$a";; esac; done\n', { mode: 0o755 })
    const run = (repo: string) => execFileSync(d.run[0]!, d.run.slice(1), { cwd: repo, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' })
    const repo = tmp()
    for (const f of ['Dockerfile', 'deploy/Dockerfile.dev', 'my app/web.Dockerfile', 'Containerfile', 'node_modules/x/Dockerfile', 'README.md'])
      mkdirSync(dirname(join(repo, f)), { recursive: true }), writeFileSync(join(repo, f), 'FROM scratch\n')
    expect(run(repo).trim().split('\n').sort()).toEqual(['./Containerfile', './Dockerfile', './deploy/Dockerfile.dev', './my app/web.Dockerfile'])
    expect(JSON.parse(run(tmp()))).toEqual({ runs: [] })
  })
})

describe('seed upgrades', () => {
  const seed = fileURLToPath(new URL('../../seed', import.meta.url))

  it('replace an unedited older seed, and leave an edited one alone', async () => {
    // A seed folder of its own (CI checks out without history): today's seeds, plus an "older
    // release" of cve.md and deps.md whose hashes its history.json lists.
    const { createHash } = await import('node:crypto')
    const ownSeed = tmp()
    cpSync(seed, ownSeed, { recursive: true })
    const older = (kind: string) => readFileSync(join(seed, 'checks', `${kind}.md`), 'utf8').replace(/^revision: \d+$/m, 'revision: 1')
    const hash = (t: string) => createHash('sha256').update(t).digest('hex')
    const history = JSON.parse(readFileSync(join(seed, 'checks', 'history.json'), 'utf8')) as Record<string, string[]>
    history['cve.md']!.push(hash(older('cve')))
    history['deps.md']!.push(hash(older('deps')))
    writeFileSync(join(ownSeed, 'checks', 'history.json'), JSON.stringify(history))
    const dir = write(tmp(), { 'cve.md': older('cve'), 'deps.md': `${older('deps')}\nOur own rule.\n` })
    const checks = new Checks(dir, ownSeed)
    expect(checks.upgraded).toEqual(['cve.md'])
    expect(checks.get('cve')!.revision).toBe(3)
    expect(checks.get('deps')!.revision).toBe(1) // edited: the operator's, kept
    expect(checks.get('deps')!.prompt).toMatch(/Our own rule/)
    expect(new Checks(dir, ownSeed).upgraded).toEqual([]) // once upgraded, nothing more to do
  })

  it('take a retired check off the volume: delete an unedited seed, keep an edited one aside', async () => {
    const { createHash } = await import('node:crypto')
    const shipped = '---\nkind: architecture\ntitle: Architecture review\n---\nReview it.\n'
    const ownSeed = tmp()
    cpSync(seed, ownSeed, { recursive: true })
    const history = JSON.parse(readFileSync(join(seed, 'checks', 'history.json'), 'utf8')) as Record<string, string[]>
    history['architecture.md'] = [createHash('sha256').update(shipped).digest('hex')]
    writeFileSync(join(ownSeed, 'checks', 'history.json'), JSON.stringify(history))

    const unedited = write(tmp(), { 'architecture.md': shipped })
    const a = new Checks(unedited, ownSeed)
    expect(a.retired).toEqual(['architecture.md'])
    expect(readdirSync(unedited).filter((f) => f.startsWith('architecture'))).toEqual([])
    expect(a.errors).toEqual([])

    const edited = write(tmp(), { 'architecture.md': `${shipped}Our own rule.\n` })
    const b = new Checks(edited, ownSeed)
    expect(b.retired).toEqual(['architecture.md (edited, kept as architecture.md.retired)'])
    expect(readFileSync(join(edited, 'architecture.md.retired'), 'utf8')).toMatch(/Our own rule/)
    expect(b.errors).toEqual([])
    expect(new Checks(edited, ownSeed).retired).toEqual([]) // once retired, nothing more to do
  })

  it('list every shipped seed in history.json (a release that changes one adds its hash)', async () => {
    const { createHash } = await import('node:crypto')
    const history = JSON.parse(readFileSync(join(seed, 'checks', 'history.json'), 'utf8')) as Record<string, string[]>
    for (const f of readdirSync(join(seed, 'checks')).filter((f) => f.endsWith('.md'))) {
      expect(history[f], f).toContain(createHash('sha256').update(readFileSync(join(seed, 'checks', f))).digest('hex'))
    }
  })
})

describe('the run tool', () => {
  function session(ws: Workspace, runTimeoutS = 600): Session {
    return new SessionRegistry().open({
      id: 'r1', kind: 'round', repo: {} as RepoRow, check: { categories: ['x'] } as CheckDef, worktree: '/nowhere', ws, head: 'h', allowWrite: false, timeoutS: 1800, runTimeoutS,
    })
  }
  const calls: { command: string; timeoutMs: number }[] = []
  const sandboxed: Workspace = {
    ...new LocalWorkspace('/nowhere'),
    resolve: async () => 'x', git: async () => '', readFile: async () => null, writeFile: async () => undefined, deleteFile: async () => false,
    exec: async (command, o) => (calls.push({ command, timeoutMs: o.timeoutMs }), { code: 3, output: 'boom', timedOut: false }),
  }

  it('is offered and accepted only when the workspace can run code', async () => {
    const local = session(new LocalWorkspace(tmp()))
    expect(toolSpecs(local).map((t) => t.name)).not.toContain('run')
    await expect(execTool(local, 'run', { command: 'id' })).rejects.toThrow(/needs the sandbox/)
    const sb = session(sandboxed)
    expect(toolSpecs(sb).map((t) => t.name)).toContain('run')
    expect(await execTool(sb, 'run', { command: 'npm test' })).toBe('exit 3\nboom')
  })

  it('never runs past its cap', async () => {
    calls.length = 0
    await execTool(session(sandboxed, 60), 'run', { command: 'sleep 1000', timeout_s: 3600 })
    expect(calls[0]!.timeoutMs).toBe(60_000)
  })
})

/**
 * Against a real Docker: `LAMPLIGHTER_TEST_DOCKER=unix:///var/run/docker.sock npm test`. Slow on
 * first run (it pulls the base image and mise, then mise installs Node).
 */
const DOCKER = process.env.LAMPLIGHTER_TEST_DOCKER
describe.skipIf(!DOCKER)('a real sandbox', () => {
  const rt = new SandboxRuntime(DOCKER ?? '')
  let ws: SandboxWorkspace | undefined
  afterAll(async () => ws?.dispose())

  function repo(): { root: string; head: string } {
    const root = write(tmp(), {
      'package.json': JSON.stringify({ name: 'fx', version: '1.0.0', scripts: { test: 'node --test' } }),
      '.nvmrc': '22\n',
      'test/a.test.js': "const t = require('node:test'); const a = require('node:assert'); t('adds', () => a.strictEqual(1 + 1, 2))\n",
      'README.md': '# fx\n',
    })
    const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root }).toString().trim()
    g('init', '-q', '-b', 'main')
    g('add', '-A')
    g('commit', '-q', '-m', 'one')
    writeFileSync(join(root, 'README.md'), '# fx\n\nTwo.\n')
    g('commit', '-qam', 'two')
    g('remote', 'add', 'origin', 'https://x-access-token:SECRET@example.invalid/fx.git')
    return { root, head: g('rev-parse', 'HEAD') }
  }

  it('clones with history and without a remote, runs tests, and hands back a patch', { timeout: 900_000 }, async () => {
    const { root, head } = repo()
    ws = await openSandbox(rt, cfg, { sessionId: `t${Date.now().toString(36)}`, worktree: root, head })
    expect((await ws.git(['log', '--format=%s'])).trim().split('\n')).toEqual(['two', 'one'])
    expect((await ws.git(['remote'])).trim()).toBe('')
    expect((await ws.readFile('.git/config'))?.toString()).not.toMatch(/SECRET|example\.invalid/)
    expect((await ws.exec('env', { timeoutMs: 10_000, maxBytes: 20_000 })).output).not.toMatch(/SECRET|LAMPLIGHTER_/)
    expect((await ws.exec('id -u', { timeoutMs: 10_000, maxBytes: 1000 })).output.trim()).toBe('10001')

    const t = await ws.exec('mise install && npm test', { timeoutMs: 600_000, maxBytes: 20_000 })
    expect(t.output).toMatch(/pass 1/)
    expect(t.code).toBe(0)

    await ws.writeFile('src/new.js', 'module.exports = 1\n')
    await ws.exec('mkdir -p node_modules/x && echo junk > node_modules/x/i.js', { timeoutMs: 10_000, maxBytes: 1000 })
    const patch = await ws.exportPatch()
    expect(patch).toMatch(/\+\+\+ b\/src\/new\.js/)
    expect(patch).not.toMatch(/node_modules/)
    // The backend commits, from the patch (invariant 1): it applies on the host worktree as is.
    execFileSync('git', ['apply', '--index', '-'], { cwd: root, input: patch })
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: root }).toString()).toMatch(/A {2}src\/new\.js/)

    await ws.exec('ln -s /etc out && ln -s .git g', { timeoutMs: 10_000, maxBytes: 1000 })
    await expect(ws.resolve('out/passwd')).rejects.toThrow(/escapes/)
    await expect(ws.resolve('g/config')).rejects.toThrow(/\.git/)
    expect(await ws.resolve('src/new.js')).toBe('src/new.js')

    const slow = await ws.exec('sleep 30', { timeoutMs: 2_000, maxBytes: 1000 })
    expect(slow.timedOut).toBe(true)
  })

  it('runs scanners in their own images and fix tools in the session', { timeout: 900_000 }, async () => {
    const { detect } = await import('./sandbox/detect.js')
    const { installFixTools } = await import('./sandbox/workspace.js')
    const checks = new Checks(tmp(), fileURLToPath(new URL('../../seed', import.meta.url)))
    const root = write(tmp(), {
      'package.json': JSON.stringify({ name: 'fx', version: '1.0.0', dependencies: { lodash: '4.17.15' } }),
      'package-lock.json': JSON.stringify({ name: 'fx', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'fx', version: '1.0.0', dependencies: { lodash: '4.17.15' } }, 'node_modules/lodash': { version: '4.17.15', resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.15.tgz' } } }),
    })
    const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: root }).toString().trim()
    g('init', '-q', '-b', 'main')
    writeFileSync(join(root, 'creds.txt'), `${'AKIA'}IOSFODNN7EXAMPLQ\n`)
    g('add', '-A'); g('commit', '-qm', 'oops')
    g('rm', '-q', 'creds.txt'); g('commit', '-qm', 'remove it') // gone from the tree, still in history
    const sb = await openSandbox(rt, cfg, { sessionId: `d${Date.now().toString(36)}`, worktree: root, head: g('rev-parse', 'HEAD') })
    try {
      const cve = await detect(checks.get('cve')!, root, sb, { rt, cfg })
      expect(cve.findings.map((f) => f.anchor)).toContain('npm:lodash@4.17.15')
      // The note names the lockfile from the scanner's own log (stderr), with its package count:
      // the JSON alone would name it without one.
      expect(cve.notes.join('\n')).toContain('osv-scanner: scanned package-lock.json (1 package)')
      const sec = await detect(checks.get('security')!, root, sb, { rt, cfg })
      expect(sec.findings.map((f) => f.anchor)).toContain('creds.txt#aws-access-token')
      expect(JSON.stringify(sec)).not.toMatch(/AKIAIOSFODNN7EXAMPLQ/)
      expect(await installFixTools(rt, cfg, sb, checks.get('cve')!.fix_tools)).toEqual(['osv-scanner'])
      expect((await sb.exec('osv-scanner --version', { timeoutMs: 30_000, maxBytes: 2000 })).output).toMatch(/osv-scanner version/)
    } finally {
      await sb.dispose()
    }
  })
})
