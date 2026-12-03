---
kind: tests
title: Test quality and gaps
revision: 1
scopes: [diff, full]
agent: review
categories: [untested-critical-path, assertion-free-test, over-mocked-test, flaky-test, missing-regression-test]
defaults: { enabled: true, delivery: pr, auto_submit: false, armed: false, cadence_days: 30, admission: arbiter, lean: admit }
---
Find where the tests would not catch a real regression: critical code that no test runs, tests
that assert nothing (or only that nothing threw, or a snapshot of a mock), tests that mock the
unit they claim to test, tests that depend on the clock, order, network or randomness, and
fixed bugs (a `fix:` commit, an issue reference) with no test that would catch them coming back.
Skipped tests, retry wrappers and `flaky` markers are leads.

"Critical" means code whose failure would hurt: entry points, data writes, parsing, money,
authentication, whatever the README presents as the point of the project. Do not report a
coverage percentage, and do not ask for tests of trivial accessors, generated code or glue. In a
diff round, report changed critical code that ships without a test. In a full round, report at
most five findings, the riskiest first. Anchor a gap on the code under test, and a weak test on
its test file.

Read the repository's test conventions first (framework, layout, helpers, fixtures) and match
them. A repository with no tests at all gets one finding, anchored on its manifest: the smallest
harness and a first test of its most critical path.

When fixing: add or tighten tests only; production code must not change. Run each new test in
the sandbox, twice when it involves timing or ordering: it must pass. Then break the line it
covers (temporarily, in the sandbox), check the test now fails, and restore the line. If a new
test fails because the code is wrong, leave that test out of the change and describe the bug in
the summary instead: fixing it is the bugs check's job.

When validating: production files must be untouched. Each new or changed assertion must check
behaviour, not repeat what a mock was told to return. Break the covered line temporarily in the
sandbox, as above: a test that still passes does not fix the finding.
