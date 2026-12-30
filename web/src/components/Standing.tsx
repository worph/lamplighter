import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ago, api, type StandingAnswer, type StandingOffer } from '../api'
import { Badge, Button, Card, ErrorNote, stateTone } from './ui'

/**
 * Offers (§9.3): the same yes given several times in a row on one repository. Asked once; after a
 * no, only after many more. Like questions, they hold nothing back and spend no attention.
 */
export function OffersCard({ offers, refresh }: { offers: StandingOffer[]; refresh: () => void }) {
  if (!offers.length) return null
  return (
    <Card title={`Stop asking you about these? (${offers.length})`} actions={<span className="text-xs text-stone-500">if you keep being asked, this comes back only after many more</span>}>
      <ul className="divide-y divide-stone-100 dark:divide-stone-800 -my-1.5">
        {offers.map((o) => <OfferRow key={`${o.repo}/${o.reason}`} o={o} refresh={refresh} />)}
      </ul>
    </Card>
  )
}

/** What the person did so far, and what the button does instead of asking. */
const OFFER: Record<StandingOffer['reason'], { did: (n: number) => string; yes: string; effect: string }> = {
  untested: {
    did: (n) => `you approved the last ${n} fixes that neither CI nor tests ran on`,
    yes: 'Push them without asking',
    effect: 'On this repository only, including the ones already waiting that this covers. The repository page takes it back.',
  },
  'failed-fix': {
    did: (n) => `you retried failed fixes the last ${n} times`,
    yes: 'Retry once without asking',
    effect: 'On this repository only; a fix that fails again is marked seen. The repository page takes it back.',
  },
}

function OfferRow({ o, refresh }: { o: StandingOffer; refresh: () => void }) {
  const reply = useMutation({ mutationFn: (answer: 'yes' | 'no') => api.replyStanding(o.repo, o.reason, answer), onSuccess: refresh })
  const t = OFFER[o.reason]
  return (
    <li className="py-2 space-y-1.5">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="flex-1 min-w-[16rem]">
          On <Link className="underline" to={`/repos/${encodeURIComponent(o.repo)}`}>{o.repo}</Link>, {t.did(o.count)}.
        </span>
        <Button variant="primary" className="!py-1 text-xs" onClick={() => reply.mutate('yes')} disabled={reply.isPending} title={t.effect}>{t.yes}</Button>
        <Button className="!py-1 text-xs" onClick={() => reply.mutate('no')} disabled={reply.isPending}>Keep asking me</Button>
      </div>
      <ErrorNote error={reply.error} />
    </li>
  )
}

/** The repository's standing answers: who gave each and when, what went out under it, and the switch that ends it. */
export function StandingCard({ answers, refresh }: { answers: StandingAnswer[]; refresh: () => void }) {
  if (!answers.length) return null
  return (
    <Card title="Standing answers" actions={<span className="text-xs text-stone-500">what you told Lamplighter to do here without asking</span>}>
      <ul className="divide-y divide-stone-100 dark:divide-stone-800 -my-1.5">
        {answers.map((a) => <AnswerRow key={a.id} a={a} refresh={refresh} />)}
      </ul>
    </Card>
  )
}

function AnswerRow({ a, refresh }: { a: StandingAnswer; refresh: () => void }) {
  const [open, setOpen] = useState(false)
  const withdraw = useMutation({ mutationFn: () => api.withdrawStanding(a.id), onSuccess: refresh })
  return (
    <li className="py-2 space-y-1.5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium first-letter:uppercase">{a.text}</span>
        {a.paused && <Badge tone="amber">paused</Badge>}
        <span className="flex-1 text-xs text-stone-500" title={a.given_at}>
          given {ago(a.given_at)} by {a.given_by}{a.proposal_id && <> on <Link className="underline" to={`/proposals/${a.proposal_id}`}>this fix</Link></>}
        </span>
        <Button className="!py-1 text-xs" onClick={() => withdraw.mutate()} disabled={withdraw.isPending}>Ask me again</Button>
      </div>
      {a.paused && <p className="text-xs text-amber-700 dark:text-amber-400">{a.paused}.</p>}
      {a.reason === 'untested' && (a.pushed === 0 ? <p className="text-xs text-stone-500">Nothing pushed under it yet.</p> : (
        <button className="text-xs underline text-stone-600 dark:text-stone-400" onClick={() => setOpen(!open)} aria-expanded={open}>
          {a.pushed} untested {a.pushed === 1 ? 'fix' : 'fixes'} pushed since {a.given_at.slice(0, 10)}
        </button>
      ))}
      {open && (
        <ul className="text-xs space-y-1">
          {a.pushes.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-1.5">
              <Badge>{p.check}</Badge><Link className="hover:underline" to={`/proposals/${p.id}`}>{p.title}</Link>
              {p.state === 'reverted' && <Badge tone={stateTone(p.state)}>reverted</Badge>}
              <span className="text-stone-400">{ago(p.at)}</span>
            </li>
          ))}
          {a.pushed > a.pushes.length && <li className="text-stone-500">and {a.pushed - a.pushes.length} older</li>}
        </ul>
      )}
      <ErrorNote error={withdraw.error} />
    </li>
  )
}
