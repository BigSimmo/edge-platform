import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { handleMcp } from "../src/mcp.ts";
import { EdgeHubState } from "../src/state.ts";
import { handleDashboardRoute } from "../src/dashboard.ts";
import { collectHealth, renderHealthHtml } from "../src/health.ts";
import { buildEstateHealthSummary, classifyMonitor, observedMonitorStatus } from "../src/estateHealth.ts";
import { CLIENT_TOOL_ALLOWLISTS } from "../src/clientPolicy.ts";
import type { Env } from "../src/types.ts";

type Tool = { name: string; annotations?: Record<string, unknown>; description?: string };
type Summary = {
  ok: boolean;
  status: string;
  generatedAt: string;
  monitors: { total: number; up: number; degraded: number; down: number; unknown: number; maxLatencyMs: number | null; avgLatencyMs: number | null; targets: Array<{ target: string; status: string; latencyMs: number }> };
  inbox: { known: boolean; total: number | null; pending: number | null; delivered: number | null; acked: number | null; expired: number | null; queuedWithFailedAttempts: number | null; byTarget: Record<string, Record<string, number>> | null };
  alertEvents: { known: boolean; pending: number | null };
  queues: { deadLetter: string; depthAvailable: boolean; intakeBacklog: number | null; deadLetterBacklog: number | null; note: string };
  problems: string[];
};

const TEST_CHECKIN_BEARER = "h".repeat(36);
const TEST_CHECKIN_HASH = createHash("sha256").update(TEST_CHECKIN_BEARER).digest("hex");

function createRealStateFixture() {
  const db = new DatabaseSync(":memory:");
  let state!: EdgeHubState;
  const env = {
    HUB_STATE: {
      idFromName: () => "primary" as unknown as DurableObjectId,
      get: () => state as unknown as DurableObjectStub,
    },
    EDGE_HUB_TOKEN: "test-edge-hub-token",
    HUB_CHECKIN_KEYS: JSON.stringify({ "hermes-cloud": TEST_CHECKIN_HASH }),
  } as unknown as Env;
  const ctx = {
    blockConcurrencyWhile(fn: () => Promise<void>) {
      return fn();
    },
    storage: {
      sql: {
        exec(query: string, ...args: (string | number | null)[]) {
          if (!args.length && /CREATE TABLE/.test(query)) {
            db.exec(query);
            return;
          }
          const rows = db.prepare(query).all(...args);
          return { toArray: () => rows, one: () => rows[0] };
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
  return { db, env, state };
}

async function rpc(env: Env, client: string | undefined, method: string, params?: unknown) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: "Bearer test-edge-hub-token",
  };
  if (client) headers["x-edge-client-id"] = client;
  const resp = await handleMcp(
    new Request("https://edge.joshsimpson.me/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }),
    env,
  );
  return (await resp.json()) as { result?: { tools?: Tool[]; content?: Array<{ text: string }>; isError?: boolean }; error?: { code: number; message: string } };
}

async function listAll(env: Env): Promise<Map<string, Tool>> {
  const all = new Map<string, Tool>();
  for (const client of ["pc-operator", "grok", "dot", "anonymous"]) {
    const out = await rpc(env, client, "tools/list");
    for (const t of out.result?.tools ?? []) all.set(t.name, t);
  }
  const checkinResp = await handleMcp(
    new Request("https://edge.joshsimpson.me/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TEST_CHECKIN_BEARER}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    env,
  );
  const checkinJson = (await checkinResp.json()) as { result?: { tools?: Tool[] } };
  for (const t of checkinJson.result?.tools ?? []) all.set(t.name, t);
  return all;
}

async function summary(env: Env, client = "grok"): Promise<Summary> {
  const out = await rpc(env, client, "tools/call", { name: "estate_health_summary", arguments: {} });
  assert.ok(out.result?.content?.[0], JSON.stringify(out));
  assert.notEqual(out.result?.isError, true, out.result?.content?.[0]?.text);
  return JSON.parse(out.result!.content![0].text) as Summary;
}

const probe = (target: string, ok: boolean, latencyMs = 100) => ({
  target,
  url: "https://" + target + ".example.test/health",
  ok,
  code: ok ? 200 : 503,
  latencyMs,
  error: ok ? null : "HTTP 503",
});

const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];

const EXPECTED: Record<string, [boolean, boolean, boolean, boolean]> = {
  // [readOnly, destructive, idempotent, openWorld]
  edge_status: [true, false, true, true],
  edge_brief: [true, false, true, true],
  edge_command_digest: [true, false, true, true],
  edge_checkin: [false, false, true, false],
  estate_health_summary: [true, false, true, false],
  edge_monitor_check: [false, false, false, true],
  edge_browser_markdown: [true, false, true, true],
  edge_inbox_enqueue: [false, false, false, false],
  edge_inbox_list: [true, false, true, false],
  edge_workflow_start: [false, false, false, true],
  edge_pc_cmd_enqueue: [false, false, false, true],
  edge_workflow_status: [true, false, true, false],
  edge_ai_gateway_info: [true, false, true, false],
  edge_backups_list: [true, false, true, false],
  edge_paperclip_backup_check: [true, false, true, false],
  edge_ops_query: [true, false, true, false],
  edge_watcher_list: [true, false, true, false],
  edge_watcher_check: [false, false, false, true],
  edge_share_create: [false, false, false, false],
  edge_share_revoke: [false, true, true, false],
  edge_webhook_effect_status: [true, false, true, false],
  mail_outlook_search: [true, false, true, true],
  search_everywhere: [true, false, true, true],
  patient_lookup: [true, false, true, false],
};

describe("MCP tool annotations", () => {
  it("every registered tool carries all four boolean annotation hints", async () => {
    const { env } = createRealStateFixture();
    const tools = await listAll(env);
    assert.ok(tools.size >= 23, "expected all tools, got " + tools.size);
    for (const [name, tool] of tools) {
      assert.ok(tool.annotations, name + " has no annotations");
      for (const h of HINTS) assert.equal(typeof tool.annotations![h], "boolean", name + "." + h);
      assert.deepEqual(Object.keys(tool.annotations!).sort(), [...HINTS].sort(), name + " annotation keys");
      if (tool.annotations!.readOnlyHint === true) assert.equal(tool.annotations!.destructiveHint, false, name + " read-only but destructive");
    }
  });

  it("annotations match each tool's actual behaviour", async () => {
    const { env } = createRealStateFixture();
    const tools = await listAll(env);
    for (const [name, [ro, de, idem, ow]] of Object.entries(EXPECTED)) {
      const t = tools.get(name);
      assert.ok(t, "missing tool " + name);
      assert.deepEqual(
        [t!.annotations!.readOnlyHint, t!.annotations!.destructiveHint, t!.annotations!.idempotentHint, t!.annotations!.openWorldHint],
        [ro, de, idem, ow],
        name,
      );
    }
    // edge_pc_readonly_cmd is hidden until ENABLE_READONLY_PC_CMD; check it directly when visible.
    const ro = tools.get("edge_pc_readonly_cmd");
    if (ro) assert.equal(ro.annotations!.readOnlyHint, true);
  });
});

describe("estate_health_summary", () => {
  it("is allowlisted for every client profile as a base read tool", () => {
    for (const [client, list] of Object.entries(CLIENT_TOOL_ALLOWLISTS)) {
      assert.equal(list.has("estate_health_summary"), list.has("edge_status"), client);
    }
  });

  it("classifies stored monitor rows using the monitor's 2-failure down rule", () => {
    assert.equal(classifyMonitor({ last_ok: 1, consecutive_failures: 0 }), "up");
    assert.equal(classifyMonitor({ last_ok: 0, consecutive_failures: 1 }), "degraded");
    assert.equal(classifyMonitor({ last_ok: 0, consecutive_failures: 2 }), "down");
    assert.equal(classifyMonitor({ last_ok: 0, consecutive_failures: 0 }), "unknown");
  });

  it("does not count an old relay result as current availability or latency", async () => {
    const { env, state } = createRealStateFixture();
    const nowMs = Date.parse("2026-12-18T03:10:00Z");
    const current = new Date(nowMs - 60_000).toISOString();
    const sample = (target: string, at: string, ms: number) => ({
      target, last_ok: 1, last_code: 200, last_latency_ms: ms, consecutive_failures: 0, last_checked_at: at,
    });
    const monitors = [
      ...Array.from({ length: 7 }, (_, i) => sample("service-" + i, current, 20)),
      sample("crosswalk-relay", "2026-12-17T22:15:30Z", 800),
    ];
    const original = await state.getSummary();
    (state as unknown as { getSummary: () => Promise<unknown> }).getSummary = async () => ({ ...original, monitors });
    const report = await buildEstateHealthSummary(env, { nowMs });
    assert.equal(report.status, "ok");
    assert.equal(report.ok, true);
    assert.equal(report.monitors.total, 8);
    assert.equal(report.monitors.active, 7);
    assert.equal(report.monitors.retired, 1);
    assert.equal(report.monitors.up, 7);
    assert.equal(report.monitors.down, 0);
    assert.equal(report.monitors.stale, 0);
    assert.equal(report.monitors.maxLatencyMs, 20);
    assert.equal(report.monitors.targets.at(-1)?.status, "retired");
    assert.equal(report.monitors.targets.at(-1)?.lastCode, 200);

    monitors[0].last_checked_at = "2026-12-17T22:15:30Z";
    const overdue = await buildEstateHealthSummary(env, { nowMs });
    assert.equal(overdue.status, "degraded");
    assert.equal(overdue.monitors.stale, 1);
    assert.deepEqual(overdue.problems, ["monitor service-0 stale"]);
    const health = await collectHealth(env, { nowMs });
    assert.equal(health.monitors.at(-1)?.status, "retired");
    assert.equal(health.monitors[0].status, "stale");
    assert.equal(health.ok, false);
    assert.ok(health.problems.includes("monitor service-0 stale"));
    assert.match(await renderHealthHtml(health).text(), /Monitor service-0[^\n]*stale/);
    monitors.splice(0, 7);
    monitors[0].last_checked_at = current;
    monitors[0].last_ok = 0;
    monitors[0].consecutive_failures = 10;
    const archived = await buildEstateHealthSummary(env, { nowMs });
    assert.equal(archived.status, "empty");
    assert.equal(archived.monitors.active, 0);
    assert.equal(archived.monitors.maxLatencyMs, null);
    assert.deepEqual(archived.problems, []);
  });

  it("agrees on stale PC and retired observations across the dashboard and read-only health routes", async () => {
    const { env, state } = createRealStateFixture();
    const original = await state.getSummary();
    const row = {
      last_ok: 1, last_code: 200, last_latency_ms: 30,
      consecutive_failures: 0, last_checked_at: new Date(Date.now() - 3_600_000).toISOString(),
    };
    const monitors = [{ ...row, target: "pc-watch" }, { ...row, target: "crosswalk-relay" }];
    (state as unknown as { getSummary: () => Promise<unknown> }).getSummary = async () => ({ ...original, monitors });
    const get = (path: string) => {
      const url = new URL(path, "https://test.invalid");
      const req = new Request(url, { headers: { authorization: "Bearer " + env.EDGE_HUB_TOKEN } });
      return handleDashboardRoute(req, env, url);
    };
    const overview = await get("/dashboard-api/overview");
    assert.equal(overview.status, 200);
    const body = await overview.json() as { summary: { monitors: { observedStatus: string }[] } };
    assert.deepEqual(body.summary.monitors.map(m => m.observedStatus), ["stale", "retired"]);
    const report = await get("/dashboard-api/health");
    assert.equal(report.status, 200);
    const health = await report.json() as { pc: { status: string }, monitors: { status: string }[] };
    assert.deepEqual(health.monitors.map(m => m.status), ["stale", "retired"]);
    assert.equal(health.pc.status, "stale");
    const out = await rpc(env, "pc-operator", "tools/call", { name: "edge_status", arguments: {} });
    const status = JSON.parse(out.result!.content![0].text);
    assert.deepEqual(status.monitors.map((m: { observedStatus: string }) => m.observedStatus), ["stale", "retired"]);
    assert.equal(status.health.pc.status, "stale");
    assert.ok(!status.health.problems.includes("PC observation stale"), "a quiet PC is shown, not counted as a fault");
    const html = await get("/dashboard/health");
    assert.equal(html.status, 200);
    const markup = await html.text();
    assert.match(markup, /Monitor pc-watch[^\n]*stale/);
    assert.match(markup, /Monitor crosswalk-relay[^\n]*retired/);
  });

  it("distinguishes stale evidence, future timestamps and a current outage", () => {
    const now = Date.parse("2026-12-18T03:10:00Z");
    const failure = { last_ok: 0, consecutive_failures: 2 };
    const check = (time: string) => observedMonitorStatus({ ...failure, last_checked_at: time }, now);
    assert.equal(check("2026-12-18T02:55:00.000Z"), "down");
    assert.equal(check("2026-12-18T02:54:59.999Z"), "stale");
    for (const value of ["", "0", "invalid", "2026-12-18T03:11:00Z"]) assert.equal(check(value), "unknown");
  });

  it("empty state: no monitors and no inbox items", async () => {
    const { env } = createRealStateFixture();
    const s = await summary(env);
    assert.equal(s.status, "empty");
    assert.equal(s.ok, true);
    assert.equal(s.monitors.total, 0);
    assert.equal(s.monitors.maxLatencyMs, null);
    assert.equal(s.inbox.known, true);
    assert.equal(s.inbox.total, 0);
    assert.equal(s.inbox.pending, 0);
    assert.equal(s.queues.deadLetter, "josh-edge-intake-failed");
    assert.equal(s.queues.depthAvailable, false);
    assert.equal(s.queues.intakeBacklog, null);
    assert.equal(s.queues.deadLetterBacklog, null);
    assert.ok(!Number.isNaN(Date.parse(s.generatedAt)));
    assert.deepEqual(s.problems, []);
  });

  it("reads optional queue metrics bindings and fails safe when absent, invalid, or throwing", async () => {
    const f = createRealStateFixture();
    const bothEnv = {
      ...f.env,
      INTAKE_QUEUE: { metrics: async () => ({ backlogCount: 4 }) },
      RECOVERY_QUEUE: { metrics: async () => ({ backlogCount: 1 }) },
    } as unknown as Env;
    const both = await summary(bothEnv);
    assert.equal(both.queues.depthAvailable, true);
    assert.equal(both.queues.intakeBacklog, 4);
    assert.equal(both.queues.deadLetterBacklog, 1);

    const partialEnv = {
      ...f.env,
      INTAKE_QUEUE: { metrics: async () => ({ backlogCount: 0 }) },
      RECOVERY_QUEUE: { metrics: async () => { throw new Error("secret queue error"); } },
    } as unknown as Env;
    const partial = await summary(partialEnv);
    assert.equal(partial.queues.depthAvailable, true);
    assert.equal(partial.queues.intakeBacklog, 0);
    assert.equal(partial.queues.deadLetterBacklog, null);
    assert.ok(!JSON.stringify(partial).includes("secret queue error"));

    const invalidEnv = {
      ...f.env,
      INTAKE_QUEUE: { metrics: async () => ({ backlogCount: -1 }) },
      RECOVERY_QUEUE: { metrics: async () => ({ backlogCount: 1.5 }) },
    } as unknown as Env;
    const invalid = await summary(invalidEnv);
    assert.equal(invalid.queues.depthAvailable, false);
    assert.equal(invalid.queues.intakeBacklog, null);
    assert.equal(invalid.queues.deadLetterBacklog, null);

    const tools = await listAll(f.env);
    const desc = tools.get("estate_health_summary")?.description ?? "";
    assert.match(desc, /metrics\(\)/);
    assert.doesNotMatch(desc, /not readable from the Worker/);
  });

  it("happy path: all monitors up, inbox counts by status and target", async () => {
    const f = createRealStateFixture();
    await f.state.updateMonitorResult(probe("paperclip-hub", true, 120));
    await f.state.updateMonitorResult(probe("mail-mcp", true, 80));
    await f.state.enqueueItem({ id: "q1", source: "github", title: "a", body: "a", target: "inbox" });
    await f.state.enqueueItem({ id: "q2", source: "github", title: "b", body: "b", target: "paperclip" });
    await f.state.enqueueItem({ id: "d1", source: "github", title: "c", body: "c", target: "paperclip" });
    await f.state.markDelivered("d1", "r1");
    await f.state.enqueueItem({ id: "a1", source: "github", title: "d", body: "d", target: "inbox" });
    await f.state.ackItem("a1");

    const s = await summary(f.env);
    assert.equal(s.status, "ok");
    assert.equal(s.ok, true);
    assert.deepEqual([s.monitors.total, s.monitors.up, s.monitors.degraded, s.monitors.down], [2, 2, 0, 0]);
    assert.equal(s.monitors.maxLatencyMs, 120);
    assert.equal(s.monitors.avgLatencyMs, 100);
    assert.equal(s.inbox.total, 4);
    assert.equal(s.inbox.pending, 2);
    assert.equal(s.inbox.delivered, 1);
    assert.equal(s.inbox.acked, 1);
    assert.equal(s.inbox.expired, 0);
    assert.equal(s.inbox.queuedWithFailedAttempts, 0);
    assert.equal(s.inbox.byTarget?.paperclip?.queued, 1);
    assert.equal(s.alertEvents.known, true);
    assert.deepEqual(s.problems, []);
  });

  it("degraded and down states, and failed delivery attempts", async () => {
    const f = createRealStateFixture();
    await f.state.updateMonitorResult(probe("paperclip-hub", true));
    await f.state.updateMonitorResult(probe("mail-mcp", false));
    let s = await summary(f.env);
    assert.equal(s.status, "degraded");
    assert.equal(s.ok, false);
    assert.equal(s.monitors.degraded, 1);
    assert.equal(s.monitors.targets.find((t) => t.target === "mail-mcp")?.status, "degraded");

    await f.state.updateMonitorResult(probe("mail-mcp", false));
    s = await summary(f.env);
    assert.equal(s.status, "degraded");
    assert.equal(s.monitors.targets.find((t) => t.target === "mail-mcp")?.status, "degraded");

    await f.state.updateMonitorResult(probe("mail-mcp", false));
    s = await summary(f.env);
    assert.equal(s.status, "down");
    assert.equal(s.monitors.down, 1);
    assert.ok(s.problems.some((p) => p.includes("mail-mcp down")));

    await f.state.enqueueItem({ id: "f1", source: "github", title: "x", body: "x", target: "paperclip" });
    await f.state.markAttemptFailed("f1", "delivery failed");
    s = await summary(f.env);
    assert.equal(s.inbox.queuedWithFailedAttempts, 1);
  });

  it("is strictly read-only: repeated calls leave stored state unchanged", async () => {
    const f = createRealStateFixture();
    await f.state.updateMonitorResult(probe("paperclip-hub", false));
    await f.state.enqueueItem({ id: "q1", source: "github", title: "a", body: "a", target: "inbox" });
    const dump = () =>
      JSON.stringify([
        f.db.prepare("SELECT * FROM monitor_state").all(),
        f.db.prepare("SELECT * FROM inbox_items").all(),
        f.db.prepare("SELECT * FROM alert_events").all(),
      ]);
    const before = dump();
    const a = await summary(f.env);
    const b = await summary(f.env);
    assert.equal(dump(), before);
    assert.deepEqual({ ...a, generatedAt: "" }, { ...b, generatedAt: "" });
  });

  it("reports unavailable without leaking error text when hub state fails", async () => {
    const f = createRealStateFixture();
    (f.state as unknown as { getSummary: () => Promise<unknown> }).getSummary = async () => {
      throw new Error("secret password=hunter2");
    };
    const s = await summary(f.env);
    assert.equal(s.status, "unavailable");
    assert.equal(s.ok, false);
    assert.ok(!JSON.stringify(s).includes("hunter2"));
  });

  it("falls back to summary counters for state stubs without grouped counts", async () => {
    const stub = {
      async getSummary() {
        return { inboxQueued: 3, inboxDelivered: 1, inboxAcked: 0, monitors: [], recentWebhooks: [], recentEmails: [], backupCount: 0 };
      },
    };
    const env = {
      HUB_STATE: { idFromName: () => "primary", get: () => stub },
      EDGE_HUB_TOKEN: "test-edge-hub-token",
    } as unknown as Env;
    const s = await summary(env);
    assert.equal(s.inbox.pending, 3);
    assert.equal(s.inbox.delivered, 1);
    assert.equal(s.inbox.expired, null);
    assert.equal(s.status, "ok");
  });
});
