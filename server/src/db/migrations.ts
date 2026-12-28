export const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE forges (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('github','gitea','git')),
    name TEXT NOT NULL,
    base_url TEXT,
    webhook_secret TEXT,
    created_at TEXT NOT NULL
  );

  -- An account on a forge: its token (write-only), what its check found, and who its commits are by.
  CREATE TABLE credentials (
    id TEXT PRIMARY KEY,
    forge_id TEXT NOT NULL REFERENCES forges(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    username TEXT,
    token TEXT,
    token_set_at TEXT,
    auth_json TEXT,
    commit_name TEXT,
    commit_email TEXT,
    is_default INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    policy TEXT NOT NULL DEFAULT '',
    settings_json TEXT NOT NULL DEFAULT '{}',
    credential_id TEXT REFERENCES credentials(id) ON DELETE SET NULL
  );

  CREATE TABLE repos (
    key TEXT PRIMARY KEY,
    forge_id TEXT NOT NULL REFERENCES forges(id),
    group_id TEXT NOT NULL REFERENCES groups(id),
    owner TEXT NOT NULL,
    name TEXT NOT NULL,
    remote_url TEXT NOT NULL,
    line TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'private',
    policy TEXT NOT NULL DEFAULT '',
    settings_json TEXT NOT NULL DEFAULT '{}',
    credential_id TEXT REFERENCES credentials(id) ON DELETE SET NULL,
    last_fetch_at TEXT,
    last_head TEXT,
    fetch_error TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE rounds (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL REFERENCES repos(key) ON DELETE CASCADE,
    check_kind TEXT NOT NULL,
    check_revision INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('round','author','confirm')),
    scope TEXT NOT NULL CHECK (scope IN ('diff','full')),
    base_sha TEXT,
    head_sha TEXT NOT NULL,
    proposal_id TEXT,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT,
    report TEXT,
    error TEXT,
    usage_json TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT
  );
  CREATE INDEX rounds_repo ON rounds(repo_key, check_kind, started_at);

  CREATE TABLE findings (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL REFERENCES repos(key) ON DELETE CASCADE,
    check_kind TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    category TEXT NOT NULL,
    anchor TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    severity TEXT NOT NULL DEFAULT 'minor',
    sensitive INTEGER NOT NULL DEFAULT 0,
    input_hash TEXT NOT NULL,
    state TEXT NOT NULL,
    first_round TEXT NOT NULL,
    last_round TEXT NOT NULL,
    proposal_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (repo_key, check_kind, fingerprint)
  );

  CREATE TABLE dismissals (
    finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
    reason TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    by TEXT NOT NULL,
    at TEXT NOT NULL
  );

  CREATE TABLE proposals (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL REFERENCES repos(key) ON DELETE CASCADE,
    check_kind TEXT NOT NULL,
    branch TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    head_sha TEXT,
    state TEXT NOT NULL,
    delivery TEXT NOT NULL,
    sensitive INTEGER NOT NULL DEFAULT 0,
    finding_ids TEXT NOT NULL,
    summary TEXT,
    patch TEXT,
    validation TEXT,
    submitted_ref TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE activity (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    repo_key TEXT,
    ref_id TEXT,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    url TEXT,
    sensitive INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'open',
    resolution TEXT,
    reason TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );

  CREATE TABLE overrides (
    id TEXT PRIMARY KEY,
    activity_id TEXT,
    proposed TEXT NOT NULL,
    decided TEXT NOT NULL,
    reason TEXT,
    at TEXT NOT NULL
  );

  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    level TEXT NOT NULL,
    code TEXT NOT NULL,
    repo_key TEXT,
    message TEXT NOT NULL,
    detail TEXT
  );

  CREATE TABLE queue (
    id TEXT PRIMARY KEY,
    job TEXT NOT NULL CHECK (job IN ('round','author')),
    repo_key TEXT NOT NULL REFERENCES repos(key) ON DELETE CASCADE,
    check_kind TEXT NOT NULL,
    scope TEXT NOT NULL,
    base_sha TEXT,
    head_sha TEXT,
    foreground INTEGER NOT NULL DEFAULT 0,
    tier INTEGER NOT NULL DEFAULT 5,
    trigger TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued',
    created_at TEXT NOT NULL,
    started_at TEXT
  );

  CREATE TABLE usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    round_id TEXT,
    agent INTEGER NOT NULL,
    tokens_in INTEGER,
    tokens_out INTEGER,
    cost_usd REAL,
    wall_ms INTEGER
  );

  CREATE TABLE chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    tool TEXT,
    pending TEXT,
    at TEXT NOT NULL
  );
  `,
  // A proposal for this finding failed or was refused against this input: do not try again
  // until the input changes (Touchstone's task memory, applied to findings).
  `ALTER TABLE findings ADD COLUMN blocked_input TEXT;`,
  // Ready and auto-submitting, held back by the hourly delivery cap: the tick delivers it later.
  `ALTER TABLE proposals ADD COLUMN auto_waiting INTEGER NOT NULL DEFAULT 0;`,
  // A repository command's result at one commit in one image (mechanical validation): a base is
  // judged once, however many proposals sit on it.
  `
  CREATE TABLE command_runs (
    repo_key TEXT NOT NULL,
    sha TEXT NOT NULL,
    command TEXT NOT NULL,
    image TEXT NOT NULL,
    ok INTEGER NOT NULL,
    exit INTEGER NOT NULL,
    ms INTEGER NOT NULL,
    timed_out INTEGER NOT NULL,
    tail TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (repo_key, sha, command, image)
  );
  `,
  // Admission (§6.4): a finding is raised by a source, then judged (admitted, deferred, declined)
  // before it can become work. Every judgement is a decision row; dismissals are one kind of it.
  // Rounds and the queue gain the arbiter's job, which SQLite only allows by rebuilding the table.
  `
  ALTER TABLE findings ADD COLUMN source TEXT NOT NULL DEFAULT 'round';
  ALTER TABLE findings ADD COLUMN source_ref TEXT;

  CREATE TABLE decisions (
    id TEXT PRIMARY KEY,
    finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE CASCADE,
    decision TEXT NOT NULL CHECK (decision IN ('admit','defer','decline','dismiss','take','reopen')),
    by TEXT NOT NULL CHECK (by IN ('rule','arbiter','user','mcp')),
    actor TEXT NOT NULL,
    rationale TEXT NOT NULL,
    precedents TEXT NOT NULL DEFAULT '[]',
    input_hash TEXT NOT NULL,
    check_revision INTEGER NOT NULL,
    session_id TEXT,
    at TEXT NOT NULL
  );
  CREATE INDEX decisions_finding ON decisions(finding_id, at);

  INSERT INTO decisions (id, finding_id, decision, by, actor, rationale, input_hash, check_revision, at)
    SELECT 'd_m' || rowid, finding_id, 'dismiss', 'user', by, reason, input_hash, 0, at FROM dismissals;
  DROP TABLE dismissals;

  CREATE TABLE rounds_new (
    id TEXT PRIMARY KEY,
    repo_key TEXT NOT NULL REFERENCES repos(key) ON DELETE CASCADE,
    check_kind TEXT NOT NULL,
    check_revision INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('round','author','confirm','arbitrate')),
    scope TEXT NOT NULL CHECK (scope IN ('diff','full')),
    base_sha TEXT,
    head_sha TEXT NOT NULL,
    proposal_id TEXT,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    summary TEXT,
    report TEXT,
    error TEXT,
    usage_json TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT
  );
  INSERT INTO rounds_new SELECT * FROM rounds;
  DROP TABLE rounds;
  ALTER TABLE rounds_new RENAME TO rounds;
  CREATE INDEX rounds_repo ON rounds(repo_key, check_kind, started_at);

  CREATE TABLE queue_new (
    id TEXT PRIMARY KEY,
    job TEXT NOT NULL CHECK (job IN ('round','author','arbitrate')),
    repo_key TEXT NOT NULL REFERENCES repos(key) ON DELETE CASCADE,
    check_kind TEXT NOT NULL,
    scope TEXT NOT NULL,
    base_sha TEXT,
    head_sha TEXT,
    foreground INTEGER NOT NULL DEFAULT 0,
    tier INTEGER NOT NULL DEFAULT 5,
    trigger TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued',
    created_at TEXT NOT NULL,
    started_at TEXT
  );
  INSERT INTO queue_new SELECT * FROM queue;
  DROP TABLE queue;
  ALTER TABLE queue_new RENAME TO queue;
  `,
  // 0.9.0: the CI gate. JSON `CiGate` while and after a proposal waits on the repository's own CI.
  `ALTER TABLE proposals ADD COLUMN ci TEXT;`,
  // 0.10.0: the repository's own `.lamplighter/config.yaml`, cached at the head it was read from (JSON `RepoConfig`).
  `ALTER TABLE repos ADD COLUMN repo_config TEXT;`,
  // 0.12.0: the last attempt that did not land for a finding (failed, rejected, reverted), and a
  // person's note for the next attempt. Both go into the author's prompt.
  `ALTER TABLE findings ADD COLUMN failed_by TEXT;
   ALTER TABLE findings ADD COLUMN guidance TEXT;
   UPDATE findings SET failed_by = (
     SELECT p.id FROM proposals p, json_each(p.finding_ids) j
      WHERE j.value = findings.id AND p.state IN ('failed','rejected','reverted')
      ORDER BY p.updated_at DESC LIMIT 1)
    WHERE blocked_input IS NOT NULL;`,
  // 0.13.0: how many repair turns a proposal had after validation rejected it.
  `ALTER TABLE proposals ADD COLUMN repairs INTEGER NOT NULL DEFAULT 0;`,
  // 0.13.1: findings raised again after a fix kept the fixed proposal's id, so no fix took them.
  `UPDATE findings SET proposal_id = NULL WHERE proposal_id IS NOT NULL AND state IN ('open','admitted','deferred','declined','dismissed','gone');`,
  // 0.15.2: the events log is trimmed, so rebases are counted on the proposal (like repairs), and
  // the log's readers by code and by repo get indexes.
  `ALTER TABLE proposals ADD COLUMN rebases INTEGER NOT NULL DEFAULT 0;
   UPDATE proposals SET rebases = (
     SELECT COUNT(*) FROM events WHERE code = 'PROPOSAL_REBASED' AND detail LIKE '%"proposal":"' || proposals.id || '"%');
   CREATE INDEX events_code ON events(code, at);
   CREATE INDEX events_repo ON events(repo_key, id);`,
  // 0.17.0: token usage per day. Rows keep the cache split, turns and models; `kind` names the
  // work (a round's kind, or `chat`, whose rows have no round), backfilled from the rounds.
  `ALTER TABLE usage ADD COLUMN kind TEXT;
   ALTER TABLE usage ADD COLUMN cache_read INTEGER;
   ALTER TABLE usage ADD COLUMN cache_write INTEGER;
   ALTER TABLE usage ADD COLUMN turns INTEGER;
   ALTER TABLE usage ADD COLUMN models TEXT;
   UPDATE usage SET kind = (SELECT kind FROM rounds WHERE rounds.id = usage.round_id) WHERE round_id IS NOT NULL;
   CREATE INDEX usage_at ON usage(at);`,
  // 0.18.0: delivery `auto`. How the validator judged the fix should land (JSON `Landing`); the
  // proposal's `delivery` then holds the mode it resolved to.
  `ALTER TABLE proposals ADD COLUMN landing TEXT;`,
  // 0.19.0: the architecture check is removed (out of Lamplighter's scope). Its queued work is
  // dropped and its live findings are gone; rounds and decisions stay as history.
  `DELETE FROM queue WHERE check_kind = 'architecture';
   UPDATE findings SET state = 'gone', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE check_kind = 'architecture' AND state IN ('open', 'admitted', 'deferred');`,
  // 0.20.0 (§6.6, D13): a deferral names the condition it waits for (JSON `Until`), an arbiter's
  // defer or decline may name a lead for a probe round (JSON `Lead`), a duplicate follows its twin,
  // and a queued probe round carries its files, brief and parent (JSON `Probe`). Existing deferrals
  // get their `until` at boot (`backfillUntil`), since the check's cadence lives in the config.
  `ALTER TABLE decisions ADD COLUMN until TEXT;
   ALTER TABLE decisions ADD COLUMN lead TEXT;
   ALTER TABLE findings ADD COLUMN duplicate_of TEXT;
   ALTER TABLE queue ADD COLUMN probe TEXT;`,
  // 0.22.0, stable lamps: a review check's finding is gone only after full rounds in a row miss it
  // (`missed`, §6.2), and each lamp's colour is kept with its changes, so how often lamps flip and how
  // long they stay green can be measured (§11.4). lamp_state holds the current colour, since when, and
  // when the lamp was first seen (before that its colour is unknown, so it is not counted).
  `ALTER TABLE findings ADD COLUMN missed INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE lamp_state (
     repo_key TEXT NOT NULL,
     check_kind TEXT NOT NULL,
     lamp TEXT NOT NULL,
     since TEXT NOT NULL,
     first_seen TEXT NOT NULL,
     PRIMARY KEY (repo_key, check_kind)
   );
   CREATE TABLE lamp_transitions (
     repo_key TEXT NOT NULL,
     check_kind TEXT NOT NULL,
     lamp_from TEXT NOT NULL,
     lamp_to TEXT NOT NULL,
     at TEXT NOT NULL
   );
   CREATE INDEX lamp_transitions_at ON lamp_transitions(at);
   CREATE INDEX lamp_transitions_repo ON lamp_transitions(repo_key, check_kind, at);`,
  // A fix the repository's CI refused gets its own repair turn, whatever validation used (§7.3).
  `ALTER TABLE proposals ADD COLUMN ci_repairs INTEGER NOT NULL DEFAULT 0;`,
  // 0.25.0, standing answers (§9.3): a person's answer to a recurring reason for asking, per
  // repository. Items keep why they asked (`ask`) and who answered (`resolved_by`), and proposals who
  // delivered them, which until now only the trimmed event log said: the past is read back from it.
  // `line_ci` is the last verdict of the line's own CI, and `auto_retried` the input a failed
  // finding had its one automatic retry on.
  `CREATE TABLE standing_answers (
     id TEXT PRIMARY KEY,
     repo_key TEXT NOT NULL REFERENCES repos(key) ON DELETE CASCADE,
     reason TEXT NOT NULL CHECK (reason IN ('untested','failed-fix')),
     given_by TEXT NOT NULL,
     given_at TEXT NOT NULL,
     proposal_id TEXT,
     withdrawn_at TEXT,
     withdrawn_by TEXT,
     withdrawn_why TEXT
   );
   CREATE UNIQUE INDEX standing_active ON standing_answers(repo_key, reason) WHERE withdrawn_at IS NULL;
   CREATE TABLE standing_declined (
     repo_key TEXT NOT NULL REFERENCES repos(key) ON DELETE CASCADE,
     reason TEXT NOT NULL,
     at TEXT NOT NULL,
     PRIMARY KEY (repo_key, reason)
   );
   ALTER TABLE activity ADD COLUMN ask TEXT;
   ALTER TABLE activity ADD COLUMN resolved_by TEXT;
   ALTER TABLE proposals ADD COLUMN delivered_by TEXT;
   ALTER TABLE proposals ADD COLUMN standing_id TEXT;
   ALTER TABLE repos ADD COLUMN line_ci TEXT;
   ALTER TABLE findings ADD COLUMN auto_retried TEXT;
   UPDATE proposals SET delivered_by = (
     SELECT substr(e.message, instr(e.message, ' by ') + 4) FROM events e
      WHERE e.code = 'DELIVERED' AND e.detail LIKE '%"proposal":"' || proposals.id || '"%' ORDER BY e.id DESC LIMIT 1);
   UPDATE activity SET ask = 'untested' WHERE kind = 'proposal-ready' AND body LIKE '%neither CI nor tests ran on it%';
   UPDATE activity SET resolved_by = (SELECT delivered_by FROM proposals WHERE id = activity.ref_id)
    WHERE kind = 'proposal-ready' AND resolution = 'delivered';
   UPDATE activity SET resolved_by = substr(reason, 12) WHERE kind = 'alert' AND resolution = 'retried' AND reason LIKE 'retried by %';`,
]
