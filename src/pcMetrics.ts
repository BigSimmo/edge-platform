/**
 * F175 (B8): optional `metrics` object on POST /api/checkin from the PC.
 * Strict allow-list: unknown keys are dropped, wrong types are refused, numbers are clamped, and no free text is kept
 * beyond short version strings. Pure functions only, so they are safe to unit test.
 */
import { checkStoreSendPatientData, redactSecrets } from "./security";

export const SLEEP_STATES = ["awake", "sleep_blocked", "sleep_allowed", "unknown"] as const;
export type SleepState = (typeof SLEEP_STATES)[number];

export const METRICS_MAX_HELPERS = 20;
export const METRICS_HELPER_VERSION_MAX = 40;
export const METRICS_MAX_DRIVES = 5;
const HELPER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const HELPER_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9 ._:+@/()-]*$/;
/** Metrics older than this are not shown as current. */
export const METRICS_MAX_AGE_MS = 3 * 60 * 60_000;

export interface PcMetrics {
  disk_free_pct?: number;
  disk_free_gb?: number;
  cpu_pct?: number;
  sleep_state?: SleepState;
  uptime_hours?: number;
  helpers?: Record<string, string>;
  /** Letters of drives the PC should have but can't see. Empty means it looked and all are there. */
  missing_drives?: string[];
  /** Server receive time (ISO). Added by the hub, never trusted from the body. */
  at?: string;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

function num(v: unknown, lo: number, hi: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("invalid_metrics");
  return round1(clamp(v, lo, hi));
}

/** Validates the `metrics` field. Returns null when absent or empty; throws Error("invalid_metrics") on a bad type. */
export function validateMetrics(raw: unknown): Omit<PcMetrics, "at"> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid_metrics");
  const m = raw as Record<string, unknown>;
  const out: Omit<PcMetrics, "at"> = {};
  if (m.disk_free_pct !== undefined && m.disk_free_pct !== null) out.disk_free_pct = num(m.disk_free_pct, 0, 100);
  if (m.disk_free_gb !== undefined && m.disk_free_gb !== null) out.disk_free_gb = num(m.disk_free_gb, 0, 1_000_000);
  if (m.cpu_pct !== undefined && m.cpu_pct !== null) out.cpu_pct = num(m.cpu_pct, 0, 100);
  if (m.uptime_hours !== undefined && m.uptime_hours !== null) out.uptime_hours = num(m.uptime_hours, 0, 100_000);
  if (m.sleep_state !== undefined && m.sleep_state !== null) {
    if (typeof m.sleep_state !== "string" || !(SLEEP_STATES as readonly string[]).includes(m.sleep_state)) throw new Error("invalid_metrics");
    out.sleep_state = m.sleep_state as SleepState;
  }
  if (m.missing_drives !== undefined && m.missing_drives !== null) {
    const d = m.missing_drives;
    if (!Array.isArray(d) || d.length > METRICS_MAX_DRIVES || !d.every((x) => typeof x === "string" && /^[A-Z]$/.test(x))) throw new Error("invalid_metrics");
    out.missing_drives = [...new Set(d as string[])].sort();
  }
  if (m.helpers !== undefined && m.helpers !== null) {
    const h = m.helpers;
    if (typeof h !== "object" || Array.isArray(h)) throw new Error("invalid_metrics");
    const entries = Object.entries(h as Record<string, unknown>);
    if (entries.length > METRICS_MAX_HELPERS) throw new Error("invalid_metrics");
    const helpers: Record<string, string> = {};
    for (const [name, ver] of entries.sort(([a], [b]) => a.localeCompare(b))) {
      if (!HELPER_NAME_RE.test(name) || typeof ver !== "string") throw new Error("invalid_metrics");
      const v = ver.trim();
      if (!v || v.length > METRICS_HELPER_VERSION_MAX || !HELPER_VERSION_RE.test(v)) throw new Error("invalid_metrics");
      // Same patient-data filter the note field uses; on a hit the whole metrics object is dropped.
      if (redactSecrets(v) !== v || checkStoreSendPatientData(v).blocked || checkStoreSendPatientData(`${name} ${v}`).blocked) throw new Error("invalid_metrics");
      helpers[name] = v;
    }
    if (entries.length) out.helpers = helpers;
  }
  return Object.keys(out).length ? out : null;
}

/** Reads stored metrics_json back; anything malformed reads as null rather than throwing. */
export function parseMetrics(json: string | null | undefined): PcMetrics | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    const v = validateMetrics(parsed);
    if (!v) return null;
    const at = (parsed as { at?: unknown }).at;
    return typeof at === "string" && Number.isFinite(Date.parse(at)) ? { ...v, at } : v;
  } catch {
    return null;
  }
}

/** Serialises validated metrics with the server receive time. */
export function storeMetrics(m: Omit<PcMetrics, "at"> | null, nowMs: number): string | null {
  return m ? JSON.stringify({ ...m, at: new Date(nowMs).toISOString() }) : null;
}
