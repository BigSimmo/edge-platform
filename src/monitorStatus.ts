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

/** Each of these searches costs money, so it runs every four hours. Its last result stands, with its real time, in between. */
export const PAID_CHECKS: ReadonlySet<string> = new Set(["clinical-rag-public-search", "clinical-rag-private-search"]);
const PAID_CHECK_EVERY_MS = 4 * 3_600_000;
const PAID_CHECK_WHILE_DOWN_MS = 3_600_000;
/** The five-minute schedule never lands on the exact second. */
const SCHEDULE_SLACK_MS = 2 * 60_000;

/** Is a paid check due? A first failure is retried at the next run; one that failed again is tried hourly until it recovers. */
export function paidCheckDue(row: MonitorRow | undefined, nowMs: number): boolean {
  const age = row ? nowMs - Date.parse(row.last_checked_at) : NaN;
  if (!row || !(age >= 0)) return true;
  if (!row.last_ok && row.consecutive_failures < 2) return true;
  return age >= (row.last_ok ? PAID_CHECK_EVERY_MS : PAID_CHECK_WHILE_DOWN_MS) - SCHEDULE_SLACK_MS;
}

/** How old a result may be before it says nothing about now. */
export function monitorMaxAgeMs(target?: string): number {
  return MONITOR_MAX_AGE_MS + (target && PAID_CHECKS.has(target) ? PAID_CHECK_EVERY_MS : 0);
}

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
  return age > monitorMaxAgeMs(row.target) ? "stale" : classifyMonitor(row);
}
