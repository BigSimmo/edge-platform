import { SWITCHBOARD_AGENTS } from "./switchboardStops";
import type { Env } from "./types";

/**
 * Which agents answer on Switchboard, as its exchange last reported it from real messages. A key or a connection alone
 * never counts as answering. The report holds names, times and fixed reason words only, never message text.
 */
export const SWITCHBOARD_AGENTS_KEY = "switchboard/monitor/agents.json";
/** The exchange reports once a minute. An unchanged report is stored again only this often. */
const RESTORE_MS = 15 * 60_000;
/** Past this the exchange has stopped reporting, so what it last said isn't the state now. */
const STALE_MS = 25 * 60_000;
const CLOCK_SLACK_MS = 5 * 60_000;
const ids = [...SWITCHBOARD_AGENTS].sort();
/** The exchange before Paperclip joined reports without it. */
const idsBefore = ids.filter((id) => id !== "paperclip");
const results = new Set<unknown>(["answered", "unresolved", null]);
const reasons = new Set([
  "limited", "signed out", "host full", "did not start", "refused by filter", "timeout", "overloaded", "load unknown",
  "host unavailable", "line down", "line closed", "revoked", "answer timeout", "delivery unknown", "too long",
]);

/** Agents the always-on server can answer for. The PC's line answers for them too, except Paperclip. */
const CLOUD_LINE: ReadonlySet<string> = new Set(["hermes-cloud", "openclaw-cloud", "openclaw-local", "paperclip"]);

interface AgentReport {
  id: string;
  canAsk: boolean;
  askedAtMs: number | null;
  answeredAtMs: number | null;
  triedAtMs: number | null;
  lastResult: "answered" | "unresolved" | null;
  reason: string | null;
}
/** `lineUp` is the PC's line. `cloudLineUp`, sent once the server's own line exists, covers the agents in CLOUD_LINE. */
interface Report { version: 1; asOfMs: number; lineUp: boolean; cloudLineUp?: boolean; agents: AgentReport[] }

export interface SwitchboardAgentsView {
  as_of: string;
  stale: boolean;
  line_up: boolean;
  /** Null until Switchboard reports the server's line. */
  cloud_line_up: boolean | null;
  agents: Array<{ id: string; reachable: boolean; can_ask: boolean; asked_at: string | null; answered_at: string | null; tried_at: string | null; last_result: AgentReport["lastResult"]; reason: string | null }>;
}

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Null unless the text is exactly what the exchange emits: every agent once, in order, and nothing extra. */
export function parseSwitchboardAgents(text: string, nowMs: number): Report | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!record(value) || value.version !== 1 || typeof value.lineUp !== "boolean" || (value.cloudLineUp !== undefined && typeof value.cloudLineUp !== "boolean") ||
       !Array.isArray(value.agents)) return null;
  const expected = value.agents.length === idsBefore.length ? idsBefore : ids;
  if (value.agents.length !== expected.length) return null;
  const latest = nowMs + CLOCK_SLACK_MS;
  const time = (v: unknown): v is number | null => v === null || typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= latest;
  const { asOfMs, lineUp } = value, cloudLineUp = value.cloudLineUp as boolean | undefined;
  if (asOfMs === null || !time(asOfMs)) return null;
  const agents: AgentReport[] = [];
  for (const [i, item] of (value.agents as unknown[]).entries()) {
    if (!record(item)) return null;
    const { id, canAsk, askedAtMs, answeredAtMs, triedAtMs, lastResult, reason } = item;
    if (id !== expected[i] || typeof canAsk !== "boolean" || !time(askedAtMs) || !time(answeredAtMs) || !time(triedAtMs) || !results.has(lastResult) ||
        (reason !== null && (lastResult !== "unresolved" || typeof reason !== "string" || !reasons.has(reason)))) return null;
    agents.push({ id: expected[i]!, canAsk, askedAtMs, answeredAtMs, triedAtMs, lastResult: lastResult as AgentReport["lastResult"], reason: reason as string | null });
  }
  const report: Report = { version: 1, asOfMs: asOfMs as number, lineUp, ...(cloudLineUp === undefined ? {} : { cloudLineUp }), agents };
  return text === JSON.stringify(report) ? report : null;
}

/** Keeps the newest report. Returns false for one that isn't acceptable; storage faults throw. */
export async function storeSwitchboardAgents(bucket: R2Bucket, text: string, nowMs: number): Promise<boolean> {
  const next = parseSwitchboardAgents(text, nowMs);
  if (!next || nowMs - next.asOfMs > CLOCK_SLACK_MS) return false;
  const object = await bucket.get(SWITCHBOARD_AGENTS_KEY);
  const current = object ? parseSwitchboardAgents(await object.text(), nowMs) : null;
  if (current) {
    const same = JSON.stringify({ ...current, asOfMs: 0 }) === JSON.stringify({ ...next, asOfMs: 0 });
    if (next.asOfMs <= current.asOfMs || same && next.asOfMs - current.asOfMs < RESTORE_MS) return true;
  }
  // Losing a race means another report landed first; the next one comes within a minute.
  await bucket.put(SWITCHBOARD_AGENTS_KEY, text, { onlyIf: object ? { etagMatches: object.etag } : { etagDoesNotMatch: "*" } });
  return true;
}

/** Null when Switchboard has never reported. Throws when the stored report can't be read. */
export async function readSwitchboardAgents(env: Env, nowMs: number): Promise<SwitchboardAgentsView | null> {
  if (!env.BACKUPS_R2) throw new Error("Switchboard monitor storage unavailable");
  const object = await env.BACKUPS_R2.get(SWITCHBOARD_AGENTS_KEY);
  if (!object) return null;
  const report = parseSwitchboardAgents(await object.text(), nowMs);
  if (!report) throw new Error("Switchboard agent report is corrupt");
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return {
    as_of: iso(report.asOfMs)!,
    stale: nowMs - report.asOfMs > STALE_MS,
    line_up: report.lineUp,
    cloud_line_up: report.cloudLineUp ?? null,
    agents: report.agents.map((a) => ({
      id: a.id, reachable: (report.lineUp && a.id !== "paperclip") || (report.cloudLineUp === true && CLOUD_LINE.has(a.id)), can_ask: a.canAsk, asked_at: iso(a.askedAtMs), answered_at: iso(a.answeredAtMs), tried_at: iso(a.triedAtMs), last_result: a.lastResult, reason: a.reason,
    })),
  };
}
