---
kind: patterns
title: Bad patterns
revision: 2
scopes: [diff, full]
agent: review
categories: [anti-idiom, unsafe-api, race, resource-leak, error-handling, n-plus-one, missing-timeout, unbounded-retry, unbounded-growth]
defaults: { enabled: true, delivery: pr, auto_submit: false, armed: false, cadence_days: 14, admission: arbiter, lean: admit }
---
Find known bad patterns for the languages in this repository: anti-idioms, unsafe or deprecated
APIs, races and missing awaits, leaked resources, error handling that loses information,
N+1 queries. Also what fails slowly under load: network calls, subprocesses, locks and waits
with no timeout (`missing-timeout`); retries with no limit, no backoff or no jitter, or that
retry what cannot succeed (`unbounded-retry`); queues, caches, buffers, maps and lists that grow
with input or time and that nothing bounds or evicts (`unbounded-growth`).

Every finding must point at the exact construct and say what goes wrong at runtime, not only
that it is unidiomatic. Security-relevant patterns belong to the security check — skip them here. For the
load patterns, say what input or outage makes it hang, storm or run out of memory; a bound that
exists elsewhere (a client default timeout, a proxy, a size limit upstream) means no finding.
