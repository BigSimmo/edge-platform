CREATE TABLE IF NOT EXISTS monitor_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checked_at TEXT NOT NULL,
  target TEXT NOT NULL,
  url TEXT NOT NULL,
  ok INTEGER NOT NULL,
  code INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_monitor_history_time ON monitor_history (checked_at DESC, target);

CREATE TABLE IF NOT EXISTS webhook_audit (
  id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  source TEXT NOT NULL,
  event_type TEXT NOT NULL,
  accepted INTEGER NOT NULL,
  reason TEXT NOT NULL,
  triage_urgency TEXT,
  triage_summary TEXT
);
CREATE INDEX IF NOT EXISTS idx_webhook_audit_time ON webhook_audit (received_at DESC);

CREATE TABLE IF NOT EXISTS watcher_snapshots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  last_checked_at TEXT,
  last_changed_at TEXT,
  content_sha256 TEXT,
  last_status INTEGER,
  last_error TEXT,
  snippet TEXT
);

CREATE TABLE IF NOT EXISTS share_links (
  token TEXT PRIMARY KEY,
  r2_key TEXT NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  downloads INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_share_links_expires ON share_links (expires_at);
CREATE TABLE IF NOT EXISTS admin_audit (
  ts TEXT NOT NULL,
  host TEXT NOT NULL,
  agent TEXT NOT NULL,
  command TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('routine', 'risky')),
  requester TEXT NOT NULL,
  approver TEXT,
  outcome TEXT NOT NULL,
  args_sha256 TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_ts ON admin_audit (ts DESC);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY NOT NULL,
  expires_at_us INTEGER NOT NULL,
  record_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS approvals_expiry ON approvals (expires_at_us);

CREATE TABLE IF NOT EXISTS approval_claims (
  approval_id TEXT PRIMARY KEY NOT NULL,
  expires_at_us INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notary_withdrawn (bot_id TEXT NOT NULL, rec_id TEXT NOT NULL, at_ms INTEGER NOT NULL,
  PRIMARY KEY (bot_id, rec_id));

CREATE TABLE IF NOT EXISTS approval_refusals (
  approval_id TEXT NOT NULL REFERENCES approvals (id),
  agent TEXT NOT NULL,
  reason TEXT NOT NULL,
  refused_at_us INTEGER NOT NULL,
  alerted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (approval_id, agent)
);

CREATE TABLE IF NOT EXISTS alert_digest_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_digest_sent (
  awst_date TEXT PRIMARY KEY,
  claimed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rule_source (
  path TEXT PRIMARY KEY,
  sha TEXT NOT NULL,
  family TEXT NOT NULL,
  stale INTEGER NOT NULL DEFAULT 0,
  snap TEXT
);

CREATE TABLE IF NOT EXISTS hub_action_dedupe (
  dedupe_key TEXT PRIMARY KEY,
  task_ref TEXT,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS hub_action_rate (
  bucket INTEGER PRIMARY KEY,
  count INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS incident_locks (
  key TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
