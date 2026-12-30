import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { flushPaperclipInbox, flushPcMailCommandQueue } from "../src/monitor.ts";
import { setGlobalEstop } from "../src/estop.ts";
import { buildHubSummary } from "../src/hub.ts";
import { collectHealth, renderHealthHtml } from "../src/health.ts";
import { EdgeHubState } from "../src/state.ts";
import type { Env } from "../src/types.ts";

function createMemoryKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      store.set(key, String(value));
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(opts?: { prefix?: string; limit?: number }) {
      const prefix = opts?.prefix || "";
      const keys = Array.from(store.keys())
        .filter((k) => k.startsWith(prefix))
        .slice(0, opts?.limit ?? 1000)
        .map((name) => ({ name }));
      return { keys, list_complete: true, cursor: "" };
    },
  } as unknown as KVNamespace;
}

function createRealStateFixture() {
  const db = new DatabaseSync(":memory:");
  const oauthKv = createMemoryKV();
  let state!: EdgeHubState;

  const env = {
    HUB_STATE: {
      idFromName: () => "primary" as unknown as DurableObjectId,
      get: () => state as unknown as DurableObjectStub,
    },
    OAUTH_KV: oauthKv,
    BACKUPS_KV: createMemoryKV(),
    EDGE_HUB_TOKEN: "test-edge-hub-token",
    WEBHOOK_SECRET: "test-webhook-secret",
    TELEGRAM_BOT_TOKEN: "123456:TEST_BOT_TOKEN",
    TELEGRAM_CHAT_ID: "-1003978991425",
    PAPERCLIP_API_KEY: "pcp_test_key",
    PAPERCLIP_COMPANY_ID: "comp-1",
    PAPERCLIP_PUBLIC_URL: "https://paperclip-mcp.joshsimpson.me",
    OPENCLAW_PUBLIC_URL: "https://joshsimpson.me",
    MAIL_MCP_URL: "https://mail-mcp.joshsimpson.me",
    CLINICAL_RAG_URL: "https://clinical-rag.joshsimpson.me",
    ZOTERO_MCP_URL: "https://zotero-mcp.joshsimpson.workers.dev",
    ACCESS_TEAM_DOMAIN: "young-star-3948.cloudflareaccess.com",
    AI_GATEWAY_ID: "josh-ai-gateway",
    CF_ACCOUNT_ID: "3595a7fd319d3f70688957006273406a",
  } as unknown as Env;

  const kvStorage = new Map<string, unknown>();
  const ctx = {
    blockConcurrencyWhile(fn: () => Promise<void>) {
      return fn();
    },
    storage: {
      async get(key: string) { return kvStorage.get(key); },
      async put(key: string, val: unknown) { kvStorage.set(key, val); },
      async delete(key: string) { kvStorage.delete(key); },
      sql: {
        exec(query: string, ...args: (string | number | null)[]) {
          if (!args.length && /CREATE TABLE/.test(query)) {
            db.exec(query);
            return;
          }
          const rows = db.prepare(query).all(...args);
          return {
            toArray: () => rows,
            one: () => rows[0],
          };
        },
      },
      transactionSync(fn: () => unknown) {
        db.exec("BEGIN");
        try {
          const val = fn();
          db.exec("COMMIT");
          return val;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
    },
  } as unknown as DurableObjectState;

  state = new EdgeHubState(ctx, env);

  function setCreatedAt(id: string, iso: string) {
    db.prepare("UPDATE inbox_items SET created_at = ? WHERE id = ?").run(iso, id);
  }

  function getRow(id: string) {
    return db.prepare("SELECT * FROM inbox_items WHERE id = ?").get(id) as
      | { id: string; target: string; status: string; created_at: string; last_error: string | null }
      | undefined;
  }

  return { db, env, oauthKv, state, setCreatedAt, getRow };
}

const HOUR = 3600_000;

async function seed(f: ReturnType<typeof createRealStateFixture>, id: string, target: string, ageMs: number, attempts = 0) {
  await f.state.enqueueItem({ id, source: "github", title: `t ${id}`, body: target === "pc-mail-cmd" ? JSON.stringify({ cmd: "run_catchup" }) : "b", target });
  f.setCreatedAt(id, new Date(Date.now() - ageMs).toISOString());
  for (let i = 0; i < attempts; i++) await f.state.markAttemptFailed(id, "http_500");
}

function stubPaperclip(failIds: Set<string>, created: string[]) {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const u = String(input);
    if (u.includes("/issues")) {
      const b = JSON.parse(String(init?.body ?? "{}")) as { description?: string };
      const id = /id=([^)]+)\)/.exec(b.description ?? "")?.[1] ?? "?";
      if (failIds.has(id)) return new Response("boom", { status: 500 });
      created.push(id);
      return new Response(JSON.stringify({ id: `r-${id}`, identifier: `JOSA-${created.length}` }), { status: 201 });
    }
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  return () => { globalThis.fetch = orig; };
}

describe("inbox stuck (JOSA-1109 / I23)", () => {
  it("older paperclip items are delivered once even when 25+ newer queued items of other targets exist", async () => {
    const f = createRealStateFixture();
    const created: string[] = [];
    const restore = stubPaperclip(new Set(), created);
    try {
      await seed(f, "old-pcp", "paperclip", 5 * HOUR);
      for (let i = 0; i < 30; i++) await seed(f, `new-inbox-${i}`, "inbox", 1000 + i);
      const r1 = await flushPaperclipInbox(f.env);
      assert.equal(r1.delivered, 1);
      await flushPaperclipInbox(f.env);
      assert.deepEqual(created, ["old-pcp"]);
      assert.equal(f.getRow("old-pcp")?.status, "delivered");
    } finally { restore(); f.db.close(); }
  });

  it("poison items (repeated failures) do not block the others and nothing is delivered twice", async () => {
    const f = createRealStateFixture();
    const created: string[] = [];
    const poison = new Set<string>();
    for (let i = 0; i < 25; i++) poison.add(`poison-${i}`);
    const restore = stubPaperclip(poison, created);
    try {
      for (const id of poison) await seed(f, id, "paperclip", 3 * HOUR, 5);
      await seed(f, "good-old", "paperclip", 10 * HOUR);
      await seed(f, "good-new", "paperclip", 60_000);
      await flushPaperclipInbox(f.env);
      await flushPaperclipInbox(f.env);
      assert.deepEqual(created.sort(), ["good-new", "good-old"]);
      assert.equal(f.getRow("poison-0")?.status, "queued");
    } finally { restore(); f.db.close(); }
  });

  it("a job already running sends nothing once a stop is pressed, and keeps it queued", async () => {
    const f = createRealStateFixture();
    const created: string[] = [];
    let sent = 0;
    const restore = stubPaperclip(new Set(), created);
    const paperclipFetch = globalThis.fetch;
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      sent++;
      const res = await paperclipFetch(input as RequestInfo, init);
      // The stop lands while the first item is on its way.
      if (created.length === 1) await setGlobalEstop(f.env, { setBy: "test", source: "telegram" });
      return res;
    }) as typeof fetch;
    try {
      for (const id of ["a", "b", "c"]) await seed(f, id, "paperclip", 3 * HOUR);
      await seed(f, "pc", "pc-mail-cmd", 3 * HOUR);
      assert.equal((await flushPaperclipInbox(f.env)).delivered, 1);
      const before = sent;
      await flushPcMailCommandQueue(f.env);
      await flushPaperclipInbox(f.env);
      assert.equal(sent, before);
      assert.equal(["a", "b", "c", "pc"].filter((id) => f.getRow(id)?.status === "queued").length, 3);
    } finally { restore(); f.db.close(); }
  });

  it("sends nothing when the stop is pressed during the last lookups before sending", async () => {
    const f = createRealStateFixture();
    let sent = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => { sent++; return Response.json({ id: "x" }); }) as typeof fetch;
    const stop = async () => { await setGlobalEstop(f.env, { setBy: "test", source: "telegram" }); return "fixture"; };
    try {
      await seed(f, "p", "paperclip", 3 * HOUR);
      await seed(f, "pc", "pc-mail-cmd", 3 * HOUR);
      Object.assign(f.env, { PAPERCLIP_API_KEY: undefined, SS_PAPERCLIP_API_KEY: { get: stop } });
      assert.equal((await flushPaperclipInbox(f.env)).delivered, 0);
      await f.env.OAUTH_KV!.delete("estop:global");
      Object.assign(f.env, { MAIL_MCP_TOKEN: undefined, SS_MAIL_MCP_TOKEN: { get: stop } });
      assert.equal((await flushPcMailCommandQueue(f.env)).delivered, 0);
      assert.equal(sent, 0);
      for (const id of ["p", "pc"]) assert.deepEqual([f.getRow(id)?.status, f.getRow(id)?.attempts], ["queued", 0], id);
    } finally { globalThis.fetch = realFetch; f.db.close(); }
  });

  it("getInboxStuck and /hub-api summary report count and oldest age only", async () => {
    const f = createRealStateFixture();
    try {
      const now = Date.now();
      await seed(f, "s1", "paperclip", 3 * HOUR);
      await seed(f, "s2", "pc-mail-cmd", 2 * HOUR);
      await seed(f, "fresh", "paperclip", 10 * 60_000);
      await seed(f, "plain-inbox", "inbox", 9 * HOUR);
      const stuck = await f.state.getInboxStuck(now);
      assert.equal(stuck.count, 2);
      assert.ok(Math.abs((stuck.oldestAgeMs ?? 0) - 3 * HOUR) < 5000);
      const summary = await buildHubSummary(f.env, now);
      assert.equal(summary.tiles.inbox.stuck.count, 2);
      assert.equal(summary.tiles.inbox.stuck.oldest_age_min, 180);
      assert.equal(summary.tiles.inbox.ok, false);
      assert.equal(typeof summary.tiles.inbox.expired_ttl, "number");
      assert.ok(!JSON.stringify(summary.tiles.inbox).includes("t s1"));
      const stalledDeliverable = await f.state.countStalledDeliverableInbox(new Date(now - 30 * 60_000).toISOString());
      assert.equal(stalledDeliverable, 2, "plain inbox notices are not deliverable stalls");
    } finally { f.db.close(); }
  });

  it("distinguishes a missing recovery queue from unreadable metrics, empty and backlogged queues", async () => {
    const f = createRealStateFixture();
    try {
      const now = Date.now();
      const read = async () => {
        const inbox = (await buildHubSummary(f.env, now)).tiles.inbox;
        const health = await collectHealth(f.env, { nowMs: now });
        return { inbox, health, html: await renderHealthHtml(health).text() };
      };
      const absent = await read();
      assert.equal(absent.inbox.ok, true);
      assert.equal(absent.inbox.error, undefined);
      assert.equal(absent.health.inbox.deadLetterBacklog, null);
      assert.ok(!absent.health.problems.some((x) => x.includes("dead-letter")));
      for (const count of [undefined, -1, 0.5, Number.NaN]) {
        f.env.RECOVERY_QUEUE = { metrics: async () => {
          if (count === undefined) throw new Error("internal queue detail");
          return { backlogCount: count };
        } } as Env["RECOVERY_QUEUE"];
        const { inbox, health, html } = await read();
        assert.equal(inbox.ok, false);
        assert.equal(inbox.error, "queue_metrics_unavailable");
        assert.equal(inbox.dead_letter, null);
        assert.equal(health.inbox.deadLetterBacklog, null);
        assert.equal(health.ok, false);
        assert.ok(health.problems.includes("dead-letter queue metrics unavailable"));
        assert.match(html, /Failed jobs<\/th><td>unavailable/);
        assert.doesNotMatch(JSON.stringify({ inbox, health, html }), /internal queue detail/);
      }
      for (const count of [3, 0]) {
        f.env.RECOVERY_QUEUE = { metrics: async () => ({ backlogCount: count }) } as Env["RECOVERY_QUEUE"];
        const { inbox, health } = await read();
        assert.equal(inbox.error, undefined);
        assert.equal(inbox.ok, count === 0);
        assert.equal(inbox.dead_letter, count);
        assert.equal(health.inbox.deadLetterBacklog, count);
        assert.equal(health.problems.some((x) => x.includes("dead-letter")), count > 0);
      }
    } finally { f.db.close(); }
  });

  it("a failed stuck check is reported as unknown, never as 0 stuck", async () => {
    const f = createRealStateFixture();
    try {
      (f.state as unknown as { getInboxStuck: () => Promise<never> }).getInboxStuck = async () => { throw new Error("no such column"); };
      const { inbox } = (await buildHubSummary(f.env, Date.now())).tiles;
      assert.equal(inbox.stuck.count, null);
      assert.equal(inbox.stuck_breakdown, null);
      assert.equal(inbox.ok, false);
    } finally { f.db.close(); }
  });

  it("getInboxStuck returns a content-free breakdown by target and alert source prefix", async () => {
    const f = createRealStateFixture();
    try {
      const now = Date.now();
      await seed(f, "p1", "paperclip", 3 * HOUR);
      await seed(f, "p2", "paperclip", 2 * HOUR);
      await seed(f, "m1", "pc-mail-cmd", 5 * HOUR);
      const ev = (id: string, key: string, ageMs: number, status = "pending") =>
        f.db
          .prepare("INSERT INTO alert_events (event_id, source_key, op, kind, title, detail, priority, created_at, status) VALUES (?, ?, 'open', 'k', 'SECRET-TITLE', 'SECRET-DETAIL', 'normal', ?, ?)")
          .run(id, key, new Date(now - ageMs).toISOString(), status);
      ev("e1", "github:pr:1", 4 * HOUR);
      ev("e2", "github:pr:2", 6 * HOUR);
      ev("e3", "cloud-health:x", 2 * HOUR);
      ev("e4", "nocolon", 90 * 60_000);
      ev("e5", "github:fresh", 60_000);
      ev("e6", "github:done", 9 * HOUR, "done");
      const stuck = await f.state.getInboxStuck(now);
      assert.equal(stuck.count, 2 + 1 + 4);
      assert.equal(stuck.breakdown.paperclip, 2);
      assert.equal(stuck.breakdown.pc_mail_cmd, 1);
      assert.equal(stuck.breakdown.alert_events_pending, 4);
      assert.deepEqual(stuck.breakdown.alert_sources.map((g) => [g.source, g.count]), [["github", 2], ["cloud-health", 1], ["nocolon", 1]]);
      const gh = stuck.breakdown.alert_sources.find((g) => g.source === "github");
      assert.equal(Date.parse(gh?.oldest_created_at ?? "") , Date.parse(new Date(now - 6 * HOUR).toISOString()));
      await f.state.failAlertEvent("e1", "alert_bridge_unconfirmed_create");
      await f.state.failAlertEvent("e2", "SECRET, alert_bridge_Not A Code");
      const coded = (await f.state.getInboxStuck(now)).breakdown.alert_sources;
      assert.deepEqual(coded.map((g) => g.codes), [["unconfirmed_create"], [], []], "fixed codes only");
      const summary = await buildHubSummary(f.env, now);
      assert.equal(summary.tiles.inbox.stuck_breakdown.alert_events_pending, 4);
      assert.equal(summary.tiles.inbox.stuck.count, 7);
      const text = JSON.stringify(summary.tiles.inbox);
      assert.ok(!text.includes("SECRET") && !text.includes("p1") && !text.includes("e1"));
    } finally { f.db.close(); }
  });

  it("getInboxStuck breakdown is empty and zeroed when nothing is stuck", async () => {
    const f = createRealStateFixture();
    try {
      const stuck = await f.state.getInboxStuck(Date.now());
      assert.equal(stuck.count, 0);
      assert.equal(stuck.oldestAgeMs, null);
      assert.deepEqual(stuck.breakdown, { paperclip: 0, pc_mail_cmd: 0, alert_events_pending: 0, alert_sources: [] });
    } finally { f.db.close(); }
  });
});
