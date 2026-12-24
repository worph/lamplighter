import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RecordedFinding } from '../../findings/index.js'
import type { DetectorResult } from './index.js'

/**
 * The supply-chain check's detectors (npm, like the other built-ins): whether builds are
 * reproducible (a lockfile, no open-ended ranges), whether the licenses of what ships are
 * compatible with the project's, and whether direct dependencies are deprecated or abandoned.
 * Deterministic, so the same detectors prove a fix (§7.3 step 2).
 */

type Fetch = typeof fetch

const FETCH_TIMEOUT_MS = 15_000
/** A direct dependency whose latest release is older than this is reported as unmaintained. */
export const UNMAINTAINED_DAYS = 730
/**
 * Full registry documents are read up to this size. Only packages with very many releases are
 * larger, and those are not abandoned: past the cap, the publish date is not needed.
 */
const PACKUMENT_MAX_BYTES = 2_000_000

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb']

interface PackageJson {
  name?: string
  private?: boolean
  license?: string
  workspaces?: string[] | { packages?: string[] }
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

/** A dependency as declared, in whichever package.json (root or workspace) declares it first. */
interface Declared {
  spec: string
  file: string
  prod: boolean
}

/** The directories the root's npm workspace patterns name (`dir`, `dir/*`), exclusions (`!…`) left out. */
function workspaceDirs(worktree: string, root: PackageJson): string[] {
  const patterns = (Array.isArray(root.workspaces) ? root.workspaces : (root.workspaces?.packages ?? [])).filter((p) => !p.startsWith('!'))
  const dirs: string[] = []
  for (const p of patterns) {
    const base = p.replace(/\/\*\*?$/, '')
    if (base === p) dirs.push(p)
    else if (existsSync(join(worktree, base))) {
      for (const d of readdirSync(join(worktree, base), { withFileTypes: true })) if (d.isDirectory()) dirs.push(`${base}/${d.name}`)
    }
  }
  return dirs
}

/**
 * The root package.json and its npm workspaces (`dir`, `dir/*`), their dependencies merged. A
 * workspace's dependencies on its siblings are the project itself, not packages to judge.
 */
export function declared(worktree: string): { root: PackageJson; deps: Map<string, Declared> } | undefined {
  const root = readJson<PackageJson>(worktree, 'package.json')
  if (!root) return undefined
  const dirs = workspaceDirs(worktree, root)
  const manifests: [string, PackageJson][] = [['package.json', root]]
  for (const d of dirs) {
    const pkg = readJson<PackageJson>(worktree, `${d}/package.json`)
    if (pkg) manifests.push([`${d}/package.json`, pkg])
  }
  const own = new Set(manifests.map(([, p]) => p.name).filter((n): n is string => !!n))
  const deps = new Map<string, Declared>()
  for (const [file, pkg] of manifests) {
    for (const [group, prod] of [[pkg.dependencies, true], [pkg.optionalDependencies, true], [pkg.devDependencies, false]] as const) {
      for (const [name, spec] of Object.entries(group ?? {})) {
        if (own.has(name)) continue
        const seen = deps.get(name)
        if (!seen) deps.set(name, { spec, file, prod })
        else if (prod && !seen.prod) seen.prod = true
      }
    }
  }
  return { root, deps }
}

interface LockEntry {
  version?: string
  dev?: boolean
  link?: boolean
  license?: unknown
}

/**
 * A JSON file of the worktree, or undefined when it does not exist. A file that exists but cannot
 * be read or parsed throws, naming it: unreadable input is reported, never taken for absent.
 */
function readJson<T>(worktree: string, file: string): T | undefined {
  let text: string
  try {
    text = readFileSync(join(worktree, file), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error(`${file} unreadable: ${(err as Error).message}`)
  }
  try {
    return JSON.parse(text) as T
  } catch (err) {
    throw new Error(`${file} is not valid JSON: ${(err as Error).message}`)
  }
}

function registryUrl(name: string, rest = ''): string {
  return `https://registry.npmjs.org/${name.replace('/', '%2F')}${rest}`
}

/** The top-level packages of a v2/v3 lockfile, by name. */
function topLevel(lock: { packages?: Record<string, LockEntry> } | undefined): Map<string, LockEntry> {
  const out = new Map<string, LockEntry>()
  for (const [path, p] of Object.entries(lock?.packages ?? {})) {
    if (!path.startsWith('node_modules/') || path.indexOf('/node_modules/') !== -1 || p.link) continue
    out.set(path.slice('node_modules/'.length), p)
  }
  return out
}

/**
 * Why a dependency spec does not pin what gets installed, or null when it does. A caret or tilde
 * range is pinned by the lockfile; an open-ended range, a dist-tag, a moving git ref or a tarball
 * URL is not, whatever the lockfile says the next time someone updates it.
 */
export function unpinned(spec: string): string | null {
  const s = spec.trim()
  if (/^(file|link|workspace|portal|patch):/.test(s)) return null
  if (s.startsWith('npm:')) {
    // npm:name[@range]; a scoped name starts with its own @, which is not a version separator.
    const rest = s.slice('npm:'.length)
    const at = rest.lastIndexOf('@')
    return unpinned(at > 0 ? rest.slice(at + 1) : '*')
  }
  const git = /^(git(\+[a-z]+)?:|github:|gitlab:|bitbucket:)/.test(s) || /^[\w.-]+\/[\w.-]+(#.*)?$/.test(s)
  if (git) return /#[0-9a-f]{7,40}$/i.test(s) ? null : 'a git dependency without a commit hash follows a branch or tag that can move'
  if (/^https?:\/\//.test(s)) return 'a tarball URL can serve different content tomorrow'
  if (s === '' || s === '*' || /^(x|X|latest|next)$/.test(s)) return `\`${s || '""'}\` accepts any version`
  if (/^>=?\s*\d/.test(s) && !/</.test(s) && !/\|\|/.test(s)) return `\`${s}\` has no upper bound, so a major release is taken`
  return null
}

/** `missing-lockfile` and `unpinned-dependency`, from the root package.json. */
export function npmLockfile(worktree: string): DetectorResult {
  const d = declared(worktree)
  if (!d) return { findings: [], notes: ['no package.json'] }
  const findings: RecordedFinding[] = []
  const lockfile = LOCKFILES.find((f) => existsSync(join(worktree, f)))
  if (!lockfile && d.deps.size) {
    findings.push({
      category: 'missing-lockfile',
      anchor: 'package.json',
      title: 'No lockfile is committed',
      body: `The repository declares ${d.deps.size} dependencies and has no lockfile (${LOCKFILES.join(', ')}): every install resolves them anew, so two builds of the same commit can ship different code.`,
      // An application ships what it installs; a library's consumers resolve its ranges themselves.
      severity: d.root.private ? 'major' : 'minor',
    })
  }
  for (const [name, { spec, file }] of d.deps) {
    const why = unpinned(spec)
    if (!why) continue
    findings.push({
      category: 'unpinned-dependency',
      anchor: `npm:${name}`,
      title: `${name}: "${spec}" is not pinned`,
      body: `${file} asks for \`${name}@${spec}\`: ${why}.`,
      severity: lockfile ? 'minor' : 'major',
    })
  }
  findings.sort((a, b) => a.anchor.localeCompare(b.anchor))
  return { findings, notes: [lockfile ? `lockfile: ${lockfile}` : 'no lockfile', `${d.deps.size} direct dependencies checked for pinning`] }
}

/** Licenses that bind what is built with them (copyleft) or restrict its use (source-available, non-commercial). */
const COPYLEFT = /^(AGPL|GPL|EUPL|OSL|RPL|CPAL|Sleepycat|CC-BY-SA)/i
const RESTRICTED = /^(SSPL|BUSL|Elastic|Commons-Clause|PolyForm|CC-BY-NC)/i

export type LicenseVerdict = 'ok' | 'conflict' | 'unknown'

/**
 * A dependency's SPDX expression, judged against the project's license. `OR` means the project may
 * pick the alternative it can use; `AND` means every part applies. Weak copyleft (LGPL, MPL, EPL)
 * is not reported: it binds changes to the library itself, not the code that uses it.
 * Parentheses group as SPDX says; otherwise AND binds tighter than OR.
 */
export function licenseVerdict(dep: string | undefined, project: string | undefined): LicenseVerdict {
  const expr = dep?.trim()
  if (!expr || /^SEE LICEN[SC]E/i.test(expr)) return 'unknown'
  const projectCopyleft = !!project && /^(A?GPL)/i.test(project.trim())
  const bad = (id: string) => RESTRICTED.test(id) || (!projectCopyleft && COPYLEFT.test(id))
  const tokens = expr.match(/\(|\)|[^\s()]+/g) ?? []
  let i = 0
  const isOp = (t: string | undefined, op: string) => t !== undefined && t.toUpperCase() === op
  // Recursive descent: or := and (OR and)*; and := atom (AND atom)*; atom := '(' or ')' | id [WITH exception].
  const orExpr = (): boolean => {
    const parts = [andExpr()]
    while (isOp(tokens[i], 'OR')) {
      i++
      parts.push(andExpr())
    }
    return parts.some(Boolean)
  }
  const andExpr = (): boolean => {
    const parts = [atom()]
    while (isOp(tokens[i], 'AND')) {
      i++
      parts.push(atom())
    }
    return parts.every(Boolean)
  }
  const atom = (): boolean => {
    if (tokens[i] === '(') {
      i++
      const usable = orExpr()
      if (tokens[i] === ')') i++
      return usable
    }
    const id = tokens[i] ?? ''
    if (i < tokens.length) i++
    // The words after an identifier (a WITH exception) do not change which license it is.
    while (i < tokens.length && tokens[i] !== '(' && tokens[i] !== ')' && !isOp(tokens[i], 'AND') && !isOp(tokens[i], 'OR')) i++
    return !bad(id)
  }
  return orExpr() ? 'ok' : 'conflict'
}

function licenseOf(doc: { license?: unknown; licenses?: unknown }): string | undefined {
  if (typeof doc.license === 'string') return doc.license
  if (doc.license && typeof (doc.license as { type?: unknown }).type === 'string') return (doc.license as { type: string }).type
  if (Array.isArray(doc.licenses)) {
    const types = doc.licenses.map((l) => (typeof l === 'string' ? l : (l as { type?: string })?.type)).filter((t): t is string => !!t)
    return types.length ? types.join(' OR ') : undefined
  }
  return undefined
}

/** Every package version a lockfile installs outside development, once each, with the license it records. */
function shippedPackages(packages: Record<string, LockEntry>): { name: string; version: string; license?: string }[] {
  const shipped = new Map<string, { name: string; version: string; license?: string }>()
  for (const [path, p] of Object.entries(packages)) {
    const at = path.lastIndexOf('node_modules/')
    if (at === -1 || p.link || p.dev || !p.version) continue
    const name = path.slice(at + 'node_modules/'.length)
    // Every version ships, not only the first the lockfile lists: a nested copy can have another license.
    const key = `${name}@${p.version}`
    if (!shipped.has(key)) shipped.set(key, { name, version: p.version, license: licenseOf(p) })
  }
  return [...shipped.values()]
}

/** The license the registry records for one version (none when it does not know it), or why it could not be checked. */
async function registryLicense(fetchImpl: Fetch, name: string, version: string): Promise<{ license?: string } | { unchecked: string }> {
  try {
    const r = await fetchImpl(registryUrl(name, `/${version}`), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (r.ok) return { license: licenseOf((await r.json()) as { license?: unknown; licenses?: unknown }) }
    await r.body?.cancel()
    return r.status === 404 ? {} : { unchecked: `registry → ${r.status}` }
  } catch {
    return { unchecked: 'registry unreachable' }
  }
}

/** The finding for a shipped package whose license conflicts with the project's, or is not known. */
function licenseFinding(name: string, version: string, license: string | undefined, project: string | undefined, verdict: 'conflict' | 'unknown'): RecordedFinding {
  if (verdict === 'conflict') {
    return {
      category: 'license-conflict',
      anchor: `npm:${name}`,
      title: `${name}@${version} is ${license}, shipped in a ${project ?? 'proprietary'} project`,
      body: `\`${name}@${version}\` is licensed \`${license}\` and is a production dependency (directly or through another package). ${RESTRICTED.test(license!) ? 'Its license restricts how the software may be used or offered.' : 'Its license requires software distributed with it to be released under the same terms.'} The project declares \`${project ?? 'no license'}\`.`,
      severity: 'major',
    }
  }
  return {
    category: 'unknown-license',
    anchor: `npm:${name}`,
    title: `${name}@${version} declares no usable license`,
    body: `Neither the lockfile nor the registry gives \`${name}@${version}\` an SPDX license${license ? ` (it says \`${license}\`)` : ''}. Without one, nobody has been granted the right to use it.`,
    severity: 'minor',
  }
}

/**
 * `license-conflict` and `unknown-license`, for every package that ships (dev dependencies are
 * not distributed). The lockfile records most licenses; an older package that declares its
 * license in another shape (`licenses: [...]`) is looked up in the registry before it is
 * reported as unknown.
 */
export async function npmLicenses(worktree: string, fetchImpl: Fetch = fetch): Promise<DetectorResult> {
  const pkg = readJson<PackageJson>(worktree, 'package.json')
  if (!pkg) return { findings: [], notes: ['no package.json'] }
  const lock = readJson<{ packages?: Record<string, LockEntry> }>(worktree, 'package-lock.json')
  if (!lock?.packages) return { findings: [], notes: ['no package-lock.json (v2 or later): licenses not checked'] }
  const project = pkg.license
  const ownPrivate = pkg.private || !project || /^UNLICENSED$/i.test(project)
  const shipped = shippedPackages(lock.packages)
  const notes: string[] = [`${shipped.length} shipped packages checked against the project's license (${project ?? 'none declared'})`]
  const unchecked = new Set<string>()
  const judged = await Promise.all(
    shipped.map(async ({ name, version, license: locked }): Promise<RecordedFinding | undefined> => {
      const found = locked ? { license: locked } : await registryLicense(fetchImpl, name, version)
      if ('unchecked' in found) {
        notes.push(`${name}: ${found.unchecked}, license not checked`)
        unchecked.add(`npm:${name}`)
        return
      }
      const unlicensed = !!found.license && /^UNLICENSED$/i.test(found.license)
      // A private package of the project's own organisation carries no license, by design.
      if (unlicensed && ownPrivate) return
      const license = unlicensed ? undefined : found.license
      const verdict = licenseVerdict(license, project)
      return verdict === 'ok' ? undefined : licenseFinding(name, version, license, project, verdict)
    }),
  )
  // One finding per package, the worst of its versions, so its anchor stays `npm:<name>`.
  const worst = new Map<string, RecordedFinding>()
  for (const f of judged) {
    if (!f) continue
    const seen = worst.get(f.anchor)
    if (!seen || (f.category === 'license-conflict' && seen.category !== 'license-conflict')) worst.set(f.anchor, f)
  }
  const findings = [...worst.values()].sort((a, b) => a.anchor.localeCompare(b.anchor))
  return { findings, notes, unchecked: [...unchecked] }
}

/** The body of a response, or undefined when it is larger than `max` bytes. */
async function readCapped(res: Response, max: number): Promise<string | undefined> {
  if (Number(res.headers.get('content-length') ?? 0) > max) {
    await res.body?.cancel()
    return undefined
  }
  if (!res.body) return res.text()
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      return undefined
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

type Packument = { 'dist-tags'?: { latest?: string }; time?: Record<string, string>; versions?: Record<string, { deprecated?: string }> }

/**
 * A package's registry document, or undefined when there is none to judge: the registry does not
 * know the package (404), or refused, which is noted and leaves the package unchecked.
 */
async function fetchPackageDoc(fetchImpl: Fetch, name: string, version: string | undefined, notes: string[], unchecked: string[]): Promise<Packument | undefined> {
  const r = await fetchImpl(registryUrl(name), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!r.ok) {
    if (r.status !== 404) {
      notes.push(`${name}: registry → ${r.status}`)
      unchecked.push(`npm:${name}`)
    }
    return void (await r.body?.cancel())
  }
  const text = await readCapped(r, PACKUMENT_MAX_BYTES)
  if (text) return JSON.parse(text) as Packument
  // Too many releases to read whole: certainly not abandoned. Deprecation still matters.
  const v = await fetchImpl(registryUrl(name, `/${version ?? 'latest'}`), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  if (!v.ok) {
    if (v.status !== 404) {
      notes.push(`${name}: registry → ${v.status}, deprecation not checked`)
      unchecked.push(`npm:${name}`)
    }
    return void (await v.body?.cancel())
  }
  const one = (await v.json()) as { version?: string; deprecated?: string }
  return { 'dist-tags': version ? undefined : { latest: one.version }, versions: { [one.version ?? version ?? 'latest']: one } }
}

/**
 * `deprecated-package` and `unmaintained-package`, for each direct dependency: the installed
 * version (from the lockfile, else the latest) is deprecated, the package's latest release is
 * deprecated (end of life), or the latest release is older than UNMAINTAINED_DAYS.
 */
export async function npmMaintained(worktree: string, fetchImpl: Fetch = fetch, now = Date.now()): Promise<DetectorResult> {
  const d = declared(worktree)
  if (!d) return { findings: [], notes: ['no package.json'] }
  const installed = topLevel(readJson(worktree, 'package-lock.json'))
  const names = [...d.deps.entries()].filter(([, x]) => !/^(file|link|workspace|portal|git|github|https?):/.test(x.spec) && !/^[\w.-]+\/[\w.-]+(#.*)?$/.test(x.spec)).map(([n]) => n)
  const findings: RecordedFinding[] = []
  const notes: string[] = [`${names.length} direct dependencies checked for deprecation and maintenance`]
  const unchecked: string[] = []
  await Promise.all(
    names.map(async (name) => {
      const isProd = d.deps.get(name)!.prod
      const version = installed.get(name)?.version
      try {
        const doc = await fetchPackageDoc(fetchImpl, name, version, notes, unchecked)
        if (doc === undefined) return
        const latest = doc['dist-tags']?.latest
        const at = version ?? latest
        // The installed version first; else the latest release, which deprecated means end of life.
        const which = at && doc.versions?.[at]?.deprecated ? at : latest && doc.versions?.[latest]?.deprecated ? latest : undefined
        if (which) {
          const deprecated = String(doc.versions![which]!.deprecated)
          findings.push({
            category: 'deprecated-package',
            anchor: `npm:${name}`,
            title: which === at ? `${name}@${which} is deprecated` : `${name} is deprecated (its latest release, ${which})`,
            body: `The registry marks \`${name}@${which}\` deprecated: "${deprecated.slice(0, 500)}"`,
            severity: isProd ? 'major' : 'minor',
          })
          return
        }
        // Type packages for a stable library legitimately go years without a release.
        if (name.startsWith('@types/') || !latest) return
        const published = doc.time?.[latest]
        if (!published) return
        const days = Math.floor((now - Date.parse(published)) / 86_400_000)
        if (days < UNMAINTAINED_DAYS) return
        findings.push({
          category: 'unmaintained-package',
          anchor: `npm:${name}`,
          title: `${name}: no release for ${Math.floor(days / 365)} years`,
          body: `The latest release of \`${name}\` is ${latest}, published ${published.slice(0, 10)} (${days} days ago). A package nobody maintains will not get a fix when a vulnerability is found in it.`,
          severity: 'minor',
        })
      } catch {
        notes.push(`${name}: registry unreachable or unreadable, not checked`)
        unchecked.push(`npm:${name}`)
      }
    }),
  )
  findings.sort((a, b) => a.anchor.localeCompare(b.anchor))
  return { findings, notes, unchecked }
}
