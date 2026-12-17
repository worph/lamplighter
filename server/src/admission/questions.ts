import { z } from 'zod/v3'
import type { App } from '../context.js'
import { getFinding } from '../findings/index.js'
import { getRepo } from '../repos/registry.js'
import { personDecides } from './index.js'
import { heldFindings } from './until.js'

/**
 * Needs your call (§6.6, parts 2 and 3): a deferral that waits for a person's choice between
 * behaviours (invariant 14) is a question with options, not an inbox item, so it spends no
 * attention. The same question across repos is asked once: grouped by check, category and wording
 * (the arbiter is told to word the fleet's recurring ones the same way).
 */

export interface QuestionFinding {
  id: string
  repo: string
  group: string
  title: string
  severity: string
  anchor: string
  rationale: string
  at: string
}

export interface Question {
  /** Stable for the group: check, category and the question's wording. */
  key: string
  check: string
  category: string
  question: string
  options: string[]
  /** The option the arbiter recommends (one of `options`) and why; absent on questions asked before 0.21.1. */
  recommended?: string
  why?: string
  findings: QuestionFinding[]
}

const norm = (q: string) => q.toLowerCase().replace(/\s+/g, ' ').replace(/[?.!\s]+$/, '').trim()

/** The open questions, grouped, most asked first. With `repo`, only the groups that include it. */
export function questions(app: App, f: { repo?: string } = {}): Question[] {
  const groups = new Map<string, Question>()
  const groupOf = new Map<string, string>()
  for (const h of heldFindings(app)) {
    const q = h.until?.person?.question
    if (h.f.state !== 'deferred' || !q) continue
    const key = `${h.f.check_kind}|${h.f.category}|${norm(q)}`
    let g = groups.get(key)
    const p = h.until!.person!
    if (!g) groups.set(key, (g = { key, check: h.f.check_kind, category: h.f.category, question: q, options: p.options ?? [], findings: [] }))
    // The first recommendation that is one of the group's options stands for the group.
    if (!g.recommended && p.recommended && g.options.includes(p.recommended)) {
      g.recommended = p.recommended
      if (p.why) g.why = p.why
    }
    let group = groupOf.get(h.f.repo_key)
    if (group === undefined) groupOf.set(h.f.repo_key, (group = getRepo(app.db, h.f.repo_key).group_id))
    g.findings.push({ id: h.f.id, repo: h.f.repo_key, group, title: h.f.title, severity: h.f.severity, anchor: h.f.anchor, rationale: h.rationale, at: h.at })
  }
  return [...groups.values()]
    .filter((g) => !f.repo || g.findings.some((x) => x.repo === f.repo))
    .sort((a, b) => b.findings.length - a.findings.length || a.key.localeCompare(b.key))
}

export const answerSchema = z.object({
  answer: z.union([z.object({ option: z.string().min(1) }), z.object({ text: z.string().min(2).max(1500) }), z.object({ no: z.string().min(3).max(800) })]),
  scope: z.enum(['repo', 'group', 'fleet']).default('repo'),
})
export type Answer = z.infer<typeof answerSchema>['answer']
export type AnswerScope = z.infer<typeof answerSchema>['scope']

/** The text an option or a free answer chooses ('' for a no); throws the 400 for an answer that is not one. */
function chosenAnswer(q: Question, a: Answer): string {
  const chosen = 'option' in a ? a.option.trim() : 'text' in a ? a.text.trim() : ''
  if ('option' in a && !q.options.includes(a.option)) throw Object.assign(new Error(`not one of the options: ${q.options.join(' | ')}`), { statusCode: 400 })
  if (!('no' in a) && !chosen) throw Object.assign(new Error('an answer needs an option or a text'), { statusCode: 400 })
  if ('no' in a && a.no.trim().length < 3) throw Object.assign(new Error('a no needs a reason'), { statusCode: 400 })
  return chosen
}

/**
 * A person answers a question for one finding, its repo, its group or the fleet. An option or a
 * free answer takes every finding in scope with the answer as its `guidance`, so the author is
 * told what was chosen; *no* dismisses them with the reason. Returns what moved, and for a group or
 * fleet answer a line the person may add to the group's policy.
 */
export function answer(app: App, findingId: string, a: Answer, scope: AnswerScope, caller: string): { taken: string[]; dismissed: string[]; policy_line?: string } {
  const f = getFinding(app.db, findingId)
  if (!f) throw Object.assign(new Error(`no finding ${findingId}`), { statusCode: 404 })
  const q = questions(app).find((g) => g.findings.some((x) => x.id === findingId))
  if (!q) throw Object.assign(new Error(`${findingId} is not waiting for a person's answer`), { statusCode: 409 })
  const self = q.findings.find((x) => x.id === findingId)!
  const targets = q.findings.filter((x) => (scope === 'fleet' ? true : scope === 'group' ? x.group === self.group : x.repo === self.repo))
  const chosen = chosenAnswer(q, a)
  const out = { taken: [] as string[], dismissed: [] as string[] }
  const where = scope === 'repo' ? '' : ` (answered for the ${scope})`
  for (const t of targets) {
    // A person's take or dismissal of a sibling may already have moved it (§6.6, precedents spread).
    const now = getFinding(app.db, t.id)
    if (!now || !['deferred', 'open'].includes(now.state)) continue
    if ('no' in a) {
      personDecides(app, t.id, 'dismiss', `${q.question} No: ${a.no.trim()}${where}`, caller)
      out.dismissed.push(t.id)
    } else {
      // The guidance first: taking may queue the fix at once.
      app.db.prepare('UPDATE findings SET guidance = ? WHERE id = ?').run(`${q.question} ${chosen}`, t.id)
      personDecides(app, t.id, 'take', `${q.question} ${chosen}${where}`, caller)
      out.taken.push(t.id)
    }
  }
  const verdict = 'no' in a ? `no (${a.no.trim()})` : chosen
  return scope === 'repo' ? out : { ...out, policy_line: `${q.check}/${q.category}: ${q.question} ${verdict}` }
}
