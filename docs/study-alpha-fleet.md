# Study: what Lamplighter did to the alpha fleet (2026-12-11 → 12-16)

**Status: review, rewritten 2026-12-17 around the goal Worph set (§1). Written from the repositories' git
history, their GitHub Actions runs, Lamplighter's own records (quality, usage, activity, not-now) and its code
(`api/index.ts`, `findings/index.ts`, `seed/checks/`). Nothing here is decided until it reaches
[architecture.md](architecture.md).**

---

## 1. The goal this study measures against

**Relevance, and convergence to a standard green with no jitter between green and yellow.** A repository that
meets its standard should turn green, stay green until its code or the standard changes, and turn yellow only for
something a person would agree is worth doing. Safety of delivery (§6) matters, but comes after this.

So the questions are, per check: does it raise things that matter (relevance), is the set of things it can raise
finite (convergence), and does a lamp move only when the facts move (no jitter)?

## 2. Scope and method

- **Fleet:** the 10 monitored repositories (group `default`): worph/Aube, Touchstone, beacon, beaconify,
  browser-mcp, nextcloud-mcp, open-keep, telegram-mcp, lamplighter, and NSL-SH/files. All public, all delivered
  by **push** with auto-submit.
- **Read:** every commit with a `Lamplighter-Round:` trailer since 2026-09-15 on the eight worph repositories other
  than lamplighter, about fifteen diffs in full across every check, the `main` CI runs, the arbiter's not-now list,
  `get_quality` (90 days), `get_usage` (14 days), and the lamp and reconcile code.
- **Not read:** NSL-SH/files' diffs; lamplighter's own commits only for numbers; CI job logs (they need a login).
- **Not measurable yet:** how often a lamp actually flips. Lamplighter stores no lamp history, and a finding
  coming back from `gone` to `open` records no decision (`findings/index.ts`, the `existing.state === 'gone'`
  branch). §4 therefore reasons from the mechanism and from counts; R5 makes it measurable.

## 3. What "green" means today

`api/index.ts` decides the lamp: **dim** (yellow) while any finding of the check is `open`, `admitted` or
`proposed`; **lit** (green) otherwise. `open` includes findings no one has judged yet. Deferred and declined
findings do not dim it.

So a lamp is green exactly when the last rounds raised nothing new that is still unjudged or unfixed. Green
therefore depends on what a round chooses to raise, and that is where convergence is won or lost.

## 4. Convergence: why lamps do not settle

### 4.1 The bar is the model's attention, not a standard

Most checks are LLM reviews (`agent: review`) over the whole repository on a cadence (`scopes: [diff, full]`):
docs, bugs, patterns, quality, security, tests, build, dead-code, refactor. Only cve, deps and supply-chain are
detector-only. A review round raises what the model notices this time. Nothing bounds that set: fix every finding
and the next full round can find others, just as reasonable. A repository has no state in which it is "done".

### 4.2 The per-round cap turns a finite list into a drip

build and refactor say "report at most five", the riskiest or most useful first. Refactor runs lizard and jscpd,
so its candidate list *is* deterministic and finite, but the model picks five of it per round. Fix five, the
next full round picks five more: a lamp that goes yellow on every cadence until the list is exhausted, in an
order nobody chose.

### 4.3 Full rounds mark everything not re-raised as `gone`

At the end of a full round, every `open`, `admitted`, `deferred` or `declined` finding the round did not raise
again becomes `gone` (`findings/index.ts`, the `args.scope === 'full'` sweep). If a later round raises it again,
it comes back as `open`, so it dims the lamp and is judged again.

With a cap (§4.2) or a model that phrases the same issue differently from one round to the next, a real issue
can go `gone` → `open` → `gone` without anyone touching the code. The 90-day counts are consistent with this:

| Check | Raised | Gone | Fixed |
|---|---|---|---|
| refactor (cap 5, full only) | 76 | 44 | 28 |
| deps | 86 | 37 | 44 |
| patterns | 65 | 20 | 41 |
| quality | 62 | 11 | 41 |
| bugs | 41 | 2 | 31 |
| docs | 62 | 0 | 62 |

`gone` is not only jitter: a person's commit, or one fix closing another check's finding (a cve bump closing a
deps finding), also ends as `gone`. Architecture's 73 of 79 are left out: that check no longer exists in
`seed/checks/`. But refactor's 44 of 76 is what the cap predicts, and docs and bugs, which have no cap and judge
concrete facts, barely produce any.

### 4.4 Stale findings

The arbiter declined several findings as "already fixed": a review raised them against code that had changed
since (beaconify's lockfile fallback, browser-mcp's `MCPServer.stop()`, beacon's committed `.pyc` files). Each
dimmed a lamp until the arbiter ran.

### 4.5 Targets that move without the code

- **deps:** `npm-outdated` compares with the registry's `latest`. A new upstream major dims a lamp with no change
  in the repository.
- **Dated deferrals:** a deferral `until` a date comes back on that date even if nothing changed (14 build
  findings wait on a date).
- **cve:** also moves with the outside world, but there the movement is the point.

### 4.6 Fixes that create findings

Lamplighter's own changes feed later rounds: Node 26 moves raised `@types/node` findings, pinned apt versions will
break builds when Debian moves on, and a TypeScript major on some repositories but not others leaves a deps
finding behind on the rest.

## 5. Relevance: what each check landed

Dec 11–16, Lamplighter commits / all commits on `main`: open-keep 29/30, nextcloud-mcp 28/33, browser-mcp 25/26,
Touchstone 22/70, telegram-mcp 18/19, Aube, beacon and beaconify 15 each. About 170 commits in six days, straight to
`main`. No proposal was rejected or reverted by a person in 90 days; at this pace that says more about how little is
read than about how much is right.

**Relevant**
- **bugs:** real defects, each with a regression test that failed before the fix. telegram-mcp's MarkdownV2
  escaper deleted the underscores of `my_var and other_var` and the `*` of `2 * 3 * 4`; nextcloud-mcp's chat context
  included later messages and the bot missed its own uid; browser-mcp sent hover as a drag.
- **The repair loop:** nextcloud-mcp's at-most-once finding was first "fixed" by an ADR edit; the validator rejected
  it and the second pass fixed `RoomWatcher.loop()` with a test (`103 !== 101` before).
- **security / cve:** open-keep's CSRF middleware with tests; small, targeted CVE bumps.
- **tests:** behavioural (routing, wire formats, redirects), not filler.
- **docs, dead-code:** small, correct, and they converge (docs: 62 raised, 62 fixed, none gone).
- **refactor:** careful and behaviour-preserving, and complexity is a real metric with benefits behind it (as
  SonarQube treats it). Its problems are the cap (§4.2) and diff size: Touchstone got five findings in one
  ~1,300-line diff across 11 files.

**Low relevance**
- **quality, magic values:** `240 → MAX_WAIT_SECONDS`, `9099 → DEFAULT_DISCOVERY_PORT`. Harmless, and each one dims
  a lamp for something no one would miss.
- **deps, majors:** TypeScript 7 on some repositories and 6 on others, Node 20 → 26 with `engines >=26` where 22 or
  24 closed the end-of-life finding with less risk. cve moves dependencies over time anyway.

**Net negative**
- **build, version pins** (hadolint DL3008 reported as `unreproducible-build`): nextcloud-mcp pins `curl`,
  `libstdc++6` and more, open-keep `openssl`, Touchstone `curl` and `jq` plus base digests. Debian removes
  superseded versions, so these builds break at the next point release, and until then curl and openssl are frozen
  against security fixes.

  These pins were a person's choice, not the arbiter's alone. Since 0.20.0 (a3e80c5, 2026-12-14) the arbiter defers
  `unreproducible-build` with `until: person` and the fleet question "Pin base images and packages?". A person
  answered it on 2026-12-15 (decision d_mxp3joj7nnlgkh): pin exact versions and base images to tag and digest,
  **with Renovate keeping them current**. The arbiter then admitted the pins on that answer, and its rationale for
  nextcloud-mcp includes "add a renovate.json". Only telegram-mcp got one: no other alpha repository has a Renovate
  or Dependabot config. The fixes carried out half of the answer, and validation passed them. The defect is
  that the person's guidance was not carried out in full, not that the arbiter pinned on its own.

**Form:** a one-line Dockerfile change carries a 30-line commit message; a repair commit keeps the first attempt's
subject ("Document at-most-once delivery…" is, in its second commit, a code change).

## 6. Delivery is blind (secondary)

- **The CI gate has nothing to read.** Workflows run on push to `main` only, so every proposal logs `CI_NONE` and
  is pushed anyway.
- **The sandbox does not build images.** No Docker, and its Node 26 needs a `libatomic` workaround; Dockerfile
  changes land unbuilt.
- **Nothing watches `main` after a push.** browser-mcp: every image build since *Move Node.js 20 to 26* (f584df1,
  2026-12-15) hit the 6-hour job limit and was cancelled; nine more commits landed on top, with no alert. The
  timing points at the Node 26 move; the logs were not read.
- **The CI question never reached a person.** The `missing-ci` findings ("add a `pull_request` trigger") were
  deferred on 2026-12-11/12 with a plain date (`until: 2027-01-10/11`), before 0.20.0 taught the arbiter to defer
  them with `until: person` and the question "Run CI on pull requests?". The pinning findings were reopened
  (a person took a similar one) and so reached the new question; the CI ones were not, and the question list is
  empty. So pins went through a person's answer while the CI choice has not been put to one.

For the goal in §1 this is a hidden red: a repository whose build is broken shows green.

## 7. Cost

14 days: 1,055 model calls, ~235 M tokens in, ~6.2 M out, **0 cache reads** reported (a reporting gap in the
`claude-code` driver, or prompts that do not cache). Per landed fix, 90 days: ~450 k tokens (dead-code) to ~1.6 M
(security). Rounds that re-raise or drip findings (§4) spend tokens without moving a lamp toward green.

## 8. Feedback (Worph)

| Date | Point | Feedback | Consequence |
|---|---|---|---|
| 12-16 | Blind delivery | Agreed: when a repository has CI, it must be in the flow. | Kept, as R8–R9. |
| 12-16 | deps majors, apt pins | Agreed: cve updates dependencies over time; this can default to off. | R6. |
| 12-16 | refactor | Not picky: complexity is a real metric (cf. SonarQube). | The metric drives the lamp (R1); only the cap and diff size change (R2, R7). |
| 12-17 | Priority | The top priority is relevance and convergence to a standard green, without jitter. | This rewrite: §1, §4, and R1–R5 first. |
| 12-17 | Pins (Lamplighter's own docs fix, df82aa1) | The arbiter has deferred pinning to a person since 0.20.0; the study had not checked whether the pins landed before or despite that. | Checked: after it, on a person's answer that also asked for Renovate, which only telegram-mcp got (§5, §6, R6, R6b, R9). |
| 12-17 | Gates | Make every check gate- and metric-centred: CVE present, complexity, and LLM-evaluated gates such as a doc-alignment score. | §10. |

## 9. Recommendations, in order

### Convergence first

- **R1. Only a standard dims a lamp.** A finding that dims a lamp must cite a rule of the repository's standard
  (§5.5 of the architecture: `complexity_max`, `duplication_min_tokens`, a known vulnerability, `runtime_eol_days`,
  `tests_required`, …) or a concrete defect with a reproduction (bugs, security). Findings without one go to an
  advisory backlog the lamp does not count. The standard is finite, so green is reachable. §10 lists a gate and
  metrics for every check.
- **R2. Detectors define the list; the model fixes it.** Where a detector exists (lizard, jscpd, osv, hadolint's
  non-pinning rules), every result over the standard is a finding, with a stable anchor, and no cap. The model's job
  is to fix, batch and explain, not to choose which five exist this round.
- **R3. Gate new code, baseline the old (clean as you code).** One baseline full round per check; after that,
  review checks judge the diff only. Old code dims a lamp only through detector results (R2). Full review sweeps
  feed the advisory backlog.
- **R4. Hysteresis.** `gone` needs two consecutive full rounds without the finding, not one; a finding coming back
  from `gone` within a window reopens silently as the same finding and keeps its earlier judgment. Raising a finding
  needs a stable anchor and fingerprint, so a rephrasing is not a new finding. Re-check a finding against the
  current code before it dims a lamp (§4.4).
- **R5. Measure jitter.** Record lamp transitions per repository and check, and `gone → open` returns as a decision.
  Show flips per week and time-to-green / time-in-green on Metrics, so "converged" is a number.

> **Built in 0.22.0 (stable lamps).** R4's first half: a review check's finding is gone after two missed full
> rounds in a row (one for detector-only checks), and a return from gone or fixed records a `reopen`; it comes back
> `open` to be judged again rather than keeping its earlier judgment, and the re-check against current code is not
> built. R5 in full: lamp changes are recorded once a minute, and Metrics shows flips, time in green and time to
> green per check and for the fleet. R2 for `refactor`: its prompt no longer caps the list at five, so every
> measured result over the standard is reported. Also: a finding being judged by admission no longer dims a lamp
> (§4.5), only admitted work does, or open findings under `manual` admission.

### Relevance

- **R6. Default off for churn.** deps `outdated-major` and the build check's pinning rules (DL3007, DL3008, DL3013,
  DL3016, DL3018) disabled by default; `eol-runtime` stays and prefers the nearest supported LTS; cve carries
  security updates. A dated deferral does not come back unless its finding's input changed. For the fleet as it is,
  this means revisiting the 2026-12-15 answer to "Pin base images and packages?" (§5): either unpin, or keep the
  pins and add the Renovate config the answer asked for to the repositories that lack it.

> **Built in 0.23.0 (R6).** Two switches in the standard (architecture §5.5), both off by default:
> `majors_required` (off drops `deps/outdated-major`) and `pins_required` (off drops `build` findings
> anchored on DL3007, DL3008, DL3013, DL3016 or DL3018, hides those hadolint hints from the review, and
> tells it not to add pins). A repository can turn either off in its own file, not on. Validation's
> re-scan applies them too. `eol-runtime` names the nearest release after the current one that is
> supported past the window, LTS where there is LTS (Node 18 goes to 22 while 22 has life left, not
> to 26). A deferral that waits only for a date comes back only if its input or check revision moved,
> both in the sweep and when a round raises it again after the cadence; a date behind another
> condition still works as the backstop. Seeds: deps revision 5, build revision 2. **The
> fleet's existing pins** were removed on 2026-12-30, Worph's call, from browser-mcp, nextcloud-mcp,
> open-keep, Touchstone, lamplighter and NSL-SH/files. By then browser-mcp could no longer build: its
> pinned `curl` had left Ubuntu's archive. Base image digests stay pinned. browser-mcp keeps
> `nodejs=26.*`, so a failed nodesource setup cannot install Ubuntu's Node 12.
- **R6b. A person's guidance is carried out in full, or the fix fails.** Validation checks the fix against the
  answer it was admitted on (here: "with Renovate keeping them current"), not only against the finding.
- **R7. Reviewable changes.** One refactor finding per proposal (or a line budget); magic-value findings batched
  fleet-wide or advisory only; a repair commit gets its own subject; shorter commit messages (the reasoning lives
  in the round report).

### Delivery

- **R8. Watch `main` after a push.** A failed or overrunning run raises an Activity alert, pauses pushes to that
  repository and offers the revert; a broken build puts the lamps out, so a red is never shown as green.
  *Partly built in 0.24.0:* the alert (architecture §7.3 step 4). Pausing pushes, the revert offer and the lamp are not.
- **R9. CI in the flow where it exists.** Show on the lamp when the repository's CI never runs on Lamplighter's
  branches; put "Run CI on pull requests?" to a person by moving the date-deferred `missing-ci` findings (and other
  person-only categories deferred before 0.20.0) to `until: person`; build Dockerfile changes in the sandbox (Docker
  through the socket proxy, `libatomic` in the image).

### Now

- Investigate the browser-mcp build hang (§6).
- Check why cache reads are 0 (§7).

## 10. Gates and metrics per check

R1–R3 generalise what invariant 14 (architecture §5.5) already does for refactor: a standard "measured where a
tool can measure it", and `record: hinted`, under which a review may only record what a detector raised that
round. Here every check gets the same shape:

- a **gate** dims the lamp: pass or fail, against the repository's standard;
- a **metric** is tracked as a trend (Metrics page, R5) and never dims a lamp.

How each is measured: **[have]** a detector already runs or the data is already there; **[tool]** a scanner to add
to the sandbox, as its official image (like gitleaks); **[LLM]** a model scores a fixed rubric under the rules
in §10.3.

### 10.1 The current checks

| Check | Gate | Metrics |
|---|---|---|
| **cve** | No known vulnerability at or above a set severity [have: osv-scanner] | Count by severity; age of the oldest unpatched one |
| **supply-chain** | Lockfile present and in sync; every licence on an allowlist; no deprecated direct dependency [have: npm-lockfile, npm-licenses, npm-maintained] | % of dependencies with a known licence; count of unmaintained ones |
| **deps** | No runtime past end of life minus `runtime_eol_days` [have: runtime-eol] | **Libyear** (total age gap between used and latest versions) as a trend only, since majors default to off (R6) [have: npm-outdated data] |
| **refactor** | No function over `complexity_max`; no copy of `duplication_min_tokens` or more [have: lizard, jscpd] | Max and average complexity; duplication %; function length and parameter count (lizard outputs them); cognitive complexity, SonarQube's metric [tool: eslint-plugin-sonarjs] |
| **dead-code** | Zero unused exports, files and dependencies [tool: knip for JS/TS, vulture for Python, staticcheck for Go]. Turns the check from an LLM review into a deterministic one | Count of unused items |
| **quality** | The repository's own linter passes, where it has one (eslint, ruff, golangci-lint) [tool]; no empty catch and no `console.log` left in `src/` [tool: semgrep rules] | **TODO rot**: TODOs older than N days, from git blame [have: git]; magic values, advisory only |
| **patterns** | Zero high results from a semgrep ruleset: fetch without timeout, unbounded retry, sync I/O in handlers [tool: semgrep] | Count by category; races and leaks stay advisory [LLM] |
| **security** | Zero secrets in code or history [have: gitleaks]; zero high from semgrep's OWASP ruleset [tool] | Count by severity; the LLM review of authz and injection is advisory unless it brings a reproduction |
| **bugs** | **A bug counts only when a failing test proves it**: Lamplighter writes the reproduction and the sandbox runs it [have: sandbox test runs]. The gate is "no proven bug open" | Proven bugs found and fixed; time to fix |
| **tests** | Tests exist and pass on `main` [have: `tests_required`, sandbox]; coverage of changed lines ≥ X %, new code only [tool: vitest/c8, pytest-cov, go cover]; **no flaky test**: the suite runs twice in the sandbox and both runs agree [have] | Overall coverage %; tests without assertions [tool: semgrep]; suite runtime; mutation score, costly [tool: Stryker] |
| **build** | CI exists and runs the tests [have: `ci_required`]; **the last `main` CI run is green** [have: the forge CI API delivery already uses]; the image builds [tool: Docker in the sandbox]; hadolint clean except the pinning rules [have]; CI does not swallow failures (`continue-on-error`, `\|\| true`) [tool: grep or semgrep] | CI success rate on `main` over 30 days; build time; image size trend |
| **docs** | Deterministic: no broken link [tool: lychee]; every `npm run X`, path and env var the docs name exists in the code, and every env var the code reads is in `.env.example` [have: a small detector to write]. Evaluated: **alignment score per doc file ≥ threshold** [LLM] | Alignment score per doc; % of docs green |
| **contracts** | **MCP tool schema diff**: `tools/list` of base against head; a removed tool or a newly required parameter fails without a version bump. Most of the fleet is MCP servers [have: sandbox, plus a detector to write]. Migrations are append-only: an edited existing migration fails [have: git]. OpenAPI diff where a spec exists [tool: oasdiff] | Breaking changes per release |

### 10.2 Gates no check covers yet

- **Starts and answers** [have: sandbox, with Touchstone]: build the image, start it, check that `/health` or
  `tools/list` responds. Touchstone already audits Yundera apps and could provide this verdict.
- **Agent docs aligned** [LLM]: `CLAUDE.md` scored against the code, as docs are. Stale agent docs mislead every
  coding session in the repository, Lamplighter's own included.
- **Repository hygiene** [have]: README, LICENSE and `.env.example` exist and agree with each other.

### 10.3 Rules that keep an LLM gate from jittering

1. **A fixed rubric, not "find issues".** For docs: does every command shown exist, does every feature described
   exist, does every config key match, is a major feature missing? The score is the share of yes answers; each no
   cites a file and line, so the fix is targeted.
2. **Scored per artifact, keyed by an input hash.** The hash covers the doc and the code it references. The same
   inputs return the cached verdict without re-judging, so a score moves only when the facts move. This rule removes
   most of the jitter on its own.
3. **Hysteresis.** For example, yellow below 70, green again at 80, so a score near 75 does not flicker.
4. **Calibration.** Temperature 0; the first scoring of an artifact runs twice, and a gap of more than N points
   between the two runs means the rubric is too vague.

### 10.4 Where to start

- **Gates that are nearly free, because the data exists:** last `main` CI green, no flaky test, the docs
  command/path/env check, and the MCP schema diff. The first alone would have caught browser-mcp (§6).
- **knip and semgrep:** two tools turn dead-code, quality and patterns (and part of security) from LLM reviews into
  deterministic gates.
- **The docs alignment score as the pilot LLM gate**, built to §10.3. Docs already converges best (62 raised,
  62 fixed, none gone), so it is the safest place to prove the model.
