import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ago, api, AWAITING_KINDS, type ActivityItem, type CheckSettings, type Decision, type Finding, type Lamp, type ProposalRow, type Reason, type RepoDetail, type RoundRow, type Until } from '../api'
import { Item } from './Activity'
import { WorkingBanner, useBusyMap } from '../components/Working'
import { QuestionsCard } from '../components/Questions'
import { OffersCard, StandingCard } from '../components/Standing'
import { AdmissionSelect, Badge, Button, Card, Empty, ErrorNote, LampDot, Sha, inputCls, severityTone, stateTone } from '../components/ui'

export default function Repo() {
  const key = decodeURIComponent(useParams().key!)
  const qc = useQueryClient()
  const nav = useNavigate()
  const repo = useQuery({ queryKey: ['repo', key], queryFn: () => api.repo(key), refetchInterval: 5000 })
  const refresh = () => void qc.invalidateQueries({ queryKey: ['repo', key] })
  const fetchNow = useMutation({ mutationFn: () => api.fetchRepo(key), onSuccess: refresh })
  const runAll = useMutation({ mutationFn: () => api.requestRound(key, 'all'), onSuccess: refresh })
  const del = useMutation({ mutationFn: () => api.deleteRepo(key), onSuccess: () => nav('/repos') })
  const r = repo.data
  if (repo.error) return <ErrorNote error={repo.error} />
  if (!r) return <p className="text-sm text-stone-500">Loading…</p>
  return (
    <div className="space-y-4 max-w-6xl">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link to="/repos" className="text-xs text-stone-500 hover:underline">← Repositories</Link>
          <h1 className="text-xl font-semibold">{r.owner ? `${r.owner}/` : ''}{r.name}</h1>
          <div className="mt-1 flex flex-wrap gap-1.5 text-xs items-center">
            <Badge>{r.forge_id}</Badge>
            <Badge tone={r.visibility === 'public' ? 'blue' : 'stone'}>{r.visibility}</Badge>
            <Badge tone="violet">group {r.group.name}</Badge>
            <CredentialPin r={r} refresh={refresh} />
            <span className="text-stone-500">line <code>{r.line}</code> at <Sha sha={r.last_head} /> · fetched {ago(r.last_fetch_at)}</span>
          </div>
          {r.fetch_error && <p className="mt-1 text-xs text-red-600">Fetch failed: {r.fetch_error}</p>}
        </div>
        <div className="flex gap-2">
          <Button onClick={() => fetchNow.mutate()} disabled={fetchNow.isPending}>{fetchNow.isPending ? 'Fetching…' : 'Fetch now'}</Button>
          <Button variant="primary" onClick={() => runAll.mutate()} disabled={runAll.isPending}>Run every check</Button>
        </div>
      </div>
      <ErrorNote error={fetchNow.error || runAll.error} />
      <WorkingBanner repo={r.key} />
      {!r.write.ok && (
        <div role="alert" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-200">
          <strong>Fixing is blocked on this repository.</strong> {r.write.why} Lamplighter keeps running rounds and
          writing reports, but drafts, validates and delivers no fix here until it has write access, so nothing is
          authored only to fail at the push. Pick another credential above, or see <Link className="underline" to="/settings">Settings → Forges</Link>.
        </div>
      )}
      <NeedsYouCard items={r.activity} cap={r.cap} />
      <OffersCard offers={r.standing.offers} refresh={refresh} />
      <StandingCard answers={r.standing.answers} refresh={refresh} />
      <QuestionsCard questions={r.questions} repo={r.key} group={r.group} refresh={refresh} />
      <ChecksCard r={r} refresh={refresh} />
      <FindingsCard findings={r.findings} refresh={refresh} />
      <div className="grid gap-4 lg:grid-cols-2">
        <ProposalsCard proposals={r.proposals} />
        <RoundsCard rounds={r.rounds} />
      </div>
      <PolicyCard r={r} refresh={refresh} />
      <Card title="Log">
        <ul className="text-xs space-y-1 font-mono">
          {r.events.map((e) => (
            <li key={e.id} className={e.level === 'error' ? 'text-red-600' : e.level === 'warn' ? 'text-amber-700 dark:text-amber-400' : 'text-stone-600 dark:text-stone-400'}>
              {e.at.slice(5, 19).replace('T', ' ')} {e.code} — {e.message}
            </li>
          ))}
        </ul>
      </Card>
      <div className="flex justify-end">
        <Button variant="danger" onClick={() => { if (prompt(`Type ${r.key} to stop monitoring it (findings and history are deleted).`) === r.key) del.mutate() }}>Remove repository</Button>
      </div>
    </div>
  )
}

function ChecksCard({ r, refresh }: { r: RepoDetail; refresh: () => void }) {
  const [msg, setMsg] = useState<string>()
  const round = useMutation({ mutationFn: (a: { check: string; scope: 'full' | 'diff' }) => api.requestRound(r.key, a.check, a.scope), onSuccess: () => { setMsg('Queued.'); refresh() } })
  const fix = useMutation({ mutationFn: (check: string) => api.requestFix(r.key, check), onSuccess: (d) => { setMsg(`Fix: ${d.result}`); refresh() } })
  const set = useMutation({ mutationFn: (a: { check: string; s: Partial<CheckSettings> | null }) => api.setRepoCheck(r.key, a.check, a.s), onSuccess: refresh })
  const own = r.settings.checks ?? {}
  const patch = (check: string, p: Partial<CheckSettings>) => set.mutate({ check, s: { ...(own[check] ?? {}), ...p } })
  const busy = useBusyMap()
  return (
    <Card title="Checks" actions={msg && <span className="text-xs text-stone-500">{msg}</span>}>
      <div className="overflow-x-auto -m-4">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-stone-500 border-b border-stone-200 dark:border-stone-800">
              <th className="px-4 py-2 font-medium">Check</th>
              <th className="px-2 py-2 font-medium">Enabled</th>
              <th className="px-2 py-2 font-medium">Delivery</th>
              <th className="px-2 py-2 font-medium" title="Start fixing by itself after a round">Armed</th>
              <th className="px-2 py-2 font-medium" title="Validation passing is the approval">Auto-submit</th>
              <th className="px-2 py-2 font-medium" title="Which findings become work: always (by rule), the arbiter (with its lean), or manual (only when you take one)">Admission</th>
              <th className="px-2 py-2 font-medium">Last round</th>
              <th className="px-4 py-2 font-medium text-right">Run</th>
            </tr>
          </thead>
          <tbody>
            {r.checks.map((c) => (
              <CheckRow
                key={c.kind} r={r} c={c} overridden={!!own[c.kind]} busy={busy.get(r.key)?.get(c.kind)} refresh={refresh}
                patch={(p) => patch(c.kind, p)} reset={() => set.mutate({ check: c.kind, s: null })}
                runRound={() => round.mutate({ check: c.kind, scope: 'full' })} fix={() => fix.mutate(c.kind)}
              />
            ))}
          </tbody>
        </table>
      </div>
      <RepoConfigNote c={r.repo_config} />
      <ErrorNote error={round.error || fix.error || set.error} />
    </Card>
  )
}

/** One check's row: its lamp and why, what narrows it, its switches, and the round and fix it can start. */
function CheckRow({ r, c, overridden, busy, patch, reset, runRound, fix, refresh }: {
  r: RepoDetail
  c: RepoDetail['checks'][number]
  overridden: boolean
  busy?: string
  patch: (p: Partial<CheckSettings>) => void
  reset: () => void
  runRound: () => void
  fix: () => void
  refresh: () => void
}) {
  const blocked = !r.write.ok
  const blockedTitle = blocked ? 'blocked: no write access' : undefined
  const lamp = r.lamps[c.kind]
  return (
    <tr className="border-b last:border-0 border-stone-100 dark:border-stone-800/70">
      <td className="px-4 py-2">
        <div className="flex items-center gap-2"><LampDot state={lamp?.lamp ?? 'unlit'} count={lamp?.open} later={lamp?.later} judging={lamp?.judging} busy={busy} /> <Link className="font-medium hover:underline" to={`/repos/${encodeURIComponent(r.key)}/checks/${c.kind}`}>{c.title}</Link></div>
        {lamp?.reason && lamp.lamp !== 'lit' && <div className="ml-5 mt-0.5"><ReasonLine repo={r.key} check={c.kind} lamp={lamp} refresh={refresh} compact /></div>}
        <div className="text-[11px] text-stone-500 ml-5">{c.kind} · {c.agent === 'none' ? 'detector' : 'LLM review'}{overridden && <> · <button className="underline" onClick={reset}>reset to group/global</button></>}</div>
        {c.repo_applied.length > 0 && <div className="text-[11px] text-sky-700 dark:text-sky-400 ml-5" title="The repository's .lamplighter/config.yaml narrows these; it wins over the settings here">narrowed by .lamplighter: {c.repo_applied.join(', ')}</div>}
        {c.repo_ignored.length > 0 && <div className="text-[11px] text-amber-700 dark:text-amber-400 ml-5">ignored from .lamplighter: {c.repo_ignored.map((i) => `${i.key} (${i.why})`).join('; ')}</div>}
      </td>
      <td className="px-2 py-2"><input type="checkbox" checked={c.settings.enabled} onChange={(e) => patch({ enabled: e.target.checked })} /></td>
      <td className="px-2 py-2">
        <select className={`${inputCls} !w-auto !py-1`} value={c.settings.delivery} onChange={(e) => patch({ delivery: e.target.value as CheckSettings['delivery'] })}>
            {['report', 'branch', 'pr', 'push'].map((d) => <option key={d} value={d} disabled={blocked && d !== 'report'}>{d}{blocked && d !== 'report' ? ' (no write access)' : ''}</option>)}
        </select>
      </td>
      <td className="px-2 py-2"><input type="checkbox" disabled={blocked} title={blockedTitle} checked={c.settings.armed} onChange={(e) => patch({ armed: e.target.checked })} /></td>
      <td className="px-2 py-2"><input type="checkbox" disabled={blocked} title={blockedTitle} checked={c.settings.auto_submit} onChange={(e) => patch({ auto_submit: e.target.checked })} /></td>
      <td className="px-2 py-2"><AdmissionSelect value={c.settings} onChange={patch} /></td>
      <td className="px-2 py-2 text-xs text-stone-500">{lamp?.status ? <Badge tone={stateTone(lamp.status)}>{lamp.status}</Badge> : null} {ago(lamp?.last)}</td>
      <td className="px-4 py-2 text-right whitespace-nowrap">
        <Button className="!px-2 !py-1 text-xs" onClick={runRound}>Round</Button>{' '}
        {c.settings.delivery !== 'report' && <Button className="!px-2 !py-1 text-xs" onClick={fix} disabled={blocked || !lamp?.open} title={blockedTitle}>Fix</Button>}
      </td>
    </tr>
  )
}

/** What the repository's own `.lamplighter/` folder says, under the checks it narrows. */
function RepoConfigNote({ c }: { c: RepoDetail['repo_config'] }) {
  if (!c || !c.present) {
    return <p className="mt-3 -mb-1 text-[11px] text-stone-500">No <code>.lamplighter/config.yaml</code> in this repository. One can turn checks off and make delivery more careful for this repo, never less; <code>.lamplighter/checks/&lt;check&gt;.md</code> adds the repository's own guidance to a check.</p>
  }
  return (
    <div className="mt-3 -mb-1 text-[11px] text-stone-500">
      <code>{c.path}</code> read at <Sha sha={c.sha} />
      {c.error ? <span className="text-red-600"> — unusable: {c.error}</span> : <> — it can only narrow what the settings above allow.</>}
      {c.unknown.length > 0 && <span className="text-amber-700 dark:text-amber-400"> Unknown keys, not used: {c.unknown.join(', ')}.</span>}
    </div>
  )
}

/** Open Activity items for this repo: what waits on a person first, then records and reports. */
export function NeedsYouCard({ items, cap, title = 'Needs you' }: { items: ActivityItem[]; cap?: number; title?: string }) {
  const waiting = items.filter((i) => AWAITING_KINDS.includes(i.kind))
  const rest = items.filter((i) => !AWAITING_KINDS.includes(i.kind))
  const [showRest, setShowRest] = useState(false)
  if (!items.length) return null
  return (
    <div id="needs-you">
      <Card
        title={`${title} (${waiting.length})`}
        actions={cap !== undefined && <span className={`text-xs ${waiting.length >= cap ? 'text-red-600 font-medium' : 'text-stone-500'}`}>{waiting.length >= cap ? `attention cap reached (${cap}): no new fix starts until some are handled` : `attention cap ${waiting.length}/${cap}`}</span>}
      >
        {waiting.length === 0 ? <Empty>Nothing waits on you here.</Empty> : <ul className="divide-y divide-stone-100 dark:divide-stone-800 -my-1.5">{waiting.map((i) => <Item key={i.id} item={i} />)}</ul>}
        {rest.length > 0 && (
          <div className="mt-3 border-t border-stone-100 dark:border-stone-800 pt-2">
            <button className="text-xs text-stone-500 underline" onClick={() => setShowRest(!showRest)}>
              {showRest ? 'Hide' : 'Show'} {rest.length} record(s) and report(s) — they do not hold fixes back
            </button>
            {showRest && <ul className="divide-y divide-stone-100 dark:divide-stone-800">{rest.map((i) => <Item key={i.id} item={i} />)}</ul>}
          </div>
        )}
      </Card>
    </div>
  )
}

const REASON_TONE: Record<string, string> = {
  cap: 'text-red-700 dark:text-red-400', blocked: 'text-red-700 dark:text-red-400', 'round-failed': 'text-red-700 dark:text-red-400', 'no-write': 'text-red-700 dark:text-red-400',
  'awaiting-you': 'text-amber-700 dark:text-amber-400', held: 'text-amber-700 dark:text-amber-400', 'not-armed': 'text-amber-700 dark:text-amber-400',
}

/** "Why is this lamp not green", with the one action that moves it. */
export function ReasonLine({ repo, check, lamp, refresh, compact }: { repo: string; check: string; lamp: Lamp; refresh: () => void; compact?: boolean }) {
  const r = lamp.reason as Reason
  const retry = useMutation({ mutationFn: () => api.retryCheck(repo, check), onSuccess: refresh })
  const fix = useMutation({ mutationFn: () => api.requestFix(repo, check), onSuccess: refresh })
  const round = useMutation({ mutationFn: () => api.requestRound(repo, check, 'full'), onSuccess: refresh })
  const btn = 'ml-1.5 underline font-medium'
  const action = (() => {
    switch (r.action) {
      case 'review-items': return <a className={btn} href="#needs-you">review them</a>
      case 'retry': return <button className={btn} onClick={() => retry.mutate()} disabled={retry.isPending}>retry now</button>
      case 'fix': return <button className={btn} onClick={() => fix.mutate()} disabled={fix.isPending}>fix now</button>
      case 'open-proposal': return r.proposal ? <Link className={btn} to={`/proposals/${r.proposal}`}>open it</Link> : null
      case 'run-round': return <button className={btn} onClick={() => round.mutate()} disabled={round.isPending}>run a round</button>
      case 'settings': return <Link className={btn} to="/settings">settings</Link>
      default: return null
    }
  })()
  const blockedNote = r.blocked > 0 && r.code !== 'blocked' && !compact ? (
    <> · {r.blocked} blocked <button className={btn} onClick={() => retry.mutate()} disabled={retry.isPending}>retry them</button></>
  ) : null
  return (
    <div className={`text-[11px] ${REASON_TONE[r.code] ?? 'text-stone-500'}`}>
      <span className="font-medium">Why not green:</span> {r.text}{action}{blockedNote}
      {!compact && r.blocked > 0 && r.blocked_why && <div className="text-stone-500 mt-0.5">Last failed fix{r.blocked_since ? ` (${ago(r.blocked_since)})` : ''}: {r.blocked_why}</div>}
      {retry.data && <span className="text-stone-500"> · {retry.data.unblocked} unblocked: {retry.data.result}</span>}
      {fix.data && <span className="text-stone-500"> · {fix.data.result}</span>}
      <ErrorNote error={retry.error || fix.error || round.error} />
    </div>
  )
}

export function ProposalsCard({ proposals }: { proposals: ProposalRow[] }) {
  return (
    <Card title="Proposals">
      {proposals.length === 0 ? <Empty>No proposals yet.</Empty> : (
        <ul className="divide-y divide-stone-100 dark:divide-stone-800 text-sm">
          {proposals.map((p) => (
            <li key={p.id} className="py-2">
              <Link to={`/proposals/${p.id}`} className="hover:underline font-medium">{(p.summary ?? p.check_kind).split('\n')[0]}</Link>
              <div className="flex gap-1.5 mt-0.5 text-xs items-center">
                <Badge tone={stateTone(p.state)}>{p.state}</Badge><Badge>{p.check_kind}</Badge><Badge>{p.delivery}</Badge>
                <span className="text-stone-500">{ago(p.updated_at)}</span>
              </div>
              {p.error && <p className="text-xs text-stone-500 mt-0.5 line-clamp-2">{p.error}</p>}
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

export function RoundsCard({ rounds }: { rounds: RoundRow[] }) {
  return (
    <Card title="Rounds">
      {rounds.length === 0 ? <Empty>No rounds yet.</Empty> : (
        <ul className="divide-y divide-stone-100 dark:divide-stone-800 text-sm">
          {rounds.map((x) => (
            <li key={x.id} className="py-1.5 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <Link to={`/rounds/${x.id}`} className="hover:underline">{x.kind === 'arbitrate' ? 'admission' : x.check_kind} <span className="text-stone-500">{x.kind === 'round' ? x.scope : x.kind === 'author' ? 'fix' : x.kind === 'arbitrate' ? 'arbiter' : 'validation'}</span></Link>
                <div className="text-xs text-stone-500 truncate">{x.error ?? x.summary ?? ''}</div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0"><Badge tone={stateTone(x.status)}>{x.status}</Badge><span className="text-xs text-stone-500">{ago(x.started_at)}</span></div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}

const ACTIVE = ['open', 'admitted', 'proposed']
const NOT_NOW = ['deferred', 'declined']
const STATE_LABEL: Record<string, string> = { open: 'not judged yet', deferred: 'not now' }
const DECIDED: Record<Decision['decision'], string> = { admit: 'Admitted', defer: 'Not now', decline: 'Declined', dismiss: 'Dismissed', take: 'Taken', reopen: 'Reopened' }
const BY: Record<Decision['by'], string> = { rule: 'by rule', arbiter: 'by the arbiter', user: 'by', mcp: 'over MCP by' }

/** What a deferral waits for, in a few words (§6.6). */
function untilLabel(d?: Decision): string | undefined {
  if (!d?.until || d.decision !== 'defer') return undefined
  let u: Until
  try {
    u = JSON.parse(d.until) as Until
  } catch {
    return undefined
  }
  if (u.lands?.length) return `waits for ${u.lands.join(', ')}`
  if (u.capacity) return 'after the backlog clears'
  if (u.person) return u.person.question ? 'your call' : 'waits for a person'
  return u.date ? `until ${u.date}` : undefined
}

/** Who decided what, and on which precedents: the reason a finding is (or is not) work. */
function DecisionNote({ d }: { d: Decision }) {
  const cited = (() => {
    try {
      return JSON.parse(d.precedents) as string[]
    } catch {
      return []
    }
  })()
  const who = d.by === 'user' || d.by === 'mcp' ? `${BY[d.by]} ${d.actor}` : BY[d.by]
  return (
    <p className="text-xs text-violet-700 dark:text-violet-300">
      {DECIDED[d.decision]} {who} {ago(d.at)}: “{d.rationale}”
      {cited.length ? <span className="text-stone-500"> · relied on {cited.join(', ')}</span> : null}
    </p>
  )
}

export function FindingsCard({ findings, refresh, title }: { findings: Finding[]; refresh: () => void; title?: string }) {
  const [show, setShow] = useState<'active' | 'later' | 'all'>('active')
  const [open, setOpen] = useState<string>()
  const dismiss = useMutation({ mutationFn: (a: { id: string; reason: string }) => api.dismiss(a.id, a.reason), onSuccess: refresh })
  const reopen = useMutation({ mutationFn: (id: string) => api.reopen(id), onSuccess: refresh })
  const take = useMutation({ mutationFn: (id: string) => api.take(id), onSuccess: refresh })
  const retry = useMutation({ mutationFn: (a: { id: string; note?: string }) => api.retryFinding(a.id, a.note), onSuccess: refresh })
  const retryAll = useMutation({
    mutationFn: async (fs: Finding[]) => {
      const pairs = [...new Set(fs.map((f) => `${f.repo_key}\u0000${f.check_kind}`))].map((k) => k.split('\u0000') as [string, string])
      for (const [repo, check] of pairs) await api.retryCheck(repo, check)
    },
    onSuccess: refresh,
  })
  const active = findings.filter((f) => ACTIVE.includes(f.state))
  const blockedList = findings.filter((f) => f.blocked)
  const later = findings.filter((f) => NOT_NOW.includes(f.state))
  const list = show === 'active' ? active : show === 'later' ? later : findings
  return (
    <Card
      title={`${title ?? 'Findings'} (${active.length} active${later.length ? ` · ${later.length} not now` : ''})`}
      actions={
        <div className="flex items-center gap-2">
        {blockedList.length > 0 && (
          <Button className="!py-1 text-xs" onClick={() => retryAll.mutate(blockedList)} disabled={retryAll.isPending} title="Make every finding a failed fix blocked eligible again; the next attempt is told why the last one failed.">
            {retryAll.isPending ? 'Retrying…' : `${blockedList.length} blocked · retry all`}
          </Button>
        )}
        <select className={`${inputCls} !w-auto !py-1 text-xs`} value={show} onChange={(e) => setShow(e.target.value as 'active' | 'later' | 'all')}>
          <option value="active">active: admitted, in a proposal, not judged yet</option>
          <option value="later">not now: deferred and declined</option>
          <option value="all">all, including dismissed, fixed, gone</option>
        </select>
        </div>
      }
    >
      {list.length === 0 ? <Empty>{show === 'later' ? 'Nothing put aside.' : 'Nothing here — the lamps are lit.'}</Empty> : (
        <ul className="divide-y divide-stone-100 dark:divide-stone-800">
          {list.map((f) => (
            <li key={f.id} className="py-2">
              <button className="w-full text-left" onClick={() => setOpen(open === f.id ? undefined : f.id)}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone={severityTone(f.severity)}>{f.severity}</Badge>
                  <Badge>{f.check_kind}</Badge>
                  <span className="text-sm font-medium">{f.title}</span>
                  <Badge tone={stateTone(f.state)}>{STATE_LABEL[f.state] ?? f.state}</Badge>
                  {f.blocked && <span title="A fix for it failed. It is not proposed again until its code changes, or until you retry the check."><Badge tone="red">blocked after a failed fix</Badge></span>}
                  {f.sensitive ? <Badge tone="red">sensitive</Badge> : null}
                  {untilLabel(f.decision) && <Badge tone="violet">{untilLabel(f.decision)}</Badge>}
                  {f.duplicate_of && <span title="Declined as the same problem: it is fixed, gone or dismissed with that finding."><Badge>duplicate of {f.duplicate_of}</Badge></span>}
                  {f.source === 'lead' && f.source_ref && <span title="Raised by a probe round the arbiter's lead started, while it judged that finding."><Badge>from a lead on {f.source_ref}</Badge></span>}
                </div>
                <div className="text-xs text-stone-500 mt-0.5"><code>{f.anchor}</code> · {f.category} · {ago(f.updated_at)}</div>
                {NOT_NOW.includes(f.state) && f.decision && open !== f.id && <div className="text-xs text-stone-500 mt-0.5 line-clamp-1">“{f.decision.rationale}”</div>}
              </button>
              {open === f.id && (
                <div className="mt-2 rounded-lg bg-stone-50 dark:bg-stone-950 p-3 space-y-2">
                  <pre className="whitespace-pre-wrap text-xs font-sans">{f.body || '(no detail)'}</pre>
                  {f.decision && <DecisionNote d={f.decision} />}
                  {f.last_attempt && <AttemptNote a={f.last_attempt} blocked={!!f.blocked} />}
                  {f.guidance && <p className="text-xs text-sky-800 dark:text-sky-300">Your note for the next attempt: “{f.guidance}”</p>}
                  {f.state === 'admitted' && !f.proposal_id && (f.blocked || f.last_attempt) && (
                    <RetryControls guidance={f.guidance ?? ''} busy={retry.isPending} onRetry={(note) => retry.mutate({ id: f.id, note })} />
                  )}
                  <div className="flex gap-2">
                    {['open', 'deferred', 'declined', 'dismissed'].includes(f.state) && <Button variant="primary" onClick={() => take.mutate(f.id)}>Take it</Button>}
                    {['open', 'admitted', 'deferred', 'declined'].includes(f.state) && <DismissButton onDismiss={(reason) => dismiss.mutate({ id: f.id, reason })} />}
                    {(f.state === 'dismissed' || f.state === 'gone' || f.state === 'fixed') && <Button onClick={() => reopen.mutate(f.id)}>Reopen</Button>}
                    {f.proposal_id && <Link className="text-sm underline self-center" to={`/proposals/${f.proposal_id}`}>proposal</Link>}
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <ErrorNote error={dismiss.error || reopen.error || take.error || retry.error || retryAll.error} />
    </Card>
  )
}

/** Why the last fix for a finding did not land, with the proposal to look at. */
function AttemptNote({ a, blocked }: { a: NonNullable<Finding['last_attempt']>; blocked: boolean }) {
  return (
    <div className="rounded-md bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-900 dark:text-red-200 space-y-1">
      <div>
        The last fix was <b>{a.state}</b> {ago(a.at)}{' '}
        (<Link className="underline" to={`/proposals/${a.proposal}`}>see the proposal</Link>).
        {blocked ? ' It is not retried until this code changes, unless you retry it.' : ''}
      </div>
      {a.error && <div className="whitespace-pre-wrap">{a.error.slice(0, 800)}</div>}
    </div>
  )
}

/**
 * Retry a finding now. The next author is told why the last attempt failed; a note, when given,
 * tells it what to do differently ("the Dockerfile comment is right, leave it").
 */
function RetryControls({ guidance, busy, onRetry }: { guidance: string; busy: boolean; onRetry: (note?: string) => void }) {
  const [editing, setEditing] = useState(false)
  const [note, setNote] = useState(guidance)
  if (!editing) {
    return (
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" onClick={() => onRetry()} disabled={busy}>Retry</Button>
        <Button onClick={() => setEditing(true)} disabled={busy}>Retry with a note…</Button>
      </div>
    )
  }
  return (
    <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); onRetry(note); setEditing(false) }}>
      <textarea autoFocus className={`${inputCls} min-h-20 text-xs`} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What the next attempt should do differently. It reads this beside the finding and why the last fix failed." />
      <div className="flex gap-2">
        <Button type="submit" variant="primary" disabled={busy}>Retry with this note</Button>
        <Button type="button" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
      </div>
    </form>
  )
}

export function DismissButton({ onDismiss }: { onDismiss: (reason: string) => void }) {
  const [editing, setEditing] = useState(false)
  const [reason, setReason] = useState('')
  if (!editing) return <Button onClick={() => setEditing(true)}>Dismiss…</Button>
  return (
    <form className="flex gap-2 flex-1" onSubmit={(e) => { e.preventDefault(); if (reason.trim().length >= 3) { onDismiss(reason); setEditing(false) } }}>
      <input autoFocus className={inputCls} placeholder="Why won’t this be fixed? (kept until the code changes)" value={reason} onChange={(e) => setReason(e.target.value)} />
      <Button type="submit" variant="primary" disabled={reason.trim().length < 3}>Dismiss</Button>
      <Button type="button" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
    </form>
  )
}

function PolicyCard({ r, refresh }: { r: RepoDetail; refresh: () => void }) {
  const [policy, setPolicy] = useState(r.policy)
  useEffect(() => { setPolicy(r.policy) }, [r.policy])
  const save = useMutation({ mutationFn: () => api.patchRepo(r.key, { policy }), onSuccess: refresh })
  return (
    <Card title="Policy" actions={<Button disabled={policy === r.policy || save.isPending} onClick={() => save.mutate()}>Save</Button>}>
      <p className="text-xs text-stone-500 mb-2">Prose rules for this repository, given to every check after the group policy. A <code>LAMPLIGHTER.md</code> or <code>CLAUDE.md</code> in the repo is read too.</p>
      <textarea className={`${inputCls} min-h-24 font-mono text-xs`} value={policy} onChange={(e) => setPolicy(e.target.value)} placeholder="e.g. src/legacy is frozen — never propose changes there." />
      {r.group.policy && <p className="text-xs text-stone-500 mt-2">Group “{r.group.name}”: {r.group.policy}</p>}
      <StandardsNote s={r.standards} />
      <ErrorNote error={save.error} />
    </Card>
  )
}

/** The standard this repository is held to (§5.5), read-only: set in Settings or with set_standards. */
function StandardsNote({ s }: { s: RepoDetail['standards'] }) {
  const v = s.settings
  return (
    <div className="text-xs text-stone-500 mt-3">
      <div>
        Standard: complexity ≤ {v.complexity_max} · duplication from {v.duplication_min_tokens} tokens · {v.majors_required ? `majors behind ≤ ${v.major_lag}` : 'majors not followed'} · runtimes moved {v.runtime_eol_days} days before end of life · CI {v.ci_required ? 'required' : 'not required'} · tests {v.tests_required ? 'required' : 'not required'} · pins {v.pins_required ? 'required' : 'not required'}
      </div>
      {s.repo_applied.length > 0 && <div>relaxed by .lamplighter: {s.repo_applied.join(', ')}</div>}
      {s.repo_ignored.length > 0 && <div className="text-amber-700 dark:text-amber-400">ignored from .lamplighter: {s.repo_ignored.map((i) => `${i.key} (${i.why})`).join('; ')}</div>}
    </div>
  )
}

const VIA = { repo: 'pinned', group: `pinned on the group`, auto: 'auto: the one that may push', default: 'forge default' } as const

/** Which account Lamplighter speaks as here: auto by default, or pinned (Settings-only, like tokens). */
function CredentialPin({ r, refresh }: { r: RepoDetail; refresh: () => void }) {
  const pin = useMutation({ mutationFn: (credential_id: string | null) => api.patchRepo(r.key, { credential_id }), onSuccess: refresh })
  if (!r.credentials.length) return null
  const autoLabel = r.credential && !r.credential_id ? `${r.credential.label} (${VIA[r.credential.via]})` : 'auto'
  return (
    <label className="flex items-center gap-1 text-stone-500" title={r.credential ? `${r.credential.label}${r.credential.login ? ` — ${r.credential.login}` : ''} · ${VIA[r.credential.via]}` : undefined}>
      as
      <select className={`${inputCls} !w-auto !py-0.5 text-xs`} value={r.credential_id ?? ''} disabled={pin.isPending} onChange={(e) => pin.mutate(e.target.value || null)}>
        <option value="">{autoLabel}</option>
        {r.credentials.map((c) => <option key={c.id} value={c.id}>pin: {c.label}{c.login ? ` (${c.login})` : ''}</option>)}
      </select>
      {pin.error && <span className="text-red-600">{(pin.error as Error).message}</span>}
    </label>
  )
}
