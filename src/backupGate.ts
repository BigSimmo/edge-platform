/**
 * Monthly PC backup gate result ("Backups open" tile, B5/B11 F9).
 * The PC posts one small result after its monthly backup-open gate. Only the validated fields of the
 * latest result are kept (KV key `backup-gate:latest`, overwritten each time, so no growth).
 * Real restore drills (`source: "real-drill"` or all kinds `real-*`) go to `backup-gate:real-latest` instead.
 */
import type { Env } from "./types";
import { checkStoreSendPatientData, jsonResponse, parseBoundedJsonObject, redactSecrets } from "./security";

export const BACKUP_GATE_KEY = "backup-gate:latest";
/** Real restore drills (monthly run) are stored apart so they never overwrite the synthetic gate result. */
export const REAL_DRILL_KEY = "backup-gate:real-latest";
export const BACKUP_GATE_STALE_DAYS = 35;
export const REAL_DRILL_STALE_DAYS = 35;
export const BACKUP_GATE_SOURCES = ["real-drill"] as const;
export const BACKUP_GATE_MAX_BYTES = 16384;
export const BACKUP_GATE_MAX_KINDS = 20;
export const BACKUP_GATE_REASON_MAX = 160;
const KIND_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const COUNT_MAX = 1_000_000_000;
const FUTURE_SKEW_MS = 24 * 3600 * 1000;
const DAY_MS = 86400000;

export type BackupGateKind = { kind: string; ok: boolean; files: number; msElapsed: number; skipped: boolean; reason?: string };
export type BackupGateResult = {
  checkedAt: string;
  ok: boolean;
  passed: number;
  failed: number;
  skipped: number;
  reason?: string;
  source?: string;
  kinds: BackupGateKind[];
};

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const count = (v: unknown, field: string): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > COUNT_MAX) throw new Error(`invalid_${field}`);
  return v;
};
const bool = (v: unknown, field: string): boolean => {
  if (typeof v !== "boolean") throw new Error(`invalid_${field}`);
  return v;
};
/** Redact first, then trim and cap, so a secret cut by the cap cannot slip past the patterns. */
function cleanReason(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new Error(`invalid_${field}`);
  if (checkStoreSendPatientData(v).blocked) throw new Error("patient_data_refused");
  const out = redactSecrets(v).trim().slice(0, BACKUP_GATE_REASON_MAX).trim();
  return out || undefined;
}

/** Strict validation. Throws Error("invalid_<field>"). Returns only the known fields. */
export function validateBackupGate(body: unknown, nowMs = Date.now()): BackupGateResult {
  if (!isObj(body)) throw new Error("invalid_body");
  const rawAt = body.checkedAt;
  const m = typeof rawAt === "string" ? /^(\d{4})-(\d{2})-(\d{2})T/.exec(rawAt) : null;
  if (!m) throw new Error("invalid_checkedAt");
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const cal = new Date(Date.UTC(year, month - 1, day));
  if (cal.getUTCFullYear() !== year || cal.getUTCMonth() !== month - 1 || cal.getUTCDate() !== day) {
    throw new Error("invalid_checkedAt");
  }
  const at = Date.parse(rawAt as string);
  if (!Number.isFinite(at) || at > nowMs + FUTURE_SKEW_MS) throw new Error("invalid_checkedAt");
  if (!Array.isArray(body.kinds) || body.kinds.length > BACKUP_GATE_MAX_KINDS) throw new Error("invalid_kinds");
  const kinds = body.kinds.map((k): BackupGateKind => {
    if (!isObj(k)) throw new Error("invalid_kinds");
    if (typeof k.kind !== "string" || !KIND_RE.test(k.kind)) throw new Error("invalid_kind");
    const reason = cleanReason(k.reason, "kind_reason");
    return {
      kind: k.kind,
      ok: bool(k.ok, "kind_ok"),
      files: count(k.files, "kind_files"),
      msElapsed: count(k.msElapsed, "kind_msElapsed"),
      skipped: k.skipped === undefined ? false : bool(k.skipped, "kind_skipped"),
      ...(reason ? { reason } : {}),
    };
  });
  const reason = cleanReason(body.reason, "reason");
  let source: string | undefined;
  if (body.source !== undefined && body.source !== null) {
    if (typeof body.source !== "string" || !(BACKUP_GATE_SOURCES as readonly string[]).includes(body.source)) throw new Error("invalid_source");
    source = body.source;
  }
  return {
    checkedAt: new Date(at).toISOString(),
    ok: bool(body.ok, "ok"),
    passed: count(body.passed, "passed"),
    failed: count(body.failed, "failed"),
    skipped: count(body.skipped, "skipped"),
    ...(reason ? { reason } : {}),
    ...(source ? { source } : {}),
    kinds,
  };
}

/** A real restore drill is flagged by `source: "real-drill"` or by every kind name starting with `real-`. */
export function isRealDrill(result: BackupGateResult): boolean {
  return result.source === "real-drill" || (result.kinds.length > 0 && result.kinds.every((k) => k.kind.startsWith("real-")));
}

/**
 * POST /api/backup-gate. Authenticated by the caller exactly like /api/checkin (Bearer EDGE_HUB_TOKEN, edge host only).
 * Like check-ins it only records an observation, so ESTOP does not block it.
 */
export async function handleBackupGatePost(request: Request, env: Env): Promise<Response> {
  let body: unknown;
  try {
    body = await parseBoundedJsonObject(request, BACKUP_GATE_MAX_BYTES);
  } catch {
    return jsonResponse({ error: "invalid_json" }, 400);
  }
  let result: BackupGateResult;
  try {
    result = validateBackupGate(body);
  } catch (err) {
    const code = err instanceof Error ? err.message : "invalid";
    return jsonResponse({ error: code }, code === "patient_data_refused" ? 422 : 400);
  }
  if (!env.OAUTH_KV) return jsonResponse({ error: "storage_unavailable" }, 503);
  try {
    await env.OAUTH_KV.put(isRealDrill(result) ? REAL_DRILL_KEY : BACKUP_GATE_KEY, JSON.stringify(result));
  } catch {
    return jsonResponse({ error: "storage_unavailable" }, 503);
  }
  return jsonResponse({ ok: true, checked_at: result.checkedAt });
}

export type BackupsOpen = {
  known: boolean;
  ok: boolean | null;
  state: "green" | "red" | "unknown";
  checked_at: string | null;
  age_days: number | null;
  kinds: Array<{ kind: string; ok: boolean; files: number; skipped: boolean; reason: string | null }>;
  /** Names of the restore tests that were skipped, not run. Null when there is no result to read. */
  not_tested: string[] | null;
  reason?: string | null;
  error?: string;
};

/** Pure: stored result (or null) to the summary shape. A missing result is unknown, never red. */
export function backupsOpenFrom(result: BackupGateResult | null, nowMs: number, error?: string): BackupsOpen {
  if (!result) return { known: false, ok: null, state: "unknown", checked_at: null, age_days: null, kinds: [], not_tested: null, ...(error ? { error } : {}) };
  const ageDays = Math.max(0, Math.round(((nowMs - Date.parse(result.checkedAt)) / DAY_MS) * 100) / 100);
  const bad = !result.ok || result.failed > 0 || result.kinds.some((k) => !k.ok) || ageDays > BACKUP_GATE_STALE_DAYS;
  return {
    known: true,
    ok: result.ok,
    state: bad ? "red" : "green",
    checked_at: result.checkedAt,
    age_days: ageDays,
    reason: result.reason ?? null,
    kinds: result.kinds.map((k) => ({ kind: k.kind, ok: k.ok, files: k.files, skipped: k.skipped, reason: k.reason ?? null })),
    not_tested: result.kinds.filter((k) => k.skipped).map((k) => k.kind),
  };
}

export async function readBackupsOpen(env: Env, nowMs = Date.now()): Promise<BackupsOpen> {
  if (!env.OAUTH_KV) return backupsOpenFrom(null, nowMs, "storage_unavailable");
  let raw: string | null;
  try {
    raw = await env.OAUTH_KV.get(BACKUP_GATE_KEY);
  } catch {
    return backupsOpenFrom(null, nowMs, "storage_unavailable");
  }
  if (!raw) return backupsOpenFrom(null, nowMs);
  try {
    // Re-validate on read: anything that does not pass is treated as not stored.
    return backupsOpenFrom(validateBackupGate(JSON.parse(raw), Number.MAX_SAFE_INTEGER / 2), nowMs);
  } catch {
    return backupsOpenFrom(null, nowMs, "stored_result_unreadable");
  }
}

export type RealDrill = {
  known: boolean;
  ok: boolean | null;
  /** `never` = no real drill stored yet: neutral/amber, not an alarm. */
  state: "green" | "red" | "never";
  checked_at: string | null;
  age_days: number | null;
  kinds: BackupsOpen["kinds"];
  not_tested: BackupsOpen["not_tested"];
  reason?: string | null;
  error?: string;
};

/** Pure: stored real-drill result (or null). Absent is "never", never red; older than 35 days is red. */
export function realDrillFrom(result: BackupGateResult | null, nowMs: number, error?: string): RealDrill {
  if (!result) return { known: false, ok: null, state: "never", checked_at: null, age_days: null, kinds: [], not_tested: null, ...(error ? { error } : {}) };
  const ageDays = Math.max(0, Math.round(((nowMs - Date.parse(result.checkedAt)) / DAY_MS) * 100) / 100);
  const bad = !result.ok || result.failed > 0 || result.kinds.some((k) => !k.ok) || ageDays > REAL_DRILL_STALE_DAYS;
  return {
    known: true,
    ok: result.ok,
    state: bad ? "red" : "green",
    checked_at: result.checkedAt,
    age_days: ageDays,
    reason: result.reason ?? null,
    kinds: result.kinds.map((k) => ({ kind: k.kind, ok: k.ok, files: k.files, skipped: k.skipped, reason: k.reason ?? null })),
    not_tested: result.kinds.filter((k) => k.skipped).map((k) => k.kind),
  };
}

export async function readRealDrill(env: Env, nowMs = Date.now()): Promise<RealDrill> {
  if (!env.OAUTH_KV) return realDrillFrom(null, nowMs, "storage_unavailable");
  let raw: string | null;
  try {
    raw = await env.OAUTH_KV.get(REAL_DRILL_KEY);
  } catch {
    return realDrillFrom(null, nowMs, "storage_unavailable");
  }
  if (!raw) return realDrillFrom(null, nowMs);
  try {
    return realDrillFrom(validateBackupGate(JSON.parse(raw), Number.MAX_SAFE_INTEGER / 2), nowMs);
  } catch {
    return realDrillFrom(null, nowMs, "stored_result_unreadable");
  }
}
