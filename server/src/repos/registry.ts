import { resolveSettings, type CheckDef, type ResolvedSettings } from '../checks/index.js'
import { narrow, narrowStandards, repoConfigOf, type Narrowed } from './inrepo.js'
import { standardsPatchSchema, type Standards, type StandardsPatch } from '../config/index.js'
import type { App } from '../context.js'
import type { Db } from '../db/index.js'
import { now } from '../db/index.js'
import { logEvent } from '../events.js'
import { forgeApi, forgeRow } from '../forges/index.js'
import { asAnyCredential } from '../forges/auth.js'

export interface RepoRow {
  key: string
  forge_id: string
  group_id: string
  owner: string
  name: string
  remote_url: string
  line: string
  visibility: 'public' | 'private'
  policy: string
  settings_json: string
  /** Pinned credential; null lets the group's pin, then auto, choose. */
  credential_id: string | null
  last_fetch_at: string | null
  last_head: string | null
  fetch_error: string | null
  created_at: string
  /** JSON `RepoConfig`: `.lamplighter/config.yaml` at the last fetched head (repos/inrepo.ts). */
  repo_config: string | null
  /** The last verdict of the line's own CI (`watchLines`); null before the first one. */
  line_ci: 'failure' | 'success' | null
}

export interface GroupRow {
  id: string
  name: string
  policy: string
  settings_json: string
  /** Pinned credential for the group's repos on that credential's forge. */
  credential_id: string | null
}

/** `<forge>~<owner>/<name>`. `~` survives encodeURIComponent, so a key is one URL segment. */
export function repoKey(forgeId: string, owner: string, name: string): string {
  return owner ? `${forgeId}~${owner}/${name}` : `${forgeId}~${name}`
}

export function getRepo(db: Db, key: string): RepoRow {
  const row = db.prepare('SELECT * FROM repos WHERE key = ?').get(key) as RepoRow | undefined
  if (!row) throw new Error(`no repo "${key}"`)
  return row
}

export function listRepos(db: Db): RepoRow[] {
  return db.prepare('SELECT * FROM repos ORDER BY key').all() as RepoRow[]
}

export function getGroup(db: Db, id: string): GroupRow {
  const row = db.prepare('SELECT * FROM groups WHERE id = ?').get(id) as GroupRow | undefined
  if (!row) throw new Error(`no group "${id}"`)
  return row
}

export function listGroups(db: Db): GroupRow[] {
  return db.prepare('SELECT * FROM groups ORDER BY name').all() as GroupRow[]
}

export function ensureDefaultGroup(db: Db, defaultPolicy: string): void {
  db.prepare("INSERT OR IGNORE INTO groups (id, name, policy) VALUES ('default', 'default', ?)").run(defaultPolicy)
}

export interface AddRepoInput {
  forge_id: string
  owner?: string
  name: string
  remote_url?: string
  line?: string
  group_id?: string
  visibility?: 'public' | 'private'
}

/** Visibility and line come from the forge when it can say; the input wins when given. */
export async function addRepo(db: Db, input: AddRepoInput): Promise<RepoRow> {
  const forge = forgeRow(db, input.forge_id)
  const api = forgeApi(forge)
  const owner = input.owner ?? ''
  let line = input.line
  let visibility = input.visibility
  let remote = input.remote_url
  if (forge.kind !== 'git') {
    // The forge credential travels with every fetch of this remote (http.extraHeader), so the
    // remote must be the forge's own clone URL. Compared as a string, never parsed: a URL parser
    // and git can read the same text as different hosts.
    const expected = api.cloneUrl(owner, input.name)
    if (remote !== undefined && remote !== expected) {
      throw Object.assign(new Error(`remote_url must be the forge's clone URL (${expected}) or left out`), { statusCode: 400 })
    }
    // Not enrolled yet, so no credential is chosen: ask as whichever one can see it.
    const info = await asAnyCredential(db, forge.id, (a) => a.repoInfo(owner, input.name))
    line ??= info.defaultBranch
    visibility ??= info.visibility
    remote ??= expected
  }
  const key = repoKey(forge.id, owner, input.name)
  const groupId = input.group_id ?? 'default'
  getGroup(db, groupId)
  db.prepare(
    `INSERT INTO repos (key, forge_id, group_id, owner, name, remote_url, line, visibility, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(key, forge.id, groupId, owner, input.name, remote ?? api.cloneUrl(owner, input.name), line ?? 'main', visibility ?? 'private', now())
  return getRepo(db, key)
}

export function parseSettings(json: string): Record<string, unknown> {
  try {
    return JSON.parse(json) as Record<string, unknown>
  } catch {
    // Unreadable settings count as none set: the defaults apply.
    return {}
  }
}

/**
 * A repo's effective settings for one check: defaults, then config, then its group, then itself —
 * then whatever the repository's own `.lamplighter/config.yaml` narrows (repos/inrepo.ts).
 */
export function settingsFor(app: App, repo: RepoRow, def: CheckDef): ResolvedSettings {
  return settingsDetail(app, repo, def).settings
}

/** `settingsFor`, with what the repository's file changed and what it was refused. */
export function settingsDetail(app: App, repo: RepoRow, def: CheckDef): Narrowed<ResolvedSettings> {
  const group = getGroup(app.db, repo.group_id)
  const operator = resolveSettings(def, app.config.current, parseSettings(group.settings_json), parseSettings(repo.settings_json))
  return narrow(operator, repoConfigOf(repo.repo_config)?.checks?.[def.kind])
}

/** `standards` from a group's or repo's settings; an unreadable entry counts as none set. */
function standardsOf(settings: Record<string, unknown>): StandardsPatch {
  const r = standardsPatchSchema.safeParse(settings.standards ?? {})
  return r.success ? r.data : {}
}

/**
 * The standard a repo is held to (§5.5): schema defaults, then config.yaml, then its group, then
 * itself, then what the repository's own file relaxes.
 */
export function standardsFor(app: App, repo: RepoRow): Standards {
  return standardsDetail(app, repo).settings
}

/** `standardsFor`, with what the repository's file relaxed and what it was refused. */
export function standardsDetail(app: App, repo: RepoRow): Narrowed<Standards> {
  const group = getGroup(app.db, repo.group_id)
  const defined = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<Standards>
  const operator: Standards = {
    ...app.config.current.standards,
    ...defined(standardsOf(parseSettings(group.settings_json))),
    ...defined(standardsOf(parseSettings(repo.settings_json))),
  }
  return narrowStandards(operator, repoConfigOf(repo.repo_config)?.standards)
}

// ── writes: one seam for every surface (REST, chat, admin MCP) ───────────────────────────

/**
 * Set standards on a group or a repo. Keys given are merged in; a key set to `null` is removed
 * (the level above applies again); `null` for the whole patch removes them all.
 */
export function setStandards(
  db: Db,
  level: 'group' | 'repo',
  id: string,
  patch: Record<string, unknown> | null,
  by?: string,
): void {
  const table = level === 'group' ? 'groups' : 'repos'
  const col = level === 'group' ? 'id' : 'key'
  const row = db.prepare(`SELECT settings_json FROM ${table} WHERE ${col} = ?`).get(id) as { settings_json: string } | undefined
  if (!row) throw new Error(`no ${level} ${id}`)
  const s = parseSettings(row.settings_json) as { standards?: Record<string, unknown> }
  if (patch === null) delete s.standards
  else {
    const next: Record<string, unknown> = { ...(s.standards ?? {}) }
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete next[k]
      else next[k] = v
    }
    s.standards = standardsPatchSchema.parse(next)
    if (!Object.keys(s.standards).length) delete s.standards
  }
  db.prepare(`UPDATE ${table} SET settings_json = ? WHERE ${col} = ?`).run(JSON.stringify(s), id)
  if (by) logEvent(db, { code: 'SETTINGS_SET', repo: level === 'repo' ? id : null, message: `standards (${level} ${id}) changed by ${by}: ${JSON.stringify(patch)}` })
}

/**
 * Write one check's settings on a group or a repo. `replace` swaps the check's entry for
 * `settings` (`null` or `{}` removes it); otherwise `settings` is merged into it. With `by`, the
 * change is logged as `SETTINGS_SET`.
 */
export function setCheckSettings(
  db: Db,
  level: 'group' | 'repo',
  id: string,
  check: string,
  settings: Record<string, unknown> | null,
  opts: { replace: boolean; by?: string },
): void {
  const table = level === 'group' ? 'groups' : 'repos'
  const col = level === 'group' ? 'id' : 'key'
  const row = db.prepare(`SELECT settings_json FROM ${table} WHERE ${col} = ?`).get(id) as { settings_json: string } | undefined
  if (!row) throw new Error(`no ${level} ${id}`)
  const s = parseSettings(row.settings_json) as { checks?: Record<string, unknown> }
  if (opts.replace) {
    s.checks = { ...(s.checks ?? {}) }
    if (settings === null || Object.keys(settings).length === 0) delete s.checks[check]
    else s.checks[check] = settings
  } else {
    s.checks = { ...(s.checks ?? {}), [check]: { ...((s.checks?.[check] as object) ?? {}), ...settings } }
  }
  db.prepare(`UPDATE ${table} SET settings_json = ? WHERE ${col} = ?`).run(JSON.stringify(s), id)
  if (opts.by) logEvent(db, { code: 'SETTINGS_SET', repo: level === 'repo' ? id : null, message: `${check} settings (${level} ${id}) changed by ${opts.by}: ${JSON.stringify(settings)}` })
}

/** Replace the prose policy of a group or a repo. With `by`, the change is logged as `POLICY_SET`. */
export function setPolicy(db: Db, target: 'group' | 'repo', id: string, policy: string, by?: string): void {
  if (target === 'group') {
    getGroup(db, id)
    db.prepare('UPDATE groups SET policy = ? WHERE id = ?').run(policy, id)
  } else {
    getRepo(db, id)
    db.prepare('UPDATE repos SET policy = ? WHERE key = ?').run(policy, id)
  }
  if (by) logEvent(db, { code: 'POLICY_SET', repo: target === 'repo' ? id : null, message: `${target} ${id} policy changed by ${by}` })
}
