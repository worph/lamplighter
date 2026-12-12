import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ago, api, type QueueRow, type WorkItem } from '../api'

/** The schedule, polled quickly while something runs so the indicators feel live. */
export function useSchedule() {
  return useQuery({ queryKey: ['schedule'], queryFn: api.schedule, refetchInterval: (q) => (q.state.data?.working.length ? 3000 : 10_000) })
}

/** Re-render every second while `on`, so elapsed times tick. */
function useTick(on: boolean) {
  const [, set] = useState(0)
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => set((n) => n + 1), 1000)
    return () => clearInterval(t)
  }, [on])
}

export function elapsed(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
}

const KIND: Record<WorkItem['kind'], string> = { round: 'review', author: 'fix', confirm: 'validation', arbitrate: 'admission', fetch: 'starting' }

export function workLabel(w: WorkItem): string {
  return `${w.check_kind === '*' ? 'all checks' : w.check_kind} ${KIND[w.kind]} — ${w.phase}`
}

/** A pulsing dot: amber while working, grey when idle. */
export function PulseDot({ on }: { on: boolean }) {
  return (
    <span className="relative inline-flex h-2.5 w-2.5 shrink-0">
      {on && <span className="absolute inset-0 rounded-full bg-amber-400 opacity-75 animate-ping" />}
      <span className={`relative inline-flex h-2.5 w-2.5 rounded-full ${on ? 'bg-amber-500' : 'bg-stone-300 dark:bg-stone-600'}`} />
    </span>
  )
}

function Row({ w, showRepo }: { w: WorkItem; showRepo: boolean }) {
  const to = w.round_id ? `/rounds/${w.round_id}` : `/repos/${encodeURIComponent(w.repo_key)}`
  const progress = w.calls !== undefined ? `${w.calls} tool call${w.calls === 1 ? '' : 's'}${w.last_tool ? `, last ${w.last_tool} ${ago(w.last_call_at)}` : ''}` : undefined
  return (
    <li>
      <Link to={to} className="group flex items-start gap-2 rounded px-1 py-0.5 hover:bg-white/70 dark:hover:bg-stone-800/70" title={progress}>
        <span className="mt-1"><PulseDot on /></span>
        <span className="min-w-0 flex-1">
          {showRepo && <span className="block truncate font-medium text-stone-700 dark:text-stone-300 group-hover:underline">{w.repo_key}</span>}
          <span className="block truncate">{workLabel(w)}</span>
          {progress && <span className="block truncate text-stone-400">{progress}</span>}
        </span>
        <span className="tabular-nums text-stone-400 whitespace-nowrap">{elapsed(w.started_at)}</span>
      </Link>
    </li>
  )
}

/** The sidebar's "Now" panel: what runs, and how much waits. */
export function NowPanel() {
  const q = useSchedule()
  const s = q.data
  const working = s?.working ?? []
  useTick(working.length > 0)
  if (!s) return null
  const shown = working.slice(0, 5)
  return (
    <div className="px-3 py-2 text-[11px] text-stone-500">
      <div className="flex items-center gap-2 px-1 pb-1">
        <PulseDot on={working.length > 0} />
        <span className={`font-semibold uppercase tracking-wide ${working.length ? 'text-amber-700 dark:text-amber-400' : ''}`}>
          {working.length ? `Working on ${working.length}` : s.enabled ? 'Idle' : 'Scheduler off'}
        </span>
        {s.queued.length > 0 && <Link to="/settings#queue" className="ml-auto hover:underline">{s.queued.length} queued</Link>}
      </div>
      {shown.length > 0 && (
        <ul className="hidden md:block space-y-0.5">
          {shown.map((w) => <Row key={w.id} w={w} showRepo />)}
          {working.length > shown.length && <li className="px-1"><Link to="/settings#queue" className="hover:underline">+{working.length - shown.length} more</Link></li>}
        </ul>
      )}
    </div>
  )
}

/** A banner on a repo (or one of its checks) while Lamplighter works on it; nothing when idle. */
export function WorkingBanner({ repo, check }: { repo: string; check?: string }) {
  const q = useSchedule()
  const mine = (w: { repo_key: string; check_kind: string }) => w.repo_key === repo && (!check || w.check_kind === check || w.check_kind === '*')
  const working = (q.data?.working ?? []).filter(mine)
  const queued: QueueRow[] = (q.data?.queued ?? []).filter(mine)
  useTick(working.length > 0)
  if (!working.length && !queued.length) return null
  return (
    <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm dark:border-amber-800 dark:bg-amber-950/40">
      <div className="flex items-center gap-2 font-medium text-amber-900 dark:text-amber-200">
        <PulseDot on={working.length > 0} />
        {working.length ? 'Working on it now' : 'Queued'}
        {queued.length > 0 && working.length > 0 && <span className="font-normal text-amber-800/80 dark:text-amber-300/80">· {queued.length} more queued</span>}
      </div>
      {working.length > 0 && <ul className="mt-1 text-xs text-stone-600 dark:text-stone-400">{working.map((w) => <Row key={w.id} w={w} showRepo={false} />)}</ul>}
      {!working.length && (
        <ul className="mt-1 text-xs text-stone-600 dark:text-stone-400">
          {queued.map((j) => <li key={j.id} className="px-1">{j.check_kind === '*' ? 'all checks' : j.check_kind} {j.job} ({j.scope}){j.waiting ? ` — ${j.waiting}` : ''} · queued {ago(j.created_at)}</li>)}
        </ul>
      )}
    </div>
  )
}

/** repo → check → what is running on it, for lamp rings. `*` (arbitration) marks the repo. */
export function useBusyMap(): Map<string, Map<string, string>> {
  const q = useSchedule()
  const m = new Map<string, Map<string, string>>()
  for (const w of q.data?.working ?? []) {
    if (!m.has(w.repo_key)) m.set(w.repo_key, new Map())
    m.get(w.repo_key)!.set(w.check_kind, workLabel(w))
  }
  return m
}
