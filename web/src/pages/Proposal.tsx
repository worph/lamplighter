import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ago, api, type CiGate, type Landing, type ProposalRow } from '../api'
import { Badge, Button, Card, ErrorNote, Markdown, Sha, inputCls, severityTone, stateTone } from '../components/ui'

export function Diff({ patch }: { patch: string }) {
  return (
    <pre className="text-xs font-mono overflow-x-auto rounded-lg bg-stone-50 dark:bg-stone-950 p-3 max-h-[600px]">
      {patch.split('\n').map((l, i) => (
        <div
          key={i}
          className={
            l.startsWith('+') && !l.startsWith('+++') ? 'text-emerald-700 dark:text-emerald-400 bg-emerald-50/60 dark:bg-emerald-950/40'
            : l.startsWith('-') && !l.startsWith('---') ? 'text-red-700 dark:text-red-400 bg-red-50/60 dark:bg-red-950/40'
            : l.startsWith('@@') ? 'text-sky-700 dark:text-sky-400'
            : l.startsWith('diff ') ? 'font-semibold text-stone-700 dark:text-stone-300 mt-2'
            : 'text-stone-600 dark:text-stone-400'
          }
        >
          {l || ' '}
        </div>
      ))}
    </pre>
  )
}

/** A decisive action guarded by typing the proposal id — the same rule as the chat. */
export function Confirmed({ label, word, onConfirm, variant = 'primary', busy }: { label: string; word: string; onConfirm: () => void; variant?: 'primary' | 'danger'; busy?: boolean }) {
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  if (!open) return <Button variant={variant} onClick={() => setOpen(true)} disabled={busy}>{label}</Button>
  return (
    <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (typed === word) { onConfirm(); setOpen(false) } }}>
      <input autoFocus className={`${inputCls} !w-56 font-mono text-xs`} placeholder={`type ${word}`} value={typed} onChange={(e) => setTyped(e.target.value)} />
      <Button type="submit" variant={variant} disabled={typed !== word}>{label}</Button>
      <Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
    </form>
  )
}

/** Approve a ready proposal, or deliver a held one under a neutral message. */
function ApproveButton({ p, pending, disabled, onApprove }: { p: ProposalRow; pending: boolean; disabled: boolean; onApprove: () => void }) {
  const held = p.state === 'held'
  const label = pending ? 'Delivering…' : held ? `Deliver → ${p.delivery} (neutral message)` : `Approve → ${p.delivery}`
  const title = held ? 'Neutral title, branch name and commit message: nothing on the forge describes the hole.' : undefined
  return <Button variant="primary" onClick={onApprove} disabled={disabled} title={title}>{label}</Button>
}

/** Ask why before rejecting a proposal, or before closing a submitted one. */
function RejectForm({ closing, reason, setReason, onSubmit, onCancel }: { closing: boolean; reason: string; setReason: (r: string) => void; onSubmit: () => void; onCancel: () => void }) {
  return (
    <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); onSubmit() }}>
      <input autoFocus className={inputCls} placeholder="Why? (recorded beside what the model proposed)" value={reason} onChange={(e) => setReason(e.target.value)} />
      <Button type="submit" variant="danger">{closing ? 'Close and delete branch' : 'Reject'}</Button>
      <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
    </form>
  )
}

/** Why the forge refuses delivery, on the states that would deliver or revert. */
function BlockedNote({ p }: { p: ProposalRow }) {
  if (p.write?.ok !== false || !['ready', 'held', 'landed'].includes(p.state)) return null
  return <p className="rounded-md bg-amber-50 dark:bg-amber-950/60 px-3 py-2 text-sm text-amber-900 dark:text-amber-200">Delivery is blocked: {p.write.why}</p>
}

/** A submitted proposal: fast-forward merge it, or open the pull request it became. */
function SubmittedActions({ p, busy, onMerge }: { p: ProposalRow; busy: boolean; onMerge: () => void }) {
  const ref = p.submitted_ref ? (JSON.parse(p.submitted_ref) as { url?: string; number?: number; branch?: string }) : {}
  return (
    <>
      {p.delivery !== 'pr' && <Confirmed label="Merge (fast-forward)" word={p.id} onConfirm={onMerge} busy={busy} />}
      {ref.url && <a className="text-sm underline" href={ref.url} target="_blank" rel="noreferrer">Open PR #{ref.number} ↗</a>}
    </>
  )
}

/** A fix nothing tested: the repository-wide answer beside Approve, and CI, which ends the question for good. */
function UntestedActions({ p, disabled, pending, onAlways }: { p: ProposalRow; disabled: boolean; pending: boolean; onAlways: () => void }) {
  const u = p.untested
  const ci = useMutation({ mutationFn: () => api.requestCi(p.repo_key!) })
  if (!u) return null
  return (
    <>
      {u.always && (
        <Button onClick={onAlways} disabled={disabled} title="Push this one, and from now on push fixes that neither CI nor tests ran on here without asking. Large or sensitive ones still ask, and so does everything while the line's CI is red. Undo it on the repository's page.">
          {pending ? 'Delivering…' : `Approve, and always on this repo${u.waiting ? ` (${u.waiting} more waiting)` : ''}`}
        </Button>
      )}
      <button className="text-xs underline text-stone-500 disabled:no-underline" onClick={() => ci.mutate()} disabled={ci.isPending || ci.isSuccess}
        title={u.has_ci ? "The repository has CI, but it does not run on Lamplighter's branches. Prepares a fix that runs it there." : 'Prepares a fix that adds CI, so later fixes are tested.'}>
        {ci.data ? `CI: ${ci.data.result}` : u.has_ci ? "Run CI on Lamplighter's branches" : 'Set up CI here'}
      </button>
      <ErrorNote error={ci.error} />
    </>
  )
}

/** Why it asks: CI that never reports is said first, since "untested" hides it. */
function UntestedNote({ p }: { p: ProposalRow }) {
  const u = p.untested
  if (!u) return null
  return (
    <p className="mt-2 text-sm text-stone-600 dark:text-stone-400">
      {u.has_ci ? "This repository has CI, but it does not run on Lamplighter's branches, so nothing tested this fix." : 'Neither CI nor tests ran on this fix.'}
      {u.given && u.held && <> Your standing answer does not cover it: {u.held}.</>}
    </p>
  )
}

export function ProposalActions({ p, onDone }: { p: ProposalRow; onDone: () => void }) {
  const [reason, setReason] = useState('')
  const [rejecting, setRejecting] = useState(false)
  const approve = useMutation({ mutationFn: (always: boolean) => api.approve(p.id, always), onSuccess: onDone })
  const reject = useMutation({ mutationFn: () => api.reject(p.id, reason), onSuccess: onDone })
  const merge = useMutation({ mutationFn: () => api.merge(p.id), onSuccess: onDone })
  const revert = useMutation({ mutationFn: () => api.revert(p.id), onSuccess: onDone })
  const mutations = [approve, reject, merge, revert]
  const blocked = p.write?.ok === false
  const busy = mutations.some((m) => m.isPending)
  const delivering = busy || blocked
  const closing = p.state === 'submitted'
  return (
    <div className="space-y-2">
      <BlockedNote p={p} />
      <div className="flex flex-wrap items-center gap-2">
        {['ready', 'held'].includes(p.state) && <ApproveButton p={p} pending={approve.isPending && !approve.variables} disabled={delivering} onApprove={() => approve.mutate(false)} />}
        {p.state === 'ready' && <UntestedActions p={p} disabled={delivering} pending={approve.isPending && approve.variables} onAlways={() => approve.mutate(true)} />}
        {p.state === 'submitted' && <SubmittedActions p={p} busy={busy} onMerge={() => merge.mutate()} />}
        {p.state === 'landed' && p.delivery === 'push' && <Confirmed label="Revert" variant="danger" word={p.id} onConfirm={() => revert.mutate()} busy={delivering} />}
        {['ci', 'ready', 'held', 'submitted'].includes(p.state) && !rejecting && <Button variant="danger" onClick={() => setRejecting(true)} disabled={busy}>{closing ? 'Close' : 'Reject'}…</Button>}
      </div>
      {rejecting && <RejectForm closing={closing} reason={reason} setReason={setReason} onSubmit={() => { reject.mutate(); setRejecting(false) }} onCancel={() => setRejecting(false)} />}
      <ErrorNote error={mutations.find((m) => m.error)?.error} />
    </div>
  )
}

const CI_TITLE: Record<CiGate['state'], string> = {
  pending: 'CI — waiting',
  success: 'CI ✓ passed',
  failure: 'CI ✗ failed',
  none: 'CI — none on the branch',
  timeout: 'CI — timed out',
  error: 'CI — could not run or be read',
}

function CiCard({ ci }: { ci: CiGate }) {
  return (
    <Card title={CI_TITLE[ci.state]}>
      <p className="text-xs text-stone-500 mb-2">
        The repository’s own CI on <Sha sha={ci.sha} />, started {ago(ci.started_at)}{ci.checked_at ? `, last read ${ago(ci.checked_at)}` : ''}.
      </p>
      {ci.detail && <p className="text-sm text-stone-600 dark:text-stone-400 mb-2">{ci.detail}</p>}
      <ul className="space-y-1 text-sm">
        {ci.checks.map((c) => (
          <li key={c.name} className="flex items-center gap-2">
            <Badge tone={stateTone(c.state)}>{c.state}</Badge>
            {c.url ? <a className="underline" href={c.url} target="_blank" rel="noreferrer">{c.name} ↗</a> : c.name}
            {ci.base_failing?.includes(c.name) && <span className="text-xs text-stone-500">fails on the base too</span>}
          </li>
        ))}
        {!ci.checks.length && <li className="text-stone-500">Nothing reported yet.</li>}
      </ul>
    </Card>
  )
}

/** Delivery auto, or a push that follows a person's note: how the validator judged the fix should land, and the size cap when it applied. */
function LandingNote({ landing }: { landing: Landing }) {
  return (
    <p className="mt-2 text-sm text-stone-600 dark:text-stone-400">
      <strong>Delivery {landing.from ?? 'auto'} → {landing.delivery}</strong>{landing.verdict === 'none' ? '' : ` (validator: ${landing.verdict})`}: {landing.why}
      {landing.capped && <> Not pushed: {landing.capped}.</>}
      <span className="text-xs text-stone-500"> · {landing.stats.files} file(s), {landing.stats.lines} line(s) changed, lockfiles aside</span>
    </p>
  )
}

/** The validator's verdict and what it found still wrong, or where the proposal is before it. */
function ValidationCard({ p }: { p: ProposalRow }) {
  const v = p.validation
  if (!v) {
    return (
      <Card title="Validation">
        <p className="text-sm text-stone-500">{p.state === 'drafting' ? 'The fix is being written.' : 'Not validated yet.'}</p>
      </Card>
    )
  }
  return (
    <Card title={v.ok ? 'Validation ✓ passed' : 'Validation ✗ failed'}>
      <div className="space-y-2">
        <Markdown text={v.verdict} />
        {v.remaining.map((x, i) => <p key={i} className="text-sm text-red-700 dark:text-red-300">• {x.title} <code className="text-xs">{x.anchor}</code></p>)}
        <Link className="text-xs underline" to={`/rounds/${v.round}`}>validation session</Link>
      </div>
    </Card>
  )
}

export default function Proposal() {
  const id = useParams().id!
  const qc = useQueryClient()
  const q = useQuery({ queryKey: ['proposal', id], queryFn: () => api.proposal(id), refetchInterval: (d) => (['drafting', 'validating', 'ci'].includes(d.state.data?.state ?? '') ? 4000 : false) })
  const p = q.data
  if (q.error) return <ErrorNote error={q.error} />
  if (!p) return <p className="text-sm text-stone-500">Loading…</p>
  const lines = (p.summary ?? '').split('\n')
  return (
    <div className="space-y-4 max-w-5xl">
      <div>
        <Link to={`/repos/${encodeURIComponent(p.repo_key!)}`} className="text-xs text-stone-500 hover:underline">← {p.repo_key}</Link>
        <h1 className="text-xl font-semibold">{lines[0] || `${p.check_kind} proposal`}</h1>
        <div className="mt-1 flex flex-wrap gap-2 items-center text-xs text-stone-500">
          <Badge tone={stateTone(p.state)}>{p.state}</Badge>
          <Badge>{p.check_kind}</Badge>
          <Badge>delivery: {p.delivery}</Badge>
          {p.landing && <Badge tone="blue">{p.landing.from ?? 'auto'} → {p.landing.delivery}</Badge>}
          {p.sensitive ? <Badge tone="red">sensitive</Badge> : null}
          <code>{p.branch}</code>
          <span><Sha sha={p.base_sha} />..<Sha sha={p.head_sha} /></span>
          <span>updated {ago(p.updated_at)}</span>
        </div>
      </div>
      <Card title="Decision"><ProposalActions p={p} onDone={() => { void qc.invalidateQueries({ queryKey: ['proposal', id] }); void qc.invalidateQueries({ queryKey: ['activity'] }); void qc.invalidateQueries({ queryKey: ['standing'] }) }} />
        <UntestedNote p={p} />
        {p.landing && <LandingNote landing={p.landing} />}
        {p.error && <p className="mt-2 text-sm text-stone-600 dark:text-stone-400">{p.error}</p>}
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Findings addressed">
          <ul className="space-y-1.5 text-sm">
            {p.findings?.map((f) => (
              <li key={f.id} className="flex flex-wrap gap-1.5 items-center"><Badge tone={severityTone(f.severity)}>{f.severity}</Badge>{f.title}<code className="text-xs text-stone-500">{f.anchor}</code><Badge tone={stateTone(f.state)}>{f.state}</Badge></li>
            ))}
          </ul>
        </Card>
        <ValidationCard p={p} />
      </div>
      {p.ci && <CiCard ci={p.ci} />}
      {lines.length > 1 && <Card title="Description (from the fixing session)"><Markdown text={lines.slice(1).join('\n')} /></Card>}
      {p.patch && <Card title="Patch"><Diff patch={p.patch} /></Card>}
    </div>
  )
}
