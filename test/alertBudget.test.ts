import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it, afterEach } from "node:test";
import worker from "../src/index.ts";
import {
  applyPriorityFloor,
  classifyWebhookAlertCategory,
  classifyAlert,
  dispatchTelegramAlert,
  flushAlertDigest,
  readAlertDigestState,
  type InstantAlertType,
} from "../src/alertBudget.ts";
import { resendRefusedAlerts } from "../src/telegramRetry.ts";
import { DEADMAN_KV_KEY, runMonitorCycle, sendTelegramAlert, evaluateCloudDeadManAlarm } from "../src/monitor.ts";
import { createDefaultDeps, runIncidentCycle } from "../src/incidents.ts";
import { bridgeInboxAlerts, tellStuckAlerts } from "../src/alertBridge.ts";
import { setGlobalEstop, ESTOP_KV_KEY } from "../src/estop.ts";
import { EdgeHubState } from "../src/state.ts";
import { ingestStructuredEmail } from "../src/email.ts";
import { checkWatchers } from "../src/watchers.ts";
import { checkPaperclipBackupFreshness } from "../src/paperclipBackups.ts";
import type { Env } from "../src/types.ts";

function createMemoryD1(): D1Database & { sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  const makePrepared = (sql: string) => {
    let params: unknown[] = [];
    const stmt = {
      bind(...args: unknown[]) {
        params = args;
        return stmt;
      },
      async run() {
        const res = sqlite.prepare(sql).run(...(params as []));
        return { success: true, meta: { changes: Number(res.changes) } };
      },
      async all<T = Record<string, unknown>>() {
        return { success: true, results: sqlite.prepare(sql).all(...(params as [])) as T[], meta: {} };
      },
      async first<T = Record<string, unknown>>() {
        return (sqlite.prepare(sql).get(...(params as [])) as T | undefined) ?? null;
      },
    };
    return stmt;
  };
  return {
    sqlite,
    prepare: (sql: string) => makePrepared(sql),
    async batch(stmts: Array<{ run(): Promise<unknown> }>) {
      const out = [];
      for (const st of stmts) out.push(await st.run());
      return out;
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 1 };
    },
  } as unknown as D1Database & { sqlite: DatabaseSync };
}

async function queueRows(env: Env): Promise<Array<{ id: number; text: string }>> {
  const sqlite = (env.OPS_DB as unknown as { sqlite: DatabaseSync }).sqlite;
  try {
    return sqlite.prepare("SELECT id, text FROM alert_digest_queue ORDER BY id").all() as Array<{ id: number; text: string }>;
  } catch {
    return []; // schema not created yet: nothing was ever queued
  }
}

function createMemoryKV() {
  const store = new Map<string, string>();
  let writes = 0;
  const kv = {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      writes++;
      store.set(key, String(value));
    },
    async delete(key: string) {
      writes++;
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
  return {
    kv,
    store,
    getWrites: () => writes,
    resetWrites: () => {
      writes = 0;
    },
  };
}

function createFixture(overrides: Partial<Env> = {}) {
  const db = new DatabaseSync(":memory:");
  const kvBox = createMemoryKV();
  const paperclipCreates: Array<{ title: string; description: string; priority: string }> = [];
  const telegramPings: string[] = [];
  let telegramOk = true;
  let state!: EdgeHubState;

  const paperclipBinding = {
    async fetch(url: string, init: RequestInit = {}) {
      const path = new URL(url).pathname;
      const method = init.method || "GET";
      if (path === "/api/health") return Response.json({ status: "ok" });
      if (method === "GET" && path.endsWith("/agents")) return Response.json([]);
      if (method === "POST" && path.endsWith("/issues")) {
        const body = JSON.parse(String(init.body || "{}")) as {
          title: string;
          description: string;
          priority: string;
        };
        paperclipCreates.push(body);
        return Response.json(
          { id: `iss-${paperclipCreates.length}`, identifier: `JOSA-D${paperclipCreates.length}` },
          { status: 201 },
        );
      }
      if (method === "GET" && path.endsWith("/issues")) return Response.json([]);
      return Response.json({ ok: true });
    },
  } as unknown as Fetcher;

  const env = {
    HUB_STATE: {
      idFromName: () => "primary" as unknown as DurableObjectId,
      get: () => state as unknown as DurableObjectStub,
    },
    OAUTH_KV: kvBox.kv,
    OPS_DB: createMemoryD1(),
    INTAKE_QUEUE: { async send() {} },
    PAPERCLIP_SERVICE: paperclipBinding,
    ALERTS_TO_PAPERCLIP: "true",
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
    ZOTERO_MCP_URL: "https://zotero-mcp.joshsimpson.me",
    ACCESS_TEAM_DOMAIN: "young-star-3948.cloudflareaccess.com",
    AI_GATEWAY_ID: "josh-ai-gateway",
    CF_ACCOUNT_ID: "3595a7fd319d3f70688957006273406a",
    ...overrides,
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

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("api.telegram.org")) {
      const body = JSON.parse(String(init?.body || "{}")) as { text?: string };
      if (!telegramOk) {
        return new Response("telegram error", { status: 500 });
      }
      telegramPings.push(String(body.text ?? ""));
      return Response.json({ ok: true, result: { message_id: telegramPings.length } });
    }
    return Response.json({ ok: true, status: "ok", com_ok: true, name: "OpenClaw", result: { tools: [{ name: "stub" }] } }, { status: 200 });
  }) as typeof fetch;

  return {
    env,
    db,
    state,
    kvBox,
    telegramPings,
    paperclipCreates,
    setTelegramOk(ok: boolean) {
      telegramOk = ok;
    },
  };
}

const origFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = origFetch;
});

describe("alert budget classification", () => {
  it("classifies outages, every safety type, and unclear types as INSTANT", () => {
    const instantTypes: Array<InstantAlertType | string | undefined> = [
      "outage",
      "estop",
      "guard_trip",
      "phi_stop",
      "secret_leak",
      "failed_backup",
      "failed_restore",
      "unknown",
      "",
      undefined,
      "some_new_unclear_type",
    ];
    for (const t of instantTypes) {
      assert.equal(classifyAlert(t), "INSTANT", `expected ${String(t)} to be INSTANT`);
    }
  });

  it("classifies routine types as ROUTINE", () => {
    for (const t of ["guideline_update", "health_audit", "url_research", "email_notice", "routine_notice"]) {
      assert.equal(classifyAlert(t), "ROUTINE", `expected ${t} to be ROUTINE`);
    }
  });
});

describe("alert budget delivery rules", () => {
  it("an outage still sends immediately (incident engine down/flapping and dead-man)", async () => {
    const f = createFixture();
    const deps = createDefaultDeps(f.env, []);
    let t = Date.parse("2026-12-19T10:00:00Z");

    // First failure repairs, second failure raises instant outage alert.
    await runIncidentCycle(f.env, [{ key: "checkin:hermes-cloud", ok: false }], deps, { nowMs: (t += 1000) });
    await runIncidentCycle(f.env, [{ key: "checkin:hermes-cloud", ok: false }], deps, { nowMs: (t += 1000) });

    assert.equal(f.telegramPings.length, 1);
    assert.match(f.telegramPings[0], /^RED: Connection down after one repair attempt: checkin:hermes-cloud/);
    assert.equal((await queueRows(f.env)).length, 0);

    // Dead-man alarm also sends immediately.
    await f.kvBox.kv.put(
      DEADMAN_KV_KEY,
      JSON.stringify({
        last_seen_ms: t - 3600 * 1000,
        last_seen_at: new Date(t - 3600 * 1000).toISOString(),
        source: "monitor-cycle",
        alerted: false,
      }),
    );
    const dm = await evaluateCloudDeadManAlarm(f.env, { nowMs: t, notify: true });
    assert.equal(dm.alerted, true);
    assert.equal(f.telegramPings.length, 2);
    assert.match(f.telegramPings[1], /^RED: Cloud dead-man alarm triggered/);

    // Flapping outage (4th incident within 24h) also sends immediately.
    await runIncidentCycle(f.env, [{ key: "checkin:hermes-cloud", ok: true }], deps, { nowMs: (t += 1000) });
    for (let i = 0; i < 2; i++) {
      await runIncidentCycle(f.env, [{ key: "checkin:hermes-cloud", ok: false }], deps, { nowMs: (t += 1000) });
      await runIncidentCycle(f.env, [{ key: "checkin:hermes-cloud", ok: false }], deps, { nowMs: (t += 1000) });
      await runIncidentCycle(f.env, [{ key: "checkin:hermes-cloud", ok: true }], deps, { nowMs: (t += 1000) });
    }
    await runIncidentCycle(f.env, [{ key: "checkin:hermes-cloud", ok: false }], deps, { nowMs: (t += 1000) });
    await runIncidentCycle(f.env, [{ key: "checkin:hermes-cloud", ok: false }], deps, { nowMs: (t += 1000) });
    assert.ok(f.telegramPings.some((p) => p.startsWith("RED: Connection flapping: checkin:hermes-cloud")));
    assert.equal((await queueRows(f.env)).length, 0);
  });

  it("each safety type and any unclear type still sends immediately", async () => {
    const f = createFixture();
    const cases: Array<{ category?: string; text: string }> = [
      { category: "estop", text: "ESTOP engaged by josh" },
      { category: "guard_trip", text: "Guard tripped on protected path" },
      { category: "phi_stop", text: "PHI stop: clinical details blocked" },
      { category: "secret_leak", text: "Secret scanning alert on repo" },
      { category: "failed_backup", text: "RED: Backup upload missed" },
      { category: "failed_restore", text: "RED: Backup restore verification failed" },
      { category: undefined, text: "Unclear alert defaults to instant" },
      { category: "unclassified_custom", text: "Unknown alert type defaults to instant" },
    ];

    for (const c of cases) {
      const res = await dispatchTelegramAlert(f.env, c.text, { category: c.category });
      assert.equal(res.urgency, "INSTANT");
      assert.equal(res.sent, true);
      assert.equal(res.queued, false);
      assert.equal(res.action, "sent_instant");
    }

    assert.equal(f.telegramPings.length, cases.length);
    assert.equal((await queueRows(f.env)).length, 0);

    // Real failed-backup check path sends immediately too.
    const backupRes = await checkPaperclipBackupFreshness(f.env, { nowMs: Date.parse("2026-12-19T12:00:00Z") });
    assert.equal(backupRes.problem, "binding_missing");
    assert.equal(backupRes.alertSent, true);
    assert.equal(f.telegramPings.length, cases.length + 1);
  });

  it("a routine item sends nothing immediately and appears in the 07:30 AWST digest exactly once", async () => {
    const f = createFixture();
    // 2026-12-19 22:00 AWST = 2026-12-19T14:00:00Z (before 2026-12-20 07:30 AWST)
    const queuedAt = Date.parse("2026-12-19T14:00:00Z");

    const r1 = await dispatchTelegramAlert(
      f.env,
      "Guideline update detected: TGA Safety Alerts\nURL: https://www.tga.gov.au/safety\nPayload: full text",
      {
        category: "guideline_update",
        digestText: "Guideline update: TGA Safety Alerts",
        nowMs: queuedAt,
      },
    );
    assert.equal(r1.urgency, "ROUTINE");
    assert.equal(r1.sent, false);
    assert.equal(r1.queued, true);
    assert.equal(r1.action, "queued_digest");
    assert.equal(f.telegramPings.length, 0);

    // Inbound high-priority email also queues short fixed text with NO subject/body payload.
    const emailRes = await ingestStructuredEmail(f.env, {
      from: "sender@example.com",
      to: "hub@joshsimpson.me",
      subject: "Urgent invoice notice",
      text: "Sensitive email payload that must never reach the digest KV store",
    });
    assert.equal(emailRes.ok, true);
    assert.equal(emailRes.alertSent, false);
    assert.equal(f.telegramPings.length, 0);

    // Stored KV text contains only short fixed lines and zero raw payloads.
    const stored = await readAlertDigestState(f.env);
    assert.ok(stored);
    assert.equal(stored.items.length, 2);
    const rawKv = JSON.stringify(await queueRows(f.env));
    assert.doesNotMatch(rawKv, /Sensitive email payload/);
    assert.doesNotMatch(rawKv, /Urgent invoice notice/);
    assert.doesNotMatch(rawKv, /https:\/\/www\.tga\.gov\.au/);

    // Before 07:30 AWST (07:25 AWST = 2026-12-19T23:25:00Z): nothing sent.
    const beforeDigest = await flushAlertDigest(f.env, Date.parse("2026-12-19T23:25:00Z"));
    assert.equal(beforeDigest.sent, false);
    assert.equal(f.telegramPings.length, 0);
    assert.equal(f.paperclipCreates.length, 0);

    // At 07:30 AWST (2026-12-19T23:30:00Z): one Telegram digest + one Paperclip task through alert bridge, then cleared.
    const atDigest = await flushAlertDigest(f.env, Date.parse("2026-12-19T23:30:00Z"));
    assert.equal(atDigest.sent, true);
    assert.equal(atDigest.telegramSent, true);
    assert.equal(atDigest.paperclipRecorded, true);
    assert.equal(atDigest.awstDate, "2026-12-20");
    assert.equal(f.telegramPings.length, 1);
    assert.match(f.telegramPings[0], /Daily Edge Hub digest \(2026-12-20 07:30 AWST/);
    assert.match(f.telegramPings[0], /Guideline update: TGA Safety Alerts/);

    // Drain alert bridge -> exactly one Paperclip task created.
    const bridged = await bridgeInboxAlerts(f.env);
    assert.equal(bridged.created, 1);
    assert.equal(f.paperclipCreates.length, 1);
    assert.match(f.paperclipCreates[0].title, /Daily Edge Hub alert digest \(2026-12-20\)/);
    assert.match(f.paperclipCreates[0].description, /Guideline update: TGA Safety Alerts/);

    // Stored items from before the 07:30 cutoff are cleared after digest.
    const afterState = await readAlertDigestState(f.env);
    assert.equal(afterState?.items.some((i) => i.text.includes("TGA Safety Alerts")), false);
    assert.equal(afterState?.last_sent_date, "2026-12-20");

    // Re-running flush at 07:35 AWST sends nothing again.
    const repeat = await flushAlertDigest(f.env, Date.parse("2026-12-19T23:35:00Z"));
    assert.equal(repeat.sent, false);
    assert.equal(f.telegramPings.length, 1);
    assert.equal(f.paperclipCreates.length, 1);
  });

  it("an empty day sends no digest and writes nothing", async () => {
    const f = createFixture();

    const res = await flushAlertDigest(f.env, Date.parse("2026-12-19T23:30:00Z"));
    assert.equal(res.sent, false);
    assert.equal(res.itemCount, 0);
    assert.equal(f.telegramPings.length, 0);
    assert.equal(f.paperclipCreates.length, 0);
    assert.equal((f.env.OPS_DB as unknown as { sqlite: DatabaseSync }).sqlite.prepare("SELECT COUNT(*) AS n FROM alert_digest_sent").get()!.n, 0);
  });

  it("routine items queued after 07:30 AWST wait until the next day's 07:30 AWST digest", async () => {
    const f = createFixture();
    // 2026-12-20 10:00 AWST = 2026-12-20T02:00:00Z
    const midMorning = Date.parse("2026-12-20T02:00:00Z");
    await sendTelegramAlert(f.env, "Health audit: 4/4 healthy", {
      category: "health_audit",
      digestText: "Health audit: 4/4 healthy",
      nowMs: midMorning,
    });
    assert.equal(f.telegramPings.length, 0);

    // 5 minutes later (10:05 AWST): must NOT flush today.
    const sameDay = await flushAlertDigest(f.env, midMorning + 5 * 60_000);
    assert.equal(sameDay.sent, false);
    assert.equal(f.telegramPings.length, 0);

    // Next morning at 07:30 AWST (2026-12-20T23:30:00Z -> 2026-12-21 AWST): flushes once.
    const nextMorning = await flushAlertDigest(f.env, Date.parse("2026-12-20T23:30:00Z"));
    assert.equal(nextMorning.sent, true);
    assert.equal(nextMorning.awstDate, "2026-12-21");
    assert.equal(f.telegramPings.length, 1);
    assert.match(f.telegramPings[0], /Health audit: 4\/4 healthy/);
  });

  it("ESTOP active (or corrupt ESTOP state) keeps today's behaviour and sends routine alerts immediately", async () => {
    const f = createFixture();
    const now = Date.parse("2026-12-19T14:00:00Z");
    await setGlobalEstop(f.env, { reason: "owner freeze", setBy: "josh:cli", source: "cli", nowMs: now });

    const res = await dispatchTelegramAlert(f.env, "Guideline update detected: RANZCP", {
      category: "guideline_update",
      digestText: "Guideline update: RANZCP",
      nowMs: now,
    });
    assert.equal(res.urgency, "ROUTINE");
    assert.equal(res.action, "sent_estop");
    assert.equal(res.sent, true);
    assert.equal(res.queued, false);
    assert.equal(f.telegramPings.length, 1);
    assert.equal((await queueRows(f.env)).length, 0);

    // Corrupt ESTOP state (fail-closed) also sends immediately.
    await f.kvBox.kv.put(ESTOP_KV_KEY, "{corrupt json");
    const corruptRes = await dispatchTelegramAlert(f.env, "URL research ready", {
      category: "url_research",
      digestText: "URL research ready (1 page)",
      nowMs: now,
    });
    assert.equal(corruptRes.action, "sent_estop");
    assert.equal(corruptRes.sent, true);
    assert.equal(f.telegramPings.length, 2);
  });

  it("retries cleanly if Telegram fails at 07:30 AWST without duplicating the Paperclip task", async () => {
    const f = createFixture();
    await dispatchTelegramAlert(f.env, "URL research ready", {
      category: "url_research",
      digestText: "URL research ready (2 pages)",
      nowMs: Date.parse("2026-12-19T15:00:00Z"),
    });

    // First attempt fails on Telegram -> items remain stored for retry.
    f.setTelegramOk(false);
    const failed = await flushAlertDigest(f.env, Date.parse("2026-12-19T23:30:00Z"));
    assert.equal(failed.sent, false);
    assert.equal(failed.telegramSent, false);
    assert.equal((await readAlertDigestState(f.env))?.items.length, 1);

    // Next 5-minute tick succeeds -> one Telegram message, still one Paperclip task, items cleared.
    f.setTelegramOk(true);
    const retry = await flushAlertDigest(f.env, Date.parse("2026-12-19T23:35:00Z"));
    assert.equal(retry.sent, true);
    assert.equal(f.telegramPings.length, 1);
    assert.equal((await readAlertDigestState(f.env))?.items.length, 0);

    const bridged = await bridgeInboxAlerts(f.env);
    assert.equal(bridged.created, 1);
    assert.equal(f.paperclipCreates.length, 1);
  });

  it("redacts secrets and hides a patient number passed into a routine digest item", async () => {
    const f = createFixture();
    await dispatchTelegramAlert(f.env, "Routine note", {
      category: "routine_notice",
      digestText: "Patient John Citizen UMRN A1234567 sk-1234567890abcdefghijklmnop",
      nowMs: Date.parse("2026-12-19T15:00:00Z"),
    });
    const rawKv = JSON.stringify(await queueRows(f.env));
    assert.doesNotMatch(rawKv, /A1234567|sk-1234567890/);
    assert.match(rawKv, /\[patient number hidden\]/);
  });

  it("existing 5-minute scheduled cron flushes the 07:30 AWST digest and bridges to Paperclip", async () => {
    const f = createFixture();
    await dispatchTelegramAlert(f.env, "Guideline update detected: NMBA", {
      category: "guideline_update",
      digestText: "Guideline update: NMBA",
      nowMs: Date.parse("2026-12-19T16:00:00Z"),
    });
    assert.equal(f.telegramPings.length, 0);

    const promises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        promises.push(p);
      },
    } as unknown as ExecutionContext;

    const scheduledTime = Date.parse("2026-12-19T23:30:00Z");
    const origDateNow = Date.now;
    Date.now = () => scheduledTime;
    try {
      await worker.scheduled(
        { cron: "*/5 * * * *", scheduledTime } as ScheduledController,
        f.env,
        ctx,
      );
      await Promise.all(promises);
    } finally {
      Date.now = origDateNow;
    }

    assert.equal(f.telegramPings.length, 2);
    assert.ok(f.telegramPings.some((t) => /Guideline update: NMBA/.test(t)));
    assert.ok(f.telegramPings.some((t) => /Edge Hub digest/.test(t)));
    assert.equal(f.paperclipCreates.length, 1);
    assert.match(f.paperclipCreates[0].title, /Daily Edge Hub alert digest \(2026-12-20\)/);
  });

  it("delays the digest when a pre-21:00 AWST cron executes after 21:00 AWST", async () => {
    const f = createFixture();
    await dispatchTelegramAlert(f.env, "Guideline update detected: NMBA", {
      category: "guideline_update",
      digestText: "Guideline update: NMBA",
      nowMs: Date.parse("2026-12-22T08:00:00Z"), // 16:00 AWST
    });
    assert.equal(f.telegramPings.length, 0);

    const promises: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        promises.push(p);
      },
    } as unknown as ExecutionContext;

    const scheduledTime = Date.parse("2026-12-22T12:55:00Z"); // 20:55 AWST
    const delayedExecutionTime = Date.parse("2026-12-22T13:01:00Z"); // 21:01 AWST
    const origDateNow = Date.now;
    Date.now = () => delayedExecutionTime;
    try {
      await worker.scheduled(
        { cron: "*/5 * * * *", scheduledTime } as ScheduledController,
        f.env,
        ctx,
      );
      await Promise.all(promises);
    } finally {
      Date.now = origDateNow;
    }

    assert.equal(f.telegramPings.length, 0);
    assert.equal(f.paperclipCreates.length, 0);
    assert.equal((await queueRows(f.env)).length, 1);
  });

  it("classifier: breach and credential(s) are secret_leak; priority floor keeps critical INSTANT", () => {
    for (const t of ["Data breach detected", "Leaked credentials found in repo", "credential exposure", "credentials posted"]) {
      assert.equal(classifyWebhookAlertCategory("other", "alert", t), "secret_leak", t);
    }
    assert.equal(applyPriorityFloor("email_notice", "critical"), "unknown");
    assert.equal(applyPriorityFloor("routine_notice", null), "unknown");
    assert.equal(applyPriorityFloor("routine_notice", "high"), "routine_notice");
    assert.equal(applyPriorityFloor("outage", "high"), "outage");
  });

  it("email: critical is INSTANT; high is queued; high with outage/leak/backup/restore content is INSTANT", async () => {
    const send = async (subject: string, text: string, priority: string, summary: string) => {
      const f = createFixture();
      const env = { ...f.env, AI: undefined } as Env;
      const res = await ingestStructuredEmail(env, { from: "a@example.com", to: "hub@joshsimpson.me", subject, text, dryRun: false });
      return { f, res, priority, summary };
    };
    // Default triage (no AI binding) yields the heuristic priority; use subjects that map to high/critical.
    const crit = await send("CRITICAL outage urgent: server down", "production is down", "critical", "");
    assert.equal(crit.res.alertSent, true);
    assert.equal(crit.f.telegramPings.length, 1);
    assert.equal((await queueRows(crit.f.env)).length, 0);

    const routine = await send("Urgent invoice notice", "please review", "high", "");
    assert.equal(routine.f.telegramPings.length, 0);
    assert.equal((await queueRows(routine.f.env)).length, 1);

    for (const subj of ["Urgent: nightly backup failed", "Urgent: restore failed verification", "Urgent: credentials leaked", "Urgent: tunnel outage"]) {
      const r = await send(subj, "details", "high", "");
      assert.equal(r.f.telegramPings.length, 1, subj);
      assert.equal((await queueRows(r.f.env)).length, 0, subj);
    }
  });

  it("webhook: a critical GitHub PR notice is INSTANT while a high one is queued", async () => {
    for (const [urgency, instant] of [["critical", true], ["high", false]] as const) {
      const f = createFixture();
      const fake = { ...f.env } as Env;
      const category = applyPriorityFloor(
        classifyWebhookAlertCategory("github", "pull_request.opened", "PR opened"),
        urgency === "critical" ? null : "high",
      );
      const res = await dispatchTelegramAlert(fake, "[GITHUB] PR", { category, digestText: "github notice" });
      assert.equal(res.urgency, instant ? "INSTANT" : "ROUTINE", urgency);
      assert.equal(f.telegramPings.length, instant ? 1 : 0);
    }
  });

  it("D1 unavailable: a routine alert is sent immediately (fail-safe)", async () => {
    const f = createFixture({ OPS_DB: undefined });
    const res = await dispatchTelegramAlert(f.env, "Guideline update", { category: "guideline_update", digestText: "x" });
    assert.equal(res.sent, true);
    assert.equal(res.queued, false);
    assert.equal(f.telegramPings.length, 1);
  });

  it("an interleaved queue call during a flush loses nothing and sends nothing twice", async () => {
    const f = createFixture();
    const real = f.env.OPS_DB as unknown as D1Database & { sqlite: DatabaseSync };
    const t0 = Date.parse("2026-12-19T14:00:00Z");
    await dispatchTelegramAlert(f.env, "a", { category: "guideline_update", digestText: "Item A", nowMs: t0 });
    await dispatchTelegramAlert(f.env, "b", { category: "guideline_update", digestText: "Item B", nowMs: t0 + 1 });

    // A queue call lands between the flush's claim and its read of the items; a second flush
    // also runs concurrently from another cron tick.
    let interleaved: Promise<unknown> | null = null;
    let secondFlush: Promise<unknown> | null = null;
    const flushAt = Date.parse("2026-12-19T23:30:00Z");
    const wrapped = {
      prepare(sql: string) {
        if (/SELECT MAX\(id\)/.test(sql) && !interleaved) {
          const stmt = real.prepare(sql);
          const origFirst = stmt.first.bind(stmt);
          (stmt as unknown as { first: unknown }).first = async (...a: unknown[]) => {
            interleaved = dispatchTelegramAlert(f.env, "c", { category: "guideline_update", digestText: "Item C", nowMs: t0 + 2 });
            await interleaved;
            secondFlush = flushAlertDigest(f.env, flushAt + 1000);
            await secondFlush;
            return (origFirst as (...x: unknown[]) => Promise<unknown>)(...a);
          };
          return stmt;
        }
        return real.prepare(sql);
      },
      batch: real.batch.bind(real),
      exec: real.exec.bind(real),
      sqlite: real.sqlite,
    } as unknown as D1Database;
    (f.env as unknown as { OPS_DB: D1Database }).OPS_DB = wrapped;

    const first = await flushAlertDigest(f.env, flushAt);
    assert.equal(first.sent, true);
    assert.ok(interleaved && secondFlush);
    // Second concurrent flush saw the date already claimed: no double send.
    assert.equal(f.telegramPings.length, 1);
    const digest = f.telegramPings[0];
    assert.match(digest, /Item A/);
    assert.match(digest, /Item B/);
    // Item C was queued after the claim: either sent in this digest or kept, never lost.
    const left = (await queueRows(f.env)).map((r) => r.text);
    const inDigest = /Item C/.test(digest);
    assert.equal(inDigest || left.includes("Item C"), true);
    assert.equal(inDigest && left.includes("Item C"), false);
    assert.equal(left.includes("Item A") || left.includes("Item B"), false);
  });

  it("a failed Telegram send deletes the date marker so the next tick retries once", async () => {
    const f = createFixture();
    await dispatchTelegramAlert(f.env, "a", { category: "url_research", digestText: "R1", nowMs: Date.parse("2026-12-19T14:00:00Z") });
    f.setTelegramOk(false);
    const bad = await flushAlertDigest(f.env, Date.parse("2026-12-19T23:30:00Z"));
    assert.equal(bad.sent, false);
    const sqlite = (f.env.OPS_DB as unknown as { sqlite: DatabaseSync }).sqlite;
    assert.equal((sqlite.prepare("SELECT COUNT(*) AS n FROM alert_digest_sent").get() as { n: number }).n, 0);
    assert.equal((await queueRows(f.env)).length, 1);
    f.setTelegramOk(true);
    assert.equal((await flushAlertDigest(f.env, Date.parse("2026-12-19T23:35:00Z"))).sent, true);
    assert.equal((await flushAlertDigest(f.env, Date.parse("2026-12-19T23:40:00Z"))).sent, false);
    assert.equal(f.telegramPings.length, 1);
  });

  const queueNotices = async (f: ReturnType<typeof createFixture>, count: number, text = (i: number) => `Notice number ${i}`) => {
    for (let i = 0; i < count; i++) {
      await dispatchTelegramAlert(f.env, "x", { category: "routine_notice", digestText: text(i), nowMs: Date.parse("2026-12-19T14:00:00Z") + i });
    }
  };

  it("shows every line when more than 50 are queued; a Paperclip failure does not block Telegram", async () => {
    const f = createFixture();
    await queueNotices(f, 53);
    (f.state as unknown as { recordAlertEvent: unknown }).recordAlertEvent = async () => {
      throw new Error("paperclip down");
    };
    const res = await flushAlertDigest(f.env, Date.parse("2026-12-19T23:30:00Z"));
    assert.equal(res.sent, true);
    assert.equal(res.paperclipRecorded, false);
    assert.equal(f.telegramPings.length, 1);
    for (let i = 0; i < 53; i++) assert.match(f.telegramPings[0], new RegExp(`^- Notice number ${i}$`, "m"));
    assert.equal((await queueRows(f.env)).length, 0);
  });

  it("splits a long digest and, when a part fails, deletes and repeats nothing wrongly", async () => {
    const f = createFixture();
    await queueNotices(f, 60, (i) => `Notice ${i}: ${"made up words ".repeat(9)}`);
    const inner = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      ++calls === 2 ? new Response("telegram error", { status: 500 }) : inner(input, init)) as typeof fetch;

    const first = await flushAlertDigest(f.env, Date.parse("2026-12-19T23:30:00Z"));
    assert.equal(first.sent, false);
    assert.equal(first.telegramSent, true);
    const left = (await queueRows(f.env)).length;
    assert.ok(left > 0 && left < 60);

    assert.equal((await flushAlertDigest(f.env, Date.parse("2026-12-19T23:35:00Z"))).sent, true);
    assert.equal((await queueRows(f.env)).length, 0);
    assert.ok(f.telegramPings.length >= 2);
    assert.ok(f.telegramPings.every((t) => t.length <= 3500));
    assert.match(f.telegramPings[0], /part 1 of \d/);
    const shown = f.telegramPings.join("\n");
    for (let i = 0; i < 60; i++) assert.equal(shown.split(`- Notice ${i}:`).length, 2, `line ${i} shown once`);
  });

  it("sends at most four parts a day and keeps the rest for the next one", async () => {
    const f = createFixture();
    await queueNotices(f, 200, (i) => `Notice ${i}: ${"made up words ".repeat(9)}`);
    assert.equal((await flushAlertDigest(f.env, Date.parse("2026-12-19T23:30:00Z"))).sent, true);
    const left = (await queueRows(f.env)).length;
    assert.equal(f.telegramPings.length, 4);
    assert.match(f.telegramPings[3], new RegExp(`\\+${left} more in tomorrow's digest`));
    assert.equal((await flushAlertDigest(f.env, Date.parse("2026-12-19T23:35:00Z"))).sent, false);
    assert.equal((await flushAlertDigest(f.env, Date.parse("2026-12-20T23:30:00Z"))).sent, true);
    assert.ok((await queueRows(f.env)).length < left);
  });

  it("finishes a digest that a crash cut short, but never takes over one still running", async () => {
    const f = createFixture();
    await queueNotices(f, 2);
    const at = Date.parse("2026-12-19T23:30:00Z");
    const sqlite = (f.env.OPS_DB as unknown as { sqlite: DatabaseSync }).sqlite;
    sqlite.prepare("INSERT INTO alert_digest_sent (awst_date, claimed_at) VALUES (?, ?)").run("2026-12-20", at);
    assert.equal((await flushAlertDigest(f.env, at, at + 60_000)).sent, false);
    assert.equal((await flushAlertDigest(f.env, at + 300_000, at + 300_000)).sent, true);
    assert.equal(f.telegramPings.length, 1);
    // Finished for the day: a later line waits for tomorrow.
    await queueNotices(f, 1);
    assert.equal((await flushAlertDigest(f.env, at + 900_000, at + 900_000)).sent, false);
    assert.equal(f.telegramPings.length, 1);
  });

  it("health audit summary: all healthy is routine (queued); any target down is an outage (instant)", async () => {
    const { EdgeJobWorkflow } = await import("../src/workflow.ts");
    const run = async (failProbes: boolean) => {
      const f = createFixture();
      const inner = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (!url.includes("api.telegram.org") && failProbes) return new Response("down", { status: 503 });
        return inner(input, init);
      }) as typeof fetch;
      const wf = new (EdgeJobWorkflow as unknown as new (ctx: unknown, env: Env) => {
        run(ev: unknown, step: unknown): Promise<{ alertsSent: string[] }>;
      })({}, f.env);
      const step = { do: async (_n: string, fn: () => Promise<unknown>) => fn() };
      const out = await wf.run({ payload: { kind: "health-audit", notify: true }, instanceId: "i1" }, step);
      return { f, out };
    };
    const healthy = await run(false);
    assert.equal(healthy.f.telegramPings.length, 0);
    assert.equal((await queueRows(healthy.f.env)).length, 1);
    const down = await run(true);
    assert.equal(down.f.telegramPings.length, 1);
    assert.match(down.f.telegramPings[0], /Health audit: \d+\/\d+ healthy/);
    assert.equal((await queueRows(down.f.env)).length, 0);
  });
});

describe("outside watch hears about failed jobs", () => {
  // Midday in Perth: the digest is held at night, so the real clock would change the result.
  const realNow = Date.now;
  const RealDate = Date;
  before(() => {
    const midday = Math.floor(realNow() / 86_400_000) * 86_400_000 + 4 * 3_600_000;
    // `new Date()` has to agree with Date.now(), or the tests fail in the morning in Perth.
    globalThis.Date = class extends RealDate {
      constructor(...args: any[]) { super(...((args.length ? args : [Date.now()]) as [number])); }
    } as DateConstructor;
    Date.now = () => midday;
  });
  after(() => { globalThis.Date = RealDate; });

  /** The pings of `runs` five-minute runs. A run that sends none shows as "none". */
  async function pingsFor(prepare: (f: ReturnType<typeof createFixture>) => Promise<void> | void, runs = 1, between: (f: ReturnType<typeof createFixture>, run: number) => void = () => {}) {
    const f = createFixture({ HEALTHCHECKS_HUB_PING_URL: "https://hc-ping.com/11111111-2222-3333-4444-555555555555" } as Partial<Env>);
    await prepare(f);
    const inner = globalThis.fetch;
    const pings: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://hc-ping.com/")) return inner(input, init);
      pings.push(url.endsWith("/fail") ? "fail" : "ok");
      return new Response("OK");
    }) as typeof fetch;
    for (let run = 1; run <= runs; run++) {
      between(f, run);
      const waited: Promise<unknown>[] = [];
      await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: Date.now() } as ScheduledController, f.env, {
        waitUntil: (p: Promise<unknown>) => waited.push(p),
      } as unknown as ExecutionContext);
      await Promise.all(waited);
      if (pings.length < run) pings.push("none");
    }
    globalThis.fetch = inner;
    return pings;
  }
  const stuckEvent = async (f: ReturnType<typeof createFixture>, hoursAgo: number) => {
    await f.state.recordAlertEvent({ eventId: "e1", sourceKey: "ci:made-up", op: "open", kind: "ci", title: "Made up", detail: "Made up", priority: "high" } as Parameters<EdgeHubState["recordAlertEvent"]>[0]);
    f.db.prepare("UPDATE alert_events SET created_at = ?").run(new Date(Date.now() - hoursAgo * 3_600_000).toISOString());
    const service = f.env.PAPERCLIP_SERVICE!;
    f.env.PAPERCLIP_SERVICE = {
      fetch: async (url: string, init: RequestInit = {}) =>
        init.method === "POST" ? new Response("no", { status: 500 }) : service.fetch(url, init),
    } as unknown as Fetcher;
  };

  /** An alert recorded two hours before `nowMs`. */
  const addStuck = async (f: ReturnType<typeof createFixture>, id: string, sourceKey: string, nowMs: number) => {
    f.db.prepare(`INSERT INTO alert_events (event_id, source_key, op, kind, title, detail, priority, created_at)
      VALUES (?, ?, 'open', 'health', 'Made up', 'Made up', 'high', ?)`).run(id, sourceKey, new Date(nowMs - 2 * 3_600_000).toISOString());
  };

  it("a manual probe cannot hide a missed scheduled heartbeat, and recovery alerts once", async () => {
    let alerts: string[] = [];
    await pingsFor(async f => {
      alerts = f.telegramPings;
      const last = Date.now() - 3600000;
      await f.kvBox.kv.put(DEADMAN_KV_KEY, JSON.stringify({
        last_seen_ms: last, last_seen_at: new Date(last).toISOString(), source: "monitor-cycle", alerted: false,
      }));
      await runMonitorCycle(f.env, { flushInboxIfHealthy: false, notifyOnTransition: false });
      assert.equal((await evaluateCloudDeadManAlarm(f.env, { notify: false })).triggered, true);
    }, 2);
    assert.equal(alerts.filter(s => s.startsWith("RED: Cloud dead-man alarm triggered")).length, 1);
  });

  it("an alarm Telegram refuses is kept and sent once on the next run", async () => {
    let alerts: string[] = [];
    let refuse = false;
    await pingsFor(async f => {
      alerts = f.telegramPings;
      const last = Date.now() - 3600000;
      await f.kvBox.kv.put(DEADMAN_KV_KEY, JSON.stringify({
        last_seen_ms: last, last_seen_at: new Date(last).toISOString(), source: "monitor-cycle", alerted: false,
      }));
      const telegram = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (refuse && url.includes("api.telegram.org")) return Response.json({ ok: false, error_code: 429 }, { status: 429 });
        return telegram(input, init);
      }) as typeof fetch;
    }, 3, (_f, run) => { refuse = run === 1; });
    assert.equal(alerts.filter(s => s.includes("Cloud dead-man alarm triggered")).length, 1);
  });

  it("a heartbeat write refused straight after the alarm doesn't fail the run", async () => {
    let refused = 0;
    const pings = await pingsFor(async f => {
      const last = Date.now() - 3600000;
      await f.kvBox.kv.put(DEADMAN_KV_KEY, JSON.stringify({
        last_seen_ms: last, last_seen_at: new Date(last).toISOString(), source: "monitor-cycle", alerted: false,
      }));
      const kv = f.env.OAUTH_KV as unknown as { put: (key: string, ...rest: unknown[]) => Promise<void> };
      const put = kv.put.bind(kv);
      let writes = 0;
      kv.put = async (key, ...rest) => {
        if (key === DEADMAN_KV_KEY && ++writes === 2) { refused++; throw new Error("KV PUT failed: 429 Too Many Requests"); }
        return put(key, ...rest);
      };
    });
    assert.equal(refused, 1);
    assert.deepEqual(pings, ["ok"]);
  });

  it("pings success when the jobs worked", async () => {
    assert.deepEqual(await pingsFor(() => {}), ["ok"]);
  });

  it("pings fail when the health alerts, the bridge or the digest failed", async () => {
    const boom = async () => { throw new Error("made up failure"); };
    assert.deepEqual(await pingsFor((f) => { (f.state as any).listPendingSourceHeads = boom; }, 3), ["none", "fail", "fail"], "bridge");
    assert.deepEqual(await pingsFor((f) => {
      const get = f.env.OAUTH_KV!.get.bind(f.env.OAUTH_KV) as (key: string) => Promise<string | null>;
      (f.env.OAUTH_KV as any).get = (key: string) => (key === "health:agent-list-unreadable" ? boom() : get(key));
    }, 2), ["none", "fail"], "health");
    assert.deepEqual(await pingsFor(async (f) => {
      await dispatchTelegramAlert(f.env, "x", { category: "routine_notice", digestText: "Notice", nowMs: Date.now() - 2 * 86_400_000 });
      const db = f.env.OPS_DB as unknown as { sqlite: DatabaseSync };
      db.sqlite.exec("DROP TABLE alert_digest_sent");
    }, 2), ["none", "fail"], "digest");
  });

  it("one brief failed run pages nobody, a good run resets the count, and an unusable count fails at once", async () => {
    const boom = async () => { throw new Error("made up failure"); };
    const failOn = (bad: number[]) => (f: ReturnType<typeof createFixture>, run: number) => {
      if (bad.includes(run)) (f.state as any).alertEventCounts = boom;
      else delete (f.state as any).alertEventCounts;
    };
    assert.deepEqual(await pingsFor(() => {}, 7, failOn([1, 5, 6])), ["none", "ok", "ok", "ok", "none", "fail", "ok"]);
    assert.deepEqual(await pingsFor(() => {}, 6, failOn([1, 3, 6])), ["none", "ok", "fail", "ok", "ok", "fail"], "failing every second or third run is heard");
    for (const op of ["get", "put"] as const) {
      assert.deepEqual(await pingsFor((f) => {
        const real = f.env.OAUTH_KV![op].bind(f.env.OAUTH_KV) as (...a: any[]) => Promise<unknown>;
        (f.env.OAUTH_KV as any)[op] = (key: string, ...rest: unknown[]) => (key.startsWith("outside-watch:") ? boom() : real(key, ...rest));
      }, 1, failOn([1])), ["fail"], op);
    }
  });

  it("a failure only in the hourly docs step is reported at once, as the next run skips that step", async () => {
    const failDocs = async (f: ReturnType<typeof createFixture>) => {
      const db = f.env.OPS_DB as any;
      const prepare = db.prepare.bind(db);
      db.prepare = (sql: string) => {
        if (/SELECT[\s\S]*FROM doc_register/.test(sql)) throw new Error("made up failure");
        return prepare(sql);
      };
    };
    const noon = Date.now;
    try {
      assert.deepEqual(await pingsFor(failDocs, 2, (_f, run) => { Date.now = () => noon() + (run - 1) * 300_000; }), ["fail", "ok"]);
    } finally {
      Date.now = noon;
    }
  });

  it("a slow resend is cut off, and alerts not reached in time are kept", async () => {
    const f = createFixture();
    f.setTelegramOk(false);
    for (const n of [1, 2, 3]) await sendTelegramAlert(f.env, `Made-up alert ${n}`, { category: "outage", retryRefused: true });
    let calls = 0;
    globalThis.fetch = ((_u: unknown, init?: RequestInit) => new Promise((_ok, fail) => {
      calls++;
      const keepAlive = setTimeout(() => {}, 1000);
      init?.signal?.addEventListener("abort", () => { clearTimeout(keepAlive); fail(new Error("timed out")); });
    })) as typeof fetch;
    assert.equal(await resendRefusedAlerts(f.env, { sendMs: 20, runMs: 10 }), false);
    assert.equal(calls, 1);
    assert.deepEqual((await f.state.takeTelegramRetries()).texts, ["Made-up alert 2", "Made-up alert 3"]);
  });

  it("a PC target failing two of every three checks alerts once half of the last 12 have failed", async () => {
    const f = createFixture();
    const inner = globalThis.fetch;
    let down = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
      down && String(input).startsWith("https://clinical-rag.joshsimpson.me/health") ? new Response("made up", { status: 530 }) : inner(input, init)) as typeof fetch;
    const red = () => f.telegramPings.filter((t) => /^RED: .*clinical-rag/.test(t)).length;
    const after: number[] = [];
    for (let run = 1; run <= 8; run++) {
      down = run % 3 !== 0;
      await runMonitorCycle(f.env, { flushInboxIfHealthy: false, notifyOnTransition: true, repairThenAlert: true });
      after.push(red());
    }
    assert.deepEqual(after, [0, 0, 0, 0, 0, 0, 0, 1]);
  });

  it("a stuck alert is told once and is not a dead hub; a new one is told again; a cleared one is forgotten", async () => {
    let told: string[] = [];
    const pings = await pingsFor(async (f) => { await stuckEvent(f, 30); told = f.telegramPings; }, 4, (f, run) => {
      if (run === 3) {
        f.db.prepare(`INSERT INTO alert_events (event_id, source_key, op, kind, title, detail, priority, created_at)
          VALUES ('e2', 'cloud-health:health:agent:made-up-agent', 'open', 'health', 'Made up', 'Private detail', 'high', ?)`)
          .run(new Date(Date.now() - 2 * 3_600_000).toISOString());
      }
    });
    assert.deepEqual(pings, ["ok", "ok", "ok", "ok"]);
    assert.deepEqual(told.filter((t) => !t.startsWith("Edge Hub digest")).map((t) => t.split(".")[0]), [
      "AMBER: One hub alert couldn't be filed as a task: ci made-up",
      "AMBER: One hub alert couldn't be filed as a task: health agent",
    ]);

    const f = createFixture();
    await stuckEvent(f, 2);
    assert.equal(await tellStuckAlerts(f.env), true);
    assert.equal((await f.state.stuckAlerts(new Date().toISOString()))[0].told, true);
    f.db.exec("UPDATE alert_events SET status = 'done'");
    assert.equal(await tellStuckAlerts(f.env), true);
    f.db.exec("UPDATE alert_events SET status = 'pending'");
    assert.equal((await f.state.stuckAlerts(new Date().toISOString()))[0].told, false);
  });

  it("the outside watch still hears about a stuck alert when the message can't be sent, recorded or checked", async () => {
    assert.deepEqual(await pingsFor(async (f) => { await stuckEvent(f, 2); f.setTelegramOk(false); }, 2), ["none", "fail"]);
    let sent: string[] = [];
    for (const method of ["markStuckAlertsTold", "stuckAlerts"]) {
      assert.deepEqual(await pingsFor(async (f) => {
        await stuckEvent(f, 2);
        (f.state as any)[method] = async () => { throw new Error("made up failure"); };
        sent = f.telegramPings;
      }, 2), ["none", "fail"], method);
      assert.deepEqual(sent.filter((t) => !t.startsWith("Edge Hub digest")), [], "nothing is sent that would repeat every run");
    }
    assert.deepEqual(await pingsFor((f) => stuckEvent(f, 0)), ["ok"], "under an hour is not stuck");
  });

  it("a refused message whose claim can't be taken back reaches the outside watch at once, because the next run won't try again", async () => {
    assert.deepEqual(await pingsFor(async (f) => {
      await stuckEvent(f, 2);
      f.setTelegramOk(false);
      (f.state as any).restoreStuckAlertsTold = async () => { throw new Error("made up failure"); };
    }, 2), ["fail", "ok"]);
  });

  it("at night a stuck alert waits for the morning digest", async () => {
    const f = createFixture();
    await stuckEvent(f, 40);
    const night = Math.floor(realNow() / 86_400_000) * 86_400_000 + 16 * 3_600_000; // midnight in Perth
    assert.equal(await tellStuckAlerts(f.env, night), true);
    assert.equal(await tellStuckAlerts(f.env, night), true);
    assert.equal(f.telegramPings.length, 0);
    assert.deepEqual((await queueRows(f.env)).map((r) => r.text), ["One hub alert couldn't be filed as a task: ci made-up."]);
  });

  it("at night a guard, security, total outage or unknown alert is told at once, and named first", async () => {
    const night = Math.floor(realNow() / 86_400_000) * 86_400_000 + 16 * 3_600_000;
    for (const key of ["cloud-health:monitor:paperclip-vm-guard-lease", "sec:made/up:secret_scanning_alert:1", "cloud-health:approval-forgery:2026-01-01",
      "cloud-health:health:backup", "cloud-health:monitor:pc-link", "cloud-health:monitor:paperclip-hub", "made-up-new-kind:x"]) {
      const f = createFixture();
      for (const [i, k] of ["ci:a", "health:agent:b", "queue", "monitor:bedchart", key].entries()) await addStuck(f, `e${i}`, k, night);
      assert.equal(await tellStuckAlerts(f.env, night), true);
      assert.equal(f.telegramPings.length, 1, key);
      assert.equal((await queueRows(f.env)).length, 0, key);
      if (!/pc-link|paperclip-hub/.test(key)) assert.match(f.telegramPings[0], new RegExp(`filed as tasks: ${key.replace("cloud-health:", "").split(":").slice(0, 2).join(" ").replace("/", "_")}`));
    }
  });

  it("tells each source at most once a day, but every new guard event", async () => {
    const f = createFixture();
    const noon = Date.now();
    const tell = async (id: string, key: string, at: number) => { await addStuck(f, id, key, at); assert.equal(await tellStuckAlerts(f.env, at), true); return f.telegramPings.length; };
    assert.equal(await tell("e1", "ci:made-up", noon), 1);
    assert.equal(await tell("e2", "ci:made-up", noon + 3_600_000), 1);
    f.db.exec("UPDATE alert_events SET status = 'done'");
    assert.equal(await tellStuckAlerts(f.env, noon + 3_600_000), true);
    assert.equal(await tell("e3", "ci:made-up", noon + 2 * 3_600_000), 1, "still remembered once it had cleared");
    assert.equal(await tell("g1", "monitor:made-up-guard", noon + 2 * 3_600_000), 2);
    assert.equal(await tell("g2", "monitor:made-up-guard", noon + 3 * 3_600_000), 3);
    assert.equal(await tellStuckAlerts(f.env, noon + 3 * 3_600_000), true);
    assert.equal(f.telegramPings.length, 3);
    assert.equal(await tellStuckAlerts(f.env, noon + 25 * 3_600_000), true);
    assert.equal(f.telegramPings.length, 4);
  });

  it("a refused message takes its claim back, so the next run tells it", async () => {
    const f = createFixture();
    await stuckEvent(f, 2);
    f.setTelegramOk(false);
    assert.equal(await tellStuckAlerts(f.env), false);
    f.setTelegramOk(true);
    const before = f.telegramPings.length;
    assert.equal(await tellStuckAlerts(f.env), true);
    assert.equal(await tellStuckAlerts(f.env), true);
    assert.equal(f.telegramPings.length, before + 1);
  });

  it("resends a refused alert once on the next run, and one refused twice reaches the outside watch at once", async () => {
    const refuse = async (f: ReturnType<typeof createFixture>) => {
      f.setTelegramOk(false);
      for (let i = 0; i < 2; i++) await sendTelegramAlert(f.env, "Made-up alert", { category: "outage", retryRefused: true });
      await sendTelegramAlert(f.env, "Its caller sends this again", { category: "outage" });
    };
    let sent: string[] = [];
    assert.deepEqual(await pingsFor(async (f) => { await refuse(f); f.setTelegramOk(true); sent = f.telegramPings; }, 2), ["ok", "ok"]);
    assert.deepEqual(sent.filter((t) => !t.startsWith("Edge Hub digest")), ["Made-up alert"]);
    assert.deepEqual(await pingsFor(refuse, 2), ["fail", "ok"]);
  });

  it("keeps at most 20 cleaned refused alerts, and counts any beyond that as lost", async () => {
    const f = createFixture();
    f.setTelegramOk(false);
    for (let i = 0; i < 21; i++) await sendTelegramAlert(f.env, `Alert ${i} Bearer ${"a1B2".repeat(12)}`, { category: "outage", retryRefused: true });
    const kept = await f.state.takeTelegramRetries();
    assert.equal(kept.texts.length, 20);
    assert.equal(kept.dropped, 1);
    assert.doesNotMatch(kept.texts.join(), /a1B2a1B2/);
    assert.deepEqual(await f.state.takeTelegramRetries(), { texts: [], dropped: 0 });
  });
});

describe("email: plain faults and mail holding a patient number", () => {
  const mail = (env: Env, subject: string, text = "See the made-up console.") =>
    ingestStructuredEmail({ ...env, AI: undefined } as Env, {
      from: "a@example.com", to: "hub@joshsimpson.me", subject, text,
      headers: { "list-unsubscribe": "<https://example.test/u>", precedence: "bulk" },
    } as Parameters<typeof ingestStructuredEmail>[1]);

  it("keeps a plain fault sent through a bulk mailer and still drops marketing", async () => {
    const f = createFixture();
    for (const subject of ["Backup failed", "Monitor is DOWN: example.test", "Your domain example.test is expiring in 3 days", "CVE-2026-1234 found in your project"]) {
      assert.equal((await mail(f.env, subject)).accepted, true, subject);
    }
    for (const subject of ["Prices down 50%", "Urgent: last chance", "Weekly security news", "Your GitHub digest", "Special offer: never have a failed backup"]) {
      assert.equal((await mail(f.env, subject)).accepted, false, subject);
    }
  });

  it("never lets the AI rank a plain fault low, whatever its wording, and leaves all-clears alone", async () => {
    const send = async (subject: string) => {
      const f = createFixture();
      const env = { ...f.env, AI: { run: async () => ({ response: JSON.stringify({ urgency: "low", summary: "made up" }) }) } } as unknown as Env;
      return ingestStructuredEmail(env, { from: "a@example.com", to: "hub@joshsimpson.me", subject, text: "See the console." });
    };
    for (const subject of ["Production database backup failed", "Host is unreachable", "Database crashed", "Job timed out", "2 errors in nightly job", "Certificate expires in 3 days",
      "Disk 0 failed on nas1", "Deploy of v2.0 failed", "3 failed, 0 errors", "Backup failed: database could not be restored", "Server down, not fixed",
      "Host is unreachable: name could not be resolved", "Error: 0x80070005 in backup",
      "Node-0 failed", "Pod web-0 failed", "CPU-0 failure", "Disk: 0 failed", "Backup error: 0 files copied", "Failure: 0 backups found", "Port 0/1 failed", "Failed: 0 files copied",
      "Fixed-schedule backup failed", "Outage not resolved", "Outage resolved, backup failed", "Resolved: outage, but site is down again", "Backup failed: server is up (was down for 5 minutes)",
      "Outage now over 2 hours: api.example", "Outage has been over 4 hours, no update", "Resolved: disk error. New: backup failed", "Backup failed: 0 - no files copied", "db-1 is up, db-2 was down",
      "Backup did not complete", "Site not responding"]) {
      const r = await send(subject);
      assert.equal(r.accepted, true, subject);
      assert.match(r.event.summary ?? "", /^\[high\]/, subject);
    }
    for (const subject of ["Backup finished with 0 errors", "Resolved: outage on example.test", "[Monitor] RESOLVED: site down", "Nightly backup complete - errors: 0",
      "Failed: 0, OK: 12", "failures: 0", "0 of 12 jobs failed", "Backup completed error-free", "Scan: no vulnerabilities",
      "Outage resolved", "Incident resolved: outage on x", "Re: Resolved: outage", "Monitor is UP (was down for 5 minutes)", "Fwd: [Resolved] server down", "Backup: 0 errors", "Backup completed: 0 failed",
      "errors: 0 warnings: 3", "Jobs: 0/12 failed", "Outage has been resolved on example.test", "Outage is over", "No security vulnerabilities found", "\u2705 Resolved: API outage", "Jobs: 12 ok / 0 failed"]) {
      assert.doesNotMatch((await send(subject)).event.summary ?? "", /^\[(high|critical)\]/, subject);
    }
  });

  it("treats mail holding a patient number like any other, keeping the number out of the record and alerts", async () => {
    const f = createFixture();
    const bulk = await mail(f.env, "Discharge for UMRN A1234567", "Patient John Citizen UMRN A1234567, made up");
    assert.equal(bulk.reason, "filtered_marketing_noise");
    assert.match(bulk.event.subject, /\[patient number hidden\]/);
    assert.doesNotMatch(JSON.stringify([bulk, f.telegramPings, await queueRows(f.env)]), /A1234567/);
    const fault = await mail(f.env, "Backup failed for UMRN A7654321", "Patient Jane Citizen UMRN A7654321, made up");
    assert.equal(fault.accepted, true);
    assert.match(fault.event.subject, /Backup failed for UMRN \[patient number hidden\]/);
    assert.doesNotMatch(JSON.stringify([fault, f.telegramPings, f.paperclipCreates, await queueRows(f.env)]), /A7654321/);
  });

  it("sends no refused-mail notice for mail holding a patient number, even when Telegram is failing", async () => {
    const f = createFixture();
    for (const ok of [false, true]) {
      f.setTelegramOk(ok);
      const result = await mail(f.env, "Discharge for UMRN A1234567", "Patient John Citizen, made up");
      assert.notEqual(result.reason, "blocked_clinical_policy");
      assert.doesNotMatch(JSON.stringify([result, f.telegramPings]), /A1234567|details withheld/i);
    }
  });
});

describe("page watchers that stop working", () => {
  const DAY = 86_400_000;
  const START = Date.parse("2026-12-01T01:00:00Z");
  const page = "Public guideline text about a made-up topic. ".repeat(20);
  async function run(replies: Array<() => Response>) {
    const f = createFixture();
    const queued: number[] = [];
    let last: Awaited<ReturnType<typeof checkWatchers>>;
    for (const [day, reply] of replies.entries()) {
      globalThis.fetch = (async () => reply()) as typeof fetch;
      last = await checkWatchers(f.env, { ids: ["tga-safety-alerts"], nowMs: START + day * DAY });
      queued.push((await queueRows(f.env)).length);
    }
    return { f, queued, last: last! };
  }
  const ok = () => new Response(`<main>${page}</main>`);
  const down = () => new Response("nope", { status: 503 });
  const blocked = () => new Response(`<main>Checking your browser before you continue. ${"Please wait. ".repeat(20)}</main>`);

  it("tells once after three days of errors, and again only after it has worked", async () => {
    const { f, queued } = await run([ok, down, down, down, down, ok, down, down, down]);
    assert.deepEqual(queued, [0, 0, 0, 1, 1, 1, 1, 1, 2]);
    assert.match((await queueRows(f.env))[0].text, /not readable since 2026-12-02/);
  });

  it("treats a block page as an error, not as a change", async () => {
    const { queued, last } = await run([ok, blocked, blocked, blocked, ok]);
    assert.deepEqual(queued, [0, 0, 0, 1, 1]);
    assert.equal(last.changed, 0);
  });
});
