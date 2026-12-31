import { reportedBackupLimitMs } from "./backupList";
import type { Env, ProbeResult } from "./types";
import { recoveredWords, sendTelegramAlert } from "./monitor";
import { cleanText, isAlertsToPaperclipEnabled, isHealthOnly, type AlertEventInput } from "./alertEvents";
import { listCheckins } from "./hub";
import { hostGroup } from "./hubInsights";
import { PC_LINK_TARGETS } from "./pcLink";
import { incidentKeyImpact } from "./impacts";
import { getHubState } from "./state";
import { ensureOpsSchema } from "./opsDb";
import { readStopGate } from "./estop";
import { RULES_SOURCE_ID } from "./rulesCheckin";
import { isRetiredMonitorTarget } from "./monitorStatus";
import { findPlaybook, playbookDetail, type Playbook } from "./playbooks";
import { OutageGroups } from "./outageGroup";
import { lastChangeLine } from "./lastChange";
import { collectPcObservations, pcWording, perthClock } from "./pcAlerts";

/**
 * Repair then alert (B8 gate; plan F78/F79/F111/I87): "a broken connection raises exactly one alert, after one
 * automatic repair attempt".
 *
 * Rules (one incident per key; a key is `monitor:<target>`, `checkin:<agent>` or `pc:<fault>`):
 *  1. First failed observation opens an incident and returns "repair" (once per incident, never retried).
 *  2. The next observation decides: ok -> the repair worked, close quietly (repaired_at recorded, NO alert: the
 *     self-check proves the fix). Still failing -> "alert", exactly once per incident however long it stays down.
 *  3. ok after an alert -> close and return "recovered" (one comment/close on the same task, no new task).
 *  4. A failure after close opens a NEW incident (new repair, possibly a new alert).
 *  5. Retry cap (I87): at most 3 incidents per key per 24 h may alert. Beyond that ONE "flapping" alert per 24 h is
 *     raised; further incidents in the window repair but stay silent. Once a key with an open flapping alert has had
 *     no new incident for 24 h (stays ok across the 24 h window), ONE resolve event closes `incident-flap:<key>`.
 *  Repairs are in-worker only and never touch a credential: a monitor target is re-probed once (the result is fed
 *  back as the next observation in the same cycle); the ai-rules source check-in refreshes the rules source; any other check-in has no in-worker repair, so the repair is a recorded
 *  no-op and the next 5-minute cycle is the self-check.
 *  The alerted marker is persisted BEFORE the alert is sent (a crash cannot double-alert); `alert_pending`,
 *  `resolve_pending`, and `flap_resolve_pending_at` stay set until their send succeeds, and every send uses a stable
 *  event id, so a retry after a crash or transient error is idempotent.
 *  ESTOP on: observe nothing and act on nothing (no repair, no alert, no state change).
 *  State: KV `incident:v1:<key>`, one small JSON record per key.
 */

export const INCIDENT_KV_PREFIX = "incident:v1:";
export const INCIDENT_WINDOW_MS = 24 * 3600 * 1000;
export const INCIDENT_MAX_ALERTS = 3;
const CLOSED_TTL_SECONDS = 2 * 24 * 3600;
const MAX_OPEN_LISTED = 50;
/** Alert task detail limit: evidence plus the playbook steps. Bounded; the pager text keeps its own shorter cap. */
const ALERT_DETAIL_MAX = 700;
/** Extra room for the "last change and how to undo it" line, so it never pushes out the playbook steps. */
const CHANGE_LINE_MAX = 300;

/** Head + impact + playbook within `max`. The playbook id and steps are never cut: the impact line is truncated first. */
export function composeAlertDetail(head: string, impact: string, playbook: string, max = ALERT_DETAIL_MAX): string {
  const h = cleanText(head, max);
  const pb = cleanText(playbook, max);
  const room = max - h.length - pb.length - 2; // two joining spaces
  const imp = room > 0 ? cleanText(impact, room) : "";
  return cleanText([h, imp, pb].filter(Boolean).join(" "), max);
}

export interface IncidentState {
  key: string;
  phase: "repairing" | "alerted" | "closed";
  opened_at: number;
  repair_result: string | null;
  repaired_at: number | null;
  alerted_at: number | null;
  alert_kind: "alert" | "flapping" | "suppressed" | null;
  alert_pending: boolean;
  resolve_pending?: boolean;
  closed_at: number | null;
  /** Timestamps of alerts raised in the last 24 h (bounded to the cap). */
  alert_times: number[];
  flap_alerted_at: number | null;
  flap_resolve_pending_at?: number | null;
}

export type IncidentAction = "repair" | "alert" | "flapping" | "recovered" | "flap_resolved";

export function stepIncident(
  prev: IncidentState | null,
  obs: { key: string; ok: boolean; at: number },
): { next: IncidentState | null; actions: IncidentAction[] } {
  const { key, ok, at } = obs;
  const recent = (prev?.alert_times ?? []).filter((t) => t > at - INCIDENT_WINDOW_MS).slice(-INCIDENT_MAX_ALERTS);
  const flap = prev?.flap_alerted_at ?? null;
  const flapPending = prev?.flap_resolve_pending_at ?? null;

  if (!prev || prev.phase === "closed") {
    if (ok) {
      if (prev && flap !== null) {
        const stableSince = Math.max(flap, prev.closed_at ?? prev.opened_at);
        if (at - stableSince >= INCIDENT_WINDOW_MS) {
          return {
            next: { ...prev, alert_times: recent, flap_alerted_at: null, flap_resolve_pending_at: flap },
            actions: ["flap_resolved"],
          };
        }
      }
      const keep = prev && (recent.length > 0 || flap !== null || Boolean(prev.resolve_pending) || flapPending !== null);
      return { next: keep ? { ...prev!, alert_times: recent, flap_alerted_at: flap } : null, actions: [] };
    }
    return {
      next: {
        key, phase: "repairing", opened_at: at, repair_result: null, repaired_at: null, alerted_at: null,
        alert_kind: null, alert_pending: false, resolve_pending: false, closed_at: null, alert_times: recent,
        flap_alerted_at: flap, ...(flapPending !== null ? { flap_resolve_pending_at: flapPending } : {}),
      },
      actions: ["repair"],
    };
  }

  if (prev.phase === "repairing") {
    if (ok) {
      return { next: { ...prev, phase: "closed", repaired_at: at, closed_at: at, alert_times: recent, flap_alerted_at: flap }, actions: [] };
    }
    if (recent.length < INCIDENT_MAX_ALERTS) {
      return {
        next: { ...prev, phase: "alerted", alerted_at: at, alert_kind: "alert", alert_pending: true, alert_times: [...recent, at], flap_alerted_at: flap },
        actions: ["alert"],
      };
    }
    if (!flap) {
      return {
        next: {
          ...prev, phase: "alerted", alerted_at: at, alert_kind: "flapping", alert_pending: true, alert_times: recent,
          flap_alerted_at: at, ...(flapPending !== null ? { flap_resolve_pending_at: null } : {}),
        },
        actions: ["flapping"],
      };
    }
    return { next: { ...prev, phase: "alerted", alerted_at: at, alert_kind: "suppressed", alert_pending: false, alert_times: recent, flap_alerted_at: flap }, actions: [] };
  }

  // phase === "alerted"
  if (!ok) return { next: prev, actions: [] };
  const recovering = prev.alert_kind === "alert";
  return {
    next: {
      ...prev, phase: "closed", closed_at: at, alert_pending: false,
      ...(recovering ? { resolve_pending: true } : {}),
      alert_times: recent, flap_alerted_at: flap,
    },
    actions: recovering ? ["recovered"] : [],
  };
}

// ---------------------------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------------------------

const KEY_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

export async function loadIncident(env: Env, key: string): Promise<IncidentState | null> {
  const raw = await env.OAUTH_KV?.get(INCIDENT_KV_PREFIX + key);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as IncidentState;
    return v && typeof v === "object" && v.key === key ? v : null;
  } catch {
    return null;
  }
}

async function saveIncident(env: Env, key: string, st: IncidentState | null): Promise<void> {
  if (!env.OAUTH_KV) return;
  if (!st) {
    await env.OAUTH_KV.delete(INCIDENT_KV_PREFIX + key);
    return;
  }
  const expireClosed =
    st.phase === "closed" && !st.resolve_pending && st.flap_alerted_at === null && !st.flap_resolve_pending_at;
  await env.OAUTH_KV.put(
    INCIDENT_KV_PREFIX + key,
    JSON.stringify(st),
    expireClosed ? { expirationTtl: CLOSED_TTL_SECONDS } : undefined,
  );
}

const INCIDENT_LEASE_MS = 60_000;
const LIST_OPEN_CHUNK = 20;

export async function listOpenIncidents(env: Env): Promise<{
  open: Array<{ key: string; since: string; state: "repairing" | "alerted"; repair_result: string | null }>;
}> {
  if (!env.OAUTH_KV || typeof env.OAUTH_KV.list !== "function") return { open: [] };
  const open: Array<{ key: string; since: string; state: "repairing" | "alerted"; repair_result: string | null }> = [];
  let cursor: string | undefined;
  do {
    const listed = await env.OAUTH_KV.list({ prefix: INCIDENT_KV_PREFIX, limit: 100, ...(cursor ? { cursor } : {}) });
    for (let i = 0; i < listed.keys.length && open.length < MAX_OPEN_LISTED; i += LIST_OPEN_CHUNK) {
      const chunk = listed.keys.slice(i, i + LIST_OPEN_CHUNK);
      const records = await Promise.all(chunk.map((k) => loadIncident(env, k.name.slice(INCIDENT_KV_PREFIX.length))));
      for (const inc of records) {
        if (inc && inc.phase !== "closed" && open.length < MAX_OPEN_LISTED) {
          open.push({ key: inc.key, since: new Date(inc.opened_at).toISOString(), state: inc.phase, repair_result: inc.repair_result });
        }
      }
    }
    cursor = listed.list_complete || open.length >= MAX_OPEN_LISTED ? undefined : listed.cursor;
  } while (cursor);
  open.sort((a, b) => a.since.localeCompare(b.since));
  return { open };
}

/** Every open incident, for a caller that must not mistake a gap for "nothing open": throws if any record can't be read. */
export async function listEveryOpenIncident(env: Env): Promise<Array<{ key: string; since: string; state: "repairing" | "alerted" }>> {
  if (!env.OAUTH_KV) throw new Error("incident store unavailable");
  const open: Array<{ key: string; since: string; state: "repairing" | "alerted" }> = [];
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_KV.list({ prefix: INCIDENT_KV_PREFIX, cursor });
    const raws = await Promise.all(page.keys.map((k) => env.OAUTH_KV!.get(k.name)));
    raws.forEach((raw, i) => {
      if (raw === null) return; // closed and cleared since the list was read
      const inc = JSON.parse(raw) as IncidentState | null;
      if (inc?.key !== page.keys[i].name.slice(INCIDENT_KV_PREFIX.length)) throw new Error("incident record unreadable");
      if (inc.phase === "closed") return;
      if (inc.phase !== "repairing" && inc.phase !== "alerted") throw new Error("incident record unreadable");
      open.push({ key: inc.key, since: new Date(inc.opened_at).toISOString(), state: inc.phase });
    });
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return open.sort((a, b) => a.since.localeCompare(b.since));
}

// ---------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------

export interface IncidentDeps {
  /** One in-worker repair. `ok` is set when the repair re-checked the target and can feed the result back now. */
  repair(key: string): Promise<{ result: string; ok?: boolean }>;
  alert(inc: IncidentState, kind: "alert" | "flapping"): Promise<void>;
  recovered(inc: IncidentState): Promise<void>;
  flapResolved?(inc: IncidentState): Promise<void>;
  /** After every observation: ends shared outage messages whose cause is gone. False means try again next cycle. */
  finish?(): Promise<boolean>;
}

export interface IncidentCycleResult {
  skipped: "estop" | null;
  repairs: number;
  alerts: number;
  recovered: number;
  errors: number;
}

export async function runIncidentCycle(
  env: Env,
  observations: Array<{ key: string; ok: boolean }>,
  deps: IncidentDeps,
  options: { nowMs?: number; leaseNowMs?: () => number; estopped?: boolean } = {},
): Promise<IncidentCycleResult> {
  const out: IncidentCycleResult = { skipped: null, repairs: 0, alerts: 0, recovered: 0, errors: 0 };
  if (options.estopped) {
    out.skipped = "estop";
    return out;
  }
  const lockDb = env.OPS_DB ? await ensureOpsSchema(env).catch(() => null) : null;
  let at = options.nowMs ?? Date.now();
  for (const o of observations) {
    if (!KEY_RE.test(o.key)) continue;
    let leaseToken: string | null = null;
    if (lockDb) {
      const token = crypto.randomUUID();
      const leaseNow = (options.leaseNowMs ?? Date.now)();
      try {
        const lock = await lockDb
          .prepare(
            `INSERT INTO incident_locks (key, token, expires_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
             WHERE incident_locks.expires_at <= ?`,
          )
          .bind(o.key, token, leaseNow + INCIDENT_LEASE_MS, leaseNow)
          .run();
        if (Number(lock.meta?.changes ?? 0) !== 1) continue; // another cycle currently owns this key
        leaseToken = token;
      } catch {
        out.errors++;
        continue;
      }
    }
    try {
      let cur = await loadIncident(env, o.key);
      // Coalesce KV writes per key per cycle: buffer updates and flush only before an external
      // side effect (alert/recovered/flapResolved) and once at the end of the key's pass.
      let last: string = JSON.stringify(cur);
      let dirty = false;
      const stage = (s: IncidentState | null) => {
        cur = s;
        dirty = JSON.stringify(s) !== last;
      };
      const flush = async () => {
        if (!dirty) return;
        const j = JSON.stringify(cur);
        await saveIncident(env, o.key, cur);
        last = j;
        dirty = false;
      };
      try {
        // A previous cycle crashed after writing the alerted marker but before the alert went out: retry it. The alert
        // event id is stable, so this can never create a second task.
        if (cur?.phase === "alerted" && cur.alert_pending && (cur.alert_kind === "alert" || cur.alert_kind === "flapping")) {
          try {
            await deps.alert(cur, cur.alert_kind);
            stage({ ...cur, alert_pending: false });
          } catch {
            out.errors++;
          }
        }
        if (cur?.phase === "closed" && cur.resolve_pending) {
          try {
            await deps.recovered(cur);
            out.recovered++;
            stage({ ...cur, resolve_pending: false });
          } catch {
            out.errors++;
          }
        }
        if (cur?.flap_resolve_pending_at) {
          try {
            await deps.flapResolved?.(cur);
            out.recovered++;
            stage({ ...cur, flap_resolve_pending_at: null });
          } catch {
            out.errors++;
          }
        }
        let obs = { key: o.key, ok: o.ok, at };
        for (let pass = 0; pass < 2; pass++) {
          const { next, actions } = stepIncident(cur, obs);
          stage(next);
          let reprobe: boolean | undefined;
          if (actions.includes("repair") && cur) {
            out.repairs++;
            let res: { result: string; ok?: boolean };
            try {
              res = await deps.repair(o.key);
            } catch (err) {
              res = { result: `repair error: ${err instanceof Error ? err.message : String(err)}` };
            }
            stage({ ...cur, repair_result: cleanText(res.result, 200) });
            reprobe = res.ok;
          }
          const kind = actions.includes("alert") ? "alert" : actions.includes("flapping") ? "flapping" : null;
          if (kind && cur) {
            await flush(); // crash-safe: persist alerted marker before sending alert
            try {
              await deps.alert(cur, kind);
              out.alerts++;
              stage({ ...cur, alert_pending: false });
            } catch {
              out.errors++; // stays alert_pending; retried next cycle, idempotent
            }
          }
          if (actions.includes("recovered") && cur) {
            await flush(); // persist resolve_pending before notifying recovery
            try {
              await deps.recovered(cur);
              out.recovered++;
              stage({ ...cur, resolve_pending: false });
            } catch {
              out.errors++; // stays resolve_pending; retried next cycle, idempotent
            }
          }
          if (actions.includes("flap_resolved") && cur) {
            await flush(); // persist flap_resolve_pending_at before notifying resolution
            try {
              await deps.flapResolved?.(cur);
              out.recovered++;
              const keep =
                cur.phase !== "closed" || cur.alert_times.length > 0 || cur.flap_alerted_at !== null || Boolean(cur.resolve_pending);
              stage(keep ? { ...cur, flap_resolve_pending_at: null } : null);
            } catch {
              out.errors++; // stays flap_resolve_pending_at; retried next cycle, idempotent
            }
          }
          if (reprobe === undefined) break;
          at += 1;
          obs = { key: o.key, ok: reprobe, at };
        }
      } finally {
        await flush();
      }
    } catch {
      out.errors++;
    } finally {
      if (lockDb && leaseToken) {
        await lockDb.prepare("DELETE FROM incident_locks WHERE key = ? AND token = ?").bind(o.key, leaseToken).run().catch(() => undefined);
      }
    }
  }
  try {
    if ((await deps.finish?.()) === false) out.errors++;
  } catch {
    out.errors++;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Default wiring: observations, repair allow-list, alert path
// ---------------------------------------------------------------------------------------------

export function monitorIncidentKey(target: string): string {
  return `monitor:${target}`;
}

export function checkinIncidentKey(agent: string): string {
  return `checkin:${agent}`;
}

export async function collectCheckinObservations(env: Env, nowMs: number, probes: ProbeResult[] = []): Promise<Array<{ key: string; ok: boolean }>> {
  const rows = (await listCheckins(env, nowMs, { includeRetiredProof: true }).catch(() => null)) ?? [];
  const pc = await collectPcObservations(env, rows, probes, nowMs);
  const pcLinkUp = probes.some((p) => PC_LINK_TARGETS.has(p.target) && p.ok);
  return rows
    // Only the ai-rules source heartbeat; phase-N gate check-ins are also kind "source" but are one-off, never alerted.
    .filter((c) => c.kind === "connection" || c.kind === "service" || (c.kind === "source" && c.agent === RULES_SOURCE_ID))
    // Suppress stale alerts for PC-hosted check-ins when no PC tunnel target is up (PC asleep/offline); active fails still alert.
    .filter((c) => !(c.observed === "stale" && hostGroup(c.host) === "PC" && !pcLinkUp))
    // Missed backups have their own single alert (backupReports.ts). A good one still closes any older incident.
    .filter((c) => c.observed === "ok" || reportedBackupLimitMs(c.agent) === null)
    .map((c) => ({ key: checkinIncidentKey(c.agent), ok: c.observed === "ok" || c.observed === "warn" }))
    .concat(pc);
}

export function createDefaultDeps(env: Env, probes: ProbeResult[], resolvePlaybook: (key: string) => Playbook = findPlaybook): IncidentDeps {
  const byTarget = new Map(probes.map((p) => [p.target, p]));
  const groups = new OutageGroups(env, byTarget);
  const viaPaperclip = isAlertsToPaperclipEnabled(env) && !isHealthOnly(env);
  const sourceKey = (key: string) => (key.startsWith("monitor:") ? key.toLowerCase() : `incident:${key}`.toLowerCase());
  const flapSourceKey = (key: string) => `incident-flap:${key}`.toLowerCase();
  const eventBase = (inc: IncidentState) => `incident:${inc.key}:${inc.opened_at}`;
  return {
    async repair(key) {
      // One safe in-worker action per incident, chosen by the playbook registry. Playbooks without an action are a
      // recorded no-op (the next 5-minute cycle is the self-check). Never throws: the engine records a throw too.
      const pb = resolvePlaybook(key);
      if (!pb.autoAction) return { result: `no in-worker repair (playbook ${pb.id})` };
      try {
        return await pb.autoAction({ env, key, byTarget });
      } catch (err) {
        return { result: `repair error: ${cleanText(err instanceof Error ? err.message : String(err), 120)}` };
      }
    },
    async alert(inc, kind) {
      const pc = pcWording(inc.key);
      const title = pc
        ? (kind === "flapping" ? `${pc.down}, and it keeps coming and going` : pc.down)
        : kind === "flapping"
          ? `Connection flapping: ${inc.key}`
          : `Connection down after one repair attempt: ${inc.key}`;
      const impact = `${pc ? "What it means" : "If this is down"}: ${incidentKeyImpact(inc.key)}.`;
      const detail = pc ? `Noticed at ${perthClock(inc.opened_at, inc.alerted_at ?? inc.opened_at)}.` : (kind === "flapping"
        ? `${inc.key} has failed repeatedly in 24 hours (alert cap reached). Latest failure at ${new Date(inc.opened_at).toISOString()}. One automatic repair was tried: ${inc.repair_result ?? "unknown"}.`
        : `${inc.key} failed at ${new Date(inc.opened_at).toISOString()}. One automatic repair was tried (${inc.repair_result ?? "unknown"}) and it was still failing afterwards.`);
      const change = await lastChangeLine(env, inc.key, inc.opened_at);
      const pagerDetail = `${detail} ${impact}`;
      // The change line is added after the cut, so its undo step always arrives whole.
      const pagerText = `RED: ${cleanText(title, 120)}. ${cleanText(pagerDetail, 300)}${change ? ` ${change}` : ""}`;
      const fullText = `${title} ${pagerDetail}`;
      const send = (text: string) => sendTelegramAlert(env, text, { category: "outage", fullText: `${text} ${fullText}` });
      const shared = () => kind === "alert"
        ? groups.down(inc.key, send, [impact, change].filter(Boolean).join(" "))
        : Promise.resolve(false);
      const steps = playbookDetail(inc.key, inc.repair_result, resolvePlaybook);
      const detailWithPlaybook = composeAlertDetail(detail, impact, change ? `${change} ${steps}` : steps, change ? ALERT_DETAIL_MAX + CHANGE_LINE_MAX : ALERT_DETAIL_MAX);
      const page = async () => {
        // The Telegram pager route is kept (josh 18:05): one ping per alert, after the idempotent task, best effort,
        // so a failed send is never retried into a second ping.
        try { if (!(await shared())) await send(pagerText); } catch { /* task already holds the alert */ }
      };
      if (!viaPaperclip) {
        // Telegram is the only route here: a failed send throws so the alert stays pending and is retried next cycle.
        if (!(await shared()) && !(await send(pagerText))) throw new Error("telegram send failed");
        return;
      }
      const ev: AlertEventInput = {
        eventId: `${eventBase(inc)}:${kind}`,
        sourceKey: kind === "flapping" ? flapSourceKey(inc.key) : sourceKey(inc.key),
        op: "open", kind: "monitor_down", priority: "high",
        title: cleanText(title, 140), detail: detailWithPlaybook,
      };
      await getHubState(env).recordAlertEvent(ev, { suppressRepeatOpen: true });
      await page();
    },
    async recovered(inc) {
      const pc = pcWording(inc.key);
      const probe = byTarget.get(inc.key.replace(/^monitor:/, ""));
      const okText = `OK: ${pc ? pc.back : `${cleanText(inc.key, 80)} ${recoveredWords(probe)}`}.`;
      if (!viaPaperclip) {
        if (await groups.recovered(inc.key)) return;
        if (!(await sendTelegramAlert(env, okText, { category: "outage", fullText: inc.key }))) throw new Error("telegram send failed");
        return;
      }
      // Always resolve: the engine can alert after a single failed cron probe (re-probe in the same cycle), before the
      // monitor row reaches its own down threshold, so the monitor may never emit a recovered event. A resolve is
      // ignored unless the latest event for the source is an open, so this never double-closes.
      await getHubState(env).recordAlertEvent({
        eventId: `${eventBase(inc)}:recovered`,
        sourceKey: sourceKey(inc.key),
        op: "resolve", kind: "monitor_down", priority: "high",
        title: cleanText(pc ? `Fixed: ${pc.back}` : `Connection recovered: ${inc.key}`, 140),
        detail: cleanText(pc ? okText : `${inc.key} is reachable again.`, 200),
      });
      try { if (!(await groups.recovered(inc.key))) await sendTelegramAlert(env, okText, { category: "outage", fullText: inc.key }); } catch { /* best effort */ }
    },
    finish: () => groups.finish((text) => sendTelegramAlert(env, text, { category: "outage", fullText: text })),
    async flapResolved(inc) {
      const pc = pcWording(inc.key);
      const text = pc ? `OK: ${pc.back} (steady for a day).` : `OK: ${cleanText(inc.key, 80)} stable again.`;
      if (!viaPaperclip) {
        if (!(await sendTelegramAlert(env, text, { category: "outage", fullText: inc.key }))) throw new Error("telegram send failed");
        return;
      }
      const flapAt = inc.flap_resolve_pending_at ?? inc.flap_alerted_at ?? inc.opened_at;
      await getHubState(env).recordAlertEvent({
        eventId: `incident-flap:${inc.key}:${flapAt}:resolved`,
        sourceKey: flapSourceKey(inc.key),
        op: "resolve", kind: "monitor_down", priority: "high",
        title: cleanText(pc ? `Fixed: ${pc.back}` : `Connection stable again: ${inc.key}`, 140),
        detail: cleanText(`${inc.key} has had no new incidents for 24 hours.`, 200),
      });
      try { await sendTelegramAlert(env, text, { category: "outage", fullText: inc.key }); } catch { /* best effort */ }
    },
  };
}

/** Cron entry point: never throws. */
export async function runRepairThenAlert(
  env: Env, probes: ProbeResult[], nowMs = Date.now(),
  /** Targets failing, but not yet for long enough to count. Neither a failure nor a recovery is recorded for them. */
  tooSoon: ReadonlySet<string> = new Set(),
): Promise<IncidentCycleResult | null> {
  try {
    const estop = await readStopGate(env, nowMs);
    const observations = [
      ...probes
        .filter((p) => !tooSoon.has(p.target) && !p.timedOut && !isRetiredMonitorTarget(p.target))
        // Reachable but unverified never opens an outage, and ends one that is open, so the next outage still alerts.
        .map((p) => ({ key: monitorIncidentKey(p.target), ok: p.ok || p.unverified === true })),
      ...(await collectCheckinObservations(env, nowMs, probes)),
    ];
    return await runIncidentCycle(env, observations, createDefaultDeps(env, probes), {
      nowMs,
      estopped: Boolean(estop.stopped || estop.corrupt),
    });
  } catch (err) {
    console.log(`[incidents] cycle failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}
