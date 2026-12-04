---
kind: dead-code
title: Dead code
revision: 2
scopes: [full]
agent: review
categories: [unused-export, unused-file, unused-function, unused-dependency, unreachable-code, stale-feature-flag]
defaults: { enabled: true, delivery: pr, auto_submit: false, armed: true, cadence_days: 14, admission: arbiter, lean: admit }
---
Find code that nothing uses: exported symbols never imported, files never imported or
referenced, functions never called, dependencies in the manifest never imported, branches that
can never run, and feature flags or config switches set the same way everywhere the repository
configures them (defaults, env files, deploy manifests, tests), so one side of every branch they
guard never runs (`stale-feature-flag`).

Before reporting, prove it with `grep`: search for the symbol name across the whole repository
(including tests, scripts, configs, docs and string references such as dynamic imports or
route tables). Entry points (main/bin/exports fields, framework conventions, CLI commands,
public library API) are not dead because nothing in the repo imports them. A flag that an
operator can still set (documented, read from the environment of a deployed service, or set
outside the repository) is not stale: report it only when every place it can come from is in
the repository and agrees.

Anchor each finding on the file that holds the dead code. When fixing: delete only what you
reported, and remove imports that become unused as a result. For a stale flag: keep the branch that
runs, delete the other, the flag, its default and its documentation, in one change.
