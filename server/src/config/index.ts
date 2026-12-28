import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import YAML from 'yaml'
import { z } from 'zod/v3'
import type { Env } from '../env.js'

/**
 * `config.yaml` on the volume is what is running. It is read at boot; the Settings page and the
 * admin tools change it through `updateConfig`, which applies the change to the live object *and*
 * writes it back into the file with comments kept (Touchstone's controls, 2026-10-27).
 */

/**
 * Ordered by how much each lets Lamplighter do on its own (a repository may only move down, §5.4).
 * `auto` lets the validator judge each fix (§9.2): a push for a plain fix, a PR (a branch on bare
 * git) for one with a decision in it or a doubt, a report for an overhaul. It may push, so it ranks
 * just below `push`.
 */
export const DELIVERIES = ['report', 'branch', 'pr', 'auto', 'push'] as const
export type Delivery = (typeof DELIVERIES)[number]

/** How a check's findings become work (§6.4): by rule, by the arbiter, or only when a person takes one. */
export const ADMISSIONS = ['always', 'arbiter', 'manual'] as const
export type Admission = (typeof ADMISSIONS)[number]
/** The arbiter's starting position for a check. */
export const LEANS = ['admit', 'defer'] as const

export const checkSettingsSchema = z
  .object({
    enabled: z.boolean(),
    delivery: z.enum(DELIVERIES),
    auto_submit: z.boolean(),
    armed: z.boolean(),
    cadence_days: z.number().int().min(1).max(365),
    admission: z.enum(ADMISSIONS),
    lean: z.enum(LEANS),
  })
  .partial()
export type CheckSettings = z.infer<typeof checkSettingsSchema>

export const inferenceSchema = z.object({
      driver: z.enum(['claude-code', 'openai', 'text']).default('claude-code'),
      url: z.string().default('http://beacon-backend:9300/mcp'),
      tool: z.string().default('claude-code__query_claude'),
      via: z.enum(['beacon', 'direct']).default('beacon'),
      model: z.string().default(''),
      workdir: z.string().default(''),
      timeout_s: z.number().int().min(30).max(14400).default(1800),
      max_tool_rounds: z.number().int().min(1).max(300).default(80),
})
export const identitySchema = z.object({
      name: z.string().default('Lamplighter'),
      email: z.string().default('lamplighter@localhost'),
})
export const scheduleSchema = z.object({
      enabled: z.boolean().default(true),
      rotation: z.boolean().default(false),
      tick_s: z.number().int().min(5).max(3600).default(30),
      poll_min: z.number().int().min(1).max(1440).default(15),
      debounce_min: z.number().int().min(0).max(120).default(2),
      quiet_min: z.number().int().min(0).max(1440).default(30),
      repair_turns: z.number().int().min(0).max(3).default(1),
      slots: z.number().int().min(1).max(16).default(2),
      tokens_per_hour: z.number().int().min(0).max(1_000_000_000).default(5_000_000),
      deliveries_per_hour: z.number().int().min(0).max(100).default(2),
      open_items_per_repo: z.number().int().min(1).max(100).default(5),
      events_keep_days: z.number().int().min(1).max(3650).default(90),
})

/** Images are pinned by digest: "present" is then exact, and an upgrade is a config change someone made. */
export const SANDBOX_IMAGES = {
  // The full variant, not -scm: Node 26 (the LTS since October 2026) needs libatomic, and native
  // npm and pip modules need a compiler. Under -scm every Node 26 install exited 127.
  base: 'docker.io/library/buildpack-deps:bookworm@sha256:a6dc188ea7bceef80df11e8a750580c5cc9f4a9a05fa343365b26d8b48109eb3',
  mise: 'docker.io/jdxcode/mise:2026.11.3@sha256:60a4852b1632aebb032c94bfbaf8196a1088c091bfd6cfa1ce8f182ab39c7d8e',
}

export const sandboxSchema = z.object({
      enabled: z.boolean().default(false),
      docker_url: z.string().default('tcp://lamplighter-docker:2375'),
      network: z.string().default('lamplighter-sandbox'),
      base_image: z.string().default(SANDBOX_IMAGES.base),
      mise_image: z.string().default(SANDBOX_IMAGES.mise),
      uid: z.number().int().min(1).max(65535).default(10001),
      cpus: z.number().min(0.25).max(32).default(2),
      memory_mb: z.number().int().min(256).max(131072).default(2048),
      pids: z.number().int().min(64).max(65536).default(512),
      run_timeout_s: z.number().int().min(10).max(3600).default(600),
      command_timeout_s: z.number().int().min(30).max(7200).default(1800),
      cache_max_gb: z.number().min(1).max(1000).default(20),
})
export type SandboxConfig = z.infer<typeof sandboxSchema>

/**
 * The CI gate (§7.3 step 4): a validated proposal's branch is pushed and the repository's own CI
 * (GitHub checks and statuses, Gitea Actions) must pass on it before it is ready.
 */
export const ciSchema = z.object({
      enabled: z.boolean().default(true),
      appear_min: z.number().int().min(1).max(240).default(10),
      timeout_min: z.number().int().min(5).max(1440).default(120),
})
export type CiConfig = z.infer<typeof ciSchema>

/**
 * The standard a repository is held to (invariant 14, §5.5). Finite on purpose: once a repository
 * meets it, the checks that measure it have nothing left to do. Resolved default → config → group
 * → repo; the repository's own file may only relax it (repos/inrepo.ts `narrowStandards`).
 */
export const standardsSchema = z.object({
  complexity_max: z.number().int().min(1).max(1000).default(15),
  // The floor matches jscpd's `--min-tokens 30` in seed/checks/refactor.md: jscpd reports clones from
  // that size up and detect filters them to this standard, so a lower standard would find nothing more.
  duplication_min_tokens: z.number().int().min(30).max(10000).default(100),
  // Off by default (alpha-fleet study R6): a new major is churn. The cve check moves a dependency
  // when a vulnerability needs it, and eol-runtime moves runtimes. On, `major_lag` says how far
  // behind is too far.
  majors_required: z.boolean().default(false),
  major_lag: z.number().int().min(0).max(20).default(1),
  runtime_eol_days: z.number().int().min(0).max(3650).default(90),
  ci_required: z.boolean().default(true),
  tests_required: z.boolean().default(true),
  // Off by default (R6): exact package pins and `latest` in a Dockerfile (hadolint's PIN_RULES)
  // break when the distribution drops the version, and freeze packages against security fixes,
  // unless something such as Renovate keeps them current.
  pins_required: z.boolean().default(false),
})
export type Standards = z.infer<typeof standardsSchema>
export const standardsPatchSchema = z.object(standardsSchema.shape).partial().strict()
export type StandardsPatch = z.infer<typeof standardsPatchSchema>

export const configSchema = z.object({
  public_url: z.string().default('http://lamplighter-backend:8080'),
  inference: inferenceSchema.default({}),
  identity: identitySchema.default({}),
  schedule: scheduleSchema.default({}),
  sandbox: sandboxSchema.default({}),
  ci: ciSchema.default({}),
  standards: standardsSchema.default({}),
  checks: z.record(z.string(), checkSettingsSchema).default({}),
})
export type Config = z.infer<typeof configSchema>

const TEMPLATE = `# Lamplighter configuration. Read at boot; the Settings page writes changes back here.

# How the inference backend reaches Lamplighter's workspace endpoint (the agent's callback).
public_url: __PUBLIC_URL__

inference:
  driver: __DRIVER__         # claude-code (MCP query_claude) | openai (any /chat/completions with tools) | text (/chat/completions without tools, e.g. Claude Code's API)
  url: __URL__
  tool: __TOOL__             # claude-code only
  via: __VIA__               # claude-code only: beacon (aggregator \`call\` envelope) | direct
  model: "__MODEL__"         # openai and text only
  workdir: ""                # claude-code only: agent cwd, empty = the backend's default
  timeout_s: 1800            # one session (round or proposal)
  max_tool_rounds: 80        # openai and text only: Lamplighter runs the tool loop

identity:                    # author of every commit Lamplighter makes
  name: Lamplighter
  email: lamplighter@localhost

schedule:
  enabled: true              # the tick: polling, queue, delivery status
  rotation: false            # full rounds by cadence across the fleet (spends budget)
  tick_s: 30
  poll_min: 15               # how often each remote is fetched (webhooks make it immediate)
  debounce_min: 2            # pushes closer than this coalesce into one diff round
  quiet_min: 30              # diff rounds other than security and cve wait for this long without a push
  repair_turns: 1            # after validation rejects a fix, the author gets this many more turns with the objections; and as many, counted apart, after the repository's CI fails it
  slots: 2                  # concurrent agent sessions
  tokens_per_hour: 5000000   # model tokens (in + out) per rolling hour across the fleet; detector-only rounds are free
  deliveries_per_hour: 2     # branches / PRs / pushes per rolling hour across the fleet
  open_items_per_repo: 5     # attention cap: no new proposal while a repo has this many open items waiting on a person (records and reports do not count)
  events_keep_days: 90       # the operations log keeps this many days of history

sandbox:                     # a credential-free container per session, to run tests, package managers and scanners
  enabled: __SANDBOX_ENABLED__
  docker_url: __DOCKER_URL__ # docker-socket-proxy (never the socket itself), or unix:///var/run/docker.sock in development
  network: lamplighter-sandbox # the sandboxes' own network: not pcs, so they cannot reach Beacon or the admin MCP
  uid: 10001                 # every sandbox runs as this user, with every capability dropped
  cpus: 2                    # per sandbox
  memory_mb: 2048
  pids: 512
  run_timeout_s: 600         # one \`run\` call by the model
  command_timeout_s: 1800    # one validation command (install + tests)
  cache_max_gb: 20           # toolchain and package caches; past this they are emptied

ci:                          # the repository's own CI as the last gate: push the fix branch, wait for its checks
  enabled: true
  appear_min: 10             # no CI reported on the branch after this long: the repo has none for it, go on without
  timeout_min: 120           # CI still running after this long: stop waiting, a person decides

standards:                   # what "up to standard" means; groups and repos override, a repo's own file may only relax
  complexity_max: 15         # cyclomatic complexity per function (lizard): above it, refactor
  duplication_min_tokens: 100 # a copied block this long or longer is duplication (jscpd)
  majors_required: false     # deps: follow new majors (off: cve moves a dependency when a vulnerability needs it)
  major_lag: 1               # with majors_required: majors a dependency may be behind its latest before it must move
  runtime_eol_days: 90       # report a runtime (Node, Python, Go, a base image) this many days before its end of life
  ci_required: true          # a repository with tests or a build must run them in CI
  tests_required: true       # a repository with code must have tests
  pins_required: false       # build: Dockerfiles pin package versions, never \`latest\` (only with Renovate or similar keeping pins current)

# Per-check overrides of the defaults in checks/<kind>.md. Group and repo settings override these.
checks: {}
`

export class ConfigStore {
  private doc: YAML.Document
  current: Config

  constructor(private readonly file: string, env: Env) {
    if (!existsSync(file)) {
      const s = env.seed
      writeFileSync(
        file,
        TEMPLATE.replace('__PUBLIC_URL__', s.publicUrl ?? 'http://lamplighter-backend:8080')
          .replace('__DRIVER__', s.inferenceDriver ?? 'claude-code')
          .replace('__URL__', s.inferenceUrl ?? 'http://beacon-backend:9300/mcp')
          .replace('__TOOL__', s.inferenceTool ?? 'claude-code__query_claude')
          .replace('__VIA__', s.inferenceVia ?? 'beacon')
          .replace('__MODEL__', s.inferenceModel ?? '')
          .replace('__SANDBOX_ENABLED__', s.dockerUrl ? 'true' : 'false')
          .replace('__DOCKER_URL__', s.dockerUrl ?? 'tcp://lamplighter-docker:2375'),
      )
    }
    this.doc = YAML.parseDocument(readFileSync(file, 'utf8'))
    // 0.14.0: the hourly budget counts tokens, not sessions. Replace the old key, so the file does
    // not suggest a session cap still applies.
    if (this.doc.hasIn(['schedule', 'sessions_per_hour'])) {
      this.doc.deleteIn(['schedule', 'sessions_per_hour'])
      if (!this.doc.hasIn(['schedule', 'tokens_per_hour'])) this.doc.setIn(['schedule', 'tokens_per_hour'], scheduleSchema.parse({}).tokens_per_hour)
      writeFileSync(file, this.doc.toString())
    }
    this.current = configSchema.parse(this.doc.toJS() ?? {})
  }

  /** Set one scalar at the root of the file (e.g. `public_url`). */
  setRoot(key: 'public_url', value: string): Config {
    const parsed = configSchema.parse({ ...((this.doc.toJS() as object) ?? {}), [key]: value })
    this.doc.set(key, value)
    writeFileSync(this.file, this.doc.toString())
    this.current = parsed
    return parsed
  }

  /** Apply `patch` at `path` (e.g. ['inference']), validate the whole result, then persist. */
  update(path: string[], patch: Record<string, unknown> | null): Config {
    const candidate = structuredClone(this.doc.toJS() ?? {}) as Record<string, unknown>
    let node: Record<string, unknown> = candidate
    for (const key of path.slice(0, -1)) {
      node[key] = (node[key] as Record<string, unknown>) ?? {}
      node = node[key] as Record<string, unknown>
    }
    const last = path[path.length - 1]!
    if (patch === null) delete node[last]
    else node[last] = { ...((node[last] as Record<string, unknown>) ?? {}), ...patch }
    const parsed = configSchema.parse(candidate)

    if (patch === null) this.doc.deleteIn(path)
    else for (const [k, v] of Object.entries(patch)) this.doc.setIn([...path, k], v)
    writeFileSync(this.file, this.doc.toString())
    this.current = parsed
    return parsed
  }
}
