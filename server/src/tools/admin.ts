import { z } from 'zod/v3'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { CHECK_KINDS } from '../checks/index.js'
import { checkSettingsSchema, standardsPatchSchema } from '../config/index.js'
import type { App } from '../context.js'
import { listEvents, logEvent } from '../events.js'
import { decisionsOf, FINDING_STATES, getFinding, lastDecision, listFindings, parseJson } from '../findings/index.js'
import { answer, answerSchema, questions } from '../admission/questions.js'
import { personDecides, policyChanged, watchAdmission } from '../admission/index.js'
import { listItems } from '../activity/index.js'
import { addRepo, getGroup, getRepo, listRepos, parseSettings, setCheckSettings, setPolicy, setStandards, standardsFor } from '../repos/registry.js'
import { enqueueRound } from '../scheduler/index.js'
import { maybePropose, retryFix, retryOneFinding } from '../sessions/engine.js'
import { checkForge, writeAccess } from '../repos/access.js'
import { deliver, getProposal, mergeBranch, rejectProposal, revertPush } from '../delivery/index.js'
import { giveAnswer, offers, releaseUntested, STANDING_REASONS, standingAnswers, withdrawAnswer } from '../standing/index.js'
import { qualityReport } from '../quality/index.js'
import { usageSummary } from '../usage/index.js'

/**
 * One registry behind the admin MCP and the chat (Newsdesk/Aube's shape). Tools marked `chat`
 * exist only in the chat and only run after a typed confirmation: the MCP can read, configure,
 * request, retry, dismiss, take and reject what has not left Lamplighter, but it cannot approve, merge, push
 * or revert anything, nor touch a forge (invariant 9). A finding the MCP takes is recorded as the
 * MCP's decision, not a person's, so it never becomes a precedent.
 */

export interface AdminTool<S extends z.ZodObject<z.ZodRawShape> = z.ZodObject<z.ZodRawShape>> {
  name: string
  title: string
  description: string
  schema: S
  scope: 'both' | 'chat'
  readOnly?: boolean
  /** The word the operator must type to let a decisive tool run. */
  confirm?: (input: z.infer<S>) => string
  run(app: App, input: z.infer<S>, caller: string): Promise<unknown>
}

function tool<S extends z.ZodObject<z.ZodRawShape>>(t: AdminTool<S>): AdminTool {
  return t as unknown as AdminTool
}

const kind = z.enum(CHECK_KINDS)

export const ADMIN_TOOLS: AdminTool[] = [
  tool({
    name: 'list_repos', title: 'List repositories', scope: 'both', readOnly: true,
    description: 'Every monitored repository with its forge, line, visibility, and open finding counts per check.',
    schema: z.object({}),
    async run(app) {
      const counts = app.db
        .prepare("SELECT repo_key, check_kind, COUNT(*) AS n FROM findings WHERE state IN ('open','admitted','proposed') GROUP BY repo_key, check_kind")
        .all() as { repo_key: string; check_kind: string; n: number }[]
      return listRepos(app.db).map((r) => ({
        key: r.key, line: r.line, visibility: r.visibility, group: r.group_id, head: r.last_head?.slice(0, 10) ?? null, fetch_error: r.fetch_error,
        write: writeAccess(app, r),
        open: Object.fromEntries(counts.filter((c) => c.repo_key === r.key).map((c) => [c.check_kind, c.n])),
      }))
    },
  }),
  tool({
    name: 'get_repo', title: 'Repository detail', scope: 'both', readOnly: true,
    description: 'One repository: settings, policy, the last round of each check and its proposals.',
    schema: z.object({ repo: z.string() }),
    async run(app, { repo }) {
      const r = getRepo(app.db, repo)
      const rounds = app.db
        .prepare("SELECT id, check_kind, kind, scope, status, summary, started_at FROM rounds WHERE repo_key = ? ORDER BY started_at DESC LIMIT 30")
        .all(repo)
      const proposals = app.db.prepare('SELECT id, check_kind, state, delivery, branch, error, updated_at FROM proposals WHERE repo_key = ? ORDER BY created_at DESC LIMIT 20').all(repo)
      return { ...r, settings: parseSettings(r.settings_json), settings_json: undefined, standards: standardsFor(app, r), rounds, proposals }
    },
  }),
  tool({
    name: 'list_findings', title: 'List findings', scope: 'both', readOnly: true,
    description:
      'Findings, filtered by repo, check and state: open (raised, not judged yet), admitted (work), deferred (not now), declined, dismissed, proposed, fixed, gone.',
    schema: z.object({ repo: z.string().optional(), check: kind.optional(), state: z.enum(FINDING_STATES as [string, ...string[]]).optional(), limit: z.number().int().min(1).max(500).optional() }),
    async run(app, f) {
      return listFindings(app.db, { ...f, limit: f.limit ?? 100 }).map((x) => ({
        id: x.id, repo: x.repo_key, check: x.check_kind, state: x.state, severity: x.severity, category: x.category, anchor: x.anchor, title: x.title, sensitive: !!x.sensitive,
      }))
    },
  }),
  tool({
    name: 'get_finding', title: 'Finding detail', scope: 'both', readOnly: true,
    description: 'One finding with its full body and every decision taken on it (admission, dismissals, takes), newest first.',
    schema: z.object({ id: z.string() }),
    async run(app, { id }) {
      const f = getFinding(app.db, id)
      if (!f) throw new Error(`no finding ${id}`)
      return { ...f, decisions: decisionsOf(app.db, id) }
    },
  }),
  tool({
    name: 'list_not_now', title: 'Not now', scope: 'both', readOnly: true,
    description: 'Findings admission put aside (deferred or declined), with the rationale and who decided, for one repo or the fleet.',
    schema: z.object({ repo: z.string().optional(), limit: z.number().int().min(1).max(500).optional() }),
    async run(app, { repo, limit }) {
      const rows = [...listFindings(app.db, { repo, state: 'deferred', limit: limit ?? 100 }), ...listFindings(app.db, { repo, state: 'declined', limit: limit ?? 100 })]
      return rows.map((x) => {
        const d = lastDecision(app.db, x.id)
        return {
          id: x.id, repo: x.repo_key, check: x.check_kind, state: x.state, severity: x.severity, title: x.title, by: d?.by, rationale: d?.rationale, at: d?.at,
          until: parseJson(d?.until), duplicate_of: x.duplicate_of ?? undefined,
        }
      })
    },
  }),
  tool({
    name: 'list_questions', title: 'Questions for a person', scope: 'both', readOnly: true,
    description: 'Choices between behaviours the arbiter left to a person (§6.6), each with its options, grouped across repos when the same question recurs.',
    schema: z.object({ repo: z.string().optional() }),
    async run(app, { repo }) {
      return questions(app, { repo })
    },
  }),
  tool({
    name: 'answer_question', title: 'Answer a question', scope: 'both',
    description:
      "Answer a question the arbiter left to a person, for one finding's repo, its group or the fleet: an option (or a free answer) takes the findings with it as the fix's guidance; no dismisses them with the reason.",
    schema: answerSchema.extend({ id: z.string() }),
    async run(app, { id, answer: a, scope }, caller) {
      return answer(app, id, a, scope, caller)
    },
  }),
  tool({
    name: 'take_finding', title: 'Take a finding', scope: 'both',
    description: 'Make a deferred, declined, dismissed or not yet judged finding work: it becomes admitted, and is fixed when its check is armed.',
    schema: z.object({ id: z.string(), reason: z.string().max(800).optional() }),
    async run(app, { id, reason }, caller) {
      const f = personDecides(app, id, 'take', reason ?? '', caller)
      return { id: f.id, state: f.state }
    },
  }),
  tool({
    name: 'get_round_report', title: 'Round report', scope: 'both', readOnly: true,
    description: 'The markdown report a round (review, fix or validation session) wrote.',
    schema: z.object({ round: z.string() }),
    async run(app, { round }) {
      const r = app.db.prepare('SELECT * FROM rounds WHERE id = ?').get(round)
      if (!r) throw new Error(`no round ${round}`)
      return r
    },
  }),
  tool({
    name: 'list_activity', title: 'Activity', scope: 'both', readOnly: true,
    description: 'Items awaiting a person (state open) or resolved, and the recent event log.',
    schema: z.object({ state: z.enum(['open', 'resolved']).optional(), events: z.number().int().min(0).max(200).optional() }),
    async run(app, { state, events }) {
      return { items: listItems(app.db, { state: state ?? 'open', limit: 100 }), events: listEvents(app.db, { limit: events ?? 20 }) }
    },
  }),
  tool({
    name: 'get_proposal', title: 'Proposal detail', scope: 'both', readOnly: true,
    description: 'One proposal: state (ci = waiting on the repository\u2019s CI), delivery, description, validation verdict, CI result and its patch.',
    schema: z.object({ id: z.string() }),
    async run(app, { id }) {
      const p = getProposal(app.db, id)
      if (!p) throw new Error(`no proposal ${id}`)
      return { ...p, validation: p.validation ? JSON.parse(p.validation) : null, ci: p.ci ? JSON.parse(p.ci) : null }
    },
  }),
  tool({
    name: 'get_schedule', title: 'Schedule', scope: 'both', readOnly: true,
    description: 'What is running, what is queued and why it waits, and the day’s budget.',
    schema: z.object({}),
    async run(app) {
      return app.schedule()
    },
  }),
  tool({
    name: 'get_quality', title: 'Quality', scope: 'both', readOnly: true,
    description:
      'How good each check’s work has been over the last `days` (default 30), for one repo or the fleet: what its findings became (and how many a person dismissed), what its fixes became (landed, first pass, repaired, rejected, reverted, failed and why), how many landed fixes a person reworked (changed a line the fix added) within 7 days, and model tokens per landed fix.',
    schema: z.object({ repo: z.string().optional(), days: z.number().int().min(1).max(365).optional() }),
    async run(app, { repo, days }) {
      return qualityReport(app, { repo: repo ? getRepo(app.db, repo).key : undefined, days })
    },
  }),
  tool({
    name: 'get_usage', title: 'Token usage', scope: 'both', readOnly: true,
    description:
      'Model tokens spent per day over the last `days` (default 30), for one repo or the fleet: tokens in (with the cache-read share) and out per kind of work (round = review, author = fix, confirm = validation, arbitrate = admission, chat), list-price cost, calls the backend reported no counts for, and the costliest repos and checks. A repo filter leaves chat out.',
    schema: z.object({ repo: z.string().optional(), days: z.number().int().min(1).max(365).optional() }),
    async run(app, { repo, days }) {
      return usageSummary(app, { repo: repo ? getRepo(app.db, repo).key : undefined, days })
    },
  }),
  tool({
    name: 'list_checks', title: 'Checks', scope: 'both', readOnly: true,
    description: 'The checks on the volume with their revision, scopes and effective global settings.',
    schema: z.object({}),
    async run(app) {
      return app.checks.list().map((c) => ({
        kind: c.kind, title: c.title, revision: c.revision, scopes: c.scopes, agent: c.agent, sensitive: c.sensitive,
        settings: { ...c.defaults, ...(app.config.current.checks[c.kind] ?? {}) },
      }))
    },
  }),
  tool({
    name: 'request_round', title: 'Request a round', scope: 'both',
    description: 'Queue one round of one check on one repository, ahead of the background work. Returns at once; the round runs when a slot is free.',
    schema: z.object({ repo: z.string(), check: kind, scope: z.enum(['full', 'diff']).optional() }),
    async run(app, { repo, check, scope }) {
      const r = getRepo(app.db, repo)
      if (!app.checks.get(check)) throw new Error(`no check ${check}`)
      const q = enqueueRound(app, { repo: r.key, check, scope: scope ?? 'full', foreground: true, tier: 0, trigger: 'request' })
      return { queued: q.id, coalesced: q.coalesced }
    },
  }),
  tool({
    name: 'request_fix', title: 'Request a fix', scope: 'both',
    description: 'Ask Lamplighter to prepare a proposal for the open findings of one check on one repo, even if the check is not armed. The proposal is validated and then waits for approval (or follows auto-submit).',
    schema: z.object({ repo: z.string(), check: kind }),
    async run(app, { repo, check }) {
      const def = app.checks.get(check)
      if (!def) throw new Error(`no check ${check}`)
      return { result: maybePropose(app, getRepo(app.db, repo), def, true) }
    },
  }),
  tool({
    name: 'retry_fix', title: 'Retry a failed fix', scope: 'both',
    description: 'Make the findings of one check on one repo that a failed fix blocked eligible again before their code changes (the Retry button), and ask for a fix. Use it once the cause of the failure is gone, or give a note that tells the next author what to do differently; otherwise the next attempt fails the same way.',
    schema: z.object({ repo: z.string(), check: kind, note: z.string().max(2000).optional().describe('Guidance the next author follows for each blocked finding, e.g. which package to upgrade or what must not change.') }),
    async run(app, { repo, check, note }, caller) {
      const def = app.checks.get(check)
      if (!def) throw new Error(`no check ${check}`)
      return retryFix(app, getRepo(app.db, repo), def, caller, note)
    },
  }),
  tool({
    name: 'retry_finding', title: 'Retry one finding', scope: 'both',
    description: 'Ask for a fix of one admitted finding that is in no proposal (blocked after a failed fix, or retried and not yet picked up), optionally with a note the next author follows (Retry with a note on the repo page). A new note replaces the finding\'s earlier one; an empty note clears it. Refused for a finding in another state or already in a proposal.',
    schema: z.object({ id: z.string(), note: z.string().max(2000).optional().describe('Guidance the next author follows, e.g. which package to upgrade or what must not change.') }),
    async run(app, { id, note }, caller) {
      return retryOneFinding(app, id, caller, note)
    },
  }),
  tool({
    name: 'dismiss_finding', title: 'Dismiss a finding', scope: 'both',
    description: 'Mark a finding as won’t-fix, with a reason. It stays dismissed until the code it is about changes.',
    schema: z.object({ id: z.string(), reason: z.string().min(3) }),
    async run(app, { id, reason }, caller) {
      const f = personDecides(app, id, 'dismiss', reason, caller)
      return { id: f.id, state: f.state }
    },
  }),
  tool({
    name: 'reopen_finding', title: 'Reopen a finding', scope: 'both',
    description: 'Put a finding (dismissed, not now, declined, gone, fixed or admitted) back to be judged again.',
    schema: z.object({ id: z.string() }),
    async run(app, { id }, caller) {
      const f = personDecides(app, id, 'reopen', '', caller)
      return { id: f.id, state: f.state }
    },
  }),
  tool({
    name: 'set_policy', title: 'Set policy', scope: 'both',
    description: 'Replace the prose policy of a group or a repository. Every check’s prompt carries it.',
    schema: z.object({ target: z.enum(['group', 'repo']), id: z.string(), policy: z.string().max(20000) }),
    async run(app, { target, id, policy }, caller) {
      const changed = (target === 'group' ? getGroup(app.db, id) : getRepo(app.db, id)).policy !== policy
      setPolicy(app.db, target, id, policy, caller)
      if (changed) policyChanged(app, target === 'group' ? { group: id } : { repo: id })
      return { ok: true }
    },
  }),
  tool({
    name: 'set_check_settings', title: 'Set check settings', scope: 'both',
    description:
      'Change a check’s switches (enabled, delivery report|branch|pr|auto|push (auto: the validator picks push, PR or report per fix), auto_submit, armed, cadence_days, admission always|arbiter|manual, lean admit|defer) globally, for a group, or for one repo.',
    schema: z.object({ level: z.enum(['global', 'group', 'repo']), id: z.string().optional(), check: kind, settings: checkSettingsSchema }),
    async run(app, { level, id, check, settings }, caller) {
      const scope = listRepos(app.db).filter((r) => level === 'global' || (level === 'group' ? r.group_id === id : r.key === id))
      watchAdmission(app, check, scope, () => {
        if (level === 'global') {
          app.config.update(['checks', check], settings)
          logEvent(app.db, { code: 'SETTINGS_SET', repo: null, message: `${check} settings (${level}${id ? ` ${id}` : ''}) changed by ${caller}: ${JSON.stringify(settings)}` })
        } else {
          if (!id) throw new Error('id is required for group or repo')
          setCheckSettings(app.db, level, id, check, settings, { replace: false, by: caller })
        }
      })
      return { ok: true }
    },
  }),
  tool({
    name: 'set_standards', title: 'Set standards', scope: 'both',
    description:
      'Change the standard repositories are held to (§5.5), for the fleet, a group or one repo: complexity_max (cyclomatic per function), duplication_min_tokens, majors_required (deps follows new majors; off by default, cve moves what a vulnerability needs), major_lag (with majors_required: majors a dependency may be behind), runtime_eol_days (warn this long before a runtime’s end of life), ci_required, tests_required, pins_required (build asks Dockerfiles to pin package versions and avoid latest; off by default). On a group or repo, a key set to null goes back to the level above.',
    schema: z.object({
      level: z.enum(['global', 'group', 'repo']),
      id: z.string().optional(),
      standards: z.record(z.string(), z.union([z.number(), z.boolean(), z.null()])),
    }),
    async run(app, { level, id, standards }, caller) {
      if (level === 'global') {
        const patch = standardsPatchSchema.parse(Object.fromEntries(Object.entries(standards).filter(([, v]) => v !== null)))
        app.config.update(['standards'], patch)
        logEvent(app.db, { code: 'SETTINGS_SET', repo: null, message: `standards (global) changed by ${caller}: ${JSON.stringify(patch)}` })
        return app.config.current.standards
      }
      if (!id) throw new Error('id is required for group or repo')
      setStandards(app.db, level, id, standards, caller)
      return level === 'repo' ? standardsFor(app, getRepo(app.db, id)) : { ok: true }
    },
  }),
  tool({
    name: 'add_repo', title: 'Add a repository', scope: 'both',
    description: 'Start monitoring a repository on a configured forge. Line and visibility come from the forge when it can say.',
    schema: z.object({
      forge_id: z.string(), owner: z.string().optional(), name: z.string(), remote_url: z.string().optional(), line: z.string().optional(),
      group_id: z.string().optional(), visibility: z.enum(['public', 'private']).optional(),
    }),
    async run(app, input, caller) {
      const r = await addRepo(app.db, input)
      logEvent(app.db, { code: 'REPO_ADDED', repo: r.key, message: `added by ${caller}` })
      void app.pollNow(r.key)
      void checkForge(app, r.forge_id).catch(() => undefined) // a new repo is a new "may it push here?" for every credential
      return { key: r.key, line: r.line, visibility: r.visibility }
    },
  }),
  tool({
    name: 'approve_proposal', title: 'Approve a proposal', scope: 'chat',
    description: 'Deliver a validated proposal as configured (branch, PR or push). Decisive: needs typed confirmation.',
    schema: z.object({ id: z.string() }),
    confirm: ({ id }) => id,
    async run(app, { id }, caller) {
      const p = await deliver(app, id, caller)
      return { id: p.id, state: p.state, delivery: p.delivery }
    },
  }),
  tool({
    name: 'reject_proposal', title: 'Reject a proposal', scope: 'both',
    description:
      'Refuse a proposal with a reason. Its findings stay admitted and are not proposed again until the code they are about changes. ' +
      'Over MCP only a proposal that has not been delivered (waiting on CI, ready or held); a delivered one (an open PR or branch) is rejected in Activity, since that deletes its branch on the forge. ' +
      'Over MCP a branch pushed only for CI is left on the forge. ' +
      'In the chat it needs typed confirmation.',
    schema: z.object({ id: z.string(), reason: z.string().min(3) }),
    confirm: ({ id }) => id,
    async run(app, { id, reason }, caller) {
      // The MCP never acts on a forge (invariant 9): rejecting a delivered proposal deletes its branch there.
      const state = getProposal(app.db, id)?.state
      if (caller === 'mcp' && state === 'submitted') {
        throw new Error(`proposal ${id} is delivered (an open PR or branch): reject it in Lamplighter's Activity page, where its branch on the forge is deleted too`)
      }
      const p = await rejectProposal(app, id, reason, caller, { forge: caller !== 'mcp' })
      return { id: p.id, state: p.state }
    },
  }),
  tool({
    name: 'list_standing_answers', title: 'Standing answers', scope: 'both', readOnly: true,
    description:
      'Standing answers in force (§9.3), per repository: untested (push fixes that neither CI nor tests ran on) and failed-fix (retry a failed fix once, then mark it seen), with what was pushed under each, and the offers waiting for a person’s yes or no.',
    schema: z.object({ repo: z.string().optional() }),
    async run(app, { repo }) {
      return { answers: standingAnswers(app, repo), offers: offers(app, repo) }
    },
  }),
  tool({
    name: 'withdraw_standing_answer', title: 'Withdraw a standing answer', scope: 'both',
    description: 'Stop applying a standing answer: Lamplighter asks a person again. Giving one is only for a person, in the UI or the chat.',
    schema: z.object({ id: z.string(), reason: z.string().max(800).optional() }),
    async run(app, { id, reason }, caller) {
      const r = withdrawAnswer(app, id, caller, reason)
      return { id: r.id, repo: r.repo_key, reason: r.reason, withdrawn_at: r.withdrawn_at }
    },
  }),
  tool({
    name: 'give_standing_answer', title: 'Give a standing answer', scope: 'chat',
    description:
      'Answer a recurring ask once for a repository (§9.3): untested pushes fixes that neither CI nor tests ran on, those waiting included; failed-fix retries a failed fix once, then marks it seen. Decisive: needs typed confirmation (the repository key).',
    schema: z.object({ repo: z.string(), reason: z.enum(STANDING_REASONS) }),
    confirm: ({ repo }) => repo,
    async run(app, { repo, reason }, caller) {
      const r = giveAnswer(app, repo, reason, caller)
      return { id: r.id, repo, reason, released: reason === 'untested' ? await releaseUntested(app, repo) : 0 }
    },
  }),
  tool({
    name: 'merge_branch', title: 'Merge a delivered branch', scope: 'chat',
    description: 'Fast-forward the line to a delivered branch (bare git review). Decisive: needs typed confirmation.',
    schema: z.object({ id: z.string() }),
    confirm: ({ id }) => id,
    async run(app, { id }, caller) {
      const p = await mergeBranch(app, id, caller)
      return { id: p.id, state: p.state }
    },
  }),
  tool({
    name: 'revert_push', title: 'Revert a push', scope: 'chat',
    description: 'Undo a pushed proposal with a revert commit on the line. Decisive: needs typed confirmation.',
    schema: z.object({ id: z.string() }),
    confirm: ({ id }) => id,
    async run(app, { id }, caller) {
      const p = await revertPush(app, id, caller)
      return { id: p.id, state: p.state }
    },
  }),
]

export function adminTool(name: string): AdminTool | undefined {
  return ADMIN_TOOLS.find((t) => t.name === name)
}

export function jsonSchema(t: AdminTool): Record<string, unknown> {
  const s = zodToJsonSchema(t.schema, { $refStrategy: 'none' }) as Record<string, unknown>
  delete s.$schema
  return s
}

export function asText(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}
