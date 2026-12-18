import type { Standards } from '../config/index.js'
import { anchorPath, type RecordedFinding } from '../findings/index.js'

/**
 * The part of the standard (§5.5) that is a switch, enforced on what a round records before it is
 * reconciled: a repository that need not have CI or tests gets no finding asking for them,
 * whatever the review wrote; one that does not follow majors or pin versions gets no finding asking
 * it to (study R6, off by default). What the standard measures (complexity, lag, end of life) is
 * filtered by the detectors themselves.
 */

/** Files a "no tests at all" finding is anchored on (seed/checks/tests.md). */
const MANIFESTS = new Set(['package.json', 'go.mod', 'pyproject.toml', 'setup.py', 'requirements.txt', 'cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'composer.json', 'gemfile', 'mix.exs'])

function isManifest(anchor: string): boolean {
  const p = anchorPath(anchor).toLowerCase()
  return MANIFESTS.has(p.slice(p.lastIndexOf('/') + 1))
}

export interface StandardsGate {
  kept: RecordedFinding[]
  /** What the standard does not ask for, with why, for the round's report. */
  dropped: { finding: RecordedFinding; why: string }[]
}

/**
 * hadolint's pinning rules (study R6): `latest` (DL3007) and unpinned apt, pip, npm and apk
 * packages (DL3008, DL3013, DL3016, DL3018). Measured only under `pins_required`.
 */
export const PIN_RULES = ['DL3007', 'DL3008', 'DL3013', 'DL3016', 'DL3018'] as const

/** A finding anchored on one of hadolint's pinning rules (`<path>#DL3008`). */
export function isPinRule(anchor: string): boolean {
  const rule = anchor.slice(anchor.lastIndexOf('#') + 1).trim().toUpperCase()
  return (PIN_RULES as readonly string[]).includes(rule)
}

export function applyStandards(kind: string, recorded: RecordedFinding[], s: Standards): StandardsGate {
  const kept: RecordedFinding[] = []
  const dropped: StandardsGate['dropped'] = []
  for (const f of recorded) {
    if (kind === 'build' && f.category === 'missing-ci' && !s.ci_required) dropped.push({ finding: f, why: 'CI is not required by this repository’s standard' })
    else if (kind === 'build' && isPinRule(f.anchor) && !s.pins_required) dropped.push({ finding: f, why: 'version pins are not required by this repository’s standard' })
    else if (kind === 'deps' && f.category === 'outdated-major' && !s.majors_required) dropped.push({ finding: f, why: 'new majors are not followed under this repository’s standard (cve moves a dependency a vulnerability needs moved)' })
    else if (kind === 'tests' && f.category === 'untested-critical-path' && isManifest(f.anchor) && !s.tests_required) dropped.push({ finding: f, why: 'tests are not required by this repository’s standard' })
    else kept.push(f)
  }
  return { kept, dropped }
}

/**
 * A `record: hinted` check (§5.5): of what a review recorded, only what a detector measured over the
 * standard this round stands. The rest is opinion, which would never converge.
 */
export function keepHinted(recorded: RecordedFinding[], hints: RecordedFinding[]): { kept: RecordedFinding[]; dropped: RecordedFinding[] } {
  const key = (a: string) => a.trim().toLowerCase()
  const measured = new Set(hints.map((f) => key(f.anchor)))
  return { kept: recorded.filter((f) => measured.has(key(f.anchor))), dropped: recorded.filter((f) => !measured.has(key(f.anchor))) }
}
