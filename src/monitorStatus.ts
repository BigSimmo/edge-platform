import { failuresBeforeAlert } from "./pcLink.ts";

// Declared here, not imported from ./types: the C115 worker shares this file, and that import pulls the whole hub into its
// strict type check.
interface MonitorRow { last_ok: number; consecutive_failures: number; last_checked_at: string }

export type MonitorHealthStatus = "up" | "degraded" | "down" | "unknown" | "stale" | "retired";

/**
 * Stored monitor classification, matching the monitor's own alerting rule: a target is only alerted
 * down after 2 consecutive failures (3 for the PC tunnel targets, see pcLink.ts), so fewer failures are reported as degraded.
 */
export function classifyMonitor(
  row: Pick<MonitorRow, "last_ok" | "consecutive_failures"> & { target?: string },
): MonitorHealthStatus {
  if (row.last_ok) return "up";
  const failures = Number(row.consecutive_failures) || 0;
  const threshold = row.target ? failuresBeforeAlert(row.target) : 2;
  if (failures >= threshold) return "down";
  if (failures >= 1) return "degraded";
  return "unknown";
}

// The monitor runs every five minutes. Retain historical evidence without
// reporting a result older than three scheduled cycles as current.
export const MONITOR_MAX_AGE_MS = 3 * 5 * 60_000;

export const RETIRED_MONITOR_TARGETS: ReadonlySet<string> = new Set([
  "crosswalk-relay",
  "openclaw-crosswalk-relay",
  // Agents have used the online library since 31 Dec 2026, so the PC copy's search is no longer tested.
  "clinical-rag-search",
]);

export function isRetiredMonitorTarget(target?: string): boolean {
  return typeof target === "string" && RETIRED_MONITOR_TARGETS.has(target);
}

export function observedMonitorStatus(
  row: Pick<MonitorRow, "last_ok" | "consecutive_failures" | "last_checked_at"> & { target?: string },
  nowMs: number,
): MonitorHealthStatus {
  if (isRetiredMonitorTarget(row.target)) return "retired";
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(row.last_checked_at)) return "unknown";
  const age = nowMs - Date.parse(row.last_checked_at);
  if (!Number.isFinite(age) || age < 0) return "unknown";
  return age > MONITOR_MAX_AGE_MS ? "stale" : classifyMonitor(row);
}
