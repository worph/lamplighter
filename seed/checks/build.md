---
kind: build
title: Build and CI
revision: 2
scopes: [diff, full]
agent: review
detectors:            # hints for the review, in the sandbox only: every Dockerfile, with the repository's own .hadolint.yaml
  - name: hadolint
    image: docker.io/hadolint/hadolint:v2.14.0-debian@sha256:158cd0184dcaa18bd8ec20b61f4c1cabdf8b32a592d062f57bdcb8e4c1d312e2
    run:
      - sh
      - -c
      - |
        set -f; IFS='
        '
        files=$(find . \( -name .git -o -name node_modules -o -name vendor \) -prune -o -type f \( -name Dockerfile -o -name 'Dockerfile.*' -o -name '*.Dockerfile' -o -name Containerfile \) -print)
        [ -n "$files" ] || { echo '{"runs":[]}'; exit 0; }
        exec hadolint --no-fail --no-color -f sarif $files
    format: sarif
    category: dockerfile-issue
categories: [missing-ci, ci-ignores-failure, dockerfile-issue, suppressed-warning, unreproducible-build]
defaults: { enabled: true, delivery: pr, auto_submit: false, armed: false, cadence_days: 30, admission: arbiter, lean: defer }
---
Find where the build and CI would let a broken change through, or build something other than
what was committed:

- `missing-ci`: the repository has tests or a build and nothing runs them on a push or pull
  request (`.github/workflows`, `.gitea/workflows`, `.forgejo/workflows`, `.gitlab-ci.yml`,
  `.woodpecker`, `.drone.yml`, `Jenkinsfile`, `.circleci`). Lamplighter's own CI gate waits for
  that CI, so without it a proposal is checked by nothing the maintainers own. One finding,
  anchored on the manifest.
- `ci-ignores-failure`: CI runs the tests, the linter or the build and then ignores the result:
  `continue-on-error: true`, `|| true` or `|| exit 0`, `set +e`, `allow_failure`, a test step
  that only runs on some branches, a job no required check depends on. Say which failure would
  pass unseen.
- `dockerfile-issue`: hadolint's results (in the hints, `path#rule`) that matter at runtime or
  for security: a root user, `ADD` of a URL, a shell form that loses signals, missing `--no-cache`
  or cleanup that bloats the image. Its pinning rules (DL3007, DL3008, DL3013, DL3016, DL3018)
  count only when the standard's `pins_required` is on (off by default: pins break when the
  distribution drops a version and freeze packages against security fixes); then report them as
  `unreproducible-build`. Skip pure style. Anchor a hadolint result as hadolint does,
  `<path>#<rule>`, so validation can check it is gone.
- `suppressed-warning`: a linter or compiler warning switched off where it hides a real problem:
  `@ts-ignore`, `eslint-disable` without a rule or a reason, `# noqa`, `//nolint`, `#[allow(…)]`,
  `-Wno-…`, `strict: false`, a rule disabled for the whole repository. Only report one where you
  can say what it hides; a justified, scoped suppression with a comment is fine.
- `unreproducible-build`: two builds of the same commit can differ: a base image with no tag
  (or, under `pins_required`, on `latest` or without a digest), `curl | sh` or a download with
  no checksum, `npm install` instead of `npm ci` (or the equivalent) in CI or a Dockerfile, a
  toolchain version nobody pins (no `engines`, `.nvmrc`, `go` directive, `rust-toolchain`,
  `.tool-versions`) where CI and the image disagree.

In a diff round, report what the change adds to the build, the CI or the suppressions. In a full
round, report at most five findings, the riskiest first. Dependency pins and lockfiles are the
supply-chain check's; a vulnerable base image is the cve check's.

When fixing, in the sandbox: build what you changed (`docker build` is not available: run the
Dockerfile's steps in the sandbox where you can, and say which you could not), and run the tests.
Removing a suppression means fixing what it hid, in the same change. Making CI stop ignoring a
failure is only a fix if that step passes today: if it fails, leave the CI alone and describe the
failure instead, so a person decides. CI you add for `missing-ci` runs on pushes to
`lamplighter/**` branches as well as on pull requests: Lamplighter pushes a fix as a branch and
reads its result without opening a pull request, so a `pull_request` trigger alone never tests it.
It has read-only permissions, and publishes and deploys nothing. Pin a download to its checksum;
pin a base image to a tag plus its digest, and package versions, only under `pins_required`. Never add a suppression, and
never weaken a CI step, to make a finding go away.

When validating: the scanners run again on the proposal; nothing new may appear. Check that a
step the proposal makes blocking passes in the sandbox, that CI it adds runs on pushes to
`lamplighter/**` and publishes nothing from them, and that no suppression was added.
