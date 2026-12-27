import { observedMonitorStatus, MONITOR_MAX_AGE_MS } from "../../../../src/monitorStatus.ts";

type StoredMonitor = {
  target?: string;
  url?: string;
  alerted_down?: number;
  last_error?: string | null;
  last_ok?: number;
  last_code?: number;
  last_latency_ms?: number;
  consecutive_failures?: number;
  last_checked_at?: string;
};


// Status responses only expose exact public routes confirmed in the pinned
// monitor builder and cloudflare.config.ts. Dynamic or changed routes require
// a refreshed trusted catalog; they are unknown here, never echo a stored URL.
const KNOWN_PUBLIC_ROUTES = new Map<string, string>([
  ["paperclip-hub", "https://paperclip-mcp.joshsimpson.me/api/health"],
  ["openclaw-cloud", "https://joshsimpson.me"],
  ["mail-mcp", "https://mail-mcp.joshsimpson.me/health/deep"],
  ["mail-mcp-tools", "https://mail-mcp.joshsimpson.me/mcp"],
  ["clinical-rag", "https://clinical-rag.joshsimpson.me/health"],
  ["clinical-rag-tools", "https://clinical-rag.joshsimpson.me/mcp"],
  ["zotero-mcp", "https://zotero-mcp.joshsimpson.me/health"],
  ["zotero-mcp-tools", "https://zotero-mcp.joshsimpson.me/mcp"],
  ["psychiatry-tools", "https://psychiatry.tools"],
  ["bedchart", "https://bedchart.com/sign-in"],
  ["ward-flow-backend", "https://ward-flow-backend-production.up.railway.app/healthz"],
]);
const KNOWN_TARGETS = new Set([
  ...KNOWN_PUBLIC_ROUTES.keys(), "ward-flow", "communication", "hermes-agent",
  "pc-watch", "crosswalk-relay",
]);

function normalizeTarget(target: unknown): string | undefined {
  return typeof target === "string" && KNOWN_TARGETS.has(target) ? target : undefined;
}

export function projectKnownUrl(target: string | undefined, value: unknown): string | null {
  const expected = target === undefined ? undefined : KNOWN_PUBLIC_ROUTES.get(target);
  if (expected === undefined || typeof value !== "string" || value.length > 256) return null;
  // Exact match or a trailing slash on a root URL only; no URL normalization of
  // attacker-controlled paths, credentials, query strings, fragments or schemes.
  if (value === expected || (new URL(expected).pathname === "/" && value === expected + "/")) return expected;
  return null;
}

export function normalizeReceiptTime(value: unknown, nowMs: number): string | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,3}))?(Z|[+-]\d\d:\d\d)$/.exec(value);
  if (!parts) return null;
  const local = parts[1] + "." + (parts[2] ?? "").padEnd(3, "0").slice(0, 3);
  // Check the calendar components before the offset is applied. Date.parse
  // alone rolls over impossible dates (e.g. Feb 29 in a non-leap year).
  const localMs = Date.parse(local + "Z");
  if (!Number.isFinite(localMs) || new Date(localMs).toISOString() !== local + "Z") return null;
  const millis = Date.parse(local + parts[3]);
  if (!Number.isFinite(millis) || millis > nowMs) return null;
  const normalized = new Date(millis).toISOString();
  return /^\d{4}-/.test(normalized) ? normalized : null;
}

const REAL_ACTION_TARGETS = new Set(["mail-mcp-tools", "clinical-rag-tools", "zotero-mcp-tools"]);
const MAX_RECEIPT_LATENCY_MS = 24 * 60 * 60_000; // over a day is not a usable probe receipt
const MAX_CONSECUTIVE_FAILURES = 2_147_483_647;

function boundedInteger(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
}
function validHttpCode(value: unknown): number | undefined {
  return value === 0 ? 0 : boundedInteger(value, 100, 599);
}
function expectedSuccessCode(target: string | undefined, code: number): boolean {
  // probeEndpoint in the pinned monitor builder accepts HTTP 200 only.
  // probeRealAction accepts 2xx only after parsing and validating the JSON tool list.
  // HTTP 204/205 cannot contain that required payload.
  return target !== undefined && REAL_ACTION_TARGETS.has(target)
    ? code >= 200 && code < 300 && code !== 204 && code !== 205
    : code === 200;
}

export function observationOf(row: StoredMonitor, nowMs: number) {
  const target = normalizeTarget(row.target);
  const verifiedUrl = projectKnownUrl(target, row.url);
  const normalizedLastCheckedAt = normalizeReceiptTime(row.last_checked_at, nowMs);
  const time = normalizedLastCheckedAt ?? "";
  const count = boundedInteger(row.consecutive_failures, 0, MAX_CONSECUTIVE_FAILURES);
  const code = validHttpCode(row.last_code);
  const okFlag = boundedInteger(row.last_ok, 0, 1);
  const alertFlag = boundedInteger(row.alerted_down, 0, 1);
  const latency = boundedInteger(row.last_latency_ms, 0, MAX_RECEIPT_LATENCY_MS);
  const consistent = verifiedUrl !== null && count !== undefined && code !== undefined &&
    okFlag !== undefined && alertFlag !== undefined && latency !== undefined &&
    (okFlag === 1 ? count === 0 && expectedSuccessCode(target, code) : count > 0);
  // A bad identity, route or malformed receipt is unknown, not a stale valid reading.
  // Retired is an explicit target policy independent of its historical receipt.
  const observedStatus = target === "crosswalk-relay" ? "retired" :
    consistent && normalizedLastCheckedAt !== null ?
      observedMonitorStatus({
        target,
        last_checked_at: time,
        last_ok: okFlag as number,
        consecutive_failures: count as number,
      }, nowMs) : "unknown";
  const ageMs = Date.parse(time);
  const observationAgeMs = observedStatus !== "unknown" &&
      Number.isFinite(ageMs) && nowMs >= ageMs ? nowMs - ageMs : null;
  const currentOk = observedStatus === "up" ? true :
    observedStatus === "degraded" || observedStatus === "down" ? false : null;
  const lastFailureCategory = code === undefined || okFlag !== 0 ? null :
    code === 401 ? "authentication" :
    code === 403 ? "permission_or_policy" :
    code === 429 ? "rate_limit" :
    code === 0 ? "transport_or_unverified" :
    code >= 500 ? "upstream_failure" :
    code >= 200 && code < 300 ? "response_contract" : "other_http_failure";

  return {
    observedStatus,
    currentOk,
    observationAgeMs,
    normalizedLastCheckedAt,
    receiptTargetVerified: verifiedUrl !== null,
    lastReceiptLatencyMs: latency ?? null,
    lastFailureCategory,
  };
}

export function summarizeMonitorRows(monitors: StoredMonitor[], nowMs: number) {
  const rows = monitors.map(row => {
    const record: StoredMonitor = row !== null && typeof row === "object" && !Array.isArray(row) ? row : {};
    const observation = observationOf(record, nowMs);
    // Keep legacy field names but never echo the stored free-text error or unexpected fields.
    return {
      target: normalizeTarget(record.target),
      url: projectKnownUrl(normalizeTarget(record.target), record.url),
      last_ok: boundedInteger(record.last_ok, 0, 1),
      last_code: validHttpCode(record.last_code),
      last_latency_ms: boundedInteger(record.last_latency_ms, 0, MAX_RECEIPT_LATENCY_MS),
      consecutive_failures: boundedInteger(record.consecutive_failures, 0, MAX_CONSECUTIVE_FAILURES),
      alerted_down: boundedInteger(record.alerted_down, 0, 1),
      last_checked_at: observation.normalizedLastCheckedAt,
      last_error: observation.lastFailureCategory,
      ...observation,
    };
  });
  const count = (s: string) => rows.filter(row => row.observedStatus === s).length;
  const active = rows.length - count("retired");
  return {
    monitors: rows,
    generatedAt: new Date(nowMs).toISOString(),
    freshnessMaxAgeMs: MONITOR_MAX_AGE_MS,
    monitorCoverage: {
      basis: "stored_rows_only",
      configuredTargetsVerified: false,
      active,
      retired: count("retired"),
      up: count("up"),
      down: count("down"),
      degraded: count("degraded"),
      stale: count("stale"),
      unknown: count("unknown"),
      allObservedActiveHealthy: active > 0 && active === count("up"),
    },
    legacyLastOkIsHistorical: true,
    legacyLastErrorIsCategoryOnly: true,
  };
}
