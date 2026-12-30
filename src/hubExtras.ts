/**
 * Hub v3 extras (JOSA-942 item 4). Anything without a data source is marked "Not connected yet"; nothing is invented.
 * Counts and status only. Thread titles come from the Paperclip issue cache, which already withholds patient-like text.
 */
import type { CachedIssue } from "./paperclipIssueCache";
import type { RulesReport } from "./hubRules";
import type { DocsReport } from "./hubDocs";
import { redactSecrets } from "./security";
import { BACKUP_MAX_AGE_H, backupKindOf, backupMaxAgeHours, type BackupKindView } from "./hubPanels";

export interface Connectable { connected: false; will_show: string }
const nc = (will_show: string): Connectable => ({ connected: false, will_show });

export interface ThreadItem { id: string; title: string; status: string; owner: string | null; updated_at: string | null }

/** Open threads = issues that are in progress, blocked or in review. Owner only when the cache carries it.
 * known = false when there was no list to read, so an empty result is never shown as "none open". */
export function openThreads(issues: CachedIssue[], limit = 40, known = true): { known: boolean; total: number; items: ThreadItem[]; owners_connected: boolean } {
  const open = issues.filter((i) => i.status === "in_progress" || i.status === "blocked" || i.status === "in_review");
  const rank: Record<string, number> = { blocked: 0, in_review: 1, in_progress: 2 };
  open.sort((a, b) => (rank[a.status ?? ""] ?? 9) - (rank[b.status ?? ""] ?? 9) || String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
  const items = open.slice(0, limit).map((i) => ({
    id: i.identifier ?? i.id,
    title: redactSecrets(i.title).slice(0, 100),
    status: i.status ?? "unknown",
    owner: i.assignee ?? null,
    updated_at: i.updatedAt ?? null,
  }));
  return { known, total: open.length, items, owners_connected: issues.some((i) => Boolean(i.assignee)) };
}

export interface WeeklyReview {
  as_of: string;
  headline: "ok" | "attention";
  lines: Array<{ area: string; status: "ok" | "warn" | "bad" | "off"; text: string }>;
}

/** One page: the state of rules, docs, tasks and the rest, from data already on the hub. */
export function weeklyReview(input: {
  nowIso: string;
  rules: RulesReport;
  docs: DocsReport;
  threads: ReturnType<typeof openThreads>;
  agentsStale: number;
  agentsFailing: number;
  backupAgeHours: number | null;
  backupMaxAgeHours?: number;
  backupKinds?: readonly Pick<BackupKindView, "kind" | "stale" | "age_hours">[];
  estopStopped: boolean;
}): WeeklyReview {
  const { rules, docs, threads } = input;
  const lines: WeeklyReview["lines"] = [];
  lines.push({
    area: "Rules",
    status: rules.source.state === "waiting" ? "off" : rules.totals.problems === 0 && rules.source.state === "ok" ? "ok" : "warn",
    text:
      rules.source.state === "waiting"
        ? "Waiting for source: the read-only GitHub token is not bound on Cloudflare yet."
        : `${rules.totals.files} files tracked across ${rules.totals.agents} reporting agents; ${rules.totals.problems} problem${rules.totals.problems === 1 ? "" : "s"}${rules.source.version ? ` (source ${rules.source.version})` : ""}.`,
  });
  lines.push({
    area: "Docs",
    status: docs.total === 0 ? "off" : docs.overdue > 0 ? "warn" : "ok",
    text: docs.total === 0 ? "No documents registered yet." : `${docs.total} documents; ${docs.overdue} overdue, ${docs.due_soon} due within 14 days.`,
  });
  lines.push({ area: "Agents", status: input.agentsFailing ? "bad" : input.agentsStale ? "warn" : "ok", text: `${input.agentsFailing} failing, ${input.agentsStale} stale.` });
  lines.push({ area: "Open threads", status: !threads.known ? "off" : threads.items.some((t) => t.status === "blocked") ? "warn" : "ok", text: threads.known ? `${threads.total} open (blocked first).` : "Not known: the Paperclip list could not be read." });
  const backupLimit = input.backupMaxAgeHours ?? BACKUP_MAX_AGE_H;
  const staleKinds = (input.backupKinds ?? []).filter((k) => k.stale);
  const newestFresh = input.backupAgeHours !== null && input.backupAgeHours <= backupLimit;
  lines.push({
    area: "Backups",
    status: input.backupAgeHours === null ? "off" : newestFresh && staleKinds.length === 0 ? "ok" : "bad",
    text: input.backupAgeHours === null
      ? "No backup record found."
      : staleKinds.length
        ? `Newest backup ${input.backupAgeHours} h old; stale: ${staleKinds.map((k) => `${k.kind} ${k.age_hours} h`).join(", ")}.`
        : `Newest backup ${input.backupAgeHours} h old.`,
  });
  lines.push({ area: "ESTOP", status: input.estopStopped ? "bad" : "ok", text: input.estopStopped ? "Stop is ON." : "Clear." });
  return { as_of: input.nowIso, headline: lines.some((l) => l.status === "bad" || l.status === "warn") ? "attention" : "ok", lines };
}

export const NOT_CONNECTED = {
  // Kept for /hub-api/v3 callers (test/hubV3.test.ts pins connected: false); live prompts are served in /hub-api/summary.
  pending_prompts: nc("Prompts agents are waiting on you for, by agent, oldest first (served live in /hub-api/summary when readable)."),
};
