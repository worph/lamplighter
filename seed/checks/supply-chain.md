---
kind: supply-chain
title: Supply chain
revision: 1
scopes: [full]
agent: none
detectors: [npm-lockfile, npm-licenses, npm-maintained]
categories: [license-conflict, unknown-license, deprecated-package, unmaintained-package, missing-lockfile, unpinned-dependency]
defaults: { enabled: true, delivery: report, auto_submit: false, armed: false, cadence_days: 7, admission: arbiter, lean: defer }
---
Detector-only, npm for now (the root package.json and its workspaces, package-lock.json):

- `missing-lockfile`: dependencies are declared and no lockfile is committed, so two builds of
  the same commit can ship different code. `unpinned-dependency`: a spec the lockfile cannot hold
  still (`*`, `latest`, `>=2` without an upper bound, a git branch or tag, a tarball URL).
- `license-conflict`: a package that ships (dev dependencies do not) under a copyleft license
  (GPL, AGPL, EUPL…) in a project that is not, or under a restrictive one (SSPL, BUSL,
  Elastic, non-commercial) in any project. Weak copyleft (LGPL, MPL, EPL) is not reported.
  `unknown-license`: neither the lockfile nor the registry gives it a license.
- `deprecated-package`: the installed version of a direct dependency, or its latest release, is
  deprecated in the registry. `unmaintained-package`: its latest release is over two years old.

When fixing, in the sandbox, then run the package manager and the tests:

- Missing lockfile: `npm install --package-lock-only` with the npm the repository names, and
  commit the lockfile it writes. Unpinned spec: replace it with `^<the version the lockfile
  holds>`, or a git dependency with its current commit hash (`#<sha>`).
- Deprecated or unmaintained: the deprecation message often names the replacement. Prefer, in
  order: a newer version that is not deprecated, the platform's built-in (`fetch`, `crypto`,
  `node:test`…), a maintained package that does the same job. Adapt the call sites, and run the
  tests until they pass. If the replacement is a redesign rather than a swap, change nothing
  for that finding and say so.
- License conflict: a legal question before a code one. Replace the package, or the direct
  dependency that pulls it in (`npm explain <name>`), with one under a compatible license. When
  none exists, change nothing and say so: relicensing, an exception or accepting the risk is a
  person's decision. Never edit a license field to make a finding go away.
- Unknown license: read the package's own repository. If it carries a license the registry does
  not, nothing in this repository can fix that: change nothing and quote it in the summary, so
  a person can dismiss the finding. If it has none, treat it as a license conflict.

Validation runs the same detectors on the proposal: every addressed finding must be gone, and
nothing new may appear.
