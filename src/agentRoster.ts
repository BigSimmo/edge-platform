import type { AgentAnswers } from "./agentAnswers";
import type { SwitchboardAgentsView } from "./switchboardAgents";

/**
 * One clear state for every agent, from things the hub has measured. An agent nobody has heard from is "unknown",
 * never idle, and a PC agent is "offline" while the PC is off.
 */
export type RosterState = "working" | "idle" | "paused" | "stopped" | "offline" | "out" | "signed_out" | "error" | "waiting" | "unknown";
export interface RosterItem {
  id: string;
  name: string;
  place: string | null;
  state: RosterState;
  /** When this state began (offline, out of usage, signed out), when known. */
  since: string | null;
  /** When usage returns, when known. */
  until: string | null;
  /** The newest time the agent was seen doing anything, or null. */
  seen: string | null;
  /** False for an agent that nothing reports on at all. */
  tracked: boolean;
}
export interface RosterInput {
  agents: ReadonlyArray<{ id: string; name?: string; place?: string }>;
  answers: AgentAnswers | null;
  out: ReadonlyArray<{ agent: string; since: string; until: string | null }>;
  talk: SwitchboardAgentsView | null;
  checkins: ReadonlyArray<{ agent: string; kind: string; observed: string; last_seen_at: string }>;
  monitors: ReadonlyArray<{ target: string; status: string }>;
  /** Agents stopped one by one, "all" while everything is stopped, or null when the stops can't be read. */
  stopped: readonly string[] | "all" | null;
  nowMs: number;
}

const rosterKey = (name: string) => name.toLowerCase().replace(/[-_ ]/g, "");
const ROSTER_HOUR = 3_600_000;
/** Seen within this counts as evidence that a quiet agent works. The Switchboard card uses the same limit. */
const SEEN_MS = 26 * ROSTER_HOUR;
/** Paperclip's holder of the Switchboard key: it never runs, so it isn't an agent. */
const NOT_AGENTS = new Set(["switchboard"]);
/** Monitors that show whether a cloud agent's own machine answers. */
const MACHINE: Readonly<Record<string, string>> = { openclawcloud: "openclaw-cloud", hermescloud: "hermes-agent" };

export function agentRoster(input: RosterInput): { as_of: string; pc: "on" | "off" | "unknown"; items: RosterItem[] } {
  const { answers, talk, nowMs } = input;
  const ms = (v: string | null | undefined) => { const t = Date.parse(v ?? ""); return Number.isFinite(t) && t <= nowMs + 5 * 60_000 ? t : null; };
  const pc = answers?.pc?.off ? "off" : answers?.pc?.on ? "on" : "unknown";
  const work = new Map((answers?.rows ?? []).map((r) => [rosterKey(r.name), r]));
  const out = new Map(input.out.map((o) => [rosterKey(o.agent), o]));
  const talks = new Map((talk && !talk.stale ? talk.agents : []).map((a) => [rosterKey(a.id), a]));
  const checkins = new Map(input.checkins.filter((c) => c.kind === "agent").map((c) => [rosterKey(c.agent), c]));
  const stopped = new Set(Array.isArray(input.stopped) ? input.stopped.map(rosterKey) : []);
  const monitors = new Map(input.monitors.map((m) => [m.target, m.status]));
  const known = new Map<string, { id: string; name: string; place: string | null }>();
  for (const a of input.agents) if (!known.has(rosterKey(a.id))) known.set(rosterKey(a.id), { id: a.id, name: a.name ?? a.id, place: a.place ?? null });
  for (const r of answers?.rows ?? []) {
    if (!known.has(rosterKey(r.name))) known.set(rosterKey(r.name), { id: r.name.toLowerCase(), name: r.name, place: null });
  }

  const items = [...known].filter(([k]) => !NOT_AGENTS.has(k)).map(([k, a]): RosterItem => {
    const w = work.get(k), t = talks.get(k), c = checkins.get(k), credit = out.get(k);
    const acted = Math.max(ms(w?.last_run_at) ?? 0, ms(w?.active_at) ?? 0, ms(t?.answered_at) ?? 0);
    const checked = c?.observed === "ok" ? ms(c.last_seen_at) ?? 0 : 0;
    const seenMs = Math.max(acted, checked);
    const tried = ms(t?.tried_at) ?? 0;
    // A refusal counts only while it is the newest thing known about the agent.
    const refused = t?.last_result === "unresolved" && tried > acted && nowMs - tried <= SEEN_MS ? t.reason : null;
    const make = (state: RosterState, since: string | null = null, until: string | null = null): RosterItem => ({
      id: a.id, name: a.name, place: a.place, state, since, until,
      seen: seenMs ? new Date(seenMs).toISOString() : null, tracked: Boolean(w || t || c),
    });
    if (input.stopped === "all" || stopped.has(k)) return make("stopped");
    if (w?.state === "paused") return make("paused");
    if (credit) return make("out", credit.since, credit.until);
    // Set aside on purpose, with no usage problem on record.
    if (w?.state === "parked") return make("paused");
    if (refused === "limited") return make("out", t!.tried_at);
    if (a.place === "PC" && pc === "off") return make("offline", answers?.pc?.since ?? null);
    if (MACHINE[k] && monitors.get(MACHINE[k]) === "down") return make("offline");
    if (refused === "signed out") return make("signed_out", t!.tried_at);
    if (w?.state === "error") return make("error");
    if (w?.state === "waiting") return make("waiting");
    if (input.stopped === null) return make("unknown");
    if (w?.state === "running") return make("working");
    return make(seenMs && nowMs - seenMs <= SEEN_MS ? "idle" : "unknown");
  });
  return { as_of: answers ? new Date(answers.at).toISOString() : new Date(nowMs).toISOString(), pc, items };
}
