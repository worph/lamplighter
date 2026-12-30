import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { RecordedFinding } from '../../findings/index.js'
import { npmLicenses, npmLockfile, npmMaintained } from './supply.js'
import { standardsSchema, type Standards } from '../../config/index.js'
import { runtimeEol } from './runtime.js'

/**
 * Deterministic detectors, run by Lamplighter itself on the worktree. No model, no session, no
 * budget. v1 speaks the npm ecosystem; other lockfiles are reported as unsupported, not as clean.
 */

export interface DetectorResult {
  findings: RecordedFinding[]
  notes: string[]
  /**
   * Anchors this run could not check (a registry that failed, a lookup that timed out). Raising
   * nothing there means nothing: a full round keeps their findings as they are, and a re-scan
   * counts them neither as fixed nor as new (invariant 6).
   */
  unchecked?: string[]
}

type Fetch = typeof fetch

/** Time allowed for one OSV vulnerability lookup or one npm registry lookup. */
const FETCH_TIMEOUT_MS = 15_000
/** Vulnerability details fetched per package; any others are only counted in the title. */
const MAX_VULN_DETAILS = 5
/** Packages per OSV querybatch request. */
const OSV_BATCH_SIZE = 500
/** Time allowed for one OSV querybatch request (a whole batch, so longer than FETCH_TIMEOUT_MS). */
const OSV_BATCH_TIMEOUT_MS = 30_000

interface LockPackage {
  version?: string
  dev?: boolean
  link?: boolean
}

export function lockPackages(lock: { packages?: Record<string, LockPackage>; dependencies?: Record<string, LockPackage> }): Map<string, string> {
  const out = new Map<string, string>()
  if (lock.packages) {
    for (const [path, p] of Object.entries(lock.packages)) {
      // The root, workspace folders (`server`, `web`) and their links are the project itself,
      // not registry packages: OSV rejects the whole batch if one of them is sent.
      if (!path || !p.version || p.link) continue
      const at = path.lastIndexOf('node_modules/')
      if (at === -1) continue
      const name = path.slice(at + 'node_modules/'.length)
      out.set(`${name}@${p.version}`, name)
    }
  } else if (lock.dependencies) {
    for (const [name, p] of Object.entries(lock.dependencies)) if (p.version) out.set(`${name}@${p.version}`, name)
  }
  return out
}

function severityOf(v: { database_specific?: { severity?: string } }): RecordedFinding['severity'] {
  const s = v.database_specific?.severity?.toUpperCase()
  if (s === 'CRITICAL') return 'critical'
  if (s === 'HIGH') return 'major'
  return 'minor'
}

export async function osv(worktree: string, fetchImpl: Fetch = fetch): Promise<DetectorResult> {
  const lockFile = join(worktree, 'package-lock.json')
  const notes: string[] = []
  for (const other of ['yarn.lock', 'pnpm-lock.yaml', 'go.sum', 'poetry.lock', 'Cargo.lock', 'requirements.txt']) {
    if (existsSync(join(worktree, other))) notes.push(`${other} present — not scanned in v1 (npm package-lock.json only)`)
  }
  if (!existsSync(lockFile)) return { findings: [], notes: [...notes, 'no package-lock.json'] }
  const pkgs = lockPackages(JSON.parse(readFileSync(lockFile, 'utf8')))
  const entries = [...pkgs.entries()]
  const findings: RecordedFinding[] = []
  const unread = new Set<string>()
  for (let i = 0; i < entries.length; i += OSV_BATCH_SIZE) {
    const batch = entries.slice(i, i + OSV_BATCH_SIZE)
    const res = await fetchImpl('https://api.osv.dev/v1/querybatch', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queries: batch.map(([id, name]) => ({ package: { name, ecosystem: 'npm' }, version: id.slice(name.length + 1) })) }),
      signal: AbortSignal.timeout(OSV_BATCH_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`OSV querybatch → ${res.status}`)
    const body = (await res.json()) as { results: { vulns?: { id: string }[] }[] }
    for (let j = 0; j < batch.length; j++) {
      const vulns = body.results[j]?.vulns ?? []
      if (!vulns.length) continue
      const [id] = batch[j]!
      // Details for the headline; at most a few lookups per package.
      const details = await Promise.all(
        vulns.slice(0, MAX_VULN_DETAILS).map(async (v): Promise<{ id: string; summary?: string; aliases?: string[]; database_specific?: { severity?: string } }> => {
          try {
            const r = await fetchImpl(`https://api.osv.dev/v1/vulns/${v.id}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
            if (!r.ok) {
              await r.body?.cancel()
              throw new Error(`OSV vulns → ${r.status}`)
            }
            return (await r.json()) as { id: string; summary?: string; aliases?: string[]; database_specific?: { severity?: string } }
          } catch {
            // The vulnerability is known even when its details are not: keep it, and name it in a note.
            unread.add(v.id)
            return { id: v.id }
          }
        }),
      )
      const worst = details.map(severityOf).sort((a, b) => ['critical', 'major', 'minor'].indexOf(a) - ['critical', 'major', 'minor'].indexOf(b))[0] ?? 'minor'
      findings.push({
        category: 'vulnerable-dependency',
        anchor: `npm:${id}`,
        title: `${id}: ${vulns.length} known vulnerabilit${vulns.length === 1 ? 'y' : 'ies'}`,
        body: details.map((d) => `- **${d.id}**${d.aliases?.length ? ` (${d.aliases.join(', ')})` : ''}: ${d.summary ?? ''} — https://osv.dev/vulnerability/${d.id}`).join('\n'),
        severity: worst,
      })
    }
  }
  if (unread.size) notes.push(`severity unknown, counted as minor (OSV details could not be read): ${[...unread].sort().join(', ')}`)
  return { findings, notes: [...notes, `${entries.length} packages checked against OSV`] }
}

/** Major/minor only — patch drift is noise. Semver-ish compare of x.y.z, ignoring ranges' operators. */
export function drift(range: string, latest: string): 'major' | 'minor' | null {
  const cur = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(range)
  const lat = /(\d+)\.(\d+)\.(\d+)/.exec(latest)
  if (!cur || !lat) return null
  if (Number(lat[1]) > Number(cur[1])) return 'major'
  if (Number(lat[1]) === Number(cur[1]) && Number(lat[2]) > Number(cur[2])) return 'minor'
  return null
}

/**
 * The declared range already takes `version` (`^` within its major, or its minor below 1.0; `~`
 * within its minor): moving there changes only the lockfile, so it is not a finding (§6.6). A
 * vulnerable version inside the range is the cve check's.
 */
export function rangeAllows(range: string, version: string): boolean {
  const r = /^\s*([~^])\s*v?(\d+)\.(\d+)/.exec(range)
  const v = /(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!r || !v) return false
  const [, op, maj, min] = r
  if (Number(v[1]) !== Number(maj)) return false
  if (op === '~' || Number(maj) === 0) return Number(v[2]) === Number(min)
  return true
}

/**
 * The support policy (§5.5): a minor beyond what the range takes is followed; a major only once the
 * dependency is more than `majorLag` majors behind its latest. Below 1.0 a minor is a major, as
 * semver treats it. Returns what to report, and how many majors behind it is.
 */
export function lag(range: string, latest: string, majorLag: number): { kind: 'major' | 'minor'; behind: number } | null {
  const d = drift(range, latest)
  if (!d || rangeAllows(range, latest)) return null
  const cur = /(\d+)\.(\d+)/.exec(range)!
  const lat = /(\d+)\.(\d+)/.exec(latest)!
  if (d === 'minor' && Number(cur[1]) > 0) return { kind: 'minor', behind: 0 }
  // Leaving 0.x is past any lag: below 1.0 every minor counted as a major, so the jump to 1.0 counts as
  // majorLag + 1 steps, and each major after 1 one more. 0.3 → 1.5 is never left unreported while 0.3 → 0.6 is.
  const behind = d === 'minor' ? Number(lat[2]) - Number(cur[2]) : Number(cur[1]) === 0 ? majorLag + Number(lat[1]) : Number(lat[1]) - Number(cur[1])
  return behind > majorLag ? { kind: 'major', behind } : null
}

export async function npmOutdated(worktree: string, fetchImpl: Fetch = fetch, majorLag = DEFAULT_STANDARDS.major_lag): Promise<DetectorResult> {
  const pkgFile = join(worktree, 'package.json')
  if (!existsSync(pkgFile)) return { findings: [], notes: ['no package.json'] }
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as Record<string, Record<string, string> | undefined>
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }
  const findings: RecordedFinding[] = []
  const unchecked: string[] = []
  let withinLag = 0
  const names = Object.keys(deps).filter((n) => /^\^|~|\d/.test(deps[n]!))
  await Promise.all(
    names.map(async (name) => {
      try {
        const r = await fetchImpl(`https://registry.npmjs.org/${name.replace('/', '%2F')}/latest`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
        if (!r.ok) {
          await r.body?.cancel()
          if (r.status !== 404) unchecked.push(`npm:${name}`)
          return
        }
        const latest = ((await r.json()) as { version: string }).version
        const l = lag(deps[name]!, latest, majorLag)
        if (!l) {
          if (drift(deps[name]!, latest) && !rangeAllows(deps[name]!, latest)) withinLag++
          return
        }
        findings.push({
          category: l.kind === 'major' ? 'outdated-major' : 'outdated-minor',
          anchor: `npm:${name}`,
          title: `${name} ${deps[name]} → ${latest}`,
          body:
            l.kind === 'major'
              ? `package.json asks for \`${deps[name]}\`; the registry's latest is \`${latest}\`: ${l.behind} majors behind, past the standard's ${majorLag}.`
              : `package.json asks for \`${deps[name]}\`; the registry's latest is \`${latest}\`, a newer minor the range does not take.`,
          severity: l.kind === 'major' ? 'major' : 'minor',
        })
      } catch {
        // One registry hiccup is not a finding, and no reason to close one either.
        unchecked.push(`npm:${name}`)
      }
    }),
  )
  findings.sort((a, b) => a.anchor.localeCompare(b.anchor))
  const notes = [`${names.length} direct dependencies compared with the npm registry`]
  if (withinLag) notes.push(`${withinLag} behind by no more than the standard's ${majorLag} major(s): not reported`)
  if (unchecked.length) notes.push(`not checked, the registry failed: ${unchecked.map((a) => a.slice(4)).sort().join(', ')}`)
  return { findings, notes, unchecked }
}

/** The repo's standard (§5.5), for detectors that measure against it; the defaults when none is given. */
export const DEFAULT_STANDARDS: Standards = standardsSchema.parse({})

const BUILTINS: Record<string, (worktree: string, standards: Standards) => DetectorResult | Promise<DetectorResult>> = {
  osv: (w) => osv(w),
  'npm-outdated': (w, s) => npmOutdated(w, fetch, s.major_lag),
  'runtime-eol': (w, s) => runtimeEol(w, { days: s.runtime_eol_days }),
  'npm-lockfile': npmLockfile,
  'npm-licenses': (w) => npmLicenses(w),
  'npm-maintained': (w) => npmMaintained(w),
}

export async function runDetectors(names: string[], worktree: string, standards: Standards = DEFAULT_STANDARDS): Promise<DetectorResult> {
  const all: DetectorResult = { findings: [], notes: [], unchecked: [] }
  for (const n of names) {
    const run = BUILTINS[n]
    const r: DetectorResult = run ? await run(worktree, standards) : { findings: [], notes: [`unknown detector ${n}`] }
    all.findings.push(...r.findings)
    all.notes.push(...r.notes)
    all.unchecked!.push(...(r.unchecked ?? []))
  }
  return all
}
