---
kind: deps
title: Dependencies and runtimes
revision: 5
scopes: [full]
agent: none
detectors: [npm-outdated, runtime-eol]
categories: [outdated-major, outdated-minor, eol-runtime]
defaults: { enabled: true, delivery: report, auto_submit: false, armed: false, cadence_days: 7, admission: arbiter, lean: admit }
---
Detector-only, against the repository's standard (§5.5):

- Each direct dependency in package.json is compared with the registry's `latest`. A newer minor
  the declared range does not take is `outdated-minor`: minors are followed. Majors are followed
  only when the standard's `majors_required` is on (off by default: the cve check moves a
  dependency when a vulnerability needs it). Then a newer major is `outdated-major` once the
  dependency is more than the standard's `major_lag` majors behind (below 1.0, a minor counts as
  a major). A version the range already takes changes only the lockfile and is not reported;
  patch drift is not reported. A deprecated package is the supply-chain check's, a vulnerable
  one the cve check's.
- `eol-runtime`: every runtime the repository names (package.json `engines`, `.nvmrc`,
  `.node-version`, `.python-version`, `.tool-versions`, `go.mod`, Dockerfile `FROM`, compose
  `image:`, the `node-version`/`python-version`/`go-version` of CI workflows) is looked up on
  endoflife.date, and reported once its release is past, or within the standard's
  `runtime_eol_days` of, its end of life. Anchored `<file>#<product>`.

When fixing a dependency: bump the range in package.json, keeping its prefix style (`^`, `~`,
exact). For a major bump, read the dependency's usage in the code and adapt call sites the
changelog says changed; if you cannot tell, leave that finding. Move to the oldest major the
standard accepts only when the latest would take a redesign rather than an upgrade, and say so.

When fixing a runtime: move every place the repository names it together (engines, version
files, Dockerfiles, compose, CI matrices), to the release the finding names: the nearest one
supported past the standard's window, with long-term support where the runtime has it, not the
newest. The smallest step closes the finding with the least risk. Keep the image variant
(`-slim`, `-alpine`, `-bookworm`) and a pinned digest's style: re-pin to the new tag's digest,
or leave it to the build check if you cannot resolve it. Then build and run the tests: a change the new runtime
breaks is yours to fix in the code, until they pass.

In the sandbox, refresh the lockfile with the package manager (`npm install <name>@<range>`) and
run the tests: a major bump that breaks them is yours to fix in the code, until they pass.
Without the sandbox, do not hand-edit the lockfile: say in the summary that `npm install` must be
run before this lands.
