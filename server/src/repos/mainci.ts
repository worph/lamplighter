import { addItem, resolveAlerts } from '../activity/index.js'
import type { App } from '../context.js'
import { apiFor } from '../forges/auth.js'
import type { CiCheck } from '../forges/types.js'
import { listRepos, type RepoRow } from './registry.js'

/**
 * The repository's own CI on its line (§7.3). The CI gate reads the proposal's branch only, and a
 * workflow that runs on the line alone (an image build, most often) is never seen there: one
 * repository's image build failed for days, under a row of lit lamps, while fixes kept landing on
 * it. A red line is an alert on the repository, closed when its CI passes again.
 */
export const MAIN_CI_ALERT = 'ci.line'

/** After this many reads in a row that found the same commit green (or without CI), it is not read again. */
const SETTLED_READS = 3

/** What was last read per repository: the commit, and how many reads in a row found nothing wrong. */
export type LineCiSeen = Map<string, { sha: string; quiet: number }>

function alertRed(app: App, repo: RepoRow, sha: string, failing: CiCheck[]): void {
  const title = `CI is red on ${repo.line}: ${failing.map((c) => c.name).join(', ')}`.slice(0, 200)
  const body = [
    `The repository's CI fails on ${repo.line} at ${sha}:`,
    ...failing.map((c) => `- ${c.name}${c.url ? ` (${c.url})` : ''}`),
    '',
    'A check already red on the line is not held against a fix, so tested fixes keep landing on top of it; untested ones ask you, even under a standing answer. This closes by itself once the CI passes.',
  ].join('\n')
  const open = app.db.prepare("SELECT id FROM activity WHERE kind = 'alert' AND ref_id = ? AND state = 'open' AND repo_key = ?").get(MAIN_CI_ALERT, repo.key) as { id: string } | undefined
  if (open) {
    app.db.prepare('UPDATE activity SET title = ?, body = ? WHERE id = ?').run(title, body, open.id)
    return
  }
  // Marked seen by a person: said once per commit, not again at every read.
  const said = app.db.prepare("SELECT 1 FROM activity WHERE kind = 'alert' AND ref_id = ? AND repo_key = ? AND instr(body, ?) > 0 LIMIT 1").get(MAIN_CI_ALERT, repo.key, sha)
  if (!said) addItem(app.db, { kind: 'alert', ref: MAIN_CI_ALERT, title, body, repo: repo.key })
}

/** Read the CI of every repository's line, and open or close its alert. */
export async function watchLines(app: App, seen: LineCiSeen): Promise<void> {
  if (!app.config.current.ci.enabled) return
  for (const repo of listRepos(app.db)) {
    const sha = repo.last_head
    if (!sha) continue
    const last = seen.get(repo.key)
    const quiet = last?.sha === sha ? last.quiet : 0
    if (quiet >= SETTLED_READS) continue
    try {
      const api = apiFor(app.db, repo)
      if (!api.ciStatus) continue
      const status = await api.ciStatus(repo.owner, repo.name, sha)
      // Kept apart from the alert, which *Mark seen* closes while the line is still red: a red line
      // pauses the standing answer for untested fixes (§9.3).
      if ((status.state === 'failure' || status.state === 'success') && status.state !== repo.line_ci) app.db.prepare('UPDATE repos SET line_ci = ? WHERE key = ?').run(status.state, repo.key)
      if (status.state === 'failure') alertRed(app, repo, sha, status.checks.filter((c) => c.state === 'failure'))
      else if (status.state === 'success') resolveAlerts(app.db, [MAIN_CI_ALERT], 'recovered', `CI passes on ${sha.slice(0, 10)}`, repo.key)
      seen.set(repo.key, { sha, quiet: status.state === 'success' || status.state === 'none' ? quiet + 1 : 0 })
    } catch {
      // Unreadable says nothing about the line (invariant 6): the credential check reports a bad
      // token, and the next read tries again.
    }
  }
}
