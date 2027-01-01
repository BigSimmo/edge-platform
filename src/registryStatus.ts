/**
 * Registry status view (B7 → B11, feeds the hub "Expiry radar").
 * The PC posts registry/views/status.json from agent-estate. Only the counts, the generation time and the
 * items that are expired or expiring within 30 days (max 50, soonest first) are kept, in one KV key that is
 * overwritten each time. The full item list is never stored.
 */
import type { Env } from "./types";
import { checkStoreSendPatientData, jsonResponse, parseBoundedJsonObject, redactSecrets } from "./security";
import { PC_JOBS_KEY, pcReadings } from "./hubJobs";

export const REGISTRY_STATUS_KEY = "registry-status:latest";
export const REGISTRY_STATUS_MAX_BYTES = 256 * 1024;
export const REGISTRY_STATUS_MAX_ITEMS = 5000;
export const REGISTRY_STATUS_KEEP = 50;
export const REGISTRY_STATUS_WINDOW_DAYS = 30;
export const REGISTRY_STATUS_OLD_DAYS = 8;
const STR_MAX = 80;
const COUNT_MAX = 1_000_000_000;
const FUTURE_SKEW_MS = 24 * 3600 * 1000;
const DAY_MS = 86400000;
const ID_RE = /^[a-z0-9][a-z0-9._:-]{0,99}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COUNT_KEYS = ["total", "expiring30", "expiring14", "expired", "retired", "stale"] as const;
const OPTIONAL_COUNT_KEYS = ["renewOverdue", "renewDue14", "renewDue30"] as const;

export type RegistryCounts = Record<(typeof COUNT_KEYS)[number], number> & Partial<Record<(typeof OPTIONAL_COUNT_KEYS)[number], number>>;
export type RegistryExpiringItem = { id: string; kind: string; owner: string; expiresOn: string };
export type RegistryStatusStored = { generatedAt: string; counts: RegistryCounts; items: RegistryExpiringItem[] };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown, field: string): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > COUNT_MAX) throw new Error(`invalid_${field}`);
  return v;
};
function isRealCalendarDate(year: number, month: number, day: number): boolean {
  const cal = new Date(Date.UTC(year, month - 1, day));
  return cal.getUTCFullYear() === year && cal.getUTCMonth() === month - 1 && cal.getUTCDate() === day;
}
function dateOrNull(v: unknown, field: string): string | null {
  if (v === null) return null;
  const m = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null;
  if (!m || !isRealCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) throw new Error(`invalid_${field}`);
  if (!Number.isFinite(Date.parse(v + "T00:00:00Z"))) throw new Error(`invalid_${field}`);
  return v as string;
}
/** Redact first, then trim and cap, so a secret cut by the cap cannot slip past the patterns. */
function plain(v: unknown, field: string): string {
  if (typeof v !== "string") throw new Error(`invalid_${field}`);
  if (checkStoreSendPatientData(v).blocked) throw new Error("patient_data_refused");
  return redactSecrets(v).trim().slice(0, STR_MAX).trim();
}

/** Strict validation. Throws Error("invalid_<field>") or Error("patient_data_refused"). Keeps only expired/expiring items. */
export function validateRegistryStatus(body: unknown, nowMs = Date.now()): RegistryStatusStored {
  if (!isObj(body)) throw new Error("invalid_body");
  // build.py emits a bare date (as_of.isoformat()); accept that as midnight UTC, or a full ISO timestamp.
  let rawAt = body.generatedAt;
  if (typeof rawAt === "string" && DATE_RE.test(rawAt)) rawAt = `${rawAt}T00:00:00Z`;
  const m = typeof rawAt === "string" ? /^(\d{4})-(\d{2})-(\d{2})T/.exec(rawAt) : null;
  if (!m || !isRealCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) throw new Error("invalid_generatedAt");
  const at = Date.parse(rawAt as string);
  if (!Number.isFinite(at) || at > nowMs + FUTURE_SKEW_MS) throw new Error("invalid_generatedAt");
  if (!isObj(body.counts)) throw new Error("invalid_counts");
  const counts = {} as RegistryCounts;
  for (const k of COUNT_KEYS) counts[k] = count(body.counts[k], `counts_${k}`);
  for (const k of OPTIONAL_COUNT_KEYS) if (body.counts[k] !== undefined) counts[k] = count(body.counts[k], `counts_${k}`);
  if (!Array.isArray(body.items) || body.items.length > REGISTRY_STATUS_MAX_ITEMS) throw new Error("invalid_items");
  const cutoff = Math.floor(at / DAY_MS) * DAY_MS + REGISTRY_STATUS_WINDOW_DAYS * DAY_MS;
  const kept: RegistryExpiringItem[] = [];
  for (const raw of body.items) {
    if (!isObj(raw)) throw new Error("invalid_items");
    if (typeof raw.id !== "string" || !ID_RE.test(raw.id)) throw new Error("invalid_item_id");
    if (typeof raw.kind !== "string" || (typeof raw.owner !== "string" && raw.owner !== null && raw.owner !== undefined)) throw new Error("invalid_item");
    if (raw.kind.toLowerCase() === "credentials") continue; // credentials are counted, never listed
    if (typeof raw.expectedVersion !== "string" && raw.expectedVersion !== null && raw.expectedVersion !== undefined) throw new Error("invalid_item");
    const expiresOn = dateOrNull(raw.expiresOn, "item_expiresOn");
    dateOrNull(raw.checkedOn, "item_checkedOn");
    if (typeof raw.stale !== "boolean") throw new Error("invalid_item_stale");
    if (expiresOn === null || Date.parse(expiresOn + "T00:00:00Z") > cutoff) continue;
    kept.push({ id: raw.id.slice(0, STR_MAX), kind: plain(raw.kind, "item_kind"), owner: typeof raw.owner === "string" ? plain(raw.owner, "item_owner") : "unknown", expiresOn });
  }
  kept.sort((a, b) => (a.expiresOn < b.expiresOn ? -1 : a.expiresOn > b.expiresOn ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { generatedAt: new Date(at).toISOString(), counts, items: kept.slice(0, REGISTRY_STATUS_KEEP) };
}

/**
 * POST /api/registry-status. Authenticated by the caller exactly like /api/checkin (Bearer EDGE_HUB_TOKEN, edge host only).
 * Like check-ins it only records an observation, so ESTOP does not block it.
 */
export async function handleRegistryStatusPost(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = await parseBoundedJsonObject(request, REGISTRY_STATUS_MAX_BYTES);
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }
  let result: RegistryStatusStored;
  try {
    result = validateRegistryStatus(body);
  } catch (err) {
    const code = err instanceof Error ? err.message : "invalid";
    return jsonResponse({ error: code }, code === "patient_data_refused" ? 422 : 400);
  }
  if (!env.OAUTH_KV) return jsonResponse({ error: "storage_unavailable" }, 503);
  try {
    await env.OAUTH_KV.put(REGISTRY_STATUS_KEY, JSON.stringify(result));
  } catch {
    return jsonResponse({ error: "storage_unavailable" }, 503);
  }
  // The PC's own job results ride along. They are optional: a bad or missing list never fails the registry post.
  const pc = pcReadings((body as Record<string, unknown>).jobs, Date.now());
  let storedJobs = 0;
  if (pc) {
    try { await env.OAUTH_KV.put(PC_JOBS_KEY, JSON.stringify(pc)); storedJobs = pc.jobs.length; } catch { /* the last list stays, with its own date */ }
  }
  return jsonResponse({ ok: true, generated_at: result.generatedAt, stored_items: result.items.length, stored_jobs: storedJobs });
}

export type RegistryStatusState = "red" | "warn" | "green" | "unknown";
export type RegistryStatusSummary = {
  known: boolean;
  generated_at: string | null;
  age_days: number | null;
  counts: RegistryCounts | null;
  expiring: Array<{ id: string; kind: string; owner: string; expires_on: string; days_left: number }>;
  state: RegistryStatusState;
  note?: string;
  error?: string;
};

/** Pure: stored view (or null) to the summary shape. Nothing stored is unknown, never red. */
export function registryStatusFrom(stored: RegistryStatusStored | null, nowMs: number, error?: string): RegistryStatusSummary {
  if (!stored) return { known: false, generated_at: null, age_days: null, counts: null, expiring: [], state: "unknown", ...(error ? { error } : {}) };
  const ageDays = Math.max(0, Math.round(((nowMs - Date.parse(stored.generatedAt)) / DAY_MS) * 100) / 100);
  const old = ageDays > REGISTRY_STATUS_OLD_DAYS;
  const base: RegistryStatusState = stored.counts.expired > 0 ? "red" : stored.counts.expiring14 > 0 ? "warn" : "green";
  const state: RegistryStatusState = base === "green" && old ? "warn" : base;
  return {
    known: true,
    generated_at: stored.generatedAt,
    age_days: ageDays,
    counts: stored.counts,
    state,
    ...(old ? { note: "registry view is old" } : {}),
    expiring: stored.items.map((i) => ({ id: i.id, kind: i.kind, owner: i.owner, expires_on: i.expiresOn, days_left: Math.floor((Date.parse(i.expiresOn + "T00:00:00Z") - nowMs) / DAY_MS) })),
  };
}

export async function readRegistryStatus(env: Env, nowMs = Date.now()): Promise<RegistryStatusSummary> {
  if (!env.OAUTH_KV) return registryStatusFrom(null, nowMs, "storage_unavailable");
  let raw: string | null;
  try {
    raw = await env.OAUTH_KV.get(REGISTRY_STATUS_KEY);
  } catch {
    return registryStatusFrom(null, nowMs, "storage_unavailable");
  }
  if (!raw) return registryStatusFrom(null, nowMs);
  try {
    // Re-validate on read: anything that does not pass is treated as not stored.
    const j: unknown = JSON.parse(raw);
    // Stored items carry only id/kind/owner/expiresOn; give them the view's other fields so they pass the same validator.
    const full = isObj(j) && Array.isArray(j.items) ? { ...j, items: j.items.map((i) => (isObj(i) ? { ...i, expectedVersion: null, checkedOn: null, stale: false } : i)) } : j;
    return registryStatusFrom(validateRegistryStatus(full, Number.MAX_SAFE_INTEGER / 2), nowMs);
  } catch {
    return registryStatusFrom(null, nowMs, "stored_result_unreadable");
  }
}
