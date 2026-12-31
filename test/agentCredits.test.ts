import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentCredits, creditsNotice, parseAllowanceCard, parseReset, type RunReader } from "../src/agentCredits.ts";
import { answerOf } from "../src/agentAnswers.ts";
import { collectHealth, evaluateHealthAlerts, renderHealthHtml } from "../src/health.ts";
import type { Env } from "../src/types.ts";

const H = 3_600_000;
const FAILED_AT = Date.parse("2026-12-20T05:55:26Z");
const WEEKLY = "You've hit your weekly limit · resets Dec 24, 8am (Australia/Perth) · out of usage credits";
const RESET = Date.parse("2026-12-24T00:00:00Z");
const failed = (x: Record<string, unknown>) => ({ id: "r1", status: "failed", error: "Process exited with code 1", errorCode: "adapter_failed", ...x });

describe("telling out of credits from broken", () => {
  it("recognises the real notices", () => {
    // Word for word from a failed claude-cli run.
    assert.deepEqual(creditsNotice(failed({ stdoutExcerpt: `${WEEKLY}\n\n`, stderrExcerpt: "[remote-run] status: failed\n" }), FAILED_AT), { kind: "plan_limit", until: RESET });
    for (const [line, kind] of [
      ["ERROR: You've hit your usage limit. Upgrade to Pro or try again in 3 days 4 hours 2 minutes.", "plan_limit"],
      ["[codex] error: insufficient_quota", "no_credit"],
      ["Credit balance is too low", "no_credit"],
      ["Error: You have run out of credits", "no_credit"],
      // Grok's own words, as they reach the run record on 31 Dec 2026.
      ['Error: Internal error: {\n  "message": "API error (status 402 Payment Required): Grok Build usage balance exhausted",\n  "http_status": 402\n}', "no_credit"],
      ["Individual quota reached. Resets in 4h32m10s.", "plan_limit"],
    ] as const) assert.equal(creditsNotice(failed({ stderrExcerpt: `working\n${line}\n` }), FAILED_AT)?.kind, kind, line);
    const typed = failed({ errorCode: "provider_quota", error: "Claude CLI usage limit reached; resets at 2026-12-24T00:00:00.000Z" });
    assert.equal(creditsNotice(typed, FAILED_AT)?.until, RESET);
  });

  it("leaves every other failure as a fault", () => {
    for (const x of [
      { stderrExcerpt: "[remote-run] queue_unclaimed", exitCode: 75 },
      { stderrExcerpt: "HTTP 429 Too Many Requests" },
      { stderrExcerpt: "Error: rate limit exceeded" },
      { stderrExcerpt: "Error: You exceeded your current quota, please retry in 38s." },
      { stdoutExcerpt: "The user asked what happens when you've hit your weekly limit." },
      { stderrExcerpt: "ESTOP active" },
      {},
    ]) assert.equal(creditsNotice(failed(x), FAILED_AT), null, JSON.stringify(x));
    assert.equal(creditsNotice({ ...failed({ stdoutExcerpt: WEEKLY }), status: "succeeded" }, FAILED_AT), null);
  });

  it("reads reset times, and gives none for nonsense", () => {
    const at = (s: string) => { const t = parseReset(s, FAILED_AT); return t === null ? null : new Date(t).toISOString(); };
    assert.equal(at("resets 3pm (Australia/Perth)"), "2026-12-20T07:00:00.000Z");
    assert.equal(at("resets 1pm (Australia/Perth)"), "2026-12-21T05:00:00.000Z");
    assert.equal(at("try again at Dec 27th, 2026 7:42 AM"), "2026-12-26T23:42:00.000Z");
    assert.equal(at("resets Jan 2, 9:30am (America/New_York)"), "2027-01-02T14:30:00.000Z");
    assert.equal(at("try again in 1 day and 2 hours"), "2026-12-21T07:55:26.000Z");
    assert.equal(at("Resets in 4h32m10s"), "2026-12-20T10:27:36.000Z");
    assert.equal(at("resets 3pm (Mars/Olympus)"), null);
    assert.equal(at("resets at 2020-01-01T00:00:00Z"), null);
    assert.equal(at("no time here"), null);
  });
});

function kv() {
  const m = new Map<string, string>();
  const f = { m, writes: 0, broken: false };
  return Object.assign(f, {
    get: async (k: string) => { if (f.broken) throw new Error("kv"); return m.get(k) ?? null; },
    put: async (k: string, v: string) => { f.writes++; m.set(k, v); },
    delete: async (k: string) => { m.delete(k); },
  });
}
type Run = Record<string, unknown>;
const reader = (runs: Run[] | null): RunReader => ({
  list: async () => runs?.map(({ stdoutExcerpt: _, ...r }) => r) ?? null,
  get: async (id) => runs?.find((r) => r.id === id) ?? null,
});
const out = (id: string, at: number, text = WEEKLY): Run => failed({ id, finishedAt: new Date(at).toISOString(), stdoutExcerpt: text });

describe("remembering and logging it", () => {
  it("opens, survives restarts, stays put while unreadable, and closes on the next good run", async () => {
    const store = kv();
    const env = { OAUTH_KV: store } as unknown as Env;
    const step = async (runs: Run[] | null) => { const c = await AgentCredits.load(env); await c.refresh("claude-cli", "a", reader(runs), FAILED_AT); await c.save(); return AgentCredits.load(env); };
    let c = await step([out("r1", FAILED_AT)]);
    assert.deepEqual(c.state("Claude CLI", null, FAILED_AT + H), { since: "2026-12-20T05:55:26.000Z", until: "2026-12-24T00:00:00.000Z", kind: "plan_limit", dueBack: false });
    const writes = store.writes;
    await step([out("r1", FAILED_AT)]);
    await step(null);
    // Queued, retrying and cancelled runs prove nothing.
    c = await step([{ id: "r9", status: "cancelled", finishedAt: new Date(FAILED_AT + H).toISOString() }, { id: "r8", status: "scheduled_retry" }, out("r1", FAILED_AT)]);
    assert.equal(store.writes, writes);
    assert.ok(c.tracked("claude-cli"));
    // A second refusal is the same outage, not a second log line.
    c = await step([out("r2", FAILED_AT + H), out("r1", FAILED_AT)]);
    assert.equal(c.recentLog().length, 1);
    c = await step([{ id: "r3", status: "succeeded", finishedAt: new Date(RESET + H).toISOString() }]);
    assert.equal(c.state("claude-cli", null, RESET + H), null);
    assert.deepEqual(c.recentLog().map((l) => [l.agent, l.event, l.since]), [["claude-cli", "back", "2026-12-20T05:55:26.000Z"], ["claude-cli", "out", "2026-12-20T05:55:26.000Z"]]);
  });

  it("goes back to normal alerts after the reset", async () => {
    const env = { OAUTH_KV: kv() } as unknown as Env;
    const c = await AgentCredits.load(env);
    await c.refresh("claude-cli", "a", reader([out("r1", FAILED_AT)]), FAILED_AT);
    assert.equal(c.state("claude-cli", null, RESET + H)?.dueBack, true);
    assert.ok(c.state("claude-cli", RESET - H, RESET + H));
    assert.equal(c.state("claude-cli", RESET - H, RESET + 2 * H), null);
    assert.equal(c.state("claude-cli", "unknown", RESET + 2 * H), null);
    // The hub page follows the same rule, and asks about the agent by its real name.
    const asked: string[] = [];
    assert.equal(c.current(RESET + 3 * H, (name) => { asked.push(name); return RESET - H; }).length, 0);
    assert.deepEqual(asked, ["claude-cli"]);
    assert.deepEqual(c.current(RESET + 3 * H, () => null).map((x) => [x.agent, x.dueBack]), [["claudecli", true]]);
    assert.ok(c.state("claude-cli", null, RESET + 23 * H));
    assert.equal(c.state("claude-cli", null, RESET + 24 * H), null);
    await c.refresh("codex", "b", reader([out("x1", FAILED_AT, "insufficient_quota")]), FAILED_AT);
    assert.ok(c.state("codex", FAILED_AT, FAILED_AT + 7 * 24 * H));
    assert.equal(c.state("codex", null, FAILED_AT + 8 * 24 * H), null);
  });

  it("never wipes the log when storage can't be read", async () => {
    const store = kv();
    const env = { OAUTH_KV: store } as unknown as Env;
    store.broken = true;
    const c = await AgentCredits.load(env);
    await c.refresh("claude-cli", "a", reader([out("r1", FAILED_AT)]), FAILED_AT);
    await c.save();
    assert.equal(c.tracked("claude-cli"), false);
    assert.equal(store.writes, 0);
  });
});

describe("health check", () => {
  function setup(runs: Run[], runsStatus = 200, card?: { body: string; at: number; authorAgentId?: string }) {
    const events: Array<{ op: string; sourceKey: string }> = [];
    const calls: string[] = [];
    const agents = [{ id: "a1", name: "claude-cli", status: "error", lastHeartbeatAt: new Date(FAILED_AT).toISOString() }];
    const hub = { getSummary: async () => ({ monitors: [], inboxQueued: 0 }), countStalledInbox: async () => 0,
      recordAlertEvent: async (e: { op: string; sourceKey: string }) => { events.push(e); return { inserted: true }; } };
    const env = {
      OAUTH_KV: kv(), ALERTS_TO_PAPERCLIP: "health-only", PAPERCLIP_ALERTS_API_KEY: "alerts", PAPERCLIP_COMPANY_ID: "co", PAPERCLIP_API_KEY: "test", PAPERCLIP_PUBLIC_URL: "https://pc.example",
      HUB_STATE: { idFromName: () => "x", get: () => hub },
      PAPERCLIP_SERVICE: { fetch: async (u: string) => {
        const path = new URL(u).pathname; calls.push(path);
        if (path.endsWith("/agents")) return Response.json(agents);
        if (path.endsWith("/comments")) return card ? Response.json([{ id: `c${card.at}`, createdAt: new Date(card.at).toISOString(), ...card }]) : new Response("no", { status: 404 });
        if (runsStatus !== 200) return new Response("no", { status: runsStatus });
        if (path.endsWith("/heartbeat-runs")) return Response.json(await reader(runs).list(""));
        return Response.json(await reader(runs).get(path.split("/").pop()!));
      } },
    } as unknown as Env;
    const agentEvents = () => events.filter((e) => /health:(agent|silent):/.test(e.sourceKey)).map((e) => `${e.op} ${e.sourceKey}`);
    const check = async (nowMs: number, persist = true) => { const r = await collectHealth(env, { nowMs, persist }); if (persist) await evaluateHealthAlerts(env, r, nowMs); return r; };
    return { check, agentEvents, calls, agents };
  }

  it("raises nothing while an agent is out, then alerts if it doesn't return", async () => {
    const f = setup([out("r1", FAILED_AT)]);
    for (const h of [0, 1, 30, 80]) {
      const r = await f.check(FAILED_AT + h * H);
      assert.deepEqual(r.agents.outOfCredits, ["claude-cli"]);
      assert.equal(r.agents.inError, 0);
      assert.ok(!r.problems.some((p) => p.includes("claude-cli")), r.problems.join());
      assert.equal(answerOf(r.agents.items[0]!), "unproven");
    }
    assert.deepEqual(f.agentEvents(), []);
    const before = f.calls.length;
    const seen = await f.check(FAILED_AT + 81 * H, false);
    assert.equal(seen.agents.creditsLog.length, 1);
    assert.equal(f.calls.length, before + 1, "a read-only view asks Paperclip only for the agent list");
    assert.match(await renderHealthHtml(seen).text(), /out of credits, back 2026-12-24T00:00/);
    await f.check(RESET + 25 * H);
    await f.check(RESET + 26 * H);
    assert.ok(f.agentEvents().includes("open cloud-health:health:agent:claude-cli"), f.agentEvents().join());
  });

  const cardOf = (state: string, at = FAILED_AT) => ({ at, body: `## Agent allowance update\n\n- codex - No verified reading\n- claude-cli - ${state}` });

  it("follows Paperclip's allowance card, whatever the run itself said", async () => {
    const card = cardOf("Out of credits - expected reset 24 Dec, 08:00 AWST");
    const f = setup([out("r1", FAILED_AT, "TypeError: boom")], 200, card);
    const r = await f.check(FAILED_AT + H);
    assert.deepEqual([r.agents.outOfCredits, r.agents.inError], [["claude-cli"], 0]);
    assert.equal(r.agents.items[0]!.outOfCredits?.until, new Date(RESET).toISOString());
    // An idle parked agent is marked too, and a fresh card clears it.
    f.agents[0]!.status = "idle";
    assert.deepEqual((await f.check(FAILED_AT + 2 * H)).agents.outOfCredits, ["claude-cli"]);
    Object.assign(card, cardOf("Available", FAILED_AT + 3 * H));
    assert.deepEqual((await f.check(FAILED_AT + 3 * H)).agents.outOfCredits, []);
  });

  it("keeps a real fault red when the card says the agent is fine or has no reading, or an agent wrote it", async () => {
    for (const card of [cardOf("Available"), cardOf("No verified reading"), cardOf("Unavailable"), { ...cardOf("Out of credits"), authorAgentId: "a9" }]) {
      const r = await setup([out("r1", FAILED_AT, "TypeError: boom")], 200, card).check(FAILED_AT + H);
      assert.deepEqual([r.agents.outOfCredits, r.agents.inError], [[], 1], card.body);
    }
  });

  it("ignores an older limit once the card says available, but not a newer one", async () => {
    const run = [out("r1", FAILED_AT)];
    assert.deepEqual((await setup(run, 200, cardOf("Available", FAILED_AT + H)).check(FAILED_AT + 2 * H)).agents.outOfCredits, []);
    assert.deepEqual((await setup(run, 200, cardOf("Available", FAILED_AT - H)).check(FAILED_AT + 2 * H)).agents.outOfCredits, ["claude-cli"]);
  });

  it("says where the tasks go only when Paperclip is moving them, and reads a new year's date", async () => {
    const at = Date.parse("2026-12-31T11:22:42Z");
    const comments = [{ id: "c1", createdAt: new Date(at).toISOString(), body: "## Agent allowance update\n\n- antigravity - Plan limit reached - expected reset 4 Jan, 08:00 AWST\n- grokbot - Out of credits" }];
    const card = parseAllowanceCard(comments)!;
    assert.equal(card.out.get("antigravity")!.until, Date.parse("2027-01-04T00:00:00Z"));
    assert.equal(card.out.get("grokbot")!.until, null);
    const past = parseAllowanceCard([{ ...comments[0]!, body: comments[0]!.body.replace("4 Jan", "29 Dec") }])!;
    assert.equal(past.out.get("antigravity")!.until, null, "an expired date never rolls into next year");
    const c = await AgentCredits.load({ OAUTH_KV: kv() } as unknown as Env);
    const runs = { ...reader([out("r1", at - H)]), allowance: async () => comments };
    await c.readCard(runs);
    assert.ok(c.needsLook("grok-bot", true) && !c.needsLook("codex", false));
    await c.refresh("grokbot", "g", runs, at);
    await c.refresh("codex", "x", runs, at);
    assert.deepEqual(c.current(at + H, () => null).map((x) => [x.agent, x.covered_by]), [["grokbot", "other agents"], ["codex", undefined]]);
    // A moment when the card can't be read changes nothing.
    await c.readCard(reader(null));
    await c.refresh("grokbot", "g", reader([out("r2", at - H, "TypeError: boom")]), at);
    assert.equal(c.tracked("grokbot"), true);
  });

  it("still alerts for a real fault, and when Paperclip won't show the runs", async () => {
    for (const f of [setup([out("r1", FAILED_AT, "TypeError: boom")]), setup([out("r1", FAILED_AT)], 403)]) {
      await f.check(FAILED_AT);
      const r = await f.check(FAILED_AT + H);
      assert.equal(r.agents.inError, 1);
      assert.equal(f.agentEvents().filter((e) => e.startsWith("open")).length > 0, true);
    }
  });
});
