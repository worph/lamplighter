# Study: standing answers (asking a person less, per repository)

**Status: brainstorm, 2026-12-18 → 12-28. Nothing here is built.** [architecture.md](architecture.md) is the
source of truth for how Lamplighter works; this file keeps the measurements, the reasoning and the design to
build from. §3 separates what Worph decided from what is only proposed. Code references are as of 0.24.0.

---

## 1. The problem

Lamplighter asks a person to approve fixes that the person approves every time. On repositories they do not
worry about (the alpha fleet), they click the recommended action without reading it. The goal is to ask only
where the answer is in doubt, and to reach almost no clicks on a repository where anything goes.

## 2. What was measured

A read-only copy of the yunderalabs database, 2026-11-25 (the instance's first day) to 2026-12-18, 0.23.0,
10 repositories.

### 2.1 What a person decided

275 deliveries: 173 automatic, **102 approved by a person**. No fix was rejected or reverted.

Fourteen of the 102 waited only on the hourly delivery cap and would have gone out by themselves; 0.22.1 stopped
raising those. That leaves 113 decisions:

| Decision | Count | Answer |
|---|---|---|
| Push a fix that neither CI nor tests ran on | 86 | approved, all 86 |
| Other approvals (one after a failed push) | 2 | approved |
| Alert on a failed job or fix | 14 | Retry 9, Mark seen 5 |
| Question from the arbiter (§6.6) | 11 | the recommended option 3 times out of the 3 that had one (since 0.21.1) |

Over all 102 approvals:

- **Clicks came in bursts**: 69 came within 2 minutes of the previous one.
- **Fixes waited**: 2 h 18 at the median from the first ask to the click, 21 h or more for one in ten.
- **40 were raised more than once**, mostly because the line moved and the fix was replayed.
- **They were small**: 52 changed lines at the median, 224 at the 90th percentile, 563 at most.

**So one question makes up most of the asking: "may an untested fix be pushed to this repository?"** It comes from
the rule that auto-submit needs machine evidence (architecture §7.3; `offer()` in `delivery/index.ts`). It falls on
the repositories without that evidence: telegram-mcp and beacon had every delivery approved by hand (20 and 14),
while on lamplighter 74 of 82 were automatic.

### 2.2 The replay

Each of the 113 decisions was replayed in order. A predictor guesses the click; after N correct guesses in a row in
a group of similar decisions, it acts alone. *Recommended* guesses the recommended button (Approve, for a fix);
*majority* guesses the most frequent past choice in the group.

| Grouped by | N | Predictor | Asked | Acted alone | Wrong |
|---|---|---|---|---|---|
| kind of decision, whole fleet | 3 | recommended | 30 | 83 | 0 |
| kind of decision, whole fleet | 3 | majority | 25 | 88 | 1 |
| repository × kind | 3 | recommended | 48 | 65 | 0 |
| **repository × kind** | **5** | recommended | 62 | 51 | 0 |
| repository × check × kind | 3 | recommended | 109 | 4 | 0 |
| repository × check × kind | 5 | recommended | 113 | 0 | 0 |

- **Repository × kind is the useful grouping.** Adding the check leaves too few decisions per group to learn from.
- **The one wrong guess is a second Retry.** Aube's supply-chain fix was retried, failed again, and was then marked
  seen. The habit is "retry once", not "retry".

### 2.3 What the numbers do not show

- **Not safety.** With no rejection in the data, a predictor that always approves cannot be wrong. The replay
  measures how fast something would be learned, not whether it should be.
- **Untested pushes do go wrong.** On browser-mcp, every image build hung after the move to Node 26, and nine more
  commits landed on top before anyone knew ([study-alpha-fleet.md](study-alpha-fleet.md) §6). No revert or
  rejection recorded it, so this data does not contain it.
- **One person, one fleet**, of repositories that person says they do not worry about.

## 3. Decisions

**Decided by Worph:**

| # | Question | Answer |
|---|---|---|
| A1 | Is a repository's importance modelled? | **No.** It is a side effect of how the person answers. |
| A2 | What is learned? | **An answer per repository** ("untested fixes may be pushed here"), not a prediction per fix. |
| A3 | When can the answer be given? | **From the first approval**, with a button next to Approve. |

A2 removes the need for a model: nothing reads the fix to guess the click.

**Proposed, not yet confirmed:** everything in §4 beyond A1–A3.

## 4. The design

A **standing answer** is a person's answer to one recurring reason for asking, on one repository, applied until it
is withdrawn: *"on telegram-mcp, when neither CI nor tests ran on a fix, push it"*.

### 4.1 Which reasons can have one

| Reason for asking | Standing answer |
|---|---|
| Neither CI nor tests ran on the fix | **Yes.** The case this is for. |
| A fix failed and its findings are blocked | **Yes**, as *retry once, then mark seen*: the attempt count is part of the answer. |
| CI ran and failed, timed out or could not be read | **No.** Evidence that is missing or bad where it was expected is not the same as none. |
| A sensitive fix on a public repository | **Not implied** by any other answer. Asks every time, at least at first. |
| A question from the arbiter | **No.** Each one is a different design choice. |

Reasons never spread: an answer to one says nothing about another, and nothing about another repository.

### 4.2 Giving one

- **The button.** An untested fix offers **Approve**, **Approve, and always on this repo**, and **Reject**.
- **It covers what is already waiting.** Approvals come in bursts, so the other untested fixes waiting on that
  repository go too, and the button says how many: *(3 more waiting)*. The hourly delivery cap still paces them.
- **The offer.** After 5 plain approvals in a row for the same reason on a repository, Lamplighter asks once: *"Do
  this myself from now on?"* After a no, it stays quiet for a good while. It never switches silently (§2.3).
- **Only a person gives one**, in the UI, or in the chat with a typed confirmation. The admin MCP may list and
  withdraw standing answers, never give one (invariant 9).

### 4.3 When it still asks

- The diff is over the size cap that delivery `auto` uses: 300 lines or 15 files, lockfiles not counted.
- The repository's `.lamplighter/config.yaml` sets `auto_submit: false`, or a gentler delivery than `push`.
- The check does not auto-submit there. A standing answer stands in for the missing evidence; it does not turn
  `auto_submit` on.

### 4.4 Taking it back

- **A revert** of a fix pushed under the answer withdraws it, with an Activity item that says so.
- **A switch on the repo page**, which lists each standing answer with who gave it, when, and on which fix.
- **A red line pauses it.** Since 0.24.0 Lamplighter reads the line's own CI and raises `ci.line` when it is red
  (architecture §7.3 step 4). While that alert is open, untested fixes ask again. This is the signal that was
  missing on browser-mcp, and the only one here that does not depend on a person noticing.
- **Not follow-up commits.** About 8% of landed fixes had a line changed by a person within 7 days, but some of
  those are release commits touching the same lines. Shown for information, not used to withdraw.

### 4.5 Keeping it visible

- An untested push is marked as such in Activity, with the standing answer it went out under.
- The repo page counts them: *"14 untested fixes pushed since Dec 28"*. If the repository starts to matter, that is
  the list to go back over.

### 4.6 What it would have saved

The 86 untested approvals come from at most 9 repositories. Pressing *always* the first time on each means **about 9
clicks instead of 86**, plus the fixes that still ask: at most 10 of the 102 approvals were over 224 lines, so fewer
still over the 300-line cap (files were not measured), and 3 were sensitive.

## 5. The tension with CI

A standing answer makes the question go away; so do tests or CI, which also make the fix safer. Worph agreed on
2026-12-16 that *when a repository has CI, it must be in the flow* (study-alpha-fleet §8, R9). On this fleet,
workflows mostly run on `main` only, so Lamplighter's branches get no result, and the repository looks as if it had
no CI.

So the two cases should read differently:

- **No CI and no tests**: offer the standing answer, with *Set up CI here* as a link beside the buttons.
- **CI exists but does not run on Lamplighter's branches**: say so first, and propose running it on pull requests.
  The standing answer stays available.

## 6. What is not recorded today

- **Who approved.** Approve and auto-submit both resolve the Activity item as `delivered`; the only difference is
  the text of a `DELIVERED` event ("by operator" or "by auto"), kept for `events_keep_days` (90).
- **Why it asked.** The reason is prose in the item's body, not a field. A standing answer needs it as a code.
- **What was offered, and what was picked.** Rejects and reverts write an `overrides` row; approvals write nothing.

The offer in §4.2 needs the first two. The button alone needs only the second.

## 7. Open questions

1. Should *CI exists but does not run on our branches* allow a standing answer at all, given R9?
2. After a red line turns green, does the answer resume by itself, or ask once?
3. Does a standing answer expire, for example after some months or when the repository gains its first release?
4. How long is "a good while" after a no to the offer?
