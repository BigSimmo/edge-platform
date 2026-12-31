import type { Env } from "./types";
import { sendTelegramAlert } from "./monitor";
import { PARKED_AGENTS } from "./hubPlan";
import { getHubState } from "./state";
import { isRetiredMonitorTarget, observedMonitorStatus } from "./monitorStatus";
import { checkPaperclipBackupFreshness } from "./paperclipBackups";
import { AgentCredits, type CreditsLogLine, type OutOfCredits } from "./agentCredits";
import { listPaperclipAgents, paperclipRunReader } from "./alertBridge";
import { failuresBeforeAlert, PC_LINK_TARGETS, pcLinkDown } from "./pcLink";
import { PC_OFF_TELL_MS, pcAnswers, pcIsOff, pcJustReturned, pcOffSince } from "./pcPause";
import { lastChangeLine } from "./lastChange";
import { PAPERCLIP_CACHE_MAX_AGE_MS, readPaperclipIssueCache, type PaperclipIssueCache } from "./paperclipIssueCache";
import { buildStalledInboxAlert, INBOX_STALLED_MINUTES, isHealthOnly, isAlertsToPaperclipEnabled, type AlertEventInput } from "./alertEvents";

/** Read-only health aggregate + Paperclip alert issues for sustained problems (JOSA-653). */

export const HEALTH_AGENT_ERROR_MINUTES = 30;
export const HEALTH_BACKUP_MAX_AGE_HOURS = 36;
/** Longer than any check-in still on its way when the PC goes off. */
const PC_CHECKIN_AFTER_MS = 10 * 60_000;
const QUEUE_METRICS_UNAVAILABLE = "dead-letter queue metrics unavailable";
export const HEALTH_BACKLOG_MAX = 50;
/** Default expected heartbeat interval; an agent quiet for longer is "silent" (JOSA-873). */
export const HEALTH_HEARTBEAT_HOURS = 6;
/** Q44 (Josh, 19 Dec 2026): an always-on cloud agent that leaves work waiting this long turns red. */
export const HEALTH_CLOUD_SILENT_HOURS = 2;
/**
 * Q44: classification is by agent name, as the Paperclip agent list carries no host field.
 * "-cloud" agents are always-on (red only when work waits, see isTaskWokenAgent); "-local" agents run on the PC and are grey "asleep" when quiet, never red.
 * Anything else keeps the old HEALTH_HEARTBEAT_HOURS rule. Set HEALTH_AGENT_TIERS=off to restore the old rule for all.
 */
const isCloudAgent = (n: string) => /-cloud$/i.test(n);
const isPcAgent = (n: string) => /-local$/i.test(n);
/**
 * Paperclip's lastHeartbeatAt is the agent's last run, not a sign of life. These agents only run when a task wakes
 * them, so quiet with nothing to do is normal. They are silent only when work is waiting and they have not run since.
 */
const TASK_WOKEN_AGENTS = new Set(["summarizer"]);
const isTaskWokenAgent = (n: string) => isCloudAgent(n) || TASK_WOKEN_AGENTS.has(n.toLowerCase());
const squash = (n: string) => n.toLowerCase().replace(/[-_ ]/g, "");
/** Parked on purpose (no credits): never red. Reuses the hub's parked list; "grok-bot" and "grokbot" both match. */
const isParkedAgent = (n: string) => PARKED_AGENTS.some((p) => squash(p) === squash(n));
/** An agent must stay healthy this long before its alert issue is closed. */
export const HEALTH_RECOVERY_MINUTES = 30;
/** Interactive seats are driven by a person, so quiet is normal: flagged "idle-interactive", never unhealthy. */
const INTERACTIVE_AGENTS = new Set(["claude-desktop", "dot"]);
const PC_HEARTBEAT_MAX_AGE_MS = 15 * 60_000;
/** An active agent whose last Paperclip heartbeat is older than this is not healthy (Phase 1a item 8). */
export const HEALTH_AGENT_HEARTBEAT_MAX_HOURS = 24;
const ERROR_SINCE_KEY_PREFIX = "health:agent_error_since:";
const HEALTHY_SINCE_KEY_PREFIX = "health:agent_healthy_since:";

export interface AgentHealth {
  name: string;
  status: string;
  error: boolean;
  /** True only for a recognised healthy status AND a recent heartbeat (interactive seats exempt). */
  confirmedHealthy: boolean;
  /** Status alone is recognised healthy (heartbeat ignored). Used for the error timer. */
  statusHealthy: boolean;
  lastHeartbeatAt: string | null;
  /** Newest thing it did in Paperclip. Read only when it has no recent run. Display only. */
  activeAt?: string | null;
  heartbeatAgeHours: number | null;
  /** Most recent direct Hub check-in timestamp for this agent, when OPS_DB has one. */
  lastCheckinAt?: string | null;
  /** True when the agent has a fresh status=ok Hub check-in within its expected interval. */
  checkinFresh?: boolean;
  /** Active agent with no heartbeat inside its expected interval (or none ever recorded). */
  silent: boolean;
  /** PC agent that is quiet: grey "asleep", informational, not a fault (Q44). */
  asleep: boolean;
  /** Parked agent (no credits): never silent or stale (Q44). */
  parked: boolean;
  /** Its plan or credits ran out: not a fault, so never in error, silent or stale until they are due back. */
  outOfCredits: OutOfCredits | null;
  /** Quiet, but no work has been waiting for it: neither a fault nor proof that it is up. */
  quietNoWork: boolean;
  /** When the oldest work it has not run for arrived; null when there is none or that is unknown. */
  workWaitingSince: string | null;
  /** Quiet threshold applied to this agent, in hours. */
  silentAfterHours: number;
  /** Interactive seat that is quiet: informational, not unhealthy. */
  idleInteractive: boolean;
  /** Raw time continuously confirmedHealthy (persisted runs only). */
  healthyForMs: number | null;
  /** True when an active (not paused or retired) agent has no heartbeat within HEALTH_AGENT_HEARTBEAT_MAX_HOURS. */
  heartbeatStale: boolean;
  errorForMinutes: number | null;
  /** Raw (unrounded) time in error, used for the strict threshold comparison. */
  errorForMs: number | null;
}

export interface HealthReport {
  ok: boolean;
  generatedAt: string;
  agents: { ok: boolean; error?: string; cached?: boolean; cached_at?: string; items: AgentHealth[]; inError: number; silent: string[]; asleep: string[]; idleInteractive: string[]; outOfCredits: string[]; creditsLog: CreditsLogLine[] };
  pc: { status: "unknown" | "ok" | "stale" | "down"; lastSeenAt: string | null; cpuPercent: number | null; reason?: string; source?: string };
  backup: { ageHours: number | null; newestUploadedAt: string | null; problem: string | null; ok: boolean; stale: boolean };
  inbox: { queued: number; overLimit: boolean; known: boolean; stalledWithoutAttempts: number | null; stalledDeliverable: number | null; expiredTtl: number | null; expiredRecent: number | null; deadLetterBacklog: number | null };
  monitors: Array<{ target: string; status: string }>;
  /** PC services that are unreachable together: one fault, one alert. */
  pcLinkDown: string[];
  /** Current results show the PC services answering, with no older pair of failures left unchecked. */
  pcLinkClear: boolean;
  /** Something shows the PC is on now. Both this and pcOff are false when there is no current evidence. */
  pcOn: boolean;
  /** Nothing on the PC answers: it is off, which is a pause. */
  pcOff: boolean;
  /** Null when it isn't off, or its start isn't recorded. */
  pcOffSince: string | null;
  /** The PC has been off for a whole day. Shorter is never an alert. */
  pcOffForADay: boolean;
  problems: string[];
}

function toIso(v: unknown): string | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const t = typeof v === "number" ? v : Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

const AGENT_STATUSES = new Set(["idle", "running", "active", "paused", "error", "terminated", "pending_approval", "unknown"]);
const HEALTHY_STATUSES = new Set(["idle", "running", "active", "paused", "terminated", "pending_approval"]);
/** Parked on purpose: not expected to heartbeat, so an old heartbeat is not a fault. */
const PARKED_STATUSES = new Set(["paused", "terminated"]);

/** True only when Paperclip says this agent's scheduled heartbeat is off (it runs on demand). */
function heartbeatDisabled(agent: Record<string, unknown>): boolean {
  const runtime = agent.runtimeConfig;
  if (!runtime || typeof runtime !== "object") return false;
  const hb = (runtime as { heartbeat?: unknown }).heartbeat;
  return !!hb && typeof hb === "object" && (hb as { enabled?: unknown }).enabled === false;
}

/**
 * Oldest to-do task that reached this agent after its last run. "unknown" when the hub's copy of the task list is
 * missing, cut off or old, so a guess never raises or closes an alert.
 */
export function oldestWaitingWork(cache: PaperclipIssueCache | null, agent: string, lastRunMs: number | null, nowMs: number): number | null | "unknown" {
  if (!cache || cache.truncated === true || nowMs - cache.built_at > PAPERCLIP_CACHE_MAX_AGE_MS) return "unknown";
  const want = squash(agent);
  let oldest: number | null = null;
  for (const i of cache.issues) {
    if (i.status !== "todo" || squash(i.assignee ?? "") !== want) continue;
    const at = Date.parse(i.updatedAt ?? "");
    if (!Number.isFinite(at) || (lastRunMs !== null && at <= lastRunMs)) continue;
    if (oldest === null || at < oldest) oldest = at;
  }
  return oldest;
}

/** Lightweight direct check-in lookup from OPS_DB (avoids importing hub.ts). Fails closed to an empty map. */
async function readAgentCheckins(env: Env, nowMs: number): Promise<Map<string, { lastCheckinAt: string; fresh: boolean; recent: boolean }>> {
  const out = new Map<string, { lastCheckinAt: string; fresh: boolean; recent: boolean }>();
  if (!env.OPS_DB) return out;
  try {
    const res = await env.OPS_DB
      .prepare("SELECT agent, status, interval_min, last_seen_at FROM agent_checkins WHERE instr(agent, '/') = 0 AND status <> 'retired' LIMIT 200")
      .all<{ agent: string; status: string; interval_min: number; last_seen_at: string }>();
    for (const row of res.results ?? []) {
      const seenIso = toIso(row.last_seen_at);
      if (!seenIso) continue;
      const seenMs = Date.parse(seenIso);
      const maxAgeMs = Math.max(1, Number(row.interval_min) || 0) * 2 * 60_000;
      const recent = seenMs <= nowMs + 60_000 && nowMs - seenMs <= maxAgeMs;
      const fresh = row.status === "ok" && recent;
      const key = squash(String(row.agent ?? ""));
      const prev = out.get(key);
      if (!prev || seenIso > prev.lastCheckinAt) out.set(key, { lastCheckinAt: seenIso, fresh, recent });
    }
  } catch {
    // Missing table or DB error yields no check-in evidence (fail closed).
  }
  return out;
}

function safeAgentName(raw: unknown, index: number): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  return /^[A-Za-z0-9][A-Za-z0-9_. -]{0,59}$/.test(s) ? s : `agent-${index + 1}`;
}

/**
 * Remember when an agent first went into error. No TTL: the start survives until a confirmed non-error
 * status is observed, so an uninterrupted error can never reset its own timer.
 */
async function trackErrorSince(env: Env, name: string, inError: boolean, healthy: boolean, nowMs: number, persist: boolean): Promise<number | null> {
  if (!env.OAUTH_KV) return null;
  const key = `${ERROR_SINCE_KEY_PREFIX}${name.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 60)}`;
  const raw = await env.OAUTH_KV.get(key);
  const since = raw ? Number(raw) : NaN;
  if (!inError) {
    // Only a confirmed healthy status clears the timer; an unknown/missing status leaves it untouched.
    if (healthy && raw && persist) await env.OAUTH_KV.delete(key);
    return null;
  }
  if (Number.isFinite(since)) return Math.max(0, nowMs - since);
  if (persist) await env.OAUTH_KV.put(key, String(nowMs));
  return 0;
}

/** When the agent first became continuously confirmed-healthy. Cleared the moment it is not. */
async function trackHealthySince(env: Env, name: string, healthy: boolean, nowMs: number, persist: boolean): Promise<number | null> {
  if (!env.OAUTH_KV) return null;
  const key = `${HEALTHY_SINCE_KEY_PREFIX}${name.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 60)}`;
  const raw = await env.OAUTH_KV.get(key);
  const since = raw ? Number(raw) : NaN;
  if (!healthy) {
    if (raw && persist) await env.OAUTH_KV.delete(key);
    return null;
  }
  if (Number.isFinite(since)) return Math.max(0, nowMs - since);
  if (persist) await env.OAUTH_KV.put(key, String(nowMs));
  return 0;
}

export async function readQueueBacklog(queue: Pick<Queue, "metrics"> | undefined): Promise<number | null> {
  try {
    const count = (await queue?.metrics())?.backlogCount;
    return typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? count : null;
  } catch {
    return null;
  }
}

// R2 supplies the timestamp. Neither VM clock drift nor an old cached "ok" can extend it.
export async function privatePaperclipHealth(bucket: Pick<R2Bucket,"head">, nowMs: number) {
  try {
    const pulse = await bucket.head("health/paperclip-runtime-v1");
    const age = nowMs - (pulse?.uploaded.getTime() ?? NaN);
    return pulse?.size === 3 && age >= -60_000 && age <= 15 * 60_000 ? "up" : "down";
  } catch {
    return "down";
  }
}

/** Build the health report. `persist` lets the scheduled run record when an agent first went into error. */
export async function collectHealth(env: Env, options: { nowMs?: number; persist?: boolean } = {}): Promise<HealthReport> {
  const nowMs = options.nowMs ?? Date.now();
  const persist = options.persist === true;
  const problems: string[] = [];

  const stalledCutoff = new Date(nowMs - INBOX_STALLED_MINUTES * 60_000).toISOString();
  const [agentRes, summaryRes, backup, runtime, stalledWithoutAttempts, stalledDeliverable, deadLetterBacklog, checkins] = await Promise.all([
    listPaperclipAgents(env),
    getHubState(env).getSummary().then((v) => ({ ok: true as const, v }), () => ({ ok: false as const })),
    checkPaperclipBackupFreshness(env, { nowMs, notify: false }).catch(() => null),
    env.PAPERCLIP_RUNTIME_PULSE === "enabled" && isHealthOnly(env)
      ? (env.PAPERCLIP_BACKUPS_R2 ? privatePaperclipHealth(env.PAPERCLIP_BACKUPS_R2, nowMs) : "down")
      : null,
    Promise.resolve().then(() => getHubState(env).countStalledInbox(stalledCutoff)).catch(() => null),
    Promise.resolve().then(() => getHubState(env).countStalledDeliverableInbox(stalledCutoff)).catch(() => null),
    readQueueBacklog(env.RECOVERY_QUEUE),
    readAgentCheckins(env, nowMs),
  ]);
  // Dependency failures surface as fixed codes only, never as exception text.
  const summary = summaryRes.ok ? summaryRes.v : { monitors: [] as Array<{ target: string; last_ok: number; consecutive_failures: number; last_checked_at: string; last_code: number | null }>, inboxQueued: 0, inboxExpired: 0 as number | undefined, inboxExpiredRecent: 0 as number | undefined };
  if (!summaryRes.ok) problems.push("hub state unavailable (health_state_unavailable)");

  const pcLinkRows = summary.monitors.filter((m) => PC_LINK_TARGETS.has(m.target));
  let pcRow: (typeof summary.monitors)[number] | undefined;
  let pcObservation: ReturnType<typeof observedMonitorStatus> | null = null;
  if (pcLinkRows.length > 0) {
    const observed = pcLinkRows.map((row) => ({ row, status: observedMonitorStatus(row, nowMs) }));
    const up = observed.find((o) => o.status === "up");
    const freshRows = observed
      .filter((o) => o.status !== "stale" && o.status !== "unknown")
      .map((o) => o.row);
    const linkDown = pcLinkDown(
      freshRows.map((m) => ({
        target: m.target,
        ok: Boolean(m.last_ok) || m.consecutive_failures < failuresBeforeAlert(m.target),
        code: m.last_code,
      })),
    );
    if (up) {
      pcRow = up.row;
      pcObservation = "up";
    } else if (linkDown.length > 0) {
      pcRow = observed.find((o) => linkDown.includes(o.row.target))?.row;
      pcObservation = "down";
    } else {
      const stale = observed.find((o) => o.status === "stale");
      if (stale) {
        pcRow = stale.row;
        pcObservation = "stale";
      }
    }
  } else {
    pcRow = summary.monitors.find((m) => /^pc[-_]/i.test(m.target));
    pcObservation = pcRow ? observedMonitorStatus(pcRow, nowMs) : null;
  }
  // A PC agent is only "asleep" when the PC is not seen awake: if the PC monitor reports it up, or hermes-local
  // (the PC's own heartbeat, the same fallback the PC row below uses) beat in the last 15 minutes, a quiet PC agent is red.
  const localBeat = agentRes.ok
    ? agentRes.agents.find((a, i) => safeAgentName(a.name, i).toLowerCase() === "hermes-local")?.lastHeartbeatAt
    : undefined;
  const localBeatIso = toIso(localBeat);
  const localBeatAge = localBeatIso ? nowMs - Date.parse(localBeatIso) : NaN;
  // Same precedence as the PC row below: a fresh monitor verdict (up or down) wins; the heartbeat only counts when the
  // monitor gives neither, so one report never shows the PC down while treating it as awake (Codex, JOSA-1458).
  const monitorDecides = pcObservation === "up" || pcObservation === "down";
  const pcSeenAwake = monitorDecides
    ? pcObservation === "up"
    : Number.isFinite(localBeatAge) && localBeatAge >= -60_000 && localBeatAge <= PC_HEARTBEAT_MAX_AGE_MS;

  // Read at most once, and only when a task-woken agent is quiet.
  let taskCopy: Promise<PaperclipIssueCache | null> | undefined;
  const credits = await AgentCredits.load(env);
  const runs = persist ? await paperclipRunReader(env) : null;
  const items: AgentHealth[] = [];
  if (runs && agentRes.ok) await credits.readCard(runs);
  if (agentRes.ok) {
    for (const [index, a] of agentRes.agents.entries()) {
      const name = safeAgentName(a.name, index);
      const rawStatus = typeof a.status === "string" ? a.status.trim().toLowerCase() : "unknown";
      const status = AGENT_STATUSES.has(rawStatus) ? rawStatus : "unknown";
      let error = status === "error";
      const statusHealthy = HEALTHY_STATUSES.has(status);
      if (status === "unknown") problems.push(`agent ${name} status unknown`);
      const lastHeartbeatAt = toIso(a.lastHeartbeatAt);
      const hbMs = lastHeartbeatAt ? Date.parse(lastHeartbeatAt) : NaN;
      const heartbeatAgeMs = Number.isFinite(hbMs) ? Math.max(0, nowMs - hbMs) : null;
      const heartbeatAgeHours = heartbeatAgeMs === null ? null : Math.round((heartbeatAgeMs / 3_600_000) * 10) / 10;
      const checkin = checkins.get(squash(name));
      const lastCheckinAt = checkin?.lastCheckinAt ?? null;
      const checkinFresh = checkin?.fresh === true;
      const interactive = INTERACTIVE_AGENTS.has(name.toLowerCase());
      // An agent whose scheduled heartbeat is switched off in Paperclip (runtimeConfig.heartbeat.enabled === false)
      // only runs when woken for a task, so a quiet or missing heartbeat is expected, not a fault. Only an explicit
      // false counts; a missing or unreadable setting keeps the normal silence check (fail closed).
      const onDemandOnly = heartbeatDisabled(a);
      // Only agents that should be working can be silent; paused/terminated/pending ones are quiet by design.
      const expectedToBeat = status === "idle" || status === "running" || status === "active";
      const tiers = env.HEALTH_AGENT_TIERS !== "off";
      const parked = tiers && isParkedAgent(name);
      const pc = tiers && isPcAgent(name);
      const silentAfterHours = tiers && isCloudAgent(name) ? HEALTH_CLOUD_SILENT_HOURS : HEALTH_HEARTBEAT_HOURS;
      const quiet = expectedToBeat && !onDemandOnly && !parked && (heartbeatAgeMs === null || heartbeatAgeMs > silentAfterHours * 3_600_000);
      // Interactive seats are driven by a person, so a quiet heartbeat is not a fault for them, but only when they
      // have a heartbeat on record; a missing heartbeat is a fault for every agent.
      const interactiveExempt = interactive && lastHeartbeatAt !== null;
      // PC agents sleep with the PC: quiet is grey "asleep", not red (only once they have a heartbeat on record,
      // and only while the PC monitor does not show the PC awake).
      const asleep = quiet && pc && !interactiveExempt && lastHeartbeatAt !== null && !pcSeenAwake;
      // A run that has been going past the limit, or a cloud agent with neither a Paperclip run nor a fresh Hub check-in, is still a fault.
      let quietNoWork = false;
      let workWaitingSince: string | null = null;
      if (quiet && tiers && isTaskWokenAgent(name) && status !== "running" && (!(isCloudAgent(name) && heartbeatAgeMs === null) || checkinFresh)) {
        const since = oldestWaitingWork(await (taskCopy ??= readPaperclipIssueCache(env).catch(() => null)), name, heartbeatAgeMs === null ? null : hbMs, nowMs);
        if (typeof since === "number") workWaitingSince = new Date(since).toISOString();
        quietNoWork = typeof since !== "number" || nowMs - since <= silentAfterHours * 3_600_000;
      }
      let silent = quiet && !interactiveExempt && !asleep && !quietNoWork;
      const idleInteractive = quiet && interactiveExempt;
      // An asleep PC agent stays grey however long the PC sleeps; the 24 h stale check does not turn it red.
      let heartbeatStale = !error && !interactiveExempt && !onDemandOnly && !parked && !asleep && !quietNoWork && statusHealthy && !PARKED_STATUSES.has(status)
        && (heartbeatAgeMs === null || heartbeatAgeMs > HEALTH_AGENT_HEARTBEAT_MAX_HOURS * 3_600_000);
      // A healthy-looking status with an old or missing heartbeat is not confirmed healthy.
      // Out of credits is not down. Only the scheduled check asks Paperclip; the read-only views use what it stored.
      if (runs && typeof a.id === "string" && (error || silent || heartbeatStale || credits.needsLook(name, parked))) await credits.refresh(name, a.id, runs, nowMs);
      const outOfCredits = credits.tracked(name) && !PARKED_STATUSES.has(status)
        ? credits.state(name, oldestWaitingWork(await (taskCopy ??= readPaperclipIssueCache(env).catch(() => null)), name, heartbeatAgeMs === null ? null : hbMs, nowMs), nowMs)
        : null;
      if (outOfCredits) error = silent = heartbeatStale = false;
      // Asleep is a grey display state, not proof of health: it never counts toward recovery, so sleeping alone
      // cannot close an error or silence incident.
      // The same goes for quiet with no work waiting: the hub has not seen the agent run.
      const confirmedHealthy = statusHealthy && !silent && !heartbeatStale && !asleep && !quietNoWork && !outOfCredits && agentRes.cached !== true;
      if (heartbeatStale) {
        const context = workWaitingSince ? ` (no Paperclip run for waiting work${checkinFresh ? "; Hub check-in fresh" : ""})` : "";
        problems.push((heartbeatAgeMs !== null
          ? `agent ${name} no heartbeat for ${Math.floor(heartbeatAgeMs / 3_600_000)}h`
          : `agent ${name} no heartbeat on record`) + context);
      }
      // Claude Duet works through Paperclip without ever running there, so its own activity is the only sign of it.
      const activeAt = runs?.activeAt && typeof a.id === "string" && !PARKED_STATUSES.has(status) && (heartbeatAgeMs === null || heartbeatAgeMs > 24 * 3_600_000)
        ? await runs.activeAt(a.id).catch(() => null) : null;
      let errorForMs: number | null = null;
      let healthyForMs: number | null = null;
      try {
        errorForMs = await trackErrorSince(env, name, error, statusHealthy, nowMs, persist);
        healthyForMs = await trackHealthySince(env, name, confirmedHealthy, nowMs, persist);
      } catch {
        problems.push(`agent timer unavailable (health_timer_unavailable)`);
      }
      items.push({
        name, status, error, confirmedHealthy, statusHealthy, lastHeartbeatAt, activeAt, heartbeatAgeHours, lastCheckinAt, checkinFresh, silent, asleep, parked, outOfCredits, quietNoWork, workWaitingSince, silentAfterHours, idleInteractive,
        healthyForMs, heartbeatStale,
        errorForMinutes: errorForMs === null ? null : Math.floor(errorForMs / 60000), errorForMs,
      });
    }
    // A lost save only means the same runs are read again next time.
    if (persist) await credits.save().catch(() => {});
  } else {
    problems.push(`agent status unavailable (${agentRes.error})`);
  }
  // An empty list means nothing was seen, never "all clear".
  const agentsError = !agentRes.ok ? agentRes.error : agentRes.agents.length === 0 ? "empty_agent_list" : null;
  if (agentRes.ok && agentsError) problems.push(`agent status unavailable (${agentsError})`);
  if (agentRes.ok && agentRes.cached) problems.push(`agent status stale (cached after Paperclip list failure${agentRes.cachedAt ? `, ${agentRes.cachedAt}` : ""})`);
  const inError = items.filter((a) => a.error).length;
  for (const a of items) if (a.error) problems.push(`agent ${a.name} in error${a.errorForMinutes ? ` for ${a.errorForMinutes}m` : ""}`);
  const silentNames = items.filter((a) => a.silent).map((a) => a.name);
  // One line per agent: a missing/stale heartbeat is already reported above.
  for (const a of items) {
    if (!a.silent || a.heartbeatStale) continue;
    const base = a.heartbeatAgeHours === null ? " (no heartbeat recorded)" : ` for ${a.heartbeatAgeHours}h`;
    const context = a.workWaitingSince ? ` (no Paperclip run for waiting work${a.checkinFresh ? "; Hub check-in fresh" : ""})` : "";
    problems.push(`agent ${a.name} silent${base}${context}`);
  }

  const localHeartbeat = items.find((a) => a.name.toLowerCase() === "hermes-local")?.lastHeartbeatAt ?? null;
  const heartbeatAge = localHeartbeat ? nowMs - Date.parse(localHeartbeat) : NaN;
  const pc: HealthReport["pc"] = pcRow && (pcObservation === "up" || pcObservation === "down")
    ? {
        status: pcObservation === "up" ? "ok" : "down",
        lastSeenAt: pcObservation === "up" ? toIso(pcRow.last_checked_at) : null,
        cpuPercent: null,
      }
    : localHeartbeat && heartbeatAge >= -60_000
      ? { status: heartbeatAge <= PC_HEARTBEAT_MAX_AGE_MS ? "ok" : "stale",
          lastSeenAt: localHeartbeat, cpuPercent: null, reason: "hermes_local_heartbeat" }
      : { status: pcObservation === "stale" ? "stale" : "unknown",
          lastSeenAt: null, cpuPercent: null, reason: "no_pc_feed_reachable_from_edge" };

  // Raw age against the strict threshold (the rounded display value must never move the boundary).
  const newestMs = backup?.newestUploadedAt ? Date.parse(backup.newestUploadedAt) : NaN;
  const backupAgeMs = Number.isFinite(newestMs) ? Math.max(0, nowMs - newestMs) : null;
  const backupAge = backupAgeMs === null ? null : Math.round((backupAgeMs / 3_600_000) * 10) / 10;
  const backupStale = backupAgeMs !== null && backupAgeMs > HEALTH_BACKUP_MAX_AGE_HOURS * 3_600_000;
  if (backup === null) problems.push("backup check failed");
  else if (backupAge === null) problems.push(`backup age unknown (${backup.problem})`);
  else if (backup.problem === "too_small") problems.push("newest backup is too small");
  else if (backupStale) problems.push(`newest backup ${backupAge}h old`);

  const queued = summary.inboxQueued;
  const overLimit = queued > HEALTH_BACKLOG_MAX;
  if (overLimit) problems.push(`inbox backlog ${queued}`);
  if (stalledDeliverable) problems.push(`deliverable inbox stalled without attempts: ${stalledDeliverable} (Paperclip/PC mail; PC offline leaves pc-mail-cmd at 0 attempts)`);
  const expiredTtl = summaryRes.ok ? (summary.inboxExpired ?? 0) : 0;
  const expiredRecent = summaryRes.ok ? (summary.inboxExpiredRecent ?? 0) : 0;
  if (expiredRecent > 0) problems.push(`inbox expired_ttl: ${expiredRecent} notice(s) expired in the latest drain (${expiredTtl} retained)`);
  if (deadLetterBacklog) problems.push(`dead-letter queue backlog: ${deadLetterBacklog}`);
  if (env.RECOVERY_QUEUE && deadLetterBacklog === null) problems.push(QUEUE_METRICS_UNAVAILABLE);

  // Preserve the scheduler's existing transition thresholds. All read-only
  // views use the same historical, stale and current classifications.
  const monitors = summary.monitors.map((m) => {
    if (isRetiredMonitorTarget(m.target)) return { target: m.target, status: "retired" };
    if (persist) {
      const down = m.consecutive_failures >= (isHealthOnly(env) ? failuresBeforeAlert(m.target) : 1);
      return { target: m.target, status: m.last_ok ? "up" : down ? "down" : "unknown" };
    }
    const status = observedMonitorStatus(m, nowMs);
    if (status !== "retired" && status !== "up") problems.push("monitor " + m.target + " " + status);
    return { target: m.target, status };
  });
  if (runtime) {
    monitors.push({ target: "paperclip-vm-guard-lease", status: runtime });
    if (runtime !== "up") problems.push("Paperclip private heartbeat missing or stale");
  }

  const sample = (m: (typeof summary.monitors)[number]) => ({ target: m.target, ok: Boolean(m.last_ok), code: m.last_code, failures: m.consecutive_failures });
  // The same bar as the alert for a single monitor.
  const linkDown = (rows: Array<ReturnType<typeof sample>>) => pcLinkDown(rows.map((m) => ({ ...m, ok: m.ok || m.failures < failuresBeforeAlert(m.target) })));
  const pcRows = pcLinkRows.filter((m) => !["stale", "unknown"].includes(observedMonitorStatus(m, nowMs))).map(sample);
  const answers = pcAnswers(pcRows);
  const unreachable = pcIsOff(pcRows);
  const quietSince = unreachable ? await pcOffSince(env, nowMs) : null;
  // A PC agent checking in with the Hub well after everything went quiet: the PC is on and only its link is down.
  // One reporting a fault of its own proves that just as well.
  const checkinsSince = quietSince === null ? [] : [...checkins]
    .map(([name, c]) => ({ name, recent: c.recent, at: Date.parse(c.lastCheckinAt) }))
    .filter((c) => c.name.endsWith("local") && c.at - quietSince >= PC_CHECKIN_AFTER_MS && c.at <= nowMs);
  const checkedIn = checkinsSince.some((c) => c.recent);
  // The PC was on at its last check-in, so the day counts from there, also once that check-in is old.
  const offSince = quietSince === null ? null : Math.max(quietSince, ...checkinsSince.map((c) => c.at));
  const pcOff = unreachable && !checkedIn;
  return {
    ok: problems.length === 0,
    generatedAt: new Date(nowMs).toISOString(),
    agents: { ok: agentsError === null, ...(agentsError === null ? {} : { error: agentsError }), ...(agentRes.ok && agentRes.cached ? { cached: true, cached_at: agentRes.cachedAt } : {}), items, inError, silent: silentNames, asleep: items.filter((a) => a.asleep).map((a) => a.name), idleInteractive: items.filter((a) => a.idleInteractive).map((a) => a.name), outOfCredits: items.filter((a) => a.outOfCredits).map((a) => a.name), creditsLog: credits.recentLog() },
    pc,
    backup: {
      ageHours: backupAge,
      newestUploadedAt: backup?.newestUploadedAt ?? null,
      problem: backup?.problem ?? (backup === null ? "check_failed" : null),
      ok: backup !== null && backupAgeMs !== null && !backupStale && backup.problem !== "too_small",
      stale: backupStale,
    },
    inbox: { queued, overLimit, known: summaryRes.ok, stalledWithoutAttempts, stalledDeliverable, expiredTtl: summaryRes.ok ? (summary.inboxExpired ?? null) : null, expiredRecent: summaryRes.ok ? (summary.inboxExpiredRecent ?? 0) : null, deadLetterBacklog },
    monitors,
    pcLinkDown: linkDown(pcRows),
    pcLinkClear: answers && linkDown(pcLinkRows.map(sample)).length === 0,
    pcOn: answers || checkedIn,
    pcOff,
    pcOffSince: pcOff && offSince !== null ? new Date(offSince).toISOString() : null,
    pcOffForADay: pcOff && offSince !== null && nowMs - offSince >= PC_OFF_TELL_MS,
    problems,
  };
}

export interface HealthAlertRun {
  enabled: boolean;
  raised: string[];
  resolved: string[];
  errors: string[];
}

const AGENT_LIST_KEY = "health:agent-list-unreadable";
const AGENT_LIST_UNREADABLE_MS = 60 * 60_000;

/**
 * An unread or empty agent list hides every silent or failing agent. Told once per episode, by Telegram: a list
 * Paperclip won't hand over usually means it won't take a task about it either.
 */
async function watchAgentList(env: Env, report: HealthReport, nowMs: number): Promise<void> {
  const kv = env.OAUTH_KV;
  if (!kv) return;
  const raw = await kv.get(AGENT_LIST_KEY);
  const [since, told] = (raw ?? "").split("|");
  const readable = report.agents.ok && report.agents.items.length > 0;
  // While Paperclip itself is down, its own alert covers this, so the hour starts once it is back.
  const paperclipDown = report.monitors.some((m) => m.target === "paperclip-hub" && m.status === "down");
  if (readable || (paperclipDown && !told)) {
    if (raw) await kv.delete(AGENT_LIST_KEY);
    return;
  }
  if (!raw) return await kv.put(AGENT_LIST_KEY, `${nowMs}|`);
  if (told || nowMs - Number(since) < AGENT_LIST_UNREADABLE_MS) return;
  const text = `RED: The hub has not been able to read the agent list for ${Math.floor((nowMs - Number(since)) / 60_000)} minutes ` +
    `(${report.agents.error ?? "empty list"}). Silent or failing agents can't be seen until it can.`;
  if (await sendTelegramAlert(env, text, { category: "outage", nowMs })) await kv.put(AGENT_LIST_KEY, `${since}|told`);
}

/**
 * Emit one durable alert event per incident TRANSITION (ok->bad opens, bad->ok resolves). Unchanged samples add
 * nothing, so a scheduled unhealthy sample never produces another Paperclip action. Local only; the bridge
 * performs the remote effects. Agents that could not be observed are left untouched (no false recovery).
 */
export async function evaluateHealthAlerts(env: Env, report: HealthReport, nowMs = Date.now()): Promise<HealthAlertRun> {
  const out: HealthAlertRun = { enabled: isAlertsToPaperclipEnabled(env), raised: [], resolved: [], errors: [] };
  if (!out.enabled) return out;
  await watchAgentList(env, report, nowMs).catch(() => { out.errors.push("agent-list: watch_failed"); });

  const checks: Array<{ key: string; bad: boolean; title: string; detail: string; recovered: string }> = [];
  const recoveryMs = HEALTH_RECOVERY_MINUTES * 60000;
  for (const a of report.agents.items) {
    const errKey = `health:agent:${a.name}`.toLowerCase();
    const silentKey = `health:silent:${a.name}`.toLowerCase();
    // Proof line written into the closing comment. Closing needs a confirmed healthy status AND recent heartbeat held
    // for the recovery window; unknown status, a missing timer or a quiet agent never closes anything.
    const healthyLongEnough = a.confirmedHealthy && a.healthyForMs !== null && a.healthyForMs >= recoveryMs;
    const proof = `${a.name} status=${a.status}, last heartbeat ${a.lastHeartbeatAt ?? "n/a"}, healthy for ${a.healthyForMs === null ? "?" : Math.floor(a.healthyForMs / 60000)}m (needs ${HEALTH_RECOVERY_MINUTES}m).`;
    // Only a confirmed healthy status may resolve. An agent still reporting error either opens (timer confirmed past
    // the threshold) or yields no decision at all: an unreadable, malformed or reset timer can never close its issue.
    const overThreshold = a.error && a.errorForMs !== null && a.errorForMs > HEALTH_AGENT_ERROR_MINUTES * 60000;
    if (a.error ? overThreshold : healthyLongEnough) {
      checks.push({
        key: errKey, bad: overThreshold,
        title: `Agent in error: ${a.name}`,
        detail: `alert=${errKey}\nPaperclip agent ${a.name} has reported status=error for ${a.errorForMinutes ?? "?"} minutes (threshold ${HEALTH_AGENT_ERROR_MINUTES}).`,
        recovered: `Agent ${a.name} is no longer in error. Proof: ${proof}`,
      });
    }
    if (a.silent || healthyLongEnough) {
      const hasCheckinInfo = a.lastCheckinAt !== undefined && a.lastCheckinAt !== null;
      const checkinNote = hasCheckinInfo
        ? ` Last Hub check-in: ${a.lastCheckinAt} (${a.checkinFresh ? "fresh" : "stale"}).`
        : "";
      const workNote = a.workWaitingSince
        ? ` Work has been waiting for it since ${a.workWaitingSince}. Note: Paperclip heartbeat tracks its last Paperclip job, not whether the agent answers outside Paperclip.`
        : "";
      checks.push({
        key: silentKey, bad: a.silent,
        title: a.workWaitingSince ? `Paperclip work waiting: ${a.name}` : `Agent silent: ${a.name}`,
        detail: `alert=${silentKey}\nPaperclip agent ${a.name} (status=${a.status}) has not sent a heartbeat ${a.heartbeatAgeHours === null ? "ever" : `for ${a.heartbeatAgeHours}h`} (expected within ${a.silentAfterHours}h). Last heartbeat: ${a.lastHeartbeatAt ?? "none"}.${checkinNote}${workNote}`,
        recovered: `Agent ${a.name} is reporting again. Proof: ${proof}`,
      });
    }
  }
  if (isHealthOnly(env) && report.backup.ageHours === null) {
    checks.push({ key: "health:backup", bad: true, title: "Paperclip backup freshness unknown",
      detail: "Verify backup access and latest upload.", recovered: "" });
  } else if (report.backup.ageHours !== null) {
    checks.push({
      key: "health:backup",
      bad: report.backup.stale,
      title: "Paperclip backup is stale",
      detail: `Newest Paperclip backup is ${report.backup.ageHours}h old (threshold ${HEALTH_BACKUP_MAX_AGE_HOURS}h). Newest uploaded: ${report.backup.newestUploadedAt}.`,
      recovered: `Newest backup is ${report.backup.ageHours}h old, back under ${HEALTH_BACKUP_MAX_AGE_HOURS}h.`,
    });
  }
  if (report.inbox.known) checks.push({
    key: "health:backlog",
    bad: report.inbox.overLimit,
    title: "Edge Hub inbox backlog is high",
    detail: `${report.inbox.queued} items are queued in the Edge Hub inbox (threshold ${HEALTH_BACKLOG_MAX}).`,
    recovered: `Inbox backlog is down to ${report.inbox.queued}.`,
  });
  if (isHealthOnly(env)) {
    const count = await readQueueBacklog(env.RECOVERY_QUEUE);
    checks.push({
      key: "queue-metrics", bad: count === null, title: "Cloudflare recovery queue metrics unavailable",
      detail: "Verify the recovery queue binding and metrics access.", recovered: "Queue counts available again.",
    });
    if (count !== null) checks.push({
      key: "queue", bad: count > 0, title: "Cloudflare intake recovery required",
      detail: `${count} failed jobs. Investigate before 24-hour expiry. Do not replay automatically.`,
      recovered: "Recovery queue empty. Check for expiry before assuming delivery.",
    });
    const changes = new Map(await Promise.all(report.monitors.filter((m) => m.status === "down")
      .map(async (m) => [m.target, await lastChangeLine(env, `monitor:${m.target}`, nowMs, nowMs)] as const)));
    const pcReturning = await pcJustReturned(env, nowMs);
    for (const { target, status } of report.monitors) {
      if (isRetiredMonitorTarget(target) || !/^[a-z0-9-]{1,60}$/.test(target) || !["down", "up"].includes(status)) continue;
      if (status === "down" && report.pcLinkDown.includes(target)) continue; // the one PC check below covers it
      if (status === "down" && pcReturning && PC_LINK_TARGETS.has(target)) continue; // still starting; told next time if not
      const change = changes.get(target);
      checks.push({
        key: `monitor:${target}`, bad: status === "down", title: `Cloudflare health - monitor - ${target}`,
        detail: target === "paperclip-vm-guard-lease"
          ? "No fresh private heartbeat. Check VM availability, guard API, lease sidecar and R2 delivery."
          : `Edge Hub reports this monitor down.${change ? ` ${change}` : ""}`, recovered: "The monitor is up again.",
      });
    }
    // A pause is neither a fault nor a recovery, so an incident that is already open stays open through it. An "off"
    // with no recorded start is not a pause: nobody would be told after a day.
    const paused = (report.pcOff && report.pcOffSince !== null) || (pcReturning && report.pcLinkDown.length > 0);
    // Old or missing results neither open nor close anything.
    if (!paused && (report.pcLinkDown.length > 0 || report.pcLinkClear)) checks.push({
      key: "monitor:pc-link", bad: report.pcLinkDown.length > 0,
      title: "Several PC services are not answering",
      detail: `Not answering together: ${report.pcLinkDown.join(", ")}.${report.pcOff ? " The PC may be off, but when it went off isn't recorded." : " The PC looks to be on."}`,
      recovered: "The PC services are answering again.",
    });
    // Its own incident, so an open fault can't swallow it, and any sign of the PC being on resets it for next time.
    if (report.pcOffForADay || report.pcOn) checks.push({
      key: "monitor:pc-off-day", bad: report.pcOffForADay, title: "PC has been off for a day",
      detail: "Work that needs the PC is paused and carries on when it is back. No action if it was turned off on purpose.",
      recovered: "The PC is on again.",
    });
    for (const c of checks) c.key = "cloud-health:" + c.key;
  }
  const state = getHubState(env);
  const events: AlertEventInput[] = [];
  // In health-only mode the DO records this incident atomically with the drain.
  if (!isHealthOnly(env) && report.inbox.stalledDeliverable != null) {
    events.push(buildStalledInboxAlert(report.inbox.stalledDeliverable, nowMs, false));
  }
  for (const c of checks) {
    const base = { sourceKey: c.key, kind: "health" as const, priority: "high" as const };
    const ev: AlertEventInput = c.bad
      ? { ...base, eventId: `${c.key}:open:${nowMs}`, op: "open", title: c.title, detail: c.detail }
      : { ...base, eventId: `${c.key}:resolve:${nowMs}`, op: "resolve", title: c.title, detail: c.recovered };
    events.push(ev);
  }
  for (const ev of events) {
    try {
      const r = await state.recordAlertEvent(ev, { suppressRepeatOpen: true });
      if (r.inserted) (ev.op === "open" ? out.raised : out.resolved).push(ev.sourceKey);
    } catch {
      out.errors.push(`${ev.sourceKey}: record_failed`);
    }
  }
  return out;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

/** Small server-rendered, script-free read-only page. */
export function renderHealthHtml(r: HealthReport): Response {
  const row = (k: string, v: string, bad = false, cls = "") => `<tr class="${bad ? "bad" : cls}"><th>${esc(k)}</th><td>${esc(v)}</td></tr>`;
  const agents = r.agents.items.map((a) => row(`Agent ${a.name}`, `${a.status}${a.errorForMinutes ? ` (${a.errorForMinutes}m)` : ""}${a.outOfCredits ? ` · out of credits, ${a.outOfCredits.dueBack ? "due back now" : a.outOfCredits.until ? `back ${a.outOfCredits.until}` : "return time not given"}` : a.silent ? ` · silent ${a.heartbeatAgeHours ?? "?"}h${a.checkinFresh ? " · check-in fresh" : ""}` : a.asleep ? ` · asleep ${a.heartbeatAgeHours ?? "?"}h` : a.quietNoWork ? ` · no overdue work seen, last ran ${a.heartbeatAgeHours === null ? "never" : `${a.heartbeatAgeHours}h ago`}` : a.parked ? " · parked" : a.idleInteractive ? " · idle-interactive" : a.heartbeatStale ? " (no recent heartbeat)" : ""}`, a.error || a.silent || a.heartbeatStale, a.asleep || a.outOfCredits ? "asleep" : "")).join("");
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Edge health</title>
<style>body{font:15px system-ui;margin:1.5rem;max-width:42rem}h1{font-size:1.2rem}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.35rem .5rem;border-bottom:1px solid #8884}.bad td,.bad th{color:#b00020;font-weight:600}.asleep td,.asleep th{color:#6b7280}</style>
<h1>${r.ok ? "All clear" : "Needs attention"} <small>${esc(r.generatedAt)}</small></h1>
<table>${agents || row("Agents", r.agents.error || "none", !r.agents.ok)}
${row("PC", `${r.pc.status}${r.pc.lastSeenAt ? ` · last seen ${r.pc.lastSeenAt}` : ""}${r.pc.cpuPercent !== null ? ` · CPU ${r.pc.cpuPercent}%` : ""}`)}
${row("Newest backup", r.backup.ageHours === null ? `unknown (${r.backup.problem})` : `${r.backup.ageHours}h old${r.backup.problem === "too_small" ? ", too small" : ""}`, !r.backup.ok)}
${row("Inbox backlog", String(r.inbox.queued), r.inbox.overLimit)}
${r.inbox.deadLetterBacklog == null
    ? (r.problems.includes(QUEUE_METRICS_UNAVAILABLE) ? row("Failed jobs", "unavailable", true) : "")
    : row("Failed jobs", String(r.inbox.deadLetterBacklog), r.inbox.deadLetterBacklog > 0)}
${r.monitors.map((m) => row(`Monitor ${m.target}`, m.status, m.status !== "retired" && m.status !== "up")).join("")}</table>`;
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}
