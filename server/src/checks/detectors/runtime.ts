import { readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import { join, relative } from 'node:path'
import type { RecordedFinding } from '../../findings/index.js'
import type { DetectorResult } from './index.js'

/**
 * `runtime-eol` (deps, §5.5): the runtimes a repository names (Node, Python, Go, databases, base
 * images) against their support windows on endoflife.date. A runtime is reported once its release
 * is past, or within the standard's `runtime_eol_days` of, its end of life. A lookup that fails
 * leaves its anchors unchecked, never clean (invariant 6).
 */

type Fetch = typeof fetch

const FETCH_TIMEOUT_MS = 15_000
const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'dist', 'build', '.venv', 'venv', 'target', '.next', 'coverage'])
const MAX_FILES = 5000

/** Image or tool name → endoflife.date product. */
const PRODUCTS: Record<string, string> = {
  node: 'nodejs', nodejs: 'nodejs',
  python: 'python',
  golang: 'go', go: 'go',
  postgres: 'postgresql', postgresql: 'postgresql',
  redis: 'redis', nginx: 'nginx',
  alpine: 'alpine-linux', debian: 'debian', ubuntu: 'ubuntu',
  mongo: 'mongodb', mongodb: 'mongodb',
  mariadb: 'mariadb', mysql: 'mysql',
}

/** Where a runtime is named: the file, the product, the version (or a codename) as written. */
export interface RuntimeRef {
  file: string
  product: string
  version: string
}

const VERSION = /^v?(\d+(?:\.\d+)?)/

function versionOf(s: string): string | undefined {
  return VERSION.exec(s.trim())?.[1]
}

/** `node:18-alpine`, `docker.io/library/python:3.12-slim@sha256:…`, `debian:bookworm-slim`. */
export function imageRef(image: string): { product: string; version: string } | undefined {
  const noDigest = image.split('@')[0]!
  const colon = noDigest.lastIndexOf(':')
  if (colon === -1 || noDigest.slice(colon).includes('/')) return undefined
  const name = noDigest.slice(0, colon).split('/').pop()!.toLowerCase()
  const tag = noDigest.slice(colon + 1)
  const product = PRODUCTS[name]
  if (!product) return undefined
  const version = versionOf(tag) ?? (/^[a-z]+/.exec(tag)?.[0] ?? '')
  if (!version || ['latest', 'lts', 'current', 'stable', 'slim', 'alpine', 'edge'].includes(version)) return undefined
  return { product, version }
}

/**
 * The repository's files. Directory symlinks are never followed: a checked-in link such as
 * `a -> .` would otherwise make the walk loop (it is synchronous and blocks the server). A symlink
 * to a file is still listed.
 */
function walk(root: string): string[] {
  const out: string[] = []
  const go = (dir: string) => {
    if (out.length >= MAX_FILES) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const d of entries) {
      const p = join(dir, d.name)
      if (d.isDirectory()) {
        if (!SKIP_DIRS.has(d.name)) go(p)
      } else if (d.isFile()) {
        out.push(relative(root, p).replaceAll('\\', '/'))
      } else if (d.isSymbolicLink()) {
        try {
          if (statSync(p).isFile()) out.push(relative(root, p).replaceAll('\\', '/'))
        } catch {
          // A dangling link names nothing.
        }
      }
      if (out.length >= MAX_FILES) return
    }
  }
  go(root)
  return out
}

const isDockerfile = (f: string) => /(^|\/)(Dockerfile|Containerfile)([.-][^/]*)?$|\.Dockerfile$/i.test(f)
const isCompose = (f: string) => /(^|\/)(docker-)?compose[^/]*\.ya?ml$/i.test(f)
const isWorkflow = (f: string) => /^\.(github|gitea|forgejo)\/workflows\/[^/]+\.ya?ml$/i.test(f)

/** How one kind of file names its runtimes: which files it reads, and the references in one's text. */
interface RefReader {
  matches: (file: string, base: string) => boolean
  refs: (file: string, text: string) => RuntimeRef[]
}

const one = (file: string, product: string, version: string | undefined): RuntimeRef[] => (version ? [{ file, product, version }] : [])

/** `.nvmrc`, `.python-version`: a file that holds only the version. */
const versionFile = (product: string, ...bases: string[]): RefReader => ({
  matches: (_, base) => bases.includes(base),
  refs: (file, text) => one(file, product, versionOf(text)),
})

/** Dockerfile `FROM` lines, compose `image:` keys: base images, each found by `pattern`. */
const images = (matches: (file: string) => boolean, pattern: RegExp): RefReader => ({
  matches,
  refs: (file, text) =>
    [...text.matchAll(pattern)].flatMap((m) => {
      const r = imageRef(m[1]!)
      return r ? [{ file, ...r }] : []
    }),
})

/** The kinds of file that name a runtime, in the order they are tried: a file is read by the first that matches. */
const READERS: RefReader[] = [
  {
    matches: (file) => file === 'package.json',
    refs: (file, text) => {
      try {
        const engine = (JSON.parse(text) as { engines?: { node?: string } }).engines?.node
        return one(file, 'nodejs', engine ? /(\d+(?:\.\d+)?)/.exec(engine)?.[1] : undefined)
      } catch {
        // An unreadable package.json is the npm detectors' to report.
        return []
      }
    },
  },
  versionFile('nodejs', '.nvmrc', '.node-version'),
  versionFile('python', '.python-version'),
  {
    matches: (_, base) => base === '.tool-versions',
    refs: (file, text) =>
      text.split('\n').flatMap((line) => {
        const [tool, ver] = line.trim().split(/\s+/)
        const product = tool && PRODUCTS[tool.toLowerCase()]
        return product && ver ? one(file, product, versionOf(ver)) : []
      }),
  },
  {
    matches: (_, base) => base === 'go.mod',
    refs: (file, text) => one(file, 'go', /^go\s+(\d+\.\d+)/m.exec(text)?.[1]),
  },
  images(isDockerfile, /^\s*FROM\s+(?:--\S+\s+)*(\S+)/gim),
  images(isCompose, /^\s*image:\s*["']?([^\s"'#]+)/gim),
  {
    matches: isWorkflow,
    refs: (file, text) =>
      [...text.matchAll(/^\s*(node|python|go)-version:\s*(.+)$/gim)].flatMap((m) => {
        const product = PRODUCTS[m[1]!.toLowerCase()]!
        // `20`, `'20.x'`, `[18, 20]`: every version listed. `${{ matrix.node }}` names none.
        return [...m[2]!.matchAll(/(?<![\w.$])(\d+(?:\.\d+)?)/g)].map((v) => ({ file, product, version: v[1]! }))
      }),
  },
]

/** Every place the repository names a runtime version. */
export function runtimeRefs(worktree: string): RuntimeRef[] {
  const refs: RuntimeRef[] = []
  const read = (f: string) => {
    try {
      return readFileSync(join(worktree, f), 'utf8')
    } catch {
      return ''
    }
  }
  for (const file of walk(worktree)) {
    const base = file.slice(file.lastIndexOf('/') + 1)
    const reader = READERS.find((r) => r.matches(file, base))
    if (reader) refs.push(...reader.refs(file, read(file)))
  }
  return refs
}

interface Cycle {
  cycle: string
  codename?: string
  eol: string | boolean
  lts?: string | boolean
}

/** The cycle a version belongs to: the longest cycle it equals or starts with, or its codename. */
export function cycleOf(cycles: Cycle[], version: string): Cycle | undefined {
  const v = version.toLowerCase()
  const byCodename = cycles.find((c) => c.codename && c.codename.toLowerCase() === v)
  if (byCodename) return byCodename
  return cycles
    .filter((c) => v === c.cycle || v.startsWith(`${c.cycle}.`))
    .sort((a, b) => b.cycle.length - a.cycle.length)[0]
}

/** The end of life as a date, `null` when none is announced, or `past` for a bare `true`. */
function eolOf(c: Cycle): string | null | 'past' {
  if (c.eol === true) return 'past'
  if (c.eol === false) return null
  return c.eol
}

/**
 * The release to move to (study R6): the nearest one after `current` still supported past the
 * window, an LTS one where the product has LTS. The smallest step closes the finding with the
 * least risk: Node 20 goes to 22 while 22 has life left, not straight to the newest. endoflife.date
 * lists cycles newest first, so "after" is "earlier in the list".
 */
export function target(cycles: Cycle[], horizon: string, current?: Cycle): Cycle | undefined {
  const at = current ? cycles.indexOf(current) : -1
  const newer = at >= 0 ? cycles.slice(0, at) : cycles
  const supported = newer.filter((c) => {
    const e = eolOf(c)
    return e === null || (e !== 'past' && e > horizon)
  })
  const today = horizon.slice(0, 10)
  const isLts = (c: Cycle) => c.lts === true || (typeof c.lts === 'string' && c.lts <= today)
  return supported.filter(isLts).at(-1) ?? supported.at(-1)
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

export async function runtimeEol(worktree: string, o: { days: number; today?: string; fetchImpl?: Fetch }): Promise<DetectorResult> {
  const fetchImpl = o.fetchImpl ?? fetch
  const today = o.today ?? new Date().toISOString().slice(0, 10)
  const horizon = addDays(today, o.days)
  const refs = runtimeRefs(worktree)
  if (!refs.length) return { findings: [], notes: ['no runtime version named (engines, .nvmrc, .tool-versions, go.mod, Dockerfile, compose, CI)'] }
  const products = [...new Set(refs.map((r) => r.product))]
  const cycles = new Map<string, Cycle[]>()
  const failed: string[] = []
  await Promise.all(
    products.map(async (p) => {
      try {
        const r = await fetchImpl(`https://endoflife.date/api/${p}.json`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
        if (!r.ok) {
          await r.body?.cancel()
          failed.push(p)
          return
        }
        cycles.set(p, (await r.json()) as Cycle[])
      } catch {
        failed.push(p)
      }
    }),
  )
  // One finding per file and product: the oldest release the file names.
  const worst = new Map<string, { ref: RuntimeRef; cycle: Cycle; eol: string | 'past' }>()
  const unknown: string[] = []
  const unchecked: string[] = []
  for (const ref of refs) {
    const anchor = `${ref.file}#${ref.product}`
    const list = cycles.get(ref.product)
    if (!list) {
      unchecked.push(anchor)
      continue
    }
    const cycle = cycleOf(list, ref.version)
    if (!cycle) {
      unknown.push(`${ref.product} ${ref.version} (${ref.file})`)
      continue
    }
    const eol = eolOf(cycle)
    if (eol === null || (eol !== 'past' && eol > horizon)) continue
    const prev = worst.get(anchor)
    const rank = (e: string) => (e === 'past' ? '' : e)
    if (!prev || rank(eol) < rank(prev.eol)) worst.set(anchor, { ref, cycle, eol })
  }
  const findings: RecordedFinding[] = [...worst.entries()].map(([anchor, { ref, cycle, eol }]) => {
    const past = eol === 'past' || eol <= today
    const when = eol === 'past' ? 'is past its end of life' : past ? `reached its end of life on ${eol}` : `reaches its end of life on ${eol}`
    const to = target(cycles.get(ref.product)!, horizon, cycle)
    return {
      category: 'eol-runtime',
      anchor,
      title: `${ref.product} ${cycle.cycle} in ${ref.file} ${when}`,
      body: `${ref.file} names ${ref.product} ${ref.version} (release ${cycle.cycle}), which ${when}.${to ? ` The nearest release supported past the next ${o.days} days${to.lts ? ' with long-term support' : ''} is ${to.cycle}.` : ''} Source: https://endoflife.date/${ref.product}`,
      severity: past ? 'major' : 'minor',
    }
  })
  findings.sort((a, b) => a.anchor.localeCompare(b.anchor))
  const notes = [`${refs.length} runtime reference(s) checked against endoflife.date (${products.join(', ')}), end of life within ${o.days} days reported`]
  if (unknown.length) notes.push(`release not found on endoflife.date: ${unknown.join(', ')}`)
  if (failed.length) notes.push(`not checked, endoflife.date failed: ${failed.sort().join(', ')}`)
  return { findings, notes, ...(unchecked.length ? { unchecked } : {}) }
}
