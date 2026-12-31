import type { AgentHealth, HealthReport } from "./health";
import type { Env } from "./types";

/**
 * Does each agent really answer? A check-in only proves that a small script on the agent's machine ran. The proof used
 * here is the agent's own work in Paperclip, which the hub already reads every 5 minutes, so it costs no extra run:
 *  - "failing": Paperclip reports it in error, work has waited past its limit with no run, or a run is stuck;
 *  - "answering": it ran within its limit;
 *  - "unproven": quiet with nothing to do, asleep with the PC, out of credits, or parked. The check-in keeps the last word.
 */
export type AgentAnswer = "answering" | "failing" | "unproven";
/** What the hub page shows for an agent that sends no check-in of its own. `last_run_at` is its newest Paperclip run. */
export interface AgentWork { name: string; answer: AgentAnswer; state: "parked" | "paused" | "asleep" | "quiet" | "error" | "waiting" | "running" | null; last_run_at: string | null; /** Newest thing it did in Paperclip, for an agent with no recent run. */ active_at?: string | null }
export interface AgentAnswers { at: number; agents: Record<string, AgentAnswer>; rows?: AgentWork[]; /** Whether the PC is on, as the health check sees it. Both false means unknown. */ pc?: { on: boolean; off: boolean; since: string | null } }

const KEY = "agent-answers:v1";
/** Rewritten on change or at this age; ignored once older than twice this. */
const REFRESH_MS = 30 * 60_000;

/** Paperclip and check-ins spell some names differently ("Hermes Cloud", "hermes-cloud"). */
const norm = (name: string) => name.toLowerCase().replace(/[-_ ]/g, "");

export function answerOf(a: AgentHealth): AgentAnswer {
  if (a.parked || a.outOfCredits) return "unproven";
  // Quiet alone proves nothing for an agent that isn't woken by tasks, so silence needs waiting work or a stuck run.
  if (a.error || (a.silent && (a.workWaitingSince !== null || a.status === "running"))) return "failing";
  if (a.confirmedHealthy && a.heartbeatAgeHours !== null && a.heartbeatAgeHours <= a.silentAfterHours) return "answering";
  return "unproven";
}

function workOf(a: AgentHealth): AgentWork {
  const answer = answerOf(a);
  const state = a.parked ? "parked" : a.status === "paused" ? "paused" : a.error ? "error" : answer === "failing" ? "waiting"
    : a.asleep ? "asleep" : a.status === "running" ? "running"
    // Silent or not known is not "quiet": the page shows it as unknown.
    : answer === "unproven" && !a.silent && a.status !== "unknown" ? "quiet" : null;
  return { name: a.name, answer, state, last_run_at: a.lastHeartbeatAt, ...(a.activeAt ? { active_at: a.activeAt } : {}) };
}

/** Called from the scheduled check. When Paperclip can't be read nothing is saved, so the old copy simply ages out. */
export async function saveAgentAnswers(env: Env, report: HealthReport, nowMs = Date.now()): Promise<void> {
  if (!env.OAUTH_KV || !report.agents.ok) return;
  const agents = Object.fromEntries(report.agents.items.map((a) => [norm(a.name), answerOf(a)]));
  const prev = await read(env);
  const rows = report.agents.items.map(workOf);
  const pc = { on: report.pcOn === true, off: report.pcOff === true, since: report.pcOffSince ?? null };
  // What the page shows as each agent's state. A new run time alone isn't worth a write.
  const shown = (r: AgentWork[] | undefined, p: AgentAnswers["pc"]) => JSON.stringify([(r ?? []).map((x) => [x.name, x.state, x.active_at]), p]);
  if (prev?.rows && nowMs - prev.at < REFRESH_MS && JSON.stringify(prev.agents) === JSON.stringify(agents) && shown(prev.rows, prev.pc) === shown(rows, pc)) return;
  await env.OAUTH_KV.put(KEY, JSON.stringify({ at: nowMs, agents, rows, pc } satisfies AgentAnswers));
}

async function read(env: Env): Promise<AgentAnswers | null> {
  try {
    const v = JSON.parse((await env.OAUTH_KV?.get(KEY)) || "null") as AgentAnswers | null;
    return v && typeof v.at === "number" && v.agents && typeof v.agents === "object" ? v : null;
  } catch {
    return null;
  }
}

/** The current answers, or null when missing or too old to trust. */
export async function readAgentAnswers(env: Env, nowMs = Date.now()): Promise<AgentAnswers | null> {
  const v = await read(env);
  return v && nowMs - v.at <= 2 * REFRESH_MS ? v : null;
}

/** Pure: the page's agent list. Unknown (never empty) when the saved copy is missing, too old or from before rows were kept. */
export function agentWorkView(answers: AgentAnswers | null): { known: boolean; as_of: string | null; items: AgentWork[] } {
  if (!answers || !Array.isArray(answers.rows)) return { known: false, as_of: null, items: [] };
  return { known: true, as_of: new Date(answers.at).toISOString(), items: answers.rows };
}

/** A green light turns red when the agent is known not to answer. Nothing is ever turned green here. */
export function withAnswer<T extends { agent: string; kind: string; observed: string }>(row: T, answers: AgentAnswers | null): T {
  if (row.kind !== "agent" || (row.observed !== "ok" && row.observed !== "warn")) return row;
  const name = norm(row.agent);
  const known = answers && Object.prototype.hasOwnProperty.call(answers.agents, name) ? answers.agents[name] : null;
  return known === "failing" ? { ...row, observed: "fail" } : row;
}
