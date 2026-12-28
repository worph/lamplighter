import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Badge, Card, LampDot } from '../components/ui'

/**
 * How Lamplighter works, for a person new to it: the flow of one finding from a push to a landed fix
 * (docs/architecture.md §6–§9), what waits on a person (§11.1), and the rules it never breaks (§3).
 * Static on purpose: it describes the model, not the fleet.
 */
export default function Info() {
  return (
    <div className="space-y-4 max-w-6xl">
      <div>
        <h1 className="text-xl font-semibold">How Lamplighter works</h1>
        <p className="mt-1 text-sm text-stone-600 dark:text-stone-400 max-w-3xl">
          Lamplighter keeps a fleet of repositories maintained. Checks find issues, an arbiter decides what becomes work, a
          fixer proposes a change, independent validation and the repository’s own CI judge it, and a delivery lands it. A
          person decides what Lamplighter may do on its own, and everything else waits for them in Activity.
        </p>
      </div>

      <Card title="The flow of a fix">
        <div className="overflow-x-auto">
          <FlowDiagram />
        </div>
        <p className="mt-2 text-xs text-stone-500">
          Solid arrows are what Lamplighter does on its own; dashed ones go through a person. A step that fails stops the
          flow there: see <em>When something goes wrong</em> below.
        </p>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="The steps">
          <ol className="space-y-2 text-sm">
            <Step n={1} title="Trigger">
              A push on the tracked line (webhook, or a poll every few minutes) queues a <em>diff</em> round of each check.
              A rotation runs <em>full</em> rounds, stalest first. You, the chat or the MCP can ask for a round at any time;
              that goes to the front of the queue. Bursts of pushes wait for a quiet period and become one round.
            </Step>
            <Step n={2} title="Round">
              One check on one repository at one commit. A session reads the code (never a clone, never a credential) and
              raises findings plus a report. A round changes no code.
            </Step>
            <Step n={3} title="Admission">
              The check’s rule admits (<Badge>always</Badge>) or defers (<Badge>manual</Badge>) with no session. Anything
              else goes to the repository’s arbiter, which reads the policy and past decisions and records <em>admit</em>,{' '}
              <em>not now</em> or <em>decline</em>, with a reason. Your decisions outweigh the arbiter’s.
            </Step>
            <Step n={4} title="Fix">
              Admitted findings get a fixing session in a worktree on its own branch,{' '}
              <code className="font-mono text-xs">lamplighter/&lt;check&gt;/…</code>. The model edits files; Lamplighter
              commits, with a <code className="font-mono text-xs">Lamplighter-Round:</code> trailer.
            </Step>
            <Step n={5} title="Validation">
              The fixer never judges its own work. In a fresh sandbox the repository’s tests run on the base and on the fix:
              what passed on the base must still pass. Scanners prove the addressed issue is gone and nothing new appeared,
              then a fresh session runs the check again on the fix. An objection gets one repair turn before the fix fails.
            </Step>
            <Step n={6} title="Repository CI">
              The fix’s branch is pushed and Lamplighter waits for the forge’s own CI. A check that fails on the fix but not on
              the base gives the fixer a repair turn with the CI’s log; if that does not help, the fix fails. No CI on the branch is fine; a timeout leaves the decision to you.
            </Step>
            <Step n={7} title="Delivery">
              Per check: <Badge>report</Badge> <Badge>branch</Badge> <Badge>pr</Badge> <Badge>push</Badge> or{' '}
              <Badge>auto</Badge>, where the validator judges each fix: a simple one is pushed, one that makes a design
              decision opens a PR, an overhaul becomes a report. With <em>auto-submit</em> and machine evidence (CI green,
              or sandbox tests ran) it is delivered at once; otherwise it waits in Activity for your approval.
            </Step>
            <Step n={8} title="Landed">
              The findings become <em>fixed</em> and the lamp lights. Lamplighter ignores its own commits, so a landed fix does
              not trigger a round about itself. A push can always be reverted from Activity.
            </Step>
          </ol>
        </Card>

        <div className="space-y-4">
          <Card title="Lamps">
            <ul className="space-y-1.5 text-sm">
              <Lamp state="lit">nothing admitted is left. Findings put aside show as a small count beside it.</Lamp>
              <Lamp state="dim">work left: admitted findings, or ones in a fix. A finding still being judged does not change the colour.</Lamp>
              <Lamp state="out">the last round was blocked or failed.</Lamp>
              <Lamp state="unlit">the check never ran on this repository.</Lamp>
              <Lamp state="off">the check is disabled here.</Lamp>
            </ul>
            <p className="mt-2 text-xs text-stone-500">
              A lamp that is not lit says why in one line, with the action that moves it, on the repository and check pages.
            </p>
          </Card>

          <Card title="What waits on you, in Activity">
            <ul className="list-disc pl-5 space-y-1 text-sm">
              <li><strong>A ready fix</strong>: approve, or reject with a reason (the finding stays admitted for a new attempt).
                When nothing tested it, <em>Approve, and always on this repo</em> stops the asking there; the repository page takes it back.</li>
              <li><strong>An open PR or branch</strong>: review it on the forge; Lamplighter deletes its branch once it is merged or closed.</li>
              <li><strong>A report</strong>: read it, or turn it into a fix.</li>
              <li><strong>A push</strong>: revert it if it was wrong.</li>
              <li><strong>An alert</strong>: a forge, the inference endpoint or a sandbox is down.</li>
              <li><strong>Not now</strong>: deferred and declined findings, each with the arbiter’s reason. <em>Take it</em> or dismiss it.</li>
            </ul>
            <p className="mt-2 text-xs text-stone-500">
              Attention is a budget: past the cap of open items per repository, Lamplighter opens nothing new there until you
              clear some.
            </p>
          </Card>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="When something goes wrong">
          <ul className="list-disc pl-5 space-y-1 text-sm">
            <li>
              <strong>A fix fails</strong> validation or CI: its branch is deleted and its findings are not attempted again
              until the code they are about changes. You can retry a finding at once, with a note for the next fixer.
            </li>
            <li>
              <strong>The line moved</strong> while a push waited: the fix is replayed on the new head and goes through CI again.
            </li>
            <li>
              <strong>Infrastructure fails</strong> (a clone, inference, a timeout): an alert and a blocked round. It never opens
              or closes a finding.
            </li>
            <li>
              <strong>You dismiss</strong> a finding: it stays dismissed until its input changes. Arbiter decisions hold the
              same way, so the lamp does not flip on the same facts.
            </li>
          </ul>
        </Card>

        <Card title="What Lamplighter never does">
          <ul className="list-disc pl-5 space-y-1 text-sm">
            <li>Give the model a clone or a forge token: sessions work through a scoped toolset and a credential-free sandbox.</li>
            <li>Force-push. It pushes its own <code className="font-mono text-xs">lamplighter/…</code> branches, or fast-forwards the line.</li>
            <li>Let a fix judge itself, or land one that breaks a test or CI check that passed on the base.</li>
            <li>Describe a security hole on a public repository: such fixes use a neutral branch name and <code className="font-mono text-xs">chore: maintenance</code>, and are held when they would sit open for review.</li>
            <li>Approve, merge, push or delete over the admin MCP: those are a person’s, in the UI or the chat with a typed confirmation.</li>
          </ul>
        </Card>
      </div>

      <Card title="Where it is configured">
        <p className="text-sm">
          Checks, policy, delivery and switches live in <Link className="underline text-amber-700 dark:text-amber-400" to="/settings">Settings</Link>,
          resolved default → group → repository. A repository’s own <code className="font-mono text-xs">.lamplighter/config.yaml</code> can
          only narrow them (turn a check off, a gentler delivery, require approval), never widen them, and{' '}
          <code className="font-mono text-xs">.lamplighter/checks/&lt;check&gt;.md</code> adds its own guidance to a check’s prompts. The{' '}
          <Link className="underline text-amber-700 dark:text-amber-400" to="/metrics">Metrics</Link> page shows how often fixes land
          and what they cost.
        </p>
      </Card>
    </div>
  )
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-500 text-[11px] font-semibold text-stone-950">{n}</span>
      <div>
        <div className="font-medium">{title}</div>
        <div className="text-stone-600 dark:text-stone-400">{children}</div>
      </div>
    </li>
  )
}

function Lamp({ state, children }: { state: 'lit' | 'dim' | 'out' | 'unlit' | 'off'; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2">
      <span className="mt-1"><LampDot state={state} /></span>
      <span><strong>{state}</strong>: {children}</span>
    </li>
  )
}

/* ---------- the diagram ---------- */

const BOX_W = 200
const BOX_H = 104

function Node({ x, y, n, title, children, tone = 'auto' }: { x: number; y: number; n: number; title: string; children: ReactNode; tone?: 'auto' | 'end' }) {
  const ring = tone === 'end' ? 'border-emerald-400 dark:border-emerald-700' : 'border-stone-300 dark:border-stone-700'
  return (
    <foreignObject x={x} y={y} width={BOX_W} height={BOX_H}>
      <div className={`h-full rounded-lg border ${ring} bg-white dark:bg-stone-900 px-2.5 py-2 shadow-sm`}>
        <div className="flex items-center gap-1.5 text-[12px] font-semibold">
          <span className="flex h-4 w-4 items-center justify-center rounded-full bg-amber-500 text-[10px] text-stone-950">{n}</span>
          {title}
        </div>
        <div className="mt-1 text-[10.5px] leading-snug text-stone-600 dark:text-stone-400">{children}</div>
      </div>
    </foreignObject>
  )
}

const line = 'stroke-stone-400 dark:stroke-stone-500'
const personLine = 'stroke-amber-500'
const label = 'fill-stone-500 dark:fill-stone-400 text-[11px]'
const personLabel = 'fill-amber-700 dark:fill-amber-400 text-[11px]'

function Arrow({ d, person = false, both = false }: { d: string; person?: boolean; both?: boolean }) {
  return (
    <path
      d={d}
      fill="none"
      strokeWidth={1.6}
      strokeDasharray={person ? '5 4' : undefined}
      className={person ? personLine : line}
      markerEnd={`url(#${person ? 'arr-p' : 'arr'})`}
      markerStart={both ? `url(#${person ? 'arr-p-start' : 'arr-start'})` : undefined}
    />
  )
}

/**
 * Two rows that snake (1→4 left to right, 5→8 right to left) above a lane for the person.
 * Vertical links to Activity run in the gaps between boxes (x = 245, 495) so they never cross a box.
 */
function FlowDiagram() {
  const r1 = 50
  const r2 = 250
  const mid1 = r1 + BOX_H / 2
  const mid2 = r2 + BOX_H / 2
  const col = [20, 270, 520, 770]
  const act = 430
  return (
    <svg viewBox="0 0 1000 570" className="w-full min-w-[760px]" role="img" aria-label="Flow of a fix: trigger, round, admission, fix, validation, repository CI, delivery, landed; a person acts in Activity">
      <defs>
        <marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
          <path d="M0,0 L10,5 L0,10 z" className="fill-stone-400 dark:fill-stone-500" />
        </marker>
        <marker id="arr-start" viewBox="0 0 10 10" refX="1" refY="5" markerWidth="7" markerHeight="7" orient="auto">
          <path d="M10,0 L0,5 L10,10 z" className="fill-stone-400 dark:fill-stone-500" />
        </marker>
        <marker id="arr-p" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
          <path d="M0,0 L10,5 L0,10 z" className="fill-amber-500" />
        </marker>
        <marker id="arr-p-start" viewBox="0 0 10 10" refX="1" refY="5" markerWidth="7" markerHeight="7" orient="auto">
          <path d="M10,0 L0,5 L10,10 z" className="fill-amber-500" />
        </marker>
      </defs>

      {/* lanes */}
      <rect x={4} y={6} width={992} height={370} rx={12} className="fill-stone-100/70 dark:fill-stone-800/30" />
      <text x={20} y={32} className="fill-stone-500 text-[11px] font-semibold tracking-wider">LAMPLIGHTER, ON ITS OWN</text>
      <rect x={4} y={388} width={992} height={176} rx={12} className="fill-amber-50 dark:fill-amber-950/30" />
      <text x={20} y={414} className="fill-amber-700 dark:fill-amber-400 text-[11px] font-semibold tracking-wider">YOU, IN ACTIVITY</text>

      {/* row 1, left to right */}
      <Node x={col[0]} y={r1} n={1} title="Trigger">A push (webhook or poll), the rotation of full rounds, or someone asking.</Node>
      <Node x={col[1]} y={r1} n={2} title="Round">One check at one commit, read-only. Raises findings and a report; changes no code.</Node>
      <Node x={col[2]} y={r1} n={3} title="Admission">A rule, else the repo’s arbiter: admit, not now or decline, with a reason.</Node>
      <Node x={col[3]} y={r1} n={4} title="Fix">A session edits a worktree on its own lamplighter/&lt;check&gt;/… branch. Lamplighter commits.</Node>
      <Arrow d={`M${col[0] + BOX_W} ${mid1} H${col[1]}`} />
      <Arrow d={`M${col[1] + BOX_W} ${mid1} H${col[2]}`} />
      <text x={col[1] + BOX_W + 25} y={mid1 - 8} textAnchor="middle" className={label}>findings</text>
      <Arrow d={`M${col[2] + BOX_W} ${mid1} H${col[3]}`} />
      <text x={col[2] + BOX_W + 25} y={mid1 - 8} textAnchor="middle" className={label}>admitted</text>

      {/* down into row 2, and the repair loop */}
      <Arrow d={`M${col[3] + BOX_W / 2} ${r1 + BOX_H} V${r2}`} />
      <text x={col[3] + BOX_W / 2 - 6} y={(r1 + BOX_H + r2) / 2 + 4} textAnchor="end" className={label}>commit</text>
      <Arrow d={`M${col[3] + BOX_W} ${r2 + 30} C995 ${r2 + 30}, 995 ${r1 + BOX_H - 30}, ${col[3] + BOX_W + 2} ${r1 + BOX_H - 30}`} />
      <text x={935} y={(r1 + BOX_H + r2) / 2 + 4} textAnchor="middle" className={label}>repair turn</text>

      {/* row 2, right to left */}
      <Node x={col[3]} y={r2} n={5} title="Validation">Sandbox tests on base and fix, scanners, then a fresh confirming round.</Node>
      <Node x={col[2]} y={r2} n={6} title="Repository CI">Its branch is pushed; the forge’s CI must not fail where the base passed.</Node>
      <Node x={col[1]} y={r2} n={7} title="Delivery">report · branch · pr · push, or auto: the validator picks. Then auto-submit, or your approval.</Node>
      <Node x={col[0]} y={r2} n={8} title="Landed" tone="end">Findings fixed, lamp lit. Lamplighter skips rounds on its own commits.</Node>
      <Arrow d={`M${col[3]} ${mid2} H${col[2] + BOX_W}`} />
      <text x={col[2] + BOX_W + 25} y={mid2 - 8} textAnchor="middle" className={label}>ready</text>
      <Arrow d={`M${col[2]} ${mid2} H${col[1] + BOX_W}`} />
      <text x={col[1] + BOX_W + 25} y={mid2 - 8} textAnchor="middle" className={label}>green</text>
      <Arrow d={`M${col[1]} ${mid2} H${col[0] + BOX_W}`} />

      {/* links through a person, in the gaps between boxes */}
      <Arrow person d={`M${col[1]} ${r1 + BOX_H - 14} H245 V${act}`} />
      <text x={238} y={(r1 + BOX_H + r2) / 2 + 4} textAnchor="end" className={personLabel}>report</text>
      <Arrow person both d={`M${col[2]} ${r1 + BOX_H - 14} H495 V${act}`} />
      <text x={488} y={(r1 + BOX_H + r2) / 2 - 4} textAnchor="end" className={personLabel}>not now /</text>
      <text x={488} y={(r1 + BOX_H + r2) / 2 + 10} textAnchor="end" className={personLabel}>take it</text>
      <Arrow person both d={`M${col[1] + BOX_W / 2} ${r2 + BOX_H} V${act}`} />
      <text x={col[1] + BOX_W / 2 + 8} y={404} className={personLabel}>approve · review the PR</text>
      <Arrow person d={`M${col[0] + BOX_W / 2} ${act} V${r2 + BOX_H}`} />
      <text x={col[0] + BOX_W / 2 + 8} y={404} className={personLabel}>revert</text>
      <Arrow person d={`M${col[2] + BOX_W / 2} ${r2 + BOX_H} V${act}`} />
      <text x={col[2] + BOX_W / 2 + 8} y={404} className={personLabel}>CI timed out</text>

      {/* the person's box */}
      <foreignObject x={20} y={act} width={950} height={120}>
        <div className="h-full rounded-lg border border-amber-300 dark:border-amber-800 bg-white dark:bg-stone-900 px-3 py-2 shadow-sm">
          <div className="text-[12px] font-semibold">Activity: what waits on you</div>
          <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px]">
            {[
              'approve or reject a ready fix',
              'review an open PR or branch',
              'read a report, or turn it into a fix',
              'revert a push',
              'take or dismiss a not-now finding',
              'decide when CI timed out',
              'answer an alert',
            ].map((t) => (
              <span key={t} className="rounded-full border border-amber-200 dark:border-amber-900 bg-amber-50 dark:bg-amber-950/50 px-2 py-0.5 text-amber-900 dark:text-amber-200">{t}</span>
            ))}
          </div>
          <div className="mt-2 text-[10.5px] text-stone-500">
            Settings decide how much needs you: a check with delivery push and auto-submit lands on its own; one with approval required always stops here.
          </div>
        </div>
      </foreignObject>
    </svg>
  )
}
