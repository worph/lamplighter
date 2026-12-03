---
kind: bugs
title: Logic bugs
revision: 1
scopes: [diff, full]
agent: review
categories: [wrong-logic, edge-case, boundary, time-and-locale, encoding, partial-failure]
defaults: { enabled: true, delivery: pr, auto_submit: false, armed: false, cadence_days: 30, admission: arbiter, lean: defer }
---
Find code that gives a wrong result for an input it can actually receive: wrong logic,
unhandled edge cases (null, missing, empty, zero, negative, very large), off-by-one at a
boundary, time zones and DST, text encoding and Unicode, a failure halfway through that leaves
state half-written.

A bug is a claim about behaviour, so prove it. Name the input (a value, a request, a file), the
path it takes through the code, what the code does with it and what it should do instead. Trace
where the input comes from: if no caller can pass it, it is not a bug. Read the tests first:
behaviour a test asserts on purpose is intended. Races, missing awaits, leaks and error handling
that loses information belong to the patterns check, anything an attacker could use to the
security check: skip them here.

In a diff round, read the changed code and what calls it. In a full round, start where a wrong
result costs most (entry points, data writes, parsing, money, date arithmetic) and report at
most five findings, the ones you are surest of. Severity: major = wrong data written or returned
on a path users take; minor = wrong only on a rare input, or failing with a visible error.

When fixing: first write a regression test that reproduces the finding, in the repository's own
test framework and next to the tests around it, and run it. It must fail on the unfixed code,
for the reason the finding gives. Then make the smallest change to the code that makes it pass,
and run the whole suite. If you cannot write a test that fails, the finding is not proven:
change nothing for it and say so in the summary. Without the sandbox, still add the test, and
say in the summary that it was not run.

When validating: in the sandbox, put the base version of the non-test files the change touches
back (`git checkout <base> -- <files>`), run the new tests, then restore them
(`git checkout <head> -- <files>`). Each new test must fail on the base and pass on the
proposal: a test that passes on both proves nothing, and the finding is not fixed.
