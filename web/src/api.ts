export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export async function request<T>(url: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...rest,
    headers: { ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...(rest.headers ?? {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  })
  const text = await res.text()
  let body: unknown = undefined
  try {
    body = text ? JSON.parse(text) : undefined
  } catch {
    body = text
  }
  if (!res.ok) throw new ApiError(res.status, (body as { error?: string })?.error ?? ((typeof body === "string" && body) || res.statusText))
  return body as T
}

export type LampState = 'lit' | 'dim' | 'out' | 'unlit' | 'off'
export interface Lamp {
  lamp: LampState
  /** Work left: admitted, or in a proposal (and open findings when a person admits). */
  open: number
  /** Raised and being judged by admission (rule or arbiter): does not change the colour. */
  judging?: number
  /** Put aside by admission (deferred or declined): does not dim the lamp. */
  later: number
  last?: string
  status?: string
  /** Why the lamp is not green, from the same gate that decides whether a fix starts. */
  reason?: Reason
}

export type ReasonAction = 'review-items' | 'retry' | 'fix' | 'open-proposal' | 'run-round' | 'settings'
export interface Reason {
  code: string
  text: string
  action?: ReasonAction
  proposal?: string
  blocked: number
  blocked_since?: string
  blocked_why?: string
}

export interface WriteAccess {
  ok: boolean
  why?: string
}

/** Which credential a repo uses: pinned on it, pinned on its group, auto (the one that may push), or the forge default. */
export interface RepoCredential {
  id: string
  label: string
  via: 'repo' | 'group' | 'auto' | 'default'
  login?: string
}

export interface RepoSummary {
  key: string
  forge_id: string
  group_id: string
  owner: string
  name: string
  line: string
  visibility: 'public' | 'private'
  last_head: string | null
  last_fetch_at: string | null
  fetch_error: string | null
  lamps: Record<string, Lamp>
  /** No means the fixing loop is blocked on this repo: rounds and reports only. */
  write: WriteAccess
  credential_id: string | null
  credential: RepoCredential | null
}

export interface CheckSettings {
  enabled: boolean
  delivery: 'report' | 'branch' | 'pr' | 'auto' | 'push'
  auto_submit: boolean
  armed: boolean
  cadence_days: number
  admission: 'always' | 'arbiter' | 'manual'
  lean: 'admit' | 'defer'
}

export type FindingState = 'open' | 'admitted' | 'deferred' | 'declined' | 'dismissed' | 'proposed' | 'fixed' | 'gone'

export interface Decision {
  id: string
  decision: 'admit' | 'defer' | 'decline' | 'dismiss' | 'take' | 'reopen'
  by: 'rule' | 'arbiter' | 'user' | 'mcp'
  actor: string
  rationale: string
  /** JSON array of the decision ids it relied on. */
  precedents: string
  session_id: string | null
  at: string
  /** JSON `Until`: what a deferral waits for (§6.6). */
  until?: string | null
  /** JSON lead the arbiter named for a probe round (§6.6). */
  lead?: string | null
}

/** What a deferral waits for (§6.6): one condition, and the backstop date. */
export interface Until {
  lands?: string[]
  capacity?: true
  person?: { question?: string; options?: string[] }
  date?: string
}

/** A choice between behaviours the arbiter left to a person, grouped across repos (§6.6). */
export interface Question {
  key: string
  check: string
  category: string
  question: string
  options: string[]
  /** The option the arbiter recommends, and why. */
  recommended?: string
  why?: string
  findings: { id: string; repo: string; group: string; title: string; severity: string; anchor: string; rationale: string; at: string }[]
}

/** A recurring reason for asking that a person can answer once for a repository (§9.3). */
export type StandingReason = 'untested' | 'failed-fix'

export interface StandingAnswer {
  id: string
  repo: string
  reason: StandingReason
  text: string
  given_by: string
  given_at: string
  proposal_id: string | null
  /** Why it is not applied right now. */
  paused?: string
  /** Untested fixes pushed under it: how many, and the latest. */
  pushed: number
  pushes: { id: string; title: string; check: string; state: string; at: string }[]
}

export interface StandingOffer {
  repo: string
  reason: StandingReason
  text: string
  count: number
}

export type QuestionAnswer = { option: string } | { text: string } | { no: string }

export interface Finding {
  id: string
  repo_key: string
  check_kind: string
  category: string
  anchor: string
  title: string
  body: string
  severity: 'critical' | 'major' | 'minor'
  sensitive: number
  state: FindingState
  proposal_id: string | null
  /** Admitted, but not proposed again until its input changes or a person retries. */
  blocked?: boolean
  /** The last proposal for it that did not land, and why. */
  last_attempt?: { proposal: string; state: string; error: string | null; at: string }
  /** A person's note for the next attempt. */
  guidance?: string | null
  source: string
  /** For a finding a probe raised: the finding whose arbitration named the lead. */
  source_ref?: string | null
  /** Declined as the same as this finding: it follows its twin. */
  duplicate_of?: string | null
  updated_at: string
  /** The latest decision on it, if any. */
  decision?: Decision
}

export interface RoundRow {
  id: string
  repo_key?: string
  check_kind: string
  kind: 'round' | 'author' | 'confirm' | 'arbitrate'
  scope: 'diff' | 'full'
  status: string
  summary: string | null
  error: string | null
  report?: string | null
  trigger: string
  base_sha: string | null
  head_sha: string
  proposal_id: string | null
  started_at: string
  ended_at: string | null
  usage_json?: string | null
}

/** The repository's own CI on the proposal's branch (server: delivery/index.ts CiGate). */
export interface CiGate {
  state: 'pending' | 'success' | 'failure' | 'none' | 'timeout' | 'error'
  sha: string
  branch_pushed: boolean
  started_at: string
  checked_at?: string
  checks: { name: string; state: 'pending' | 'success' | 'failure' | 'skipped'; url?: string }[]
  base_failing?: string[]
  detail?: string
}

export interface CiConfig {
  enabled: boolean
  appear_min: number
  timeout_min: number
}

/** The standard a repository is held to (§5.5). */
export interface Standards {
  complexity_max: number
  duplication_min_tokens: number
  majors_required: boolean
  major_lag: number
  runtime_eol_days: number
  ci_required: boolean
  tests_required: boolean
  pins_required: boolean
}

/** Delivery auto: the validator's verdict, the mode it resolved to, and the size cap when it applied. */
export interface Landing {
  from?: 'push'
  verdict: 'push' | 'review' | 'report' | 'none'
  delivery: 'push' | 'pr' | 'branch' | 'report'
  why: string
  capped?: string
  stats: { files: number; lines: number; truncated: boolean }
}

export interface ProposalRow {
  id: string
  repo_key?: string
  check_kind: string
  state: string
  delivery: string
  branch: string
  base_sha: string
  head_sha: string | null
  summary: string | null
  error: string | null
  submitted_ref: string | null
  patch?: string | null
  sensitive?: number
  validation?: { ok: boolean; round: string; verdict: string; remaining: { title: string; anchor: string; category: string; body: string }[] } | null
  ci?: CiGate | null
  /** Delivery auto: how the validator judged it should land (§9.2). */
  landing?: Landing | null
  /** Set when it asks because neither CI nor tests ran on it: what can be answered once for the repository. */
  untested?: { always: boolean; waiting: number; held?: string; given: boolean; has_ci: boolean } | null
  findings?: { id: string; title: string; anchor: string; category: string; severity: string; state: string }[]
  write?: WriteAccess
  created_at: string
  updated_at: string
}

export interface EventRow {
  id: number
  at: string
  level: 'info' | 'warn' | 'error'
  code: string
  repo_key: string | null
  message: string
}

export interface ActivityItem {
  id: string
  kind: 'proposal-ready' | 'branch-open' | 'pr-open' | 'pushed' | 'held' | 'report' | 'alert'
  repo_key: string | null
  ref_id: string | null
  title: string
  body: string
  url: string | null
  sensitive: number
  state: 'open' | 'resolved'
  resolution: string | null
  reason: string | null
  created_at: string
  resolved_at: string | null
  /** The check the item is about (a proposal's, a round's, a job alert's); null for box-wide alerts. */
  check_kind?: string | null
  /** What ref_id names: a report is a round's, or a reported overhaul's proposal (delivery auto). */
  ref_kind?: 'proposal' | 'round' | null
}

/** Items that wait on a person and count toward a repo's attention cap. */
export const AWAITING_KINDS: ActivityItem['kind'][] = ['proposal-ready', 'branch-open', 'pr-open', 'held', 'alert']

export interface QueueRow {
  id: string
  job: string
  repo_key: string
  check_kind: string
  scope: string
  foreground: number
  tier: number
  trigger: string
  state: string
  created_at: string
  started_at: string | null
  waiting?: string
}

/** One thing being worked on now (scheduler `WorkItem`). */
export interface WorkItem {
  id: string
  round_id: string | null
  kind: 'round' | 'author' | 'confirm' | 'arbitrate' | 'fetch'
  repo_key: string
  check_kind: string
  proposal_id: string | null
  started_at: string
  phase: string
  calls?: number
  last_tool?: string
  last_call_at?: string
}

export interface Schedule {
  working: WorkItem[]
  running: QueueRow[]
  queued: QueueRow[]
  budget: { tokens_this_hour: number; tokens_per_hour: number; sessions_this_hour: number; slots: number }
  enabled: boolean
  rotation: boolean
}

export interface RepoDetail extends RepoSummary {
  remote_url: string
  /** Questions this repo's deferrals wait on, grouped with the same question elsewhere. */
  questions: Question[]
  standing: { answers: StandingAnswer[]; offers: StandingOffer[] }
  policy: string
  settings: { checks?: Record<string, Partial<CheckSettings>> }
  group: Group
  /** The pin choices: the forge's credentials. */
  credentials: { id: string; label: string; is_default: boolean; login?: string }[]
  checks: {
    kind: string
    title: string
    scopes: string[]
    agent: string
    settings: CheckSettings
    /** Keys the repository's own `.lamplighter/config.yaml` narrowed. */
    repo_applied: string[]
    /** Keys it set that would have widened the operator's setting: not used. */
    repo_ignored: { key: string; why: string }[]
  }[]
  /** The standard this repo is held to, and what its own file relaxed or was refused (§5.5). */
  standards: { settings: Standards; repo_applied: string[]; repo_ignored: { key: string; why: string }[] }
  /** `.lamplighter/config.yaml` as read at the last fetched head; null before the first fetch. */
  repo_config: RepoConfigView | null
  /** Open Activity items for this repo. */
  activity: ActivityItem[]
  /** The attention cap: open items that wait on a person, at most, before no new fix starts. */
  cap: number
  findings: Finding[]
  rounds: RoundRow[]
  proposals: ProposalRow[]
  events: EventRow[]
}

export interface RepoConfigView {
  path: string
  sha: string
  present: boolean
  checks: Record<string, Partial<CheckSettings>> | null
  error: string | null
  unknown: string[]
}

export interface Group {
  id: string
  name: string
  policy: string
  credential_id: string | null
}

export interface Credential {
  id: string
  forge_id: string
  label: string
  username: string | null
  commit_name: string | null
  commit_email: string | null
  is_default: boolean
  /** Write-only: the page learns whether a token is set and what its check found, never the token. */
  token_set: boolean
  token_set_at: string | null
  auth: CredentialAuth
}

export interface Forge {
  id: string
  kind: 'github' | 'gitea' | 'git'
  name: string
  base_url: string | null
  webhook_secret: string | null
  credentials: Credential[]
  repos: { repo: string; key: string; credential: RepoCredential | null; write: WriteAccess }[]
}

export interface CredentialAuth {
  state: 'unconfigured' | 'unknown' | 'ok' | 'failing'
  login?: string
  user_id?: number
  repos?: { repo: string; push: boolean; detail?: string }[]
  problems: string[]
  checked_at?: string
}

export interface SandboxConfig {
  enabled: boolean
  docker_url: string
  network: string
  base_image: string
  mise_image: string
  uid: number
  cpus: number
  memory_mb: number
  pids: number
  run_timeout_s: number
  command_timeout_s: number
  cache_max_gb: number
}

export interface SettingsView {
  config: {
    public_url: string
    inference: { driver: 'claude-code' | 'openai' | 'text'; url: string; tool: string; via: 'beacon' | 'direct'; model: string; workdir: string; timeout_s: number; max_tool_rounds: number }
    identity: { name: string; email: string }
    schedule: { enabled: boolean; rotation: boolean; tick_s: number; poll_min: number; debounce_min: number; quiet_min: number; repair_turns: number; slots: number; tokens_per_hour: number; deliveries_per_hour: number; open_items_per_repo: number }
    sandbox: SandboxConfig
    ci: CiConfig
    standards: Standards
    checks: Record<string, Partial<CheckSettings>>
  }
  inference_bearer: string | null
  admin_mcp_token: string | null
  forges: Forge[]
  groups: Group[]
  checks: { kind: string; title: string; revision: number; scopes: string[]; agent: string; sensitive: string; defaults: CheckSettings; settings: CheckSettings }[]
  check_errors: string[]
  schedule: Schedule
}

export interface ChatMessage {
  id: number
  role: 'user' | 'assistant' | 'tool'
  content: string
  tool: string | null
  pending: string | null
  at: string
}

export type WaitKind = 'lands' | 'capacity' | 'person' | 'date' | 'declined' | 'none'
export const WAIT_KINDS: { kind: WaitKind; label: string }[] = [
  { kind: 'lands', label: 'waits for a fix' },
  { kind: 'capacity', label: 'after the backlog' },
  { kind: 'person', label: 'a person' },
  { kind: 'date', label: 'a date' },
  { kind: 'declined', label: 'declined' },
  { kind: 'none', label: 'before 0.20' },
]

/** How steady lamps were over the window (§11.4). */
export interface LampMetrics {
  /** Green to yellow changes. */
  flips: number
  flips_per_week: number
  /** Share of the time lit, of the time lit, dim or out; null when nothing was observed. */
  time_in_green: number | null
  /** Median hours of a yellow or red spell that ended green. */
  time_to_green_hours: number | null
}

export interface CheckQuality {
  check: string
  findings: { raised: number; open: number; admitted: number; not_now: number; proposed: number; fixed: number; gone: number; dismissed: number }
  person: { dismissed: number; taken: number }
  /** Findings admission put aside in the window. */
  set_aside: number
  /** A person took many of what admission set aside: suggest leaning admit. */
  lean_warning: boolean
  /** Not now right now, by what it waits for, with median age in days (§6.6). */
  waiting: Partial<Record<WaitKind, { n: number; median_days: number }>>
  /** Deferrals whose condition is met but still held: should be zero. */
  met_not_judged: number
  proposals: {
    total: number; landed: number; in_flight: number; rejected: number; reverted: number; stale: number
    failed: { infra: number; validation: number; ci: number; author: number }
  }
  first_pass: number
  repaired: { total: number; landed: number }
  followed_up: { checked: number; touched: number }
  tokens: { review: number; fix: number; per_landed: number | null }
  lamps: LampMetrics
}

/** What spent the tokens: a round's kind, or the chat. */
export type UsageKind = 'round' | 'author' | 'confirm' | 'arbitrate' | 'chat'
export const USAGE_KINDS: readonly UsageKind[] = ['round', 'author', 'confirm', 'arbitrate', 'chat']

export interface UsageDay {
  day: string
  calls: number
  unreported: number
  in: number
  out: number
  cache_read: number
  cost_usd: number
  by_kind: Partial<Record<UsageKind, { in: number; out: number }>>
}

export interface UsageSubject {
  name: string
  calls: number
  in: number
  out: number
  cost_usd: number
}

export interface UsageSummary {
  days: UsageDay[]
  repos: UsageSubject[]
  checks: UsageSubject[]
  totals: { calls: number; unreported: number; in: number; out: number; cache_read: number; cache_write: number; cost_usd: number }
  since: string | null
}

export interface QualityReport {
  days: number
  since: string
  repo: string | null
  follow_up_days: number
  checks: CheckQuality[]
  /** The lamp metrics over every lamp in the report. */
  lamps: LampMetrics
  admission_tokens: number
  follow_ups: { proposal: string; repo: string; check: string; title: string; landed_at: string; commits: { sha: string; subject: string }[] }[]
  follow_up_errors: number
  follow_up_unchecked: number
}

export const api = {
  overview: () => request<{ repos: number; open_findings: number; not_now: number; questions: number; inbox: number; schedule: Schedule; inference: { driver: string; url: string }; check_errors: string[] }>('/api/v1/overview'),
  repos: () => request<RepoSummary[]>('/api/v1/repos'),
  repo: (key: string) => request<RepoDetail>(`/api/v1/repos/${encodeURIComponent(key)}`),
  addRepo: (b: Record<string, unknown>) => request<RepoSummary>('/api/v1/repos', { method: 'POST', json: b }),
  patchRepo: (key: string, b: Record<string, unknown>) => request(`/api/v1/repos/${encodeURIComponent(key)}`, { method: 'PATCH', json: b }),
  deleteRepo: (key: string) => request(`/api/v1/repos/${encodeURIComponent(key)}`, { method: 'DELETE' }),
  requestRound: (key: string, check: string, scope: 'full' | 'diff' = 'full') => request(`/api/v1/repos/${encodeURIComponent(key)}/rounds`, { method: 'POST', json: { check, scope } }),
  retryCheck: (key: string, check: string, note?: string, always = false) => request<{ unblocked: number; result: string }>(`/api/v1/repos/${encodeURIComponent(key)}/checks/${check}/retry`, { method: 'POST', json: { ...(note?.trim() && { note }), ...(always && { always }) } }),
  dismissBlocked: (key: string, check: string, reason: string) => request<{ dismissed: number }>(`/api/v1/repos/${encodeURIComponent(key)}/checks/${check}/dismiss-blocked`, { method: 'POST', json: { reason } }),
  requestFix: (key: string, check: string) => request<{ result: string }>(`/api/v1/repos/${encodeURIComponent(key)}/fix`, { method: 'POST', json: { check } }),
  fetchRepo: (key: string) => request(`/api/v1/repos/${encodeURIComponent(key)}/fetch`, { method: 'POST' }),
  setRepoCheck: (key: string, check: string, s: Partial<CheckSettings> | null) => request(`/api/v1/repos/${encodeURIComponent(key)}/checks/${check}`, { method: 'PUT', json: s }),
  retryFinding: (id: string, note?: string) => request<{ result: string }>(`/api/v1/findings/${id}/retry`, { method: 'POST', json: note === undefined ? {} : { note } }),
  dismiss: (id: string, reason: string) => request(`/api/v1/findings/${id}/dismiss`, { method: 'POST', json: { reason } }),
  reopen: (id: string) => request(`/api/v1/findings/${id}/reopen`, { method: 'POST' }),
  take: (id: string, reason = '') => request(`/api/v1/findings/${id}/take`, { method: 'POST', json: { reason } }),
  questions: (repo?: string) => request<Question[]>(`/api/v1/questions${repo ? `?repo=${encodeURIComponent(repo)}` : ''}`),
  answer: (id: string, answer: QuestionAnswer, scope: 'repo' | 'group' | 'fleet') =>
    request<{ taken: string[]; dismissed: string[]; policy_line?: string }>(`/api/v1/findings/${id}/answer`, { method: 'POST', json: { answer, scope } }),
  round: (id: string) => request<RoundRow>(`/api/v1/rounds/${id}`),
  proposal: (id: string) => request<ProposalRow>(`/api/v1/proposals/${id}`),
  approve: (id: string, always = false) => request(`/api/v1/proposals/${id}/approve`, { method: 'POST', json: { always } }),
  standing: () => request<{ answers: StandingAnswer[]; offers: StandingOffer[] }>('/api/v1/standing'),
  replyStanding: (key: string, reason: StandingReason, answer: 'yes' | 'no') => request<{ given: boolean; released: number }>(`/api/v1/repos/${encodeURIComponent(key)}/standing`, { method: 'POST', json: { reason, answer } }),
  withdrawStanding: (id: string) => request(`/api/v1/standing/${id}`, { method: 'DELETE' }),
  requestCi: (key: string) => request<{ finding: string; result: string }>(`/api/v1/repos/${encodeURIComponent(key)}/ci`, { method: 'POST' }),
  reject: (id: string, reason: string) => request(`/api/v1/proposals/${id}/reject`, { method: 'POST', json: { reason } }),
  merge: (id: string) => request(`/api/v1/proposals/${id}/merge`, { method: 'POST' }),
  revert: (id: string) => request(`/api/v1/proposals/${id}/revert`, { method: 'POST' }),
  activity: (state?: 'open' | 'resolved') => request<{ items: ActivityItem[]; events: EventRow[] }>(`/api/v1/activity${state ? `?state=${state}` : ''}`),
  dismissReport: (id: string, reason: string) => request(`/api/v1/proposals/${id}/dismiss`, { method: 'POST', json: { reason } }),
  resolveItem: (id: string, reason?: string) => request(`/api/v1/activity/${id}/resolve`, { method: 'POST', json: { reason } }),
  settings: () => request<SettingsView>('/api/v1/settings'),
  putInference: (b: Partial<SettingsView['config']['inference']>) => request('/api/v1/settings/inference', { method: 'PUT', json: b }),
  putBearer: (value: string | null) => request('/api/v1/settings/inference/bearer', { method: 'PUT', json: { value } }),
  testInference: () => request<{ ok: boolean; detail: string }>('/api/v1/settings/inference/test', { method: 'POST' }),
  putSchedule: (b: Partial<SettingsView['config']['schedule']>) => request('/api/v1/settings/schedule', { method: 'PUT', json: b }),
  putSandbox: (b: Partial<SandboxConfig>) => request('/api/v1/settings/sandbox', { method: 'PUT', json: b }),
  putCi: (b: Partial<CiConfig>) => request('/api/v1/settings/ci', { method: 'PUT', json: b }),
  putStandards: (b: Partial<Standards>) => request('/api/v1/settings/standards', { method: 'PUT', json: b }),
  testSandbox: () => request<{ ok: boolean; detail: string }>('/api/v1/settings/sandbox/test', { method: 'POST' }),
  putGeneral: (b: { public_url?: string; identity?: Partial<SettingsView['config']['identity']> }) => request('/api/v1/settings/general', { method: 'PUT', json: b }),
  putCheck: (check: string, s: Partial<CheckSettings>) => request(`/api/v1/settings/checks/${check}`, { method: 'PUT', json: s }),
  reloadChecks: () => request<{ checks: string[]; errors: string[] }>('/api/v1/settings/checks/reload', { method: 'POST' }),
  mcpToken: () => request<{ token: string }>('/api/v1/settings/mcp-token'),
  rotateMcpToken: () => request<{ token: string }>('/api/v1/settings/mcp-token/rotate', { method: 'POST' }),
  addForge: (b: Record<string, unknown>) => request('/api/v1/forges', { method: 'POST', json: b }),
  patchForge: (id: string, b: Record<string, unknown>) => request(`/api/v1/forges/${id}`, { method: 'PATCH', json: b }),
  deleteForge: (id: string) => request(`/api/v1/forges/${id}`, { method: 'DELETE' }),
  checkForge: (id: string) => request<Forge>(`/api/v1/forges/${id}/auth/check`, { method: 'POST' }),
  addCredential: (forge: string, b: Partial<Omit<Credential, 'id' | 'auth'>> & { label: string }) => request<Credential>(`/api/v1/forges/${forge}/credentials`, { method: 'POST', json: b }),
  patchCredential: (id: string, b: Partial<Pick<Credential, 'label' | 'username' | 'commit_name' | 'commit_email' | 'is_default'>>) => request<Credential>(`/api/v1/credentials/${id}`, { method: 'PATCH', json: b }),
  deleteCredential: (id: string) => request(`/api/v1/credentials/${id}`, { method: 'DELETE' }),
  setCredentialToken: (id: string, token: string) => request<CredentialAuth>(`/api/v1/credentials/${id}/token`, { method: 'PUT', json: { token } }),
  clearCredentialToken: (id: string) => request<CredentialAuth>(`/api/v1/credentials/${id}/token`, { method: 'DELETE' }),
  checkCredential: (id: string) => request<CredentialAuth>(`/api/v1/credentials/${id}/check`, { method: 'POST' }),
  probeForge: (id: string) => request<{ ok: boolean; detail: string }>(`/api/v1/forges/${id}/probe`, { method: 'POST' }),
  discover: (id: string, owner: string) => request<{ owner: string; name: string; defaultBranch: string; visibility: string; enrolled: boolean }[]>(`/api/v1/forges/${id}/discover?owner=${encodeURIComponent(owner)}`),
  addGroup: (b: { id: string; name: string }) => request('/api/v1/groups', { method: 'POST', json: b }),
  patchGroup: (id: string, b: { policy?: string; name?: string; credential_id?: string | null }) => request(`/api/v1/groups/${id}`, { method: 'PATCH', json: b }),
  schedule: () => request<Schedule>('/api/v1/schedule'),
  usage: (days: number, repo?: string) => request<UsageSummary>(`/api/v1/usage?days=${days}${repo ? `&repo=${encodeURIComponent(repo)}` : ''}`),
  quality: (days: number, repo?: string) => request<QualityReport>(`/api/v1/quality?days=${days}${repo ? `&repo=${encodeURIComponent(repo)}` : ''}`),
  cancelJob: (id: string) => request(`/api/v1/queue/${id}`, { method: 'DELETE' }),
  chat: () => request<{ messages: ChatMessage[] }>('/api/v1/chat'),
  sendChat: (message: string) => request<{ messages: ChatMessage[] }>('/api/v1/chat', { method: 'POST', json: { message } }),
  confirmChat: (id: number, typed: string) => request<{ messages: ChatMessage[] }>('/api/v1/chat/confirm', { method: 'POST', json: { id, typed } }),
  newChat: () => request('/api/v1/chat', { method: 'DELETE' }),
}

/** Token counts at a glance: 950, 12k, 1.3M. */
export function tokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0).replace(/\.0$/, '')}M`
}

export function ago(iso: string | null | undefined): string {
  if (!iso) return 'never'
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000)
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}
