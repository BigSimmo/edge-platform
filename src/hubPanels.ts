/**
 * Pure builders for the hub's new panels (Needs you, backups by kind, expiry radar).
 * Read-only; titles and counts only. Issue titles come from the Paperclip cache, which already withholds
 * patient-like text; they are trimmed and secret-redacted again here. No emails, no mail content.
 */
import type { AgentWork } from "./agentAnswers";
import { CLOSED_STATUSES, openWorkId, PAPERCLIP_CACHE_MAX_AGE_MS, PAPERCLIP_CACHE_REFRESH_MS, type CachedIssue, type PaperclipIssueCache, type PendingApprovals } from "./paperclipIssueCache";
import type { CheckinView } from "./hub";
import type { RulesReport } from "./hubRules";
import type { BackupSnapshotMeta } from "./types";
import { isPhaseCheckin } from "./hubPlan";
import { redactSecrets } from "./security";

export type NeedKind = "estop" | "fault" | "stale" | "waiting_you" | "prompt" | "rules" | "backup";
export type NeedSev = "bad" | "need" | "warn";
export interface NeedItem {
  /** Matches the page's popup registry ids where one exists (agent-<id>, cn-checkin-<id>, rf-<slug>). */
  id: string;
  kind: NeedKind;
  sev: NeedSev;
  title: string;
  detail: string;
  /** ISO time the thing happened or was last seen, when known. */
  since: string | null;
  /** Fixed, generic instruction for josh (JOSA id and approval type only; never task text). */
  action?: string;
}
/**
 * Every open task assigned to josh, with the title the open-work list already shows (null when the patient check withheld
 * it). `parked` marks one that is not asking for an answer now. Kept apart from needs_you, whose text agents may read.
 */
export interface OwnerTask { id: string; title: string | null; status: string; since: string | null; parked: boolean }
/** Exact Paperclip parity (B11 gate): every open task assigned to josh, parked ones too. ids are identifiers only, never titles. */
export interface WaitingOnYou { known: boolean; count: number; ids: string[] }
export interface NeedsYou { items: NeedItem[]; total: number; hidden: number; waiting: WaitingOnYou }

/** Only fixed display copy and a validated UTC timestamp leave the monitor store. */
export function switchboardWatchdogPanel(heartbeat: unknown, nowMs: number) {
  if (!heartbeat || typeof heartbeat !== "object" || !("lastHeartbeatAt" in heartbeat)) return null;
  const lastHeartbeatAt = heartbeat.lastHeartbeatAt;
  if (typeof lastHeartbeatAt !== "string") return null;
  const lastMs = Date.parse(lastHeartbeatAt);
  if (!Number.isFinite(lastMs) || new Date(lastMs).toISOString() !== lastHeartbeatAt || nowMs - lastMs < 300_000) return null;
  return { title: "Switchboard watchdog", detail: "No heartbeat for at least five minutes", last_heartbeat_at: lastHeartbeatAt };
}

/** True unless SWITCHBOARD_EXPECT_RUNNING is explicitly disabled ("false", "0", or "off"). */
export function isSwitchboardExpectedRunning(flag: string | undefined): boolean {
  const v = (flag ?? "").trim().toLowerCase();
  return v !== "false" && v !== "0" && v !== "off";
}

export function switchboardPanel(
  watch: { heartbeat: unknown; backupOverdue: boolean } | null,
  nowMs: number,
  options?: { expectRunning?: boolean },
) {
  if (options?.expectRunning === false) return null;
  if (!watch) return { title: "Switchboard monitor unreadable", detail: "Its stored state could not be checked" };
  return switchboardWatchdogPanel(watch.heartbeat, nowMs) ??
    (watch.backupOverdue ? { title: "Switchboard backup overdue", detail: "No receipt backup for more than 48 hours" } : null);
}

export const BACKUP_MAX_AGE_H = 36;
export const WEEKLY_BACKUP_MAX_AGE_H = 192;
/** Weekly backup kinds get an 8-day window (7 days + 24 h grace); everything else uses 36 h.
 * Edge Hub encrypted snapshots are labelled `snapshot-YYYYMMDD-HHMMSS` by the weekly PC task. */
export const backupMaxAgeHours = (kind: string): number =>
  (/(^|-)weekly(-|$)/.test(kind) || kind === "snapshot" ? WEEKLY_BACKUP_MAX_AGE_H : BACKUP_MAX_AGE_H);
const SEV_RANK: Record<NeedSev, number> = { bad: 0, need: 1, warn: 2 };
const MAX_ITEMS = 24;
const MAX_RULES = 6;

export const slug = (s: string): string => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const clean = (s: string, n = 100): string => redactSecrets(String(s)).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
const sentence = (t: string): string => { const w = String(t).replace(/[._-]+/g, " ").trim().toLowerCase(); return w ? w[0].toUpperCase() + w.slice(1) : "Approval"; };
const human = (id: string): string => String(id).replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

/** Failing rules checks (guard self-test or weekly consistency read), one item per file. Pure. */
export function rulesNeeds(report: RulesReport | null | undefined): NeedItem[] {
  if (!report) return [];
  const out: NeedItem[] = [];
  for (const f of report.families) {
    for (const file of f.files) {
      const failing = file.agents.filter((a) => a.working === "fail" || a.consistent === "fail");
      if (!failing.length) continue;
      out.push({
        id: `rf-${slug(file.path)}`, kind: "rules", sev: "warn",
        title: `Rules check failing: ${clean(file.path, 80)}`,
        detail: `${failing.length} agent${failing.length === 1 ? "" : "s"}: ${failing.slice(0, 3).map((a) => human(a.agent)).join(", ")}${failing.length > 3 ? "…" : ""}`,
        since: report.as_of,
        action: "Open the Rules view and see which agents drifted",
      });
    }
  }
  return out.slice(0, MAX_RULES);
}

export interface NeedsInput {
  /** Agents as Paperclip sees them. Absent or empty when unknown. */
  agentWork?: readonly AgentWork[];
  checkins: readonly CheckinView[];
  issues: readonly CachedIssue[];
  rules?: RulesReport | null;
  backupAgeHours: number | null;
  /** Optional override for the backup staleness threshold (defaults to BACKUP_MAX_AGE_H = 36 h). */
  backupMaxAgeHours?: number;
  /** null = unknown (treated as a problem, fail closed). */
  estopStopped: boolean | null;
  /** false when there is no Paperclip cache: the waiting list is unknown, not empty. Default true. */
  issuesKnown?: boolean;
  /** Pending Paperclip approvals; omitted = not shown. */
  prompts?: PendingPrompts;
}

export interface PromptItem { id: string; agent: string; kind: string; since: string | null; age_hours: number | null }
export interface PendingPrompts { known: boolean; count: number; items: PromptItem[]; as_of: string | null }

interface OpenWorkItem { id: string; status?: string; title?: string }
interface OpenWorkGroup { agent: string | null; count: number; items: OpenWorkItem[] }

export function buildOpenWork(cache: PaperclipIssueCache | null, nowMs: number, owner = false) {
  const as_of = cache ? new Date(cache.built_at).toISOString() : null;
  const fresh_until = cache ? new Date(cache.built_at + PAPERCLIP_CACHE_MAX_AGE_MS).toISOString() : null;
  const known = Boolean(cache && !cache.truncated && Array.isArray(cache.open_work_withheld) &&
    nowMs - cache.built_at <= PAPERCLIP_CACHE_MAX_AGE_MS);
  const groups = new Map<string | null, OpenWorkGroup>();
  if (cache && known) {
    const rows: Array<{ agent: string | null; item: OpenWorkItem; updatedAt?: string }> = [];
    for (const issue of cache.issues) {
      const id = openWorkId(issue);
      if (!id) continue;
      const agent = issue.owner_waiting ? "Owner assigned" : clean(issue.assignee ?? "", 40) || "Unassigned";
      const title = issue.owner_waiting && !owner ? "" : clean(issue.title, 160);
      rows.push({ agent, item: { id, status: clean(issue.status ?? "", 32) || "unknown", ...(title ? { title } : {}) }, updatedAt: issue.updatedAt });
    }
    for (const { id, updatedAt } of cache.open_work_withheld ?? []) {
      rows.push({ agent: null, item: { id }, updatedAt });
    }
    const time = (value?: string) => {
      const parsed = Date.parse(value ?? "");
      return Number.isFinite(parsed) ? parsed : Infinity;
    };
    rows.sort((a, b) => time(a.updatedAt) - time(b.updatedAt) || a.item.id.localeCompare(b.item.id));
    rows.forEach(({ agent, item }, index) => {
      const group = groups.get(agent) ?? { agent, count: 0, items: [] };
      group.count++;
      if (index < 20) group.items.push(item);
      groups.set(agent, group);
    });
  }
  return { known, as_of, fresh_until, groups: [...groups.values()] };
}

/** Pure: pending approvals as prompts waiting on josh, oldest first. Generic text only (type and agent name). */
export function pendingPrompts(a: PendingApprovals | null | undefined, nowMs: number): PendingPrompts {
  if (!a) return { known: false, count: 0, items: [], as_of: null };
  const as_of = new Date(a.fetched_at).toISOString();
  if (!a.known) return { known: false, count: 0, items: [], as_of };
  const t = (x: string | null) => (x && Number.isFinite(Date.parse(x)) ? Date.parse(x) : Number.POSITIVE_INFINITY);
  const items = [...a.items].sort((x, y) => t(x.created_at) - t(y.created_at)).map((p) => ({
    id: p.id,
    agent: p.agent ? clean(p.agent, 40) : "An agent",
    kind: sentence(p.type.replace(/^request_/, "")),
    since: p.created_at,
    age_hours: p.created_at && Number.isFinite(Date.parse(p.created_at)) ? Math.max(0, Math.round((nowMs - Date.parse(p.created_at)) / 3600000)) : null,
  }));
  return { known: true, count: items.length, items, as_of };
}

const ACTION_FALLBACK = "Open the item to see what is needed";
const ACTION_RETRY = "Check Paperclip directly; the hub will retry";
/** Pure: fixed action line by item kind. `ref` = JOSA id, `type` = approval type; both already cleaned. */
export function needAction(i: NeedItem, ref?: string, type?: string): string {
  if (i.id === "waiting-unknown" || i.id === "prompts-unknown") return ACTION_RETRY;
  switch (i.kind) {
    case "waiting_you": return ref ? `Reply in Paperclip on ${ref}: approve, deny or answer the question` : ACTION_FALLBACK;
    case "prompt": return `Open Paperclip approvals and tap Approve or Reject${type ? ` (${type})` : ""}`;
    case "estop": return "Check ESTOP in the hub; clear it only when it is safe";
    case "fault": return "Check the host and its latest check-in";
    case "stale": return "Check the host is running; it should check in again";
    case "rules": return "Open the Rules view and see which agents drifted";
    case "backup": return "Open Backups and run the backup on the PC";
    default: return ACTION_FALLBACK;
  }
}

/** Pure: the one list at the top of the page. Worst first; "waiting on you" before plain stale items. */
export function buildNeedsYou(input: NeedsInput): NeedsYou {
  return truncateNeedsYou(collectNeedsYou(input));
}

/** Two refresh intervals plus one 5-minute cron step: one missed rebuild is tolerated, anything older may list closed or reassigned tasks. */
export const NEEDS_YOU_MAX_AGE_MS = 2 * PAPERCLIP_CACHE_REFRESH_MS + 5 * 60_000;

/** Pure: what Needs-you may trust from the cached Paperclip copy. Missing, cut off or old = unknown, never stale. */
export function needsSnapshot(cache: PaperclipIssueCache | null, nowMs: number): { issues: CachedIssue[]; issuesKnown: boolean; approvals: PendingApprovals | undefined } {
  const fresh = cache !== null && nowMs - cache.built_at <= NEEDS_YOU_MAX_AGE_MS;
  const issuesKnown = fresh && cache.truncated !== true;
  const issues = fresh ? [...cache.issues, ...(cache.owner_withheld ?? []).map((w) => ({ ...w, title: "", snippet: "", text: "" }))] : [];
  return { issues, issuesKnown, approvals: fresh ? cache.approvals : undefined };
}

/** The full, sorted, untruncated list. Decide builds from this so the display limit never drops decisions. */
export type NeedsYouFull = { items: NeedItem[]; waiting: NeedsYou["waiting"]; owner_tasks: { known: boolean; items: OwnerTask[] } };

/** Backlog is parked work and an automatic health ticket is an agent's job: neither is a decision for josh. */
const notAskingNow = (i: CachedIssue): boolean => i.status === "backlog" || /^\s*\[(?:health|alert)\]/i.test(i.title);

/** Display truncation only (MAX_ITEMS). */
export function truncateNeedsYou(full: NeedsYouFull): NeedsYou {
  const { items, waiting } = full;
  return { items: items.slice(0, MAX_ITEMS), total: items.length, hidden: Math.max(0, items.length - MAX_ITEMS), waiting };
}

export function collectNeedsYou(input: NeedsInput): NeedsYouFull {
  const items: NeedItem[] = [];
  if (input.estopStopped !== false) {
    items.push({ id: "estop", kind: "estop", sev: "bad", title: input.estopStopped === null ? "ESTOP state unavailable" : "ESTOP is on", detail: "Agents may not act until it is cleared.", since: null });
  }
  for (const c of input.checkins) {
    if (c.kind === "source" || isPhaseCheckin(c)) continue;
    const isConn = c.kind === "connection" || c.kind === "service";
    const id = isConn ? `cn-checkin-${c.agent}` : `agent-${c.agent}`;
    if (c.observed === "fail") items.push({ id, kind: "fault", sev: "bad", title: `${human(c.agent)} reported a failure`, detail: c.note ? clean(c.note, 120) : "Check the host and its latest check-in.", since: c.last_seen_at });
    else if (c.observed === "stale") items.push({ id, kind: "stale", sev: "warn", title: `${human(c.agent)} has gone quiet`, detail: c.age_min === null ? "No usable check-in time." : `No check-in for ${c.age_min} min (expected every ${c.interval_min}).`, since: c.last_seen_at });
  }
  // Most agents send no check-in; Paperclip shows when one is in error or leaves work waiting past its limit.
  for (const w of input.agentWork ?? []) {
    const id = `agent-${slug(w.name)}`;
    if (w.answer !== "failing" || items.some((i) => i.id === id)) continue;
    const err = w.state === "error";
    items.push({ id, kind: "fault", sev: "bad", title: `${human(w.name)} ${err ? "is in error" : "is not answering"}`, detail: err ? "Paperclip reports an error." : "Work is waiting for it.", since: w.last_run_at, action: "Check the agent in Paperclip" });
  }
  // A task needs josh when Paperclip assigns it to him, it is open, and it is not parked (see notAskingNow).
  // Titles are generic (identifier only), so no task text reaches the agent brief.
  const knownField = input.issues.length === 0 || input.issues.some((i) => typeof i.owner_waiting === "boolean");
  const known = input.issuesKnown !== false && knownField;
  const mine = known ? input.issues.filter((i) => i.owner_waiting === true && !CLOSED_STATUSES.has(String(i.status ?? ""))) : [];
  const ids = mine.map((i) => clean(i.identifier ?? i.id, 24));
  const owner_tasks = { known, items: mine.map((i, n) => ({ id: ids[n], title: clean(i.title, 160) || null, status: clean(String(i.status ?? "unknown"), 20), since: i.updatedAt ?? null, parked: notAskingNow(i) })) };
  for (const i of mine.filter((m) => !notAskingNow(m))) {
    const ref = clean(i.identifier ?? i.id, 24);
    items.push({ id: `task-${slug(ref)}`, kind: "waiting_you", sev: "need", title: `Paperclip task ${ref} is waiting on you`, detail: `Status: ${clean(String(i.status ?? "unknown"), 20).replace(/_/g, " ")}.`, since: i.updatedAt ?? null, action: needAction({ id: "", kind: "waiting_you", sev: "need", title: "", detail: "", since: null }, ref) });
  }
  if (!known) items.push({ id: "waiting-unknown", kind: "waiting_you", sev: "warn", title: "Tasks waiting on you: unknown", detail: "The hub has no current copy of Paperclip's assignments. Tasks may be waiting. Check Paperclip directly.", since: null });
  if (input.prompts) {
    if (!input.prompts.known) items.push({ id: "prompts-unknown", kind: "prompt", sev: "warn", title: "Pending prompts: unknown", detail: "The hub has no current copy of Paperclip approvals. Prompts may be waiting. Check Paperclip directly.", since: null });
    for (const p of input.prompts.items) items.push({ id: `prompt-${slug(p.id)}`, kind: "prompt", sev: "need", title: `${p.agent} is waiting for your approval`, detail: `${p.kind}${p.age_hours === null ? "" : `, ${p.age_hours} h old`}.`, since: p.since, action: needAction({ id: "", kind: "prompt", sev: "need", title: "", detail: "", since: null }, undefined, clean(p.kind, 40)) });
  }
  items.push(...rulesNeeds(input.rules));
  const backupMaxAgeH = input.backupMaxAgeHours ?? BACKUP_MAX_AGE_H;
  if (input.backupAgeHours === null || input.backupAgeHours > backupMaxAgeH) {
    items.push({ id: "backups", kind: "backup", sev: input.backupAgeHours === null ? "bad" : "warn", title: input.backupAgeHours === null ? "No backup on record" : "Newest backup is old", detail: input.backupAgeHours === null ? "No backup record found." : `Newest backup is ${input.backupAgeHours} h old (limit ${backupMaxAgeH} h).`, since: null });
  }
  for (const it of items) if (!it.action) it.action = needAction(it);
  // "Unknown" rows rank with the items they stand in for, so a row limit cannot drop them first.
  const rank = (i: NeedItem) => (i.id === "waiting-unknown" || i.id === "prompts-unknown" ? SEV_RANK.need - 0.5 : SEV_RANK[i.sev]);
  items.sort((a, b) => rank(a) - rank(b) || (a.kind === b.kind ? 0 : a.kind < b.kind ? -1 : 1));
  return { items, waiting: { known, count: mine.length, ids }, owner_tasks };
}

export interface BackupKindView { kind: string; label: string; newest_at: string; age_hours: number; max_age_hours: number; stale: boolean; size_bytes: number }

/** "paperclip-db-2026-12-19T03-00" -> "paperclip-db". Labels without a recognisable date keep their text. */
export function backupKindOf(label: string): string {
  const k = String(label).toLowerCase().replace(/[\s_]+/g, "-").replace(/-?\d{4}-?\d{2}-?\d{2}.*$/, "").replace(/-?\d+$/, "").replace(/^-+|-+$/g, "");
  return clean(k || "backup", 40);
}

/** A copy taken by hand before a change, or a test, says nothing about whether the regular copies still run. */
const isOneOff = (kind: string): boolean => /(?:^|-)(?:before|pre|test|manual)(?:-|$)/.test(kind);

/** Pure: the newest regular copy, or null. One-off copies never count. */
export function newestRegular(snapshots: readonly BackupSnapshotMeta[]): BackupSnapshotMeta | null {
  return [...snapshots]
    .filter((s) => Number.isFinite(Date.parse(s.created_at)) && !isOneOff(backupKindOf(s.label)))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0] ?? null;
}

/** Pure: newest snapshot of each kind, before any display or row limit. */
export function newestBackupPerKind(snapshots: readonly BackupSnapshotMeta[]): BackupSnapshotMeta[] {
  const best = new Map<string, BackupSnapshotMeta>();
  for (const s of snapshots) {
    const t = Date.parse(s.created_at);
    if (!Number.isFinite(t)) continue;
    const k = backupKindOf(s.label);
    const cur = best.get(k);
    if (!cur || t > Date.parse(cur.created_at)) best.set(k, s);
  }
  return [...best.values()];
}

/** Pure: newest regular copy per kind with age, judged by its own schedule. One-off copies are left out. */
export function backupKinds(snapshots: readonly BackupSnapshotMeta[], nowMs: number): BackupKindView[] {
  const best = new Map<string, BackupSnapshotMeta>();
  for (const s of snapshots) {
    const t = Date.parse(s.created_at);
    if (!Number.isFinite(t)) continue;
    const k = backupKindOf(s.label);
    if (isOneOff(k)) continue;
    const cur = best.get(k);
    if (!cur || t > Date.parse(cur.created_at)) best.set(k, s);
  }
  return [...best.entries()]
    .map(([kind, s]) => {
      const age = Math.max(0, Math.round(((nowMs - Date.parse(s.created_at)) / 3600000) * 10) / 10);
      const maxAge = backupMaxAgeHours(kind);
      return { kind, label: clean(s.label, 60), newest_at: s.created_at, age_hours: age, max_age_hours: maxAge, stale: age > maxAge, size_bytes: Number(s.size_bytes) || 0 };
    })
    .sort((a, b) => a.kind.localeCompare(b.kind));
}

export interface ExpiryItem { id: string; name: string; group: string; expires_on: string; days_left: number }
export interface ExpiryRadar { connected: boolean; items: ExpiryItem[] }

/** Pure: registry items that carry an expiry date, soonest first. "Not connected" while none carry one. */
export function expiryRadar(registry: Record<string, unknown>, nowMs: number): ExpiryRadar {
  const items: ExpiryItem[] = [];
  for (const [group, list] of Object.entries(registry ?? {})) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const it = raw as { id?: unknown; name?: unknown; expiresOn?: unknown };
      if (typeof it?.expiresOn !== "string") continue;
      const t = Date.parse(it.expiresOn);
      if (!Number.isFinite(t)) continue;
      items.push({ id: clean(String(it.id ?? it.name ?? "item"), 48), name: clean(String(it.name ?? it.id ?? "item"), 60), group, expires_on: it.expiresOn.slice(0, 10), days_left: Math.floor((t - nowMs) / 86400000) });
    }
  }
  items.sort((a, b) => a.days_left - b.days_left);
  return { connected: items.length > 0, items: items.slice(0, 20) };
}

/** Pure: adds the posted registry status view (B11) to the expiry radar without dropping the existing sources. */
export function mergeRegistryExpiry(radar: ExpiryRadar, rs: { known: boolean; state: string; note?: string; expiring: Array<{ id: string; kind: string; owner: string; expires_on: string; days_left: number }> }): ExpiryRadar & { registry_state: string; registry_note: string | null } {
  const fromView: ExpiryItem[] = rs.expiring.map((i) => ({ id: "registry:" + i.id, name: clean(i.id, 60), group: "registry · " + i.kind + " · " + i.owner, expires_on: i.expires_on, days_left: i.days_left }));
  const items = [...radar.items, ...fromView].sort((a, b) => a.days_left - b.days_left).slice(0, 40);
  return { connected: radar.connected || rs.known, items, registry_state: rs.state, registry_note: rs.note ?? null };
}
