import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useParams } from 'react-router-dom'
import { ago, api, type CheckSettings, type Lamp, type RepoDetail } from '../api'
import { Badge, Button, Card, ErrorNote, LampDot } from '../components/ui'
import { WorkingBanner } from '../components/Working'
import { FindingsCard, NeedsYouCard, ProposalsCard, ReasonLine, RoundsCard } from './Repo'

/**
 * One check on one repo: why its lamp is what it is, what waits on a person for it, its findings,
 * proposals and rounds. A filter on the repo's data, not a second inbox: resolving an item here
 * resolves it in Activity.
 */
export default function Check() {
  const params = useParams()
  const key = decodeURIComponent(params.key!)
  const kind = params.check!
  const qc = useQueryClient()
  const repo = useQuery({ queryKey: ['repo', key], queryFn: () => api.repo(key), refetchInterval: 5000 })
  const refresh = () => void qc.invalidateQueries({ queryKey: ['repo', key] })
  const round = useMutation({ mutationFn: (scope: 'full' | 'diff') => api.requestRound(key, kind, scope), onSuccess: refresh })
  const r = repo.data
  if (repo.error) return <ErrorNote error={repo.error} />
  if (!r) return <p className="text-sm text-stone-500">Loading…</p>
  const c = r.checks.find((x) => x.kind === kind)
  if (!c) return <ErrorNote error={new Error(`no check ${kind} on ${key}`)} />
  const lamp = r.lamps[kind]
  const items = r.activity.filter((i) => i.check_kind === kind)
  return (
    <div className="space-y-4 max-w-6xl">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link to={`/repos/${encodeURIComponent(key)}`} className="text-xs text-stone-500 hover:underline">← {key}</Link>
          <h1 className="text-xl font-semibold flex items-center gap-2"><LampDot state={lamp?.lamp ?? 'unlit'} count={lamp?.open} later={lamp?.later} judging={lamp?.judging} /> {c.title}</h1>
          <SettingsBadges c={c} s={c.settings} last={lamp?.last} />
          {c.repo_applied.length > 0 && <p className="mt-1 text-[11px] text-sky-700 dark:text-sky-400">Narrowed by the repository’s .lamplighter/config.yaml: {c.repo_applied.join(', ')}</p>}
        </div>
        <div className="flex gap-2">
          <Button onClick={() => round.mutate('full')} disabled={round.isPending}>Full round</Button>
        </div>
      </div>
      <ErrorNote error={round.error} />
      <WorkingBanner repo={key} check={kind} />
      {lamp?.reason && (
        <Card>
          {lamp.lamp === 'lit'
            ? <p className="text-sm text-green-700 dark:text-green-400">Lit: nothing admitted is left{lamp.later ? ` (${lamp.later} put aside as not now)` : ''}.</p>
            : <div className="text-sm [&_div]:text-sm"><ReasonLine repo={key} check={kind} lamp={lamp} refresh={refresh} /></div>}
        </Card>
      )}
      <NeedsYouCard items={items} cap={r.cap} title={`Needs you for ${c.title}`} />
      <FindingsCard title={`${c.title} findings`} findings={r.findings.filter((f) => f.check_kind === kind)} refresh={refresh} />
      <div className="grid gap-4 lg:grid-cols-2">
        <ProposalsCard proposals={r.proposals.filter((p) => p.check_kind === kind)} />
        <RoundsCard rounds={r.rounds.filter((x) => x.check_kind === kind)} />
      </div>
      {items.length === 0 && r.activity.length > 0 && (
        <p className="text-xs text-stone-500">
          Nothing in Activity is about this check, but the repository has {r.activity.length} open item(s): the attention cap counts them all.{' '}
          <Link className="underline" to={`/repos/${encodeURIComponent(key)}#needs-you`}>See them on the repository</Link>.
        </p>
      )}
    </div>
  )
}

/** A switch as a badge: green with its label when on, grey with the other one when off. */
function onOff(flag: boolean, on: string, off: string) {
  return <Badge tone={flag ? 'green' : 'stone'}>{flag ? on : off}</Badge>
}

/** The check's settings on this repo, a badge each, and when it last ran. */
function SettingsBadges({ c, s, last }: { c: RepoDetail['checks'][number]; s: CheckSettings; last?: Lamp['last'] }) {
  return (
    <div className="mt-1 flex flex-wrap gap-1.5 text-xs items-center">
      <Badge>{c.kind}</Badge>
      <Badge>{c.agent === 'none' ? 'detector' : 'LLM review'}</Badge>
      {onOff(s.enabled, 'enabled', 'disabled')}
      <Badge tone="blue">delivery {s.delivery}</Badge>
      {onOff(s.armed, 'armed', 'not armed')}
      {onOff(s.auto_submit, 'auto-submit', 'approval required')}
      <Badge>admission {s.admission}{s.admission === 'arbiter' ? `, lean ${s.lean}` : ''}</Badge>
      <span className="text-stone-500">every {s.cadence_days} day(s) · last round {ago(last)}</span>
    </div>
  )
}
