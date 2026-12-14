import type { RecordedFinding } from '../../findings/index.js'
import type { DetectorResult } from './index.js'

/**
 * Scanner output → findings. SARIF is the common format (most scanners emit it), so a new
 * scanner is a line in a check file, not code (architecture §5). osv-scanner's JSON is read
 * natively to keep the built-in `osv` detector's anchors (`npm:<name>@<version>`), so findings
 * raised before the sandbox keep their fingerprints.
 */

const TITLE_MAX = 200
const BODY_MAX = 4000

function title(s: string): string {
  const line = s.split('\n')[0]!.trim()
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1)}…` : line
}

/** Repo-relative: scanners report `/work/repo/x` or `file:///work/repo/x`. */
function repoPath(uri: string | undefined, root: string): string {
  if (!uri) return '(repository)'
  const p = uri.replace(/^file:\/\//, '')
  return p.startsWith(`${root}/`) ? p.slice(root.length + 1) : p.replace(/^\.\//, '')
}

interface SarifResult {
  ruleId?: string
  level?: string
  message?: { text?: string }
  locations?: { physicalLocation?: { artifactLocation?: { uri?: string }; region?: { startLine?: number } } }[]
}

const SARIF_SEVERITY: Record<string, RecordedFinding['severity']> = { error: 'major', warning: 'minor', note: 'minor', none: 'minor' }

/**
 * SARIF 2.1 results. The anchor is `path#rule`, without the line, so a finding survives code moving
 * around it. Snippets are never copied: a secret scanner's snippet is the secret.
 */
export function fromSarif(text: string, o: { category: string; root: string; tool: string }): DetectorResult {
  let doc: { runs?: { results?: SarifResult[] }[] }
  try {
    doc = JSON.parse(text)
  } catch {
    return { findings: [], notes: [`${o.tool}: output is not SARIF JSON`] }
  }
  const findings: RecordedFinding[] = []
  const seen = new Set<string>()
  for (const run of doc.runs ?? []) {
    for (const r of run.results ?? []) {
      const loc = r.locations?.[0]?.physicalLocation
      const path = repoPath(loc?.artifactLocation?.uri, o.root)
      const rule = r.ruleId ?? 'finding'
      const anchor = `${path}#${rule}`
      if (seen.has(anchor)) continue
      seen.add(anchor)
      const line = loc?.region?.startLine
      const message = (r.message?.text ?? rule).replaceAll(`${o.root}/`, '')
      findings.push({
        category: o.category,
        anchor,
        title: title(`${rule} in ${path}`),
        body: `${o.tool}: ${message}${line ? ` (line ${line})` : ''}`.slice(0, BODY_MAX),
        severity: SARIF_SEVERITY[r.level ?? 'warning'] ?? 'minor',
      })
    }
  }
  return { findings, notes: [`${o.tool}: ${findings.length} result(s)`] }
}

interface OsvPackage {
  package: { name: string; version: string; ecosystem: string }
  groups?: { ids: string[]; aliases?: string[]; max_severity?: string }[]
  vulnerabilities?: { id: string; summary?: string; aliases?: string[]; database_specific?: { severity?: string } }[]
}

function osvSeverity(p: OsvPackage): RecordedFinding['severity'] {
  const scores = (p.groups ?? []).map((g) => Number(g.max_severity)).filter((n) => Number.isFinite(n))
  const named = (p.vulnerabilities ?? []).map((v) => v.database_specific?.severity?.toUpperCase())
  const top = scores.length ? Math.max(...scores) : 0
  if (top >= 9 || named.includes('CRITICAL')) return 'critical'
  if (top >= 7 || named.includes('HIGH')) return 'major'
  return 'minor'
}

const REPO_PREFIX = /^\/work\/repo\//

/**
 * The files osv-scanner read, from its log (`Scanned /work/repo/yarn.lock file and found 318
 * packages`). Its JSON lists only sources with a vulnerable package, so a clean lockfile shows up
 * nowhere else.
 */
function osvScanned(log: string): string[] {
  const out: string[] = []
  for (const m of log.matchAll(/Scanned (\S+) file\b[^\n]*?found (\d+) packages?/g)) {
    out.push(`${m[1]!.replace(REPO_PREFIX, '')} (${m[2]} package${m[2] === '1' ? '' : 's'})`)
  }
  return out
}

/** One finding per vulnerable package version, as the built-in `osv` detector raises them. */
export function fromOsvJson(text: string, o: { category: string; tool: string; log?: string }): DetectorResult {
  // osv-scanner exits 128 and prints nothing when the repository has no lockfile or manifest.
  if (!text.trim()) return { findings: [], notes: [`${o.tool}: no package sources found`] }
  let doc: { results?: { source?: { path?: string }; packages?: OsvPackage[] }[] }
  try {
    doc = JSON.parse(text)
  } catch {
    return { findings: [], notes: [`${o.tool}: output is not JSON`] }
  }
  const findings: RecordedFinding[] = []
  const sources: string[] = []
  const seen = new Set<string>()
  for (const r of doc.results ?? []) {
    if (r.source?.path) sources.push(r.source.path.replace(REPO_PREFIX, ''))
    for (const p of r.packages ?? []) {
      const eco = p.package.ecosystem.toLowerCase()
      const anchor = `${eco}:${p.package.name}@${p.package.version}`
      if (seen.has(anchor)) continue
      seen.add(anchor)
      const vulns = p.vulnerabilities ?? []
      const ids = (p.groups?.length ? p.groups.map((g) => g.ids[0]!) : vulns.map((v) => v.id)).filter(Boolean)
      findings.push({
        category: o.category,
        anchor,
        title: title(`${p.package.name}@${p.package.version}: ${ids.length} known vulnerabilit${ids.length === 1 ? 'y' : 'ies'}`),
        body: vulns
          .map((v) => `- **${v.id}**${v.aliases?.length ? ` (${v.aliases.join(', ')})` : ''}: ${v.summary ?? ''} — https://osv.dev/vulnerability/${v.id}`)
          .join('\n')
          .slice(0, BODY_MAX),
        severity: osvSeverity(p),
      })
    }
  }
  // The log names every file read; the JSON only those with a vulnerable package. Neither: say
  // nothing about which files were read rather than claim there were none.
  const scanned = osvScanned(o.log ?? '')
  const label = scanned.length ? scanned.join(', ') : sources.join(', ')
  const count = `${findings.length} vulnerable package version(s)`
  return { findings, notes: [label ? `${o.tool}: scanned ${label}; ${count}` : `${o.tool}: ${count}`] }
}

/** One CSV record into fields: quoted fields may hold commas, and `""` is a quote. */
export function csvFields(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"'
        i++
      } else if (c === '"') quoted = false
      else cur += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      out.push(cur)
      cur = ''
    } else cur += c
  }
  out.push(cur)
  return out
}

/**
 * lizard's `--csv` (NLOC, CCN, token, PARAM, length, location, file, function, long_name, start,
 * end): one finding per function whose cyclomatic complexity is over the standard (§5.5). The
 * anchor is `path#function`, without lines, so it survives code moving around it; a name repeated
 * in one file keeps its worst.
 */
export function fromLizardCsv(text: string, o: { category: string; root: string; tool: string; max: number }): DetectorResult {
  const worst = new Map<string, { ccn: number; nloc: number; start: number; path: string; name: string }>()
  let functions = 0
  for (const line of text.split('\n')) {
    if (!line.trim() || line.startsWith('NLOC,')) continue
    const f = csvFields(line.trim())
    if (f.length < 11) continue
    const ccn = Number(f[1])
    if (!Number.isFinite(ccn)) continue
    functions++
    if (ccn <= o.max) continue
    const path = repoPath(f[6], o.root)
    const name = f[7] || '(anonymous)'
    const anchor = `${path}#${name}`
    const prev = worst.get(anchor)
    if (!prev || ccn > prev.ccn) worst.set(anchor, { ccn, nloc: Number(f[0]), start: Number(f[9]), path, name })
  }
  const findings: RecordedFinding[] = [...worst.entries()].map(([anchor, w]) => ({
    category: o.category,
    anchor,
    title: title(`${w.name} in ${w.path}: complexity ${w.ccn} (at most ${o.max})`),
    body: `${o.tool}: cyclomatic complexity ${w.ccn}, over the standard's ${o.max}; ${w.nloc} lines of code, from line ${w.start}.`,
    severity: w.ccn > 2 * o.max ? 'major' : 'minor',
  }))
  findings.sort((a, b) => a.anchor.localeCompare(b.anchor))
  return { findings, notes: [`${o.tool}: ${functions} function(s) measured, ${findings.length} over complexity ${o.max}`] }
}

interface JscpdSide {
  name?: string
  start?: number
  end?: number
}

/**
 * jscpd's JSON report: one finding per pair of files sharing a clone of at least the standard's
 * tokens (§5.5), anchored `<first>#clone:<second>` with the paths sorted, so the pair keeps its
 * identity whichever side jscpd lists first. Fragments are never copied into the finding.
 */
export function fromJscpdJson(text: string, o: { category: string; root: string; tool: string; minTokens: number }): DetectorResult {
  let doc: { duplicates?: { tokens?: number; lines?: number; firstFile?: JscpdSide; secondFile?: JscpdSide }[] }
  try {
    doc = JSON.parse(text)
  } catch {
    return { findings: [], notes: [`${o.tool}: output is not JSON`] }
  }
  const pairs = new Map<string, { a: string; b: string; ranges: string[]; tokens: number; lines: number }>()
  let clones = 0
  for (const d of doc.duplicates ?? []) {
    if ((d.tokens ?? 0) < o.minTokens) continue
    clones++
    const side = (s: JscpdSide | undefined) => ({ path: repoPath(s?.name?.replaceAll('\\', '/'), o.root), range: `${s?.start ?? '?'}-${s?.end ?? '?'}` })
    let [x, y] = [side(d.firstFile), side(d.secondFile)]
    if (y.path < x.path) [x, y] = [y, x]
    const anchor = `${x.path}#clone:${y.path}`
    const p = pairs.get(anchor) ?? { a: x.path, b: y.path, ranges: [], tokens: 0, lines: 0 }
    p.ranges.push(x.path === y.path ? `lines ${x.range} and ${y.range}` : `${x.path} ${x.range} = ${y.path} ${y.range}`)
    p.tokens += d.tokens ?? 0
    p.lines += d.lines ?? 0
    pairs.set(anchor, p)
  }
  const findings: RecordedFinding[] = [...pairs.entries()].map(([anchor, p]) => ({
    category: o.category,
    anchor,
    title: title(p.a === p.b ? `${p.lines} duplicated lines within ${p.a}` : `${p.lines} lines duplicated between ${p.a} and ${p.b}`),
    body: `${o.tool}: ${p.ranges.length} block(s) of ${o.minTokens} tokens or more (${p.tokens} tokens in all): ${p.ranges.join('; ')}.`.slice(0, BODY_MAX),
    severity: 'minor',
  }))
  findings.sort((a, b) => a.anchor.localeCompare(b.anchor))
  return { findings, notes: [`${o.tool}: ${clones} clone(s) of ${o.minTokens} tokens or more, in ${findings.length} file pair(s)`] }
}
