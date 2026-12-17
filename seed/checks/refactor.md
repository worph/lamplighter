---
kind: refactor
title: Complexity and duplication
revision: 3
scopes: [full]
agent: review
record: hinted        # only what the detectors measured over the standard (§5.5): the check converges
detectors:            # in the sandbox only; the thresholds come from the repository's standard, not from here
  - name: lizard
    image: docker.io/library/python:3.13-slim@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
    run:
      - sh
      - -c
      - |
        pip install --quiet --user --no-cache-dir --disable-pip-version-check lizard==1.26.1 >&2 || exit 2
        exec "$HOME/.local/bin/lizard" --csv \
          -x './node_modules/*' -x '*/node_modules/*' -x './vendor/*' -x '*/vendor/*' -x './dist/*' -x '*/dist/*' -x './build/*' \
          -x '*.min.js' -x '*.test.*' -x '*.spec.*' -x '*/__tests__/*' -x './test/*' -x './tests/*' -x '*_test.go' -x '*/generated/*' -x '*.generated.*' -x '*.pb.go' \
          .
    format: lizard-csv
    category: complexity
    ok_exit: []
  - name: jscpd
    image: docker.io/library/node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
    run:
      - sh
      - -c
      - |
        # --min-tokens 30 is the floor of standards.duplication_min_tokens (server/src/config): jscpd reports
        # every clone from that size up, and detect keeps those at or over the repository's standard.
        npx --yes jscpd@5.4.3 --min-tokens 30 --reporters json --silent --output /tmp/jscpd \
          --ignore '**/node_modules/**,**/vendor/**,**/dist/**,**/build/**,**/*.min.js,**/*.test.*,**/*.spec.*,**/__tests__/**,**/test/**,**/tests/**,**/*_test.go,**/generated/**,**/*.generated.*,**/*.pb.go,**/*.json,**/*.lock,**/*.md,**/*.yaml,**/*.yml' \
          . >&2 || exit 2
        f=/tmp/jscpd/jscpd-report.json
        [ -f "$f" ] || { echo '{"duplicates":[]}'; exit 0; }
        exec node -e 'const r=require(process.argv[1]);for(const d of r.duplicates||[])delete d.fragment;process.stdout.write(JSON.stringify({duplicates:r.duplicates||[]}))' "$f"
    format: jscpd-json
    category: duplication
    ok_exit: []
categories: [complexity, duplication]
defaults: { enabled: true, delivery: pr, auto_submit: false, armed: false, cadence_days: 30, admission: arbiter, lean: admit }
---
Bring the repository under its standard for complexity and duplication. The scanner results are
the only candidates: lizard measured every function whose cyclomatic complexity is over the
standard (`complexity`, anchored `path#function`), and jscpd every pair of files sharing a copied
block of the standard's size or more (`duplication`, anchored `<file>#clone:<other file>`). A
finding you record must use the scanner's anchor exactly: anything else is not measured, and is
dropped.

Confirm each result in the code before recording it. Leave a measured one, and say why in your
report, when the complexity or the copy is the honest shape of the problem: a parser or a state
machine whose branches are the grammar, a table of cases, generated code, a copy that must stay
apart because the two sides will change for different reasons (two API versions, a vendored
file). Report every other measured result, each with the fix in one or two sentences: the
scanners' list is the whole list, and what is left out of one round comes back as new in the next.

When fixing: behaviour must not change. Reduce complexity along the seams the function already
has: a guard clause instead of nesting, a named helper for a block that does one job, a lookup
table instead of a chain of branches over one value. Remove a duplicate by moving the shared code
to one place both sides call, next to where the code already lives, keeping the existing names
and style. Run the tests in the sandbox. Validation measures again: the addressed function must
be under the standard, the clone gone, and nothing new over it.

When validating: reject a change that only moves branches around to satisfy the scanner: helpers
with one caller and no meaning of their own, a function split in the middle of one job, a flag
parameter that selects between two behaviours. The code must read better than before, not only
measure lower.
