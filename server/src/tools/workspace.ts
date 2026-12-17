import picomatch from 'picomatch'
import { z } from 'zod/v3'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { ToolSpec } from '../inference/types.js'
import type { Until } from '../findings/index.js'
import { LANDINGS, SESSION_SLACK_S, type ArbiterBrief, type ArbiterDecision, type Session } from '../sessions/session.js'
import { ToolInputError } from '../sessions/workspace.js'

/**
 * The session toolset: the only way a model sees or changes a repository. The same functions
 * serve both inference modes — over HTTP for an agentic backend, in-process for a tool-calling one.
 * They act on the session's Workspace: a local worktree, or the session's sandbox container.
 */

const MAX_READ = 200_000
const MAX_WRITE = 500_000
const MAX_LINES = 400
/** A `run` result is cut to what every driver passes back whole (openai/text cap results at 20 000 chars). */
const MAX_RUN_OUTPUT = 18_000
/** Session time `run` always leaves for the model to write its report. */
const RUN_RESERVE_S = 120
/** How far ahead a deferral's `until.date` may lie. */
const MAX_UNTIL_DAYS = 90
const DAY_MS = 86_400_000

const severity = z.enum(['critical', 'major', 'minor'])

interface ToolDef<S extends z.ZodTypeAny> {
  name: string
  description: string
  schema: S
  write?: boolean
  /** Runs repository code: only in a sandbox session. */
  exec?: boolean
  run(s: Session, input: z.infer<S>): Promise<string>
}

function def<S extends z.ZodTypeAny>(d: ToolDef<S>): ToolDef<S> {
  return d
}

/** Throws unless a decline's duplicate_of names another live, non-duplicate finding of the same check. */
function checkDuplicate(brief: ArbiterBrief, c: { check: string }, d: { finding_id: string; decision: string; duplicate_of: string }): void {
  if (d.decision !== 'decline') throw new ToolInputError('only a decline names duplicate_of: a duplicate is declined, and follows its twin')
  const twin = d.duplicate_of === d.finding_id ? undefined : brief.finding?.(d.duplicate_of)
  if (!twin) throw new ToolInputError(`${d.duplicate_of} is not another finding of this repository`)
  if (twin.check !== c.check) throw new ToolInputError(`${d.duplicate_of} is a ${twin.check} finding: a duplicate is of the same check`)
  if (twin.duplicate_of) throw new ToolInputError(`${d.duplicate_of} is itself a duplicate of ${twin.duplicate_of}: name that one`)
  if (['declined', 'dismissed', 'gone'].includes(twin.state)) throw new ToolInputError(`${d.duplicate_of} is ${twin.state}: nothing carries the work, so judge this one on its own`)
}

/** Throws unless a defer's or decline's lead names a check enabled here and one of its categories. */
function checkLead(brief: ArbiterBrief, d: { decision: string; lead: { check: string; category: string } }): void {
  if (d.decision === 'admit') throw new ToolInputError('a lead goes with a defer or a decline: an admitted finding is fixed whole')
  const cats = brief.checks?.get(d.lead.check)
  if (!cats) throw new ToolInputError(`lead.check must be a check enabled here: ${[...(brief.checks?.keys() ?? [])].join(', ')}`)
  if (!cats.includes(d.lead.category)) throw new ToolInputError(`lead.category must be one of: ${cats.join(', ')}`)
}

/** A deferral's `until` must name exactly one condition the backend can check (§6.6). */
function checkUntil(brief: ArbiterBrief, self: string, u: Until | undefined): Until {
  const named = u ? (['lands', 'capacity', 'person', 'date'] as const).filter((k) => u[k] !== undefined) : []
  if (named.length !== 1) {
    throw new ToolInputError(
      'a defer gives until with exactly one of: lands (finding ids whose fix this waits for), capacity (wanted once the backlog clears), person (a choice only a person makes: question and options) or date (YYYY-MM-DD)',
    )
  }
  if (u!.lands) {
    const bad = u!.lands.filter((id) => id === self || !brief.finding?.(id))
    if (bad.length) throw new ToolInputError(`until.lands must be other findings of this repository: ${bad.join(', ')}`)
    const ended = u!.lands.filter((id) => ['fixed', 'gone', 'dismissed'].includes(brief.finding?.(id)?.state ?? ''))
    if (ended.length) throw new ToolInputError(`until.lands must wait for a fix still to come: ${ended.join(', ')} already ended, so judge this one on its own`)
  }
  if (u!.person) {
    const { options = [], recommended = '' } = u!.person
    const pick = options.find((o) => o.trim() === recommended.trim())
    if (!pick) throw new ToolInputError(`until.person.recommended must be one of its options, word for word: ${options.map((o) => JSON.stringify(o)).join(' | ')}`)
    u!.person.recommended = pick
  }
  if (u!.date) {
    const t = Date.parse(`${u!.date}T00:00:00Z`)
    if (!(t > Date.now()) || t - Date.now() > MAX_UNTIL_DAYS * DAY_MS) throw new ToolInputError(`until.date must be a future date at most ${MAX_UNTIL_DAYS} days ahead`)
  }
  return u!
}

export const WORKSPACE_TOOLS = [
  def({
    name: 'list_files',
    description: 'List files in the repository (tracked and new), optionally filtered by a glob such as "src/**/*.ts".',
    schema: z.object({ glob: z.string().optional() }),
    async run(s, { glob }) {
      const tracked = await s.ws.git(['ls-files', '-z'])
      const others = await s.ws.git(['ls-files', '-z', '--others', '--exclude-standard'])
      let files = [...tracked.split('\0'), ...others.split('\0')].filter(Boolean)
      if (glob) {
        const m = picomatch(glob, { dot: true })
        files = files.filter((f) => m(f))
      }
      files.sort()
      const head = files.slice(0, 3000)
      return head.join('\n') + (files.length > head.length ? `\n… ${files.length - head.length} more (narrow the glob)` : '') || '(no files)'
    },
  }),
  def({
    name: 'read_file',
    description: 'Read a text file. Lines are numbered. Use start_line/end_line for large files.',
    schema: z.object({ path: z.string(), start_line: z.number().int().min(1).optional(), end_line: z.number().int().min(1).optional() }),
    async run(s, { path, start_line, end_line }) {
      const buf = await s.ws.readFile(await s.ws.resolve(path))
      if (!buf) throw new ToolInputError(`no such file: ${path}`)
      if (buf.subarray(0, 8000).includes(0)) return `(binary file, ${buf.length} bytes)`
      const lines = buf.toString('utf8').split('\n')
      const from = (start_line ?? 1) - 1
      const to = Math.min(end_line ?? lines.length, lines.length)
      let out = ''
      for (let i = from; i < to; i++) {
        const line = `${i + 1}\t${lines[i]}\n`
        if (out.length + line.length > MAX_READ) {
          out += `… truncated at line ${i}; read on with start_line=${i + 1}\n`
          break
        }
        out += line
      }
      return out || '(empty file)'
    },
  }),
  def({
    name: 'grep',
    description: 'Search file contents with an extended regular expression (git grep -E). Returns path:line:text.',
    schema: z.object({ pattern: z.string().min(1), glob: z.string().optional(), ignore_case: z.boolean().optional() }),
    async run(s, { pattern, glob, ignore_case }) {
      const args = ['grep', '-n', '-I', '-E', '--untracked', ...(ignore_case ? ['-i'] : []), '-e', pattern]
      if (glob) args.push('--', glob)
      try {
        const out = await s.ws.git(args)
        const lines = out.split('\n').filter(Boolean)
        return lines.slice(0, MAX_LINES).map((l) => (l.length > 400 ? `${l.slice(0, 400)}…` : l)).join('\n') + (lines.length > MAX_LINES ? `\n… ${lines.length - MAX_LINES} more matches` : '')
      } catch (err) {
        if ((err as { code?: number }).code === 1) return '(no matches)'
        throw err
      }
    },
  }),
  def({
    name: 'git_log',
    description: 'Recent commits (short sha, date, author, subject), optionally for one path.',
    schema: z.object({ limit: z.number().int().min(1).max(200).optional(), path: z.string().optional() }),
    async run(s, { limit, path }) {
      const args = ['log', '--format=%h %ad %an: %s', '--date=short', '-n', String(limit ?? 30), s.head]
      if (path) args.push('--', await s.ws.resolve(path))
      return (await s.ws.git(args)) || '(no commits)'
    },
  }),
  def({
    name: 'git_diff',
    description:
      'The diff under review. Without arguments: the session range (a diff-scoped review or a change being validated), or your own uncommitted edits in a fixing session. Optional path narrows it.',
    schema: z.object({ path: z.string().optional(), stat: z.boolean().optional() }),
    async run(s, { path, stat }) {
      const args = ['diff', ...(stat ? ['--stat'] : [])]
      if (s.kind === 'author') args.push('HEAD')
      else if (s.base) args.push(`${s.base}..${s.head}`)
      else return '(this session reviews the whole repository at one commit — there is no diff)'
      if (path) args.push('--', await s.ws.resolve(path))
      const out = await s.ws.git(args)
      return out.length > MAX_READ ? `${out.slice(0, MAX_READ)}\n… diff truncated; narrow it with path` : out || '(no changes)'
    },
  }),
  def({
    name: 'record_finding',
    description:
      'Record one problem. anchor = the file path it is about (optionally path#symbol). Pass existing_id when it is the same problem as a finding listed in your instructions.',
    schema: z.object({
      category: z.string(),
      anchor: z.string().min(1),
      title: z.string().min(3).max(200),
      body: z.string().max(8000).default(''),
      severity: severity.default('minor'),
      existing_id: z.string().optional(),
    }),
    async run(s, f) {
      if (!s.check || s.kind === 'author') throw new ToolInputError('this session records no findings')
      if (!s.check.categories.includes(f.category)) {
        throw new ToolInputError(`category must be one of: ${s.check.categories.join(', ')}`)
      }
      if (s.findings.length >= 50) throw new ToolInputError('50 findings is the limit for one session — keep the most important')
      s.findings.push(f)
      return `recorded (${s.findings.length} so far)`
    },
  }),
  def({
    name: 'decide',
    description:
      'Judge one candidate finding: admit (it becomes work), defer (not now: kept, and judged again when its `until` is met) or decline (not worth doing here). rationale: one or two sentences a maintainer would accept. precedents: the ids of the past decisions you relied on. A defer must give `until`: exactly one of lands (finding ids whose fix it waits for), capacity (wanted, once the backlog clears), person (a choice between behaviours only a person makes: question + 2-4 options + recommended, the option you would pick, copied word for word, and why, one sentence) or date (YYYY-MM-DD, at most ' +
      MAX_UNTIL_DAYS +
      ' days ahead). A decline that is the same problem as another finding gives duplicate_of. A defer or decline may give a lead: a separate problem you saw inside this finding that no finding covers yet, for that check to look into.',
    schema: z.object({
      finding_id: z.string(),
      decision: z.enum(['admit', 'defer', 'decline']),
      rationale: z.string().min(10).max(800),
      precedents: z.array(z.string()).max(10).default([]),
      until: z
        .object({
          lands: z.array(z.string()).min(1).max(10).optional(),
          capacity: z.literal(true).optional(),
          person: z
            .object({
              question: z.string().min(10).max(300),
              options: z.array(z.string().min(2).max(300)).min(2).max(4),
              recommended: z.string().min(2).max(300),
              why: z.string().min(10).max(300),
            })
            .optional(),
          date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        })
        .optional(),
      duplicate_of: z.string().optional(),
      lead: z.object({ check: z.string(), category: z.string(), anchor: z.string().min(1), claim: z.string().min(10).max(200) }).optional(),
    }),
    async run(s, d) {
      const brief = s.arbiter
      if (!brief) throw new ToolInputError('only an arbiter session decides')
      const c = brief.candidates.get(d.finding_id)
      if (!c) throw new ToolInputError(`${d.finding_id} is not one of the candidates listed in your instructions`)
      if (brief.decisions.some((x) => x.finding_id === d.finding_id)) throw new ToolInputError(`${d.finding_id} is already decided`)
      if (d.decision === 'decline' && c.sensitive) throw new ToolInputError('a sensitive finding is not declined: defer it, so a person sees it')
      const unknown = d.precedents.filter((p) => !brief.precedents.has(p))
      if (unknown.length) throw new ToolInputError(`not precedents you were shown: ${unknown.join(', ')}`)
      const out: ArbiterDecision = { finding_id: d.finding_id, decision: d.decision, rationale: d.rationale, precedents: d.precedents }
      if (d.decision === 'defer') out.until = checkUntil(brief, d.finding_id, d.until)
      else if (d.until) throw new ToolInputError('only a defer gives until')
      if (d.duplicate_of) {
        checkDuplicate(brief, c, { ...d, duplicate_of: d.duplicate_of })
        out.duplicate_of = d.duplicate_of
      }
      if (d.lead) {
        checkLead(brief, { ...d, lead: d.lead })
        out.lead = d.lead
      }
      brief.decisions.push(out)
      return `${d.decision} recorded (${brief.decisions.length} of ${brief.candidates.size})`
    },
  }),
  def({
    name: 'write_file',
    description: 'Create or overwrite a file with the full new content. Fixing sessions only.',
    schema: z.object({ path: z.string(), content: z.string() }),
    write: true,
    async run(s, { path, content }) {
      const rel = await s.ws.resolve(path)
      if (content.length > MAX_WRITE) throw new ToolInputError('file too large')
      await s.ws.writeFile(rel, content)
      s.written.add(path)
      return `wrote ${path} (${content.length} chars)`
    },
  }),
  def({
    name: 'delete_file',
    description: 'Delete a file. Fixing sessions only.',
    schema: z.object({ path: z.string() }),
    write: true,
    async run(s, { path }) {
      if (!(await s.ws.deleteFile(await s.ws.resolve(path)))) throw new ToolInputError(`no such file: ${path}`)
      s.written.add(path)
      return `deleted ${path}`
    },
  }),
  def({
    name: 'run',
    description:
      'Run a shell command (sh -c) at the repository root inside the sandbox: tests, builds, package managers, `--help`. Toolchains come from mise (`mise install` first if node/python is missing). Returns the exit code and the output, cut in the middle when long.',
    schema: z.object({ command: z.string().min(1).max(4000), timeout_s: z.number().int().min(1).max(3600).optional() }),
    exec: true,
    async run(s, { command, timeout_s }) {
      if (!s.ws.exec) throw new ToolInputError('run needs the sandbox, and this session has none')
      const left = Math.floor((s.expiresAt - Date.now()) / 1000) - SESSION_SLACK_S - RUN_RESERVE_S
      const limit = Math.min(timeout_s ?? s.runTimeoutS, s.runTimeoutS, left)
      if (limit < 1) throw new ToolInputError('not enough session time left to run a command — finish now')
      const r = await s.ws.exec(command, { timeoutMs: limit * 1000, maxBytes: MAX_RUN_OUTPUT })
      const status = r.timedOut ? `timed out after ${limit}s` : `exit ${r.code}`
      return `${status}\n${r.output || '(no output)'}`
    },
  }),
  def({
    name: 'judge_landing',
    description:
      'Validator of an auto-delivered change only, before finish: how the change should land. push: a simple to medium fix with nothing for a person to decide. review: it makes a design decision, or you are unsure (a pull request). report: a big overhaul, not delivered (a person reads it).',
    schema: z.object({ landing: z.enum(LANDINGS), why: z.string().min(10).max(800) }),
    async run(s, { landing, why }) {
      if (!s.landing) throw new ToolInputError('only the validator of an auto-delivered change judges how it lands')
      s.landing.verdict = { landing, why }
      return `landing recorded: ${landing}`
    },
  }),
  def({
    name: 'finish',
    description:
      'End the session. summary: for a review, the report (markdown); for a fix, the change description — first line is the title.',
    schema: z.object({ summary: z.string().min(1).max(20000) }),
    async run(s, { summary }) {
      // A change the validator accepts needs a landing; one it objects to is repaired or fails anyway.
      if (s.landing && !s.landing.verdict && !s.findings.length) throw new ToolInputError('call judge_landing first: how this change should land (push, review or report)')
      s.done = { status: 'finished', text: summary }
      return 'session finished — stop now'
    },
  }),
  def({
    name: 'cannot',
    description: 'End the session without doing the job, saying why (e.g. the fix needs a package manager run).',
    schema: z.object({ reason: z.string().min(1).max(4000) }),
    async run(s, { reason }) {
      s.done = { status: 'cannot', text: reason }
      return 'session ended — stop now'
    },
  }),
]

/** Which tools a session is offered: an arbiter only reads and decides; only a review records findings. */
function offered(s: Session, t: (typeof WORKSPACE_TOOLS)[number]): boolean {
  if (t.write && !s.allowWrite) return false
  if (t.exec && !s.ws.exec) return false
  if (t.name === 'record_finding') return s.kind === 'round' || s.kind === 'confirm'
  if (t.name === 'decide') return s.kind === 'arbiter'
  if (t.name === 'judge_landing') return !!s.landing
  if (t.name === 'git_diff') return s.kind !== 'arbiter'
  return true
}

export function toolSpecs(s: Session): ToolSpec[] {
  return WORKSPACE_TOOLS.filter((t) => offered(s, t))
    .map((t) => {
      const schema = zodToJsonSchema(t.schema, { $refStrategy: 'none' }) as Record<string, unknown>
      delete schema.$schema
      return { name: t.name, description: t.description, parameters: schema }
    })
}

export async function execTool(s: Session, name: string, raw: unknown): Promise<string> {
  const tool = WORKSPACE_TOOLS.find((t) => t.name === name)
  if (!tool) throw new ToolInputError(`unknown tool "${name}"`)
  if (tool.write && !s.allowWrite) throw new ToolInputError(`${name} is not available in a review session`)
  if (tool.exec && !s.ws.exec) throw new ToolInputError(`${name} needs the sandbox, and this session has none`)
  if (!offered(s, tool)) throw new ToolInputError(`${name} is not available in this session`)
  if (s.done && name !== 'finish' && name !== 'cannot') throw new ToolInputError('the session has ended')
  const parsed = tool.schema.safeParse(raw ?? {})
  if (!parsed.success) throw new ToolInputError(`bad arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
  s.calls++
  s.lastTool = name
  s.lastCallAt = Date.now()
  return (tool.run as (s: Session, i: unknown) => Promise<string>)(s, parsed.data)
}
