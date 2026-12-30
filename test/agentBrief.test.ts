import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.ts";
import { buildAgentBrief, BRIEF_MAX_ITEMS, getAgentBrief } from "../src/agentBrief.ts";
import { buildHubSummary, recordCheckin, validateCheckin } from "../src/hub.ts";
import { PAPERCLIP_CACHE_KEY } from "../src/paperclipIssueCache.ts";
import type { Env } from "../src/types.ts";

function memoryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const prep = (sql: string) => {
    let params: unknown[] = [];
    const o = {
      bind(...a: unknown[]) { params = a; return o; },
      async run() { const r = db.prepare(sql).run(...(params as [])); return { success: true, meta: { changes: Number(r.changes) } }; },
      async all<T>() { return { success: true, results: db.prepare(sql).all(...(params as [])) as T[], meta: {} }; },
      async first<T>() { return ((db.prepare(sql).get(...(params as [])) as T | undefined) ?? null); },
      async raw() { return []; },
    };
    return o;
  };
  return {
    prepare: prep,
    async batch(stmts: Array<{ run(): Promise<unknown> }>) { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
    async exec(sql: string) { db.exec(sql); return { count: 1, duration: 1 }; },
  } as unknown as D1Database;
}

function memoryKV(): KVNamespace {
  const m = new Map<string, string>();
  return {
    async get(k: string) { return m.get(k) ?? null; },
    async put(k: string, v: string) { m.set(k, v); },
    async delete(k: string) { m.delete(k); },
    async list() { return { keys: [], list_complete: true }; },
  } as unknown as KVNamespace;
}

const NOW = Date.parse("2026-12-19T10:00:00Z");
const stateStub = { getSummary: async () => ({ monitors: [], inboxQueued: 0 }), listBackupSnapshots: async () => [] };
const makeEnv = (): Env =>
  ({
    OPS_DB: memoryD1(),
    OAUTH_KV: memoryKV(),
    EDGE_HUB_TOKEN: "test-edge-hub-token",
    HUB_STATE: { idFromName: () => "p", get: () => stateStub },
  }) as unknown as Env;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const health = { ok: false, problems: Array.from({ length: 15 }, (_, i) => `problem number ${i}`) };

describe("agent brief", () => {
  it("lists stale/failing agents, only counts ok ones, and caps lists with a more count", async () => {
    const e = makeEnv();
    for (let i = 0; i < 40; i++) await recordCheckin(e, validateCheckin({ agent: `ok-agent-${i}`, interval_min: 60 }), NOW - 60_000);
    for (let i = 0; i < 14; i++) await recordCheckin(e, validateCheckin({ agent: `old-agent-${i}`, interval_min: 10 }), NOW - 3 * 3600_000);
    await recordCheckin(e, validateCheckin({ agent: "broken-agent", status: "fail", interval_min: 60 }), NOW - 60_000);
    const brief = buildAgentBrief(await buildHubSummary(e, NOW), health);
    const json = JSON.stringify(brief);
    assert.ok(json.length < 6144, `brief is ${json.length} bytes`);
    console.log(`brief payload bytes: ${json.length}`);
    assert.equal(brief.generated_at, new Date(NOW).toISOString());
    assert.equal(typeof brief.ok, "boolean");
    assert.equal(brief.ok, false);
    assert.ok(brief.agents.ok >= 40);
    assert.equal(brief.agents.fail, 1);
    assert.ok(brief.agents.stale >= 14);
    assert.equal(brief.agents.list.length, BRIEF_MAX_ITEMS);
    assert.ok(brief.agents.more >= 5);
    assert.ok(brief.agents.list.every((a) => a.observed === "stale" || a.observed === "fail"));
    assert.ok(!json.includes("ok-agent-"), "ok agents must only be counted");
    assert.deepEqual(Object.keys(brief.agents.list[0]).sort(), ["age_min", "id", "lane", "observed"]);
    assert.equal(brief.problems.length, BRIEF_MAX_ITEMS);
    assert.equal(brief.problems_more, 5);
    assert.ok(brief.needs_you.items.length <= BRIEF_MAX_ITEMS);
    assert.ok(brief.needs_you.items.every((n) => !("detail" in n)));
    assert.equal(typeof brief.estop.stopped, "boolean");
    assert.ok("drift" in brief.rules && "aligned" in brief.rules);
  });

  it("a job that wrote RESULT: FAIL never counts as ok, whatever status it sent", async () => {
    const e = makeEnv();
    await recordCheckin(e, validateCheckin({ agent: "b2-gate", kind: "timer", interval_min: 1440, note: "RESULT: FAIL (2 failing, 2 accepted)" }), NOW - 60_000);
    await recordCheckin(e, validateCheckin({ agent: "sync-job", kind: "timer", interval_min: 1440, note: "weekly sync ok, 0 failing" }), NOW - 60_000);
    const summary = await buildHubSummary(e, NOW);
    assert.deepEqual(summary.tiles.agents.items.filter((a) => a.kind === "timer").map((a) => [a.agent, a.observed]), [["b2-gate", "fail"], ["sync-job", "ok"]]);
    assert.ok(summary.needs_you.items.some((i) => i.id === "agent-b2-gate" && i.sev === "bad"));
  });

  it("never includes Paperclip issue titles", async () => {
    const e = makeEnv();
    const summary = await buildHubSummary(e, NOW);
    const fake = {
      ...summary,
      needs_you: { items: [{ id: "task-x", kind: "waiting_you", sev: "need", title: "SECRET-ISSUE-TITLE", detail: "SECRET-ISSUE-TITLE-DETAIL", since: null }], total: 1, hidden: 0 },
      needs_you_all: [{ id: "task-x", kind: "waiting_you", sev: "need", title: "SECRET-ISSUE-TITLE", detail: "SECRET-ISSUE-TITLE-DETAIL", since: null }],
      tiles: { ...summary.tiles, paperclip: { ...summary.tiles.paperclip, total: 3, by_status: { in_review: 2, done: 1 } } },
    } as unknown as Awaited<ReturnType<typeof buildHubSummary>>;
    const json = JSON.stringify(buildAgentBrief(fake, health));
    assert.ok(!json.includes("SECRET-ISSUE-TITLE"));
    assert.ok(json.includes("Task waiting on you"));
    assert.ok(json.includes('"by_status":{"in_review":2,"done":1}'));
  });

  it("collapses identical waiting-on-you alerts into one row with a count", async () => {
    const summary = await buildHubSummary(makeEnv(), NOW);
    const waiting = Array.from({ length: 12 }, (_, i) => ({ id: `task-${i}`, kind: "waiting_you", sev: "need", title: `Paperclip task JOSA-${i} is waiting on you`, detail: "", since: null }));
    const fake = {
      ...summary,
      needs_you: { items: waiting, total: 12, hidden: 0 },
      needs_you_all: waiting,
    } as unknown as Awaited<ReturnType<typeof buildHubSummary>>;
    const brief = buildAgentBrief(fake, health);
    assert.equal(brief.needs_you.items.length, 1);
    assert.equal(brief.needs_you.items[0]?.count, 12);
    assert.equal(brief.needs_you.items[0]?.title, "12 tasks waiting on you");
  });

  it("counts every waiting task through the production brief path after the hub display cap", async () => {
    const e = makeEnv();
    await e.OAUTH_KV!.put(PAPERCLIP_CACHE_KEY, JSON.stringify({
      built_at: NOW,
      count: 30,
      withheld: 0,
      issues: Array.from({ length: 30 }, (_, i) => ({
        id: `i${i}`, identifier: `JOSA-${i}`, title: `SECRET-TITLE-${i}`, snippet: "", text: "", status: "todo", owner_waiting: true, updatedAt: new Date(NOW).toISOString(),
      })),
    }));
    const summary = await buildHubSummary(e, NOW);
    assert.equal(summary.needs_you.total, 30 + summary.needs_you.items.filter((row) => row.kind !== "waiting_you").length);
    assert.ok(summary.needs_you.hidden > 0);
    assert.ok(summary.needs_you.items.filter((row) => row.kind === "waiting_you").length < 30);
    const brief = await getAgentBrief(e, NOW);
    const waiting = brief.needs_you.items.find((row) => row.kind === "waiting_you");
    assert.equal(waiting?.count, 30);
    assert.equal(waiting?.title, "30 tasks waiting on you");
    assert.equal(brief.needs_you.total, summary.needs_you.total);
    assert.ok(!JSON.stringify(brief).includes("SECRET-TITLE"));
  });

  it("keeps JOSA ids and links, and collapses a waiting-on-you burst into one item", async () => {
    const summary = await buildHubSummary(makeEnv(), NOW);
    const items = [
      { id: "task-josa-11", kind: "waiting_you", sev: "need", title: "SECRET-ISSUE-TITLE", detail: "SECRET", since: "2026-12-19T01:00:00Z" },
      { id: "task-josa-12", kind: "waiting_you", sev: "need", title: "SECRET-ISSUE-TITLE", detail: "SECRET", since: "2026-12-19T01:00:01Z" },
    ];
    const fake = {
      ...summary,
      needs_you: {
        items,
        total: 2,
        hidden: 0,
      },
      needs_you_all: items,
    } as unknown as Awaited<ReturnType<typeof buildHubSummary>>;
    const brief = buildAgentBrief(fake, health);
    assert.equal(brief.needs_you.items.length, 1);
    const grouped = brief.needs_you.items[0] as { title: string; count: number; ids: string[]; links: string[] };
    assert.equal(grouped.title, "2 tasks waiting on you");
    assert.equal(grouped.count, 2);
    assert.deepEqual(grouped.ids, ["JOSA-11", "JOSA-12"]);
    assert.ok(grouped.links[0]?.includes("/JOSA/issues/JOSA-11"));
    assert.ok(!JSON.stringify(brief).includes("SECRET-ISSUE-TITLE"));
  });

  it("does not let a waiting-task group jump ahead of a bad fault", async () => {
    const summary = await buildHubSummary(makeEnv(), NOW);
    const items = [
      { id: "agent-down", kind: "fault", sev: "bad", title: "Agent down", detail: "", since: null },
      { id: "task-josa-11", kind: "waiting_you", sev: "need", title: "Paperclip task JOSA-11 is waiting on you", detail: "", since: null },
      { id: "task-josa-12", kind: "waiting_you", sev: "need", title: "Paperclip task JOSA-12 is waiting on you", detail: "", since: null },
    ];
    const fake = {
      ...summary,
      needs_you: {
        items,
        total: 3,
        hidden: 0,
      },
      needs_you_all: items,
    } as unknown as Awaited<ReturnType<typeof buildHubSummary>>;
    const brief = buildAgentBrief(fake, health);
    assert.equal(brief.needs_you.items[0]?.id, "agent-down");
    assert.equal((brief.needs_you.items[1] as { id: string }).id, "waiting-you-group");
  });

  it("does not call an unknown waiting list a task waiting on you", async () => {
    const summary = await buildHubSummary(makeEnv(), NOW);
    const unknown = [{ id: "waiting-unknown", kind: "waiting_you", sev: "warn", title: "Tasks waiting on you: unknown", detail: "", since: null }];
    const fake = { ...summary, needs_you: { items: unknown, total: 1, hidden: 0 }, needs_you_all: unknown } as unknown as Awaited<ReturnType<typeof buildHubSummary>>;
    assert.equal(buildAgentBrief(fake, health).needs_you.items[0]?.title, "Tasks waiting on you: unknown");
  });

  it("GET /api/brief needs the same auth as /api/status", async () => {
    const e = makeEnv();
    for (const p of ["/api/status", "/api/brief"]) {
      const r = await worker.fetch(new Request(`https://edge.joshsimpson.me${p}`), e, ctx);
      assert.ok(r.status === 401 || r.status === 403, `${p} unauth -> ${r.status}`);
    }
    const ok = await worker.fetch(new Request("https://edge.joshsimpson.me/api/brief", { headers: { authorization: "Bearer test-edge-hub-token" } }), e, ctx);
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as Record<string, unknown>;
    for (const k of ["generated_at", "ok", "problems", "agents", "needs_you", "paperclip", "backups", "estop", "rules"]) assert.ok(k in body, k);
  });

  it("is 404 on the hub host", async () => {
    const r = await worker.fetch(new Request("https://hub.joshsimpson.me/api/brief", { headers: { authorization: "Bearer test-edge-hub-token" } }), makeEnv(), ctx);
    assert.equal(r.status, 404);
  });
});
