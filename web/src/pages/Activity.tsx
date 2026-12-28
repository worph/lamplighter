import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ago, api, AWAITING_KINDS, type ActivityItem } from '../api'
import { Badge, Button, Card, Empty, ErrorNote, inputCls } from '../components/ui'
import { ProposalActions } from './Proposal'
import { QuestionsCard } from '../components/Questions'
import { OffersCard } from '../components/Standing'

const KIND: Record<ActivityItem['kind'], { label: string; tone: 'amber' | 'blue' | 'green' | 'red' | 'violet' | 'stone' }> = {
  'proposal-ready': { label: 'awaiting approval', tone: 'amber' },
  'branch-open': { label: 'branch to review', tone: 'blue' },
  'pr-open': { label: 'pull request open', tone: 'blue' },
  pushed: { label: 'pushed', tone: 'green' },
  held: { label: 'held (sensitive)', tone: 'red' },
  report: { label: 'report to read', tone: 'violet' },
  alert: { label: 'alert', tone: 'red' },
}

/** Items about a proposal: their title links to it, and an open one shows its actions. */
const PROPOSAL_KINDS: ActivityItem['kind'][] = ['proposal-ready', 'branch-open', 'pr-open', 'pushed', 'held']
/** Items acknowledged with a note. */
const NOTE_KINDS: ActivityItem['kind'][] = ['report', 'alert', 'pushed']

/** Delivery auto judged a validated fix an overhaul: the report is the proposal, not a round. */
const isOverhaul = (item: ActivityItem) => item.kind === 'report' && item.ref_kind === 'proposal'

/** The item's title, linked to what it is about: its proposal, or the round a report came from. */
function itemTitle(item: ActivityItem, isProposal: boolean, overhaul: boolean) {
  if ((isProposal || overhaul) && item.ref_id) return <Link className="hover:underline" to={`/proposals/${item.ref_id}`}>{item.title}</Link>
  if (item.kind === 'report' && item.ref_id) return <Link className="hover:underline" to={`/rounds/${item.ref_id}`}>{item.title}</Link>
  return item.title
}

/** Whether an alert is about a failed fix, and whether it is the blocked-findings one. */
function failedFixOf(item: ActivityItem): { failedFix: boolean; blockedAlert: boolean } {
  const blocked = !!item.ref_id?.startsWith('blocked.')
  // A failed fix blocked its findings until their code changes: Retry is the way forward (it closes the alert).
  const failedFix = item.kind === 'alert' && !!item.repo_key && !!item.check_kind && (item.title === 'A author job failed' || blocked)
  // A blocked-findings alert can also dismiss them: won't fix, the note is the reason.
  return { failedFix, blockedAlert: failedFix && blocked }
}

/**
 * The note form of an open report, alert or push: mark it seen or read, and for a failed fix,
 * Retry; an overhaul or a blocked-findings alert can also Dismiss its findings.
 */
function ItemActions({ item, onDone }: { item: ActivityItem; onDone: () => void }) {
  const qc = useQueryClient()
  const [note, setNote] = useState('')
  const ack = useMutation({ mutationFn: () => api.resolveItem(item.id, note || undefined), onSuccess: () => { void qc.invalidateQueries({ queryKey: ['activity'] }); void qc.invalidateQueries({ queryKey: ['repo'] }); void qc.invalidateQueries({ queryKey: ['overview'] }) } })
  const overhaul = isOverhaul(item)
  const { failedFix, blockedAlert } = failedFixOf(item)
  const dismiss = useMutation({
    mutationFn: () => (blockedAlert ? api.dismissBlocked(item.repo_key!, item.check_kind!, note) : api.dismissReport(item.ref_id!, note)),
    onSuccess: onDone,
  })
  const retry = useMutation({ mutationFn: (always: boolean) => api.retryCheck(item.repo_key!, item.check_kind!, note, always), onSuccess: onDone })
  const busy = ack.isPending || dismiss.isPending || retry.isPending
  return (
    <>
      <form className="flex items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); ack.mutate() }}>
        <input className={`${inputCls} !w-36`} placeholder="note (optional)" value={note} onChange={(e) => setNote(e.target.value)} />
        {failedFix && <Button type="button" disabled={busy} onClick={() => retry.mutate(false)} title="Make the findings this failed fix blocked eligible again and ask for a fix now; the note goes to the next author. Do it once the cause is gone, or it fails the same way.">Retry</Button>}
        {blockedAlert && <Button type="button" variant="ghost" disabled={busy} onClick={() => retry.mutate(true)} title="Retry this, and from now on retry every failed fix on this repository once without asking; one that fails again is marked seen. Undo it on the repository's page.">Always retry once here</Button>}
        <Button type="submit" variant={failedFix ? 'ghost' : undefined} disabled={busy}
          title={overhaul ? 'Keep its findings as known work (blocked until their code changes)' : failedFix ? 'Close the alert; its findings stay blocked until their code changes' : undefined}>
          {item.kind === 'report' && !overhaul ? 'Mark read' : 'Mark seen'}
        </Button>
        {(overhaul || blockedAlert) && <Button type="button" variant="danger" disabled={busy || (blockedAlert && note.trim().length < 3)} onClick={() => dismiss.mutate()} title="Won't fix: dismiss its findings (the note is the reason) until their code changes">Dismiss</Button>}
      </form>
      {dismiss.error && <ErrorNote error={dismiss.error} />}
      {retry.error && <ErrorNote error={retry.error} />}
    </>
  )
}

/** The actions of an open item, on the right of its row: its proposal's, then the note form. */
function OpenItemActions({ item, isProposal }: { item: ActivityItem; isProposal: boolean }) {
  const qc = useQueryClient()
  const p = useQuery({ queryKey: ['proposal', item.ref_id], queryFn: () => api.proposal(item.ref_id!), enabled: isProposal && item.state === 'open' && !!item.ref_id })
  const done = () => {
    void qc.invalidateQueries({ queryKey: ['activity'] })
    void qc.invalidateQueries({ queryKey: ['overview'] })
    void qc.invalidateQueries({ queryKey: ['repo'] })
    void qc.invalidateQueries({ queryKey: ['standing'] })
    void qc.invalidateQueries({ queryKey: ['proposal', item.ref_id] })
  }
  return (
    <div className="shrink-0 flex items-center gap-2 [&_button]:px-2 [&_button]:py-0.5 [&_button]:text-xs [&_input]:py-0.5 [&_input]:text-xs">
      {isProposal && p.data && <ProposalActions p={p.data} onDone={done} />}
      {NOTE_KINDS.includes(item.kind) && <ItemActions item={item} onDone={done} />}
    </div>
  )
}

/**
 * One Activity item as a single row on desktop: kind, title, repo, age, then its actions on the
 * right. The body opens under the row on demand; on narrow screens the row wraps.
 */
export function Item({ item }: { item: ActivityItem }) {
  const isProposal = PROPOSAL_KINDS.includes(item.kind)
  const [open, setOpen] = useState(false)
  const title = itemTitle(item, isProposal, isOverhaul(item))
  return (
    <li className="py-1.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
        <span className="shrink-0"><Badge tone={KIND[item.kind].tone}>{KIND[item.kind].label}</Badge></span>
        {item.sensitive ? <span className="shrink-0"><Badge tone="red">sensitive</Badge></span> : null}
        <span className="min-w-0 basis-full md:basis-auto md:flex-1 md:min-w-[18rem] md:truncate font-medium" title={item.body || item.title}>
          {item.body ? <button className="mr-1 text-stone-400 hover:text-stone-700 dark:hover:text-stone-200" onClick={() => setOpen(!open)} aria-label={open ? 'Hide details' : 'Show details'}>{open ? '▾' : '▸'}</button> : null}
          {title}
        </span>
        {item.url && <a className="shrink-0 text-xs underline" href={item.url} target="_blank" rel="noreferrer">open ↗</a>}
        {item.repo_key && <Link className="shrink-0 max-w-[16rem] truncate text-xs text-stone-500 hover:underline" to={`/repos/${encodeURIComponent(item.repo_key)}`}>{item.repo_key}</Link>}
        <span className="shrink-0 text-xs text-stone-400" title={item.created_at}>{ago(item.created_at)}</span>
        {item.state === 'resolved' && <span className="shrink-0 max-w-[16rem] truncate" title={item.reason ?? undefined}><Badge>{item.resolution}{item.reason ? `: ${item.reason}` : ''}</Badge></span>}
        {item.state === 'open' && <OpenItemActions item={item} isProposal={isProposal} />}
      </div>
      {open && item.body && <p className="mt-1 ml-1 text-xs text-stone-600 dark:text-stone-400 whitespace-pre-wrap">{item.body}</p>}
    </li>
  )
}

type Tab = 'action' | 'log' | 'resolved'

const TABS: Record<Tab, { label: string; title: string; empty: string }> = {
  action: { label: 'Action needed', title: 'Waits on you', empty: 'Nothing waits for you.' },
  log: { label: 'Log', title: 'Records and reports — what already landed or was found; acknowledging is optional', empty: 'No open records.' },
  resolved: { label: 'Resolved', title: 'Resolved', empty: 'Nothing resolved yet.' },
}

export default function Activity() {
  const [tab, setTab] = useState<Tab>('action')
  const q = useQuery({ queryKey: ['activity', tab === 'resolved' ? 'resolved' : 'open'], queryFn: () => api.activity(tab === 'resolved' ? 'resolved' : 'open'), refetchInterval: 8000 })
  const all = q.data?.items ?? []
  const awaiting = all.filter((i) => AWAITING_KINDS.includes(i.kind))
  const records = all.filter((i) => !AWAITING_KINDS.includes(i.kind))
  const items = tab === 'action' ? awaiting : tab === 'log' ? records : all
  const count = (t: Tab) => (t === 'action' ? awaiting.length : t === 'log' ? records.length : null)
  const questions = useQuery({ queryKey: ['questions'], queryFn: () => api.questions(), refetchInterval: 30000, enabled: tab === 'action' })
  const standing = useQuery({ queryKey: ['standing'], queryFn: api.standing, refetchInterval: 30000, enabled: tab === 'action' })
  return (
    <div className="space-y-4 max-w-6xl">
      <div className="flex items-center justify-between">
        <h1 className="text-xl font-semibold">Activity</h1>
        <div className="flex gap-1 rounded-lg bg-stone-200/60 dark:bg-stone-800 p-0.5 text-sm">
          {(Object.keys(TABS) as Tab[]).map((t) => (
            <button key={t} onClick={() => setTab(t)} className={`rounded-md px-3 py-1 ${tab === t ? 'bg-white dark:bg-stone-700 shadow-sm font-medium' : 'text-stone-600 dark:text-stone-400'}`}>
              {TABS[t].label}{tab !== 'resolved' && q.data && count(t) !== null ? <span className="ml-1 text-xs text-stone-500">{count(t)}</span> : null}
            </button>
          ))}
        </div>
      </div>
      <ErrorNote error={q.error} />
      {tab === 'action' && <OffersCard offers={standing.data?.offers ?? []} refresh={() => { void standing.refetch(); void q.refetch() }} />}
      {tab === 'action' && <QuestionsCard questions={questions.data ?? []} refresh={() => void questions.refetch()} />}
      <Card title={TABS[tab].title}>
        {q.data && items.length === 0 ? <Empty>{TABS[tab].empty}</Empty> : (
          <ul className="divide-y divide-stone-100 dark:divide-stone-800 -my-1.5">{items.map((i) => <Item key={i.id} item={i} />)}</ul>
        )}
      </Card>
      <Card title="System events">
        <ul className="text-xs space-y-0.5 font-mono">
          {q.data?.events.map((e) => (
            <li key={e.id} className={`md:truncate ${e.level === 'error' ? 'text-red-600' : e.level === 'warn' ? 'text-amber-700 dark:text-amber-400' : 'text-stone-600 dark:text-stone-400'}`} title={e.message}>
              {e.at.slice(5, 19).replace('T', ' ')} <span className="font-semibold">{e.code}</span> {e.repo_key && <Link className="underline" to={`/repos/${encodeURIComponent(e.repo_key)}`}>{e.repo_key}</Link>} — {e.message}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  )
}
