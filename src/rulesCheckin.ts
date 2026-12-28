export const RULES_SOURCE_ID = "ai-rules";
const REPORT_PREFIX = RULES_SOURCE_ID + "/";
const REPORT_MAX_HOSTS = 200;
const HOST = /^[a-z0-9][a-z0-9._-]{0,63}(?![\s\S])/i;
const SHA256 = /^[a-f0-9]{64}(?![\s\S])/i;
const COMMIT = /^[a-f0-9]{40}(?![\s\S])/i;
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/;
const HEALTHY = new Set(["installed", "unchanged"]);
const STATUSES = new Set([
  ...HEALTHY,
  "refused",
  "fetch-failed",
  "held",
  "undone",
  "rolled-back",
  "waiting-canary",
  "waiting-canary-overdue",
  "config-error",
  "rollback-failed",
]);
const MAX_FUTURE_MS = 5 * 60_000;
const STREAK_GAP_MIN = 45;
const FINGERPRINT_FIELDS = ["source", "manifest_sha256", "commit", "reported_utc", "hold"];
// session_started_utc is optional: sent only by the ai-rules --hook mode.
const REPORT_FIELDS = new Set(["agent", "kind", "host", "status", "session_started_utc", ...FINGERPRINT_FIELDS]);

interface RulesFingerprint {
  host: string;
  source: "session" | "file";
  manifest_sha256: string;
  commit: string;
  reported_utc: string;
  status: string;
  hold: boolean;
  session_started_utc?: string;
}

export function isRulesFingerprint(body: Record<string, unknown>): boolean {
  const norm = (value: unknown) => String(value).trim().toLowerCase();
  return norm(body.agent) === RULES_SOURCE_ID && norm(body.kind) === "source" && FINGERPRINT_FIELDS.some((field) => Object.hasOwn(body, field));
}

/** Strict ISO-8601 UTC timestamp ("...Z", real calendar date); returns epoch ms or null. */
function parseUtcStamp(value: unknown): number | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const stamp = TIMESTAMP.exec(value);
  if (!stamp || stamp[0] !== value) return null;
  const date = new Date(stamp[1] + "Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== stamp[1] + ".000Z" || stamp[1].startsWith("0000")) return null;
  return date.getTime();
}

export function validateRulesFingerprint(body: Record<string, unknown>, nowMs = Date.now()) {
  const { agent, kind, host, source, manifest_sha256, commit, reported_utc, status, hold } = body;
  if (agent !== RULES_SOURCE_ID || kind !== "source" || Object.keys(body).some((key) => !REPORT_FIELDS.has(key))) return null;
  if (typeof host !== "string" || !HOST.test(host) || (source !== "session" && source !== "file")) return null;
  if (typeof manifest_sha256 !== "string" || !SHA256.test(manifest_sha256) || typeof commit !== "string" || !COMMIT.test(commit)) return null;
  if (typeof status !== "string" || !STATUSES.has(status) || typeof hold !== "boolean" || typeof reported_utc !== "string") return null;
  const reportedMs = parseUtcStamp(reported_utc);
  if (reportedMs === null) return null;
  // Sender clocks never drive state; a report dated well ahead of the server is refused.
  if (reportedMs > nowMs + MAX_FUTURE_MS) return null;
  let sessionStarted: string | undefined;
  if (Object.hasOwn(body, "session_started_utc")) {
    const startedMs = parseUtcStamp(body.session_started_utc);
    if (startedMs === null || startedMs > nowMs + MAX_FUTURE_MS) return null;
    sessionStarted = body.session_started_utc as string;
  }
  const report: RulesFingerprint = {
    host: host.toLowerCase(), source, manifest_sha256: manifest_sha256.toLowerCase(), commit: commit.toLowerCase(), reported_utc, status, hold,
    ...(sessionStarted ? { session_started_utc: sessionStarted } : {}),
  };
  return { report };
}

export async function storeRulesFingerprint(db: D1Database, report: RulesFingerprint, nowMs = Date.now()): Promise<boolean> {
  const received = new Date(nowMs).toISOString();
  // Only a live session report may start or extend the healthy streak; file reports reset it.
  const healthy = report.source === "session" && HEALTHY.has(report.status) && !report.hold;
  const key = REPORT_PREFIX + report.host;
  // A reserved key keeps the host row separate from the existing ai-rules source
  // heartbeat. Version holds the server receive time (ordering) and rules_json the report.
  const result = await db.prepare(
    `INSERT INTO agent_checkins (agent, kind, host, version, rules_version, status, interval_min, rules_json, first_seen_at, last_seen_at)
     SELECT ?, 'source', ?, ?, ?, ?, 30, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM agent_checkins WHERE agent = ?)
        OR (SELECT COUNT(*) FROM agent_checkins WHERE agent GLOB ?) < ?
     ON CONFLICT(agent) DO UPDATE SET
       version = excluded.version, rules_version = excluded.rules_version, status = excluded.status,
       rules_json = excluded.rules_json, last_seen_at = excluded.last_seen_at,
       first_seen_at = CASE
         WHEN agent_checkins.rules_version = excluded.rules_version
          AND agent_checkins.status = 'ok' AND excluded.status = 'ok'
          AND (julianday(excluded.last_seen_at) - julianday(agent_checkins.last_seen_at)) * 1440 <= ${STREAK_GAP_MIN}
         THEN agent_checkins.first_seen_at
         ELSE excluded.first_seen_at END
     WHERE excluded.version >= agent_checkins.version`,
  ).bind(key, report.host, received, report.manifest_sha256, healthy ? "ok" : "fail", JSON.stringify(report),
    received, received, key, REPORT_PREFIX + "*", REPORT_MAX_HOSTS).run();
  return result.meta.changes > 0 || (await db.prepare("SELECT agent FROM agent_checkins WHERE agent = ?").bind(key).first()) !== null;
}

export async function listRulesFingerprints(db: D1Database): Promise<RulesFingerprint[]> {
  const rows = await db.prepare("SELECT rules_json FROM agent_checkins WHERE agent GLOB ? ORDER BY host")
    .bind(REPORT_PREFIX + "*").all<{ rules_json: string }>();
  return rows.results.map((row) => JSON.parse(row.rules_json) as RulesFingerprint);
}

export async function readCanaryReceipt(db: D1Database, host: string, nowMs = Date.now()) {
  const row = await db.prepare("SELECT rules_json, first_seen_at, last_seen_at FROM agent_checkins WHERE agent = ?")
    .bind(REPORT_PREFIX + host.toLowerCase()).first<{ rules_json: string; first_seen_at: string; last_seen_at: string }>();
  if (!row) return null;
  const report = JSON.parse(row.rules_json) as RulesFingerprint;
  const { manifest_sha256, hold, source } = report;
  const checked = Date.parse(row.last_seen_at);
  const stale = !Number.isFinite(checked) || nowMs - checked > STREAK_GAP_MIN * 60_000;
  // File reports are never healthy evidence: no usable install time and a non-healthy status.
  const status = stale ? "stale" : source === "session" ? report.status : "unverified";
  return { status, manifest_sha256, installed_utc: source === "session" ? row.first_seen_at : null, checked_utc: row.last_seen_at, hold, source };
}

const MAX_STATUS_PAGES = 10;

/** Upstream refused the credential (401/403 when not rate-limited): a definitive answer, not a transient fault. */
export class RulesManifestRejectedError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("rules_manifest_rejected_" + status);
    this.status = status;
  }
}

/** Returns null when the status is definitively absent or unsuccessful; throws on transient upstream errors. */
export async function fetchExpectedRulesManifest(token = "", fetchImpl: typeof fetch = fetch): Promise<string | null> {
  // The combined status endpoint omits the creator. The list supplies it in the same request.
  // BigSimmo/ai-rules is PUBLIC: HTTP 404 is not a credential rejection (the optional token only raises rate limits).
  for (let page = 1; page <= MAX_STATUS_PAGES; page++) {
    const query = page === 1 ? "per_page=100" : `per_page=100&page=${page}`;
    const response = await fetchImpl(`https://api.github.com/repos/BigSimmo/ai-rules/commits/main/statuses?${query}`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "josh-edge-hub", ...(token ? { Authorization: "Bearer " + token } : {}) },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    // GitHub also answers 403 (and 429) for primary/secondary rate limits: those stay transient.
    const rateLimited = response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after");
    if (!rateLimited && (response.status === 401 || response.status === 403)) {
      await response.body?.cancel?.().catch(() => {});
      throw new RulesManifestRejectedError(response.status);
    }
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error("rules_manifest_upstream_" + response.status);
    }
    const statuses = await response.json();
    if (!Array.isArray(statuses)) throw new Error("rules_manifest_upstream_bad_shape");
    const latest = (statuses as Array<{
      context: string; state: string; creator?: { login: string }; description?: string;
    }>).find((status) => status.context === "cloud-rules/manifest");
    if (latest) {
      if (latest.state !== "success" || latest.creator?.login !== "github-actions[bot]") return null;
      const sha = /^manifest ([a-f0-9]{64})$/i.exec(latest.description ?? "")?.[1];
      return sha?.toLowerCase() ?? null;
    }
    if (statuses.length < 100) return null;
    const link = response.headers.get("link");
    if (link !== null && !/;\s*rel="next"/i.test(link)) return null;
  }
  return null;
}
