# Study: what Lamplighter did to the alpha fleet (2026-12-11 → 12-16)

**Status: review, 2026-12-16. Written from the repositories' git history, their GitHub Actions runs and
Lamplighter's own records (quality, usage, activity, not-now). First feedback from Worph is folded in (§7).
Nothing here is decided until it reaches [architecture.md](architecture.md).**

The question: measured against the goal in the README (keep a fleet maintained, a person decides what lands),
were the changes Lamplighter landed on the alpha repositories useful, shallow, picky or over-engineered?

---

## 1. Scope and method

- **Fleet:** the 10 monitored repositories (all in group `default`): worph/Aube, Touchstone, beacon, beaconify,
  browser-mcp, nextcloud-mcp, open-keep, telegram-mcp, lamplighter, and NSL-SH/files. All public, all delivered
  by **push** with auto-submit (the fleet's chosen automation level).
- **Read:** every commit carrying a `Lamplighter-Round:` trailer since 2026-09-15 on the eight worph repositories
  other than lamplighter itself, around fifteen diffs sampled in full across every check, the `main` CI runs of
  those repositories, the arbiter's not-now list, `get_quality` (90 days) and `get_usage` (14 days).
- **Not read:** NSL-SH/files' diffs; lamplighter's own commits were used only for numbers. CI job logs need a
  login and were not read, so the browser-mcp cause in §4.3 is a correlation, not a diagnosis.

## 2. Volume: Lamplighter is the developer of the small repos

Dec 11–16, `main` of each repository:

| Repository | Lamplighter commits / all | Lines |
|---|---|---|
| open-keep | 29 / 30 | +3118 / −1787 |
| nextcloud-mcp | 28 / 33 | +2053 / −595 |
| browser-mcp | 25 / 26 | +1399 / −423 |
| Touchstone | 22 / 70 | +2212 / −1772 |
| telegram-mcp | 18 / 19 | +849 / −429 |
| Aube | 15 / 32 | +1819 / −1341 |
| beacon | 15 / 18 | +706 / −184 |
| beaconify | 15 / 17 | +642 / −92 |

About 170 commits in six days, straight to `main`. The follow-up metric (a person changed a line a fix added
within 7 days) stays low: 0–4 per check. At this pace that says more about how little gets read than about how
much is right.

Fleet-wide, 90 days (`get_quality`): no proposal was rejected or reverted by a person; first-pass rates are
high for docs, deps, refactor and bugs, low for security (6 of 10 landed) and quality (11 of 15).

## 3. By check

### Worth it

- **bugs.** Real defects, each with a regression test that failed before the fix:
  - telegram-mcp: the MarkdownV2 escaper read `my_var and other_var` and `2 * 3 * 4` as italics and deleted the
    characters, silently (Telegram accepted the result, so the plain-text fallback never ran);
  - nextcloud-mcp: chat context included later messages, rescan dropped new rooms, the bot did not recognise its
    own canonical uid;
  - browser-mcp: hover sent as a drag, a killed Chrome still seen as alive.
- **The repair loop works.** nextcloud-mcp's at-most-once finding was first "fixed" by an ADR edit alone. The
  validator rejected it; the repair pass changed `RoomWatcher.loop()` and added a test proving the old code
  skipped the rest of a batch (`103 !== 101`).
- **security / cve.** open-keep got real CSRF middleware with tests; CVE bumps are small and targeted.
- **tests.** Behavioural (routing rules, wire formats, redirect handling), not coverage filler.
- **dead-code, docs.** Small, cheap, correct.
- **Honest commit messages.** Every one states what was *not* verified (no Docker, wrong distro, pre-existing
  failing test left alone).

### Shallow or picky

- **quality, magic values.** `240 → MAX_WAIT_SECONDS`, `9099 → DEFAULT_DISCOVERY_PORT`. Harmless and low value.
  On lamplighter the arbiter already batches magic-value findings; the other repositories land them one by one.
- **Commit message weight.** A one-line Dockerfile change carries a 30-line message. "(after review)" commits keep
  the first attempt's subject: nextcloud's "Document at-most-once delivery…" is, in its second commit, a code
  change to how the cursor is saved.

### Over-engineered or net negative

- **Pinned apt versions** (build check, hadolint DL3008 reported as `unreproducible-build`): nextcloud-mcp
  (`curl=8.14.1-2+deb13u7`, `libstdc++6`, …), open-keep (`openssl`, `libssl3t64`), Touchstone (`curl`, `jq`,
  plus base images pinned by digest). Debian removes superseded versions from its mirrors, so these builds break
  at the next point or security release, and until then curl and openssl are frozen against security fixes: the
  opposite of what the cve check is for. Only telegram-mcp got Renovate to move its pins. The messages say the
  build "fails loudly"; that failure lands on a person.
- **Dependency churn without user value** (deps, `outdated-major` / `eol-runtime`): TypeScript 7 on some
  repositories and 6 on others; Node 20 → 26 with `engines >=26` everywhere, where 22 or 24 would have closed the
  EOL finding with less risk. Upgrades for their own sake, inconsistent across the fleet.
- **Refactor diff size.** The refactors themselves are careful and behaviour-preserving (see §7 on the metric).
  The problem is bundling: Touchstone's "Split decideSingle/parseOutput; share route reads, report pane, toolbar"
  addresses five findings in one ~1,300-line diff across 11 files, which no one reviews.

## 4. The systemic problem: delivery is blind

### 4.1 The CI gate has nothing to wait for

Every repository's workflow runs on `push` to `main` only. A proposal branch never gets a run, so each
proposal logs `CI_NONE` ("no CI reported on the branch within 10 min") and is pushed anyway. The gate in
`delivery/` (`startCi`/`pollCi`) is correct; the fleet just gives it nothing to read.

### 4.2 The sandbox does not build what the fixes change

The sandbox has no Docker, and its default Node 26 cannot start (`libatomic.so.1` missing); nearly every commit
message carries the workaround. So Dockerfile changes (Node moves, corepack installs, apt pins) landed without one
`docker build`.

### 4.3 Nothing watches `main` after a push

browser-mcp: every image build since *Move Node.js 20 to 26* (f584df1, 2026-12-15) ran the 6-hour job limit and
was cancelled; the last good build is 2026-12-14. Lamplighter pushed nine more commits on top, and its activity
log has no alert. The timing points at the Node 26 move (`node:26-alpine` builder, `npm install -g
corepack@latest`); the logs were not read.

### 4.4 The arbiter guards the wrong infrastructure

On every repository the arbiter defers "add a `pull_request` CI trigger" as infrastructure the maintainer owns,
while the build check pins apt versions and base digests, which is that same infrastructure. Root-user and CI
findings are held for a person (reasonable: they change deployments); pinning, which also changes how builds
fail, went straight to `main`. Since a3e80c5 (2026-12-14) the arbiter's prompt defers `unreproducible-build`
with `until: person` ("Pin base images and packages?"), like `missing-ci` and root containers. This study did not
check whether the pins in §3 landed before that change or despite it, so read R4 against the code as it is now.

## 5. Cost

14 days: 1,055 model calls, ~235 M tokens in, ~6.2 M out, **0 cache reads** reported. Either the `claude-code`
driver does not report cache use or the prompts are not cache-friendly; worth checking either way. Per landed
fix (90 days): ~450 k tokens (dead-code) to ~1.6 M (security); architecture spent 6.5 M for its one landed fix.

## 6. Ranking

Value for money, best first: **bugs > security / cve > tests > docs > dead-code > refactor > quality > deps
(majors) > build (pinning)**, the last currently net negative.

The judgment on single changes is good and the arbiter's reasons are mostly sound. What is missing is around the
change: volume nobody can review, lint rules turned into commits, and no build verification before or after the
push.

## 7. Feedback (Worph, 2026-12-16) and what it changes

| Point | Feedback | Consequence for this study |
|---|---|---|
| §4 blind delivery | **Agreed, the big one.** When a repository has CI, it must be in the flow. | Top priority, R1–R3 below. |
| §3 dependency churn + apt pins | **Agreed.** cve moves dependencies over time anyway; this check can default to disabled. | R4: deps majors and version pinning off by default, cve carries security updates. |
| §3 refactor | **Disagree with "picky".** Code complexity is a real-world metric with benefits attached (cf. SonarQube). | The CCN standard stays. The concern narrows to diff size and bundling (R5), not the metric. |

## 8. Recommendations

- **R1. Watch `main`'s CI after a push.** After a push delivery, poll the line's run like a branch's; a failure,
  or a run past a timeout, raises an Activity alert, pauses further pushes on that repository, and offers the
  one-click revert. This alone would have caught browser-mcp (§4.3).
- **R2. Put CI in the flow where it exists.** If the repository's workflows do not run on Lamplighter's branches,
  say so on the lamp (`repos/status.ts`) as a reason the CI gate is not effective, and make the PR-trigger build
  finding admissible rather than always deferred. Consider downgrading such repositories from push to PR until
  branch CI exists.
- **R3. Build in the sandbox.** A Dockerfile change is validated by a `docker build` (via the socket proxy) or held;
  fix the sandbox image's `libatomic` so Node 26 runs without a workaround.
- **R4. Default off for churn.** deps `outdated-major` and the build check's pinning rules (DL3007, DL3008, DL3013,
  DL3016, DL3018 → `unreproducible-build`) disabled by default; `eol-runtime` stays, preferring the nearest
  supported LTS over the newest. cve remains the path for security updates.
- **R5. Keep refactor, cap its size.** One finding per proposal for refactor, or a line budget per proposal, so
  each change stays reviewable.
- **R6. Smaller things.** Batch magic-value findings fleet-wide (as on lamplighter), give a repair commit its own
  subject, shorten commit messages (the full reasoning already lives in the round report), check why cache reads
  are 0.
- **Now:** investigate the browser-mcp build hang (§4.3).
