import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import worker from "../src/index.ts";
import { ESTOP_KV_KEY, setGlobalEstop } from "../src/estop.ts";
import { INBOX_TTL_HOURS, drainExpiredInboxItems, runMonitorCycle } from "../src/monitor.ts";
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

describe("Edge Hub 48h inbox TTL drain", () => {
  it("drains >48h stale inbox webhooks in runMonitorCycle while preserving <48h inbox and all paperclip/pc-mail-cmd queues", async () => {
    const f = createRealStateFixture();
    const nowMs = Date.now();
    const hoursAgoIso = (h: number, extraMs = 0) => new Date(nowMs - h * 3600 * 1000 - extraMs).toISOString();

    await f.state.enqueueItem({ id: "inbox-stale-49h", source: "github", title: "Old 49h", body: "stale", target: "inbox" });
    await f.state.enqueueItem({ id: "inbox-stale-120h", source: "github", title: "Old 120h", body: "stale", target: "inbox" });
    await f.state.enqueueItem({ id: "inbox-recent-47h", source: "github", title: "Recent 47h", body: "keep", target: "inbox" });
    await f.state.enqueueItem({ id: "inbox-recent-1h", source: "github", title: "Recent 1h", body: "keep", target: "inbox" });
    await f.state.enqueueItem({ id: "inbox-delivered-old", source: "github", title: "Delivered old", body: "keep", target: "inbox" });
    await f.state.enqueueItem({ id: "inbox-acked-old", source: "github", title: "Acked old", body: "keep", target: "inbox" });
    await f.state.enqueueItem({ id: "pcp-stale-100h", source: "github", title: "Paperclip 100h", body: "protected", target: "paperclip" });
    await f.state.enqueueItem({
      id: "cmd-stale-100h",
      source: "mcp",
      title: "pc-cmd: run_catchup",
      body: JSON.stringify({ cmd: "run_catchup" }),
      target: "pc-mail-cmd",
    });

    await f.state.markDelivered("inbox-delivered-old", "remote-1");
    await f.state.ackItem("inbox-acked-old");

    f.setCreatedAt("inbox-stale-49h", hoursAgoIso(49));
    f.setCreatedAt("inbox-stale-120h", hoursAgoIso(120));
    f.setCreatedAt("inbox-recent-47h", hoursAgoIso(47));
    f.setCreatedAt("inbox-recent-1h", hoursAgoIso(1));
    f.setCreatedAt("inbox-delivered-old", hoursAgoIso(100));
    f.setCreatedAt("inbox-acked-old", hoursAgoIso(100));
    f.setCreatedAt("pcp-stale-100h", hoursAgoIso(100));
    f.setCreatedAt("cmd-stale-100h", hoursAgoIso(100));

    const origFetch = globalThis.fetch;
    try {
      // Simulate paperclip-hub and mail-mcp being down so flushPaperclipInbox/flushPcMailCommandQueue don't deliver them;
      // inbox TTL drain must STILL drain stale >48h inbox webhooks while leaving paperclip & pc-mail-cmd queued.
      globalThis.fetch = async (input) => {
        const u = String(input);
        if (u.includes("paperclip") || u.includes("mail-mcp")) {
          return new Response("down", { status: 503 });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response("ok", { status: 200 });
      };

      const cycle = await runMonitorCycle(f.env, { flushInboxIfHealthy: true, notifyOnTransition: false });
      assert.ok(cycle.inboxDrain);
      assert.equal(cycle.inboxDrain.drained, 2);
      assert.equal(cycle.inboxFlush, null);
      assert.equal(cycle.pcCmdFlush, null);

      assert.equal(f.getRow("inbox-stale-49h")?.status, "expired_ttl");
      assert.equal(f.getRow("inbox-stale-49h")?.last_error, "expired_48h_ttl");
      assert.equal(f.getRow("inbox-stale-120h")?.status, "expired_ttl");

      assert.equal(f.getRow("inbox-recent-47h")?.status, "queued");
      assert.equal(f.getRow("inbox-recent-1h")?.status, "queued");
      assert.equal(f.getRow("inbox-delivered-old")?.status, "delivered");
      assert.equal(f.getRow("inbox-acked-old")?.status, "acked");
      assert.equal(f.getRow("pcp-stale-100h")?.status, "queued");
      assert.equal(f.getRow("cmd-stale-100h")?.status, "queued");

      const summary = await f.state.getSummary();
      assert.equal(summary.inboxQueued, 4);
      assert.equal(summary.inboxDelivered, 1);
      assert.equal(summary.inboxAcked, 1);
      const expiry = f.db.prepare("SELECT source_key FROM alert_events WHERE source_key LIKE '%inbox-expired-ttl%'").all() as Array<{ source_key: string }>;
      assert.ok(expiry.length >= 1, "expired notices must raise a visible alert");
    } finally {
      globalThis.fetch = origFetch;
      f.db.close();
    }
  });

  it("drains a 550-item stale inbox backlog in one cycle while keeping recent and paperclip items", async () => {
    const f = createRealStateFixture();
    const nowMs = Date.now();
    const staleIso = new Date(nowMs - 72 * 3600 * 1000).toISOString();
    const freshIso = new Date(nowMs - 2 * 3600 * 1000).toISOString();

    for (let i = 0; i < 550; i++) {
      const id = `backlog-stale-${i}`;
      await f.state.enqueueItem({ id, source: "github", title: `Stale ${i}`, body: "backlog", target: "inbox" });
      f.setCreatedAt(id, staleIso);
    }
    for (let i = 0; i < 5; i++) {
      const freshId = `backlog-fresh-${i}`;
      await f.state.enqueueItem({ id: freshId, source: "github", title: `Fresh ${i}`, body: "keep", target: "inbox" });
      f.setCreatedAt(freshId, freshIso);

      const pcpId = `backlog-pcp-${i}`;
      await f.state.enqueueItem({ id: pcpId, source: "github", title: `PCP ${i}`, body: "protected", target: "paperclip" });
      f.setCreatedAt(pcpId, staleIso);
    }

    try {
      const res = await drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs });
      assert.equal(res.drained, 550);

      const summary = await f.state.getSummary();
      assert.equal(summary.inboxQueued, 10);
      for (let i = 0; i < 5; i++) {
        assert.equal(f.getRow(`backlog-fresh-${i}`)?.status, "queued");
        assert.equal(f.getRow(`backlog-pcp-${i}`)?.status, "queued");
      }
      assert.equal(f.getRow("backlog-stale-0")?.status, "expired_ttl");
      assert.equal(f.getRow("backlog-stale-549")?.status, "expired_ttl");
    } finally {
      f.db.close();
    }
  });

  it("skips inbox TTL drain in runMonitorCycle when ESTOP is active or corrupt and gates POST /api/inbox/drain", async () => {
    const f = createRealStateFixture();
    const staleIso = new Date(Date.now() - 96 * 3600 * 1000).toISOString();
    await f.state.enqueueItem({ id: "inbox-estop-old", source: "github", title: "Old", body: "freeze", target: "inbox" });
    f.setCreatedAt("inbox-estop-old", staleIso);

    const origFetch = globalThis.fetch;
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const authHeaders = { authorization: "Bearer test-edge-hub-token", "content-type": "application/json" };

    try {
      globalThis.fetch = async () => new Response(JSON.stringify({ status: "ok", ok: true, com_ok: true, result: { tools: [{ name: "stub" }] } }), { status: 200 });

      const stopRes = await setGlobalEstop(f.env, { reason: "Freeze queue state", setBy: "josh:cli", source: "cli" });
      assert.equal(stopRes.ok, true);
      const activeCycle = await runMonitorCycle(f.env, { flushInboxIfHealthy: true, notifyOnTransition: false });
      assert.equal(activeCycle.inboxDrain, null);
      assert.equal(f.getRow("inbox-estop-old")?.status, "queued");

      const gatedResp = await worker.fetch(
        new Request("https://edge.joshsimpson.me/api/inbox/drain", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({}),
        }),
        f.env,
        ctx,
      );
      assert.equal(gatedResp.status, 423);

      await f.oauthKv.put(ESTOP_KV_KEY, "{corrupt");
      const corruptCycle = await runMonitorCycle(f.env, { flushInboxIfHealthy: true, notifyOnTransition: false });
      assert.equal(corruptCycle.inboxDrain, null);
      assert.equal(f.getRow("inbox-estop-old")?.status, "queued");

      // Clear ESTOP (both KV and the DO's recent-stop memory) -> POST /api/inbox/drain drains the stale item cleanly
      await f.oauthKv.delete(ESTOP_KV_KEY);
      await f.state.forgetStop(stopRes.state.integrity.value.slice(0, 16));
      const drainResp = await worker.fetch(
        new Request("https://edge.joshsimpson.me/api/inbox/drain", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({}),
        }),
        f.env,
        ctx,
      );
      assert.equal(drainResp.status, 200);
      const drainJson = (await drainResp.json()) as { ok: boolean; drained: number };
      assert.equal(drainJson.ok, true);
      assert.equal(drainJson.drained, 1);
      assert.equal(f.getRow("inbox-estop-old")?.status, "expired_ttl");
    } finally {
      globalThis.fetch = origFetch;
      f.db.close();
    }
  });
});
