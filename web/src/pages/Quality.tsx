import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ago, api, tokens, type CheckQuality } from '../api'
import { Card, Empty, ErrorNote, inputCls, Sha } from '../components/ui'
import UsageChart from '../components/UsageChart'

const DAYS = [7, 30, 90, 365]

function pct(n: number, of: number): string {
  return of ? `${Math.round((n / of) * 100)}%` : '–'
}

/** Proposals that reached a verdict on the fix itself: infra failures and work in flight say nothing about it. */
function settled(c: CheckQuality): number {
  const f = c.proposals.failed
  return c.proposals.landed + c.proposals.rejected + c.proposals.reverted + c.proposals.stale + f.validation + f.ci + f.author
}

function sum(rows: CheckQuality[]): CheckQuality {
  const t: CheckQuality = {
    check: 'all checks',
    findings: { raised: 0, open: 0, admitted: 0, not_now: 0, proposed: 0, fixed: 0, gone: 0, dismissed: 0 },
    person: { dismissed: 0, taken: 0 },
    proposals: { total: 0, landed: 0, in_flight: 0, rejected: 0, reverted: 0, stale: 0, failed: { infra: 0, validation: 0, ci: 0, author: 0 } },
    first_pass: 0,
    repaired: { total: 0, landed: 0 },
    followed_up: { checked: 0, touched: 0 },
    tokens: { review: 0, fix: 0, per_landed: null },
  }
  for (const r of rows) {
    for (const k of Object.keys(t.findings) as (keyof CheckQuality['findings'])[]) t.findings[k] += r.findings[k]
    t.person.dismissed += r.person.dismissed
    t.person.taken += r.person.taken
    for (const k of ['total', 'landed', 'in_flight', 'rejected', 'reverted', 'stale'] as const) t.proposals[k] += r.proposals[k]
    for (const k of Object.keys(t.proposals.failed) as (keyof CheckQuality['proposals']['failed'])[]) t.proposals.failed[k] += r.proposals.failed[k]
    t.first_pass += r.first_pass
    t.repaired.total += r.repaired.total
    t.repaired.landed += r.repaired.landed
    t.followed_up.checked += r.followed_up.checked
    t.followed_up.touched += r.followed_up.touched
    t.tokens.review += r.tokens.review
    t.tokens.fix += r.tokens.fix
  }
  t.tokens.per_landed = t.proposals.landed ? Math.round(t.tokens.fix / t.proposals.landed) : null
  return t
}

function Row({ c, strong }: { c: CheckQuality; strong?: boolean }) {
  const f = c.proposals.failed
  const s = settled(c)
  const cell = 'px-2 py-1.5 text-right tabular-nums whitespace-nowrap'
  return (
    <tr className={strong ? 'font-semibold border-t-2 border-stone-200 dark:border-stone-700' : ''}>
      <td className="px-2 py-1.5">{c.check}</td>
      <td className={cell} title={`${c.findings.fixed} fixed · ${c.findings.not_now} not now · ${c.findings.gone} gone`}>{c.findings.raised}</td>
      <td className={cell} title="dismissed by a person, of the findings raised">{c.person.dismissed ? `${c.person.dismissed} (${pct(c.person.dismissed, c.findings.raised)})` : '–'}</td>
      <td className={cell} title={`${c.proposals.total} started · ${c.proposals.in_flight} in flight`}>{c.proposals.landed}/{s} <span className="text-stone-500 font-normal">{pct(c.proposals.landed, s)}</span></td>
      <td className={cell} title="landed without a repair turn, of those landed">{pct(c.first_pass, c.proposals.landed)}</td>
      <td className={cell} title="landed after a repair turn / had a repair turn">{c.repaired.total ? `${c.repaired.landed}/${c.repaired.total}` : '–'}</td>
      <td className={cell} title={`${c.proposals.rejected} rejected · ${c.proposals.reverted} reverted`}>{c.proposals.rejected + c.proposals.reverted || '–'}</td>
      <td className={cell} title={`validation ${f.validation} · CI ${f.ci} · author ${f.author} · stale ${c.proposals.stale}`}>{f.validation + f.ci + f.author + c.proposals.stale || '–'}</td>
      <td className={cell} title="inference, sandbox or restart: says nothing about the fix">{f.infra || '–'}</td>
      <td className={cell} title="landed fixes whose added lines a person's commit changed within the follow-up window">{c.followed_up.checked ? `${c.followed_up.touched}/${c.followed_up.checked}` : '–'}</td>
      <td className={cell} title={`review ${tokens(c.tokens.review)} · fix ${tokens(c.tokens.fix)}`}>{c.tokens.per_landed === null ? '–' : tokens(c.tokens.per_landed)}</td>
    </tr>
  )
}

export default function Quality() {
  const [days, setDays] = useState(30)
  const [repo, setRepo] = useState('')
  const repos = useQuery({ queryKey: ['repos'], queryFn: api.repos })
  const q = useQuery({ queryKey: ['quality', days, repo], queryFn: () => api.quality(days, repo || undefined) })
  const u = useQuery({ queryKey: ['usage', days, repo], queryFn: () => api.usage(days, repo || undefined) })
  const d = q.data
  return (
    <div className="space-y-4 max-w-6xl">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-xl font-semibold">Quality</h1>
        <div className="flex gap-2">
          <select className={`${inputCls} !w-auto text-sm`} value={repo} onChange={(e) => setRepo(e.target.value)}>
            <option value="">the fleet</option>
            {repos.data?.map((r) => <option key={r.key} value={r.key}>{r.key}</option>)}
          </select>
          <select className={`${inputCls} !w-auto text-sm`} value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {DAYS.map((n) => <option key={n} value={n}>last {n} days</option>)}
          </select>
        </div>
      </div>
      <ErrorNote error={q.error ?? u.error} />
      <Card title="Token usage">{u.data ? <UsageChart data={u.data} /> : <Empty>Loading…</Empty>}</Card>
      <Card title="By check">
        {d && !d.checks.length ? <Empty>Nothing ran in this window.</Empty> : (
          <div className="overflow-x-auto -mx-2">
            <table className="w-full text-sm">
              <thead className="text-xs text-stone-500">
                <tr className="text-right">
                  <th className="px-2 py-1 text-left font-medium">Check</th>
                  <th className="px-2 py-1 font-medium">Findings</th>
                  <th className="px-2 py-1 font-medium">Dismissed</th>
                  <th className="px-2 py-1 font-medium">Landed</th>
                  <th className="px-2 py-1 font-medium">First pass</th>
                  <th className="px-2 py-1 font-medium">Repaired</th>
                  <th className="px-2 py-1 font-medium">Overridden</th>
                  <th className="px-2 py-1 font-medium">Failed</th>
                  <th className="px-2 py-1 font-medium">Infra</th>
                  <th className="px-2 py-1 font-medium">Followed up</th>
                  <th className="px-2 py-1 font-medium">Tokens / fix</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100 dark:divide-stone-800">
                {d?.checks.map((c) => <Row key={c.check} c={c} />)}
                {d && d.checks.length > 1 && <Row c={sum(d.checks)} strong />}
              </tbody>
            </table>
          </div>
        )}
        {d && (
          <p className="mt-3 text-xs text-stone-500 space-y-1">
            Since {d.since.slice(0, 10)}. <b>Landed</b> counts fixes over those that reached a verdict on the fix (infra failures and work in flight
            left out). <b>Overridden</b>: rejected or reverted by a person. <b>Failed</b>: validation, CI, the author gave up, or stale.{' '}
            <b>Followed up</b>: landed fixes one of whose added lines a commit not by Lamplighter changed or removed within {d.follow_up_days} days,
            a sign a person had to finish or correct them. Admission spent {tokens(d.admission_tokens)} tokens on top. Hover a cell for its parts.
            {d.follow_up_errors > 0 && <> {d.follow_up_errors} landed fixes could not be checked for follow-ups (git failed).</>}
            {d.follow_up_unchecked > 0 && <> {d.follow_up_unchecked} landed fixes were not checked for follow-ups: the report ran out of time.</>}
          </p>
        )}
      </Card>
      <Card title={`Followed up within ${d?.follow_up_days ?? 7} days`}>
        {d && !d.follow_ups.length ? <Empty>No landed fix was touched again by a person.</Empty> : (
          <ul className="divide-y divide-stone-100 dark:divide-stone-800 -my-3">
            {d?.follow_ups.map((f) => (
              <li key={f.proposal} className="py-3 text-sm">
                <div>
                  <Link className="font-medium hover:underline" to={`/proposals/${f.proposal}`}>{f.title}</Link>
                  <span className="ml-2 text-xs text-stone-500">{f.check} · {f.repo} · landed {ago(f.landed_at)}</span>
                </div>
                <ul className="mt-1 text-xs text-stone-600 dark:text-stone-400 space-y-0.5">
                  {f.commits.map((c) => <li key={c.sha}><Sha sha={c.sha} /> {c.subject}</li>)}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  )
}
