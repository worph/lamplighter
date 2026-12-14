import type { Standards } from '../config/index.js'
import { anchorPath, type RecordedFinding } from '../findings/index.js'

/**
 * The part of the standard (§5.5) that is a switch, enforced on what a round records before it is
 * reconciled: a repository that need not have CI or tests gets no finding asking for them,
 * whatever the review wrote. What the standard measures (complexity, lag, end of life) is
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

export function applyStandards(kind: string, recorded: RecordedFinding[], s: Standards): StandardsGate {
  const kept: RecordedFinding[] = []
  const dropped: StandardsGate['dropped'] = []
  for (const f of recorded) {
    if (kind === 'build' && f.category === 'missing-ci' && !s.ci_required) dropped.push({ finding: f, why: 'CI is not required by this repository’s standard' })
    else if (kind === 'tests' && f.category === 'untested-critical-path' && isManifest(f.anchor) && !s.tests_required) dropped.push({ finding: f, why: 'tests are not required by this repository’s standard' })
    else kept.push(f)
  }
  return { kept, dropped }
}
