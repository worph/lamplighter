# Lamplighter

**A self-hosted maintainer for a fleet of repositories.** Lamplighter keeps every repository it is
given up to standard without changing what it does. It corrects what has decayed or was never
right: stale docs, vulnerable or aging dependencies, dead code, unsafe patterns, complexity over a
threshold, missing tests and CI, real bugs. It leaves the product as it is: same features, same
interfaces, same intended behaviour. It never decides what the software should become.

It walks its rounds over every repository (on a schedule, or when someone pushes), looks for what
has gone dim, and either fixes it, proposes a fix, or writes up what it found. A person decides
what lands. On a repository nobody changes, its work converges to zero
([scope](docs/architecture.md#3-invariants), invariant 14).

> A lamplighter walked the same streets every evening, lit what had gone out and trimmed what was
> guttering. Nobody noticed the work, only when it stopped. That is the job: routine upkeep that
> only gets attention once it is missing.

> Status: **v1, first reviewable version (2026-11-19).** Runs as one container with its admin MCP.
> This README is what and why; [`docs/architecture.md`](docs/architecture.md) is the model;
> [`docs/implementation.md`](docs/implementation.md) is how it is built, what v1 covers, and how to run it.

---

## What it is

Lamplighter is the third tool in the same family as **Touchstone** (judges apps against a
standard, and its *workshop* repairs them) and **Newsdesk** (an LLM proposes, a person approves,
only then does anything publish). It takes Touchstone's loop and workshop, and Newsdesk's desk,
and points them at code:

```
   TRIGGERS                       LAMPLIGHTER                          FORGES
┌───────────────┐   ┌──────────────────────────────────────┐   ┌──────────────────┐
│ cron (rounds) │   │ scheduler · queue · budget           │   │ GitHub  (PR)     │
│ GitHub webhook│──▶│ bare clones in its own state folder  │──▶│ Gitea   (PR)     │
│ Gitea webhook │   │ detectors → findings → dedup/memory  │   │ bare git (branch)│
│ git poll      │   │ proposals → validation → delivery    │   └──────────────────┘
└───────────────┘   │ Activity · Chat · MCP · Settings     │
                    └──────▲────────────────────┬──────────┘
            workspace tools│(session token)     │ inference (Settings → Inference)
                           │                    ▼
                    ┌──────┴───────────────────────────────┐
                    │ any LLM backend, shared:             │
                    │  claude-code  — MCP query_claude     │
                    │  openai       — /chat/completions    │
                    │  text         — same, no functions   │
                    └──────────────────────────────────────┘
```

The model never gets a clone or a credential. Each session (a review, a fix, a validation) gets a
worktree inside Lamplighter and a token for a small toolset (list, read, grep, git log/diff,
record a finding, write a file, finish). An agentic backend such as claude-code calls those tools
over HTTP; a plain function-calling API gets them as functions and Lamplighter runs the loop. Git,
pushes, PRs and forge tokens stay in Lamplighter.

Expected scale: **around 200 repositories** (personal ones plus the Yundera and NSL.sh orgs),
public and private, across GitHub, Gitea and plain git remotes.

## The checks

Thirteen kinds of check, each a file on the data volume (prompt, detectors, defaults) rather than code,
so they can be tuned without a rebuild, the same way Touchstone's protocols are:

Every check takes every delivery mode. The column below is only the seeded default; the maintainer
picks `report`, `branch`, `pr`, `push` or `auto` per check (globally, per group, per repo).

| Check | Found by | Default delivery |
|---|---|---|
| `docs`: README/CLAUDE.md/docs drift from the code, README steps that fail when followed in the sandbox | diff since last doc touch + LLM | **push** |
| `cve`: known vulnerabilities in dependencies | OSV over the lockfile | **report** (a fix bumps the manifest; `npm install` refreshes the lockfile) |
| `deps`: dependencies past the standard (minors followed; majors only under `majors_required`, off by default, then once more than `major_lag` behind), runtimes near their end of life | npm registry + endoflife.date | **report** (same) |
| `dead-code`: unused exports, files, deps, stale feature flags | LLM, proving each one with grep | **pr** |
| `refactor`: functions over the complexity standard, duplicated blocks | lizard + jscpd, LLM confirms and fixes; only what they measured | **pr** |
| `quality`: cleaning, consistency, lint debt | LLM | **pr** |
| `patterns`: known bad patterns, anti-idioms, missing timeouts, unbounded retries and growth | LLM | **pr** |
| `bugs`: logic bugs, edge cases, boundaries | LLM, proving each one with a test that fails first | **pr** |
| `tests`: untested critical paths, weak or flaky tests | LLM, breaking the covered line to prove each test | **pr** |
| `supply-chain`: license conflicts, deprecated or abandoned packages, missing lockfile, unpinned specs | lockfile + npm registry | **report** |
| `build`: CI that ignores failures or is missing, Dockerfile issues, suppressed warnings, unreproducible builds | hadolint + LLM | **pr** |
| `contracts`: breaking API, schema or migration changes, undocumented breaks (diff rounds only) | LLM | **report** |
| `security`: design-level and code-level review, secrets and personal data in logs | LLM | **branch**, private (see below) |

Where a deterministic tool can detect something, the tool detects it and the LLM judges and fixes.
Where only a model can see it, the model does both, and the result is held to the same validation.

**Standards.** "Up to standard" is a setting, not a feeling: a complexity limit, a duplication
size, how many majors a dependency may lag, how early a runtime moves before its end of life,
whether CI and tests are required. They are set for the fleet in Settings and overridden per group
or repo; a repository's own `.lamplighter/config.yaml` may only relax them. Every one is finite,
so a repository that meets them has nothing left to do
([architecture §5.5](docs/architecture.md#55-standards-invariant-14)).

## How it works, in one paragraph per step

1. **Rounds.** The scheduler keeps one queue. Pushes arrive by webhook (GitHub, Gitea) or by
   polling (bare git) and get the cheap, **diff-scoped** checks. Full-repo passes of the expensive
   checks (security, refactor, dead code) rotate across the fleet, stalest first, on
   a budget. With 200 repos the budget decides what runs, not the clock.
2. **Findings.** A round produces findings. Each has a stable fingerprint, and the next round
   recognises "the same thing as last week" semantically, not by line number. A finding that a
   person **dismissed with a reason** stays dismissed until what it was about changes.
3. **Admission.** Raising a finding does not make it work. Each check's rule admits (`cve`, and
   `security` at critical or major) or, set to `manual`, holds for a person; the rest go to an
   **arbiter**: one session per repo, across checks, that weighs the policy, the backlog and past
   decisions (a person's first) and admits, defers (*not now*) or declines each finding with a
   rationale. Not-now findings stay visible and are judged again when the code, the policy or a
   person's decision changes; **Take it** makes one work at once. A lamp is green when nothing
   admitted is left; a dim one shows the work left inside it, and the not-now count is in its tooltip.
4. **Proposals.** When a check's delivery is anything but `report`, a fixing session writes a
   change for its admitted findings in a throwaway worktree and Lamplighter commits it. **The session that wrote a fix
   never judges it**: a fresh, independent session reviews the diff and must find the issues gone
   and nothing new. With the sandbox on, the fix is also judged by the repository's own tests, run on
   the base and on the proposal in fresh containers, and by the scanners run again on both. Last,
   the repository's **own CI** judges it: Lamplighter pushes the proposal's branch and waits for
   GitHub or Gitea Actions. If a check is red there and not on the base, the author first gets a
   repair turn with the CI's log, and the proposal fails if that does not fix it.
   Auto-submit needs that CI green, or, where the repo has no CI, the sandbox tests. The exception
   is a fix that neither ran on: a person's **standing answer** for the repo can let it be pushed
   untested ([architecture §9.3](docs/architecture.md#93-standing-answers)).
5. **Delivery.** Per check, per repo group, per repo, for every check alike: `report` (the round's
   report lands in Activity, no code), `branch`, `pr` or `push`, or `auto`, where the validator
   judges each fix: a push when it is plain, a PR when it decides something or is unsure, a
   report in Activity when it is an overhaul. Each comes
   with an *auto-submit* switch saying whether a person approves first. Bare git has no PRs, so
   it is `branch` or `push` only. Each forge holds one credential per account (you, an org, a
   bot), set in Settings → Forges, Touchstone-style (write-only, checked on save). A repo uses
   the credential pinned on it or its group, else the one that may push there; a repo no
   credential can push to is **blocked from fixing** (rounds and reports only) and says so in the UI.
   A repository can also speak for itself: its own **`.lamplighter/config.yaml`** can turn checks
   off or make them more careful (a gentler delivery, approval required, a longer cadence), never
   less, and **`.lamplighter/checks/<check>.md`** adds its guidance to a check's prompts.
6. **Activity.** Everything that needs a person lands in Activity, Newsdesk-style: a PR to
   review, a branch to merge, a report to read, a proposal to approve, an alert. Each item has its
   actions inline (approve, reject, dismiss with reason), and every decision is recorded
   next to what the model proposed, so the policy can be tightened from real overrides.

## Security findings on public repositories

Half the fleet is public. A pull request titled *"fix SQL injection in /login"* on a public repo
discloses the hole before the fix ships, so for any repo the forge reports as public:

- `security`, and any `cve` the triage rates as reachable, **never reach the public remote as
  readable text**: no PR, no issue, no descriptive branch name, no commit message saying what was
  wrong.
- The finding lives in Lamplighter's Activity. The fix is prepared and validated under a neutral
  branch name and commit message (`chore: maintenance`). With delivery `branch` or `pr` it is then
  **held** in Lamplighter with its patch for a person to review, and delivering it is one click.
  With delivery `push` it goes on like any other fix: through the repository's CI, then delivered
  or offered for approval per its auto-submit switch. Delivery into a GitHub private security
  advisory is planned.
- Private repos follow the normal delivery switches.

## The web UI

| Page | What it is for |
|---|---|
| **Chat** (front page) | the administrator chat: ask about any repo, request a round, edit policy; decisive actions (merge, push, delete a branch) need a typed confirmation, the same as Newsdesk's |
| **Repos** | the fleet: every repo with a light per check (lit, dim, out, never run), the work left inside each dim or out lamp and the not-now count in its tooltip, filters by group/forge/visibility. Every lamp that is not lit says **why not green** and offers the action that moves it. A repo page opens with **Needs you** (its items waiting on a person, against the attention cap), then findings, rounds, proposals and its policy; each check has its own page with the same, filtered to it |
| **Activity** | the inbox of things awaiting a person, and below it the log of everything that happened |
| **Metrics** | the quality report per check (what findings and fixes became, tokens per landed fix) and, at the top, token usage per day |
| **Settings** | forges and credentials, groups and policy inheritance, check defaults and delivery switches, schedule, queue and budget, the inference endpoint (driver, URL, token, Test), the sandbox (Test), the CI gate, standards, the admin MCP token |
| **How it works** | a diagram of the flow of a fix |

## MCP

Lamplighter is administrable over MCP (announced to Beacon through a `beaconify` sidecar, as
Touchstone and Newsdesk are): read the fleet, findings, rounds and the activity log; request a
round; edit policy and check settings; dismiss a finding with a reason; reject a proposal that has
not been delivered. **It cannot approve, merge, push or delete**, nor reject a delivered one (that
deletes its branch on the forge). Those belong to a person in Activity, or to the chat with a typed
confirmation.

## What it is not

- **Not Dependabot or Renovate.** Bumping a version is easy. What Lamplighter adds is fixing the
  code a major bump breaks, and judging whether a CVE matters to *this* code.
- **Not CI.** It does not gate merges or run on every PR. It keeps the main line well maintained.
- **Not a code host.** It keeps mirror clones for working in, and the forge remains the source
  of truth.
- **Not multi-tenant.** One operator, one fleet.

## Running it

Locally, against the local claude-code container through the local Beacon:

```bash
docker compose -f deploy/dev/docker-compose.yml up -d --build                  # http://localhost:8095
docker compose -f deploy/dev/docker-compose.yml --profile gitea up -d          # + a Gitea on :3300
docker compose -f deploy/dev/docker-compose.yml --profile mcp up -d            # + admin MCP on Beacon
docker exec lamplighter-dev seed-fixtures /DATA/fixtures                       # fixture repos with planted problems
```

Then **Settings → Forges** (a `git` forge with base `/DATA/fixtures`), **Repos → Add**, and run a
round. On a Yundera box, install `Apps/Lamplighter/` (this repo is its own one-app store); it
points at the box's Beacon and claude-code out of the box. Details in
[`docs/implementation.md`](docs/implementation.md).

## Status and roadmap

| | Contents |
|---|---|
| **v1** ✅ | GitHub / Gitea / bare git, bare clones, polling + webhooks + loop guard; nine check files; OSV and npm detectors; LLM review, fix and independent validation sessions through a workspace toolset; claude-code, OpenAI-compatible and text-only drivers; findings with dedup and dismissal memory; delivery report / branch / PR / push with approve, reject, merge, revert and PR follow-up; scheduler with tiers, debounce, slots, session budget and attention caps; Chat, Repos, Activity, Settings; admin MCP |
| **0.7** ✅ | the session sandbox: a credential-free container per session (docker-socket-proxy, buildpack-deps + mise, caches on volumes) with a `run` tool; mechanical validation on base and proposal; scanners in their official images (osv-scanner, Gitleaks) with SARIF; re-scan of every proposal; `osv-scanner fix` in fixing sessions, so `cve`/`deps` fixes refresh the lockfile |
| **0.8** ✅ | admission: a rule per check, a per-repo arbiter with precedents, and a person decide which findings become work; not-now findings beside the lamp |
| **0.9** ✅ | the repository's own CI as the last gate: the fix branch is pushed and GitHub/Gitea Actions judge it before it is ready; auto-submit needs that evidence |
| **0.10** ✅ | the repository's `.lamplighter/` folder: `config.yaml` narrows the operator's settings for that repo, `checks/<kind>.md` adds its guidance |
| **0.11** ✅ | lamps that explain themselves: a "why not green" line from the same gate that starts fixes, a page per check, **Needs you** on the repo page, retry for blocked findings; the attention cap counts only what waits on a person, and a failed fix blocks only what it showed; since 0.11.1 the scheduler starts a held-back fix as soon as its gate opens |
| **0.12** ✅ | a sensitive fix with delivery push is no longer held: it goes through CI and auto-submit or approval like any other fix, under a neutral message (held only for PR/branch, delivered with one click); a fix that did not land says why on each finding, which a person can retry alone or with a note the next author follows; since 0.12.2 a push whose line moved is replayed on the new head and re-checked by CI instead of going stale |
| **0.13** ✅ | fixes that converge: a fix validation rejects gets a repair turn with the objections, fixes run before new diff rounds, and non-security diff rounds wait for 30 minutes without a push (0.13.1: a finding raised again after its fix can be fixed again) |
| **0.14** ✅ | a token budget: background agent work waits while the last hour's model tokens (in + out) reach `schedule.tokens_per_hour` (default 5M), instead of counting sessions (0.14.1: the image carries packages npm nests under `server/`, and CI starts the image before a fix lands) |
| **0.15** ✅ | three new checks, fourteen in all: `supply-chain` (license conflicts, deprecated or abandoned packages, lockfiles and pins, from the lockfile and the npm registry, no model), `build` (CI that ignores failures, Dockerfiles via hadolint, suppressed warnings, unreproducible builds) and `contracts` (breaking API, schema and migration changes, diff rounds only); `patterns` adds timeouts, retries and unbounded growth, `security` sensitive logging, `dead-code` stale feature flags, and `docs` follows the README in the sandbox (0.15.1: a package the npm registry could not answer for keeps its finding instead of being closed by the next full round; 0.15.2: yarn and pnpm repositories install in the sandbox, a run where neither side installs reports "tests not run" instead of passing, every Docker call has a deadline, and the event log is trimmed after `schedule.events_keep_days`; 0.15.3: the cve note names the lockfiles osv-scanner read, even when clean, and a repair commit keeps its fix's subject, marked "(after review)") |
| **0.16** ✅ | a quality report per check (Metrics page, `get_quality`): what findings became and how many a person dismissed, what fixes became (landed first pass or after repair, rejected, reverted, failed for infra, validation, CI or the author), landed fixes a person touched again within 7 days, and tokens per landed fix |
| **0.17** ✅ | token usage per day (top of the Metrics page, `get_usage`): tokens in and out as two charts stacked by kind of work (review, fix, validation, admission, chat), the cache-read share, list-price cost and the costliest repos and checks; chat answers are recorded too (outside the hourly budget), and a call with no counts is counted apart rather than as zero (except `openai`/`text` agent sessions, where a backend that sends no `usage` is recorded as zero; 0.17.1: pnpm’s store stays out of the sandbox clone, so a fix on a pnpm repository no longer fails the patch size limit) |
| **0.18** ✅ | delivery `auto`: the validator, which did not write the fix, judges how it lands: a push when it is a simple to medium change with nothing to decide, a PR (a branch on bare git) when it makes a design decision or the validator is unsure, a report in Activity (mark seen, or dismiss its findings) when it is an overhaul; a push past 300 changed lines or 15 files becomes a PR. Activity splits into Action needed, Log and Resolved, one row per item (0.18.1: a How it works page with a diagram of the flow of a fix; 0.18.2: `retry_fix` on the admin MCP, the Retry button for findings a failed fix blocked; 0.18.3: what Lamplighter is working on now, live: a Now panel in the sidebar, a banner on a repo or check, pulsing lamps, and the step and tool calls of a running round) |
| **0.19** ✅ | the `architecture` check is removed, thirteen in all: a structural review is beyond maintenance. At boot its unedited check file is deleted (an edited one is kept as `architecture.md.retired`), its queued work is dropped and its open findings become `gone`. 0.19.1: an alert closes once its cause is gone (a later job on the same check succeeds, inference answers, a sandbox opens), so stale alerts no longer hold a repo at its attention cap; a failed fix's alert offers Retry beside Mark seen; a change over the patch limit names where its bulk is |
| **0.20** ✅ | *not now, until*: every deferral says what it waits for (other findings' fix, the backlog clearing, a person's choice, or a date, with a date as backstop on all of them) and comes back to the arbiter when that happens, or when a finding its reason cited settles; a choice only a person makes is a question with options in **Your call**, asked once across the repos that share it and answered for a repo, its group or the fleet, with the answer passed to the fix as guidance; the arbiter can name a lead, which a probe round of that check confirms or not; a duplicate follows its twin; dependency bumps the declared range already allows are no longer raised; `bugs` leans admit; the Metrics page counts not now by what it waits for. Existing deferrals get a date at the first boot, so they are all judged again once |
| **0.21** ✅ | *up to standard, function unchanged* (invariant 14): every session prompt carries the scope, so the arbiter declines what only a feature or redesign would fix and the validator rejects a change that adds or removes a capability; **standards** are settings (complexity, duplication, how many majors a dependency may lag, how early a runtime moves before its end of life, CI and tests required), set for the fleet in Settings and per group or repo with `set_standards`, and a repository's own file may only relax them; `refactor` measures complexity (lizard) and duplication (jscpd) against them and records only what they measured, so it converges (it now leans admit; open findings in its old categories go `gone` at the next full round); `deps` follows minors and moves a major only past the lag, and reports runtimes (engines, version files, `go.mod`, Dockerfile `FROM`, compose, CI) near their end of life, from endoflife.date. 0.21.1: a question in **Your call** names the option the arbiter recommends and why, shown first so the default is one click; 0.21.2: a lamp carries one number, the work left, inside it and only when it is not lit, and "not now" leaves the grid and the summary; 0.21.3: findings a failed fix blocked are an alert in Activity with Retry (with a note) and Dismiss, an author that changes nothing queues a full round to confirm the findings still hold, and a deferral waiting for the backlog comes back as soon as the backlog moves, with blocked findings no longer counted as backlog; 0.21.4: `retry_fix` on the admin MCP takes a note, and `retry_finding` retries one finding with a note; 0.21.5: `GET /status/activity`, public, is 200 while nothing in Activity waits on a person and 503 otherwise, for an uptime monitor |
| **0.22** ✅ | *stable lamps*: a lamp should reach green and stay there. A review check's finding is gone only after two full rounds in a row miss it (one for detector-only checks), and coming back from gone or fixed is a recorded reopen; a finding admission is still judging no longer turns a lamp yellow (only admitted work does, or open findings under manual admission), so a deferral sent back to the arbiter does not flicker its lamp; `refactor` reports every result lizard and jscpd measured over the standard instead of five per round; lamp changes are recorded, and Metrics shows flips, time in green and time to green per check and for the fleet. 0.22.1: the sandbox runs Node 26, the LTS since October (its base image is now `buildpack-deps:bookworm`: under `-scm` Node 26 could not load libatomic, so tests stopped running on Node repos and their fixes waited for a person), `mise use -g` in one session no longer changes the toolchain of the next, an install that exits 127 is a `sandbox.toolchain` alert, and a fix that waits only on the hourly delivery cap no longer asks a person in Activity |
| **0.23** ✅ | *less churn* (the alpha-fleet study's R6): two standards, off by default, for what moved lamps without the code moving. `majors_required` off: `deps` no longer raises new majors (cve moves a dependency a vulnerability needs moved; minors and end-of-life runtimes stay). `pins_required` off: `build` no longer asks Dockerfiles to pin package versions or avoid `latest` (hadolint DL3007, DL3008, DL3013, DL3016, DL3018), which broke builds when Debian moved on and froze packages against security fixes; turn it on with Renovate or similar keeping pins current. A runtime past its end of life moves to the nearest supported release, LTS where there is LTS, not the newest. A deferral that waits only for a date comes back only if what it is about, or its check, changed. The `deps` and `build` checks are revised, so their deferred findings are judged once more |
| **0.24** ✅ | *fixes that finish* (from the fixes that kept alpha lamps dim): a validation that says which findings are not fixed blocks only those, so the rest go on without them. A fix the repository's CI refuses gets a repair turn of its own, with the end of the failing jobs' logs (GitHub; the token needs *Actions* read-only for them), then the whole validation and the CI again. The sandbox runs the Node version the repository's CI sets up when its own files name none. And a red CI on the line itself is one alert, closed when it passes |
| **0.25** ✅ | *standing answers*: answer a recurring ask once per repository. *Approve, and always on this repo* pushes later fixes that neither CI nor tests ran on without asking (not large or sensitive ones, and not while the line's CI is red); *Always retry once here* does the same for failed fixes. Offered after five plain yeses in a row, listed on the repository page with what was pushed under it, and withdrawn there or by reverting such a push. CI on Lamplighter's own branches can be asked for from the same place. |
| **next** | sandbox hardening (egress allowlist, gVisor); GitHub private advisories; batching of cleanup PRs; web push; policy-from-overrides review; onboarding the ~200-repo fleet in waves |
