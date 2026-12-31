import type { Env } from "./types";

/**
 * An agent that has used up its plan isn't broken. This module works that out from the agent's newest finished run in
 * Paperclip, remembers it with the time its credits return, and keeps a log. While an agent is out, health.ts raises
 * no "in error" or "silent" alert for it. Anything unclear counts as "not a credits problem", so normal alerts apply.
 *
 * Paperclip's own allowance card comes first, because Paperclip routes tasks by it. The runs decide only when the card
 * can't be read or has no reading for that agent.
 *
 * The wording rules are shared with vm/services/paperclip-agent-credits.mjs in agent-estate. Change both together.
 */
export interface CreditsNotice {
  kind: "plan_limit" | "no_credit";
  /** When credits return (ms), or null when the notice doesn't say. */
  until: number | null;
}

export interface OutOfCredits {
  since: string;
  /** When its credits return, or null when the notice didn't say. */
  until: string | null;
  kind: CreditsNotice["kind"];
  /** The reset time has passed, but the agent hasn't run yet to prove it is back. */
  dueBack: boolean;
}

interface Entry { name: string; since: number; until: number | null; kind: CreditsNotice["kind"]; runId: string; failedAt: number; /** From Paperclip's card, so Paperclip is sending its tasks elsewhere. */ card?: true }
export interface CreditsLogLine { agent: string; event: "out" | "back" | "unproven"; at: string; since: string; until: string | null }
interface Store { agents: Record<string, Entry>; log: CreditsLogLine[] }

const KEY = "agent-credits:v1";
const LOG_MAX = 200;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** With no reset time given, assume at most a weekly limit. */
export const CREDITS_UNKNOWN_RESET_MS = 8 * DAY;
/** Work left waiting this long after the reset means the agent isn't back: normal alerts resume. */
export const CREDITS_WORK_GRACE_MS = 2 * HOUR;
/** Even with no work seen waiting, stay quiet no longer than this after the reset. */
export const CREDITS_IDLE_GRACE_MS = DAY;
/** A limit that lifts this quickly is ordinary rate limiting. */
const MIN_OUTAGE_MS = 10 * MINUTE;
const MAX_RESET_MS = 35 * DAY;

/** Agents quote and discuss limits in their output, so only a whole notice at the start of a line counts. */
const PREFIX = String.raw`^(?:\[[^\]\n]{1,60}\]\s*|\d{4}-\d\d-\d\dT[\d:.]+Z?\s+|(?:fatal |api )?error:\s*|■\s*){0,3}`;
const PLAN_LIMIT = new RegExp(PREFIX + String.raw`(?:you(?:['’]ve| have) (?:hit|reached) your (?:[\w-]+ ){0,3}limit\b|claude cli usage limit reached\b|(?:individual|weekly|usage|baseline model) (?:quota|limit) (?:reached|exceeded|exhausted)\b|usage_limit_reached\b|you(?:['’]ve| have)? exceeded your current quota\b)`, "i");
const NO_CREDIT = new RegExp(PREFIX + String.raw`(?:(?:your )?credit balance is too low\b|insufficient[_ ](?:credits?|quota)\b|(?:you(?:['’]re| are) )?out of (?:usage )?credits\b|(?:your )?credits? (?:exhausted|depleted)\b|no usable credits\b|you(?:['’]ve| have) (?:used all|run out of) (?:your |available |of )*credits\b|(?:http )?402:? payment required\b|(?:["']?message["']?:\s*["'])?api error \(status 402 payment required\))`, "i");

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** The instant at which clocks in `zone` show this wall time, or NaN for an unknown zone. */
function zoned(y: number, mo: number, d: number, h: number, mi: number, zone: string): number {
  const wall = Date.UTC(y, mo, d, h, mi);
  try {
    const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
    const offset = (at: number) => {
      const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, Number(x.value)]));
      return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!) - at;
    };
    return wall - offset(wall - offset(wall));
  } catch {
    return NaN;
  }
}

/** Reads "resets …" or "try again …". Clock times with no zone are Perth, where the PC agents run. */
export function parseReset(text: string, failedAt: number): number | null {
  const ok = (t: number) => (Number.isFinite(t) && t > failedAt && t - failedAt <= MAX_RESET_MS ? t : null);
  const lead = String.raw`(?:resets?|try again|retry|available again)(?:\s+(?:at|on))?\s*:?\s*`;
  const iso = new RegExp(lead + String.raw`(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d))`, "i").exec(text);
  if (iso) return ok(Date.parse(iso[1]!));
  const wait = /(?:resets?|try again|retry) (?:in|after)\s*:?\s*((?:\d+(?:\.\d+)?\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])\b[\s,]*(?:and\s+)?|\d+(?:\.\d+)?[dhms](?=\d))+)/i.exec(text);
  if (wait) {
    let ms = 0;
    for (const [, n, unit] of wait[1]!.matchAll(/(\d+(?:\.\d+)?)\s*([dhms])/gi)) ms += Number(n) * ({ d: DAY, h: HOUR, m: MINUTE, s: 1000 }[unit!.toLowerCase()] ?? 0);
    return ok(failedAt + ms);
  }
  const zone = /\(([A-Za-z]+(?:[/_+-][A-Za-z0-9]+)*)\)/.exec(text)?.[1] ?? "Australia/Perth";
  const dated = new RegExp(lead + String.raw`(${MONTHS.join("|")})[a-z]* (\d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?(?:,|,? at)? (\d{1,2})(?::(\d\d))?\s*(am|pm)`, "i").exec(text);
  const clock = dated ? null : new RegExp(lead + String.raw`(\d{1,2})(?::(\d\d))?\s*(am|pm)\b`, "i").exec(text);
  const hour = (h: string, half: string) => (Number(h) % 12) + (half.toLowerCase() === "pm" ? 12 : 0);
  if (dated) {
    const [, mon, day, year, h, mi, half] = dated;
    const month = MONTHS.indexOf(mon!.toLowerCase());
    const base = new Date(failedAt).getUTCFullYear();
    for (const y of year ? [Number(year)] : [base, base + 1]) {
      const t = ok(zoned(y, month, Number(day), hour(h!, half!), Number(mi ?? 0), zone));
      if (t !== null) return t;
    }
    return null;
  }
  if (clock) {
    const [, h, mi, half] = clock;
    for (const shift of [-1, 0, 1, 2]) {
      const d = new Date(failedAt + shift * DAY);
      const t = ok(zoned(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), hour(h!, half!), Number(mi ?? 0), zone));
      if (t !== null) return t;
    }
  }
  return null;
}

/** Paperclip's allowance card: agents it holds back ("out") or knows are fine ("available"). Others have no reading. */
export interface AllowanceCard { id: string; at: number; out: Map<string, CreditsNotice>; available: Set<string> }

/** The newest card among a task's comments. A comment is added only on a change, so an old one still holds. */
export function parseAllowanceCard(comments: Array<Record<string, unknown>>): AllowanceCard | null {
  const cards = comments
    .filter((c) => !c.authorAgentId && text(c.id) && text(c.body).startsWith("## Agent allowance update") && Number.isFinite(Date.parse(text(c.createdAt))))
    .sort((a, b) => Date.parse(text(b.createdAt)) - Date.parse(text(a.createdAt)));
  if (!cards.length) return null;
  const card: AllowanceCard = { id: text(cards[0]!.id), at: Date.parse(text(cards[0]!.createdAt)), out: new Map(), available: new Set() };
  for (const line of text(cards[0]!.body).split(/\r?\n/)) {
    const m = /^- (\S+) - (Out of credits|Plan limit reached|Low allowance|Available)(?: - expected reset (\d{1,2}) ([A-Z][a-z]{2})[a-z]*,? (\d\d):(\d\d) AWST)?\s*$/.exec(line);
    if (!m) continue;
    const [, name, state, day, month, h, mi] = m;
    if (state === "Available" || state === "Low allowance") {
      card.available.add(keyOf(name!));
      continue;
    }
    const mo = MONTHS.indexOf((month ?? "").toLowerCase());
    const year = new Date(card.at).getUTCFullYear();
    // The card gives no year: take the one near when it was written. An older date counts as no date.
    const until = mo < 0 ? undefined : [year, year + 1].map((y) => zoned(y, mo, Number(day), Number(h), Number(mi), "Australia/Perth")).find((t) => t > card.at - DAY && t - card.at <= MAX_RESET_MS);
    card.out.set(keyOf(name!), { kind: state === "Out of credits" ? "no_credit" : "plan_limit", until: until ?? null });
  }
  return card;
}

const text = (v: unknown) => (typeof v === "string" ? v : "");

/** The credits notice in a failed run's full record, or null when it failed for any other or unclear reason. */
export function creditsNotice(run: Record<string, unknown>, failedAt: number): CreditsNotice | null {
  if (run.status !== "failed") return null;
  const result = run.resultJson && typeof run.resultJson === "object" ? (run.resultJson as Record<string, unknown>) : {};
  const outputs = [run.error, run.errorMessage, result.errorMessage, run.stderrExcerpt ?? result.stderr, run.stdoutExcerpt ?? result.stdout];
  // The notice is what stopped the run, so it is near the end of an output.
  const lines = outputs.flatMap((o) => text(o).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-12)).filter((l) => l.length <= 500);
  const line = lines.find((l) => PLAN_LIMIT.test(l) || NO_CREDIT.test(l));
  const typed = run.errorCode === "provider_quota";
  if (!line && !typed) return null;
  const until = (line ? parseReset(line, failedAt) : null)
    ?? (typed ? parseReset(`resets at ${text(result.retryNotBefore) || text(run.retryNotBefore)}`, failedAt) : null);
  if (until !== null && until - failedAt < MIN_OUTAGE_MS) return null;
  return { kind: line && !PLAN_LIMIT.test(line) ? "no_credit" : "plan_limit", until };
}

/** Newest finished run. Cancelled and unfinished runs say nothing about credits. */
export function newestFinishedRun(runs: Array<Record<string, unknown>>): { id: string; status: string; at: number } | null {
  let best: { id: string; status: string; at: number } | null = null;
  for (const r of runs) {
    const at = Date.parse(text(r.finishedAt));
    const status = text(r.status);
    if (!Number.isFinite(at) || !text(r.id) || !["failed", "succeeded", "completed", "timed_out"].includes(status)) continue;
    if (!best || at > best.at) best = { id: text(r.id), status, at };
  }
  return best;
}

/** What Paperclip can be asked about runs; null means it couldn't be read. */
export interface RunReader {
  list(agentId: string): Promise<Array<Record<string, unknown>> | null>;
  get(runId: string): Promise<Record<string, unknown> | null>;
  /** Newest comments on Paperclip's allowance task. */
  allowance?(): Promise<Array<Record<string, unknown>> | null>;
  /** When the agent last did anything in Paperclip, such as a comment. Null when that is unknown. */
  activeAt?(agentId: string): Promise<string | null>;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const keyOf = (name: string) => name.toLowerCase().replace(/[-_ ]/g, "");

export class AgentCredits {
  private changed = false;
  private card: AllowanceCard | null = null;
  private readonly env: Env;
  private readonly store: Store;
  private readonly readable: boolean;
  private constructor(env: Env, store: Store, readable: boolean) {
    this.env = env;
    this.store = store;
    this.readable = readable;
  }

  static async load(env: Env): Promise<AgentCredits> {
    try {
      if (!env.OAUTH_KV) return new AgentCredits(env, { agents: {}, log: [] }, false);
      const v = JSON.parse((await env.OAUTH_KV.get(KEY)) || "null") as Partial<Store> | null;
      return new AgentCredits(env, { agents: { ...(v?.agents ?? {}) }, log: Array.isArray(v?.log) ? [...v.log] : [] }, true);
    } catch {
      return new AgentCredits(env, { agents: {}, log: [] }, false);
    }
  }

  private entry(name: string): Entry | null {
    const k = keyOf(name);
    return Object.prototype.hasOwnProperty.call(this.store.agents, k) ? this.store.agents[k]! : null;
  }

  tracked(name: string): boolean {
    return this.entry(name) !== null;
  }

  /** `workSince` is the oldest work still waiting, null for none, "unknown" when the task list can't be trusted. */
  state(name: string, workSince: number | null | "unknown", nowMs: number): OutOfCredits | null {
    const e = this.entry(name);
    if (!e) return null;
    const reset = e.until ?? e.failedAt + CREDITS_UNKNOWN_RESET_MS;
    if (nowMs >= reset) {
      if (e.until === null || nowMs >= reset + CREDITS_IDLE_GRACE_MS) return null;
      if (workSince === "unknown" ? nowMs >= reset + CREDITS_WORK_GRACE_MS
        : workSince !== null && nowMs >= Math.max(reset, workSince) + CREDITS_WORK_GRACE_MS) return null;
    }
    return { since: iso(e.since)!, until: iso(e.until), kind: e.kind, dueBack: nowMs >= reset };
  }

  /** Reads Paperclip's allowance card once per check. Without it, the agents' own runs decide. */
  async readCard(runs: RunReader): Promise<void> {
    const comments = await runs.allowance?.().catch(() => null);
    this.card = comments ? parseAllowanceCard(comments) : null;
  }

  /** True when the card holds this agent back, or when there is no card and a quiet parked agent needs a look. */
  needsLook(name: string, parked: boolean): boolean {
    return this.tracked(name) || (this.card ? this.card.out.has(keyOf(name)) : parked);
  }

  /** Re-reads the agent's newest finished run. When Paperclip can't be read, what is already known stands. */
  async refresh(name: string, agentId: string, runs: RunReader, nowMs: number): Promise<void> {
    if (!this.readable) return;
    const key = keyOf(name);
    const held = this.card?.out.get(key);
    if (held) return this.record(name, held, { id: `card:${this.card!.id}`, at: this.card!.at, failed: true, card: true });
    const known = this.entry(name);
    if (this.card && known && (known.card || (this.card.available.has(key) && known.failedAt <= this.card.at))) {
      this.record(name, null, { id: `card:${this.card.id}`, at: this.card.at, failed: !this.card.available.has(key) });
    }
    const list = await runs.list(agentId).catch(() => null);
    const newest = list && newestFinishedRun(list);
    const prior = this.entry(name);
    if (!newest || newest.id === prior?.runId) return;
    // The card that marked this agent already took this run into account; it is only unreadable just now.
    if (prior?.card && newest.at <= prior.failedAt) return;
    // Paperclip already knew about this run when it said the agent is fine.
    if (this.card?.available.has(key) && newest.at <= this.card.at) return;
    let notice: CreditsNotice | null = null;
    if (newest.status === "failed") {
      const full = await runs.get(newest.id).catch(() => null);
      if (!full) return;
      notice = creditsNotice(full, newest.at);
    }
    this.record(name, notice, { id: newest.id, at: newest.at, failed: newest.status === "failed" || newest.status === "timed_out" });
  }

  /** Stores what one piece of evidence (a run or the card) says, and logs real changes. */
  private record(name: string, notice: CreditsNotice | null, from: { id: string; at: number; failed: boolean; card?: true }): void {
    const prior = this.entry(name);
    if (prior?.runId === from.id) return;
    const line = { agent: name, since: iso(prior?.since ?? from.at)!, until: iso(notice?.until ?? prior?.until ?? null) };
    if (notice) {
      this.store.agents[keyOf(name)] = { name, since: prior?.since ?? from.at, until: notice.until, kind: notice.kind, runId: from.id, failedAt: from.at, ...(from.card ? { card: true } : {}) };
      this.changed = true;
      // "Resets in 3 hours" shifts a little with every failed try; only a real change is a new log line.
      const moved = prior && (prior.until === null) !== (notice.until === null) || Math.abs((prior?.until ?? 0) - (notice.until ?? 0)) > HOUR;
      if (!prior || moved) this.log({ ...line, event: "out", at: iso(from.at)!, until: iso(notice.until) });
    } else if (prior) {
      delete this.store.agents[keyOf(name)];
      // A run that failed another way shows the agent isn't stopped by credits, not that it works.
      this.log({ ...line, event: from.failed ? "unproven" : "back", at: iso(from.at)! });
    }
  }

  private log(line: CreditsLogLine): void {
    this.store.log = [...this.store.log, line].slice(-LOG_MAX);
    this.changed = true;
  }

  /** Agents out of credits now, by plain key, for display. `workSince` is as for state(), so the page and alerts agree. */
  current(nowMs: number, workSince: (name: string, lastRunMs: number) => number | null | "unknown"): Array<OutOfCredits & { agent: string; covered_by?: string }> {
    return Object.entries(this.store.agents).flatMap(([agent, e]) => {
      const s = this.state(e.name, workSince(e.name, e.failedAt), nowMs);
      return s ? [{ agent, ...s, ...(e.card ? { covered_by: "other agents" } : {}) }] : [];
    });
  }

  recentLog(n = 20): CreditsLogLine[] {
    return this.store.log.slice(-n).reverse();
  }

  async save(): Promise<void> {
    if (!this.readable || !this.changed) return;
    await this.env.OAUTH_KV!.put(KEY, JSON.stringify(this.store));
    this.changed = false;
  }
}
