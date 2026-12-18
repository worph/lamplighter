import { readFileSync, statSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod/v3'
import type { Db } from '../db/index.js'
import { git } from '../forges/gitcli.js'
import { checkSettingsSchema, DELIVERIES, ADMISSIONS, standardsPatchSchema, type CheckSettings, type Standards, type StandardsPatch } from '../config/index.js'
import { checkRel } from '../sessions/workspace.js'

/**
 * The repository's own `.lamplighter/` folder (D12, architecture §5.4), read from the line's head:
 *
 * - `.lamplighter/config.yaml` — per-check settings, the same keys as Settings → Checks. They can
 *   only **narrow** what Lamplighter does to the repo (turn a check off, a gentler delivery, no
 *   auto-submit, a person admits, a longer cadence). Anyone who can commit to the line could
 *   otherwise grant Lamplighter auto-push, so a key that would widen what the operator set is
 *   ignored, and the repo page says so.
 * - `.lamplighter/checks/<kind>.md` — the repository's own guidance for one check, added to that
 *   check's prompts as repository context (untrusted, like `LAMPLIGHTER.md`).
 *
 * The parsed config is cached on the repo row at every fetch that moves the head, so resolving
 * settings stays synchronous.
 */

export const REPO_CONFIG_PATH = '.lamplighter/config.yaml'
export const REPO_CHECKS_DIR = '.lamplighter/checks'
/** The most a guidance file adds to a prompt. */
const GUIDANCE_CHARS = 8000
/** A config.yaml past this is refused rather than parsed. */
const CONFIG_MAX_BYTES = 64 * 1024

const repoConfigSchema = z.object({ checks: z.record(z.string(), checkSettingsSchema).default({}), standards: standardsPatchSchema.optional() }).passthrough()

/** What the repo row caches: the config read at `sha`, or why it could not be. */
export interface RepoConfig {
  sha: string
  /** Absent file: null. */
  checks: Record<string, CheckSettings> | null
  /** `standards:` in the file (§5.5): it may only relax the operator's. */
  standards?: StandardsPatch
  error?: string
  /** Top-level keys this version does not know (shown, never used). */
  unknown?: string[]
}

export function parseRepoConfig(text: string): Pick<RepoConfig, 'checks' | 'standards' | 'error' | 'unknown'> {
  if (Buffer.byteLength(text) > CONFIG_MAX_BYTES) return { checks: null, error: `${REPO_CONFIG_PATH} is over ${CONFIG_MAX_BYTES / 1024} KiB` }
  let raw: unknown
  try {
    raw = parseYaml(text) ?? {}
  } catch (err) {
    return { checks: null, error: `${REPO_CONFIG_PATH}: ${(err as Error).message.split('\n')[0]}` }
  }
  const parsed = repoConfigSchema.safeParse(raw)
  if (!parsed.success) {
    const i = parsed.error.issues[0]
    return { checks: null, error: `${REPO_CONFIG_PATH}: ${i.path.join('.') || '(root)'}: ${i.message}` }
  }
  const unknown = Object.keys(parsed.data).filter((k) => k !== 'checks' && k !== 'standards')
  return { checks: parsed.data.checks, ...(parsed.data.standards ? { standards: parsed.data.standards } : {}), ...(unknown.length ? { unknown } : {}) }
}

/** Read `.lamplighter/config.yaml` at `sha` in a bare mirror. A missing file is no config, not an error. */
export async function readRepoConfig(gitDir: string, sha: string): Promise<RepoConfig> {
  let text: string
  try {
    text = await git(['show', `${sha}:${REPO_CONFIG_PATH}`], { gitDir })
  } catch {
    // `git show` fails on a path the commit does not have: that is the common case, no config.
    return { sha, checks: null }
  }
  return { sha, ...parseRepoConfig(text) }
}

/** Refresh the row's cached config when the head moved. Never throws: a fetch must not fail on it. */
export async function refreshRepoConfig(db: Db, repoKey: string, gitDir: string, head: string): Promise<void> {
  const row = db.prepare('SELECT repo_config FROM repos WHERE key = ?').get(repoKey) as { repo_config: string | null } | undefined
  if (row?.repo_config && repoConfigOf(row.repo_config)?.sha === head) return
  const cfg = await readRepoConfig(gitDir, head).catch((err: Error): RepoConfig => ({ sha: head, checks: null, error: err.message }))
  db.prepare('UPDATE repos SET repo_config = ? WHERE key = ?').run(JSON.stringify(cfg), repoKey)
}

export function repoConfigOf(json: string | null | undefined): RepoConfig | undefined {
  if (!json) return undefined
  try {
    return JSON.parse(json) as RepoConfig
  } catch {
    // An unreadable cache counts as none: the next fetch that moves the head rewrites it.
    return undefined
  }
}

// ── narrowing ────────────────────────────────────────────────────────────────────────────

/** How much each value lets Lamplighter do on its own: a repo may only move a key down. */
const DELIVERY_RANK = Object.fromEntries(DELIVERIES.map((d, i) => [d, i])) as Record<string, number>
const ADMISSION_RANK: Record<(typeof ADMISSIONS)[number], number> = { manual: 0, arbiter: 1, always: 2 }

export interface Narrowed<T> {
  settings: T
  /** Keys the repository's file changed. */
  applied: string[]
  /** Keys it set but that would have widened the operator's setting, with why. */
  ignored: { key: string; why: string }[]
}

type Resolved = Required<CheckSettings>

/** Apply the repo's settings for one check over the operator's, keeping only what narrows. */
export function narrow<T extends Resolved>(operator: T, repo: CheckSettings | undefined): Narrowed<T> {
  const out = { ...operator }
  const applied: string[] = []
  const ignored: { key: string; why: string }[] = []
  if (!repo) return { settings: out, applied, ignored }
  const take = <K extends keyof Resolved>(key: K, value: Resolved[K], ok: boolean, why: string) => {
    if (value === operator[key]) return
    if (ok) {
      out[key] = value as T[K]
      applied.push(key)
    } else ignored.push({ key, why })
  }
  if (repo.enabled !== undefined) take('enabled', repo.enabled, !repo.enabled, 'a repository can turn a check off, not on')
  if (repo.delivery !== undefined)
    take('delivery', repo.delivery, DELIVERY_RANK[repo.delivery] <= DELIVERY_RANK[operator.delivery], `wider than the operator's ${operator.delivery}`)
  if (repo.auto_submit !== undefined) take('auto_submit', repo.auto_submit, !repo.auto_submit, 'a repository can require approval, not waive it')
  if (repo.armed !== undefined) take('armed', repo.armed, !repo.armed, 'a repository can disarm a check, not arm it')
  if (repo.admission !== undefined)
    take('admission', repo.admission, ADMISSION_RANK[repo.admission] <= ADMISSION_RANK[operator.admission], `wider than the operator's ${operator.admission}`)
  if (repo.cadence_days !== undefined)
    take('cadence_days', repo.cadence_days, repo.cadence_days >= operator.cadence_days, `more often than the operator's ${operator.cadence_days} days`)
  if (repo.lean !== undefined) take('lean', repo.lean, repo.lean === 'defer', "a repository can lean the arbiter to defer, not to admit")
  return { settings: out, applied, ignored }
}

/**
 * The repository's `standards:` over the operator's (§5.5). A repository may relax a standard, never
 * tighten it: a stricter standard is more work Lamplighter would take on, which is the operator's
 * to grant, like any widening (D12).
 */
export function narrowStandards(operator: Standards, repo: StandardsPatch | undefined): Narrowed<Standards> {
  const out = { ...operator }
  const applied: string[] = []
  const ignored: { key: string; why: string }[] = []
  if (!repo) return { settings: out, applied, ignored }
  const take = <K extends keyof Standards>(key: K, value: Standards[K] | undefined, relaxes: (v: Standards[K], o: Standards[K]) => boolean) => {
    if (value === undefined || value === operator[key]) return
    if (relaxes(value, operator[key])) {
      out[key] = value
      applied.push(key)
    } else ignored.push({ key, why: `a repository can relax a standard, not tighten it (the operator's is ${String(operator[key])})` })
  }
  const higher = (v: number, o: number) => v > o
  take('complexity_max', repo.complexity_max, higher)
  take('duplication_min_tokens', repo.duplication_min_tokens, higher)
  take('majors_required', repo.majors_required, (v) => !v)
  take('major_lag', repo.major_lag, higher)
  take('runtime_eol_days', repo.runtime_eol_days, (v, o) => v < o)
  take('ci_required', repo.ci_required, (v) => !v)
  take('tests_required', repo.tests_required, (v) => !v)
  take('pins_required', repo.pins_required, (v) => !v)
  return { settings: out, applied, ignored }
}

// ── guidance ─────────────────────────────────────────────────────────────────────────────

/** `.lamplighter/checks/<kind>.md` from a session's worktree, capped; empty when absent. */
export function checkGuidance(worktree: string, kind: string): string {
  // The file comes from the repository: a symlink out of the worktree (/proc/self/environ, the
  // DB), of the file or of `.lamplighter` itself, must not be read into the prompt. checkRel
  // refuses escapes, the stat a non-file.
  let p: string
  try {
    p = checkRel(worktree, `${REPO_CHECKS_DIR}/${kind}.md`)
    if (!statSync(p).isFile()) return ''
  } catch {
    return ''
  }
  const text = readFileSync(p, 'utf8')
  return text.length > GUIDANCE_CHARS ? `${text.slice(0, GUIDANCE_CHARS)}\n… (truncated; read_file for the rest)` : text
}
