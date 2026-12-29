import { foldCi, type CiCheck, type CiStatus, type CredentialRow, type ForgeApi, type ForgeHealth, type ForgeRow, type PrRef, type RemoteRepo } from './types.js'
import { basicAuthHeader, jsonRequest, listOwnerRepos } from './http.js'
import { RestForge } from './rest.js'

interface GhRepo {
  name: string
  owner: { login: string }
  default_branch: string
  private: boolean
  visibility?: string
  clone_url: string
  archived?: boolean
}

const LABEL = 'lamplighter'

/** GitHub over REST with a fine-grained token. Mirrors Touchstone's GitHubClient shape. */
export class GitHubForge extends RestForge implements ForgeApi {
  readonly kind = 'github' as const
  private readonly api: string

  constructor(row: ForgeRow, private readonly cred: CredentialRow | null = null, private readonly fetchImpl: typeof fetch = fetch) {
    super()
    this.api = (row.base_url || 'https://api.github.com').replace(/\/$/, '')
  }

  private headers(): Record<string, string> {
    return {
      'x-github-api-version': '2022-11-28',
      ...(this.cred?.token ? { authorization: `Bearer ${this.cred.token}` } : {}),
    }
  }

  protected req<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    return jsonRequest<T>(this.fetchImpl, `${this.api}${path}`, { ...init, headers: this.headers() })
  }

  async probe(): Promise<ForgeHealth> {
    if (!this.cred?.token) return { ok: true, detail: 'anonymous: reads public repos, cannot push' }
    try {
      const me = await this.req<{ login: string }>('/user')
      return { ok: true, detail: `authenticated as ${me.login}` }
    } catch (err) {
      return { ok: false, detail: (err as Error).message }
    }
  }

  /**
   * The account's role first (a token cannot do more than its account may), then the token's own
   * grant, which is narrower: an empty blob is a 422 when Contents is writable and a 403 when the
   * fine-grained token was not given it. Nothing is created either way. (Touchstone's probe.)
   */
  async canPush(owner: string, name: string): Promise<{ push: boolean; detail?: string }> {
    let repo: { permissions?: { push?: boolean } }
    try {
      repo = await this.req(`/repos/${owner}/${name}`)
    } catch (err) {
      const status = (err as { status?: number }).status
      return { push: false, detail: status === 404 ? 'the token cannot see this repository' : (err as Error).message }
    }
    if (!repo.permissions?.push) return { push: false, detail: 'the account cannot push here' }
    try {
      await this.req(`/repos/${owner}/${name}/git/blobs`, { method: 'POST', body: {} })
      return { push: true }
    } catch (err) {
      const status = (err as { status?: number }).status
      if (status === 422) return { push: true }
      // The account may push (checked above), so the token is what is refused. A fine-grained token
      // never reaches another user's personal repo, collaborator or not: that case needs a classic one.
      if (status === 403 || status === 404) return { push: false, detail: 'the token may not write here: a fine-grained token needs Contents: Read and write for this repository, and cannot reach a repository owned by another personal account even as a collaborator (use a classic token with public_repo or repo)' }
      return { push: true, detail: `could not confirm the token's grant: ${(err as Error).message}` }
    }
  }

  gitAuth(): Record<string, string> {
    return this.cred?.token ? basicAuthHeader(this.cred.username || 'x-access-token', this.cred.token) : {}
  }

  cloneUrl(owner: string, name: string): string {
    return `https://github.com/${owner}/${name}.git`
  }

  private toRemote(r: GhRepo): RemoteRepo {
    return {
      owner: r.owner.login,
      name: r.name,
      defaultBranch: r.default_branch,
      visibility: r.private || r.visibility === 'internal' ? 'private' : 'public',
      cloneUrl: r.clone_url,
    }
  }

  async repoInfo(owner: string, name: string): Promise<RemoteRepo> {
    return this.toRemote(await this.req<GhRepo>(`/repos/${owner}/${name}`))
  }

  async listRepos(owner: string): Promise<RemoteRepo[]> {
    const repos = await listOwnerRepos((scope, page) => this.req<GhRepo[]>(`/${scope}/${owner}/repos?per_page=100&page=${page}`), 100, 10)
    return repos.filter((r) => !r.archived).map((r) => this.toRemote(r))
  }

  async openPr(owner: string, name: string, a: { head: string; base: string; title: string; body: string }): Promise<PrRef> {
    const pr = await this.req<{ number: number; html_url: string }>(`/repos/${owner}/${name}/pulls`, {
      method: 'POST',
      body: { head: a.head, base: a.base, title: a.title, body: a.body },
    })
    // A missing label is not worth failing a delivered PR over.
    await this.req(`/repos/${owner}/${name}/issues/${pr.number}/labels`, { method: 'POST', body: { labels: [LABEL] } }).catch(() => undefined)
    return { number: pr.number, url: pr.html_url }
  }

  /**
   * Both ways GitHub reports CI: check runs (Actions and most apps; the latest run per name) and the
   * older commit statuses (the latest per context). A fine-grained token needs Checks and Commit
   * statuses, read-only.
   */
  async ciStatus(owner: string, name: string, sha: string): Promise<CiStatus> {
    const [runs, combined] = await Promise.all([
      this.req<{ check_runs: { name: string; status: string; conclusion: string | null; html_url?: string; details_url?: string }[] }>(
        `/repos/${owner}/${name}/commits/${sha}/check-runs?per_page=100`,
      ),
      this.req<{ statuses: { context: string; state: string; target_url?: string | null }[] }>(`/repos/${owner}/${name}/commits/${sha}/status?per_page=100`),
    ])
    const checks: CiCheck[] = [
      ...runs.check_runs.map((r) => ({ name: r.name, state: runConclusion(r.status, r.conclusion), url: r.html_url ?? r.details_url })),
      ...combined.statuses.map((s) => ({ name: s.context, state: statusState(s.state), url: s.target_url ?? undefined })),
    ]
    return foldCi(checks)
  }

  /**
   * The end of each failing Actions job's log (needs Actions: read on a fine-grained token), or
   * the check's failure annotations where the log is refused or the check is another app's.
   */
  async ciFailure(owner: string, name: string, sha: string, failing: string[]): Promise<string | undefined> {
    const { check_runs } = await this.req<{ check_runs: { id: number; name: string; status: string; conclusion: string | null; app?: { slug?: string } | null }[] }>(`/repos/${owner}/${name}/commits/${sha}/check-runs?per_page=100`)
    // Jobs of different workflows may share a name: only the runs that failed are read.
    const runs = check_runs.filter((r) => failing.includes(r.name) && runConclusion(r.status, r.conclusion) === 'failure').slice(0, CI_LOG_JOBS)
    const parts: string[] = []
    for (const r of runs) {
      const log = r.app?.slug === 'github-actions' ? await this.jobLog(owner, name, r.id) : ''
      const text = log ? logTail(log, Math.floor(CI_LOG_CHARS / runs.length)) : await this.annotations(owner, name, r.id)
      if (text) parts.push(`${r.name}:\n\n\`\`\`\n${text}\n\`\`\``)
    }
    return parts.length ? parts.join('\n\n') : undefined
  }

  private async jobLog(owner: string, name: string, job: number): Promise<string> {
    try {
      const res = await this.fetchImpl(`${this.api}/repos/${owner}/${name}/actions/jobs/${job}/logs`, { headers: this.headers(), signal: AbortSignal.timeout(30_000) })
      return res.ok ? await readTail(res, CI_LOG_READ_BYTES) : ''
    } catch {
      return ''
    }
  }

  private async annotations(owner: string, name: string, run: number): Promise<string> {
    const all = await this.req<{ path: string; start_line: number; annotation_level: string; title: string | null; message: string }[]>(`/repos/${owner}/${name}/check-runs/${run}/annotations`).catch(() => [])
    return all.filter((a) => a.annotation_level === 'failure').map((a) => `${a.path}:${a.start_line} ${a.title ?? ''}\n${a.message}`).join('\n\n').slice(0, CI_LOG_CHARS)
  }
}

/** The most failing jobs whose output is read, and the characters kept of it all together. */
const CI_LOG_JOBS = 3
const CI_LOG_CHARS = 6000
/** The end of a job log that is searched for its last error: well above what is kept, as cleanup follows it. */
const CI_LOG_READ_BYTES = 1024 * 1024

/** The last `max` bytes of a response as text, never holding much more than twice that. */
export async function readTail(res: Response, max: number): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  let chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    size += value.byteLength
    // Cut at twice the size, not at every chunk, so each byte is copied about once.
    if (size > 2 * max) {
      chunks = [Buffer.concat(chunks).subarray(-max)]
      size = max
    }
  }
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(-max))
}

/** A job log up to its last error (what follows is cleanup), without timestamps and colours. */
export function logTail(log: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const lines = log.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map((l) => l.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ''))
  const last = lines.map((l) => l.startsWith('##[error]')).lastIndexOf(true)
  return (last < 0 ? lines : lines.slice(0, last + 1)).join('\n').trim().slice(-max)
}

function runConclusion(status: string, conclusion: string | null): CiCheck['state'] {
  if (status !== 'completed') return 'pending'
  if (conclusion === 'success' || conclusion === 'neutral') return 'success'
  if (conclusion === 'skipped') return 'skipped'
  // failure, timed_out, cancelled, action_required, startup_failure, stale: no green proof.
  return 'failure'
}

function statusState(s: string): CiCheck['state'] {
  return s === 'success' ? 'success' : s === 'pending' ? 'pending' : 'failure'
}
