import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { drainExpiredInboxItems, runMonitorCycle } from "../src/monitor.ts";
import { bridgeInboxAlerts } from "../src/alertBridge.ts";
import { buildExpiredInboxAlert, buildGithubAlertEvent, buildMonitorAlertEvent } from "../src/alertEvents.ts";
import { flushPaperclipInbox } from "../src/monitor.ts";
import { collectHealth, evaluateHealthAlerts, renderHealthHtml } from "../src/health.ts";
import { EdgeHubState } from "../src/state.ts";
import { handleWebhook } from "../src/webhooks.ts";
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

  const fixture = {
    db, env, oauthKv, state, setCreatedAt, getRow,
    /** Simulates the deploy-time cutover: rows queued so far (with webhook provenance) become durable legacy events. */
    reinit() {
      db.exec("DELETE FROM legacy_cutover");
      state = new EdgeHubState(ctx, env);
      fixture.state = state;
    },
  };
  return fixture;
}


interface Call { method: string; path: string; body: any }

function paperclipStub(calls: Call[], agents: unknown[] = [], opts: { loseFirstCreateResponse?: boolean; honourIdempotency?: boolean } = {}) {
  const byKey = new Map<string, { id: string; identifier: string }>();
  let n = 0;
  const created: Array<{ id: string; identifier: string; description: string; status: string }> = [];
  return {
    async fetch(url: string, init: RequestInit = {}) {
      const path = new URL(url).pathname;
      const method = init.method || "GET";
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method, path, body });
      if (method === "GET" && path.endsWith("/agents")) return Response.json(agents);
      if (method === "POST" && path.endsWith("/issues")) {
        const key = typeof body?.idempotencyKey === "string" ? body.idempotencyKey : null;
        if (opts.honourIdempotency && key && byKey.has(key)) return Response.json(byKey.get(key), { status: 201 });
        const id = `iss-${++n}`;
        created.push({ id, identifier: `JOSA-${900 + n}`, description: body?.description ?? "", status: "todo" });
        if (key) byKey.set(key, { id, identifier: `JOSA-${900 + n}` });
        if (opts.loseFirstCreateResponse && n === 1) throw new Error("connection reset");
        return Response.json({ id, identifier: `JOSA-${900 + n}` }, { status: 201 });
      }
      if (method === "GET" && path.endsWith("/issues")) return Response.json(created);
      const one = /\/api\/issues\/([^/]+)$/.exec(path);
      if (one && method === "GET") return Response.json(created.find((c) => c.id === one[1]) ?? { status: "todo" });
      if (one && method === "PATCH") {
        const c = created.find((x) => x.id === one[1]);
        if (c) c.status = body?.status;
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    },
  } as unknown as Fetcher;
}

const REPO = { full_name: "BigSimmo/repo-a" };
const wf = (conclusion: string, branch = "main", extra: Record<string, unknown> = {}) => ({
  action: "completed", repository: REPO,
  workflow_run: { id: 77, workflow_id: 5, name: "CI", status: "completed", conclusion, head_branch: branch, ...extra },
});

describe("JOSA-653 structured alert events", () => {
  it("builds events only from validated fields; non-main and foreign repos are ignored", () => {
    const env = {} as Env;
    const fail = buildGithubAlertEvent(env, "workflow_run", wf("failure"), "gh:1")!;
    assert.equal(fail.op, "open");
    assert.equal(fail.sourceKey, "ci:bigsimmo/repo-a:workflow_run:wf5:main");
    const ok = buildGithubAlertEvent(env, "workflow_run", wf("success"), "gh:2")!;
    assert.equal(ok.op, "resolve");
    assert.equal(ok.sourceKey, fail.sourceKey);
    assert.equal(buildGithubAlertEvent(env, "workflow_run", wf("failure", "feature-x"), "gh:3"), null);
    assert.equal(buildGithubAlertEvent(env, "workflow_run", { ...wf("failure"), repository: { full_name: "evil/repo" } }, "gh:4"), null);
    // free text never reaches the payload
    const sneaky = buildGithubAlertEvent(env, "workflow_run", wf("failure", "main", { name: "patient John Smith MRN 1234567 secret" }), "gh:5")!;
    assert.ok(!/1234567/.test(JSON.stringify(sneaky)));
    // two security alerts of one kind in one repo stay distinct; resolved_by_push recovers
    const a = buildGithubAlertEvent(env, "dependabot_alert", { action: "created", repository: REPO, alert: { number: 7 } }, "gh:6")!;
    const b = buildGithubAlertEvent(env, "dependabot_alert", { action: "created", repository: REPO, alert: { number: 8 } }, "gh:7")!;
    assert.notEqual(a.sourceKey, b.sourceKey);
    const r = buildGithubAlertEvent(env, "code_scanning_alert", { action: "resolved_by_push", repository: REPO, alert: { number: 9 } }, "gh:8")!;
    assert.equal(r.op, "resolve");
    assert.equal(buildMonitorAlertEvent("paperclip-hub", "down_alert", 3, "1")!.sourceKey, buildMonitorAlertEvent("paperclip-hub", "recovered_alert", 0, "2")!.sourceKey);
    assert.equal(buildExpiredInboxAlert(2, 1, true).sourceKey, "cloud-health:inbox-expired-ttl");
    assert.equal(buildExpiredInboxAlert(2, 1, false).sourceKey, "inbox-expired-ttl");
  });

  it("events are idempotent by id and a resolve is only kept while the source is open", async () => {
    const f = createRealStateFixture();
    const env = {} as Env;
    const fail = buildGithubAlertEvent(env, "workflow_run", wf("failure"), "gh:1")!;
    const ok = buildGithubAlertEvent(env, "workflow_run", wf("success"), "gh:2")!;
    assert.equal((await f.state.recordAlertEvent(ok)).inserted, false);
    assert.equal((await f.state.recordAlertEvent(fail)).inserted, true);
    assert.equal((await f.state.recordAlertEvent(fail)).inserted, false);
    assert.equal((await f.state.recordAlertEvent(ok)).inserted, true);
  });
});

async function seedFail(f: ReturnType<typeof createRealStateFixture>, id: string, repo = "BigSimmo/repo-a", workflow = "CI", eventType = "workflow_run.failure", cutover = true) {
  await f.state.enqueueItem({ id, source: "github", title: `[github] workflow_run.failure on ${repo}`, body: "inbox text is never trusted", target: "inbox" });
  f.db.prepare("INSERT INTO webhook_events (id, received_at, source, event_type, accepted, reason, summary) VALUES (?, ?, 'github', ?, 1, 'queued', ?)")
    .run(id, new Date().toISOString(), eventType, `${workflow} | repo=${repo} | https://github.com/${repo}/actions/runs/1`);
  if (cutover) f.reinit();
}

describe("JOSA-653 bridge", () => {
  it("imports queued webhook items, creates one issue per source, repeats are local, acks after confirmation", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, [{ id: "agent-hc", name: "hermes-cloud" }]);
    await seedFail(f, "a1");
    await seedFail(f, "a2");
    await seedFail(f, "b1", "BigSimmo/repo-b");
    await f.state.enqueueItem({ id: "forged", source: "client", title: "[github] workflow_run.failure on BigSimmo/repo-a", body: "x", target: "inbox" });
    const r = await bridgeInboxAlerts(f.env);
    assert.equal(r.pending, 3);
    assert.equal(r.created, 2);
    assert.equal(r.repeats, 1);
    assert.equal(r.acked, 3);
    assert.equal(f.getRow("forged")?.status, "queued"); // no webhook provenance
    const creates = calls.filter((c) => c.method === "POST" && c.path.endsWith("/issues"));
    assert.equal(creates.length, 2);
    assert.equal(creates[0].body.assigneeAgentId, "agent-hc");
    assert.equal(calls.filter((c) => c.path.endsWith("/comments")).length, 0);
    // second tick: nothing new
    const r2 = await bridgeInboxAlerts(f.env);
    assert.equal(calls.filter((c) => c.method === "POST" && c.path.endsWith("/issues")).length, 2);
    assert.equal(r2.created + r2.closed + r2.failed, 0);
  });

  it("gives new alert tasks to OpenClaw Cloud first, whatever order Paperclip lists agents in", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, [{ id: "agent-hc", name: "hermes-cloud" }, { id: "agent-oc", name: "OpenClaw-Cloud" }]);
    await seedFail(f, "a1");
    await bridgeInboxAlerts(f.env);
    const creates = calls.filter((c) => c.method === "POST" && c.path.endsWith("/issues"));
    assert.deepEqual(creates.map((c) => c.body.assigneeAgentId), ["agent-oc"]);
  });

  it("closes on a structured recovery and never creates a duplicate on retry after a lost create response", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, [], { loseFirstCreateResponse: true });
    const env = {} as Env;
    await f.state.recordAlertEvent(buildGithubAlertEvent(env, "workflow_run", wf("failure"), "gh:1")!);
    const r1 = await bridgeInboxAlerts(f.env);
    assert.equal(r1.failed, 1);
    const r2 = await bridgeInboxAlerts(f.env); // reconciles by intent marker instead of creating again
    assert.equal(r2.created, 1);
    assert.equal(calls.filter((c) => c.method === "POST" && c.path.endsWith("/issues")).length, 1);
    await f.state.recordAlertEvent(buildGithubAlertEvent(env, "workflow_run", wf("success"), "gh:2")!);
    const r3 = await bridgeInboxAlerts(f.env);
    assert.equal(r3.closed, 1);
    assert.equal(calls.find((c) => c.method === "PATCH")?.body.status, "done");
  });

  it("is oldest-first, defers later events for a source while an earlier one is unresolved, and leaves rows queued on failure", async () => {
    const f = createRealStateFixture();
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => new Response("nope", { status: 500 }) } as unknown as Fetcher;
    const env = {} as Env;
    await seedFail(f, "a1");
    await f.state.recordAlertEvent(buildGithubAlertEvent(env, "workflow_run", wf("success"), "gh:ok")!).catch(() => {});
    const r = await bridgeInboxAlerts(f.env);
    assert.equal(r.failed, 1);
    assert.equal(r.acked, 0);
    assert.equal(f.getRow("a1")?.status, "queued");
  });

  it("is a local dry run (no remote calls) when the flag is off", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, []);
    await seedFail(f, "a1");
    const r = await bridgeInboxAlerts(f.env);
    assert.equal(r.dryRun, true);
    assert.equal(r.pending, 1);
    assert.equal(calls.length, 0);
    assert.equal(f.getRow("a1")?.status, "queued");
  });
});

describe("JOSA-653 48h drain keeps alerts and supports dry run", () => {
  it("never drains rows behind a pending alert, pages past them, and reports a dry-run count", async () => {
    const f = createRealStateFixture();
    const old = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
    await seedFail(f, "old-fail");
    await f.state.enqueueItem({ id: "old-noise", source: "github", title: "[github] push on BigSimmo/repo-a", body: "x", target: "inbox" });
    for (const id of ["old-fail", "old-noise"]) f.setCreatedAt(id, old);
    const dry = await drainExpiredInboxItems(f.env, 48, { dryRun: true, limit: 1 });
    assert.deepEqual([dry.drained, dry.protected, dry.dryRun], [1, 1, true]);
    assert.equal(f.getRow("old-noise")?.status, "queued");
    const real = await drainExpiredInboxItems(f.env, 48, { limit: 1 });
    assert.equal(real.drained, 1);
    assert.equal(f.getRow("old-noise")?.status, "expired_ttl");
    assert.equal(f.getRow("old-fail")?.status, "queued");
  });
});

describe("JOSA-653 email body boundary", () => {
  it("never sends an email body to Paperclip, including previously queued mail", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, []);
    await f.state.enqueueItem({ id: "em_old", source: "email", title: "Lunch plans", body: "SECRET BODY TEXT here", target: "paperclip" });
    await flushPaperclipInbox(f.env);
    const create = calls.find((c) => c.method === "POST" && c.path.endsWith("/issues"));
    assert.ok(create);
    assert.ok(!JSON.stringify(create!.body).includes("SECRET BODY TEXT"));
  });
});

describe("JOSA-653 health", () => {
  it("opens once after >30 min in error, never repeats on unchanged samples, resolves once on recovery", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    let agents: unknown[] = [
      { id: "1", name: "hermes-cloud", status: "idle", lastHeartbeatAt: new Date().toISOString() },
      { id: "2", name: "claude-local", status: "error" },
    ];
    const stub = paperclipStub(calls, agents);
    (f.env as any).PAPERCLIP_SERVICE = stub;
    const t0 = Date.now();
    const first = await collectHealth(f.env, { nowMs: t0, persist: true });
    assert.equal(first.agents.inError, 1);
    assert.equal(first.pc.status, "unknown");
    let run = await evaluateHealthAlerts(f.env, first, t0);
    assert.deepEqual(run.raised, []);
    const exactly30 = await collectHealth(f.env, { nowMs: t0 + 30 * 60000, persist: true });
    run = await evaluateHealthAlerts(f.env, exactly30, t0 + 30 * 60000);
    assert.deepEqual(run.raised, []); // strict threshold
    const later = await collectHealth(f.env, { nowMs: t0 + 31 * 60000, persist: true });
    run = await evaluateHealthAlerts(f.env, later, t0 + 31 * 60000);
    assert.deepEqual(run.raised, ["health:agent:claude-local"]);
    for (let i = 0; i < 3; i++) {
      const s = await collectHealth(f.env, { nowMs: t0 + (40 + i) * 60000, persist: true });
      run = await evaluateHealthAlerts(f.env, s, t0 + (40 + i) * 60000);
      assert.deepEqual(run.raised, []);
    }
    const b1 = await bridgeInboxAlerts(f.env);
    const b2 = await bridgeInboxAlerts(f.env);
    assert.equal(b1.created, 1);
    assert.equal(b2.created, 0);
    assert.equal(calls.filter((c) => c.path.endsWith("/issues") && c.method === "POST").length, 1);
    assert.equal(calls.filter((c) => c.path.endsWith("/comments") && c.method === "POST").length, 0);
  });

  it("reports a fresh but undersized encrypted backup as unhealthy without calling it stale", async () => {
    const f = createRealStateFixture();
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub([], []);
    const nowMs = Date.now();
    (f.env as any).PAPERCLIP_BACKUPS_R2 = {
      async list() {
        return { objects: [{ key: "daily/paperclip-cloud-20261231-030000.tar.gz.age", uploaded: new Date(nowMs), size: 109 }], truncated: false };
      },
    };
    const r = await collectHealth(f.env, { nowMs });
    assert.equal(r.backup.problem, "too_small");
    assert.equal(r.backup.stale, false);
    assert.equal(r.backup.ok, false);
    assert.ok(r.problems.some((problem) => problem.includes("backup") && problem.includes("small")));
    assert.equal(r.ok, false);
  });

  it("keeps the error start (no TTL) and flags backlog and a stale backup using raw ages", async () => {
    const f = createRealStateFixture();
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub([], []);
    const nowMs = Date.now();
    (f.env as any).PAPERCLIP_BACKUPS_R2 = {
      async list() {
        return { objects: [{ key: "daily/paperclip-cloud-20261231-030000.tar.gz.age", uploaded: new Date(nowMs - (36 * 3600 * 1000 + 1000)), size: 100 }], truncated: false };
      },
    };
    for (let i = 0; i < 51; i++) await f.state.enqueueItem({ id: `q${i}`, source: "x", title: "t", body: "b", target: "inbox" });
    const r = await collectHealth(f.env, { nowMs });
    assert.equal(r.inbox.overLimit, true);
    assert.equal(r.backup.stale, true);
    assert.equal(r.ok, false);
  });

  it("exposes only stable error codes for upstream failures", async () => {
    const f = createRealStateFixture();
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => { throw new Error("db password=hunter2 at 10.0.0.5"); } } as unknown as Fetcher;
    const r = await collectHealth(f.env);
    assert.equal(r.agents.ok, false);
    assert.match(String(r.agents.error), /^[a-z_0-9]+$/);
    assert.ok(!JSON.stringify(r).includes("hunter2"));
  });
});

describe("JOSA-653 review round 2", () => {
  const env0 = {} as Env;

  it("a concurrent run acting on a stale pending snapshot cannot replay a completed incident", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, []);
    await f.state.recordAlertEvent(buildGithubAlertEvent(env0, "workflow_run", wf("failure"), "gh:1")!);
    await f.state.recordAlertEvent(buildGithubAlertEvent(env0, "workflow_run", wf("success"), "gh:2")!);
    const stale = await f.state.listPendingSourceHeads(10); // snapshot taken before another run finishes both
    await bridgeInboxAlerts(f.env);
    await bridgeInboxAlerts(f.env);
    // the stale runner now re-reads under the lease: nothing is pending, so nothing is replayed
    assert.equal(stale.length, 1);
    assert.equal(await f.state.earliestPendingAlertEvent(stale[0].sourceKey), null);
    assert.equal(calls.filter((c) => c.method === "POST" && c.path.endsWith("/issues")).length, 1);
    assert.equal(calls.filter((c) => c.method === "PATCH").length, 1);
  });

  it("a blocked source cannot starve a healthy one behind it", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    const ok = paperclipStub(calls, []);
    (f.env as any).PAPERCLIP_SERVICE = {
      fetch: async (url: string, init: RequestInit = {}) => (/blocked/.test(String(init.body ?? "")) ? new Response("x", { status: 500 }) : (ok as any).fetch(url, init)),
    } as unknown as Fetcher;
    for (let i = 0; i < 500; i++) await f.state.recordAlertEvent({ eventId: `b${i}`, sourceKey: `mon:blocked`, op: "open", kind: "monitor_down", title: "blocked", detail: "blocked", priority: "high" });
    await f.state.recordAlertEvent({ eventId: "h1", sourceKey: "mon:healthy", op: "open", kind: "monitor_down", title: "Healthy source", detail: "d", priority: "high" });
    await bridgeInboxAlerts(f.env, { limit: 100 });
    assert.ok(calls.some((c) => c.method === "POST" && c.body?.title === "Healthy source"));
  });

  it("an unmatched recovery does not ack the inbox row", async () => {
    const f = createRealStateFixture();
    await f.state.enqueueItem({ id: "u1", source: "github", title: "t", body: "b", target: "inbox" });
    await f.state.recordAlertEvent({ eventId: "u-open", sourceKey: "ci:x", op: "open", kind: "ci_failure", title: "t", detail: "d", priority: "high", inboxItemId: "u1" });
    await f.state.finishAlertEvent("u-open", "unmatched");
    assert.equal(f.getRow("u1")?.status, "queued");
    await f.state.finishAlertEvent("u-open", "done"); // already finished: no change
    assert.equal(f.getRow("u1")?.status, "queued");
  });

  it("a monitor transition and its event commit together; a failing event write rolls the state back", async () => {
    const f = createRealStateFixture();
    const probe = (ok: boolean) => ({ target: "paperclip-hub", url: "https://x", ok, status: ok ? "ok" : "down", code: ok ? 200 : 0, latencyMs: 1 }) as any;
    await f.state.updateMonitorResult(probe(false));
    const down = await f.state.updateMonitorResult(probe(false));
    assert.equal(down.transition, "down_alert");
    assert.equal((await f.state.listPendingSourceHeads(10)).length, 1);
    f.db.exec("CREATE TRIGGER boom BEFORE INSERT ON alert_events BEGIN SELECT RAISE(ABORT, 'boom'); END");
    await assert.rejects(f.state.updateMonitorResult(probe(true)));
    f.db.exec("DROP TRIGGER boom");
    const up = await f.state.updateMonitorResult(probe(true));
    assert.equal(up.transition, "recovered_alert"); // not lost: the failed attempt left state unchanged
  });

  it("legacy failures import from webhook-owned data, and a main success resolves them", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, []);
    await seedFail(f, "l1");
    await f.state.enqueueItem({ id: "forgedhook", source: "client", title: "[github] workflow_run.failure on BigSimmo/evil-ish", body: "patient MRN 1234567", target: "inbox" });
    const r = await bridgeInboxAlerts(f.env);
    assert.equal(r.created, 1);
    const create = calls.find((c) => c.method === "POST" && c.path.endsWith("/issues"))!;
    assert.ok(!/inbox text|MRN/.test(JSON.stringify(create.body)));
    const { buildGithubAlertEvents } = await import("../src/alertEvents.ts");
    for (const ev of buildGithubAlertEvents(env0, "workflow_run", wf("success", "master"), "gh:ok")) await f.state.recordAlertEvent(ev);
    const r2 = await bridgeInboxAlerts(f.env);
    assert.equal(r2.closed, 1);
  });

  it("two workflows with the same display name keep separate incidents", () => {
    const a = buildGithubAlertEvent(env0, "workflow_run", wf("failure", "main", { workflow_id: 1 }), "gh:a")!;
    const b = buildGithubAlertEvent(env0, "workflow_run", wf("failure", "main", { workflow_id: 2 }), "gh:b")!;
    assert.notEqual(a.sourceKey, b.sourceKey);
  });

  it("an agent with an unknown status keeps its error timer and does not resolve an open incident", async () => {
    const f = createRealStateFixture();
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    let agents: unknown[] = [{ id: "2", name: "claude-local", status: "error" }];
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json(agents) } as unknown as Fetcher;
    const t0 = Date.now();
    await collectHealth(f.env, { nowMs: t0, persist: true });
    const open = await collectHealth(f.env, { nowMs: t0 + 31 * 60000, persist: true });
    assert.deepEqual((await evaluateHealthAlerts(f.env, open, t0 + 31 * 60000)).raised, ["health:agent:claude-local"]);
    agents = [{ id: "2", name: "claude-local" }]; // status missing
    const unk = await collectHealth(f.env, { nowMs: t0 + 40 * 60000, persist: true });
    assert.deepEqual((await evaluateHealthAlerts(f.env, unk, t0 + 40 * 60000)).resolved, []);
    agents = [{ id: "2", name: "claude-local", status: "error" }];
    const again = await collectHealth(f.env, { nowMs: t0 + 45 * 60000, persist: true });
    assert.ok((again.agents.items[0].errorForMs ?? 0) >= 45 * 60000); // timer survived
  });

  it("a rejected health dependency maps to a fixed code, not exception text", async () => {
    const f = createRealStateFixture();
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub([], []);
    (f.state as any).getSummary = async () => { throw new Error("secret password=hunter2"); };
    const r = await collectHealth(f.env);
    assert.equal(r.ok, false);
    assert.ok(!JSON.stringify(r).includes("hunter2"));
    assert.ok(r.problems.some((p) => p.includes("health_state_unavailable")));
  });

  it("the TTL drain keeps a cutover legacy failure even after its webhook log row is evicted", async () => {
    const f = createRealStateFixture();
    const old = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
    await seedFail(f, "old-fail");
    f.setCreatedAt("old-fail", old);
    f.db.exec("DELETE FROM webhook_events");
    const res = await drainExpiredInboxItems(f.env, 48, {});
    assert.equal(res.drained, 0);
    assert.equal(f.getRow("old-fail")?.status, "queued");
    assert.equal((await f.state.listPendingSourceHeads(10)).length, 1);
  });

  it("a timed-out create cannot duplicate: the retry carries the same idempotency key", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, [], { loseFirstCreateResponse: true, honourIdempotency: true });
    await f.state.recordAlertEvent(buildGithubAlertEvent({} as Env, "workflow_run", wf("failure"), "gh:1")!);
    await bridgeInboxAlerts(f.env);
    // the server commits late and the search cannot see it yet
    const realFetch = (f.env as any).PAPERCLIP_SERVICE.fetch;
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async (u: string, i: RequestInit) => (i?.method || "GET") === "GET" && /issues\?/.test(u) ? Response.json([]) : realFetch(u, i) } as unknown as Fetcher;
    const r = await bridgeInboxAlerts(f.env);
    const posts = calls.filter((c) => c.method === "POST" && c.path.endsWith("/issues"));
    assert.equal(r.created + r.failed >= 1, true);
    assert.ok(posts.length >= 1 && posts.every((p) => p.body.idempotencyKey === posts[0].body.idempotencyKey));
    assert.equal(new Set(posts.map((p) => p.body.idempotencyKey)).size, 1);
  });

  it("a feature-branch failure queued after the cutover is never imported as a legacy alert", async () => {
    const f = createRealStateFixture();
    await seedFail(f, "feat-fail", "BigSimmo/repo-a", "CI", "workflow_run.failure", false); // arrives after the cutover
    assert.equal((await f.state.listPendingSourceHeads(10)).length, 0);
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    const calls: Call[] = [];
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, []);
    const r = await bridgeInboxAlerts(f.env);
    assert.equal(r.created, 0);
    assert.equal(calls.filter((c) => c.method === "POST").length, 0);
  });

  it("a recovery that arrives while nothing else has run still closes the cutover failure", async () => {
    const f = createRealStateFixture();
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    const calls: Call[] = [];
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, []);
    await seedFail(f, "l1");
    const { buildGithubAlertEvents } = await import("../src/alertEvents.ts");
    for (const ev of buildGithubAlertEvents(env0, "workflow_run", wf("success", "main"), "gh:ok")) assert.ok(typeof (await f.state.recordAlertEvent(ev)).inserted === "boolean");
    const r = await bridgeInboxAlerts(f.env);
    assert.equal(r.created, 1);
    assert.equal(r.closed, 1);
  });

  it("a legacy check_suite failure is not auto-matched to an unrelated success and says so", async () => {
    const f = createRealStateFixture();
    await seedFail(f, "cs1", "BigSimmo/repo-a", "GitHub check_suite.failure", "check_suite.failure");
    const heads = await f.state.listPendingSourceHeads(10);
    assert.equal(heads.length, 1);
    assert.ok(heads[0].sourceKey.startsWith("ci-legacy-manual:"));
    assert.ok(/by hand/.test(heads[0].detail));
    const ok = buildGithubAlertEvent(env0, "check_suite", { action: "completed", repository: REPO, check_suite: { id: 9, status: "completed", conclusion: "success", head_branch: "main", app: { id: 15368, name: "GitHub Actions" } } }, "gh:cs-ok")!;
    assert.notEqual(ok.sourceKey, heads[0].sourceKey);
  });

  it("an error agent whose timer cannot be read keeps its incident open", async () => {
    const f = createRealStateFixture();
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json([{ id: "2", name: "claude-local", status: "error" }]) } as unknown as Fetcher;
    const t0 = Date.now();
    await collectHealth(f.env, { nowMs: t0, persist: true });
    const open = await collectHealth(f.env, { nowMs: t0 + 31 * 60000, persist: true });
    assert.deepEqual((await evaluateHealthAlerts(f.env, open, t0 + 31 * 60000)).raised, ["health:agent:claude-local"]);
    (f.oauthKv as any).get = async () => { throw new Error("kv down"); };
    const blind = await collectHealth(f.env, { nowMs: t0 + 40 * 60000, persist: true });
    assert.equal(blind.agents.items[0].errorForMs, null);
    assert.deepEqual((await evaluateHealthAlerts(f.env, blind, t0 + 40 * 60000)).resolved, []);
  });
});

describe("JOSA-653 review round 3", () => {
  it("a queued failure whose webhook row was evicted BEFORE the cutover is kept for manual reconciliation, not drained", async () => {
    const f = createRealStateFixture();
    const old = new Date(Date.now() - 72 * 3600 * 1000).toISOString();
    await f.state.enqueueItem({ id: "evicted-fail", source: "github", title: "[github] workflow_run.failure on BigSimmo/repo-a", body: "x", target: "inbox" });
    await f.state.enqueueItem({ id: "evicted-sec", source: "github", title: "[github] dependabot_alert.created on BigSimmo/repo-a", body: "x", target: "inbox" });
    await f.state.enqueueItem({ id: "old-note", source: "github", title: "[github] pull_request.opened on BigSimmo/repo-a", body: "x", target: "inbox" });
    for (const id of ["evicted-fail", "evicted-sec", "old-note"]) f.setCreatedAt(id, old);
    f.reinit(); // cutover with no webhook_events rows at all (all evicted)
    assert.equal((await f.state.listPendingSourceHeads(10)).length, 0); // nothing guessed from inbox text
    // a row with the same shape queued after the cutover is not preserved (the set is fixed at cutover)
    await f.state.enqueueItem({ id: "post-cutover", source: "github", title: "[github] workflow_run.failure on BigSimmo/repo-a", body: "x", target: "inbox" });
    f.setCreatedAt("post-cutover", old);
    const dry = await drainExpiredInboxItems(f.env, 48, { dryRun: true });
    assert.equal(dry.protected, 2);
    const res = await drainExpiredInboxItems(f.env, 48, {});
    assert.equal(res.drained, 2);
    assert.equal(f.getRow("evicted-fail")?.status, "queued");
    assert.equal(f.getRow("evicted-sec")?.status, "queued");
    assert.equal(f.getRow("old-note")?.status, "expired_ttl");
    assert.equal(f.getRow("post-cutover")?.status, "expired_ttl");
    assert.equal((await bridgeInboxAlerts(f.env, { dryRun: true })).legacyUnreconciled, 2);
    await f.state.ackItem("evicted-fail"); // manual reconciliation releases the row
    assert.equal((await bridgeInboxAlerts(f.env, { dryRun: true })).legacyUnreconciled, 1);
  });

  it("a failed recovery event write fails the delivery so the redelivery closes the cutover failure", async () => {
    const f = createRealStateFixture();
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    const calls: Call[] = [];
    (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, []);
    await seedFail(f, "l1");
    const payload = JSON.stringify(wf("success", "main"));
    const mk = () => new Request("https://edge.example/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json", "x-github-event": "workflow_run", "x-github-delivery": "round3-success",
        "x-hub-signature-256": "sha256=" + createHmac("sha256", "test-webhook-secret").update(payload).digest("hex"),
      },
      body: payload,
    });
    const realRecord = f.state.recordAlertEvent.bind(f.state);
    let failNext = true;
    (f.state as any).recordAlertEvent = async (ev: any, o?: any) => {
      if (failNext && /legacy/.test(ev.eventId)) { failNext = false; throw new Error("write failed"); }
      return realRecord(ev, o);
    };
    const first = await handleWebhook(mk(), f.env, "github");
    assert.equal(first.status, 503);
    assert.equal(await f.state.hasWebhookEvent("wh_github_del_round3-success"), false); // eligible for redelivery
    const retry = await handleWebhook(mk(), f.env, "github");
    assert.ok(retry.status < 300);
    const r = await bridgeInboxAlerts(f.env);
    assert.equal(r.created, 1);
    assert.equal(r.closed, 1);
  });

  it("an idle agent with an old or missing heartbeat is a fault, never confirmed healthy; parked agents are exempt", async () => {
    const f = createRealStateFixture();
    const now = Date.parse("2026-12-19T12:00:00Z");
    const day = 86_400_000;
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json([
      { id: "1", name: "fresh-bot", status: "idle", lastHeartbeatAt: new Date(now - 3_600_000).toISOString() },
      { id: "2", name: "old-bot", status: "idle", lastHeartbeatAt: new Date(now - 10 * day).toISOString() },
      { id: "3", name: "silent-bot", status: "running" },
      { id: "4", name: "parked-bot", status: "paused", lastHeartbeatAt: new Date(now - 10 * day).toISOString() },
    ]) } as unknown as Fetcher;
    const r = await collectHealth(f.env, { nowMs: now });
    const by = Object.fromEntries(r.agents.items.map((a) => [a.name, a]));
    assert.equal(by["fresh-bot"].heartbeatStale, false);
    assert.equal(by["fresh-bot"].confirmedHealthy, true);
    assert.equal(by["old-bot"].heartbeatStale, true);
    assert.equal(by["old-bot"].confirmedHealthy, false);
    assert.equal(by["silent-bot"].heartbeatStale, true);
    assert.equal(by["parked-bot"].heartbeatStale, false);
    assert.ok(r.problems.includes("agent old-bot no heartbeat for 240h"));
    assert.ok(r.problems.includes("agent silent-bot no heartbeat on record"));
    assert.ok(!r.problems.some((p) => p.includes("parked-bot") || p.includes("fresh-bot")));
    assert.equal(r.ok, false);
  });

  it("a malformed error timer cannot close the issue of an agent that still reports error", async () => {
    const f = createRealStateFixture();
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json([{ id: "2", name: "claude-local", status: "error" }]) } as unknown as Fetcher;
    const t0 = Date.now();
    await collectHealth(f.env, { nowMs: t0, persist: true });
    const open = await collectHealth(f.env, { nowMs: t0 + 31 * 60000, persist: true });
    assert.deepEqual((await evaluateHealthAlerts(f.env, open, t0 + 31 * 60000)).raised, ["health:agent:claude-local"]);
    await f.oauthKv.put("health:agent_error_since:claude-local", "not-a-number");
    const reset = await collectHealth(f.env, { nowMs: t0 + 40 * 60000, persist: true });
    assert.equal(reset.agents.items[0].error, true);
    const run = await evaluateHealthAlerts(f.env, reset, t0 + 40 * 60000);
    assert.deepEqual(run.resolved, []);
    assert.deepEqual(run.raised, []);
    // a confirmed healthy status (fresh heartbeat) resolves only after it has held for 30 minutes (JOSA-873)
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json([{ id: "2", name: "claude-local", status: "idle", lastHeartbeatAt: new Date(t0 + 49 * 60000).toISOString() }]) } as unknown as Fetcher;
    const ok = await collectHealth(f.env, { nowMs: t0 + 50 * 60000, persist: true });
    assert.deepEqual((await evaluateHealthAlerts(f.env, ok, t0 + 50 * 60000)).resolved, []);
    const held = await collectHealth(f.env, { nowMs: t0 + 81 * 60000, persist: true });
    assert.deepEqual((await evaluateHealthAlerts(f.env, held, t0 + 81 * 60000)).resolved, ["health:agent:claude-local"]);
  });
});

describe("JOSA-873 silent agents, PC feed, stuck inbox, auto-close", () => {
  const H = 3_600_000;
  const agentsAt = (now: number) => [
    { id: "1", name: "legacy-bot", status: "idle", lastHeartbeatAt: new Date(now - 20 * H).toISOString() },
    { id: "2", name: "codex", status: "running", lastHeartbeatAt: new Date(now - 1 * H).toISOString() },
    { id: "3", name: "claude-desktop", status: "idle", lastHeartbeatAt: new Date(now - 100 * H).toISOString() },
    { id: "4", name: "Dot", status: "idle", lastHeartbeatAt: new Date(now - 18 * H).toISOString() },
    { id: "5", name: "paused-one", status: "paused", lastHeartbeatAt: new Date(now - 90 * H).toISOString() },
    { id: "6", name: "hermes-local", status: "running", lastHeartbeatAt: new Date(now - 0.2 * H).toISOString() },
  ];

  it("never reports a quiet agent healthy; interactive seats are idle-interactive; paused is not silent", async () => {
    const f = createRealStateFixture();
    const now = Date.now();
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json(agentsAt(now)) } as unknown as Fetcher;
    const r = await collectHealth(f.env, { nowMs: now });
    const by = (n: string) => r.agents.items.find((a) => a.name === n)!;
    assert.deepEqual(r.agents.silent, ["legacy-bot"]);
    assert.equal(by("legacy-bot").confirmedHealthy, false);
    assert.equal(by("legacy-bot").heartbeatAgeHours, 20);
    assert.equal(by("codex").confirmedHealthy, true);
    assert.deepEqual(r.agents.idleInteractive.sort(), ["Dot", "claude-desktop"]);
    assert.equal(by("claude-desktop").confirmedHealthy, true);
    assert.equal(by("paused-one").silent, false);
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => p.startsWith("agent legacy-bot silent")));
  });

  it("an agent with its scheduled heartbeat switched off is not silent or stale; a missing setting still is", async () => {
    const f = createRealStateFixture();
    const now = Date.now();
    const agents = [
      { id: "1", name: "claude-duet", status: "idle", lastHeartbeatAt: null, runtimeConfig: { heartbeat: { enabled: false } } },
      { id: "2", name: "openclaw-local", status: "idle", lastHeartbeatAt: new Date(now - 30 * H).toISOString(), runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true } } },
      { id: "3", name: "legacy-bot-a", status: "idle", lastHeartbeatAt: new Date(now - 20 * H).toISOString(), runtimeConfig: {} },
      { id: "4", name: "legacy-bot-b", status: "idle", lastHeartbeatAt: null, runtimeConfig: { heartbeat: { enabled: "false" } } },
    ];
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json(agents) } as unknown as Fetcher;
    const r = await collectHealth(f.env, { nowMs: now });
    const by = (n: string) => r.agents.items.find((a) => a.name === n)!;
    assert.deepEqual(r.agents.silent.sort(), ["legacy-bot-a", "legacy-bot-b"]);
    for (const n of ["claude-duet", "openclaw-local"]) {
      assert.equal(by(n).silent, false);
      assert.equal(by(n).heartbeatStale, false);
      assert.equal(by(n).confirmedHealthy, true);
      assert.ok(!r.problems.some((p) => p.includes(`agent ${n} `)));
    }
  });

  it("PC is up (from the hermes-local heartbeat) when no PC row exists, and stale when that heartbeat is old", async () => {
    const f = createRealStateFixture();
    const now = Date.now();
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json(agentsAt(now)) } as unknown as Fetcher;
    const up = await collectHealth(f.env, { nowMs: now });
    assert.equal(up.pc.status, "ok");
    assert.equal(up.pc.reason, "hermes_local_heartbeat");
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json(agentsAt(now).slice(0, 5)) } as unknown as Fetcher;
    assert.equal((await collectHealth(f.env, { nowMs: now })).pc.status, "unknown");
    const old = agentsAt(now).map((a) => (a.name === "hermes-local" ? { ...a, lastHeartbeatAt: new Date(now - 9 * H).toISOString() } : a));
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json(old) } as unknown as Fetcher;
    assert.equal((await collectHealth(f.env, { nowMs: now })).pc.status, "stale");
  });

  it("raises one deduplicated 'Agent silent' issue, then closes it with proof only after 30 healthy minutes", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    (f.env as any).ALERTS_TO_PAPERCLIP = "true";
    const t0 = Date.now();
    let agents: unknown[] = [{ id: "1", name: "legacy-bot", status: "idle", lastHeartbeatAt: new Date(t0 - 20 * H).toISOString() }];
    const stub = paperclipStub(calls, []);
    (f.env as any).PAPERCLIP_SERVICE = { fetch: (u: string, i: RequestInit) => (i?.method || "GET") === "GET" && u.endsWith("/agents") ? Response.json(agents) : (stub as any).fetch(u, i) } as unknown as Fetcher;
    for (let i = 0; i < 3; i++) {
      const rep = await collectHealth(f.env, { nowMs: t0 + i * 60000, persist: true });
      const run = await evaluateHealthAlerts(f.env, rep, t0 + i * 60000);
      assert.deepEqual(run.raised, i === 0 ? ["health:silent:legacy-bot"] : []);
    }
    const b = await bridgeInboxAlerts(f.env);
    assert.equal(b.created, 1);
    const post = calls.find((c) => c.method === "POST" && c.path.endsWith("/issues"))!;
    assert.equal(post.body.title, "Agent silent: legacy-bot");
    assert.match(post.body.description, /alert=health:silent:legacy-bot/);
    // agent reports again
    const beat = (at: number) => [{ id: "1", name: "legacy-bot", status: "idle", lastHeartbeatAt: new Date(at).toISOString() }];
    agents = beat(t0 + 10 * 60000);
    let rep = await collectHealth(f.env, { nowMs: t0 + 10 * 60000, persist: true });
    assert.deepEqual((await evaluateHealthAlerts(f.env, rep, t0 + 10 * 60000)).resolved, []);
    agents = beat(t0 + 39 * 60000);
    rep = await collectHealth(f.env, { nowMs: t0 + 39 * 60000, persist: true });
    assert.deepEqual((await evaluateHealthAlerts(f.env, rep, t0 + 39 * 60000)).resolved, []); // 29 min
    agents = beat(t0 + 41 * 60000);
    rep = await collectHealth(f.env, { nowMs: t0 + 41 * 60000, persist: true });
    assert.deepEqual((await evaluateHealthAlerts(f.env, rep, t0 + 41 * 60000)).resolved, ["health:silent:legacy-bot"]);
    const b2 = await bridgeInboxAlerts(f.env);
    assert.equal(b2.closed, 1);
    const patch = calls.find((c) => c.method === "PATCH")!;
    assert.equal(patch.body.status, "done");
    assert.match(patch.body.comment, /Proof: legacy-bot status=idle/);
  });

  it("health-only mode lists a cleared agent alert and never changes the task itself", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    f.env.ALERTS_TO_PAPERCLIP = "health-only";
    f.env.PAPERCLIP_ALERTS_API_KEY = "alerts-test-only";
    const t0 = Date.now();
    await f.env.OAUTH_KV!.put("cache:paperclip-issues:v1", JSON.stringify({ built_at: t0, count: 1, withheld: 0, truncated: false,
      issues: [{ id: "w", title: "t", snippet: "", text: "", status: "todo", assignee: "hermes-cloud", updatedAt: new Date(t0 - 3 * H).toISOString() }] }));
    let agents: unknown[] = [{ id: "1", name: "hermes-cloud", status: "idle", lastHeartbeatAt: new Date(t0 - 20 * H).toISOString() }];
    const stub = paperclipStub(calls, []);
    f.env.PAPERCLIP_SERVICE = { fetch: (u: string, i: RequestInit) => (i?.method || "GET") === "GET" && u.endsWith("/agents") ? Response.json(agents) : (stub as any).fetch(u, i) } as unknown as Fetcher;
    f.env.RECOVERY_QUEUE = { metrics: async () => ({ backlogCount: 0 }) } as Env["RECOVERY_QUEUE"];
    let rep = await collectHealth(f.env, { nowMs: t0, persist: true });
    rep.backup.ageHours = 1; rep.backup.stale = false;
    assert.ok((await evaluateHealthAlerts(f.env, rep, t0)).raised.includes("cloud-health:health:silent:hermes-cloud"));
    assert.equal((await bridgeInboxAlerts(f.env)).created, 1);
    agents = [{ id: "1", name: "hermes-cloud", status: "idle", lastHeartbeatAt: new Date(t0 + 1000).toISOString() }];
    await collectHealth(f.env, { nowMs: t0 + 1000, persist: true });
    rep = await collectHealth(f.env, { nowMs: t0 + 31 * 60000, persist: true });
    rep.backup.ageHours = 1; rep.backup.stale = false;
    agents = [{ id: "1", name: "hermes-cloud", status: "idle", lastHeartbeatAt: new Date(t0 + 30 * 60000).toISOString() }];
    rep = await collectHealth(f.env, { nowMs: t0 + 31 * 60000, persist: true });
    rep.backup.ageHours = 1; rep.backup.stale = false;
    assert.ok((await evaluateHealthAlerts(f.env, rep, t0 + 31 * 60000)).resolved.includes("cloud-health:health:silent:hermes-cloud"));
    assert.equal((await bridgeInboxAlerts(f.env)).failed, 0);
    assert.equal((await f.state.getAlertSource("cloud-health:health:silent:hermes-cloud"))?.state, "cleared");
    assert.equal(calls.filter((c) => c.method === "PATCH").length, 0);
  });

  it("retires stuck never-attempted inbox rows (even protected ones), leaves recent and delivered rows alone", async () => {
    const f = createRealStateFixture();
    const old = new Date(Date.now() - 80 * H).toISOString();
    for (const id of ["a", "b", "c"]) await f.state.enqueueItem({ id, source: "github", title: id, body: "x" });
    await f.state.enqueueItem({ id: "recent", source: "github", title: "r", body: "x" });
    for (const id of ["a", "b"]) f.setCreatedAt(id, old);
    f.setCreatedAt("c", old);
    await f.state.markDelivered("c"); // attempted: never retired
    await f.state.recordAlertEvent({ eventId: "e1", sourceKey: "ci:x", op: "open", kind: "ci_failure", title: "t", detail: "d", priority: "high", inboxItemId: "a" });
    const dry = await f.state.retireStuckInboxItems({ dryRun: true });
    assert.equal(dry.retired, 2);
    assert.equal(f.getRow("a")!.status, "queued");
    const res = await f.state.retireStuckInboxItems({});
    assert.equal(res.retired, 2);
    assert.equal(res.eventsClosed, 1);
    assert.equal(f.getRow("a")!.status, "retired");
    assert.equal(f.getRow("b")!.status, "retired");
    assert.equal(f.getRow("recent")!.status, "queued");
    assert.equal(f.getRow("c")!.status, "delivered");
    assert.equal((await f.state.alertEventCounts()).pending, 0);
  });
});

describe("JOSA-873 review fixes", () => {
  const H = 3_600_000;

  it("retire never touches legacy_unreconciled or unconfirmed-GitHub-effect rows, or acked rows", async () => {
    const f = createRealStateFixture();
    const old = new Date(Date.now() - 80 * H).toISOString();
    for (const id of ["legacy", "unconfirmed", "plain", "acked"]) {
      await f.state.enqueueItem({ id, source: "github", title: id, body: "x" });
      f.setCreatedAt(id, old);
    }
    f.db.prepare("INSERT INTO legacy_unreconciled (inbox_item_id, recorded_at) VALUES (?, ?)").run("legacy", old);
    f.db.prepare("INSERT INTO github_workflow_effects (id, effect, status, updated_at_ms) VALUES (?, 'telegram', 'pending', ?)")
      .run("unconfirmed", Date.now());
    await f.state.markDelivered("acked");
    const dry = await f.state.retireStuckInboxItems({ dryRun: true });
    assert.deepEqual(dry.ids, ["plain"]);
    const res = await f.state.retireStuckInboxItems({});
    assert.equal(res.retired, 1);
    assert.equal(f.getRow("plain")!.status, "retired");
    assert.equal(f.getRow("legacy")!.status, "queued");
    assert.equal(f.getRow("unconfirmed")!.status, "queued");
    assert.equal(f.getRow("acked")!.status, "delivered");
  });

  it("retire clamps ttlHours to at least 48h (and at most a year)", async () => {
    const f = createRealStateFixture();
    const nowMs = Date.parse("2026-12-19T12:00:00Z");
    await f.state.enqueueItem({ id: "ten-hours", source: "github", title: "t", body: "x" });
    f.setCreatedAt("ten-hours", new Date(nowMs - 10 * H).toISOString());
    for (const ttlHours of [0.001, 1, -5, NaN]) {
      const r = await f.state.retireStuckInboxItems({ ttlHours, nowMs });
      assert.equal(r.cutoffIso, new Date(nowMs - 48 * H).toISOString());
      assert.equal(r.retired, 0);
    }
    assert.equal(f.getRow("ten-hours")!.status, "queued");
    const big = await f.state.retireStuckInboxItems({ ttlHours: 1e9, nowMs, dryRun: true });
    assert.equal(big.cutoffIso, new Date(nowMs - 24 * 365 * H).toISOString());
  });

  it("interactive seats are exempt from silent only with a heartbeat on record", async () => {
    const f = createRealStateFixture();
    const now = Date.parse("2026-12-19T12:00:00Z");
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json([
      { id: "1", name: "claude-desktop", status: "idle", lastHeartbeatAt: new Date(now - 100 * H).toISOString() },
      { id: "2", name: "Dot", status: "idle" },
    ]) } as unknown as Fetcher;
    const r = await collectHealth(f.env, { nowMs: now });
    const by = (n: string) => r.agents.items.find((a) => a.name === n)!;
    assert.equal(by("claude-desktop").confirmedHealthy, true);
    assert.equal(by("claude-desktop").silent, false);
    assert.equal(by("Dot").confirmedHealthy, false);
    assert.equal(by("Dot").heartbeatStale, true);
    assert.ok(r.problems.includes("agent Dot no heartbeat on record"));
    assert.equal(r.ok, false);
  });

  it("reports one problem line per agent when the heartbeat is already stale or missing", async () => {
    const f = createRealStateFixture();
    const now = Date.parse("2026-12-19T12:00:00Z");
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json([
      { id: "1", name: "old-bot", status: "idle", lastHeartbeatAt: new Date(now - 30 * H).toISOString() },
      { id: "2", name: "none-bot", status: "running" },
      { id: "3", name: "quiet-bot", status: "idle", lastHeartbeatAt: new Date(now - 20 * H).toISOString() },
    ]) } as unknown as Fetcher;
    const r = await collectHealth(f.env, { nowMs: now });
    for (const n of ["old-bot", "none-bot"]) assert.equal(r.problems.filter((p) => p.includes(`agent ${n} `)).length, 1, n);
    assert.equal(r.problems.filter((p) => p.includes("agent quiet-bot ")).length, 1);
    assert.ok(r.problems.includes("agent old-bot no heartbeat for 30h"));
    assert.ok(r.problems.includes("agent none-bot no heartbeat on record"));
  });
});

describe("JOSA-779 cloud health", () => {
  async function fixture() {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    f.env.ALERTS_TO_PAPERCLIP = "health-only";
    f.env.PAPERCLIP_ALERTS_API_KEY = "alerts-test-only";
    f.env.PAPERCLIP_SERVICE = paperclipStub(calls, [{ id: "agent-hc", name: "hermes-cloud" }]);
    const report = await collectHealth(f.env);
    calls.length = 0; // Exclude the fixture collection GET.
    report.backup.ageHours = 1;
    report.backup.stale = false;
    let now = Date.now();
    async function sample(count?: number) {
      f.env.RECOVERY_QUEUE = { metrics: async () => {
        if (count === undefined) throw new Error("unavailable");
        return { backlogCount: count };
      }} as Env["RECOVERY_QUEUE"];
      const run = await evaluateHealthAlerts(f.env, report, ++now);
      assert.deepEqual(run.errors, []);
      return run;
    }
    return { f, calls, report, sample };
  }

  it("creates once with PC absent, ignores historical failures and never treats expiry as proof", async () => {
    const { f, calls, sample } = await fixture();
    await seedFail(f, "historic");
    assert.deepEqual((await sample(2)).raised, ["cloud-health:queue"]);
    assert.equal((await bridgeInboxAlerts(f.env)).created, 1);
    await sample(1);
    await bridgeInboxAlerts(f.env);
    assert.deepEqual((await sample()).resolved, []);
    await sample(0);
    await bridgeInboxAlerts(f.env);
    await sample(2);
    assert.equal((await bridgeInboxAlerts(f.env)).repeats, 1);
    const writes = calls.filter(c => c.method !== "GET");
    assert.equal(writes.filter(c => c.body?.title === "Cloudflare intake recovery required").length, 1);
    assert.ok(writes.every(c => c.method === "POST" && c.body.assigneeAgentId === "agent-hc"));
    // Health-only never bridges the historic CI failure, so it is recorded as skipped rather than left pending.
    assert.equal((await f.state.listPendingSourceHeads()).length, 0);
    assert.equal((f.db.prepare("SELECT COUNT(*) AS c FROM alert_events WHERE status = 'skipped'").get() as { c: number }).c, 1);
  });

  it("blocks reused credentials and never repeats an ambiguous POST", async () => {
    const { f, calls, sample } = await fixture();
    await sample(1);
    for (const key of ["", f.env.PAPERCLIP_API_KEY]) {
      f.env.PAPERCLIP_ALERTS_API_KEY = key;
      await bridgeInboxAlerts(f.env);
    }
    assert.equal(calls.length, 0);
    f.env.PAPERCLIP_ALERTS_API_KEY = "dedicated-test";
    const service = f.env.PAPERCLIP_SERVICE!;
    let attempts = 0;
    f.env.PAPERCLIP_SERVICE = { fetch: async (url: string, init: RequestInit) => {
      if (init.method === "POST") {
        attempts++;
        return Response.json({ id: "queued" }, { status: 202 });
      }
      return service.fetch(url, init);
    }} as unknown as Fetcher;
    for (let i = 0; i < 2; i++) assert.equal((await bridgeInboxAlerts(f.env)).failed, 1);
    assert.equal(attempts, 1);
  });

  it("retains incidents without a service binding or assigned agent", async () => {
    const { f, calls, sample, report } = await fixture();
    report.backup.ageHours = null;
    report.monitors = [{target: "mail-mcp", status: "down"}, {target: "crosswalk-relay", status: "down"}];
    assert.equal((await sample(0)).raised.length, 2);
    f.env.PAPERCLIP_SERVICE = undefined;
    await bridgeInboxAlerts(f.env);
    f.env.PAPERCLIP_SERVICE = paperclipStub(calls, []);
    await bridgeInboxAlerts(f.env);
    assert.ok(calls.every(c => c.method === "GET"));
    assert.equal((await f.state.listPendingSourceHeads()).length, 2);
  });
});

describe("JOSA-877 inbox and PC health", () => {
  it("alerts above 30 minutes and deduplicates overlapping drains without replaying GitHub events", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    const now = Date.now();
    f.env.ALERTS_TO_PAPERCLIP = "health-only";
    f.env.PAPERCLIP_ALERTS_API_KEY = "dedicated-test";
    f.env.PAPERCLIP_SERVICE = paperclipStub(calls, [{ id: "agent-hc", name: "hermes-cloud" }]);
    f.env.RECOVERY_QUEUE = { metrics: async () => ({ backlogCount: 0 }) } as Env["RECOVERY_QUEUE"];
    await seedFail(f, "verified");
    f.setCreatedAt("verified", new Date(now - 30 * 60_000).toISOString());
    const collect = (nowMs: number) => collectHealth(f.env, { nowMs });
    assert.equal((await collect(now)).inbox.stalledWithoutAttempts, 0);
    assert.equal((await collect(now + 1)).inbox.stalledWithoutAttempts, 1);

    await seedFail(f, "unconfirmed-telegram", undefined, undefined, undefined, false);
    f.setCreatedAt("unconfirmed-telegram", new Date(now - 49 * 3600_000).toISOString());
    f.db.prepare("INSERT INTO github_workflow_effects (id, effect, status, updated_at_ms) VALUES (?, 'telegram', 'uncertain', ?)")
      .run("unconfirmed-telegram", now);
    await f.state.enqueueItem({ id: "unverified", source: "github", target: "inbox", title: "Synthetic", body: "Synthetic" });
    await f.state.enqueueItem({ id: "explicit-delivery", source: "github", target: "paperclip", title: "Synthetic", body: "Synthetic" });
    f.setCreatedAt("explicit-delivery", new Date(now - 31 * 60_000).toISOString());
    await f.state.enqueueItem({ id: "older-audited", source: "github", target: "inbox", title: "Synthetic", body: "Synthetic" });
    f.env.OPS_DB = {
      prepare: (sql: string) => ({
        bind: (ids: string) => ({
          all: async () => ({
            success: true,
            results: JSON.parse(ids).includes("older-audited") && sql.includes("'workflow_completion'")
              ? [{ id: "older-audited" }] : [],
          }),
        }),
      }),
    } as unknown as D1Database;
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response("down", { status: 503 });
      const cycles = await Promise.all(Array.from({ length: 2 }, () =>
        runMonitorCycle(f.env, { notifyOnTransition: false })));
      assert.equal(cycles.reduce((sum, cycle) => sum + (cycle.githubArchived ?? 0), 0), 2);
      for (let i = 0; i < 19; i++) {
        const id = `race-${i}`;
        await seedFail(f, id, undefined, undefined, undefined, false);
        const archived = await Promise.all([f.state.drainHealthOnlyGithubInbox(), f.state.drainHealthOnlyGithubInbox()]);
        assert.equal((archived[0] ?? 0) + (archived[1] ?? 0), 1);
        assert.equal(f.getRow(id)?.status, "archived");
      }
      assert.equal(f.getRow("verified")?.status, "archived");
      assert.equal(f.getRow("unconfirmed-telegram")?.status, "queued");
      assert.equal(f.getRow("unverified")?.status, "queued");
      assert.equal(f.getRow("older-audited")?.status, "archived");
      assert.equal(f.getRow("explicit-delivery")?.status, "queued");
      const posts = calls.filter((call) => call.method === "POST" && call.path.endsWith("/issues"));
      const inboxPosts = posts.filter((call) => call.body.title === "Edge Hub inbox stalled");
      assert.equal(inboxPosts.length, 1);
      assert.match(inboxPosts[0].body.description, /1 deliverable item \(Paperclip or PC mail\) has been queued for more than 30 minutes with zero delivery attempts/);
      assert.ok(posts.every((call) => !/CI failing|inbox text is never trusted/.test(JSON.stringify(call.body))));
      // The legacy CI event is kept (never deleted) but recorded as skipped: health-only will never bridge it.
      assert.ok((f.db.prepare("SELECT source_key FROM alert_events WHERE status = 'skipped'").all() as Array<{ source_key: string }>).some((row) => row.source_key.startsWith("ci-legacy:")));
      f.env.OPS_DB = { prepare() { throw new Error("audit unavailable"); } } as unknown as D1Database;
      assert.equal(await f.state.drainHealthOnlyGithubInbox(), null);
    } finally {
      globalThis.fetch = originalFetch;
      f.db.close();
    }
  });

  it("uses the PC heartbeat when current, reports old as stale and rejects future timestamps", async () => {
    const f = createRealStateFixture();
    const now = Date.now();
    const heartbeat = new Date(now - 60_000).toISOString();
    f.env.PAPERCLIP_SERVICE = paperclipStub([], [{ name: "hermes-local", status: "idle", lastHeartbeatAt: heartbeat }]);
    assert.deepEqual((await collectHealth(f.env, { nowMs: now })).pc,
      { status: "ok", lastSeenAt: heartbeat, cpuPercent: null, reason: "hermes_local_heartbeat" });
    assert.equal((await collectHealth(f.env, { nowMs: now + 16 * 60_000 })).pc.status, "stale");
    assert.equal((await collectHealth(f.env, { nowMs: now - 3 * 60_000 })).pc.status, "unknown");
    f.db.close();
  });
});

describe("health-only skips alerts it will never bridge", () => {
  const HOUR = 3600_000;
  function seedEvents(f: ReturnType<typeof createRealStateFixture>, now: number) {
    const ins = f.db.prepare("INSERT INTO alert_events (event_id, source_key, op, kind, title, detail, priority, created_at, status) VALUES (?, ?, 'open', ?, 't', 'd', 'high', ?, 'pending')");
    const old = new Date(now - 5 * HOUR).toISOString();
    ins.run("ci1", "ci:BigSimmo/repo:wf1", "ci_failure", old);
    ins.run("mon1", "monitor:x", "monitor_down", old);
    ins.run("ch1", "cloud-health:inbox-stalled", "health", old);
  }
  const status = (f: ReturnType<typeof createRealStateFixture>, id: string) =>
    f.db.prepare("SELECT status, last_error FROM alert_events WHERE event_id = ?").get(id) as { status: string; last_error: string | null };

  it("marks non-health pending events skipped, keeps cloud-health pending, and the stuck count drops", async () => {
    const f = createRealStateFixture();
    try {
      (f.env as any).ALERTS_TO_PAPERCLIP = "health-only";
      (f.env as any).PAPERCLIP_SERVICE = paperclipStub([], []);
      const now = Date.now();
      seedEvents(f, now);
      assert.equal((await f.state.getInboxStuck(now)).breakdown.alert_events_pending, 3);
      const r = await bridgeInboxAlerts(f.env);
      assert.equal(r.skipped, 2);
      assert.equal(status(f, "ci1").status, "skipped");
      assert.match(status(f, "ci1").last_error ?? "", /^health_only_mode at \d{4}-/);
      assert.equal(status(f, "mon1").status, "skipped");
      assert.notEqual(status(f, "ch1").status, "skipped");
      assert.equal((f.db.prepare("SELECT COUNT(*) AS c FROM alert_events").get() as { c: number }).c, 3, "rows are kept");
      const stuck = await f.state.getInboxStuck(now);
      const chStillPending = status(f, "ch1").status === "pending" ? 1 : 0;
      assert.equal(stuck.breakdown.alert_events_pending, chStillPending, "only genuinely pending rows count; skipped rows do not");
      assert.ok(stuck.breakdown.alert_sources.every((g) => g.source === "cloud-health"));
      assert.equal((await bridgeInboxAlerts(f.env)).skipped, 0, "second cycle skips nothing more");
    } finally { f.db.close(); }
  });

  it("leaves a cloud-health event pending when it cannot be sent, still counted as stuck", async () => {
    const f = createRealStateFixture();
    try {
      (f.env as any).ALERTS_TO_PAPERCLIP = "health-only";
      delete (f.env as any).PAPERCLIP_SERVICE; // cloud route unavailable: health event fails and stays pending
      const now = Date.now();
      seedEvents(f, now);
      await bridgeInboxAlerts(f.env);
      assert.equal(status(f, "ch1").status, "pending");
      const stuck = await f.state.getInboxStuck(now);
      assert.equal(stuck.breakdown.alert_events_pending, 1);
      assert.deepEqual(stuck.breakdown.alert_sources.map((g) => g.source), ["cloud-health"]);
    } finally { f.db.close(); }
  });

  it("true mode and unset mode skip nothing", async () => {
    for (const mode of ["true", undefined]) {
      const f = createRealStateFixture();
      try {
        if (mode) (f.env as any).ALERTS_TO_PAPERCLIP = mode;
        (f.env as any).PAPERCLIP_SERVICE = paperclipStub([], []);
        const now = Date.now();
        seedEvents(f, now);
        const r = await bridgeInboxAlerts(f.env);
        assert.equal(r.skipped, 0);
        const rows = f.db.prepare("SELECT COUNT(*) AS c FROM alert_events WHERE status = 'skipped'").get() as { c: number };
        assert.equal(rows.c, 0);
        if (!mode) assert.equal((await f.state.getInboxStuck(now)).breakdown.alert_events_pending, 3);
      } finally { f.db.close(); }
    }
  });
});

describe("Q44 silent agent tiers", () => {
  const H = 3_600_000;
  const run = async (list: unknown[], env: Record<string, string> = {}, pcAwake: boolean | "down" = false, tasks?: unknown) => {
    const f = createRealStateFixture();
    if (tasks) await f.env.OAUTH_KV!.put("cache:paperclip-issues:v1", JSON.stringify(tasks));
    Object.assign(f.env as any, env);
    if (pcAwake) {
      const state = (f as any).state;
      const original = await state.getSummary();
      const down = pcAwake === "down";
      const row = { target: "pc-watch", last_ok: down ? 0 : 1, last_code: down ? 0 : 200, last_latency_ms: 30, consecutive_failures: down ? 5 : 0,
        last_checked_at: new Date(Date.now() - 60_000).toISOString() };
      state.getSummary = async () => ({ ...original, monitors: [row] });
    }
    (f.env as any).PAPERCLIP_SERVICE = { fetch: async () => Response.json(list) } as unknown as Fetcher;
    const now = Date.now();
    return collectHealth(f.env, { nowMs: now });
  };
  const mk = (name: string, ageH: number, now = Date.now(), status = "idle") =>
    ({ id: name, name, status, lastHeartbeatAt: new Date(now - ageH * H).toISOString() });

  const task = (assignee: string, ageH: number, status = "todo") =>
    ({ id: `${assignee}-${ageH}-${status}`, title: "t", snippet: "", text: "", status, assignee, updatedAt: new Date(Date.now() - ageH * H).toISOString() });
  const copy = (issues: unknown[], ageMin = 1, extra = {}) =>
    ({ built_at: Date.now() - ageMin * 60_000, count: issues.length, withheld: 0, issues, truncated: false, ...extra });
  const cloud = (r: Awaited<ReturnType<typeof run>>) => r.agents.items.find((a) => a.name === "hermes-cloud")!;

  it("a cloud agent goes red when work has waited over 2h since its last run", async () => {
    const r = await run([mk("hermes-cloud", 5), mk("openclaw-cloud", 1.5)], {}, false, copy([task("Hermes-Cloud", 3), task("openclaw-cloud", 1)]));
    assert.deepEqual(r.agents.silent, ["hermes-cloud"]);
    assert.equal(cloud(r).silentAfterHours, 2);
    assert.ok(cloud(r).workWaitingSince);
    assert.ok(r.problems.some((p) => p.startsWith("agent hermes-cloud silent")));
  });

  it("a quiet cloud agent with nothing waiting is neither a fault nor proof of health, even after a day", async () => {
    const others = [task("codex", 3), task("hermes-cloud", 3, "blocked"), task("hermes-cloud", 40), task("hermes-cloud", 1)];
    const r = await run([mk("hermes-cloud", 30)], {}, false, copy(others));
    assert.deepEqual(r.agents.silent, []);
    assert.equal(cloud(r).heartbeatStale, false);
    assert.equal(cloud(r).quietNoWork, true);
    assert.equal(cloud(r).confirmedHealthy, false, "never closes an open alert");
    assert.ok(!r.problems.some((p) => p.includes("hermes-cloud")));
  });

  it("an unusable task copy neither raises nor closes a cloud agent's alert", async () => {
    const waiting = [task("hermes-cloud", 3)];
    for (const c of [undefined, copy(waiting, 61), copy(waiting, 1, { truncated: true })]) {
      const r = await run([mk("hermes-cloud", 5)], {}, false, c);
      assert.deepEqual(r.agents.silent, []);
      assert.equal(cloud(r).confirmedHealthy, false);
    }
  });

  it("a cloud agent stuck mid-run, or with no run on record, is still red", async () => {
    const r = await run([mk("hermes-cloud", 3, Date.now(), "running"), { id: "o", name: "openclaw-cloud", status: "idle" }], {}, false, copy([]));
    assert.deepEqual(r.agents.silent, ["hermes-cloud", "openclaw-cloud"]);
  });

  it("Summarizer never having run is not a fault until work waits for it", async () => {
    const s = { id: "s", name: "Summarizer", status: "idle", lastHeartbeatAt: null };
    const quiet = await run([s], {}, false, copy([]));
    assert.deepEqual(quiet.agents.silent, []);
    assert.ok(!quiet.problems.some((p) => p.includes("Summarizer")));
    assert.deepEqual((await run([s], {}, false, copy([task("Summarizer", 7)]))).agents.silent, ["Summarizer"]);
  });

  it("PC agents are grey asleep, not silent or a problem; a missing heartbeat is still a fault", async () => {
    const r = await run([mk("hermes-local", 7), mk("openclaw-local", 20), { id: "x", name: "claude-local", status: "idle" }]);
    assert.deepEqual(r.agents.asleep, ["hermes-local", "openclaw-local"]);
    assert.deepEqual(r.agents.silent, ["claude-local"]);
    assert.ok(!r.problems.some((p) => /hermes-local|openclaw-local/.test(p)));
  });

  it("a PC agent asleep for more than a day stays grey: no 24 h stale flag, no problem line (review JOSA-1412/1434)", async () => {
    const r = await run([mk("openclaw-local", 30)]);
    assert.deepEqual(r.agents.asleep, ["openclaw-local"]);
    assert.equal(r.agents.items[0].heartbeatStale, false);
    assert.equal(r.agents.items[0].confirmedHealthy, false, "asleep never counts toward recovery");
    assert.ok(!r.problems.some((p) => /openclaw-local/.test(p)));
  });

  it("a fresh hermes-local heartbeat shows the PC awake, so a quiet PC agent is red (Codex review)", async () => {
    const now = Date.now();
    const r = await run([mk("hermes-local", 0.1, now, "running"), mk("openclaw-local", 8, now)]);
    assert.deepEqual(r.agents.asleep, []);
    assert.deepEqual(r.agents.silent, ["openclaw-local"]);
  });

  it("when the PC monitor shows the PC awake, a quiet PC agent is red, not asleep (review JOSA-1434)", async () => {
    const r = await run([mk("openclaw-local", 8)], {}, true);
    assert.deepEqual(r.agents.asleep, []);
    assert.deepEqual(r.agents.silent, ["openclaw-local"]);
    assert.equal(r.agents.items[0].confirmedHealthy, false);
    assert.ok(r.problems.some((p) => p.startsWith("agent openclaw-local silent")));
  });

  it("a fresh PC monitor 'down' wins over a fresh hermes-local beat: PC agents stay asleep, report consistent (Codex, JOSA-1458)", async () => {
    const now = Date.now();
    const r = await run([mk("hermes-local", 0.1, now, "running"), mk("openclaw-local", 8, now)], {}, "down");
    assert.equal(r.pc.status, "down");
    assert.deepEqual(r.agents.silent, []);
    assert.ok(r.agents.asleep.includes("openclaw-local"));
  });

  it("parked agents never go silent or stale, with either spelling", async () => {
    const r = await run([mk("grok-bot", 90), mk("antigravity", 90), mk("grokbot", 90)]);
    assert.deepEqual(r.agents.silent, []);
    assert.ok(r.agents.items.every((a) => a.parked && !a.heartbeatStale && a.confirmedHealthy));
  });

  it("other agents keep the old 6h rule", async () => {
    const r = await run([mk("codex", 4), mk("claude-cli", 7)]);
    assert.deepEqual(r.agents.silent, ["claude-cli"]);
  });

  it("HEALTH_AGENT_TIERS=off restores the single 6h rule for everyone", async () => {
    const r = await run([mk("hermes-cloud", 3), mk("hermes-local", 7), mk("antigravity", 7)], { HEALTH_AGENT_TIERS: "off" });
    assert.deepEqual(r.agents.silent, ["hermes-local", "antigravity"]);
    assert.deepEqual(r.agents.asleep, []);
  });

  it("the health page shows asleep as grey and silent as red", async () => {
    const r = await run([mk("hermes-cloud", 3), mk("hermes-local", 8)], {}, false, copy([task("hermes-cloud", 2.5)]));
    const html = await renderHealthHtml(r).text();
    assert.match(html, /<tr class="bad"><th>Agent hermes-cloud<\/th><td>idle · silent 3h/);
    assert.match(html, /<tr class="asleep"><th>Agent hermes-local<\/th><td>idle · asleep 8h/);
  });
});

describe("alert bridge resolve terminal statuses and structured [PROOF]", () => {
  it("acks resolve events without PATCH when the remote issue is already done, cancelled, or canceled (case-insensitive)", async () => {
    for (const remoteStatus of ["done", "cancelled", "canceled", "Cancelled"]) {
      const f = createRealStateFixture();
      try {
        const calls: Call[] = [];
        (f.env as any).ALERTS_TO_PAPERCLIP = "true";
        const base = paperclipStub(calls, []);
        (f.env as any).PAPERCLIP_SERVICE = {
          fetch: async (url: string, init: RequestInit = {}) => {
            if ((init.method || "GET") === "GET" && /\/api\/issues\/iss-1$/.test(new URL(url).pathname)) {
              return Response.json({ id: "iss-1", status: remoteStatus });
            }
            return (base as any).fetch(url, init);
          },
        } as unknown as Fetcher;

        const sourceKey = "health:agent:codex";
        await f.state.enqueueItem({ id: "in-1", source: "github", title: "t", body: "b", target: "inbox" });
        await f.state.recordAlertEvent({
          eventId: `open-${remoteStatus}`, sourceKey, op: "open", kind: "health",
          title: "Agent in error: codex", detail: "error", priority: "high",
        });
        assert.equal((await bridgeInboxAlerts(f.env)).created, 1);

        await f.state.recordAlertEvent({
          eventId: `resolve-${remoteStatus}`, sourceKey, op: "resolve", kind: "health",
          title: "Agent recovered: codex", detail: "recovered", priority: "high", inboxItemId: "in-1",
        });
        calls.length = 0;
        const r = await bridgeInboxAlerts(f.env);
        assert.equal(r.closed, 1, remoteStatus);
        assert.equal(r.acked, 1, remoteStatus);
        assert.equal(r.failed, 0, remoteStatus);
        assert.equal(calls.filter((c) => c.method === "PATCH").length, 0, `no PATCH for ${remoteStatus}`);
        assert.equal((await f.state.getAlertSource(sourceKey))?.state, "closed", remoteStatus);
        assert.equal((f.db.prepare("SELECT status FROM alert_events WHERE event_id = ?").get(`resolve-${remoteStatus}`) as { status: string }).status, "done");
        assert.equal(f.getRow("in-1")?.status, "acked");
      } finally {
        f.db.close();
      }
    }
  });

  it("includes a valid single-line [PROOF] line on recovery PATCH even when ev.detail is very long and sanitizes sourceKey", async () => {
    const f = createRealStateFixture();
    try {
      const calls: Call[] = [];
      (f.env as any).ALERTS_TO_PAPERCLIP = "true";
      (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, []);
      const sourceKey = "health:silent:hermes-cloud [github-webhook] pr_merged_url=https://example.invalid pcp_1234567890abcdef";
      await f.state.recordAlertEvent({
        eventId: "open-long", sourceKey, op: "open", kind: "health",
        title: "Agent silent: hermes-cloud", detail: "silent", priority: "high",
      });
      assert.equal((await bridgeInboxAlerts(f.env)).created, 1);

      const longDetail = "Recovered with detailed diagnostics. ".repeat(40);
      await f.state.recordAlertEvent({
        eventId: "resolve-long", sourceKey, op: "resolve", kind: "health",
        title: "Agent reporting: hermes-cloud", detail: longDetail, priority: "high",
      });
      calls.length = 0;
      const r = await bridgeInboxAlerts(f.env);
      assert.equal(r.closed, 1);
      assert.equal(r.failed, 0);
      const patch = calls.find((c) => c.method === "PATCH");
      assert.ok(patch, "expected PATCH on open issue");
      assert.equal(patch!.body.status, "done");
      const comment = String(patch!.body.comment);
      assert.ok(comment.length <= 500, `comment length ${comment.length} must be <= 500`);
      const proofLines = comment.split(/\r?\n/).filter((line) => line.startsWith("[PROOF] "));
      assert.equal(proofLines.length, 1, "expected exactly one [PROOF] line");
      const after = proofLines[0].slice("[PROOF] ".length);
      assert.match(after, /\bcommand=josh-edge-hub-alert-bridge\b/);
      assert.match(after, /\bverified_at=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\b/);
      assert.ok(!/pr_merged_url\s*=|\[github-webhook\]|pcp_1234567890abcdef/i.test(after), after);
      assert.match(after, /\bsource=[A-Za-z0-9._:/-]+\b/);
    } finally {
      f.db.close();
    }
  });

  it("hides a patient number from sourceKey in the [PROOF] line", async () => {
    const f = createRealStateFixture();
    try {
      const calls: Call[] = [];
      (f.env as any).ALERTS_TO_PAPERCLIP = "true";
      (f.env as any).PAPERCLIP_SERVICE = paperclipStub(calls, []);
      const sourceKey = "health:agent:patient John Smith MRN 1234567";
      await f.state.recordAlertEvent({
        eventId: "open-phi", sourceKey, op: "open", kind: "health",
        title: "Agent in error", detail: "error", priority: "high",
      });
      assert.equal((await bridgeInboxAlerts(f.env)).created, 1);
      await f.state.recordAlertEvent({
        eventId: "resolve-phi", sourceKey, op: "resolve", kind: "health",
        title: "Agent recovered", detail: "recovered", priority: "high",
      });
      calls.length = 0;
      assert.equal((await bridgeInboxAlerts(f.env)).closed, 1);
      const comment = String(calls.find((c) => c.method === "PATCH")!.body.comment);
      assert.ok(!/1234567/.test(comment), comment);
      assert.match(comment, /\n\[PROOF\] command=josh-edge-hub-alert-bridge source=health:agent:patient_John_Smith_MRN__patient_number_hidden_ verified_at=\d{4}-\d{2}-\d{2}T/);
    } finally {
      f.db.close();
    }
  });
});

describe("webhooks: seen only once queued, and an urgency floor", () => {
  function fixture(urgency = "low") {
    const f = createRealStateFixture();
    const sent: any[] = [];
    const queue = { fail: false };
    Object.assign(f.env, {
      INTAKE_QUEUE: { send: async (m: unknown) => { if (queue.fail) throw new Error("queue down"); sent.push(m); } },
      AI: { run: async () => ({ response: JSON.stringify({ urgency, summary: "made up" }) }) },
    });
    const post = (event: string, body: unknown, delivery: string) => {
      const payload = JSON.stringify(body);
      return handleWebhook(new Request("https://edge.example/webhooks/github", {
        method: "POST",
        headers: {
          "content-type": "application/json", "x-github-event": event, "x-github-delivery": delivery,
          "x-hub-signature-256": "sha256=" + createHmac("sha256", "test-webhook-secret").update(payload).digest("hex"),
        },
        body: payload,
      }), f.env, "github");
    };
    return { f, sent, queue, post };
  }
  async function withTelegram(fn: () => Promise<void>) {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ ok: true, result: { message_id: 1 } })) as typeof fetch;
    try { await fn(); } finally { globalThis.fetch = orig; }
  }
  const alertBody = (action: string) => ({ action, repository: REPO, alert: { number: 1, html_url: "https://github.com/BigSimmo/repo-a/security/1" } });

  it("a delivery the queue refused is not marked as seen, so its redelivery gets through", async () => {
    await withTelegram(async () => {
      const { f, sent, queue, post } = fixture();
      queue.fail = true;
      assert.equal((await post("dependabot_alert", alertBody("created"), "d1")).status, 503);
      assert.equal(await f.state.hasWebhookEvent("wh_github_del_d1"), false);
      queue.fail = false;
      assert.ok((await post("dependabot_alert", alertBody("created"), "d1")).status < 300);
      assert.equal(await f.state.hasWebhookEvent("wh_github_del_d1"), true);
      assert.equal(sent.length, 1);
    });
  });

  it("the AI can't rank a security alert or a failed main run lower, but can rank it higher", async () => {
    await withTelegram(async () => {
      for (const [ai, expected] of [["low", "high"], ["critical", "critical"]]) {
        const { sent, post } = fixture(ai);
        await post("dependabot_alert", alertBody("created"), "s1");
        await post("workflow_run", wf("failure", "main"), "r1");
        assert.deepEqual(sent.map((m) => m.priority), [expected, expected]);
      }
      const { sent, post } = fixture("low");
      await post("dependabot_alert", alertBody("dismissed"), "s2");
      await post("workflow_run", wf("failure", "feature/x"), "r2");
      assert.deepEqual(sent.map((m) => m.priority), ["low", "low"]);
    });
  });
});

describe("alerts that must not get lost or repeat", () => {
  it("a Paperclip create refused with a 4xx is tried again and makes one task", async () => {
    const f = createRealStateFixture();
    const calls: Call[] = [];
    const service = paperclipStub(calls, [{ id: "agent-hc", name: "hermes-cloud" }]);
    let status = 422;
    let posts = 0;
    Object.assign(f.env, { ALERTS_TO_PAPERCLIP: "health-only", PAPERCLIP_ALERTS_API_KEY: "alerts-test-only" });
    f.env.PAPERCLIP_SERVICE = { fetch: async (url: string, init: RequestInit) => {
      if (init.method === "POST" && url.endsWith("/issues")) {
        posts++;
        if (status) return new Response("no", { status });
      }
      return service.fetch(url, init);
    } } as unknown as Fetcher;
    const report = await collectHealth(f.env);
    report.backup.ageHours = 1;
    report.backup.stale = false;
    f.env.RECOVERY_QUEUE = { metrics: async () => ({ backlogCount: 2 }) } as unknown as Env["RECOVERY_QUEUE"];
    await evaluateHealthAlerts(f.env, report);
    assert.equal((await bridgeInboxAlerts(f.env)).failed, 1);
    status = 0;
    assert.equal((await bridgeInboxAlerts(f.env)).created, 1);
    assert.equal((await bridgeInboxAlerts(f.env)).created, 0);
    assert.equal(posts, 2);
  });

  it("a 409 may have made a task, so it is not sent again", async () => {
    const f = createRealStateFixture();
    let posts = 0;
    Object.assign(f.env, { ALERTS_TO_PAPERCLIP: "health-only", PAPERCLIP_ALERTS_API_KEY: "alerts-test-only" });
    const service = paperclipStub([], [{ id: "agent-hc", name: "hermes-cloud" }]);
    f.env.PAPERCLIP_SERVICE = { fetch: async (url: string, init: RequestInit) => {
      if (init.method === "POST") { posts++; return new Response("no", { status: 409 }); }
      return service.fetch(url, init);
    } } as unknown as Fetcher;
    const report = await collectHealth(f.env);
    f.env.RECOVERY_QUEUE = { metrics: async () => ({ backlogCount: 2 }) } as unknown as Env["RECOVERY_QUEUE"];
    report.backup.ageHours = 1;
    report.backup.stale = false;
    await evaluateHealthAlerts(f.env, report);
    for (let i = 0; i < 2; i++) assert.equal((await bridgeInboxAlerts(f.env)).failed, 1);
    assert.equal(posts, 1);
  });

  it("an agent list unreadable for an hour is told once, and again only after it was readable", async () => {
    const f = createRealStateFixture();
    f.env.ALERTS_TO_PAPERCLIP = "health-only";
    const report = await collectHealth(f.env);
    const orig = globalThis.fetch;
    const sent: string[] = [];
    let telegramOk = true;
    globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
      if (!telegramOk) return new Response("no", { status: 500 });
      sent.push(JSON.parse(String(init?.body)).text);
      return Response.json({ ok: true, result: { message_id: 1 } });
    }) as typeof fetch;
    const start = Date.now();
    const at = async (minutes: number, agents: unknown, down = false) => {
      report.agents = agents as typeof report.agents;
      report.monitors = [{ target: "paperclip-hub", status: down ? "down" : "up" }] as typeof report.monitors;
      await evaluateHealthAlerts(f.env, report, start + minutes * 60_000);
      return sent.length;
    };
    const unread = { ok: false, error: "http_503", items: [] };
    const readable = { ok: true, error: null, items: [{ id: "a", name: "hermes-cloud", status: "idle" }] };
    try {
      assert.equal(await at(0, unread), 0);
      assert.equal(await at(55, unread), 0);
      telegramOk = false;
      assert.equal(await at(60, unread), 0);
      telegramOk = true;
      assert.equal(await at(65, unread), 1);
      assert.equal(await at(500, unread), 1);
      assert.match(sent[0], /agent list for 65 minutes/);
      assert.equal(await at(505, readable), 1);
      assert.equal(await at(510, { ok: true, error: null, items: [] }), 1);
      assert.equal(await at(575, { ok: true, error: null, items: [] }), 2);
      // While Paperclip itself is down its own alert covers this.
      await at(580, readable);
      await at(585, unread, true);
      assert.equal(await at(700, unread, true), 2);
    } finally {
      globalThis.fetch = orig;
    }
  });

  it("a /status recheck leaves the down and recovered changes for the scheduled run", async () => {
    const f = createRealStateFixture();
    Object.assign(f.env, { TELEGRAM_WEBHOOK_SECRET: "test-telegram-secret", TELEGRAM_APPROVAL_CHAT_ID: "1000000001" });
    f.env.SS_TELEGRAM_APPROVAL_BOT_TOKEN = { get: async () => "222:APPROVAL_BOT" } as Env["SS_TELEGRAM_APPROVAL_BOT_TOKEN"];
    const orig = globalThis.fetch;
    let up = false;
    globalThis.fetch = (async (u: unknown) => {
      if (String(u).includes("api.telegram.org")) return Response.json({ ok: true, result: { message_id: 1 } });
      return up ? Response.json({ ok: true, status: "ok", com_ok: true, result: { tools: [{ name: "stub" }] } }) : new Response("down", { status: 503 });
    }) as typeof fetch;
    let n = 0;
    const recheck = async () => {
      const res = await handleWebhook(new Request("https://edge.example/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "test-telegram-secret" },
        body: JSON.stringify({ update_id: ++n, callback_query: { id: `cb${n}`, from: { id: 1000000001 }, message: { message_id: 1, chat: { id: 1000000001 } }, data: "bot:status:recheck" } }),
      }), f.env, "telegram");
      assert.equal(res.status, 200);
    };
    const probe = (ok: boolean) => ({ target: "paperclip-hub", url: "https://paperclip-mcp.joshsimpson.me", ok, code: ok ? 200 : 503, latencyMs: 1, error: ok ? null : "http_503" });
    try {
      for (let i = 0; i < 3; i++) await recheck();
      assert.equal((await f.state.getMonitorSnapshot()).find((m) => m.target === "paperclip-hub")?.consecutive_failures, 3);
      assert.equal((await f.state.updateMonitorResult(probe(false) as any)).transition, "down_alert");
      up = true;
      await recheck();
      assert.equal((await f.state.updateMonitorResult(probe(true) as any)).transition, "recovered_alert");
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe("one repeat create after a lost answer", () => {
  const H = 3_600_000;
  /** Paperclip that loses the first `lose` creates outright, unless `keepFirst` files them without answering. */
  async function setup(opts: { lose: number; keepFirst?: boolean; status?: number; search?: () => Response | null }) {
    const f = createRealStateFixture();
    f.env.ALERTS_TO_PAPERCLIP = "health-only";
    f.env.PAPERCLIP_ALERTS_API_KEY = "alerts-test-only";
    const posts: any[] = [];
    const filed: Array<{ id: string; identifier: string; description: string }> = [];
    let searches = 0;
    f.env.PAPERCLIP_SERVICE = {
      async fetch(url: string, init: RequestInit = {}) {
        if (url.endsWith("/agents")) return Response.json([{ id: "a", name: "hermes-cloud" }]);
        if (init.method !== "POST") { searches++; return opts.search?.() ?? Response.json(filed); }
        const body = JSON.parse(String(init.body));
        posts.push(body);
        const lost = posts.length <= opts.lose;
        if (!lost || opts.keepFirst) filed.push({ id: `i${posts.length}`, identifier: `JOSA-${posts.length}`, description: body.description });
        return lost ? new Response("made up", { status: opts.status ?? 502 }) : Response.json(filed.at(-1), { status: 201 });
      },
    } as unknown as Fetcher;
    await f.state.recordAlertEvent({ eventId: "e1", sourceKey: "cloud-health:queue", op: "open", kind: "health", title: "Made up", detail: "Made up", priority: "high" });
    const age = (hours: number) => {
      const at = new Date(Date.now() - hours * H).toISOString();
      f.db.prepare("UPDATE alert_events SET created_at = ?").run(at);
      f.db.prepare("UPDATE alert_sources SET last_at = ?").run(at);
    };
    const event = () => ({ ...(f.db.prepare("SELECT status, last_error FROM alert_events").get() as { status: string; last_error: string | null }) });
    const run = () => bridgeInboxAlerts(f.env);
    return { f, posts, age, event, run, searches: () => searches };
  }

  it("waits an hour, searches twice, then sends the same create once more and files the alert", async () => {
    const t = await setup({ lose: 1 });
    await t.run();
    await t.run();
    assert.equal(t.posts.length, 1);
    assert.deepEqual(t.event(), { status: "pending", last_error: "alert_bridge_unconfirmed_create" });
    t.f.db.prepare("UPDATE alert_events SET created_at = ?").run(new Date(Date.now() - 2 * H).toISOString());
    await t.run();
    assert.equal(t.posts.length, 1, "an old alert whose create was just tried still waits");
    t.age(1.1);
    const before = t.searches();
    assert.equal((await t.run()).created, 1);
    assert.equal(t.searches() - before, 2);
    assert.equal(t.posts.length, 2);
    assert.equal(t.posts[1].idempotencyKey, t.posts[0].idempotencyKey);
    assert.equal(t.posts[1].description, t.posts[0].description);
    assert.equal(t.event().status, "done");
  });

  it("never sends more than one repeat, whatever the answer, and the alert stays stuck", async () => {
    for (const status of [502, 202, 400]) {
      const t = await setup({ lose: 1 });
      await t.run();
      t.age(2);
      const real = t.f.env.PAPERCLIP_SERVICE!.fetch as any;
      t.f.env.PAPERCLIP_SERVICE = { fetch: async (u: string, i: RequestInit = {}) => {
        if (i.method !== "POST") return real(u, i);
        t.posts.push(JSON.parse(String(i.body)));
        return new Response("{}", { status });
      } } as unknown as Fetcher;
      for (let i = 0; i < 4; i++) { t.age(2); await t.run(); }
      assert.equal(t.posts.length, 2, String(status));
      assert.equal(t.event().status, "pending");
      assert.equal((await t.run()).stuck, 1);
    }
  });

  it("never repeats a create that worked, an unclear search, or anything while the stop is on", async () => {
    const worked = await setup({ lose: 1, keepFirst: true });
    await worked.run();
    worked.age(2);
    await worked.run();
    assert.equal(worked.posts.length, 1);
    assert.equal(worked.event().status, "done");

    let answer: () => Response | null = () => null;
    const unclear = await setup({ lose: 1, search: () => answer() });
    await unclear.run();
    unclear.age(2);
    const fullPage = () => Response.json(Array.from({ length: 20 }, (_, i) => ({ id: `x${i}`, description: "another task" })));
    let n = 0;
    for (const a of [() => new Response("no", { status: 503 }), fullPage, () => (++n % 2 ? null : new Response("no", { status: 503 }))]) {
      answer = a;
      await unclear.run();
      assert.equal(unclear.posts.length, 1);
    }
    answer = () => null;
    await unclear.f.state.noteStop("made-up-stop");
    await unclear.run();
    assert.equal(unclear.posts.length, 1, "held by the stop");
    await unclear.f.state.forgetStop("made-up-stop");
    await unclear.run();
    assert.equal(unclear.posts.length, 2, "the stop did not use up the one repeat");
  });
});
