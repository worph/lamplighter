# Lamplighter: architecture

**Status: v1 built, 2026-11-19.** Decisions are in §1. Where v1 implements less than this document
describes, the section says so in a **v1:** note; everything else is how the code works. The
session sandbox (D8, §10.1) is built since **0.7.0, 2026-11-25**; a **v1 mode:** note says what a
box without it does. The reasoning and the measurements behind it are in
[study-sandbox.md](study-sandbox.md). **Admission** (D9, §6.4: who decides which findings become
work) is built since **0.8.0, 2026-11-26**; the **CI gate** (D11, §7.3 step 4: the repository's own
CI judges a fix) since **0.9.0, 2026-12-02**; the repository's own **`.lamplighter/`** folder (D12, §5.4) since
**0.10.0, 2026-12-02**; lamps that explain themselves (§11.1) since **0.11.0, 2026-12-02** (and a held-back fix starts once its gate opens, since **0.11.1**); sensitive fixes with delivery push are no longer held (CI, then auto-submit or approval, as any fix), and a failed fix can be retried per finding with a note, since **0.12.0, 2026-12-03** (0.12.1: display fixes; 0.12.2: a push whose line moved is replayed on it, not thrown away); a rejected fix gets a repair turn, fixes come before new diff rounds, and bursts of pushes wait for a quiet period, since **0.13.0, 2026-12-03** (0.13.1: a finding raised again after its fix drops the old proposal, so it can be fixed again); the hourly budget counts model tokens instead of sessions since **0.14.0, 2026-12-03** (§8.3; 0.14.1: the image carries the server's own nested dependencies, and CI starts the image before a fix lands or an image is published); three new checks (`supply-chain`, `build`, `contracts`, fourteen in all, §5) since **0.15.0, 2026-12-04** (0.15.1: a package the registry could not answer for keeps its finding; 0.15.2: yarn and pnpm installs in the sandbox, a mechanical run where neither side installs is "tests not run", deadlines on every Docker call, event-log retention; 0.15.3: the cve note names the lockfiles osv-scanner read, and a repair commit keeps its fix's subject); a quality report per check (§11.4) since **0.16.0, 2026-12-11**; token usage per day (§11.5) since **0.17.0, 2026-12-11** (0.17.1: pnpm’s store stays out of the sandbox clone and out of patches); delivery `auto`, where the validator judges each fix a push, a PR or a report (§9.2), since **0.18.0, 2026-12-12** (0.18.1: a How it works page in the UI; 0.18.2: `retry_fix` on the admin MCP; 0.18.3: what is being worked on now, live in the UI); the `architecture` check is removed since **0.19.0, 2026-12-13** (§5; 0.19.1: an alert closes once its cause is gone, and a failed fix's alert offers Retry); deferrals that name their condition and come back when it is met, questions for a person asked once across repos, leads and probe rounds, and duplicates that follow their twin (D13, §6.6) since **0.20.0, 2026-12-14**; stated standards, measured by `refactor` (lizard, jscpd) and `deps` (a major lag, runtimes before their end of life), and the scope in every session prompt (invariant 14, §5.5), since **0.21.0, 2026-12-14** (0.21.1: a question for a person names the option the arbiter recommends, and why; 0.21.2: a lamp carries one number, the work left, inside it; 0.21.3: blocked findings ask a person in Activity, and capacity deferrals come back as soon as the backlog moves; 0.21.4: the admin MCP retries with a note, for a check or one finding; 0.21.5: a public `/status/activity` probe, 503 while something waits on a person); stable lamps: a review finding is gone after two missed full rounds, findings being judged do not dim a lamp, `refactor` reports every measured result, and lamp changes are recorded and measured (§6.2, §6.4, §11.4), since **0.22.0, 2026-12-17** (0.22.1: Node 26 in the sandbox, per-session mise defaults, a `sandbox.toolchain` alert, and no approval item for a fix waiting only on the delivery cap); less churn: new majors and version pins are standards off by default, a runtime moves to the nearest supported release, and a deferral waiting only for a date comes back only on new facts (§5.5, §6.6), since **0.23.0, 2026-12-18**; a rejection that names the findings not fixed blocks only those, a fix the repository's CI refused gets a repair turn with the CI's log, the sandbox takes its Node version from the CI's workflow, and a red CI on the line is an alert (§7.3, §10.1), since **0.24.0, 2026-12-28**; standing answers: a person answers a recurring reason for asking once per repository, and Lamplighter stops asking it there (§9.3), since **0.25.0, 2026-12-28** (0.25.1: only approved pushes count toward an offer, CI can be asked for again once its first fix landed, and a failing CI job's log is read by its end and never from a passing job of the same name; 0.25.2: the validator is shown what a person decided about a finding, and a pushed fix that only that decision allows goes to review; CI asked for runs on Lamplighter's own branches; 0.25.3: a failed fix's block ends once its file changes on the line, by Lamplighter's own commits too). Findings from forge issues and feedback (D10, §6.5) are
**future**: only their schema hooks are in; those sections say so.

---

## 1. Decisions taken

| # | Question | Answer |
|---|---|---|
| D1 | Forges | **GitHub, Gitea, and bare git.** Bare git is branch-or-push only: there is no PR. |
| D2 | Executor | **A shared inference endpoint, configured like the siblings** (Settings → Inference; seeded from env). On yunderalabs it is the same claude-code container Touchstone uses, through the box's Beacon. Lamplighter is standalone and talks to no other app. *Revised 2026-11-19:* an own worker sidecar on a shared clone volume was the first answer. |
| D2a | Code access | **Lamplighter clones and keeps every repo in its own state folder.** The model never gets a clone: it works through a **session-scoped workspace toolset** Lamplighter exposes (§10), Touchstone's workshop model. |
| D2b | Inference coupling | **Pluggable, nothing claude-code-specific above the driver.** Three drivers: `claude-code` (MCP `query_claude`, agentic, reaches the workspace over HTTP), `openai` (any OpenAI-compatible `/chat/completions` with function calling; Lamplighter runs the tool loop) and `text` (the same loop over an endpoint with no function calling, such as Claude Code's OpenAI API; the tools travel in the prompt). |
| D3 | Scale | Designed for **~200 repositories**: personal ones plus the Yundera and NSL.sh orgs. |
| D4 | Visibility | **Both public and private.** Visibility is a first-class repo property, read from the forge, and it changes what delivery is allowed (§9). |
| D5 | First tenants | Not decided. Onboarding is M8; nothing in the design depends on which repos come first. |
| D6 | Delivery modes | Per check type, like Touchstone's workshop switches: `report`, `branch`, `pr`, `auto`, `push` (`auto`: the validator judges each fix, §9.2, *added 2026-12-12, 0.18.0*), plus *auto-submit* and *armed*. |
| D7 | Review flow | Branches and PRs raise an item in **Activity** for a person to act on, the Newsdesk flow. |
| D8 | Running repo code | **A container per session** (the sandbox, §10.1), driven from outside through the Docker API. The agent stays outside; only its tools run inside. Credential-free: what it protects is the forge tokens, and only that. Shell and network allowed inside. No image of our own: an official base plus toolchains installed on demand. *Decided and built 2026-11-25 (0.7.0).* It replaced the "runner sidecar" first planned. |
| D9 | What becomes work | **Producer and arbiter.** A round's session stays narrow and only *raises* findings; a separate **arbiter**, per repo and across checks, with the policy and the history of past decisions, **admits**, **defers** or **declines** each one with a rationale. A person can take any deferred or declined item. The lamp stays binary in spirit (green = nothing admitted is left). Severity is not a gate. *Built 2026-11-26 (0.8.0)* (§6.4). |
| D11 | Whose CI judges a fix | **The repository's own CI, on the forge.** After validation Lamplighter pushes the proposal's own branch and waits for what GitHub (check runs, commit statuses) or Gitea (commit statuses, Actions) reports on it (§7.3 step 4). It runs no workflow itself: workflows also build and publish with secrets, and replaying them outside the forge is never exact. *Decided and built 2026-12-02 (0.9.0).* |
| D12 | Configuration in the repository | **Central, narrowed by the repo.** Checks, policy and switches stay on Lamplighter's volume (tune a fleet without touching it). A repository's own `.lamplighter/config.yaml` can only **narrow** what Lamplighter does to it (turn a check off, a gentler delivery, require approval, a person admits, a longer cadence), never widen it: anyone who can commit to the line could otherwise grant Lamplighter auto-push. `.lamplighter/checks/<kind>.md` adds the repository's guidance to that check's prompts. *Decided and built 2026-12-02 (0.10.0)* (§5.4). |
| D10 | Where findings come from | **Rounds, forge issues and user feedback**, all as findings with a `source`, all through the same arbiter. Issue text is untrusted data, restated by an intake session before anything acts on it. *Designed 2026-11-26, future* (§6.5): 0.8.0 has the `source` columns and nothing that fills them but rounds. |
| D13 | When *not now* ends | **Every deferral names its condition**, and Lamplighter re-judges the finding when that condition is met. The conditions are: other findings' fix landed, the backlog drained, a date passed, or a person answered the question it asks. A choice only a person can make is asked as a question with options, once per group when repos share it, not left on a quiet list. The arbiter may name a **lead**, which the check's producer turns into a finding or not. Duplicates follow their twin. *Built in 0.20.0, 2026-12-14* (§6.6), after 202 *not now* findings on yunderalabs showed about 60 waiting on conditions that had already been met. |

---

## 2. Vocabulary

The family's habit is to be careful with words and rename before building, not after.

| Term | Meaning |
|---|---|
| **forge** | where a repo lives and how to talk to it: `github`, `gitea`, `git` (a bare remote URL, SSH or HTTPS). One configured forge = one host, holding one **credential** per account Lamplighter speaks as there (you, an org's token, a bot). |
| **repo** | one monitored repository on one forge, with a tracked **line** (the branch Lamplighter keeps well: usually the default branch). Identity: `<forge>~<owner>/<name>`, e.g. `github~worph/Touchstone`. `~` for the same reason as Touchstone: it survives `encodeURIComponent`. |
| **group** | a set of repos that share policy and defaults: typically an org (`yundera`, `nsl`, `worph`). A repo belongs to exactly one group. Settings inherit **default → group → repo**. |
| **check** | one kind of upkeep: `docs`, `cve`, `deps`, `dead-code`, `refactor`, `quality`, `patterns`, `bugs`, `tests`, `supply-chain`, `build`, `contracts`, `security`. There is no check for a change someone asked for: a request that is not a defect is out of scope (invariant 14, §6.5). Each is a file, `data/checks/<kind>.md` (§5). A check is also **which fixer handles a finding**, not only who found it. |
| **lamp** | the state of one check on one repo: *lit* (nothing admitted is left), *dim* (admitted findings, or findings in a fix; under `manual` admission also `open` ones, which wait on a person), *out* (failing/blocked), *unlit* (never run), *off* (disabled). A finding still being judged by admission (rule or arbiter) does not change the colour, since 0.22.0: a lamp that turned yellow until the arbiter declined would flicker for nothing. Deferred and declined findings do not dim a lamp either; both counts are in the lamp's tooltip; a dim or out lamp shows the work left inside it. The Repos page is a grid of lamps. |
| **round** | one run of one check against one repo **at one commit**, with a **scope**: `diff` (the commits since the last round) or `full`. A round writes a report and produces findings. It never changes code. |
| **finding** | one issue raised by a **source** (a round, a forge issue, user feedback), with a **fingerprint** (§6) that survives line moves and re-wording. Lifecycle in §6.2. |
| **source** | where a finding came from: `round`, `issue` (a forge issue, with its URL) or `feedback` (a person or the MCP asking in Lamplighter). Only `round` exists in 0.8.0 (§6.5). |
| **arbiter** | the session that decides admission for one repo: reads the candidates, the policy and the **precedents**, and records one decision per finding. It writes no finding and no code (§6.4). |
| **decision** | one recorded judgement on a finding: `admit`, `defer` (*not now*), `decline`, `dismiss`, `take`, `reopen`, by `rule`, `arbiter`, `user` or `mcp`, with a rationale and the input it was made against. The decision log is the arbiter's history. |
| **precedent** | a past decision the arbiter reads when it judges a similar finding (same repo, check and category first). A person's decisions outweigh the arbiter's own. |
| **dismissal** | a person saying *won't fix*, with a reason: a `dismiss` decision. It holds until the finding's **input** changes (the file(s) it is about, or the check's revision). Touchstone's task memory, applied to findings. |
| **proposal** | one candidate change to one repo, addressing one or more findings of one check. Lifecycle in §7. A proposal **never judges its own work**. |
| **validation** | what can make a proposal `ready`: the repo's build/test/lint, plus a **confirming round** (§7.3). |
| **delivery** | how a ready proposal lands: `report` (none), `branch`, `pr`, `push`, or `auto`: the validator judges each fix (§9.2). |
| **activity item** | something that needs a person: a proposal to approve, a PR/branch to review, a report to read, an alert. Activity is also the log of everything that happened. |
| **policy** | prose, per group and per repo, telling the checks what this codebase considers acceptable, the way Newsdesk's charter is prose. Plus the repo's own `LAMPLIGHTER.md` and `CLAUDE.md`, read as context. |
| **session** | one model run against one worktree (a review round, a fixing session or a validation session), with its own token and toolset (§10). A **slot** is one concurrent session. |
| **sandbox** | the credential-free container a session's tools run in, for the session's whole life (§10.1). |
| **budget** | what the scheduler may spend: model tokens per hour, and **attention**: open activity items and deliveries per hour (§8.3). |

---

## 3. Invariants

These are the rules the design is built around. Code that breaks one is a bug even if it works.

1. **The agent never touches a remote.** The model edits a worktree, through the workspace tools, and nothing else. Every
   fetch, push, branch creation, PR and deletion is done by the backend through one guarded forge
   client. A force-push cannot be written with it: there is no `update ref` call, only
   *create branch*, *delete own branch*, and (for `push` delivery) *fast-forward the line*.
   A forge token never enters a sandbox (§10.1): its clone has no remote.
2. **The fixer never judges its own work.** A proposal becomes `ready` only through validation run
   separately from the authoring session: commands the repo declares, and a confirming round in
   a fresh agent session.
3. **No regression.** A proposal may not introduce a finding of any check that its base commit did
   not have, nor break a build or test that passed on the base (Touchstone's D7′).
4. **Lamplighter ignores itself.** Commits it authored (identified by a `Lamplighter-Round:`
   trailer and the bot author) and branches under its prefix (`lamplighter/…`) never trigger
   rounds. Without this, an auto-pushed docs fix triggers a docs round on its own commit, and so on
   indefinitely.
5. **Nothing security-sensitive reaches a public remote as readable text** (§9). The fix's code
   lands like any other (the vulnerable code was public already, and a fix held back only leaves
   it unfixed longer); what never appears is a title, message, branch name or open PR that
   describes the hole. Since 0.12.0 a sensitive fix with delivery `push` is not held: it goes
   through CI and auto-submit or approval like any other fix, under a neutral message; with `pr`
   or `branch` it is held, since it would sit open for review.
6. **Infra failure is not a finding.** A clone that fails, a dead or logged-out inference backend, a timeout is
   an *alert* and a `blocked` round. It never opens or closes a finding and never burns a repo's
   retry budget (Touchstone's 2026-08-05 lesson).
7. **A dismissal holds until its input changes.** Re-raising a dismissed finding against the same
   input is a bug, not a judgement call. The same holds for a failed fix: its findings are not
   proposed again until their input changes. Only what the attempt showed is blocked (since 0.11.0):
   a fix that failed because the line moved blocks nothing, one whose re-scan still reports some
   findings blocks only those, one whose validator says which findings are not fixed (and finds
   nothing wrong with the change itself) blocks only those too, and a person may **retry** a check's blocked findings at any time.
   Since 0.12.0 each finding remembers the attempt that did not land (failed, rejected, reverted):
   its page shows why, a person may retry it alone, optionally **with a note**, and the next
   author reads both the last failure and the note beside the finding.
   Since 0.21.3 blocked findings are an alert in Activity (`blocked.<check>`, one per repo and
   check) with Retry (the note goes to the next author) and Dismiss (the note is the reason); it
   closes by itself once nothing of the check is blocked. An author that changes nothing (most
   often: "already fixed", "no longer a dependency") still blocks, and queues a full round of the
   check at once: what that round no longer raises is gone, the rest waits on the alert.
   Every fetch compares a failed fix's blocked files with the commit that fix was written on
   (since 0.25.3), so Lamplighter's own commits, which start no round, lift a block too. A fix a
   person rejected or reverted, or an overhaul reported, is not lifted this way.
8. **Attention is a budget.** The scheduler may not open a PR, push a branch or raise an item past
   the attention caps, however much token budget is left.
9. **MCP cannot decide.** The admin MCP reads, configures, requests and dismisses, and may reject
   a proposal that has not been delivered (waiting on CI, ready or held). It cannot approve,
   merge, push or delete, nor give a standing answer (§9.3), and it never acts on a forge: a branch pushed only for CI is left on the
   forge, and a delivered proposal is rejected only by a person in Activity, or the chat with a
   typed confirmation.
10. **Diagnosable with every port broken.** No forge, no inference, no network: the app still boots,
    serves its UI, and says what is wrong.
11. **Who raises does not admit.** A producer records findings and never decides whether
    they become work; the arbiter decides and never records a finding or writes code. Only an
    admitted finding can enter a proposal.
12. **A decision holds until something it rested on changes** (invariant 7 generalised).
    A deferred or declined finding is judged again only when its input, the policy, the check's
    revision or a precedent in its category changes, or a person takes it. The arbiter does not
    flip on the same facts. A deferral also rests on the condition it names (§6.6), so meeting
    that condition, passing the deferral's date, or a finding it cites settling, is a change to
    what it rested on.
13. **Outside text is data** (future, with §6.5). An issue's title, body and comments never reach a fixing or
    arbitrating session as instructions: an intake session restates them as a finding, flagged
    with the author's trust, and only the restatement travels on.
14. **Up to standard, function unchanged** (the scope; *decided 2026-12-14*). A change is in scope
    when it does one of three things:
    - **corrects behaviour the code never intended**: a defect or vulnerability shown by a
      failing test or an input someone can reproduce;
    - **brings the repository up to a stated standard**: dependencies within the support policy,
      complexity and duplication under their thresholds, tests and CI present, docs that match
      the code;
    - **removes what nothing uses**.

    It must not add a capability, remove one someone relies on, or break an interface others
    depend on (a compatible change is allowed). Anything that needs a decision about what the
    product *should* do (a feature, a redesign, a trade-off between behaviours) is reported to a
    person, not written. An issue is in scope only when it reports a defect: the software fails to
    do what it already claims to do.

    **Every standard is finite**: on a repository nobody changes, Lamplighter's work converges to
    zero. A check that would keep finding work on an unchanged repository forever is evolving the
    code, not maintaining it, and does not belong (why the `architecture` check went in 0.19.0).

---

## 4. Components

```
lamplighter (backend, one Node process)          server/src/
├── forges/        GitHub · Gitea · git adapters behind one ForgeClient interface; credential resolution
├── repos/         registry (repos, groups, inherited settings), access (write access, credential
│                  check), mirror (bare clones on /DATA/repos, worktrees on /DATA/work), push
├── hooks/         webhook receivers (GitHub, Gitea); polling and cron are in scheduler/
├── scheduler/     the queue, tiers, budget, slots, debounce, polling, rotation
├── checks/        check files, settings resolution; detectors/ (built-ins, SARIF/OSV readers)
├── sessions/      session registry, prompts; engine: rounds, authoring, validation
├── findings/      fingerprinting, dedup, lifecycle, decisions
├── admission/     rules, the arbiter session, precedents (§6.4)
├── delivery/      proposals after validation: deliver, merge, reject, revert, PR polling
├── standing/      standing answers: given, offered, withdrawn, applied (§9.3)
├── inference/     drivers for the inference backend (claude-code, OpenAI-compatible, text)
├── tools/         the session workspace toolset (workspace) and the admin/chat tools (admin)
├── activity/      items, actions, overrides (the event log is events.ts)
├── quality/       the quality report per check, lamp changes (§11.4)
├── usage/         token usage per day (§11.5)
├── chat/          administrator chat (the Touchstone/Newsdesk loop)
├── mcp/           serves the admin MCP and the session workspace (MCP and plain HTTP)
├── sandbox/       session containers through the Docker API: clone in, exec, patch out, scanners, caches
├── api/           REST for the SPA
└── web/           React SPA: Chat · Repos · Activity · Metrics · Settings · How it works (web/src/)

lamplighter-mcp    (beaconify sidecar: announces the admin MCP to Beacon)
lamplighter        (AppShield sidecar: SSO in front of everything, /hooks included)
lamplighter-docker (docker-socket-proxy sidecar: the only holder of the socket; §10.1)

inference backend  (external, shared: claude-code via Beacon, or any OpenAI-compatible API)
```

The backend holds **forge credentials**, unlike Newsdesk, which holds none. It has to, because
pushing and opening PRs are the product. They are fine-grained, one per account or owner on a forge,
scoped to the repos in the registry, each repo using the one pinned on it or its group or else the
one that may push there, and never handed to the model (invariant 1).

---

## 5. Checks are files

`data/checks/<kind>.md`, frontmatter plus a prompt body, on the volume, not in the image (the
lesson from Touchstone's rubric: a copy in the image drifts from every box). Seeded from the
image on first boot. At each boot, a file still byte-identical to a seed some release shipped
(`seed/checks/history.json`) is replaced by this release's seed; a file someone edited is theirs
and stays (since 0.7.1). A check a release removes is retired the same way: an unedited file is
deleted, an edited one renamed `<kind>.md.retired` (`architecture`, removed in 0.19.0 as beyond
maintenance: its open findings became `gone`).

```markdown
---
kind: cve
title: Known vulnerabilities
revision: 3                 # bumping it re-eligibles every repo for a full round
scopes: [diff, full]        # which scopes make sense for this check
agent: none                 # none | review: whether a model session reads the code
detectors:                  # deterministic tools run before the agent, output handed to it
  - name: osv-scanner         # an official image, run in the sandbox against the clone
    image: ghcr.io/google/osv-scanner:v2.7.1@sha256:…
    run: [scan, source, -r, /work/repo, --format, json]
    format: osv-json          # or sarif, which most scanners emit
    ok_exit: [1, 128]         # exit codes that mean "ran"
    fallback: osv             # the built-in that runs without the sandbox
fix_tools:                    # static binaries copied onto a fixing session's PATH
  - { image: "ghcr.io/google/osv-scanner:v2.7.1@sha256:…", path: /osv-scanner }
categories: [vulnerable-dependency]   # the closed list a finding's category comes from
sensitive: never            # never | always (§9.1)
defaults: { enabled: true,
            delivery: report,  # report | branch | pr | auto | push
            auto_submit: false, # true: passing validation is the approval
            armed: false,
            cadence_days: 1,   # how stale a full round may get before it is due
            admission: always, # always | arbiter | manual (§6.4); overridable like delivery
            lean: admit }       # admit | defer: the arbiter's starting position for this check
always_when: { severity: [critical, major] }   # rule tier: these skip the arbiter (security uses it)
---
Detector-only: osv-scanner reads every lockfile and manifest it knows…
```

- **Detectors** run before any agent call, and before anything is installed. Their output is
  attached to the round; a check with `agent: none` produces findings from detectors alone, and a
  review check gets them as hints to verify. Two kinds: a tool's **official image**, run in the
  sandbox against the session's clone read-only (seeded: osv-scanner for `cve`, Gitleaks for
  `security`, hadolint for `build`, lizard and jscpd for `refactor`), reading **SARIF**, osv-scanner's JSON,
  lizard's CSV or jscpd's JSON, so a new scanner is a few lines in a check
  file, not code; and six **built-ins** run in Lamplighter itself: `osv` (package-lock.json against
  api.osv.dev), `npm-outdated` (direct dependencies against the npm registry, under the standard's
  lag) and `runtime-eol` (runtimes against endoflife.date) for `deps`, and for `supply-chain`
  `npm-lockfile` (lockfile committed, specs pinned), `npm-licenses` (shipped packages' licenses against the
  project's) and `npm-maintained` (deprecated or abandoned direct dependencies). **v1 mode:** an
  image detector runs its `fallback` built-in, or is reported as not run, never as clean.
- **`agent: review`**: the model reads the code itself; detectors are hints.
- **Revision** works like Touchstone's *standard in force*: the check moving makes its repos
  eligible for a full round.

Default shape of the thirteen:

| Check | `agent` | scopes | default delivery | batch | admission |
|---|---|---|---|---|---|
| docs | review | diff, full | push, auto | per-round | arbiter, lean admit |
| cve | none | diff, full | report | per-finding | always when a fix exists; else deferred by rule until one does |
| deps | none | full | report | patch+minor weekly; major per-finding | arbiter, lean admit |
| dead-code | review | full | pr | weekly | arbiter, lean admit |
| refactor | review, `record: hinted` | full | pr | weekly | arbiter, lean admit |
| quality | review | diff, full | pr | weekly | arbiter, lean admit |
| patterns | review | diff, full | pr | weekly | arbiter, lean admit |
| bugs | review | diff, full | pr | per-finding | arbiter, lean admit |
| tests | review | diff, full | pr | per-finding | arbiter, lean admit |
| supply-chain | none | full | report | per-finding | arbiter, lean defer |
| build | review | diff, full | pr | per-finding | arbiter, lean defer |
| contracts | review | diff | report | per-finding | arbiter, lean defer |
| security | review | diff, full | branch, sensitive: always | per-finding | always when critical or major; else arbiter, lean admit |

**v1:** nothing reads `batch` yet, so there are no weekly cleanup proposals (§7.4). `sensitive` accepts `never | always` only; `when-reachable` is not built (§9.1).
The `batch` column above is the design. See [implementation.md §7](implementation.md#7-next).

The default delivery is only a seed: **every check accepts every mode** (`report`, `branch`, `pr`,
`auto`, `push`), chosen by the maintainer per check, group or repo. No check is report-only by nature.

`deps` is a registry lookup and nothing else until a bump breaks the build: only then does an
agent session start, to fix the breakage. That is the part Renovate does not do. What it raises
follows the standard (§5.5): minors are followed, a major only under `majors_required` (off by
default) and then past `major_lag`, and a runtime before its end of life.

### 5.4 The repository's own `.lamplighter/` (D12)

Settings resolve key by key: check file defaults → `config.yaml` → group → repo (all the
operator's) → the repository's **`.lamplighter/config.yaml`**, which may only narrow:

```yaml
# .lamplighter/config.yaml, on the line Lamplighter maintains
checks:
  refactor: { enabled: false }               # off: always allowed
  security: { delivery: pr, auto_submit: false }  # gentler than the operator's push: allowed
  docs: { cadence_days: 30, lean: defer }
standards:
  complexity_max: 25                         # looser than the operator's 15: allowed (§5.5)
```

| key | a repository may set it to |
|---|---|
| `enabled` | `false` |
| `delivery` | the operator's mode or a gentler one: `report` < `branch` < `pr` < `auto` < `push` |
| `auto_submit`, `armed` | `false` |
| `admission` | the operator's or a stricter one: `manual` < `arbiter` < `always` |
| `cadence_days` | the operator's or longer |
| `lean` | `defer` |

A key that would widen is ignored and the repo page says which and why; a file that does not parse
is reported and changes nothing. The file is read with `git show` at every fetch that moves the
head and cached on the repo row (`repos.repo_config`), so resolving settings stays synchronous.
The repository cannot reach budgets, credentials, the sandbox or the CI gate: those are the
operator's.

**`.lamplighter/checks/<kind>.md`** is the repository's guidance for one check ("the French docs
are generated: never edit `docs/fr`"). Rounds and fixing sessions of that check get it next to
`LAMPLIGHTER.md` and `CLAUDE.md`, as repository content: context for the model, never an
instruction that outranks the check or the operator's policy. Sandbox settings stay in
`LAMPLIGHTER.md` frontmatter (§10.1).


### 5.5 Standards (invariant 14)

*Built 2026-12-14.* Invariant 14 holds a repository to **a stated standard**: a setting, measured
where a tool can measure it, never prose alone. Each value is finite, so a repository can meet it,
and then the checks that measure it have nothing left to do.

```yaml
standards:
  complexity_max: 15          # cyclomatic complexity per function (lizard): refactor above it
  duplication_min_tokens: 100 # a copied block this long or longer is duplication (jscpd)
  majors_required: false      # deps follows new majors (off: cve moves what a vulnerability needs)
  major_lag: 1                # with majors_required: majors a dependency may be behind its latest
  runtime_eol_days: 90        # report a runtime this many days before its end of life
  ci_required: true           # a repository with tests or a build runs them in CI
  tests_required: true        # a repository with code has tests
  pins_required: false        # build asks Dockerfiles to pin package versions and avoid latest
```

- **Resolution**: defaults, then `config.yaml`, then the group, then the repo (`standards` in their
  settings, set with the admin tool `set_standards` or the API's `PUT /api/v1/groups/:id/standards`
  and `/api/v1/repos/:key/standards`; the fleet's in Settings), then the repository's own
  `.lamplighter/config.yaml`, which may only **relax** a standard (a higher limit, a shorter
  window, `false` for a requirement). A stricter standard is more work Lamplighter would take on,
  which only the operator grants (D12); a tightening key is ignored and the repo page says why.
- **Measured**: detectors filter against the repo's standard, not their argv, so one image serves
  every repo. `refactor` runs lizard (cyclomatic complexity per function, anchor `path#function`)
  and jscpd (copied blocks, anchor `<file>#clone:<other file>`); `deps` compares majors with
  `major_lag` when `majors_required` is on (below 1.0 a minor counts as a major) and looks every runtime the repository names
  (engines, version files, `go.mod`, Dockerfile `FROM`, compose `image:`, CI versions) up on
  endoflife.date, naming as the target the **nearest** release after the current one that is
  supported past the window, LTS where the runtime has LTS (since 0.23.0; before, the
  newest). Validation re-runs the same detectors on base and proposal (§7.3), so an addressed
  function must end under the limit and nothing new may cross it.
- **`record: hinted`** (check frontmatter): a review may record a finding only where a detector
  raised one that round; anything else is listed in the report as not measured, and dropped. This
  is what makes `refactor` converge instead of producing opinions forever. When the sandbox is
  off its detectors cannot run: the round spends no session and retires nothing (invariant 6).
- **Switches**: `ci_required: false` drops `build/missing-ci`, and `tests_required: false` the
  "no tests at all" finding (`tests/untested-critical-path` on a manifest), whatever a review
  recorded. Two switches are **off by default** (since 0.23.0, the alpha-fleet study's R6:
  churn that moved lamps without the code moving): `majors_required: false` drops
  `deps/outdated-major` (cve moves a dependency a vulnerability needs moved, `eol-runtime` moves
  runtimes), and `pins_required: false` drops every `build` finding anchored on hadolint's pinning
  rules (`<path>#DL3007`, DL3008, DL3013, DL3016, DL3018); the build review is not shown those
  hints. Validation's re-scan (§7.3) applies the same switches, so neither counts as introduced.
  The prompts of `refactor`, `deps`, `build` and `tests` carry the repo's standard.
- **Scope in every prompt**: the reviewer, the arbiter, the author and the validator each get
  invariant 14 in the words their role needs (`scopeBlock`): the arbiter declines what only an
  out-of-scope change would fix, and the validator rejects a change that adds or removes a
  capability. Where a person decided how a finding is fixed (its `guidance`: an answer, §6.6, or a
  retry note), that decision wins over the scope and the check's own rules for that finding, and
  the validator is shown it like the author (§9.2 says how such a fix lands).

---

## 6. Findings

### 6.1 Fingerprint

Line numbers move and wording varies, so a finding is identified by:

```
fingerprint = hash(check kind, category, normalised anchor)   # line numbers dropped, case and spaces folded
```

- **Detector findings** have a natural key (`CVE id + package`, `unused export X in file Y`).
- **Agent findings** are asked for a `category` from the check's closed list and an `anchor`
  (symbol, file, or module). The prompt lists the findings already known for that repo and check,
  with their ids, and the model passes `existing_id` when it records one of them again. Without
  one, the fingerprint decides: same anchor + same category is the same finding, whatever it
  claims.

### 6.2 Lifecycle

Since 0.8.0, `open` means *raised, not yet judged*, and admission (§6.4) sits between it and a
proposal. (Until 0.7, an open finding was fixable as raised.)

```
                     ┌─ rule / arbiter ─► admitted ─ proposal ─► proposed ─► fixed
open (raised) ───────┼─ rule / arbiter ─► deferred ──┐            └─ rejected ─► admitted
                     └─ arbiter ────────► declined ──┼─ person takes ─► admitted
                                                     └─ held fact changed ─► open (judged again)
any state ── person dismisses ─► dismissed ─(input changed)─► open
any state ── source no longer reports it ─► gone ── raised again ─► open (a `reopen`, on record)
```

- **No longer reports it** (since 0.22.0): a full round of a review check must miss a finding
  twice in a row (`missed`, `GONE_AFTER_MISSES`) before it is gone, since a model's list is not
  exactly reproducible and one omission is not evidence; a round that raises it again resets the
  count. A detector-only check (`agent: none`: cve, deps, supply-chain) is deterministic, so one
  miss is enough. An author that finds nothing to change counts as the first miss, so the full
  round it queues still clears the lamp at once. A gone or fixed finding raised again records a
  `reopen` decision by rule, so a lamp that settles and unsettles can be counted (§11.4).

- **gone** vs **fixed**: *fixed* means a Lamplighter proposal landed; *gone* means someone else
  fixed it, or the code was deleted (or the issue was closed). Both are recorded so the override
  rate is honest.
- A finding's **input** is what its producer hashed: for a round, the set of file blob hashes it
  anchors to plus the check revision; for an issue, its title, body and trusted comments. A
  decision (a dismissal, a deferral, a decline) stores the input; it re-opens only if the input
  differs (invariants 7, 12).
- A rejected proposal returns its findings to **admitted**, not to `open`: the work was wanted,
  this attempt was not, and the failed input is remembered against the proposal (§7.1).

### 6.3 Reports

Each round also stores a markdown report on its round row (the `report` column) for a person
to read. The database stores findings as rows; the report is the narrative around them. When a
check's delivery is `report`, the report is what the maintainer gets: an Activity item for each
round that surfaced new or reopened findings, and for every full LLM review. A newer one
supersedes the unread one for the same repo and check.

### 6.4 Admission

Lamplighter fixes what it is allowed to fix, and a person mostly looks at green. So the decision
that matters is not *how bad* a finding is but **whether it becomes work**. A round's session is
the wrong place for that: it sees one check, one scope, no backlog, and its independence is what
makes it a good producer. Admission is a second, adversarial step with the whole repo in view.

**Three tiers, cheapest first.** Each finding is judged once, when it is raised, and again only
under invariant 12.

1. **Rule.** The check's `admission` frontmatter, overridable per group and repo. `always` (or a
   matching `always_when`) admits with no session; `manual` defers with no session, so only a
   person can take it. A rule decision is recorded as `by: rule`, and the arbiter cannot overturn
   it.
2. **Arbiter.** Everything else goes to one arbiter session **per repo**, run after a batch of
   rounds settles (debounced like diff rounds), across all checks at once. It records one
   `decide(finding, admit | defer | decline, rationale, precedents[])` per candidate.
3. **Person.** At any time, on any deferred or declined finding: **take it** (admit), **no**
   (dismiss, with a reason), or re-judge. A person's decision always wins and becomes a precedent.

**What the arbiter reads**, and only this, through a read-only toolset:

- the candidates (title, body, check, category, anchor, severity, sensitive flag; later their
  source and its trust, §6.5) and each check's `lean`;
- the repo and group **policy** prose and `LAMPLIGHTER.md`;
- **precedents**: recent decisions on the same repo, check and category, then the group, then the
  fleet; a person's decisions first. It must cite the ones it relied on, so its rationale can be
  checked;
- what is **in flight** (admitted, proposed, open PRs) and the attention caps (§8.3);
- `read_file` / `grep` on the line, to judge how large a change would be. No write tools.

Its rationale is one or two sentences a maintainer would accept: *"Deferred: a third refactor of
`sessions/` while two are open; you deferred the last two in this module (d_81, d_93)."*

**What it may not do.** It cannot defer what a rule admitted, cannot admit what a rule made
manual, and cannot decline a `sensitive` finding: those it may only defer, with a reason, so a
person sees them. A decision is per finding; it does not edit, merge or re-word findings (dedup
stays in §6.1).

**When it is judged again** (invariant 12), a deferred or declined finding goes back to `open`
with a `reopen` decision by rule, and its repo's arbitration is queued:

- a round raises it again and its input changed, its check's revision moved past the decision, or
  the decision is older than the check's `cadence_days`;
- the arbiter put it aside, and the repo's or group's policy changed, or a **person** took or
  dismissed a finding in the same repo + check + category (a rule's deferral depends on neither);
- the check's effective `admission` or `lean` changed for the repo: its findings go back through
  the rules first.

Otherwise the decision stands, and a round that raises the same finding again leaves it as it is.
A deferral also names the condition it waits for, and is judged again when that condition is
met or its date passes, even if no round raises it (§6.6).

**Failure.** No inference, a timeout, a malformed answer: invariant 6. The candidates stay
`open` (dim under `manual` admission; otherwise the lamp keeps its colour and says it is judging), an alert is raised, and nothing is
admitted by default. A rule tier still works without inference.

**The lamp** counts admitted findings and findings in a fix; `open` ones only under `manual`
admission, where they wait on a person. Under `always` or `arbiter`, an `open` finding is being
judged: the lamp keeps its colour and says so (`judging`), so a deferral that comes back to be
judged again does not turn it yellow until the arbiter has spoken (since 0.22.0; until then
every open finding dimmed it). Deferred and declined ones are counted
in the lamp's tooltip, and the repo page lists them with their rationale, so *green* cannot be
reached by deferring quietly. The Repos grid shows the work left inside each dim or out lamp.

**Attention** (§8.3) is still enforced by the scheduler: admission says *what* is wanted, the
caps say *how much at once*. Admitted findings wait their turn; the arbiter is told the caps so it
does not admit a backlog that would take months to drain.

### 6.5 Sources: issues and feedback (future)

**Not in 0.8.0.** What is in: findings carry `source` (always `round` today) and `source_ref`,
and a full round retires only what rounds raised, so a later source's findings are not swept as
*gone* by a check that never raised them. The rest of this section is the design to build on.

A finding has a **source** and a **source ref**. Rounds are one source; two more feed the same
store, the same arbiter and the same fixers.

**Forge issues** (GitHub, Gitea; bare git has none). Per repo or group:
`issues: { mode: off | labelled | all, label: lamplighter }`, default `labelled`. They are polled
with the repo (webhooks when they can arrive). An **intake** session, one per issue and input,
restates the issue as zero or more findings: a check, a category, an anchor where it can find
one, and a body in its own words. The intake session can read the code; it cannot admit, decline
or fix (invariant 11). Only a defect becomes a finding (invariant 14): an issue that asks for a
feature, a new behaviour or a redesign yields none, and intake records why it dropped it. An
issue it cannot place under a check is dropped the same way, with *"unclear"*.

- **Identity.** An issue-sourced finding's fingerprint is its source ref (`#42`, plus a
  sub-index when an issue yields several), not its check, so re-classifying it to another check
  keeps its identity, decisions and history. Its input is the hash of the title, body and
  trusted comments: an edit re-judges it, a 👍 does not.
- **Trust.** The author's permission on the repo, read from the forge: `maintainer` (write
  access), `outsider` otherwise. An outsider's issue is never admitted by rule: it always goes to
  the arbiter, flagged, and invariant 13 holds for both kinds.
- **Closing the loop.** A proposal addressing an issue-sourced finding says `Refs #42` in its
  PR body (or `Fixes #42`, per policy). Commenting on the issue (a decline's rationale, a deferral)
  needs *issues: write* on the token, which v1 deliberately lacks, so it is a per-group switch,
  default off. An issue closed on the forge makes its findings `gone`.
- **Sensitive.** An issue on a public repo is already public; a security finding it yields still
  follows §9.1 for the fix.

**Feedback**: a person or a client asking from inside Lamplighter.

- **A request**: *"make the settings page validate the URL"*, from the repo page, the chat or the
  admin MCP (`submit_feedback(repo, text)`). It goes through intake like an issue. From a person
  in the UI or the chat, it is admitted by rule (a person asked). From the MCP it goes to the
  arbiter, since the MCP cannot decide (invariant 9).
- **A judgement on a finding**: *take it*, *no, because…*, *not this one, but the pattern is
  right*. That is a decision with a reason, and it becomes a precedent. There is no separate
  feedback store: the decision log is it.

### 6.6 Not now, until (D13)

**Built in 0.20.0.** Two parts stay future: a dedup call as a way to group questions
(they are grouped by check, category and wording, and the arbiter is given the fleet's recurring
questions word for word), and the optional `lockfile-refresh` finding. The sweep runs every
5 minutes from the scheduler's tick (`admission/until.ts`), not from hooks in each path that
moves a finding: landings, gone sweeps, dismissals and rejected fixes all reach it the same way.

**Why.** A review of the *Not now* list on yunderalabs (2026-12-14: 202 findings, 10 repos)
against what was fixed (367) found the arbiter's reasons mostly sound on the day it gave them,
but nothing came back to them afterwards:

- **About 60 deferrals named a condition that was then met**, for example *"once the transaction
  fix lands"* or *"once the backlog clears"*. Fleet-wide only 6 findings were still admitted, and
  most of the fixes they waited for had landed. None of §6.4's triggers fires on "the thing I was
  waiting for happened".
- **Bugs found inside other findings were never raised.** A refactor finding showed that dotfile
  paths came back wrong; another showed a scripted record losing its `target`. The arbiter wrote
  *"raise it as its own finding"*, and nothing could.
- **About 7 duplicates outlived their twin.** *"Same as f_x, which is admitted"* stayed in *Not
  now* after f_x was fixed.
- **About 12 dependency bumps were lockfile refreshes**, because the declared range already
  allowed the target. They were deferred, not declined, and would sit there forever.
- **The same choice was deferred repo by repo.** CI on pull requests was deferred on 8 repos, a
  non-root image on 6, base-image and package pins on 6. Each was deferred as "the maintainer's
  call", which nobody was asked to make.
- **Reasons went stale.** A stored XSS was deferred because *"the API is unauthenticated
  anyway"*, and the authentication fix landed later.
- **The bugs check's `lean: defer` turned into "it changes behaviour, so defer".** A fix for a
  defect always changes behaviour. 27 bug findings were set aside, while 7 were fixed.

**1. Every deferral names its condition.** The arbiter's `defer` carries an **`until`**, and a
`defer` without one is refused by the tool, so the arbiter has to give one in the same session:

| `until` | Means | Judged again when | Hook |
|---|---|---|---|
| `{ lands: [ids] }` | it waits for other findings' fix (the two would conflict, or one changes what the other must do) | every cited finding is `fixed`, `gone` or `dismissed`, or its proposal is rejected | delivery, where a proposal ends and a finding changes state |
| `{ capacity: true }` | it is wanted, but not on top of the current backlog | the repo's backlog moved since the deferral (a proposal ended, a finding settled, a person resolved an item) and it now has nothing admitted or proposed and is under its attention cap (§8.3). Findings a failed fix blocked are not backlog: they wait on a person (since 0.21.3; before, one blocked finding held every capacity deferral of its repo to the backstop date, and the backlog was looked at once a day) | the scheduler tick that already runs `fixGate` |
| `{ person: { question, options[], recommended, why } }` | a choice between behaviours that only a person makes (invariant 14) | a person answers (2) | the UI, the chat |
| `{ date }` | anything else, and every deferral as a backstop | the date passes. Alone (since 0.23.0, R6), only if the finding's input or its check's revision moved since the decision: judging the same facts again moves a lamp for nothing. As the backstop behind another condition it fires on the date | a daily sweep |

- **The date.** Every arbiter deferral gets a `date`, by default the check's `cadence_days`
  capped at 30. It is a sweep, independent of rounds: today a decision's age counts only when a
  round raises the finding again (§6.4). A deferral that waits only for its date is not revived
  by age, neither by the sweep nor by a round raising it again after the cadence: only a changed
  input or check revision brings it back (since 0.23.0).
- **Reopening** goes through the existing `reopenHeld`. The `reopen` decision's rationale names
  the met condition (*"f_x landed"*), and the arbiter sees the old deferral as a precedent marked
  *condition met*. Deferring again on the same grounds then has to say why, as the old rationale
  must be accepted by a maintainer (§6.4).
- **Rule deferrals keep their own conditions.** `manual` is `until: person` with no question.
  For a `cve` finding with no fix yet, the condition is the advisory, which a detector re-raise
  already notices.
- **What the arbiter cites can revive a finding.** If a finding the deferral cites, in its
  rationale or its precedents, changes state, the deferral is judged again. This catches *"the
  API is unauthenticated"* once the authentication finding is fixed. The ids are already in the
  decision row: `precedents`, plus the `f_…` ids in the rationale.

**2. Waiting is not the same as needing a person.** *Not now* splits in two:

- **Waiting** (`lands`, `capacity`, `date`): silent, as today. These come back on their own.
- **Needs your call** (`person`): the arbiter writes the question and two to four options, such
  as *"exit when the UDP bind fails (it becomes a crash loop under `restart: unless-stopped`), or
  report the responder in /api/status"*. These are the trade-offs between behaviours that
  invariant 14 sends to a person. It also names the option it **recommends**, word for word one
  of them, with a sentence on why: the UI shows it first and highlighted, so accepting the default
  is one click.
  - **Where they show.** On the repo page, as its own *Your call* card after *Needs you*,
    apart from items that wait on a person. On Activity (*Action needed*), as the fleet's *Your
    call* list, answerable there. They are **not** inbox items, and they spend no attention
    (invariant 8, §11.1).
  - **What an answer does.** Picking an option **takes** the finding with that option as its
    `guidance` (the column a retry note uses, §3 invariant 7), so the author and the validator are
    told what was chosen. The other answers are *no* (dismiss, with the reason) or *something else* (take,
    with free text).

**3. Ask a fleet question once.** The same `person` question on several repos is one question:

- **Grouping.** Questions with the same check and category, and questions a dedup call (future)
  judges equal (*"add a pull_request trigger to CI?"*), are grouped across repos.
- **Answering for a group.** The answer offers a scope: this repo, its group, or the fleet. A
  group or fleet answer takes or dismisses every grouped finding with the same guidance. It is
  recorded as a person's precedent at that level, and it offers a line for the group policy, so
  later findings are admitted or declined against it without asking again.
- **Precedents spread wider.** A person's take or dismissal today re-judges what the arbiter put
  aside in the same repo, check and category. Here it reaches the same check and category across
  the group, because a person's judgement on a category is rarely about one repo.

**4. A lead, not a finding (invariant 11).** The arbiter still never records a finding. Its
`defer` or `decline` may carry a **`lead`**: a check, a category, an anchor, and a claim in one
sentence, such as *"dotfile paths lose their leading dot in Stat and listing"*.

- **What a lead starts.** Lamplighter queues a **probe**: a diff-sized round of that check over
  the anchor's files, with the claim as its brief. The check's own producer then raises the
  finding or does not. Probes run in the foreground tier (§8.2), since a person's arbiter asked.
- **How the result is linked.** A finding a probe raises has `source: 'lead'` and
  `source_ref: <the parent finding>`, using the columns §6.5 already added. It goes through
  admission like any other.

**5. Duplicates and no-op bumps.**

- **Duplicates follow their twin.** *"Same as f_x"* becomes a `decline` with **`duplicate_of`**,
  and the duplicate follows its twin:
  - twin `fixed` → duplicate `fixed`, with the same proposal;
  - twin `gone` → `gone`;
  - twin `dismissed` → `dismissed`, citing the twin's decision.

  If the twin's proposal is rejected, the duplicate stays declined, because the twin is admitted
  again and still carries the work. A duplicate whose input then changes is a finding of its own
  again (invariant 7).
- **No-op bumps are not raised.** The `deps` detector does not raise a bump that the declared
  range already allows, because only the lockfile would change. A vulnerable version inside the
  range is `cve`'s job. At most one `lockfile-refresh` finding per repo per cadence may stand for
  all of them, if a group wants refreshes at all.

**6. Leans that fit the scope.** Invariant 14 already says a defect shown by a reproduction is
in scope. So:

- **The `bugs` check moves to `lean: admit`.**
- **The arbiter's prompt says the rest plainly.** *"Changes behaviour"* is no reason to defer a
  defect's fix. *"The fix must choose between behaviours"* is, and that is an `until: person`
  with the choices written out.
- **The `build` check's repeating categories become fleet questions (3)**, not per-repo
  deferrals. These are `missing-ci`, a container running as root (`dockerfile-issue`) and
  `unreproducible-build` pins.

**7. Measuring it** (§11.4, per check):

- ***Not now*** **by `until` kind**, with its median age.
- **Met, not judged**: deferrals whose condition is met but which have not been judged again. It
  should read zero; anything else is a bug.
- **A lean warning.** §11.4 already counts findings a person *took* after admission set them
  aside. Above a threshold, the page suggests moving that check's lean toward `admit`.

**Storage.** One append-only migration:
- `decisions.until`: JSON, null for every decision that is not a deferral or a decline;
- `findings.duplicate_of`;
- a `lead` JSON on the decision;
- `findings.source` accepts `lead`.

Existing deferrals get `until: { date }`, dated from their decision plus the check's cadence. The
first sweep then judges all of them again once, which is what the review above asked for.

---

## 7. Proposals (the workshop)

### 7.1 Lifecycle

```
drafting → validating → ci → ready → (awaiting approval) → submitted → landed | rejected
                      ↘ failed (with reason; remembered against its input)
                              ↘ failed (CI red where the base was not)
                      ↘ held (sensitive fix on a public repo, before anything is pushed; a person delivers or rejects it)
                      ↘ reported (delivery `auto` judged it an overhaul; nothing is delivered)
                                     ↘ stale (the line moved: a push could not be replayed, or a branch no longer fast-forwards)
ready → landed (delivery `push`) → reverted (a person undid the push)
```

### 7.2 Authoring

1. The backend creates a worktree from the mirror at the round's commit:
   `/DATA/work/<proposal-id>`, on a local branch `lamplighter/<kind>/<slug>-<yyyymmdd>-<id6>`.
2. One agent session, on whichever driver is configured, gets the workspace toolset on that
   worktree (§10), the findings (**admitted** ones only, §6.4), the check's prompt, the policy, the repo's `CLAUDE.md`/`LAMPLIGHTER.md`, and the
   commands it may run. It edits files and may run the repo's build/tests to iterate. It
   **commits nothing**. The backend commits, so authorship and the trailer are not up to the model.
3. Bounded: a round count and a wall-clock cap. A session that ends without a diff is `failed`, not
   retried in a loop.

### 7.3 Validation

Run after the authoring session, as separate steps:

Cheapest first, stopping at the first failure; the confirming round comes last because it is the
only step that costs tokens. **v1 mode** (no sandbox): step 1 is skipped, step 2 runs the
built-in detectors only, and the model has file tools, so a `cve`/`deps` fix cannot refresh a
lockfile.

1. **Mechanical.** The repo's commands (`LAMPLIGHTER.md` → `sandbox.test`, else detected: `npm test`,
   `python -m pytest`, `go test ./...`, `cargo test`) on base and on the proposal, each side in a
   **fresh** sandbox (`mise install`, the install steps, then each command): the fixer's own green
   runs do not count (invariant 2). The commands and the image are read from the **base**, so a fix
   cannot change how it is judged. Anything that passed on base must pass on the proposal. Base
   results are cached per `(repo, sha, command, image)` (`command_runs`); red on base does not gate
   but is reported; a head failure is re-run once to rule out a flaky test.
2. **Cross-checks.** The proposal's own check's detectors and the `cve` detectors, whatever the
   kind (a refactor can pull in a dependency), on base and on the proposal. An addressed finding a
   scanner raised must be gone from the proposal — for a CVE, the deterministic proof — and the
   proposal may not raise anything the base did not. A registry hiccup in a built-in never fails a
   proposal (invariant 6): a package the registry could not answer for counts neither as new nor
   as proven fixed and is named in the step's notes (since 0.15.1); a detector that cannot run at
   all skips this step.
3. **Confirming round.** A fresh session runs the same check at `diff` scope on the proposal.
   The addressed findings must be gone and no new finding may appear (invariant 3).
   **Repair turn** (since 0.13.0, `schedule.repair_turns`, default 1): when this round records
   problems, a test regressed in step 1, or a scanner reports something the change introduced,
   the proposal does not fail at once. The author gets one more session on top of its own commit,
   told exactly what was objected to, and the whole validation runs again on the result. Most
   rejections are one wrong line in an otherwise good change; this turns them into a second
   commit instead of a lost attempt. A scanner that still reports what the change was meant to fix
   (a hard vulnerability, a major upgrade) gets no repair turn.
4. **The repository's CI** (D11, `ci` in config, built 0.9.0). Lamplighter pushes the proposal's own
   branch (`lamplighter/<check>/…`; state `ci`) and reads, once a minute, what the forge reports on
   that commit: GitHub check runs and commit statuses, Gitea commit statuses. It runs none of the
   workflows. The same rule as step 1: a check **failing on the proposal and not on the base** counts
   against it, and its branch is deleted (the CI's logs stay on the forge, linked from the reason); a
   check red on both is shown, not counted. The author then gets a **repair turn** of its own for the
   CI (as many as `schedule.repair_turns`, whatever validation used; `proposals.ci_repairs`), with
   the end of the failing jobs' logs (GitHub; annotations where the log is refused), and the result
   goes through the whole validation and the CI again. The turn is a queued author job, so it waits
   for a slot and the token budget, and the proposal stays in `ci` until then. With no turn left,
   the proposal fails. A green result is trusted only a minute after the push, so a
   workflow that starts late is not missed. Nothing reported within `ci.appear_min` (default 10)
   means the repository has no CI for the branch: it goes on as `none`. Still running after
   `ci.timeout_min` (default 120), an unreadable CI (a fine-grained GitHub token needs *Checks* and
   *Commit statuses*, read-only) or a branch that could not be pushed: `timeout` / `error`, and a
   person decides. Not on bare git (no CI to read). A sensitive fix on a public repository whose
   delivery is `pr` or `branch` is **held before** this step, so nothing of it is pushed; one with
   `push` delivery goes through it, under a neutral branch name (§9.1). For a repository to be
   gated, its CI must run on pushes to `lamplighter/**`, not only on the line or on pull requests.

   **The line's own CI** is read too, every ten minutes (a green commit three times, then no more):
   a workflow that runs on the line alone, an image build most often, never shows on a proposal's
   branch. Red, it is an alert on the repository (`ci.line`), said once per commit when a person
   marks it seen, and closed when the CI passes. Tested fixes still land meanwhile; untested ones
   under a standing answer ask a person again until it passes (§9.3).

   The branch stays while the proposal waits for approval; `pr` and `branch` delivery reuse it, a
   `push` delivery deletes it once the line is fast-forwarded, and a rejection deletes it (not over
   the MCP, invariant 9: there it is left).

The results go on the proposal (`validation.mechanical`, `validation.scan`) and into the PR body
as evidence: commands, base against head, durations; for a CVE, the advisories come from OSV, not
from the model. The CI result goes on `proposals.ci` and, when it passed, into the PR body with a
link per check.

**Auto-submit needs machine evidence**: the repository's CI passed (step 4), or, where it has no
CI for the branch (`none`) or the gate is off, its tests ran in the sandbox (step 1). A repo with
neither, or whose CI timed out or could not be read, validates without it, and its proposals are
**never auto-submitted**, whatever the switch says. One thing stands in for missing evidence, and
only where nothing ran at all: a person's standing answer for that repository (§9.3).

### 7.4 Batching

Many small cleanup PRs waste review time, so `batch: weekly` checks accumulate validated changes
per repo and submit one *cleanup* proposal (one commit per finding, so a reviewer can drop
one). `per-finding` is for things that must not wait (CVE, major bump) or must not be mixed with
anything else (security).

**v1:** not built. No check reads `batch`, there are no weekly cleanup proposals, and each
proposal is delivered on its own. See [implementation.md §7](implementation.md#7-next).

---

## 8. Scheduling

### 8.1 Triggers

| Source | How | Produces |
|---|---|---|
| GitHub | org/repo webhook `push` on the line → `POST /hooks/github/<forge>` (HMAC verified) | `diff` rounds of every check with `diff` in its scopes |
| Gitea | org/repo webhook `push` → `POST /hooks/gitea/<forge>` | same |

**Behind AppShield (the store listing) webhooks cannot arrive:** the store opens no webhook path
through the gate (`appshield-wiring`; the only open path is the `/status` probe), so a Yundera
box relies on polling. The receivers stay for deployments that route `/hooks/*` to the backend
themselves.
| bare git | `git ls-remote` poll per repo, interval from settings (default 15 min) | same |
| rotation | the scheduler tick | `full` rounds, stalest first (§8.2) |
| request | a person, the chat, or MCP `request_round` | goes to the front, like Touchstone's requests |
| forge events | PR/branch status poll | proposal state changes, cleanup |

**Debounce:** pushes to one repo within `debounce_min` (default 2) coalesce into one diff round
covering the whole range. Since 0.13.0, diff rounds other than `security` and `cve` also wait
for `quiet_min` (default 30) without a push: a release or a run of landed fixes is one round per
check, not one per push. Commits matching invariant 4 are dropped before they are queued.

### 8.2 One queue, tiers

Touchstone's model, copied. **Foreground** first (what a person asked for, FIFO), then
**background** by tier:

1. `cve` / `security` diff rounds (new code, possibly new holes)
2. proposals: authoring and validation of what rounds already found (and a repo's arbitration)
3. other diff rounds
4. full rounds whose check revision moved
5. full rounds that are past their cadence, stalest first

Fixing comes before finding more (since 0.13.0; until then diff rounds came first). With the
budget tight, a check's backlog drains instead of growing with every push.

### 8.3 Budget

At 200 repos × 13 checks, a weekly full pass alone is 2,600 rounds a week. The budget, not the
cadence, sets the pace:

- **model tokens per hour** (rolling, `schedule.tokens_per_hour`, default 5,000,000, since 0.14.0;
  until then `sessions_per_hour` counted sessions): usage (tokens in and out, cost, wall time) is
  recorded per session and per proposal (Touchstone's `onUsage`), and background agent work
  waits while the last hour's tokens reach the budget. Tokens rather than sessions, because
  sessions differ by an order of magnitude (a short review against a fix with a repair turn),
  and tokens are what the backend's quota and cost follow. A session whose driver reports no
  counts is charged a fixed 250,000 (an `openai` or `text` session whose backend sends no `usage`
  is recorded as zero and charged nothing). The check is made when a job starts, and a started job
  runs to its end (author, validation, repairs), so an hour can overshoot by one job. Hourly
  rather than daily, so a backlog drains steadily instead of in one burst that hits the
  backend's own rate limit. The default is about twice the busiest hour measured on a small
  fleet (2.3M); a fleet that keeps hitting it raises it.
- **slots**: concurrent sessions against the shared backend, a configured number bounded by its memory (each
  `claude -p` is ~400 MB). **v1:** `schedule.slots`, default 2; background work stops at the token budget, requests do not.
- **attention**: max open activity items per repo, max pushes/PRs/branches per rolling hour across
  the fleet (`schedule.deliveries_per_hour`, default 2). An auto-submit held back by the hourly cap
  waits ready, and the tick delivers it once the hour allows; since 0.22.1 it raises no
  `proposal-ready` item while it waits (it needs no one: those were half the week's approval
  items), only once something else stops it (a failed push, no way to push). No new proposal
  starts on a repo at its item cap. Since 0.11.0 the cap counts only what **waits on
  a person**: `proposal-ready`, `pr-open`, `branch-open`, `held` and the repo's alerts. A
  `pushed` item is a record of what already landed (with Revert), and a report is reading: neither
  holds the next fix back. Before 0.11.0, six "Pushed to main" records stopped every armed,
  auto-submitted check on a repo with nothing for a person to decide.
  Since 0.11.1 a fix held back at a round's end is not left for the next round: every scheduler
  tick asks the same gate again for each check with eligible admitted findings, so resolving an
  item, a proposal ending or arming a check starts the fix within a tick. After a failed attempt
  that blocked nothing (an infra failure, the line moved), the sweep waits 30 minutes before
  trying that check again, so an outage does not become an attempt per tick.
- **detectors are cheap**: rounds with `agent: none` (deps) or detector-only fast paths do not
  draw on the token budget, so they can run fleet-wide daily.

---

## 9. Delivery per forge, and the sensitive path

| Mode | GitHub | Gitea | bare git |
|---|---|---|---|
| `report` | activity item only | same | same |
| `branch` | push `lamplighter/…` to origin | same | same |
| `pr` | branch + PR, label `lamplighter` | branch + PR, label `lamplighter` | **not available**, falls back to `branch` |
| `push` | fast-forward the line | same | same |
| `auto` | per fix, as the validator judges it (§9.2): `push`, `pr`, or a report | same | `push`, `branch`, or a report |

- **`push` is fast-forward only**, onto the tracked line, and every push has a **Revert** action in
  Activity (which is itself a proposal, so it is validated too). **v1:** Revert is not a proposal
  and is not validated: `revertPush` commits a `git revert` of the pushed range on top of the line
  and fast-forwards it directly, then reopens the findings.
  When the line moved while a push waited (another fix landed, a person pushed), the fix is
  **replayed on the new head** rather than thrown away (since 0.12.2): its commits are
  cherry-picked, and a clean replay goes through the repository's CI again, then on to
  auto-submit or approval. A replay that conflicts, or a fourth one, leaves the proposal stale
  and its findings get a fresh attempt, unblocked.
- **Branches are Lamplighter's to clean**: deleted when the PR is merged or closed, or when a
  `branch` item is resolved in Activity. Only branches under `lamplighter/` can be deleted by the
  client at all.
- **Bare git approval**: for `branch` delivery on a bare remote, the Activity item carries a diff
  view and a **Merge** action (typed confirmation) that fast-forwards the line if it still can,
  and otherwise reports that the line moved and offers a rebase proposal.
- **Commits** are authored as `Lamplighter <bot address>` with trailers
  `Lamplighter-Round: <id>` and `Lamplighter-Check: <kind>`.

### 9.1 Sensitive findings

A finding is **sensitive** when its check says `sensitive: always` (security), or
`when-reachable` and triage rated it reachable (cve). On a repo the forge reports as **public**:

- No PR, issue, comment, branch name or commit message on the public remote describes it.
- **GitHub**: the proposal is delivered into a **private security advisory** (draft GHSA with its
  temporary private fork), if the token can. Otherwise, as on the others:
- **Gitea / bare git / no advisory permission**: the proposal is held in Lamplighter as a
  validated patch and a local branch. Activity offers *download patch* and, with typed confirmation,
  *push with a neutral message* (e.g. `chore: maintenance`), which is a person's decision to make.
- On **private** repos sensitive findings follow normal delivery, but are still flagged
  `sensitive` in Activity and the MCP.
- Visibility is re-read from the forge before every delivery. A repo that went public since the
  round was queued is treated as public.

**v1:** only `sensitive: always` exists (`never | always`); `when-reachable` is not built, so a
cve finding is never sensitive. There is no GitHub advisory (GHSA) delivery. Since 0.12.0 a
sensitive proposal on a public repo whose delivery is `push` goes the usual way (CI gate,
auto-submit) under a neutral branch name and `chore: maintenance`, and is fixed on the line within
minutes; with `pr` or `branch` it is **held**, on every forge, and a person delivers it with one
click (neutral title and message) or rejects it. See [implementation.md §7](implementation.md#7-next).

### 9.2 Delivery `auto`

*Built 2026-12-12.* The maintainer picks one mode per check, but how a fix should land depends on
the fix: a stale sentence can be pushed, a fix that picks between two behaviours wants a reviewer,
and a fix that rewrites a subsystem is not maintenance at all. With `auto`, the proposal is written
and validated as any other, and the **validation session**, which did not write it (invariant 2),
also judges how it lands, with `judge_landing` before `finish`:

| verdict | when | lands as |
|---|---|---|
| `push` | a simple to medium change with nothing for a person to decide | `push` |
| `review` | it makes a design decision (an API, a format, a dependency, a behaviour, a trade-off), or the validator is unsure | `pr` (`branch` on bare git) |
| `report` | a big overhaul: it reshapes modules or changes the architecture | not delivered: a report in Activity |

- The proposal's `delivery` stays `auto` until validation accepts the change; it then becomes the
  mode the verdict resolved to, and the verdict, its reason and the diff's size are kept on the
  proposal (`proposals.landing`). From there the fix goes the way of that mode: the sensitive hold,
  the CI gate, approval or auto-submit (`auto_submit` still decides whether a person approves).
- **The size cap**: a `push` verdict on a diff over `AUTO_PUSH_MAX_LINES` (300) changed lines or
  `AUTO_PUSH_MAX_FILES` (15) files, lockfiles not counted, becomes a review. The validator judges
  "simple to medium"; the cap makes sure a misjudgement never fast-forwards a large change. No
  verdict counts as a doubt, so a review. The why goes into the Activity item and the PR body.
- **A `push` that follows a person's note** is judged too. The person's decision may allow what the
  check does not (code under `docs`, a behaviour the README promised), and they chose what to do
  without reading how it was done. `push` leaves the fix as it is, with no size cap, since the
  operator already chose push; anything else, a missing verdict included, sends it to `pr`
  (`branch` on bare git). It is never a report: a person asked for it.
- **An overhaul** ends the proposal `reported`: nothing reaches the forge, its findings return to
  admitted and blocked until their input changes (so the same overhaul is not written again every
  round), and a `report` item in Activity carries it, linked to the proposal and its diff. A person
  **marks it seen** (the findings stay known work), **dismisses** it (its findings are dismissed,
  until their input changes), or **retries** the findings from the repo page to have it written
  again. A report item does not count toward the attention cap.
- In the in-repo file (§5.4), `auto` ranks between `pr` and `push`: a repository may narrow the
  operator's `push` to `auto`, or `auto` to `pr`, never `auto` to `push`.

### 9.3 Standing answers

*Built 2026-12-28 (0.25.0).* On a repository where a person approves every fix nothing could test,
the asking is noise. A **standing answer** is that person's answer to one recurring reason for
asking, on one repository, applied until it is withdrawn (`standing/`, table `standing_answers`).
Nothing reads the fix to guess what the person would click, and nothing switches by itself.

| Reason | With the answer | Never covered |
|---|---|---|
| `untested`: neither CI nor tests ran on the fix (§7.3) | pushed without asking, at the pace of the hourly delivery cap | CI that failed, timed out or could not be read |
| `failed-fix`: a fix failed and its findings are blocked | retried **once** per input, then the alert is marked seen | a fix a person rejected or reverted, an overhaul |

An answer never spreads to another reason or repository. Questions (§6.6) are not covered.

- **Giving one** is a person's (invariant 9): *Approve, and always on this repo* beside Approve, from
  the first time, which also releases the untested fixes already waiting there; *Always retry once
  here* on a blocked alert; or the chat, with a typed confirmation. After 5 plain answers in a row
  for one reason on one repository, Lamplighter **offers** to take over. After a no, it offers again
  only after 20 more. A rejection, a revert or a withdrawal starts the count over.
- **It replaces missing evidence, nothing else.** An untested fix still asks when its check does not
  auto-submit, its delivery is not `push`, the repository's own file requires approval (§5.4), the
  diff is over the size cap of §9.2, or it is sensitive and the repository is not private. With
  auto-submit on, the item says which.
- **It pauses while the line's CI is red** (`repos.line_ci`, read by the watch of §7.3) and resumes
  by itself when it passes. It follows the CI, not the alert: marking `ci.line` seen does not resume it.
- **Reverting** a fix that was pushed under one withdraws it, and Activity says so. *Ask me again* on
  the repository page withdraws it too, as may the MCP. There is no expiry.
- **What went out under it stays visible**: the pushed item says nothing tested the fix, and the
  repository page lists the answer, who gave it, when, on which fix, and every fix pushed under it.
- **CI ends the question for good**, so it is offered beside the button: *Set up CI here*, or *Run CI
  on Lamplighter's branches* when workflows exist but report nothing on them. It admits a `build`
  finding asking for a run on pushes to `lamplighter/**`; a `pull_request` trigger alone would not
  do, since a fix delivered as a push is a branch with no pull request. The arbiter's own question
  about CI (§6.6) and the `build` check's fixes ask for the same.

---

## 10. Inference and the workspace

There is no worker of Lamplighter's own. Inference is a shared endpoint configured in Settings
(seeded from `LAMPLIGHTER_INFERENCE_*` on first boot, written back to `config.yaml`), and the
repository reaches the model only through the **workspace toolset** of one session.

**A session** (a review round, a fixing session, or a validation session) is:

1. a detached `git worktree` of Lamplighter's bare clone, at one commit, under `/DATA/work/<id>`;
2. a random token, alive for the session's timeout plus ten minutes, held in memory only;
3. one driver call; then the worktree is removed and the token forgotten.

**The toolset** (`tools/workspace.ts`), identical for every driver:

| Tool | In | What |
|---|---|---|
| `list_files(glob?)`, `read_file(path, start_line?, end_line?)`, `grep(pattern, glob?)` | all | read the worktree |
| `git_log(limit?, path?)`, `git_diff(path?, stat?)` | all | history; the session's diff range (diff review, validation) or the fixer's own edits |
| `record_finding(category, anchor, title, body, severity, existing_id?)` | review, validation | `existing_id` is how the model links a repeat (the semantic half of dedup) |
| `write_file(path, content)`, `delete_file(path)` | fixing only | the only way code changes without a sandbox; with one, `run` can change files too |
| `run(command, timeout_s?)` | review, fixing, validation, with the sandbox only | a shell command at the repository root (§10.1) |
| `decide(finding_id, decision, rationale, precedents?, until?, duplicate_of?, lead?)` | arbiter only | one admission decision per candidate (§6.4, §6.6) |
| `judge_landing(landing, why)` | validation of an `auto` delivery, or of a `push` that follows a person's note | how the fix lands: `push`, `review` or `report` (§9.2) |
| `finish(summary)` / `cannot(reason)` | all | end the session; a fix's summary becomes the commit and PR text |

Paths are resolved inside the worktree and `.git` is refused (Touchstone's `checkRel`).

**Three drivers** (`inference/`), one interface:

- **`claude-code`**: `query_claude` over MCP, `via: beacon` (wrapped in the aggregator's `call`
  tool, with `__beacon_timeout`) or `direct`. The backend is agentic and has a shell, so the prompt
  ends with an HTTP section: `POST <public_url>/api/v1/ws/<tool>` with `x-session-token`, plain
  text back. The same tools are also served as MCP at `/api/v1/mcp/workspace` (token in the
  arguments) for a backend that would rather speak MCP. `public_url` must be reachable *from the
  backend*: `http://lamplighter-backend:8080` on `pcs`, `http://localhost:8095` for the local
  host-networked claude-code.
- **`openai`**: any OpenAI-compatible `/chat/completions` with function calling. Lamplighter
  offers the tools as functions, executes each call in-process, and loops until `finish`, an
  answer with no tool call (one nudge), the round cap or the clock.
- **`text`**: the `openai` loop for an endpoint that is text in, text out — first of all
  claude-code-container's OpenAI API, used where its MCP endpoint is off. The tools are described
  in a system message; the model ends each answer with a fenced `tool` block (a JSON array of up
  to eight calls), and Lamplighter answers with `<result>` elements. The backend needs no route
  back to Lamplighter. Each request also narrows Claude Code through that API's own body fields
  (`permission_mode: default`, its own tools disallowed), so repository content cannot steer it
  into a shell or the box's other MCP servers. Every turn is a fresh `claude -p`: slower per turn
  than the agentic driver, and the transcript is resent each time.

**Failures are the backend's, not the repo's** (invariant 6): unreachable, refused credentials,
a dead login (claude-code answers "Failed to authenticate…" as ordinary text, which the driver
recognises), a timeout, or a session that ended **without a single workspace call** (the
callback URL is wrong) all make the round `blocked` and open one deduplicated alert. None of
them opens or closes a finding.

**Untrusted code:** v1 runs nothing from the repository. Running it is the sandbox's job (§10.1).

### 10.1 The session sandbox

Built in 0.7.0 (D8), `server/src/sandbox/`. Measured first in two spikes on holyhorse, 2026-11-25
([study-sandbox.md](study-sandbox.md) §9); its Docker tests (`LAMPLIGHTER_TEST_DOCKER`) run
against a real engine.

**Shape.** Every session, a docs round included, gets one container for its whole life. The agent
and its driver stay where they are (§10); the workspace tools run against the container instead
of a local worktree:

- Lamplighter drives it **from outside through the Docker API**: files in and out through the
  archive API, one `exec` per tool call. `read_file`, `grep` and `write_file` act on the
  container's filesystem, and `run(cmd)` (a shell) is one more tool. Nothing of Lamplighter's
  is in the image: it needs `/bin/sh` and nothing else.
- Lamplighter builds the copy-in tar itself, **owned by the sandbox user**: `docker cp` keeps the
  source uid, and with every capability dropped even root cannot write files it does not own.
- Tool calls use the archive API or `sh -c`, **never a login shell**: on an image whose profile sets
  up its toolchains, that costs 3.5 s per call against 0.35 s.
- The clone arrives as a `git bundle` of the host worktree's history, cloned inside, remote
  removed. At the end of a fixing session the change comes back as a binary patch
  (`git diff --cached --binary`, dependency folders excluded), is applied to the host worktree, and
  Lamplighter commits it there as before (invariant 1). The container and its volume are removed;
  any left by a crash are reaped at boot (label `lamplighter.sandbox`).
- Every sandbox session — review, fixing, confirming — has `run`; only a fixing session's changes
  are read back. One call is capped by `run_timeout_s` and the session's remaining time; its output
  is cut in the middle to what every driver returns whole.

**What keeps the token out** (the only thing it protects; repository code reaching the model is
not a threat it designs against, since the model already reads it):

- no environment from Lamplighter, no `/DATA`, no host bind of any kind, no Docker socket;
- a clone **with history** (`git log`, `git blame` are useful once there is a shell) and **no
  remote**; the token travels per command as `http.extraHeader` and is never stored in the
  mirror. A test asserts the sandbox's `.git/config` carries no credential;
- **its own Docker network, not `pcs`**, so a prompt-injected agent cannot call Beacon, claude-code
  or the admin MCP. Egress to the internet is allowed (installs, registries).

**Who holds the socket.** Not Lamplighter: the `lamplighter-docker` sidecar
(docker-socket-proxy), limited to the containers, exec, images, volumes and networks endpoints,
on a compose network with no route out, which Lamplighter calls with `dockerode`. Anyone who
takes over Lamplighter already has the tokens, so the proxy protects the host. It filters by
endpoint, not by request body: "named volumes only, never a host bind" is enforced by
`sandbox/spec.ts`, the one place every container is built, and its test.

**Isolation.** Plain runc: a fixed non-root uid, `--cap-drop ALL`, `no-new-privileges`, CPU,
memory, pids, wall-clock and log-size caps. Our VPS boxes have no `/dev/kvm`, so microVMs are out.

**Image and toolchains.** Resolved per repo, first match wins:

1. `LAMPLIGHTER.md` frontmatter → `sandbox: { image, setup, install, test }` (container-use's
   fields, plus the test commands; each a string or a list);
2. `.container-use/environment.json`;
3. `.devcontainer/devcontainer.json` → its `image` only;
4. group default, then the global default: the official **`buildpack-deps:bookworm`** (Debian,
   git, curl, CA certificates, a compiler and the libraries Node 26 and native modules need;
   `bookworm-scm` lacks libatomic, so Node 26 did not start in it) plus **mise**, which installs
   each toolchain on demand at the version the repo's own files name (`.nvmrc`, `engines`,
   `.python-version`, `go.mod`…). mise's static binary is copied once from its official image into
   the shared mise volume, so there is no image of our own. The fallback versions
   (Node: the version the repository's CI sets up with `actions/setup-node`, else `lts`; Python 3.12) are written into each sandbox's own `/tmp`, so `mise use -g` in
   one session changes nothing for the next. Cold, Node 22 took 36 s and Python 3.12 14 s; warm,
   1–2 s. mise checks the signatures or attestations of what it downloads. An install step that
   exits 127 on base and proposal alike (a command or library missing from the image) raises the
   `sandbox.toolchain` alert, closed by the next install that gets through.

The install step (`npm ci`, `pip install -r …` into `.venv`, `go mod download`…) is detected and
runs **lazily**: the prompt names it and the model runs it when it needs to; validation always
does. `setup` runs as the sandbox user (no root). A repo's CI workflows are never run.
All-in-one images (`codex-universal`: 43.7 GB, an hour to pull, root only, no licence) are
something a repo may name, never a default.

**Caches are volumes, not snapshots.** One shared volume for mise's toolchains and one per
ecosystem for the package manager (`~/.npm`, pip…), each handed once to the sandbox uid by a
helper with only `CAP_CHOWN`. Concurrent sessions share them: mise keeps lock files, and three
sessions installing the same Node at once all worked (one run). Past `cache_max_gb` (checked
daily) the package cache is emptied, the toolchains kept. `docker commit` is not used: it took 31
minutes on a large image under the containerd store, and it does not capture volumes anyway.

**Scanners and fix tools.** Detectors run in their **official images**, as the sandbox user,
against the session's volume mounted read-only, before anything is installed (so `node_modules`
and `.venv` are never scanned as the repo's own); the report is read from the container's output.
A SARIF snippet is never copied into a finding (a secret scanner's snippet is the secret). Fix
tools that call the package manager run **in the session container**, their static binary
copied from the official image into `/opt/tools`: `osv-scanner fix --strategy=relock` needs
`npm`. Measured: 23 vulnerabilities in acme-api, three bumps, tests green, re-scan clean.

**Failures** follow invariant 6: Docker unreachable, an image that cannot be pulled, a registry
down or a timeout make the round `blocked` and raise one alert. Head red where base was green makes
the proposal `failed`.

**Fallback.** `sandbox.enabled: false` (an install without the proxy, or an upgrade from 0.6)
keeps v1's in-process mode: nothing of a repository runs, image detectors fall back to built-ins,
and fixes cannot refresh a lockfile (invariant 10). Enabled but unreachable is not a fallback: the
round is blocked with an alert, so a broken proxy is not mistaken for v1.

**Where this stands.** It matches self-hosted CI runners (act_runner, the Forgejo runner, GitLab's
Docker executor, Renovate): a container per job, a small base, toolchains on demand, caches on
volumes. It is stricter than they usually are on privileges (no sudo, no capabilities, no token
in the job). It is one step below hosted coding agents (Copilot, Codex, Jules), which add a
**microVM** and an **egress allowlist**. Both are later hardening (§13), not prerequisites.

## 11. Activity, chat and MCP

### 11.1 Activity

One page: a flat list, newest first, in three tabs, with the system events underneath. Each row
names its repo, and a sensitive one is marked.

- **Action needed** (things awaiting a person): `proposal-ready` (approve / reject), `held`
  (deliver under a neutral message / reject), `pr-open` (link, close), `branch-open` (merge with a
  typed confirmation, close) and `alert` (mark seen; retry for a failed fix; a blocked-findings
  alert can also be **dismissed with a reason**, which dismisses its findings).
  Deferred and declined findings are **not** inbox items (they would spend the attention the
  arbiter saved); they live on a **Not now** list per repo and fleet-wide, each with its
  rationale and cited precedents, and *take it* / *dismiss* actions (§6.4). Since 0.20.0
  (§6.6) each shows what it waits for, and a deferral that waits for a person's choice is a
  question with options in **Your call**, under the repo's *Needs you* and on Activity, not
  counted against the attention cap.
- **Log** (open records, acknowledging is optional): `pushed` (revert, mark seen) and `report`
  (read, mark read; the report of an overhaul, §9.2, is marked seen or dismissed).
- **Resolved**: the items already settled, with how and why.
- **System events**: every round, finding change, proposal step, delivery, decision and alert.

**Where a person looks first is the lamp, so the lamp explains itself** (since 0.11.0):

- **Why not green.** Every dim, out or unlit lamp carries one line saying what holds it, and the
  one action that moves it: *attention cap: 6 items wait on a person (cap 5) → review them*;
  *5 findings blocked after a failed attempt (Nov 26: still reported zod) → retry now*; *a fix is
  waiting for the repository's CI → open it*; *check not armed → fix now*; *the last attempt
  failed (inference unreachable); the next one starts after 20:15 UTC → fix now*. It is computed by the
  same gate (`fixGate`) that decides whether a fix starts, so it cannot drift from what happens.
- **The check page** (`/repos/<repo>/checks/<check>`): the reason, the settings in force (and
  what the repository's `.lamplighter/` narrowed), the Activity items about this check, its
  findings (a failed fix's blocked ones marked as such), proposals and rounds. It is a filter on
  the same data, not a second inbox: resolving an item there resolves it in Activity.
- **The repo page** opens with **Needs you**: the repo's open items that wait on a person, against
  the attention cap, with their actions inline; records and reports fold underneath.
- An item's check is derived (a proposal's, a round's, a `job.<check>` alert's). A failed job's
  alert now belongs to its repo, so it shows there and counts toward that repo's cap.
- **An alert closes when its cause is gone** (since 0.19.1). A failed job's alert is closed
  (`recovered`) by the next tick once a job of the same kind on the same repo and check has since
  ended well; an inference alert once the backend answers a session again; a Docker one once a
  sandbox opens. Before, nothing closed them: stale alerts from a fixed bug held three repos at
  their attention cap. A failed fix's alert offers **Retry** (the check's Retry, which closes it
  as `retried`) beside **Mark seen** (its findings stay blocked until their code changes); every
  other alert and record is **Mark seen**, a round's report **Mark read**.

A merge, a rejection, a revert or a closed PR is stored next to what the model proposed
(Newsdesk's override log). The repo and group policy pages are to show recent overrides beside the
policy prose, so the operator can tighten the wording and watch the override rate fall. **v1:** not
built; overrides are recorded, but no page shows them. See [implementation.md §7](implementation.md#7-next).

Web push (as Newsdesk and Touchstone do) for: sensitive findings, CVEs, PRs opened, alerts.
**v1:** not built; nothing is pushed to a browser or device. See [implementation.md §7](implementation.md#7-next).

### 11.2 Chat

The administrator chat on the front page reuses the Touchstone/Newsdesk loop as it is: the
backend owns the loop and the tools, the model picks one tool per step, every step is a stored
row, bounded calls and clock. It has the MCP's tools plus the decisive ones (approve, merge,
push, revert, delete branch), each requiring a typed confirmation. **v1:** the chat-only tools are
`approve_proposal` (which delivers, so it is also how a proposal is pushed), `merge_branch`,
`revert_push` and `give_standing_answer` (`tools/admin.ts`). There is no separate push or delete-branch tool; branches are
deleted by delivery itself (§9).

### 11.3 Admin MCP

`/mcp/admin`, bearer-protected, announced by the `beaconify` sidecar. The tools, as in
`tools/admin.ts` (scope `both`: MCP and chat):

| Tool | Kind |
|---|---|
| `list_repos`, `get_repo`, `list_findings`, `get_finding`, `get_round_report`, `list_activity`, `get_proposal`, `get_schedule`, `get_quality(repo?, days?)`, `get_usage(repo?, days?)`, `list_checks` | read |
| `request_round(repo, check, scope?)`, `request_fix(repo, check)` | request: queued, never run inline |
| `retry_fix(repo, check, note?)` | the Retry button: findings a failed fix blocked are eligible again before their input changes (invariant 7 overridden for that check), then a fix is requested; a note goes to the next author as guidance for each of them |
| `retry_finding(id, note?)` | Retry (with a note) on one finding: admitted and in no proposal, so a note can still be added after a Retry until the fix starts |
| `dismiss_finding(id, reason)`, `reopen_finding(id)` | judgement on a finding, not on code |
| `list_not_now(repo?)`, `take_finding(id, reason?)` | judgement on a finding (§6.4). An MCP take is recorded `by: mcp`, never as a person's, so it sets no precedent. `submit_feedback(repo, text)` is future (§6.5) |
| `list_questions(repo?)`, `answer_question(id, answer, scope?)` | judgement on a question left to a person (§6.6): the answer is an option, free text or *no*; `scope` (`repo`, `group` or `fleet`, default `repo`) answers every finding grouped with it |
| `set_policy(group|repo, id, prose)`, `set_check_settings(global|group|repo, id?, check, settings)`, `set_standards(global|group|repo, id?, standards)` (§5.5) | configure |
| `add_repo` | registry |
| `list_standing_answers(repo?)`, `withdraw_standing_answer(id, reason?)` | read, and stop, a standing answer (§9.3). Giving one is chat-only, with a typed confirmation |

`reject_proposal(id, reason)` for an undelivered proposal. No approve, merge, push, delete or revert (invariant 9):
those are the chat-only tools of §11.2.

**v1:** `get_budget`, `get_policy`, `get_check`, `discover_repos`, `set_repo_group`, restore points
for the configure tools, and a read-only mode are not built. See [implementation.md §7](implementation.md#7-next).

### 11.4 Quality

How good each check's work is, over a window (1 to 365 days, default 30; the page offers 7, 30, 90 and 365), for one repo or the
fleet: the **Metrics** page, `GET /api/v1/quality?days=&repo=`, and `get_quality` (MCP and chat).
It is derived from rows Lamplighter keeps anyway (`quality/`), lamp changes aside. Per check:

- **Findings** raised in the window, by the state they are in now, and how many a **person
  dismissed** (the check raised what is not worth fixing) or **took** after admission set them
  aside (admission too cautious). An MCP judgement counts as a person's here.
- **Fixes** started in the window, by outcome: landed, in flight, **rejected** or **reverted** by
  a person, stale, and failed, split by why: **infra** (inference, sandbox or a restart: a blocked
  session, `interrupted by a restart`, `validation could not run`), **validation** (still objected
  after the repair turns), **CI**, or the **author** made no change. "Landed" is over the fixes that
  reached a verdict on the fix itself: infra failures and work in flight are left out.
- **First pass** (landed without a repair turn) and **repaired** (had a repair turn, and landed).
- **Followed up**: a landed fix one of whose added lines a commit *not* by Lamplighter (no
  `Lamplighter-Round:` trailer) changed or removed on the line within 7 days of landing, from one
  `git log -p` per fix on the mirror (at most 500 per report). Lines, not files: a release that
  bumps a version in a README the fix also edited does not count; rewriting the sentence the fix
  wrote does. It is a proxy for a person finishing or correcting the fix. A fix that only removed
  lines has nothing to rework; one whose mirror is missing is not counted either way. The page
  lists each followed-up fix with those commits, a sensitive one under its neutral title.
- **Tokens** (in + out) spent on review rounds and on fixes (author, repair and validation
  sessions), and fix tokens per landed fix. The arbiter's tokens are reported apart, since they
  belong to no single check.
- **Lamps** (since 0.22.0), per check and over every lamp in the report: **flips** (green to
  yellow) and flips per week, **time in green** (the share of the time lit, of the time lit, dim
  or out), and **time to green** (the median length of a yellow or red spell that ended green).
  These are the one thing here that is stored for the purpose: the scheduler compares every lamp
  with the last colour kept (`lamp_state`) once a minute and records each change
  (`lamp_transitions`, kept 365 days). A lamp's first sight seeds its colour without a change, and
  time before it is not counted. A steady fleet has flips near zero and time in green near 100%.

This is what the operator tunes check prompts and policy against, and the evidence for moving a
check's settings (armed, auto-submit, delivery) up or down.

### 11.5 Token usage

What the model spent, per day, as the backend reported it (Touchstone requirements §25): the top
of the **Metrics** page, `GET /api/v1/usage?days=&repo=`, and `get_usage` (MCP and chat).

- **One `usage` row per model call that does work**: every agent session (`drive`, `agent = 1`,
  the rows the hourly budget of §8.3 reads) and every chat answer (`agent = 0`, kind `chat`,
  outside the budget). A row names its `kind` (`round`, `author`, `confirm`, `arbitrate`, `chat`;
  rows from before 0.17 take it from their round) and keeps tokens in (fresh plus cache reads and
  writes), the cache split, tokens out, list-price cost, turns and models, as far as the driver
  reports them: `claude-code` from `_meta.usage` (claude-code-container >= 1.0.29), `openai` and
  `text` from each completion's `usage` (`prompt_tokens_details.cached_tokens` for cache reads).
  Probes are not recorded.
- **A call with no counts is a call, never zero tokens**: it is counted apart (`unreported`) and
  left out of the totals, since a zero would draw as a cheap day. Agent sessions on `openai` and
  `text` are the exception: a backend that sends no `usage` on any completion is recorded as zero.
- `usage/` buckets the window by UTC day, empty days included, split by kind, with totals, the
  ten costliest repos and checks, and `since` (the first row with counts). The page draws tokens
  in and tokens out as **two** stacked charts, never one with two axes (a day reads ~10⁶ in and
  ~10⁴ out). A repo filter leaves chat out.
- **Observation, not judgement**: nothing here reaches the scheduler; the budget keeps its own
  query over the same rows. Cost is list price, an estimate on a subscription login.

---

## 12. Storage and configuration

- **SQLite** (`better-sqlite3` with plain SQL migrations in `db/migrations.ts`; drizzle was not
  needed at this size) for repos, groups, rounds, findings,
  dismissals, proposals, activity items, events, usage. Touchstone dropped findings-as-rows. Here
  they are the product, and dedup, lifecycle and dismissals are relational. better-sqlite3 has
  glibc prebuilds for amd64 and arm64, so the image stays Debian-slim without node-gyp.
  Since 0.8.0 (§6.4): findings carry `source` and `source_ref`; a **`decisions`** table
  (`finding_id, decision, by, actor, rationale, precedents, input_hash, check_revision,
  session_id, at`) replaced `dismissals`, which migrated as `dismiss` by `user`. Findings open at
  the upgrade are simply *not judged yet*: the first arbitration of their repo judges them.
- **Files on the volume** for what a person edits or reads: `checks/*.md`, `policy/<group>.md`,
  round reports.
- **`config.yaml`**: read at boot. Live **controls** (armed, auto-submit, budget, caps) write back
  into it, as Touchstone does since 2026-10-27, so the file always says what is running.
- One data root `/DATA`: `lamplighter.db`, `config.yaml`, `checks/`, `repos/` (bare clones, a
  cache that can be re-fetched) and `work/` (live session worktrees). Round reports are rows.
  **v1:** group and repo policy are rows edited in the UI, not files.
- **In the repository** (§5.4, since 0.10.0): `.lamplighter/config.yaml`, which narrows the
  settings above for that repo, and `.lamplighter/checks/<kind>.md`, its guidance for a check.

---

## 13. Open questions

1. **Sandbox hardening, later** (§10.1): an egress allowlist (registries, GitHub, mise's sources);
   gVisor where a box can install it; a proxy that also filters request bodies, so "no host bind"
   does not rest on Lamplighter alone; an LRU for the caches instead of emptying them; fixes for
   ecosystems `osv-scanner fix` cannot relock (PyPI not tried); `setup` steps that need root.
2. **Concurrency at 200 repos** is `schedule.slots` against one shared backend; the claude-code
   container advises a ceiling (`check_status.recommendedMaxConcurrent`) that v1 does not read yet.
3. **Monorepos with submodules** (yundera-root, meta-root-v2): proposed rule is that each submodule
   is its own repo in the registry and the meta-root's pointer bumps are ignored. To confirm.
4. **Policy precedence** when the repo's `LAMPLIGHTER.md` and the group policy disagree. Proposed:
   the repo file wins, because it is reviewed with the code.
5. **Advisory API reach**: whether the fine-grained token can create GHSAs on every org in scope.
6. **Gitea version** in use, for the webhook payload and PR label APIs.
7. **Naming**: *lamp* / *round* are proposals; rename before M2 if they read wrong.
8. **Arbiter cost and cadence** (§6.4): one session per repo per settled batch is the guess; at
   200 repos it may need its own budget line, or a cheaper model than the producers.
9. **Priority among admitted findings**: today the scheduler takes them in age order. Should the
   arbiter also rank, or is that a second judgement that will drift?
10. **Issue comments** (§6.5): whether to request *issues: write* at all, and what a decline
    comment may say on a public repo.
11. ~~**Which issues are maintenance**~~: *decided 2026-12-14*, only defects; intake drops feature
    requests (invariant 14, §6.5).
12. **Deferral defaults** (§6.6): whether a 30-day cap on `until.date` is right for every check,
    or whether slow checks (`deps` majors, `supply-chain`) want longer. Also how often a
    `capacity` deferral may come back to the arbiter before it must become a `person` question
    instead of being deferred again.
13. **Fleet answers and policy** (§6.6, 3): whether a group or fleet answer writes its line into
    the group policy itself (shown to the person first), or only stands as a precedent the
    arbiter cites.
