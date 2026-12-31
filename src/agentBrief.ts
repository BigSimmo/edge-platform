/**
 * Compact agent-facing brief (plan B7): one small JSON instead of paging through the hub summary.
 * Read-only. Reuses buildHubSummary + collectHealth; adds no fetch logic. No issue titles, no detail text.
 */
import { buildHubSummary } from "./hub";
import { collectHealth, type HealthReport } from "./health";
import { hubSettings } from "./hubSettings";
import { redactSecrets } from "./security";
import type { Env } from "./types";

export const BRIEF_MAX_ITEMS = 10;
export const PAPERCLIP_ISSUE_BASE = "https://paperclip.joshsimpson.me/JOSA/issues/";

type Summary = Awaited<ReturnType<typeof buildHubSummary>>;

const s = (v: unknown, n = 80): string => redactSecrets(String(v ?? "")).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);

function cap<T>(list: readonly T[]): { items: T[]; more: number } {
  return { items: list.slice(0, BRIEF_MAX_ITEMS), more: Math.max(0, list.length - BRIEF_MAX_ITEMS) };
}

function josaFromNeedId(id: string): string | null {
  const m = /^task-([a-z]+-\d+)$/i.exec(id);
  return m ? m[1].toUpperCase() : null;
}

function briefNeed(n: Summary["needs_you"]["items"][number]) {
  if (n.kind === "waiting_you" && n.id !== "waiting-unknown") {
    const josa = josaFromNeedId(n.id);
    return {
      id: s(n.id, 40),
      josa,
      title: josa ? `Paperclip task ${josa} is waiting on you` : "Task waiting on you",
      link: josa ? `${PAPERCLIP_ISSUE_BASE}${josa}` : null,
      kind: n.kind,
      sev: n.sev,
      since: n.since,
    };
  }
  return { id: s(n.id, 40), title: s(n.title, 80), kind: n.kind, sev: n.sev, since: n.since };
}

/** Collapse a burst of identical waiting-on-you rows into one grouped item, keeping severity order. */
function groupNeeds(items: Summary["needs_you"]["items"]) {
  const waitingIdx = items
    .map((n, i) => (n.kind === "waiting_you" && n.id !== "waiting-unknown" ? i : -1))
    .filter((i) => i >= 0);
  if (waitingIdx.length <= 1) return items.map(briefNeed);
  const waiting = waitingIdx.map((i) => items[i]);
  const ids = waiting.map((n) => josaFromNeedId(n.id)).filter((id): id is string => Boolean(id));
  const grouped = {
    id: "waiting-you-group",
    title: `${waiting.length} tasks waiting on you`,
    kind: "waiting_you" as const,
    sev: waiting[0]?.sev ?? "need",
    since: waiting.map((n) => n.since).filter(Boolean).sort()[0] ?? null,
    count: waiting.length,
    ids,
    links: ids.map((id) => `${PAPERCLIP_ISSUE_BASE}${id}`),
  };
  const out: Array<ReturnType<typeof briefNeed> | typeof grouped> = [];
  let placed = false;
  for (let i = 0; i < items.length; i++) {
    if (waitingIdx.includes(i)) {
      if (!placed) {
        out.push(grouped);
        placed = true;
      }
      continue;
    }
    out.push(briefNeed(items[i]));
  }
  return out;
}

/** Pure: shrink a hub summary + health report into the brief. */
export function buildAgentBrief(summary: Summary, health: Pick<HealthReport, "ok" | "problems">) {
  const t = summary.tiles;
  const all = t.agents.items;
  const notable = all.filter((a) => a.observed === "stale" || a.observed === "fail");
  const agents = cap(notable.map((a) => ({ id: s(a.agent, 48), observed: a.observed, age_min: a.age_min, lane: s(a.lane, 16) })));
  // Group the full actionable list. The hub page's 24-row slice is display-only and must not shrink the brief count.
  const source = Array.isArray(summary.needs_you_all) ? summary.needs_you_all : summary.needs_you.items;
  const needs = cap(groupNeeds(source as Summary["needs_you"]["items"]));
  const problems = cap(health.problems.map((p) => s(p, 120)));
  const kinds = cap(t.backups.kinds.map((k) => ({ kind: s(k.kind, 40), age_hours: k.age_hours })));
  const rules = t.rules;
  return {
    generated_at: summary.generated_at,
    ok: Boolean(summary.ok && health.ok),
    problems: problems.items,
    problems_more: problems.more,
    agents: {
      ok: all.filter((a) => a.observed === "ok").length,
      warn: all.filter((a) => a.observed === "warn").length,
      stale: all.filter((a) => a.observed === "stale").length,
      fail: all.filter((a) => a.observed === "fail").length,
      list: agents.items,
      more: agents.more,
    },
    needs_you: { total: summary.needs_you.total, items: needs.items, more: needs.more },
    paperclip: { total: t.paperclip.total, by_status: t.paperclip.by_status },
    backups: { newest_age_hours: t.backups.age_hours, kinds: kinds.items, more: kinds.more },
    estop: { stopped: t.estop.stopped, reason: t.estop.reason },
    rules: {
      ok: rules.ok,
      aligned: rules.items.filter((i) => i.state === "aligned").length,
      drift: rules.items.filter((i) => i.state === "drift").length,
    },
  };
}

export type AgentBrief = ReturnType<typeof buildAgentBrief>;

export async function getAgentBrief(env: Env, nowMs = Date.now()): Promise<AgentBrief & { owner_settings: { morning_brief: string; brief_mail: string } }> {
  const [summary, health, set] = await Promise.all([buildHubSummary(env, nowMs), collectHealth(env, { nowMs, persist: false }), hubSettings(env)]);
  // Josh's own choices from the hub, for the morning brief job to follow.
  return { ...buildAgentBrief(summary, health), owner_settings: { morning_brief: set.morning_brief, brief_mail: set.brief_mail } };
}
