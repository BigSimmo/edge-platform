/**
 * Pure shaping for four hub views: reason lines (F206), the decide-in-one-sitting batch (F204),
 * the PC health tile (F175) and the host-grouped system map (F58).
 * Only data the hub already holds goes in. Every string is cleaned and secret-redacted; no task or mail text.
 */
import type { CheckinView } from "./hub";
import type { NeedItem } from "./hubPanels";
import { redactSecrets } from "./security";
import { METRICS_MAX_AGE_MS } from "./pcMetrics";

const clean = (s: unknown, n = 120): string => redactSecrets(String(s ?? "")).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
const human = (id: string): string => String(id).replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

const perthDate = new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Perth", day: "numeric", month: "short", year: "numeric" });
function dateOf(iso: string | null | undefined): string | null {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? perthDate.format(new Date(t)) : null;
}

/** F206: one line saying which rule or source produced the item. Falls back to "source: <origin>". */
export function reasonFor(i: NeedItem): string {
  const since = dateOf(i.since);
  switch (i.kind) {
    case "estop": return i.title.includes("unavailable") ? "ESTOP rule: the hub could not read the ESTOP state" : "ESTOP rule: the safety switch is on";
    case "fault": return `Check-in rule: ${clean(i.id.replace(/^(agent|cn-checkin)-/, ""), 40)} reported a failure${since ? ` on ${since}` : ""}`;
    case "stale": return `Heartbeat rule: check-in overdue${since ? `, last seen ${since}` : ""}`;
    case "waiting_you": return i.id === "waiting-unknown" ? "No current Paperclip copy; the hub cannot tell what waits on you" : `Paperclip task assigned to you and not closed${since ? `, waiting since ${since}` : ""}`;
    case "prompt": return i.id === "prompts-unknown" ? "No current Paperclip approvals; the hub cannot tell what waits on you" : `Paperclip approval pending${since ? ` since ${since}` : ""}`;
    case "rules": return "Rules check: an agent's rule files differ from the canonical set";
    case "backup": return "Backup rule: newest backup is missing or past its scheduled age limit";
    default: return `source: ${clean(i.kind || i.id, 40) || "unknown"}`;
  }
}

export type NeedWithReason = NeedItem & { reason: string };
export const withReasons = (items: readonly NeedItem[]): NeedWithReason[] => items.map((i) => ({ ...i, reason: reasonFor(i) }));

export interface DecisionBatch { count: number; items: NeedWithReason[] }
/** F204: open questions for josh (waiting_you and prompt items), oldest first; undated items last. */
export function decisionBatch(items: readonly NeedItem[]): DecisionBatch {
  const t = (i: NeedItem): number => { const n = i.since ? Date.parse(i.since) : NaN; return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY; };
  const list = withReasons(items.filter((i) => (i.kind === "waiting_you" || i.kind === "prompt") && i.sev === "need"))
    .sort((a, b) => t(a) - t(b) || a.id.localeCompare(b.id));
  return { count: list.length, items: list };
}

export type HostGroup = "PC" | "VM" | "Cloud" | "Unplaced";
/** Host text from a check-in -> where it runs. Anything unrecognised is "Unplaced" rather than guessed. */
export function hostGroup(host: string | null | undefined): HostGroup {
  const h = String(host ?? "").toLowerCase();
  if (!h) return "Unplaced";
  if (/(^|[^a-z])(pc|windows|desktop|laptop|local)([^a-z]|$)/.test(h)) return "PC";
  if (/(^|[^a-z])(vm|vps|hostinger|linux|ubuntu)([^a-z]|$)/.test(h)) return "VM";
  if (/(fly|cloud|railway|cloudflare|worker|edge|vercel|render|github)/.test(h)) return "Cloud";
  return "Unplaced";
}

export interface PcField { key: string; label: string; value: string | null; level?: "ok" | "warn" | "bad" }
export interface PcHealth {
  known: boolean;
  hosts: string[];
  last_seen_at: string | null;
  observed: CheckinView["observed"] | null;
  fields: PcField[];
  helpers: Array<{ agent: string; version: string | null; observed: CheckinView["observed"] }>;
  /** Fields the PC does not report (or reported too long ago); each needs the PC sender to be running. */
  not_reported: string[];
  /** Worst threshold level across disk and CPU, or null when neither is reported. */
  level: "ok" | "warn" | "bad" | null;
  /** When the metrics shown were received, and the reported uptime. */
  metrics_at: string | null;
  uptime_hours: number | null;
}

const worseLevel = (a: "ok" | "warn" | "bad", b: "ok" | "warn" | "bad"): "ok" | "warn" | "bad" => (a === "bad" || b === "bad" ? "bad" : a === "warn" || b === "warn" ? "warn" : "ok");

/** Disk: free <5% is bad; free <10% or <20 GB is warn. CPU: >90% is warn. */
export function diskLevel(pct: number | undefined, gb: number | undefined): "ok" | "warn" | "bad" {
  if (pct !== undefined && pct < 5) return "bad";
  if ((pct !== undefined && pct < 10) || (gb !== undefined && gb < 20)) return "warn";
  return "ok";
}
export const cpuLevel = (pct: number): "ok" | "warn" => (pct > 90 ? "warn" : "ok");

const SLEEP_LABEL: Record<string, string> = { awake: "Awake", sleep_blocked: "Sleep blocked by a running task", sleep_allowed: "Sleep allowed", unknown: "Unknown" };

/** F175: PC tile from check-ins. Disk, CPU, sleep and helper versions come from the newest fresh PC check-in carrying `metrics`. */
export function pcHealth(checkins: readonly CheckinView[], nowMs = Date.now()): PcHealth {
  const pc = checkins.filter((c) => c.kind !== "source" && hostGroup(c.host) === "PC");
  const newest = [...pc].sort((a, b) => Date.parse(b.last_seen_at) - Date.parse(a.last_seen_at))[0];
  const order = { fail: 0, stale: 1, warn: 2, ok: 3 } as const;
  const worst = pc.length ? [...pc].sort((a, b) => order[a.observed] - order[b.observed])[0].observed : null;
  const withMetrics = pc
    .filter((c) => c.metrics && c.metrics.at && Number.isFinite(Date.parse(c.metrics.at)) && nowMs - Date.parse(c.metrics.at) <= METRICS_MAX_AGE_MS && Date.parse(c.metrics.at) - nowMs < 5 * 60_000)
    .sort((a, b) => Date.parse(b.metrics!.at!) - Date.parse(a.metrics!.at!))[0];
  const m = withMetrics?.metrics ?? null;
  const num1 = (n: number): string => String(Math.round(n * 10) / 10);
  const fields: PcField[] = [{ key: "heartbeat", label: "Last check-in", value: newest ? (dateOf(newest.last_seen_at) ? newest.last_seen_at : null) : null }];
  let level: PcHealth["level"] = null;
  if (m && (m.disk_free_pct !== undefined || m.disk_free_gb !== undefined)) {
    const l = diskLevel(m.disk_free_pct, m.disk_free_gb);
    const parts = [m.disk_free_pct !== undefined ? `${num1(m.disk_free_pct)}% free` : "", m.disk_free_gb !== undefined ? `${num1(m.disk_free_gb)} GB free` : ""].filter(Boolean);
    fields.push({ key: "disk", label: "Disk", value: parts.join(" · "), level: l });
    level = worseLevel(level ?? "ok", l);
  } else fields.push({ key: "disk", label: "Disk", value: null });
  if (m && m.cpu_pct !== undefined) {
    const l = cpuLevel(m.cpu_pct);
    fields.push({ key: "cpu", label: "CPU", value: `${num1(m.cpu_pct)}% recent average`, level: l });
    level = worseLevel(level ?? "ok", l);
  } else fields.push({ key: "cpu", label: "CPU", value: null });
  fields.push({ key: "sleep", label: "Sleep state", value: m && m.sleep_state ? SLEEP_LABEL[m.sleep_state] ?? null : null });
  const helpers = new Map<string, PcHealth["helpers"][number]>();
  for (const c of pc) helpers.set(clean(c.agent, 48), { agent: clean(c.agent, 48), version: c.version ? clean(c.version, 40) : null, observed: c.observed });
  if (m?.helpers) {
    for (const [name, ver] of Object.entries(m.helpers)) {
      const key = clean(name, 48);
      const have = helpers.get(key);
      if (have) have.version = have.version ?? clean(ver, 40);
      else helpers.set(key, { agent: key, version: clean(ver, 40), observed: withMetrics!.observed });
    }
  }
  return {
    known: pc.length > 0,
    hosts: [...new Set(pc.map((c) => clean(c.host, 40)).filter(Boolean))],
    last_seen_at: newest?.last_seen_at ?? null,
    observed: worst,
    fields,
    helpers: [...helpers.values()].sort((a, b) => a.agent.localeCompare(b.agent)),
    not_reported: fields.filter((f) => f.value === null && f.key !== "heartbeat").map((f) => f.key),
    level,
    metrics_at: m?.at ?? null,
    uptime_hours: m?.uptime_hours ?? null,
  };
}

export interface MapEntry { id: string; name: string; kind: string; status: "ok" | "warn" | "bad" | "off"; detail: string }
export type SystemMap = Record<HostGroup, MapEntry[]>;
type MonitorLite = { target: string; status: string };

const MAP_KINDS = ["agents", "servers", "connections", "browser-routes"] as const;
const statusOf = (s: string): MapEntry["status"] => (s === "ok" || s === "up" ? "ok" : s === "fail" || s === "down" ? "bad" : s === "warn" || s === "degraded" || s === "stale" ? "warn" : "off");

/** F58: every registry agent/service, placed by the host its check-in reports, coloured by existing health data. */
export function systemMap(registry: Record<string, unknown>, checkins: readonly CheckinView[], monitors: readonly MonitorLite[]): SystemMap {
  const out: SystemMap = { Cloud: [], PC: [], VM: [], Unplaced: [] };
  const byId = new Map(checkins.map((c) => [c.agent, c]));
  const mon = new Map(monitors.map((m) => [m.target, m]));
  for (const kind of MAP_KINDS) {
    const list = (registry as Record<string, unknown>)[kind];
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const it = raw as { id?: unknown; name?: unknown };
      const id = clean(it?.id, 60);
      if (!id) continue;
      const c = byId.get(id), m = mon.get(id);
      const group = c ? hostGroup(c.host) : m ? "Cloud" : "Unplaced";
      const status = c ? statusOf(c.observed) : m ? statusOf(m.status) : "off";
      const detail = c ? `${c.host ? clean(c.host, 40) : "host not reported"} · ${c.observed}` : m ? `edge monitor · ${m.status}` : "no health data";
      out[group].push({ id, name: it?.name && it.name !== it.id ? clean(it.name, 60) : human(id), kind, status, detail });
    }
  }
  const rank = { bad: 0, warn: 1, off: 2, ok: 3 } as const;
  for (const g of Object.keys(out) as HostGroup[]) out[g].sort((a, b) => rank[a.status] - rank[b.status] || a.name.localeCompare(b.name));
  return out;
}
