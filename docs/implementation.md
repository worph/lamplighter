# Lamplighter: implementation

**Status: v1, 2026-11-19.** What [architecture.md](architecture.md) became in code, how to run and
test it, and what is left.

---

## 1. Stack

The same as the siblings, so code and habits move between them.

| Concern | Choice | From |
|---|---|---|
| Language | TypeScript, Node 22, ESM | both |
| Layout | npm workspaces `server/`, `web/` | Newsdesk |
| HTTP | Fastify 5; `@fastify/static` serves the built SPA on the same port | both |
| UI | React 19, Vite, react-router, react-query, Tailwind v4 | Newsdesk |
| DB | SQLite via `better-sqlite3`, plain SQL migrations (`server/src/db/migrations.ts`, append-only) | Newsdesk, minus drizzle |
| Validation | zod; `zod-to-json-schema` for tool schemas | Newsdesk |
| MCP | `@modelcontextprotocol/sdk`, stateless Streamable HTTP server (admin + workspace) | Newsdesk |
| Inference HTTP | `undici` dispatcher with no header/body timeout (agent sessions outlive Node's 300 s default) | — |
| Config | `config.yaml` on the volume, written back with comments kept (`yaml` Document API) | Touchstone |
| Checks | markdown + frontmatter on the volume (`yaml`), seeded from `seed/checks/` | Touchstone protocols |
| Git | the `git` CLI, wrapped (`forges/gitcli.ts`): never prompts, redacts credentials | — |
| Tests | vitest (`server/src/**/*.test.ts`) | both |

No login screen, following Aube's rule that AppShield owns access in deployment. The admin MCP
uses a bearer token, and the workspace endpoints use per-session tokens.

## 2. Layout

```
server/src/
  index.ts            composition root: db, config, checks, mirrors, sessions, scheduler, routes
  env.ts settings.ts events.ts context.ts
  config/             ConfigStore — config.yaml read, validated, written back
  db/                 openDb + migrations
  checks/             check files, settings resolution (default → config → group → repo)
  checks/detectors/   osv (package-lock.json → api.osv.dev), npm-outdated (registry latest, under the standard's major lag), runtime-eol (runtimes → endoflife.date); formats.ts reads SARIF, osv JSON, lizard CSV, jscpd JSON;
                      supply.ts: npm-lockfile, npm-licenses, npm-maintained
  forges/             gitcli, refs (OwnBranch brand, trailers), github, gitea, git, http, auth (credential resolution)
  repos/              registry (reads and the settings/policy writes), access (write access, credential check, forge alert), mirror (bare clone, fetch, worktrees, loop guard), push (the only ref writes), lineci (the watch on the line's own CI, alert `ci.line`), inrepo (the repository's `.lamplighter/` folder: read at fetch, narrows settings, check guidance)
  inference/          types, claude-code (MCP query_claude), openai (tool loop), text (tool loop without function calling), driverFor, extractJson
  tools/              workspace (the session toolset), admin (the MCP + chat registry)
  sessions/           session registry, prompts, engine (round, author, validate)
  sandbox/            the session sandbox: container spec, runtime, infra (network, volumes, caches), repo env (LAMPLIGHTER.md → devcontainer), image detectors, mechanical validation
  findings/           fingerprint, input hash, reconcile, dismiss/reopen
  admission/          rule per check, per-repo arbiter with precedents (admit / defer / decline); until.ts: what a deferral waits for, the sweep that re-judges it, duplicates that follow their twin, leads queued as probe rounds (queue.probe); questions.ts: choices left to a person, grouped across repos (§6.6)
  delivery/           afterReady, deliver, merge, reject, revert, PR polling
  standing/           standing answers (architecture §9.3): given, offered, withdrawn; which untested fixes they cover, the retry of failed ones, the request for CI on Lamplighter's branches
  scheduler/          queue, tiers, poll, rotation, budget, slots, view
  activity/           inbox items, overrides
  quality/            the per-check quality report (architecture §11.4): outcomes, a person's judgements, follow-ups on the mirror, tokens
  usage/              token usage (architecture §11.5): recordUsage for sessions and chat, the per-day summary for the Metrics page
  hooks/              GitHub/Gitea push webhooks (HMAC) → repo due now
  chat/               administrator chat loop + prompt.md
  mcp/                /mcp/admin, /api/v1/mcp/workspace, /api/v1/ws/:tool
  api/                REST for the SPA; /status/activity, the public probe for an uptime monitor
web/src/pages/        Chat, Repos, Repo, Check, Round, Proposal, Activity, Metrics, Settings, Info (How it works)
seed/checks/          the thirteen checks;  seed/policy/default.md
deploy/Dockerfile     backend image (Debian slim + git, curl, openssh-client)
deploy/dev/           docker-compose.yml (lamplighter, +gitea, +mcp profiles), seed-fixtures.sh
Apps/Lamplighter/     store listing for a Yundera box: backend + beaconify + AppShield
```

## 3. How a round, a fix and a delivery run

1. **Trigger.** The tick (`schedule.tick_s`) fetches every repo that is due (`poll_min`, or
   immediately after a webhook). New commits on the line that are not Lamplighter's own (no
   `Lamplighter-Round:` trailer) queue a **diff** round for every enabled diff-scoped check.
   Rotation (off by default) queues **full** rounds by cadence or by a check-revision change. A
   person's request goes to the front.
2. **Dispatch.** Foreground first, then tier, then age. A job waits for: the debounce (pushes),
   the hourly token budget (`schedule.tokens_per_hour`, background agent work only), and the rule of one running job per
   (repo, check). At most `slots` run at once.
3. **Round.** A worktree at the head. Detector checks run their detectors. Review checks open a
   session: the prompt carries the check body, the policies, the repo's `LAMPLIGHTER.md` /
   `CLAUDE.md`, the scope, and the findings already known (with ids, so the model can link a
   repeat). The findings it records are reconciled (`findings/index.ts`): same fingerprint or
   `existing_id` means the same finding, a dismissal holds while the anchor's blob is unchanged,
   and a full round retires open findings it no longer sees. The round's report is stored; with
   delivery `report` it also becomes an Activity item (new or reopened findings, or a full LLM
   review), superseding the unread one for that repo and check.
4. **Proposal.** If the check's delivery is not `report` (any check, see below), and it is armed (or a
   person pressed Fix), and the repo is under its attention cap, and nothing is already in flight
   for that check, then an author job takes up to eight open findings. A fixing session edits
   the worktree; Lamplighter commits (identity from config, trailers) onto
   `lamplighter/<check>/<slug>-<date>-<id>` in the bare clone.
5. **Validation.** A fresh session reviews `base..head` as a diff, with the claimed fixes
   listed. A rejection the author can act on (review findings, a test regression, a scanner
   finding the change introduced) first gets a repair turn (`repairProposal`, 0.13.0): an author
   session on top of the rejected commit with the objections (`repairPrompt`), a second commit,
   and validation again; `proposals.repairs` counts them against `schedule.repair_turns`. With
   delivery `auto` (architecture §9.2) the validation session is also offered `judge_landing`
   (`finish` refuses an accepted change without it), and `resolveLanding` turns the verdict, under
   the size cap of `judgeLanding`, into the proposal's real `delivery`; `report` ends it `reported`
   with a report item (`dismissReport` in `admission/` dismisses its findings). The session is shown a
   person's `guidance` on the addressed findings (`decidedBlock`), and a `push` that follows one is
   judged too: `resolveNotedPush` sends it to review unless the validator says push. If validation still records anything once the repair turns are spent (or a repair makes no change), the proposal fails, and its findings return to admitted with
   `blocked_input` set, so the same input is not tried again. Since 0.11.0 only what the attempt
   showed is blocked (a re-scan that still reports some findings blocks only those; a moved line
   blocks nothing), and a person may retry a check's blocked findings (architecture invariant 7).
   Since 0.12.0 `failed_by` names the attempt: its error is shown on the finding and given to the
   next author, with a person's `guidance` note if they retried with one
   (`POST /api/v1/findings/:id/retry`). `liftStaleBlocks` (`findings/`), run by the scheduler
   after each fetch, unblocks a failed fix's findings once their file differs from the attempt's
   `base_sha`; if the code was fixed meanwhile, the next author changes nothing and the
   confirming round clears them.
6. **CI** (`delivery/index.ts` `startCi` / `pollCi`, architecture §7.3 step 4). If the change is
   sensitive, the repo is public (visibility re-read) and delivery is `pr` or `branch`, it is
   **held** first and nothing is pushed (since 0.12.0 a sensitive `push` goes on, neutrally named).
   Otherwise, on GitHub and Gitea with `ci.enabled`, the own branch is pushed and the
   proposal waits in state `ci`; the tick reads the forge's checks and statuses on its commit once
   a minute. Red where the base is not → branch deleted, and while `proposals.ci_repairs` is below
   `schedule.repair_turns` the proposal stays in `ci` with an author job queued (`queueCiRepair`):
   a repair turn with the CI's log (`repairAfterCi` in `sessions/engine.ts`), then validation and
   the CI again. With no turn left, or a repair that does not work out → `failed`. Green, none within
   `ci.appear_min`, a timeout or an unreadable CI → **ready**, with the result on `proposals.ci`.
7. **Ready.** With auto-submit, machine evidence (CI passed, or no CI and the sandbox tests ran) or,
   for a fix nothing tested, an `untested` standing answer that covers it (`untestedAnswer` in
   `standing/`, architecture §9.3), and under the hourly delivery cap, it is **delivered**;
   failing that, an Activity item asks for approval. One held back only by the cap is marked
   `auto_waiting`, and the tick delivers it when the hour allows.
8. **Delivery.**
   - `push` fast-forwards the line: the remote rejects anything else, and `fastForwardLine`
     checks ancestry first. A branch pushed for CI is then deleted. If the line moved
     (`LineMovedError`), `rebaseOnLine` cherry-picks the proposal's commits onto the new head in a
     throwaway worktree; clean → new `base_sha`/`head_sha`, CI again (`startCi`), then `offer`;
     conflicting or past `MAX_REBASES` (3) → `stale` (0.12.2).
   - `branch` pushes the own branch; Merge (typed confirmation) fast-forwards and deletes it.
   - `pr` pushes the branch and opens a labelled PR. A poll every five minutes follows it:
     merged → landed and branch deleted; closed → rejected, branch deleted, findings blocked
     on this input.

## 4. Configuration

`/DATA/config.yaml` is seeded on first boot from env and is what runs afterwards. Settings writes it back.
A repository's own `.lamplighter/config.yaml` can then narrow a check's settings for that repo only (architecture §5.4).

| Env (first boot only) | Key | Meaning |
|---|---|---|
| `LAMPLIGHTER_INFERENCE_DRIVER` | `inference.driver` | `claude-code`, `openai` or `text` |
| `LAMPLIGHTER_INFERENCE_URL` | `inference.url` | MCP endpoint (Beacon or the container) / OpenAI base URL |
| `LAMPLIGHTER_INFERENCE_TOOL` | `inference.tool` | `claude-code__query_claude` behind Beacon, `query_claude` direct |
| `LAMPLIGHTER_INFERENCE_VIA` | `inference.via` | `beacon` or `direct` |
| `LAMPLIGHTER_INFERENCE_MODEL` | `inference.model` | openai and text only |
| `LAMPLIGHTER_INFERENCE_BEARER` | (db, write-only) | bearer for the endpoint; Beacon needs none |
| `LAMPLIGHTER_PUBLIC_URL` | `public_url` | how the **backend** reaches Lamplighter's workspace endpoint |
| `LAMPLIGHTER_ADMIN_MCP_TOKEN` | (db) | admin MCP bearer, shared with the beaconify sidecar |
| `LAMPLIGHTER_DOCKER_URL` | `sandbox.docker_url` | docker-socket-proxy URL; set, it also seeds `sandbox.enabled: true` |
| `LAMPLIGHTER_DATA_DIR`, `_SEED_DIR`, `_PORT`, `_HOST`, `_LOG_LEVEL` | — | runtime (`_SEED_DIR` is where `seed/checks` and `seed/policy` are read from) |
| `LAMPLIGHTER_GATE_HOSTS` | — | runtime: comma-separated hosts of the access gate (AppShield); set, `/api/v1` answers 403 to any other TCP peer (`/api/v1/ws/:tool` and `/api/v1/mcp/workspace` keep their per-session tokens); unset, no restriction (local dev) |

A forge holds several **credentials** (table `credentials`): one per account Lamplighter speaks as
there — you, an organisation's token, a bot. A fine-grained GitHub token reaches one resource
owner, so personal and organisation repos on github.com are two credentials on one forge. Tokens
are set the way Touchstone sets its GitHub token: in Settings → Forges & credentials, with a guide
to what kind of token to make and how to scope it (fine-grained; Contents and Pull requests
read/write, Checks, Commit statuses and Actions read-only for the CI gate, Actions for the failing jobs' logs; only the monitored repositories). The exception is a repo owned by another personal
account where the token's account is only a collaborator: fine-grained tokens cannot reach it, so
that credential is a classic token with `public_repo` (or `repo` for private ones) and no `workflow`. They are stored in the database and **write-only**:
no route returns them (`PUT|DELETE /api/v1/credentials/:id/token`), and no chat or admin-MCP tool
can set one. Each save is checked in the same response (`repos/access.ts`): whose token it is, and
whether it may push to each monitored repo on its forge (account role, then the token's own
Contents grant). The checks rerun every 30 minutes.

Each repo uses one credential (`credentialFor`), first match wins:

1. pinned on the repo (`repos.credential_id`, the Repo page's "as" selector);
2. pinned on its group (`groups.credential_id`), when that credential is on the repo's forge;
3. **auto**: a credential whose last check says it may push there, the forge's default first;
4. the forge's default (its first credential, or the one marked default), which then cannot push.

With one credential per owner, step 3 assigns a whole fleet with no pins. Pins, like tokens, are
set only from Settings/the Repo page, never from the chat or admin MCP. A token a forge refuses,
or a repo no credential may push to, opens one alert per forge (`forge.<id>.auth`); a token that
merely cannot reach another owner's repos is not a fault. Fetches, pushes, PRs and the repo's
visibility all go through its credential; enrolling and discovery, before a repo has one, ask as
each credential in turn (`asAnyCredential`).

**No write access blocks fixing on that repo** (`writeAccess`): no proposal is drafted, validated or
delivered there, so nothing is authored only to fail at the push. Rounds and `report` delivery go
on; the Repo page says why and disables Fix, Armed, Auto-submit and the fixing delivery modes.
A forge with no credential (or no token) reads anonymously, so every repo on it is blocked this way.

Commits are authored by the repo's credential's `commit_name`/`commit_email` when set, else by
`identity.name` and `identity.email`; with no email anywhere (or the old default
`lamplighter@localhost`), a GitHub credential's account is used, by its noreply address.

## 5. Running it

### Locally (this workspace)

```bash
docker compose -f deploy/dev/docker-compose.yml --profile gitea --profile mcp up -d --build
docker exec lamplighter-dev seed-fixtures /DATA/fixtures
```

- UI at `http://localhost:8095`. Inference is preset to the local Beacon
  (`http://host.docker.internal:3000/mcp/`, via beacon). `public_url` is `http://localhost:8095`,
  because the local claude-code container is host-networked and reaches the published port
  that way.
- **Gitea** at `http://localhost:3300`. Create an admin and a token:

  ```bash
  docker exec -u git lamplighter-gitea gitea admin user create --admin --username lamp-admin --password … --email …
  docker exec -u git lamplighter-gitea gitea admin user generate-access-token --username lamp-admin --scopes all --raw
  ```

  Then seed `acme-web` there with `GITEA_URL=http://gitea:3000 GITEA_USER=… GITEA_TOKEN=… seed-fixtures /DATA/fixtures`.
  In Lamplighter, add a `gitea` forge with base URL `http://gitea:3000`, then a credential on it with that username and token.
- **Fixture forge**: add a `git` forge with base `/DATA/fixtures`, then repos `acme-api`,
  `tiny-cli` and `py-svc`. They carry a stale README, an unused file, vulnerable
  lodash/minimist/express and requests/PyYAML versions, an `eval()` on request input and a
  swallowed error; `acme-api` (a real lockfile, `node --test`) and `py-svc` (pytest) have test
  suites for the sandbox to validate fixes with.
- **Sandbox**: the dev stack runs `lamplighter-docker` (docker-socket-proxy on the host's socket)
  and seeds `sandbox.enabled: true`. Settings → Sandbox → **Test** pulls the base image and mise
  and creates the network and volumes (a few minutes the first time). Sandboxes run as uid 10001:
  on a Docker Desktop disk past ext4's root reserve, root can still write but that uid gets
  `ENOSPC`, so run them against another engine (a test box's socket over SSH) if that happens.
- **MCP**: the `mcp` profile announces `lamplighter` on the local Beacon (`mcp-net`); the tools
  appear as `lamplighter__*`.

### On a Yundera box

Install `Apps/Lamplighter/` (this repo is its own one-app store, like Touchstone and Newsdesk).
The backend is on `pcs` with:
- `LAMPLIGHTER_INFERENCE_URL=http://beacon-backend:9300/mcp` (via beacon), which is the same
  shared claude-code the other apps use;
- `LAMPLIGHTER_PUBLIC_URL=http://lamplighter-backend:8080`, so the agent calls back by service
  name and never through the SSO gate;
- `LAMPLIGHTER_GATE_HOSTS=lamplighter`, so only the AppShield gate reaches the admin REST API,
  and not the other containers on `pcs` (the claude-code agent among them).

The beaconify sidecar announces the admin MCP. AppShield 5.1 fronts everything, with platform SSO
and a generated fallback password. It opens one path, `/status`: `GET /status/activity` answers 200
while nothing in Activity waits on a person and 503 as soon as something does (proposals, open
branches and PRs, held fixes, alerts; not records), with counts by kind only, no titles or repos, so
an uptime monitor can say when Lamplighter needs a person. The store's `appshield-wiring` rule
forbids `ALLOWED_PATHS` for machine paths that act or read data; this probe is the deliberate
exception, and webhooks stay closed, so polling (`poll_min`) is how a box notices pushes. The official ClaudeCode listing ships with MCP **off**, so the preset
`query_claude` through Beacon works only on a box that enables it (yunderalabs does); elsewhere,
point Settings → Inference at an OpenAI-compatible API with function calling (driver `openai`), or,
for an endpoint without function calling such as the claude-code container's OpenAI API, use the
`text` driver.

Releases: bump the versions (`package.json`, `server/package.json`, `web/package.json`,
`package-lock.json`, `VERSION` in `server/src/mcp/index.ts`, and the image and `version` in
`Apps/Lamplighter/docker-compose.yml`), commit, tag `vX.Y.Z` and push both. The tag makes
`.github/workflows/docker-publish.yml` build and push `ghcr.io/worph/lamplighter:X.Y.Z`.

## 6. Verification done for v1

- `npm run typecheck` is clean, and `npm test` passes all 25 tests. They cover:
  - fingerprint stability;
  - the `OwnBranch` brand, and a grep test that `repos/push.ts` cannot force;
  - workspace path escapes;
  - lockfile parsing and version drift;
  - claude-code SSE parsing, failure classes, the Beacon envelope, and dead-login → `auth`;
  - the openai tool loop;
  - `extractJson`;
  - settings precedence;
  - reconcile (repeat linking, a dismissal held, then reopened when the file changes, full-round
    retirement);
  - the Gitea and GitHub REST clients against a stubbed fetch.
- **In the dev stack, end to end** (detector checks live; LLM steps driven by a scripted
  OpenAI-compatible stub, because the local claude-code's headless login had expired that day):
  - `cve`/`deps` found the planted lodash, minimist and express problems on the bare and Gitea
    repos; tiny-cli stayed lit.
  - `docs`: review → fix → independent validation → auto-push fast-forwarded the bare repo's
    `main`. The next poll logged `OWN_COMMITS … no round (loop guard)`. A foreign commit then
    queued five debounced diff rounds.
  - `dead-code` on Gitea → approved in Activity (browser) → PR #1 with the `lamplighter` label
    and a minimal diff. Closing it on Gitea → the proposal was rejected, the branch deleted, and
    the finding blocked from re-proposal.
  - `dead-code` on bare git → approved → branch pushed → Merge with the typed id (browser)
    fast-forwarded `main`, deleted the branch and marked the finding fixed.
  - The admin MCP through the local Beacon: `lamplighter__list_findings` answered. No approve,
    merge or push tool is offered.
  - The claude-code driver against the real local backend: probe green through Beacon. A
    session against the expired login was classified as an auth failure: round `blocked`, alert
    raised, no finding touched.
- **Not yet exercised end to end:** a real claude-code session doing a review (blocked on that
  login), the sensitive *held* path, webhooks from a forge, rotation over a day, and the chat
  against a real model.

## 7. Next

| Item | Why |
|---|---|
| Sandbox hardening (architecture §13.1): egress allowlist, gVisor, body-filtering proxy, cache LRU | the sandbox is at self-hosted-CI level; hosted coding agents add these |
| GitHub **private advisory** delivery for sensitive fixes on public repos | replaces holding PR/branch deliveries for a person |
| **Batching** (`weekly` cleanup PRs, one commit per finding) | review attention at fleet scale |
| `sensitive: when-reachable` (cve triage rating reachability) | today only `never` and `always` |
| Revert as a validated proposal | today `revertPush` reverts and fast-forwards directly |
| Admin MCP: `get_budget`, `get_policy`, `get_check`, `discover_repos`, `set_repo_group`, restore points, read-only mode | architecture §11.3 |
| Read `check_status.recommendedMaxConcurrent` | slots that follow the shared backend's memory |
| Web push for sensitive findings, PRs and alerts | as Newsdesk and Touchstone |
| Override review beside the policy prose | tighten policy from real decisions |
| Fleet onboarding in waves with `armed: false` | judge each check's noise before anything is submitted |
