import { useEffect, useRef, useState } from 'react'
import { tokens, USAGE_KINDS, type UsageDay, type UsageKind, type UsageSubject, type UsageSummary } from '../api'
import { Empty } from './ui'

/**
 * Token usage per day (after Touchstone's Status chart).
 *
 * Two charts rather than one with two scales: a day reads ~10⁶ tokens in and ~10⁴ out, so on a
 * shared axis the output bars vanish, and a second y-axis is the chart that lies. Each is stacked
 * by the kind of work in a fixed colour order; the colour is never alone, the tooltip and the
 * legend name the kind. History starts when usage was first reported (`since`): a day before that
 * is not a cheap day, it is a day nobody measured.
 */

export const KIND_LABEL: Record<UsageKind, string> = {
  round: 'Review',
  author: 'Fix',
  confirm: 'Validation',
  arbitrate: 'Admission',
  chat: 'Chat',
}

/** Fixed per kind, never re-assigned by what is present: a kind keeps its colour. */
const KIND_COLOR: Record<UsageKind, string> = {
  round: '#0ea5e9',
  author: '#f59e0b',
  confirm: '#10b981',
  arbitrate: '#8b5cf6',
  chat: '#f43f5e',
}

function usd(n: number): string {
  return n >= 100 ? `$${Math.round(n)}` : `$${n.toFixed(2)}`
}

/** A round axis top: 1, 2 or 5 × 10ⁿ at or above the max. */
function niceMax(v: number): number {
  if (v <= 0) return 1
  const p = 10 ** Math.floor(Math.log10(v))
  for (const m of [1, 2, 5, 10]) if (m * p >= v) return m * p
  return 10 * p
}

const H = 150
const PAD_L = 40
const PAD_B = 18
const PAD_T = 6

function Bars({ title, days, pick, hover, setHover }: { title: string; days: UsageDay[]; pick: 'in' | 'out'; hover: number | null; setHover: (i: number | null) => void }) {
  // Drawn at the box's own pixel width, so labels keep their size on a phone.
  const box = useRef<HTMLDivElement>(null)
  const [W, setW] = useState(640)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => setW(Math.max(200, Math.floor(e!.contentRect.width))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const top = niceMax(Math.max(0, ...days.map((d) => d[pick])))
  const plotW = W - PAD_L
  const plotH = H - PAD_B - PAD_T
  const step = plotW / Math.max(1, days.length)
  const bw = Math.max(1, step * 0.72)
  const y = (v: number) => PAD_T + plotH - (v / top) * plotH
  const every = Math.ceil(days.length / Math.max(1, Math.floor(plotW / 56)))

  return (
    <div ref={box} className="relative">
      <div className="text-xs font-medium text-stone-500 mb-1">{title}</div>
      <svg width={W} height={H} className="block" onMouseLeave={() => setHover(null)} role="img" aria-label={title}>
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line x1={PAD_L} x2={W} y1={y(top * f)} y2={y(top * f)} className="stroke-stone-200 dark:stroke-stone-800" />
            <text x={PAD_L - 6} y={y(top * f) + 4} textAnchor="end" className="fill-stone-500 text-[11px] tabular-nums">{tokens(top * f)}</text>
          </g>
        ))}
        {days.map((d, i) => {
          const x = PAD_L + i * step + (step - bw) / 2
          let acc = 0
          return (
            <g key={d.day} onMouseEnter={() => setHover(i)}>
              <rect x={PAD_L + i * step} y={PAD_T} width={step} height={plotH} fill="transparent" />
              {hover === i && <rect x={PAD_L + i * step} y={PAD_T} width={step} height={plotH} className="fill-stone-100 dark:fill-stone-800" />}
              {USAGE_KINDS.map((k) => {
                const v = d.by_kind[k]?.[pick] ?? 0
                if (!v) return null
                const y0 = y(acc)
                acc += v
                return <rect key={k} x={x} y={y(acc)} width={bw} height={Math.max(0.5, y0 - y(acc))} fill={KIND_COLOR[k]} />
              })}
              {i % every === 0 && (
                <text x={PAD_L + i * step + step / 2} y={H - 4} textAnchor="middle" className="fill-stone-500 text-[11px]">{d.day.slice(5)}</text>
              )}
            </g>
          )
        })}
      </svg>
    </div>
  )
}

function Tip({ d }: { d: UsageDay }) {
  return (
    <div className="text-xs rounded-md border border-stone-200 dark:border-stone-700 bg-white dark:bg-stone-900 px-3 py-2 shadow-sm">
      <div className="font-medium mb-1">
        {d.day} · {d.calls} call{d.calls === 1 ? '' : 's'}
        {d.unreported ? ` (${d.unreported} unreported)` : ''}
        {d.cost_usd ? ` · ${usd(d.cost_usd)}` : ''}
      </div>
      <table className="tabular-nums">
        <tbody>
          {USAGE_KINDS.filter((k) => d.by_kind[k]).map((k) => (
            <tr key={k}>
              <td className="pr-3"><span className="inline-block size-2 rounded-sm mr-1.5" style={{ background: KIND_COLOR[k] }} />{KIND_LABEL[k]}</td>
              <td className="pr-3 text-right">{tokens(d.by_kind[k]!.in)} in</td>
              <td className="text-right">{tokens(d.by_kind[k]!.out)} out</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div title={hint}>
      <div className="text-xs text-stone-500">{label}</div>
      <div className="text-lg font-semibold tabular-nums">{value}</div>
    </div>
  )
}

function Top({ title, rows }: { title: string; rows: UsageSubject[] }) {
  if (!rows.length) return null
  return (
    <div>
      <div className="text-xs font-medium text-stone-500 mb-1">{title}</div>
      <table className="w-full text-sm tabular-nums">
        <tbody className="divide-y divide-stone-100 dark:divide-stone-800">
          {rows.map((r) => (
            <tr key={r.name}>
              <td className="py-1 pr-2 truncate max-w-0 w-full" title={r.name}>{r.name}</td>
              <td className="py-1 px-2 text-right whitespace-nowrap">{tokens(r.in)} in</td>
              <td className="py-1 px-2 text-right whitespace-nowrap">{tokens(r.out)} out</td>
              <td className="py-1 pl-2 text-right whitespace-nowrap text-stone-500">{r.cost_usd ? usd(r.cost_usd) : '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export default function UsageChart({ data }: { data: UsageSummary }) {
  const [hover, setHover] = useState<number | null>(null)
  const t = data.totals
  if (!t.calls) return <Empty>No model calls in this window{data.since ? '' : ' — usage has not been recorded yet'}.</Empty>
  const present = USAGE_KINDS.filter((k) => data.days.some((d) => d.by_kind[k]))
  const day = hover === null ? null : data.days[hover]
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-x-8 gap-y-2">
        <Stat label="Tokens in" value={tokens(t.in)} hint="everything the model read, fresh or from the prompt cache" />
        <Stat label="From cache" value={t.in ? `${Math.round((t.cache_read / t.in) * 100)}%` : '–'} hint={`${tokens(t.cache_read)} read from the prompt cache, ${tokens(t.cache_write)} written to it (where the backend reports it)`} />
        <Stat label="Tokens out" value={tokens(t.out)} />
        <Stat label="Cost" value={t.cost_usd ? usd(t.cost_usd) : '–'} hint="list price as the backend reported it; on a subscription login an estimate, not a bill" />
        <Stat label="Calls" value={String(t.calls)} hint={t.unreported ? `${t.unreported} reported no token counts and are not in the totals` : 'model sessions and chat answers'} />
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {present.map((k) => (
          <span key={k} className="inline-flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-sm" style={{ background: KIND_COLOR[k] }} />
            {KIND_LABEL[k]}
          </span>
        ))}
      </div>
      <div className="relative">
        <Bars title="Tokens in per day" days={data.days} pick="in" hover={hover} setHover={setHover} />
        <Bars title="Tokens out per day" days={data.days} pick="out" hover={hover} setHover={setHover} />
        {day && day.calls > 0 && (
          <div className="absolute right-0 top-0 pointer-events-none">
            <Tip d={day} />
          </div>
        )}
      </div>
      <div className="grid gap-6 md:grid-cols-2">
        <Top title="Costliest repos" rows={data.repos} />
        <Top title="Costliest checks" rows={data.checks} />
      </div>
      <p className="text-xs text-stone-500">
        {data.since ? <>Recorded since {data.since.slice(0, 10)}; a day before that was not measured. </> : null}
        Review, fix, validation and admission are agent sessions and count toward the hourly token budget; chat does not.
        {t.unreported ? <> {t.unreported} call{t.unreported === 1 ? '' : 's'} reported no token counts and {t.unreported === 1 ? 'is' : 'are'} left out of the totals.</> : null}
      </p>
    </div>
  )
}
