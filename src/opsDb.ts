import type { Env, ProbeResult } from "./types";
import { matchesClinicalPolicy, redactSecrets } from "./security";

export const PUBLIC_WATCHER_SEEDS: ReadonlyArray<{ id: string; name: string; url: string }> = [
  {
    id: "tga-safety-alerts",
    name: "TGA Safety Alerts",
    url: "https://www.tga.gov.au/news/safety-alerts",
  },
  {
    id: "ranzcp-guidelines",
    name: "RANZCP Clinical Guidelines",
    url: "https://www.ranzcp.org/clinical-guidelines-publications/clinical-guidelines-publications-library",
  },
  {
    id: "wa-mha-2014",
    name: "WA Mental Health Act 2014 (MHC Public)",
    url: "https://www.mhc.wa.gov.au/about-us/legislation/mental-health-act-2014",
  },
];

const SCHEMA_STATEMENTS = [
  // The same table as notaryWorker.ts makes, so a Hub database without the notary can still be asked what was withdrawn.
  `CREATE TABLE IF NOT EXISTS notary_withdrawn (bot_id TEXT NOT NULL, rec_id TEXT NOT NULL, at_ms INTEGER NOT NULL,
    PRIMARY KEY (bot_id, rec_id))`,
  `CREATE TABLE IF NOT EXISTS admin_audit (
    ts TEXT NOT NULL,
    host TEXT NOT NULL,
    agent TEXT NOT NULL,
    command TEXT NOT NULL,
    tier TEXT NOT NULL CHECK (tier IN ('routine', 'risky')),
    requester TEXT NOT NULL,
    approver TEXT,
    outcome TEXT NOT NULL,
    args_sha256 TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS idx_admin_audit_ts ON admin_audit (ts DESC)",
  `CREATE TABLE IF NOT EXISTS monitor_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    checked_at TEXT NOT NULL,
    target TEXT NOT NULL,
    url TEXT NOT NULL,
    ok INTEGER NOT NULL,
    code INTEGER NOT NULL,
    latency_ms INTEGER NOT NULL,
    error TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_monitor_history_time ON monitor_history (checked_at DESC, target)`,
  `CREATE TABLE IF NOT EXISTS webhook_audit (
    id TEXT PRIMARY KEY,
    received_at TEXT NOT NULL,
    source TEXT NOT NULL,
    event_type TEXT NOT NULL,
    accepted INTEGER NOT NULL,
    reason TEXT NOT NULL,
    triage_urgency TEXT,
    triage_summary TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_webhook_audit_time ON webhook_audit (received_at DESC)`,
  `CREATE TABLE IF NOT EXISTS watcher_snapshots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL UNIQUE,
    last_checked_at TEXT,
    last_changed_at TEXT,
    content_sha256 TEXT,
    last_status INTEGER,
    last_error TEXT,
    snippet TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS share_links (
    token TEXT PRIMARY KEY,
    r2_key TEXT NOT NULL,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    downloads INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_share_links_expires ON share_links (expires_at)`,
  `CREATE TABLE IF NOT EXISTS alert_digest_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,
    text TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS alert_digest_sent (
    awst_date TEXT PRIMARY KEY,
    claimed_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY NOT NULL,
    expires_at_us INTEGER NOT NULL,
    record_json TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS approvals_expiry ON approvals (expires_at_us)`,
  // Independent of approvals so revocation can remove a record without erasing its use.
  `CREATE TABLE IF NOT EXISTS approval_claims (
    approval_id TEXT PRIMARY KEY NOT NULL,
    expires_at_us INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS approval_refusals (
    approval_id TEXT NOT NULL REFERENCES approvals (id),
    agent TEXT NOT NULL,
    reason TEXT NOT NULL,
    refused_at_us INTEGER NOT NULL,
    alerted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (approval_id, agent)
  )`,
  // Rules source snapshot (JOSA-1146). Refresh upserts and flags rows missing from the newest snapshot as stale; it never deletes.
  `CREATE TABLE IF NOT EXISTS rule_source (path TEXT PRIMARY KEY, sha TEXT NOT NULL, family TEXT NOT NULL, stale INTEGER NOT NULL DEFAULT 0, snap TEXT)`,
  `CREATE TABLE IF NOT EXISTS hub_action_dedupe (
    dedupe_key TEXT PRIMARY KEY,
    task_ref TEXT,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS hub_action_rate (
    bucket INTEGER PRIMARY KEY,
    count INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS incident_locks (
    key TEXT PRIMARY KEY,
    token TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
];

/** Columns added after a table first shipped. D1 has no ADD COLUMN IF NOT EXISTS, so each is added once and "duplicate column" is tolerated. */
const COLUMN_ADDITIONS: ReadonlyArray<{ table: string; column: string; ddl: string }> = [
  { table: "rule_source", column: "stale", ddl: "ALTER TABLE rule_source ADD COLUMN stale INTEGER NOT NULL DEFAULT 0" },
  { table: "rule_source", column: "snap", ddl: "ALTER TABLE rule_source ADD COLUMN snap TEXT" },
];

async function addMissingColumns(db: D1Database): Promise<void> {
  for (const c of COLUMN_ADDITIONS) {
    try {
      await db.prepare(c.ddl).run();
    } catch (err) {
      if (!/duplicate column/i.test(err instanceof Error ? err.message : String(err))) throw err;
    }
  }
}

let schemaReadyDb: D1Database | null = null;
const schemaInFlight = new WeakMap<D1Database, Promise<D1Database>>();

/**
 * Ensures the josh-edge-ops D1 tables and default public guideline watchers exist.
 */
export async function ensureOpsSchema(env: Env): Promise<D1Database | null> {
  const db = env.OPS_DB;
  if (!db) return null;
  if (schemaReadyDb === db) return db;
  const inflight = schemaInFlight.get(db);
  if (inflight) return inflight;

  const init = (async () => {
    const stmts = [
      ...SCHEMA_STATEMENTS.map((sql) => db.prepare(sql)),
      ...PUBLIC_WATCHER_SEEDS.map((seed) =>
        db
          .prepare("INSERT OR IGNORE INTO watcher_snapshots (id, name, url) VALUES (?, ?, ?)")
          .bind(seed.id, seed.name, seed.url),
      ),
    ];
    await db.batch(stmts);
    await addMissingColumns(db);
    schemaReadyDb = db;
    return db;
  })();
  schemaInFlight.set(db, init);
  try {
    return await init;
  } finally {
    schemaInFlight.delete(db);
  }
}

export async function logMonitorHistory(env: Env, results: ProbeResult[]): Promise<void> {
  if (!results.length) return;
  try {
    const db = await ensureOpsSchema(env);
    if (!db) return;
    const now = new Date().toISOString();
    const stmts = results.map((r) =>
      db
        .prepare(
          `INSERT INTO monitor_history (checked_at, target, url, ok, code, latency_ms, error)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          now,
          r.target.slice(0, 80),
          r.url.slice(0, 300),
          r.ok ? 1 : 0,
          r.code,
          r.latencyMs,
          r.error ? redactSecrets(r.error).slice(0, 240) : null,
        ),
    );
    await db.batch(stmts);
  } catch {
    // Non-fatal D1 logging failure must never break monitor probes.
  }
}

export async function logWebhookAudit(
  env: Env,
  entry: {
    id: string;
    received_at: string;
    source: string;
    event_type: string;
    accepted: number;
    reason: string;
    triage_urgency?: string | null;
    triage_summary?: string | null;
  },
): Promise<void> {
  try {
    const db = await ensureOpsSchema(env);
    if (!db) return;
    const rawSummary = entry.triage_summary ? redactSecrets(entry.triage_summary).slice(0, 240) : null;
    const safeSummary =
      rawSummary && matchesClinicalPolicy(rawSummary) ? "[REDACTED_CLINICAL_POLICY]" : rawSummary;
    await db
      .prepare(
        `INSERT OR IGNORE INTO webhook_audit
         (id, received_at, source, event_type, accepted, reason, triage_urgency, triage_summary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        entry.id.slice(0, 120),
        entry.received_at,
        entry.source.slice(0, 64),
        entry.event_type.slice(0, 100),
        entry.accepted,
        entry.reason.slice(0, 80),
        entry.triage_urgency ? entry.triage_urgency.slice(0, 32) : null,
        safeSummary,
      )
      .run();
  } catch {
    // Non-fatal D1 audit logging failure must never break webhook handling.
  }
}

const FORBIDDEN_SQL_KEYWORDS =
  /\b(insert|update|delete|drop|alter|create|replace|attach|detach|pragma|vacuum|reindex|trigger|transaction|begin|commit|rollback|into|sqlite_master|sqlite_schema|sqlite_temp_master)\b/i;

export function validateReadOnlySelectSql(rawSql: string, requestedLimit?: number): {
  sql: string;
  limit: number;
} {
  const trimmed = (rawSql || "").trim().replace(/;+\s*$/, "");
  if (!trimmed) {
    throw new Error("SQL query must be non-empty");
  }
  if (trimmed.length > 2000) {
    throw new Error("SQL query exceeds 2000 character limit");
  }
  if (trimmed.includes(";") || trimmed.includes("--") || trimmed.includes("/*") || trimmed.includes("*/")) {
    throw new Error("Multiple statements and SQL comments are not permitted");
  }
  if (!/^select\b/i.test(trimmed)) {
    throw new Error("Only read-only SELECT queries are permitted");
  }
  if (FORBIDDEN_SQL_KEYWORDS.test(trimmed)) {
    throw new Error("Write, DDL, PRAGMA, and system-table keywords are not permitted");
  }
  if (/\badmin_audit\b/i.test(trimmed)) {
    throw new Error("The admin audit table is owner-only");
  }
  if (/\bnotary_\w+/i.test(trimmed)) {
    throw new Error("The approval notary tables are not readable through this tool");
  }
  // A share token is the link's only lock. The names are refused anywhere, quoted or not; sqlite_dbpage reads raw pages.
  if (/share_links|r2_key|sqlite_dbpage/i.test(trimmed)) {
    throw new Error("Share links are not readable through this tool");
  }
  if (/\b(approvals|approval_claims|approval_refusals|alert_held|alert_prefs_log|hub_action_dedupe|hub_action_rate|incident_locks|today_asks|today_captures|today_rounds|library_review|new_systems|new_systems_log|hub_boards)\b/i.test(trimmed)) {
    throw new Error("Internal approval, alert, and lock tables are not readable through this tool");
  }
  const limit =
    typeof requestedLimit === "number" && Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(50, Math.floor(requestedLimit)))
      : 50;
  return {
    sql: `SELECT * FROM (${trimmed}) LIMIT ?`,
    limit,
  };
}

export async function runReadOnlyOpsQuery(
  env: Env,
  rawSql: string,
  requestedLimit?: number,
): Promise<{ ok: true; count: number; limit: number; rows: Record<string, unknown>[] }> {
  const { sql, limit } = validateReadOnlySelectSql(rawSql, requestedLimit);
  const db = await ensureOpsSchema(env);
  if (!db) {
    throw new Error("OPS_DB binding is not configured");
  }
  const res = await db.prepare(sql).bind(limit).all<Record<string, unknown>>();
  const rows = Array.isArray(res.results) ? res.results : [];
  return { ok: true, count: rows.length, limit, rows };
}

export async function pruneOpsDb(
  env: Env,
  options: { monitorRetentionDays?: number; noiseRetentionDays?: number; nowMs?: number } = {},
): Promise<{ ok: boolean; monitorDeleted: number; noiseDeleted: number; sharesDeleted: number }> {
  const db = await ensureOpsSchema(env);
  if (!db) {
    return { ok: false, monitorDeleted: 0, noiseDeleted: 0, sharesDeleted: 0 };
  }
  const nowMs = options.nowMs ?? Date.now();
  const monitorDays = Math.max(1, Math.min(365, Math.floor(options.monitorRetentionDays ?? 30)));
  const noiseDays = Math.max(1, Math.min(90, Math.floor(options.noiseRetentionDays ?? 7)));
  const monitorCutoff = new Date(nowMs - monitorDays * 24 * 3600 * 1000).toISOString();
  const noiseCutoff = new Date(nowMs - noiseDays * 24 * 3600 * 1000).toISOString();
  const webhookCutoff = new Date(nowMs - 30 * 24 * 3600 * 1000).toISOString();
  const prefsLogCutoff = nowMs - 90 * 24 * 3600 * 1000;

  const monRes = await db
    .prepare("DELETE FROM monitor_history WHERE checked_at < ?")
    .bind(monitorCutoff)
    .run();
  const noiseRes = await db
    .prepare("DELETE FROM webhook_audit WHERE reason = 'filtered_noise' AND received_at < ?")
    .bind(noiseCutoff)
    .run();
  await db.prepare("DELETE FROM webhook_audit WHERE received_at < ?").bind(webhookCutoff).run();
  await db.prepare("DELETE FROM hub_action_dedupe WHERE expires_at <= ?").bind(nowMs).run();
  await db.prepare("DELETE FROM hub_action_rate WHERE expires_at <= ?").bind(nowMs).run();
  await db.prepare("DELETE FROM incident_locks WHERE expires_at <= ?").bind(nowMs).run();
  try {
    await db.prepare("DELETE FROM alert_prefs_log WHERE at < ?").bind(prefsLogCutoff).run();
  } catch (err) {
    // alert_prefs_log is created lazily by alertSettings.ts.
    if (!/no such table/i.test(err instanceof Error ? err.message : String(err))) throw err;
  }

  let sharesDeleted = 0;
  const staleShares = await db
    .prepare(
      "SELECT token, r2_key FROM share_links WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?) LIMIT 200",
    )
    .bind(noiseCutoff, noiseCutoff)
    .all<{ token: string; r2_key: string }>();
  const shareRows = Array.isArray(staleShares.results) ? staleShares.results : [];
  if (shareRows.length > 0) {
    if (env.BACKUPS_R2 && typeof env.BACKUPS_R2.delete === "function") {
      for (const row of shareRows) {
        if (row.r2_key) {
          await env.BACKUPS_R2.delete(row.r2_key).catch(() => {});
        }
      }
    }
    for (let i = 0; i < shareRows.length; i += 50) {
      const chunk = shareRows.slice(i, i + 50);
      const placeholders = chunk.map(() => "?").join(", ");
      const delRes = await db
        .prepare(
          `DELETE FROM share_links WHERE token IN (${placeholders}) AND (expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?))`,
        )
        .bind(...chunk.map((r) => r.token), noiseCutoff, noiseCutoff)
        .run();
      sharesDeleted += Number(delRes.meta?.changes ?? 0);
    }
  }

  return {
    ok: true,
    monitorDeleted: Number(monRes.meta?.changes ?? 0),
    noiseDeleted: Number(noiseRes.meta?.changes ?? 0),
    sharesDeleted,
  };
}
