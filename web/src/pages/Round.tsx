import { useQuery } from '@tanstack/react-query'
import { Link, useParams } from 'react-router-dom'
import { ago, api, type RoundRow } from '../api'
import { Badge, Card, ErrorNote, Markdown, Sha, stateTone } from '../components/ui'
import { PulseDot, useSchedule } from '../components/Working'

/** Live progress of a running round: its phase and the model's tool calls so far. */
function Running({ id }: { id: string }) {
  const w = useSchedule().data?.working.find((x) => x.round_id === id)
  return (
    <Card>
      <div className="flex items-center gap-2 text-sm">
        <PulseDot on />
        <span className="font-medium">{w ? w.phase : 'running'}</span>
        {w?.calls !== undefined && <span className="text-stone-500">· {w.calls} tool call{w.calls === 1 ? '' : 's'}{w.last_tool ? `, last ${w.last_tool} ${ago(w.last_call_at)}` : ''}</span>}
      </div>
      <p className="mt-1 text-xs text-stone-500">This page refreshes on its own.</p>
    </Card>
  )
}

type Usage = { tokens_in?: number; tokens_out?: number; wall_ms?: number; cost_usd?: number }

/** What the round was: the arbiter's session, or the check and the kind of session. */
function roundTitle(r: RoundRow): string {
  if (r.kind === 'arbitrate') return 'admission · arbiter session'
  if (r.kind === 'round') return `${r.check_kind} · ${r.scope} round`
  return `${r.check_kind} · ${r.kind === 'author' ? 'fixing session' : 'validation session'}`
}

/** Wall time, then the tokens and the cost when there were any. */
function usageLine(u: Usage): string {
  const used = u.tokens_out ? ` · ${u.tokens_in ?? 0}→${u.tokens_out} tokens` : ''
  const cost = u.cost_usd ? ` · $${u.cost_usd.toFixed(3)}` : ''
  return `${Math.round((u.wall_ms ?? 0) / 1000)}s${used}${cost}`
}

export default function Round() {
  const id = useParams().id!
  const q = useQuery({ queryKey: ['round', id], queryFn: () => api.round(id), refetchInterval: (d) => (d.state.data?.status === 'running' ? 4000 : false) })
  const r = q.data
  if (q.error) return <ErrorNote error={q.error} />
  if (!r) return <p className="text-sm text-stone-500">Loading…</p>
  const usage = r.usage_json ? (JSON.parse(r.usage_json) as Usage) : undefined
  return (
    <div className="space-y-4 max-w-4xl">
      <div>
        <Link to={`/repos/${encodeURIComponent(r.repo_key!)}`} className="text-xs text-stone-500 hover:underline">← {r.repo_key}</Link>
        <h1 className="text-xl font-semibold">{roundTitle(r)}</h1>
        <div className="mt-1 flex flex-wrap gap-2 items-center text-xs text-stone-500">
          <Badge tone={stateTone(r.status)}>{r.status}</Badge>
          <span>{r.trigger}</span>
          <span>{r.base_sha ? <><Sha sha={r.base_sha} />..</> : null}<Sha sha={r.head_sha} /></span>
          <span>started {ago(r.started_at)}</span>
          {usage && <span>{usageLine(usage)}</span>}
          {r.proposal_id && <Link className="underline" to={`/proposals/${r.proposal_id}`}>proposal {r.proposal_id}</Link>}
        </div>
      </div>
      {r.error && <Card title="Why it did not complete"><p className="text-sm text-red-700 dark:text-red-300 whitespace-pre-wrap">{r.error}</p></Card>}
      {r.status === 'running' && <Running id={r.id} />}
      {r.report && <Card title="Report"><Markdown text={r.report} /></Card>}
    </div>
  )
}
