import type { Env, MonitorRow } from "./types";
import { getHubState } from "./state";
import { HEALTH_BACKLOG_MAX } from "./health";
import { observedMonitorStatus, type MonitorHealthStatus } from "./monitorStatus";
export { classifyMonitor, observedMonitorStatus, type MonitorHealthStatus } from "./monitorStatus";

/**
 * estate_health_summary: strictly read-only Edge Hub health snapshot built only from stored state
 * (monitor_state, inbox_items, alert_events) and optional queue metrics bindings. It never probes endpoints,
 * never runs a monitor cycle, and never writes (unlike edge_status, which also calls Paperclip/R2, and
 * edge_monitor_check, which probes and records).
 */

export interface EstateHealthSummary {
  ok: boolean;
  status: "ok" | "degraded" | "down" | "empty" | "unavailable";
  generatedAt: string;
  monitors: {
    /** Stored rows include historical targets. Active excludes retired rows. */
    total: number;
    active: number;
    retired: number;
    up: number;
    degraded: number;
    down: number;
    unknown: number;
    stale: number;
    maxLatencyMs: number | null;
    avgLatencyMs: number | null;
    targets: Array<{
      target: string;
      status: MonitorHealthStatus;
      latencyMs: number;
      lastCode: number;
      consecutiveFailures: number;
      lastCheckedAt: string | null;
    }>;
  };
  inbox: {
    known: boolean;
    total: number | null;
    /** Items waiting for delivery/acknowledgement (status 'queued'). */
    pending: number | null;
    queued: number | null;
    delivered: number | null;
    acked: number | null;
    /** Items drained by the 48h TTL without delivery. */
    expired: number | null;
    /** Queued items whose delivery has already failed at least once. */
    queuedWithFailedAttempts: number | null;
    oldestQueuedAt: string | null;
    byStatus: Record<string, number> | null;
    byTarget: Record<string, Record<string, number>> | null;
    overBacklogLimit: boolean | null;
    backlogLimit: number;
  };
  alertEvents: { known: boolean; pending: number | null; unmatched: number | null; legacyUnreconciled: number | null };
  queues: {
    intake: string;
    deadLetter: string;
    depthAvailable: boolean;
    intakeBacklog: number | null;
    deadLetterBacklog: number | null;
    note: string;
  };
  problems: string[];
}

function safeTarget(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(s) ? s : "unknown-target";
}

export async function buildEstateHealthSummary(env: Env, options: { nowMs?: number } = {}): Promise<EstateHealthSummary> {
  const nowMs = options.nowMs ?? Date.now();
  const generatedAt = new Date(nowMs).toISOString();
  const problems: string[] = [];
  const state = getHubState(env);

  let monitorsRaw: MonitorRow[] | null = null;
  let summaryCounts: { inboxQueued: number; inboxDelivered: number; inboxAcked: number } | null = null;
  try {
    const summary = await state.getSummary();
    monitorsRaw = Array.isArray(summary.monitors) ? summary.monitors : [];
    summaryCounts = summary;
  } catch {
    problems.push("hub state unavailable (health_state_unavailable)");
  }

  const targets = (monitorsRaw ?? []).map((m) => ({
    target: safeTarget(m.target),
    status: observedMonitorStatus(m, nowMs),
    latencyMs: Number(m.last_latency_ms) || 0,
    lastCode: Number(m.last_code) || 0,
    consecutiveFailures: Number(m.consecutive_failures) || 0,
    lastCheckedAt: typeof m.last_checked_at === "string" ? m.last_checked_at : null,
  }));
  const count = (s: MonitorHealthStatus) => targets.filter((t) => t.status === s).length;
  const latencies = targets
    .filter((t) => t.status === "up" || t.status === "down" || t.status === "degraded")
    .map((t) => t.latencyMs);
  const retired = count("retired");
  const monitors: EstateHealthSummary["monitors"] = {
    total: targets.length,
    active: targets.length - retired,
    retired,
    up: count("up"),
    degraded: count("degraded"),
    down: count("down"),
    unknown: count("unknown"),
    stale: count("stale"),
    maxLatencyMs: latencies.length ? Math.max(...latencies) : null,
    avgLatencyMs: latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
    targets,
  };

  let inbox: EstateHealthSummary["inbox"] = {
    known: false,
    total: null,
    pending: null,
    queued: null,
    delivered: null,
    acked: null,
    expired: null,
    queuedWithFailedAttempts: null,
    oldestQueuedAt: null,
    byStatus: null,
    byTarget: null,
    overBacklogLimit: null,
    backlogLimit: HEALTH_BACKLOG_MAX,
  };
  if (monitorsRaw !== null) {
    try {
      if (typeof state.getInboxCounts === "function") {
        const c = await state.getInboxCounts();
        const queued = c.byStatus.queued ?? 0;
        inbox = {
          ...inbox,
          known: true,
          total: c.total,
          pending: queued,
          queued,
          delivered: c.byStatus.delivered ?? 0,
          acked: c.byStatus.acked ?? 0,
          expired: c.byStatus.expired_ttl ?? 0,
          queuedWithFailedAttempts: c.queuedWithFailedAttempts,
          oldestQueuedAt: c.oldestQueuedAt,
          byStatus: c.byStatus,
          byTarget: c.byTarget,
          overBacklogLimit: queued > HEALTH_BACKLOG_MAX,
        };
      } else if (summaryCounts) {
        // Older state stub without grouped counts: fall back to the summary counters.
        const queued = summaryCounts.inboxQueued;
        inbox = {
          ...inbox,
          known: true,
          total: queued + summaryCounts.inboxDelivered + summaryCounts.inboxAcked,
          pending: queued,
          queued,
          delivered: summaryCounts.inboxDelivered,
          acked: summaryCounts.inboxAcked,
          overBacklogLimit: queued > HEALTH_BACKLOG_MAX,
        };
      }
    } catch {
      problems.push("inbox counts unavailable (inbox_counts_unavailable)");
    }
  }

  const alertEvents: EstateHealthSummary["alertEvents"] = {
    known: false,
    pending: null,
    unmatched: null,
    legacyUnreconciled: null,
  };
  if (monitorsRaw !== null && typeof state.alertEventCounts === "function") {
    try {
      const a = await state.alertEventCounts();
      alertEvents.known = true;
      alertEvents.pending = a.pending;
      alertEvents.unmatched = a.unmatched;
      alertEvents.legacyUnreconciled = a.legacyUnreconciled;
    } catch {
      problems.push("alert event counts unavailable (alert_counts_unavailable)");
    }
  }

  for (const t of targets) {
    if (t.status === "down") problems.push("monitor " + t.target + " down (" + t.consecutiveFailures + " consecutive failures)");
    else if (t.status === "degraded") problems.push("monitor " + t.target + " degraded (1 failure)");
    else if (t.status === "stale" || t.status === "unknown") problems.push("monitor " + t.target + " " + t.status);
  }
  if (inbox.overBacklogLimit) problems.push("inbox backlog " + inbox.queued);
  if ((inbox.queuedWithFailedAttempts ?? 0) > 0) problems.push(inbox.queuedWithFailedAttempts + " queued inbox items with failed delivery attempts");

  let status: EstateHealthSummary["status"];
  if (monitorsRaw === null) status = "unavailable";
  else if (monitors.down > 0) status = "down";
  else if (problems.length > 0) status = "degraded";
  else if (monitors.active === 0 && (inbox.total ?? 0) === 0) status = "empty";
  else status = "ok";

  const readQueueBacklog = async (readMetrics: () => Promise<QueueMetrics> | undefined): Promise<number | null> => {
    try {
      const count = (await readMetrics())?.backlogCount;
      return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null;
    } catch {
      return null;
    }
  };
  const [intakeBacklog, deadLetterBacklog] = await Promise.all([
    readQueueBacklog(() => env.INTAKE_QUEUE?.metrics?.()),
    readQueueBacklog(() => env.RECOVERY_QUEUE?.metrics?.()),
  ]);
  const depthAvailable = intakeBacklog !== null || deadLetterBacklog !== null;
  const queueNote =
    intakeBacklog !== null && deadLetterBacklog !== null
      ? "Queue backlog counts read from Worker queue metrics bindings."
      : depthAvailable
        ? "Partial queue metrics from Worker bindings; null backlog is unavailable via the binding and should be checked in the Cloudflare API or dashboard."
        : "Queue metrics unavailable from Worker bindings; check queue depth/dead-letter backlog with the Cloudflare API or dashboard.";

  return {
    ok: status === "ok" || status === "empty",
    status,
    generatedAt,
    monitors,
    inbox,
    alertEvents,
    queues: {
      intake: "josh-edge-intake",
      deadLetter: "josh-edge-intake-failed",
      depthAvailable,
      intakeBacklog,
      deadLetterBacklog,
      note: queueNote,
    },
    problems,
  };
}
