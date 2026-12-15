import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api, type Group, type Question, type QuestionAnswer } from '../api'
import { Badge, Button, Card, ErrorNote, inputCls } from './ui'

type Scope = 'repo' | 'group' | 'fleet'

/**
 * Needs your call (§6.6): choices between behaviours the arbiter left to a person. Not inbox items:
 * they hold nothing back and spend no attention. An answer takes the findings with it as the fix's
 * guidance, or dismisses them; for a group or the fleet it answers every repo that asks the same.
 */
export function QuestionsCard({ questions, repo, group, refresh }: { questions: Question[]; repo?: string; group?: Group; refresh: () => void }) {
  if (!questions.length) return null
  return (
    <Card title={`Your call (${questions.length})`} actions={<span className="text-xs text-stone-500">choices only you make; they hold nothing back</span>}>
      <ul className="divide-y divide-stone-100 dark:divide-stone-800 -my-1.5">
        {questions.map((q) => <QuestionRow key={q.key} q={q} repo={repo} group={group} refresh={refresh} />)}
      </ul>
    </Card>
  )
}

function QuestionRow({ q, repo, group, refresh }: { q: Question; repo?: string; group?: Group; refresh: () => void }) {
  const mine = repo ? q.findings.filter((f) => f.repo === repo) : q.findings
  const elsewhere = q.findings.filter((f) => !mine.includes(f))
  const repos = [...new Set(q.findings.map((f) => f.repo))]
  const [scope, setScope] = useState<Scope>(repo ? 'repo' : 'fleet')
  const [text, setText] = useState('')
  const [mode, setMode] = useState<'pick' | 'text' | 'no'>('pick')
  const [line, setLine] = useState<string>()
  const target = mine[0] ?? q.findings[0]!
  // The recommended option first, so the default is one click.
  const ordered = q.recommended ? [q.recommended, ...q.options.filter((o) => o !== q.recommended)] : q.options
  const answer = useMutation({
    mutationFn: (a: QuestionAnswer) => api.answer(target.id, a, scope),
    onSuccess: (r) => {
      if (r.policy_line) setLine(r.policy_line)
      else refresh()
    },
  })
  const addPolicy = useMutation({
    mutationFn: () => api.patchGroup(group!.id, { policy: `${group!.policy.trim()}\n- ${line}`.trim() }),
    onSuccess: () => {
      setLine(undefined)
      refresh()
    },
  })
  if (line) {
    return (
      <li className="py-2 text-sm space-y-1.5">
        <p>Answered. Later findings can be judged against it without asking again, if the policy says so:</p>
        <code className="block text-xs bg-stone-50 dark:bg-stone-950 p-2 rounded">{line}</code>
        <div className="flex gap-2">
          {group && <Button variant="primary" onClick={() => addPolicy.mutate()} disabled={addPolicy.isPending}>Add to the {group.name} group's policy</Button>}
          <Button onClick={() => { setLine(undefined); refresh() }}>Not now</Button>
        </div>
        <ErrorNote error={addPolicy.error} />
      </li>
    )
  }
  return (
    <li className="py-2 space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge>{q.check}</Badge>
        <span className="text-sm font-medium">{q.question}</span>
        {repos.length > 1 && <Badge tone="violet">asked on {repos.length} repos</Badge>}
      </div>
      <ul className="text-xs text-stone-500">
        {mine.slice(0, 3).map((f) => <li key={f.id}>{!repo && <Link className="underline" to={`/repos/${encodeURIComponent(f.repo)}`}>{f.repo}</Link>} {f.title} · <code>{f.anchor}</code> — “{f.rationale}”</li>)}
        {mine.length > 3 && <li>and {mine.length - 3} more</li>}
        {repo && elsewhere.length > 0 && <li>also on {[...new Set(elsewhere.map((f) => f.repo))].join(', ')}</li>}
      </ul>
      {mode === 'pick' && q.recommended && (
        <p className="text-xs text-stone-600 dark:text-stone-400">
          <Badge tone="green">recommended</Badge> {q.recommended}{q.why && <span className="text-stone-500"> — {q.why}</span>}
        </p>
      )}
      {mode === 'pick' && (
        <div className="flex flex-wrap gap-1.5">
          {ordered.map((o) => (
            <Button key={o} variant={o === q.recommended ? 'primary' : 'default'} className="!py-1 text-xs" onClick={() => answer.mutate({ option: o })} disabled={answer.isPending}>
              {o === q.recommended ? `✓ ${o}` : o}
            </Button>
          ))}
          <Button className="!py-1 text-xs" onClick={() => setMode('text')}>Something else…</Button>
          <Button className="!py-1 text-xs" onClick={() => setMode('no')}>No</Button>
        </div>
      )}
      {mode !== 'pick' && (
        <div className="flex gap-1.5">
          <input className={`${inputCls} text-xs`} value={text} onChange={(e) => setText(e.target.value)} placeholder={mode === 'no' ? 'Why not (dismisses it)' : 'Your answer (the fix follows it)'} />
          <Button variant="primary" className="!py-1 text-xs" disabled={answer.isPending || text.trim().length < 3} onClick={() => answer.mutate(mode === 'no' ? { no: text } : { text })}>{mode === 'no' ? 'Dismiss' : 'Answer'}</Button>
          <Button className="!py-1 text-xs" onClick={() => setMode('pick')}>Back</Button>
        </div>
      )}
      <label className="flex items-center gap-1.5 text-xs text-stone-500">
        for
        <select className={`${inputCls} !w-auto !py-0.5 text-xs`} value={scope} onChange={(e) => setScope(e.target.value as Scope)}>
          {repo && <option value="repo">this repo</option>}
          <option value="group">{repo ? 'its group' : "the first finding's group"}</option>
          <option value="fleet">every repo asking it</option>
        </select>
      </label>
      <ErrorNote error={answer.error} />
    </li>
  )
}
