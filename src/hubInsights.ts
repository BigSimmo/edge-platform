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

export interface DailyChecksLite {
  day?: string | null;
  checked_at?: string | null;
  connections?: ReadonlyArray<{ id?: unknown; state?: unknown }>;
}

export interface AgentWorkLite {
  known?: boolean;
  as_of?: string | null;
  items?: ReadonlyArray<{ name?: unknown; answer?: unknown; state?: unknown; last_run_at?: unknown }>;
}

export interface SystemMapOptions {
  dailyChecks?: DailyChecksLite | null;
  agentWork?: AgentWorkLite | null;
  nowMs?: number;
}

export const DAILY_CHECKS_MAX_AGE_MS = 36 * 60 * 60_000;
export const AGENT_WORK_MAX_AGE_MS = 60 * 60_000;

/** Canonical registry ID -> ordered candidate check-in / monitor / daily-check IDs. */
export const SYSTEM_MAP_ALIASES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "outlook-local": ["mail-mcp"],
  "outlook-local-mcp": ["outlook-local-mcp", "mail-mcp"],
  zotero: ["zotero-mcp"],
  paperclip: ["paperclip-hub"],
  "paperclip-cloud": ["paperclip-cloud", "paperclip-cloud-worker", "paperclip-hub"],
  "windows-pc": ["pc-health-metrics"],
  "josh-gateway": ["josh-mcp-gateway"],
  telegram: ["josh-telegram-bots"],
  "hermes-cloud": ["hermes-cloud", "hermes-agent"],
  "edge-hub": ["edge-hub"],
  "cloudflare-edge": ["cloudflare-edge", "edge-hub"],
  "colab-headless-mcp": ["colab-headless-mcp", "colab-headless"],
});

const MAP_KINDS = ["agents", "servers", "connections", "browser-routes"] as const;
const VALID_PLACES = new Set<HostGroup>(["PC", "VM", "Cloud"]);
const normAgent = (s: string): string => s.toLowerCase().replace(/[-_ ]/g, "");
const statusOf = (s: string): MapEntry["status"] => (s === "ok" || s === "up" ? "ok" : s === "fail" || s === "down" ? "bad" : s === "warn" || s === "degraded" || s === "stale" ? "warn" : "off");
const parsePlace = (raw: unknown): HostGroup | null => (typeof raw === "string" && VALID_PLACES.has(raw as HostGroup) ? (raw as HostGroup) : null);

function candidatesFor(id: string): string[] {
  const aliases = Object.hasOwn(SYSTEM_MAP_ALIASES, id) ? SYSTEM_MAP_ALIASES[id] : [];
  return [...new Set([id, ...aliases])];
}

function dailyChecksMap(daily: DailyChecksLite | null | undefined, nowMs: number): { ts: number; map: Map<string, "ok" | "failed"> } {
  const map = new Map<string, "ok" | "failed">();
  if (!daily || !Array.isArray(daily.connections)) return { ts: NaN, map };
  const iso = typeof daily.checked_at === "string" && daily.checked_at
    ? daily.checked_at
    : typeof daily.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(daily.day)
      ? `${daily.day}T01:00:00Z`
      : null;
  if (!iso) return { ts: NaN, map };
  const ts = Date.parse(iso);
  const ageMs = nowMs - ts;
  if (!Number.isFinite(ts) || ageMs < -5 * 60_000 || ageMs > DAILY_CHECKS_MAX_AGE_MS) return { ts: NaN, map };
  for (const row of daily.connections) {
    const id = clean(row?.id, 60);
    if (!id) continue;
    if (row?.state === "ok" || row?.state === "failed") map.set(id, row.state);
  }
  return { ts, map };
}

function agentWorkMap(work: AgentWorkLite | null | undefined, nowMs: number): { ts: number; map: Map<string, { answer: string; state: string | null }> } {
  const map = new Map<string, { answer: string; state: string | null }>();
  if (!work || work.known === false || !Array.isArray(work.items)) return { ts: NaN, map };
  let ts = NaN;
  if (typeof work.as_of === "string" && work.as_of) {
    ts = Date.parse(work.as_of);
    const ageMs = nowMs - ts;
    if (!Number.isFinite(ts) || ageMs < -5 * 60_000 || ageMs > AGENT_WORK_MAX_AGE_MS) return { ts: NaN, map };
  }
  for (const row of work.items) {
    if (typeof row?.name !== "string" || !row.name.trim()) continue;
    const answer = typeof row.answer === "string" ? row.answer : "";
    const state = typeof row.state === "string" ? row.state : null;
    map.set(normAgent(row.name), { answer, state });
  }
  return { ts, map };
}

function pickFirst<T>(ids: readonly string[], map: ReadonlyMap<string, T>): { key: string; value: T } | null {
  for (const key of ids) {
    const value = map.get(key);
    if (value !== undefined) return { key, value };
  }
  return null;
}

/**
 * F58: every registry agent/service, placed by registry `place` (fallback check-in host / monitor / Unplaced),
 * coloured strictly in ok|warn|bad|off using check-ins, monitors, fresh agent_work, and fresh daily_checks.
 */
export function systemMap(
  registry: Record<string, unknown>,
  checkins: readonly CheckinView[],
  monitors: readonly MonitorLite[],
  opts: SystemMapOptions = {},
): SystemMap {
  const nowMs = opts.nowMs ?? Date.now();
  const out: SystemMap = { Cloud: [], PC: [], VM: [], Unplaced: [] };
  const byId = new Map(checkins.map((c) => [c.agent, c]));
  const mon = new Map(monitors.map((m) => [m.target, m]));
  const daily = dailyChecksMap(opts.dailyChecks, nowMs);
  const work = agentWorkMap(opts.agentWork, nowMs);
  const seenIds = new Set<string>();

  for (const kind of MAP_KINDS) {
    const list = (registry as Record<string, unknown>)[kind];
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const it = raw as { id?: unknown; name?: unknown; place?: unknown; status?: unknown; monitoring?: unknown };
      const id = clean(it?.id, 60);
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);

      const ids = candidatesFor(id);
      const cHit = pickFirst(ids, byId);
      const mHit = pickFirst(ids, mon);
      const dHit = pickFirst(ids, daily.map);
      const c = cHit?.value ?? null;
      const m = mHit?.value ?? null;
      const w = kind === "agents" ? work.map.get(normAgent(id)) ?? null : null;
      const isPaused = it?.status === "paused" || it?.monitoring === "paused";
      const group: HostGroup = parsePlace(it?.place) ?? (c ? hostGroup(c.host) : m ? "Cloud" : "Unplaced");

      const cTs = c?.last_seen_at ? Date.parse(c.last_seen_at) : NaN;
      const staleAfterFallback = c && (!Number.isFinite(cTs) || (Number.isFinite(work.ts) && work.ts > cTs));
      const dailyNewerThanStale = dHit && (!c || !Number.isFinite(cTs) || (Number.isFinite(daily.ts) && daily.ts > cTs));

      let status: MapEntry["status"] = "off";
      let detail = "no health data";

      if (isPaused && (!c || c.observed === "stale")) {
        status = "off";
        detail = "paused (set aside)";
      } else if (c && c.observed !== "stale") {
        status = statusOf(c.observed);
        const via = c.host ? clean(c.host, 40) : "host not reported";
        detail = cHit && cHit.key !== id ? `${via} (via ${cHit.key}) · ${c.observed}` : `${via} · ${c.observed}`;
      } else if (m && (m.status === "up" || m.status === "degraded" || m.status === "down")) {
        status = statusOf(m.status);
        detail = mHit && mHit.key !== id ? `edge monitor (${mHit.key}) · ${m.status}` : `edge monitor · ${m.status}`;
      } else if (w?.answer === "failing") {
        status = "bad";
        detail = "paperclip · failing";
      } else if (w?.answer === "answering" && (!c || staleAfterFallback)) {
        status = "ok";
        detail = "paperclip · answering";
      } else if (w && (w.state === "paused" || w.state === "parked") && !c && !m) {
        status = "off";
        detail = `paperclip · ${w.state}`;
      } else if (dHit?.value === "failed") {
        status = "bad";
        detail = dHit.key !== id ? `daily check (${dHit.key}) · failed` : "daily check · failed";
      } else if (dHit?.value === "ok" && dailyNewerThanStale && !m) {
        status = "ok";
        detail = dHit.key !== id ? `daily check (${dHit.key}) · ok` : "daily check · ok";
      } else if (c) {
        status = "warn";
        const via = c.host ? clean(c.host, 40) : "host not reported";
        detail = cHit && cHit.key !== id ? `${via} (via ${cHit.key}) · ${c.observed}` : `${via} · ${c.observed}`;
      } else if (m && m.status === "stale") {
        status = "warn";
        detail = mHit && mHit.key !== id ? `edge monitor (${mHit.key}) · stale` : "edge monitor · stale";
      } else if (dHit) {
        status = dHit.value === "ok" ? "ok" : "bad";
        detail = dHit.key !== id ? `daily check (${dHit.key}) · ${dHit.value}` : `daily check · ${dHit.value}`;
      } else if (m) {
        status = "off";
        detail = mHit && mHit.key !== id ? `edge monitor (${mHit.key}) · ${clean(m.status, 24)}` : `edge monitor · ${clean(m.status, 24)}`;
      }

      out[group].push({ id, name: it?.name && it.name !== it.id ? clean(it.name, 60) : human(id), kind, status, detail });
    }
  }
  const rank = { bad: 0, warn: 1, off: 2, ok: 3 } as const;
  for (const g of Object.keys(out) as HostGroup[]) out[g].sort((a, b) => rank[a.status] - rank[b.status] || a.name.localeCompare(b.name));
  return out;
}
