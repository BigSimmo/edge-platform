import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import worker from "../src/index.ts";
import { ESTOP_KV_KEY, setGlobalEstop } from "../src/estop.ts";
import { INBOX_TTL_HOURS, drainExpiredInboxItems, runMonitorCycle } from "../src/monitor.ts";
import { collectHealth, evaluateHealthAlerts } from "../src/health.ts";
import { bridgeInboxAlerts } from "../src/alertBridge.ts";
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
  /** Runs the real health report over stored monitor rows, checked `agoMin` minutes before the given time. */
  function pcFixture() {
    const f = createRealStateFixture();
    Object.assign(f.env, { ALERTS_TO_PAPERCLIP: "health-only" });
    const t0 = Date.now();
    const events = (key: string) => (f.db.prepare("SELECT op FROM alert_events WHERE source_key = ? ORDER BY rowid").all(`cloud-health:monitor:${key}`) as Array<{ op: string }>).map((r) => r.op);
    const step = async (codes: Record<string, number>, min: number, agoMin = 0) => {
      const nowMs = t0 + min * 60_000;
      const at = new Date(nowMs - agoMin * 60_000).toISOString();
      for (const [target, code] of Object.entries(codes)) {
        f.db.prepare("INSERT OR REPLACE INTO monitor_state (target, url, last_ok, last_code, consecutive_failures, last_checked_at) VALUES (?, '', ?, ?, ?, ?)")
          .run(target, code === 200 ? 1 : 0, code, code === 200 ? 0 : 5, at);
      }
      const report = await collectHealth(f.env, { persist: false, nowMs });
      await evaluateHealthAlerts(f.env, report, nowMs);
      return report;
    };
    const wentOff = (min: number | null) => f.oauthKv.put("pc-pause:v2", JSON.stringify({ off: min !== null, since: min === null ? null : t0 + min * 60_000, returns: [] }));
    return { ...f, t0, events, step, wentOff };
  }
  const OFF = { "mail-mcp": 530, "clinical-rag": 530, "zotero-mcp": 530 };
  const FAULT = { ...OFF, "zotero-mcp": 200 };
  const ON = { "mail-mcp": 200, "clinical-rag": 200, "zotero-mcp": 200 };
  const DAY = 24 * 60;

  it("an open PC fault doesn't swallow the day-off notice, and a partial return resets it for the next outage", async () => {
    const f = pcFixture();
    await f.step(FAULT, 0);
    assert.deepEqual(f.events("pc-link"), ["open"]);
    await f.wentOff(5);
    await f.step(OFF, 10);
    assert.deepEqual([f.events("pc-link"), f.events("pc-off-day")], [["open"], []]);
    await f.step(OFF, 5 + DAY);
    assert.deepEqual([f.events("pc-link"), f.events("pc-off-day")], [["open"], ["open"]]);
    await f.wentOff(null);
    await f.step(FAULT, 10 + DAY);
    assert.deepEqual([f.events("pc-link"), f.events("pc-off-day")], [["open"], ["open", "resolve"]]);
    await f.wentOff(15 + DAY);
    await f.step(OFF, 15 + 2 * DAY);
    assert.deepEqual(f.events("pc-off-day"), ["open", "resolve", "open"]);
    await f.wentOff(null);
    await f.step(ON, 20 + 2 * DAY);
    assert.deepEqual([f.events("pc-link").at(-1), f.events("pc-off-day").at(-1)], ["resolve", "resolve"]);
  });

  it("old results and an unreadable summary neither open nor close a PC alert", async () => {
    const f = pcFixture();
    await f.step(FAULT, 0);
    await f.wentOff(0);
    const old = await f.step(OFF, DAY + 60, 60);
    assert.deepEqual([old.pcOff, old.pcOn, old.pcOffForADay], [false, false, false]);
    await f.step(ON, DAY + 90, 60);
    const real = f.state.getSummary.bind(f.state);
    Object.assign(f.state, { getSummary: async () => { throw new Error("down"); } });
    await f.step({}, DAY + 95);
    Object.assign(f.state, { getSummary: real });
    assert.deepEqual([f.events("pc-link"), f.events("pc-off-day")], [["open"], []]);
  });

  it("an outage with no recorded start is told, not paused", async () => {
    const f = pcFixture();
    await f.step(OFF, 0);
    assert.deepEqual(f.events("pc-link"), ["open"]);
  });

  it("a PC agent still checking in with the Hub means the link is down, not the PC", async () => {
    const f = pcFixture();
    await f.wentOff(0);
    let seenMin = -5;
    let status = "ok";
    Object.assign(f.env, { OPS_DB: { prepare: (sql: string) => ({
      bind() { return this; },
      all: async () => ({ results: sql.includes("agent_checkins") ? [{ agent: "hermes-local", status, interval_min: 15, last_seen_at: new Date(f.t0 + seenMin * 60_000).toISOString() }] : [] }),
      first: async () => null, run: async () => ({}),
    }) } });
    assert.equal((await f.step(OFF, 20)).pcOff, true);
    assert.deepEqual(f.events("pc-link"), []);
    seenMin = 25;
    for (status of ["warn", "fail", "ok"]) {
      const report = await f.step(OFF, 30);
      assert.deepEqual([report.pcOff, report.pcOn], [false, true], status);
    }
    assert.deepEqual(f.events("pc-link"), ["open"]);
    // Once that check-in is old the PC counts as off again, from the check-in and not from the first outage.
    seenMin = 30 + DAY;
    await f.step(OFF, 31 + DAY);
    const aged = await f.step(OFF, 90 + DAY);
    assert.deepEqual([aged.pcOff, aged.pcOn, aged.pcOffSince], [true, false, new Date(f.t0 + seenMin * 60_000).toISOString()]);
    assert.deepEqual(f.events("pc-off-day"), []);
    await f.step(OFF, 30 + 2 * DAY);
    assert.deepEqual(f.events("pc-off-day"), ["open"]);
  });

  it("an impossible saved time doesn't break the health report", async () => {
    const f = pcFixture();
    await f.oauthKv.put("pc-pause:v2", '{"off":true,"since":1e300,"returns":[]}');
    assert.equal((await f.step(OFF, 0)).pcOffSince, null);
  });

  it("an old mail failure doesn't hide stalled mail commands", async () => {
    const f = pcFixture();
    await f.state.enqueueItem({ id: "cmd-old", source: "mcp", title: "pc-cmd: run_catchup", body: JSON.stringify({ cmd: "run_catchup" }), target: "pc-mail-cmd" });
    f.setCreatedAt("cmd-old", new Date(Date.now() - 2 * 3_600_000).toISOString());
    const cutoff = new Date(Date.now() - 3_600_000).toISOString();
    await f.step(OFF, 0);
    assert.equal(await f.state.countStalledDeliverableInbox(cutoff), 0);
    await f.step(OFF, 0, 60);
    assert.equal(await f.state.countStalledDeliverableInbox(cutoff), 1);
  });

  it("a mail command that waited for the PC goes out when it returns, without a stalled alert", async () => {
    const f = createRealStateFixture();
    Object.assign(f.env, { ALERTS_TO_PAPERCLIP: "health-only", MAIL_MCP_TOKEN: "synthetic" });
    await f.state.enqueueItem({ id: "cmd-waited", source: "mcp", title: "pc-cmd: run_catchup", body: JSON.stringify({ cmd: "run_catchup" }), target: "pc-mail-cmd" });
    f.setCreatedAt("cmd-waited", new Date(Date.now() - 2 * 3_600_000).toISOString());
    const stalled = () => f.db.prepare("SELECT COUNT(*) AS c FROM alert_events WHERE source_key LIKE '%inbox-stalled%'").get() as { c: number };
    const origFetch = globalThis.fetch;
    try {
      let pcOn = false;
      globalThis.fetch = async (input) => {
        const pc = /mail-mcp|clinical-rag|zotero-mcp/.test(String(input));
        return pc && !pcOn ? new Response("down", { status: 530 }) : new Response(JSON.stringify({ ok: true, status: "ok", com_ok: true }), { status: 200 });
      };
      await runMonitorCycle(f.env, { flushInboxIfHealthy: true, notifyOnTransition: false });
      assert.equal(f.getRow("cmd-waited")?.status, "queued");
      assert.equal(stalled().c, 0);
      pcOn = true;
      await runMonitorCycle(f.env, { flushInboxIfHealthy: true, notifyOnTransition: false });
      assert.equal(f.getRow("cmd-waited")?.status, "delivered");
      assert.equal(stalled().c, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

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

  it("opens on a drain expiry, resolves after a no-op drain, and opens again for a later batch", async () => {
    const f = createRealStateFixture();
    (f.env as { ALERTS_TO_PAPERCLIP?: string }).ALERTS_TO_PAPERCLIP = "true";
    const nowMs = Date.now();
    const staleIso = new Date(nowMs - 72 * 3600 * 1000).toISOString();
    const ops = () =>
      (f.db.prepare("SELECT op, detail FROM alert_events WHERE source_key LIKE '%inbox-expired-ttl%' ORDER BY seq").all() as Array<{ op: string; detail: string }>);

    await f.state.enqueueItem({ id: "expire-batch-1", source: "github", title: "Old notice", body: "stale", target: "inbox" });
    f.setCreatedAt("expire-batch-1", staleIso);

    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input) => {
        const u = String(input);
        if (u.includes("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
        return new Response("ok", { status: 200 });
      };

      const first = await drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs });
      assert.equal(first.drained, 1);
      let summary = await f.state.getSummary();
      assert.equal(summary.inboxExpired, 1);
      assert.equal(summary.inboxExpiredRecent, 1);
      assert.deepEqual(ops().map((r) => r.op), ["open"]);
      assert.match(ops()[0].detail, /1 plain inbox notice/);

      const afterExpiry = await collectHealth(f.env, { nowMs });
      assert.equal(afterExpiry.inbox.expiredTtl, 1);
      assert.equal(afterExpiry.inbox.expiredRecent, 1);
      assert.ok(afterExpiry.problems.some((p) => p.includes("expired in the latest drain")));
      await evaluateHealthAlerts(f.env, afterExpiry, nowMs);

      const noop = await drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs: nowMs + 60_000 });
      assert.equal(noop.drained, 0);
      summary = await f.state.getSummary();
      assert.equal(summary.inboxExpired, 1);
      assert.equal(summary.inboxExpiredRecent, 0);
      assert.deepEqual(ops().map((r) => r.op), ["open", "resolve"]);

      const afterNoop = await collectHealth(f.env, { nowMs: nowMs + 60_000 });
      assert.equal(afterNoop.inbox.expiredTtl, 1);
      assert.equal(afterNoop.inbox.expiredRecent, 0);
      assert.equal(afterNoop.problems.some((p) => p.includes("expired")), false);
      await evaluateHealthAlerts(f.env, afterNoop, nowMs + 60_000);

      await f.state.enqueueItem({ id: "expire-batch-2", source: "github", title: "Later notice", body: "stale", target: "inbox" });
      f.setCreatedAt("expire-batch-2", staleIso);
      const later = await drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs: nowMs + 120_000 });
      assert.equal(later.drained, 1);
      summary = await f.state.getSummary();
      assert.equal(summary.inboxExpired, 2);
      assert.equal(summary.inboxExpiredRecent, 1);
      assert.deepEqual(ops().map((r) => r.op), ["open", "resolve", "open"]);
      assert.match(ops()[2].detail, /1 plain inbox notice/);

      const cycle = await runMonitorCycle(f.env, { flushInboxIfHealthy: true, notifyOnTransition: false });
      assert.equal(cycle.inboxDrain?.drained, 0);
      assert.deepEqual(ops().map((r) => r.op), ["open", "resolve", "open", "resolve"]);
      const bridged = await bridgeInboxAlerts(f.env, { dryRun: true });
      assert.equal(typeof bridged.pending, "number");
    } finally {
      globalThis.fetch = origFetch;
      f.db.close();
    }
  });

  it("keeps the expiry incident aligned with the latest drain when two drains overlap", async () => {
    const f = createRealStateFixture();
    (f.env as { ALERTS_TO_PAPERCLIP?: string }).ALERTS_TO_PAPERCLIP = "true";
    const nowMs = Date.now();
    const staleIso = new Date(nowMs - 72 * 3600 * 1000).toISOString();
    await f.state.enqueueItem({ id: "overlap-stale", source: "github", title: "Old notice", body: "stale", target: "inbox" });
    f.setCreatedAt("overlap-stale", staleIso);

    const original = f.state.recordAlertEvent.bind(f.state);
    let releaseFirst: (() => void) | undefined;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let held = false;
    f.state.recordAlertEvent = async (ev, opts) => {
      if (!held && String(ev.sourceKey).includes("inbox-expired-ttl") && ev.op === "open") {
        held = true;
        await firstHeld;
      }
      return original(ev, opts);
    };

    try {
      const first = drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs });
      await new Promise((r) => setTimeout(r, 20));
      const second = drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs: nowMs + 1 });
      const secondRes = await second;
      releaseFirst?.();
      const firstRes = await first;
      assert.equal(firstRes.drained + secondRes.drained, 1);

      const summary = await f.state.getSummary();
      assert.equal(summary.inboxExpiredRecent, 0);
      const latest = f.db.prepare(
        "SELECT op FROM alert_events WHERE source_key LIKE '%inbox-expired-ttl%' ORDER BY seq DESC LIMIT 1",
      ).get() as { op: string } | undefined;
      assert.equal(latest?.op, "resolve");
      assert.notEqual(summary.inboxExpiredRecent === 0 && latest?.op === "open", true);

      const health = await collectHealth(f.env, { nowMs: nowMs + 2 });
      await evaluateHealthAlerts(f.env, health, nowMs + 2);
      const afterHealth = f.db.prepare(
        "SELECT op FROM alert_events WHERE source_key LIKE '%inbox-expired-ttl%' ORDER BY seq DESC LIMIT 1",
      ).get() as { op: string } | undefined;
      assert.equal(afterHealth?.op, "resolve");
    } finally {
      f.state.recordAlertEvent = original;
      f.db.close();
    }
  });

  it("updates the open expiry alert when a later drain expires more notices", async () => {
    const f = createRealStateFixture();
    (f.env as { ALERTS_TO_PAPERCLIP?: string }).ALERTS_TO_PAPERCLIP = "health-only";
    const nowMs = Date.now();
    const staleIso = new Date(nowMs - 72 * 3600 * 1000).toISOString();
    const ops = () =>
      (f.db.prepare("SELECT op, detail FROM alert_events WHERE source_key LIKE '%inbox-expired-ttl%' ORDER BY seq").all() as Array<{ op: string; detail: string }>);

    await f.state.enqueueItem({ id: "expire-one", source: "github", title: "First notice", body: "stale", target: "inbox" });
    f.setCreatedAt("expire-one", staleIso);

    const calls: Array<{ method: string; path: string; body: { description?: string } | null }> = [];
    const created: Array<{ id: string; identifier: string; description: string; status: string }> = [];
    (f.env as { PAPERCLIP_ALERTS_API_KEY?: string }).PAPERCLIP_ALERTS_API_KEY = "alerts-test-only";
    (f.env as { PAPERCLIP_SERVICE?: Fetcher }).PAPERCLIP_SERVICE = {
      async fetch(url: string, init: RequestInit = {}) {
        const path = new URL(url).pathname;
        const method = init.method || "GET";
        const body = init.body ? JSON.parse(String(init.body)) as { description?: string } : null;
        calls.push({ method, path, body });
        if (method === "GET" && path.endsWith("/agents")) return Response.json([{ id: "agent-hc", name: "hermes-cloud" }]);
        if (method === "GET" && path.endsWith("/issues")) return Response.json(created);
        if (method === "POST" && path.endsWith("/issues")) {
          const id = `iss-${created.length + 1}`;
          created.push({ id, identifier: `JOSA-${900 + created.length}`, description: body?.description ?? "", status: "todo" });
          return Response.json({ id, identifier: created[created.length - 1].identifier }, { status: 201 });
        }
        const one = /\/api\/issues\/([^/]+)$/.exec(path);
        if (one && method === "GET") return Response.json(created.find((c) => c.id === one[1]) ?? { status: "todo" });
        if (one && method === "PATCH") {
          const row = created.find((c) => c.id === one[1]);
          if (row && typeof body?.description === "string") row.description = body.description;
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true });
      },
    } as unknown as Fetcher;

    try {
      const first = await drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs });
      assert.equal(first.drained, 1);
      assert.deepEqual(ops().map((r) => r.op), ["open"]);
      assert.match(ops()[0].detail, /1 plain inbox notice/);
      assert.equal((await bridgeInboxAlerts(f.env)).created, 1);
      assert.match(created[0].description, /1 plain inbox notice/);

      for (let i = 0; i < 7; i++) {
        const id = `expire-seven-${i}`;
        await f.state.enqueueItem({ id, source: "github", title: `Later notice ${i}`, body: "stale", target: "inbox" });
        f.setCreatedAt(id, staleIso);
      }
      const second = await drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs: nowMs + 60_000 });
      assert.equal(second.drained, 7);
      assert.deepEqual(ops().map((r) => r.op), ["open", "open"]);
      assert.match(ops()[1].detail, /7 plain inbox notice/);
      const summary = await f.state.getSummary();
      assert.equal(summary.inboxExpiredRecent, 7);
      assert.equal((await bridgeInboxAlerts(f.env)).repeats, 1);
      assert.equal(created.length, 1, "the later drain keeps the same incident");
      assert.match(created[0].description, /7 plain inbox notice/);
      assert.match(created[0].description, /Raised by josh-edge-hub alert bridge/, "the bridge footer survives the refresh");
      assert.match(created[0].description, /alertbridge-intent:/, "the intent marker survives the refresh");
      assert.doesNotMatch(created[0].description, /1 plain inbox notice/);
      assert.equal(calls.filter((c) => c.method === "POST" && c.path.endsWith("/issues")).length, 1);

      const third = await drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs: nowMs + 120_000 });
      assert.equal(third.drained, 0);
      assert.deepEqual(ops().map((r) => r.op), ["open", "open", "resolve"]);
    } finally {
      f.db.close();
    }
  });

  it("rewrites the open expiry count when the new count is a suffix of the old one", async () => {
    const f = createRealStateFixture();
    (f.env as { ALERTS_TO_PAPERCLIP?: string }).ALERTS_TO_PAPERCLIP = "health-only";
    const nowMs = Date.now();
    const staleIso = new Date(nowMs - 72 * 3600 * 1000).toISOString();
    const ops = () =>
      (f.db.prepare("SELECT op, detail FROM alert_events WHERE source_key LIKE '%inbox-expired-ttl%' ORDER BY seq").all() as Array<{ op: string; detail: string }>);

    for (let i = 0; i < 15; i++) {
      await f.state.enqueueItem({ id: `expire-fifteen-${i}`, source: "github", title: `First notice ${i}`, body: "stale", target: "inbox" });
      f.setCreatedAt(`expire-fifteen-${i}`, staleIso);
    }

    const calls: Array<{ method: string; path: string; body: { description?: string } | null }> = [];
    const created: Array<{ id: string; identifier: string; description: string; status: string }> = [];
    (f.env as { PAPERCLIP_ALERTS_API_KEY?: string }).PAPERCLIP_ALERTS_API_KEY = "alerts-test-only";
    (f.env as { PAPERCLIP_SERVICE?: Fetcher }).PAPERCLIP_SERVICE = {
      async fetch(url: string, init: RequestInit = {}) {
        const path = new URL(url).pathname;
        const method = init.method || "GET";
        const body = init.body ? JSON.parse(String(init.body)) as { description?: string } : null;
        calls.push({ method, path, body });
        if (method === "GET" && path.endsWith("/agents")) return Response.json([{ id: "agent-hc", name: "hermes-cloud" }]);
        if (method === "GET" && path.endsWith("/issues")) return Response.json(created);
        if (method === "POST" && path.endsWith("/issues")) {
          const id = `iss-${created.length + 1}`;
          created.push({ id, identifier: `JOSA-${900 + created.length}`, description: body?.description ?? "", status: "todo" });
          return Response.json({ id, identifier: created[created.length - 1].identifier }, { status: 201 });
        }
        const one = /\/api\/issues\/([^/]+)$/.exec(path);
        if (one && method === "GET") return Response.json(created.find((c) => c.id === one[1]) ?? { status: "todo" });
        if (one && method === "PATCH") {
          const row = created.find((c) => c.id === one[1]);
          if (row && typeof body?.description === "string") row.description = body.description;
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true });
      },
    } as unknown as Fetcher;

    try {
      const first = await drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs });
      assert.equal(first.drained, 15);
      assert.deepEqual(ops().map((r) => r.op), ["open"]);
      assert.match(ops()[0].detail, /15 plain inbox notice/);
      assert.equal((await bridgeInboxAlerts(f.env)).created, 1);
      assert.match(created[0].description, /15 plain inbox notice/);

      for (let i = 0; i < 5; i++) {
        const id = `expire-five-${i}`;
        await f.state.enqueueItem({ id, source: "github", title: `Later notice ${i}`, body: "stale", target: "inbox" });
        f.setCreatedAt(id, staleIso);
      }
      const second = await drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs: nowMs + 60_000 });
      assert.equal(second.drained, 5);
      assert.deepEqual(ops().map((r) => r.op), ["open", "open"]);
      assert.match(ops()[1].detail, /(?<!1)5 plain inbox notice/);
      const summary = await f.state.getSummary();
      assert.equal(summary.inboxExpiredRecent, 5);
      assert.equal((await bridgeInboxAlerts(f.env)).repeats, 1);
      assert.equal(created.length, 1, "the later drain keeps the same incident");
      assert.match(created[0].description, /(?<!1)5 plain inbox notice/);
      assert.match(created[0].description, /Raised by josh-edge-hub alert bridge/, "the bridge footer survives the refresh");
      assert.match(created[0].description, /alertbridge-intent:/, "the intent marker survives the refresh");
      assert.doesNotMatch(created[0].description, /15 plain inbox notice/);
      assert.equal(calls.filter((c) => c.method === "POST" && c.path.endsWith("/issues")).length, 1);

      const third = await drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs: nowMs + 120_000 });
      assert.equal(third.drained, 0);
      assert.deepEqual(ops().map((r) => r.op), ["open", "open", "resolve"]);
    } finally {
      f.db.close();
    }
  });

  it("still counts a later expiry drain when Paperclip can't be read", async () => {
    for (const failure of ["throw", "404"] as const) {
      const f = createRealStateFixture();
      (f.env as { ALERTS_TO_PAPERCLIP?: string }).ALERTS_TO_PAPERCLIP = "health-only";
      const nowMs = Date.now();
      const staleIso = new Date(nowMs - 72 * 3600 * 1000).toISOString();
      await f.state.enqueueItem({ id: "expire-one", source: "github", title: "First notice", body: "stale", target: "inbox" });
      f.setCreatedAt("expire-one", staleIso);
      const created: Array<{ id: string; identifier: string; description: string; status: string }> = [];
      let breakReads = false;
      (f.env as { PAPERCLIP_ALERTS_API_KEY?: string }).PAPERCLIP_ALERTS_API_KEY = "alerts-test-only";
      (f.env as { PAPERCLIP_SERVICE?: Fetcher }).PAPERCLIP_SERVICE = {
        async fetch(url: string, init: RequestInit = {}) {
          const path = new URL(url).pathname;
          const method = init.method || "GET";
          const body = init.body ? JSON.parse(String(init.body)) as { description?: string } : null;
          if (method === "GET" && path.endsWith("/agents")) return Response.json([{ id: "agent-hc", name: "hermes-cloud" }]);
          if (method === "GET" && path.endsWith("/issues")) return Response.json(created);
          if (method === "POST" && path.endsWith("/issues")) {
            const id = `iss-${created.length + 1}`;
            created.push({ id, identifier: `JOSA-${900 + created.length}`, description: body?.description ?? "", status: "todo" });
            return Response.json({ id, identifier: created[created.length - 1].identifier }, { status: 201 });
          }
          const one = /\/api\/issues\/([^/]+)$/.exec(path);
          if (one && breakReads) {
            if (failure === "throw") throw new TypeError("network down");
            return new Response("gone", { status: 404 });
          }
          if (one && method === "GET") return Response.json(created.find((c) => c.id === one[1]) ?? { status: "todo" });
          return Response.json({ ok: true });
        },
      } as unknown as Fetcher;
      try {
        await drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs });
        assert.equal((await bridgeInboxAlerts(f.env)).created, 1, failure);
        for (let i = 0; i < 3; i++) {
          const id = `expire-three-${i}`;
          await f.state.enqueueItem({ id, source: "github", title: `Later notice ${i}`, body: "stale", target: "inbox" });
          f.setCreatedAt(id, staleIso);
        }
        await drainExpiredInboxItems(f.env, INBOX_TTL_HOURS, { nowMs: nowMs + 60_000 });
        breakReads = true;
        const run = await bridgeInboxAlerts(f.env);
        assert.equal(run.repeats, 1, `${failure}: the repeat is still counted`);
        assert.equal(created.length, 1, failure);
      } finally {
        f.db.close();
      }
    }
  });

  it("records a later same-millisecond expiry open after a resolve", async () => {
    const f = createRealStateFixture();
    (f.env as { ALERTS_TO_PAPERCLIP?: string }).ALERTS_TO_PAPERCLIP = "health-only";
    const nowMs = Date.now();
    await f.state.enqueueItem({ id: "same-ms-72h", source: "github", title: "Older notice", body: "stale", target: "inbox" });
    await f.state.enqueueItem({ id: "same-ms-60h", source: "github", title: "Later notice", body: "stale", target: "inbox" });
    f.setCreatedAt("same-ms-72h", new Date(nowMs - 72 * 3600 * 1000).toISOString());
    f.setCreatedAt("same-ms-60h", new Date(nowMs - 60 * 3600 * 1000).toISOString());

    try {
      const first = await drainExpiredInboxItems(f.env, 66, { nowMs });
      const second = await drainExpiredInboxItems(f.env, 66, { nowMs });
      const third = await drainExpiredInboxItems(f.env, 48, { nowMs });
      assert.deepEqual([first.drained, second.drained, third.drained], [1, 0, 1]);

      const summary = await f.state.getSummary();
      assert.equal(summary.inboxExpiredRecent, 1);
      const ops = f.db.prepare(
        "SELECT op, event_id FROM alert_events WHERE source_key LIKE '%inbox-expired-ttl%' ORDER BY seq",
      ).all() as Array<{ op: string; event_id: string }>;
      assert.deepEqual(ops.map((r) => r.op), ["open", "resolve", "open"]);
      assert.equal(new Set(ops.map((r) => r.event_id)).size, 3);
    } finally {
      f.db.close();
    }
  });
});
