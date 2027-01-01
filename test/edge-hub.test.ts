import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.ts";
import { EdgeHubState } from "../src/state.ts";
import {
  buildMonitorTargets,
  buildMonitorTargetsAsync,
  flushPcMailCommandQueue,
  getApprovalTelegramChatId,
  getApprovalTelegramToken,
  probeEndpoint,
  readCappedText,
  runMonitorCycle,
  sendApprovalTelegramMessage,
  sendTelegramAlert,
} from "../src/monitor.ts";
import { classifyMonitor } from "../src/monitorStatus.ts";
import { runRepairThenAlert } from "../src/incidents.ts";
import {
  assertSafePublicUrl,
  strictObjectStoreSendPatientData,
  strictStoreSendPatientData,
  resolveSecret,
  validatePcMailCommand,
  validateWorkflowPayload,
} from "../src/security.ts";
import {
  ESTOP_KV_KEY,
  ESTOP_MAX_HOLD_MS,
  ESTOP_REMINDER_MS,
  checkEstopReminderAndExpiry,
  computeEstopDigest,
  readEstopState,
  estopResumeTag,
  releaseGlobalEstop,
  setGlobalEstop,
} from "../src/estop.ts";
import { handleMcp } from "../src/mcp.ts";
import { handleCloudflareWebhook, handleTelegramWebhook, handleWebhook } from "../src/webhooks.ts";
import { EdgeJobWorkflow } from "../src/workflow.ts";
import { ensureOpsSchema, pruneOpsDb, runReadOnlyOpsQuery, validateReadOnlySelectSql } from "../src/opsDb.ts";
import { putEncryptedBackup } from "../src/backups.ts";
import { summarizeNonClinicalTriage } from "../src/triage.ts";
import { checkWatchers, listWatchers, normalizePageText } from "../src/watchers.ts";
import { awstDigestWindow, flushAlertDigest, readAlertDigestState } from "../src/alertBudget.ts";
import { createShareLink, revokeShareLink, servePublicShare } from "../src/shares.ts";
import type { Env, InboxItem } from "../src/types.ts";
import { GATEWAY_PASSES, withLibraryHides } from "./libraryHidesFixture.ts";

// Josh, 30 Dec 2026: only a confirmed patient blocks. A lone record, IHI, NDIS, DVA or MHA number is still read, but as
// a notice, so these tests check it is noticed rather than blocked. A lone Medicare number is held (31 Dec 2026).
const NOTICE_ONLY_REASONS = new Set(["labelled_umrn_mrn", "ihi_number", "ndis_id", "dva_id", "mha_patient_id"]);
function assertFlagged(res: { blocked: boolean; reasons: string[]; notices?: string[] }, reason: string, label: string): void {
  if (NOTICE_ONLY_REASONS.has(reason)) {
    assert.equal(res.blocked, false, `${label}: a lone number is a notice, got [${res.reasons.join(", ")}]`);
    assert.ok((res.notices ?? []).includes(reason), `${label}: expected notice ${reason}, got [${(res.notices ?? []).join(", ")}]`);
  } else {
    assert.equal(res.blocked, true, label);
    assert.ok(res.reasons.includes(reason), `${label}: expected ${reason}, got [${res.reasons.join(", ")}]`);
  }
}


function createMemoryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const makePrepared = (sql: string) => {
    let params: unknown[] = [];
    const stmtObj = {
      bind(...args: unknown[]) {
        params = args;
        return stmtObj;
      },
      async run() {
        const res = db.prepare(sql).run(...(params as []));
        return { success: true, meta: { changes: Number(res.changes) } };
      },
      async all<T = Record<string, unknown>>() {
        const rows = db.prepare(sql).all(...(params as [])) as T[];
        return { success: true, results: rows, meta: {} };
      },
      async first<T = Record<string, unknown>>() {
        const row = db.prepare(sql).get(...(params as [])) as T | undefined;
        return row ?? null;
      },
      async raw() {
        return [];
      },
    };
    return stmtObj;
  };
  return {
    prepare(sql: string) {
      return makePrepared(sql);
    },
    async batch(stmts: Array<{ run(): Promise<unknown> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 1, duration: 1 };
    },
  } as unknown as D1Database;
}

/** The real hub state object over an in-memory database. */
function createHubState(env: Env, db = new DatabaseSync(":memory:")): EdgeHubState {
  const kvStore = new Map<string, unknown>();
  const ctx = {
    blockConcurrencyWhile<T>(fn: () => T): T { return fn(); },
    storage: {
      get: async (k: string) => kvStore.get(k),
      put: async (k: string, v: unknown) => { kvStore.set(k, v); },
      delete: async (k: string) => { kvStore.delete(k); },
      transactionSync<T>(fn: () => T): T { return fn(); },
      sql: {
        exec(query: string, ...args: unknown[]) {
          if (/CREATE TABLE/i.test(query)) {
            db.exec(query);
            return { toArray: () => [], one: () => undefined };
          }
          const s = db.prepare(query);
          const rows = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(query) ? s.all(...(args as [])) : (s.run(...(args as [])), []);
          return { toArray: () => rows, one: () => rows[0] };
        },
      },
    },
  } as unknown as DurableObjectState;
  return new EdgeHubState(ctx, env);
}

function createMemoryR2(): R2Bucket {
  const store = new Map<string, { data: Uint8Array; httpMetadata?: { contentType?: string } }>();
  return {
    async put(key: string, value: Uint8Array | ArrayBuffer | string, opts?: { httpMetadata?: { contentType?: string } }) {
      const bytes =
        typeof value === "string"
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? value
            : new Uint8Array(value);
      store.set(key, { data: bytes, httpMetadata: opts?.httpMetadata });
      return {} as R2Object;
    },
    async get(key: string) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        body: entry.data,
        httpMetadata: entry.httpMetadata,
        async text() {
          return new TextDecoder().decode(entry.data);
        },
      } as unknown as R2ObjectBody;
    },
    async delete(key: string) {
      store.delete(key);
    },
  } as unknown as R2Bucket;
}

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

function createFakeEnv(overrides: Partial<Env> = {}) {
  const items = new Map<string, InboxItem>();
  const monitors = new Map<string, { target: string; url: string; last_ok: number; last_code: number; last_latency_ms: number; consecutive_failures: number; alerted_down: number; last_checked_at: string; last_error: string | null }>();
  const webhooks: unknown[] = [];
  const sentEvents: Array<{ instanceId: string; type: string; payload: unknown }> = [];
  const createdWorkflows: Array<{ id: string; params: unknown }> = [];
  const queuedIntake: unknown[] = [];

  let lastStop: { tag: string; at: number; until: number | null } | null = null;
  const stateStub = {
    async noteStop(tag: string, until: number | null = null) {
      const standing = lastStop && Date.now() - lastStop.at < 5 * 60_000 ? lastStop.until : until;
      const longest = until === null || standing === null ? null : Math.max(until, standing);
      lastStop = { tag, at: Date.now(), until: longest };
      return longest;
    },
    async recentStop() {
      return lastStop && Date.now() - lastStop.at < 5 * 60_000 ? lastStop.tag : null;
    },
    async forgetStop(tag: string) {
      if (lastStop?.tag === tag) lastStop = null;
    },
    async requeueUnsentGithubWorkflow() {},
    async enqueueItem(input: Partial<InboxItem> & { id: string; source: string; title: string; body: string }) {
      const target =
        input.target === "paperclip" || input.target === "pc-mail-cmd" ? input.target : "inbox";
      let body = input.body;
      let title = input.title;
      if (target === "pc-mail-cmd") {
        const cmd = validatePcMailCommand(JSON.parse(input.body));
        body = JSON.stringify(cmd);
        title = `pc-cmd: ${cmd.cmd}${cmd.ref ? ` ${cmd.ref}` : ""}`;
      }
      const item: InboxItem = {
        id: input.id,
        created_at: new Date(Date.now() + items.size).toISOString(),
        source: input.source,
        title,
        body,
        priority: input.priority || "normal",
        target,
        status: "queued",
        attempts: 0,
        last_error: null,
        delivered_at: null,
        remote_id: null,
      };
      items.set(item.id, item);
      return item;
    },
    async listItems(status?: string, limit = 25) {
      return Array.from(items.values())
        .filter((i) => !status || status === "all" || i.status === status)
        .reverse()
        .slice(0, limit);
    },
    async listQueuedForDelivery(target: string, limit = 25) {
      return Array.from(items.values()).filter((i) => i.status === "queued" && i.target === target).slice(0, limit);
    },
    async markDelivered(id: string, remoteId: string | null = null) {
      const item = items.get(id);
      if (!item) return false;
      item.status = "delivered";
      item.attempts += 1;
      item.remote_id = remoteId;
      item.delivered_at = new Date().toISOString();
      item.last_error = null;
      return true;
    },
    async markAttemptFailed(id: string, errorText: string) {
      const item = items.get(id);
      if (!item) return false;
      item.attempts += 1;
      item.last_error = errorText;
      return true;
    },
    async ackItem(id: string) {
      const item = items.get(id);
      if (!item) return false;
      item.status = "acked";
      return true;
    },
    async recordWebhook(ev: unknown) {
      webhooks.push(ev);
    },
    async getRecentWebhooks() {
      return webhooks;
    },
    async updateMonitorResult(r: { target: string; url: string; ok: boolean; code: number; latencyMs: number; error: string | null }) {
      const prev = monitors.get(r.target);
      const consecutive_failures = r.ok ? 0 : (prev?.consecutive_failures || 0) + 1;
      const row = {
        target: r.target,
        url: r.url,
        last_ok: r.ok ? 1 : 0,
        last_code: r.code,
        last_latency_ms: r.latencyMs,
        consecutive_failures,
        alerted_down: 0,
        last_checked_at: new Date().toISOString(),
        last_error: r.error,
      };
      monitors.set(r.target, row);
      return { row, transition: "none" as const };
    },
    async getSummary() {
      return {
        inboxQueued: Array.from(items.values()).filter((i) => i.status === "queued").length,
        inboxDelivered: Array.from(items.values()).filter((i) => i.status === "delivered").length,
        inboxAcked: Array.from(items.values()).filter((i) => i.status === "acked").length,
        monitors: Array.from(monitors.values()),
        recentWebhooks: webhooks,
        recentEmails: [],
        backupCount: 0,
      };
    },
  };

  const env = {
    HUB_STATE: {
      idFromName: () => "primary" as unknown as DurableObjectId,
      get: () => stateStub as unknown as DurableObjectStub,
    },
    EDGE_WORKFLOW: {
      async create(opts: { id?: string; params: unknown }) {
        const id = opts.id || `wf-test-${createdWorkflows.length + 1}`;
        createdWorkflows.push({ id, params: opts.params });
        return {
          id,
          async status() {
            return { status: "queued" };
          },
          async sendEvent() {},
        };
      },
      async get(instanceId: string) {
        if (instanceId === "missing-wf") {
          throw new Error("Workflow instance not found");
        }
        return {
          id: instanceId,
          async status() {
            return { status: "waiting" };
          },
          async sendEvent(ev: { type: string; payload: unknown }) {
            sentEvents.push({ instanceId, type: ev.type, payload: ev.payload });
          },
        };
      },
    },
    INTAKE_QUEUE: {
      async send(msg: unknown) {
        queuedIntake.push(msg);
      },
    },
    BROWSER: {},
    BACKUPS_KV: {},
    OAUTH_KV: createMemoryKV(),
    EDGE_HUB_TOKEN: "test-edge-hub-token",
    WEBHOOK_SECRET: "test-webhook-secret",
    TELEGRAM_WEBHOOK_SECRET: "test-telegram-secret",
    TELEGRAM_BOT_TOKEN: "123456:TEST_BOT_TOKEN",
    PAPERCLIP_API_KEY: "pcp_test_key",
    PAPERCLIP_COMPANY_ID: "comp-1",
    CF_ACCESS_CLIENT_ID: "access-id-fallback",
    CF_ACCESS_CLIENT_SECRET: "access-secret-fallback",
    MAIL_MCP_TOKEN: "mail-mcp-bearer",
    TELEGRAM_CHAT_ID: "-1003978991425",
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

  return { env, items, webhooks, sentEvents, createdWorkflows, queuedIntake };
}

describe("validatePcMailCommand", () => {
  it("accepts all allowlisted non-patient triggers", () => {
    assert.deepEqual(validatePcMailCommand({ cmd: "run_catchup" }), { cmd: "run_catchup" });
    assert.deepEqual(validatePcMailCommand({ cmd: "refresh_brief" }), { cmd: "refresh_brief" });
    assert.deepEqual(validatePcMailCommand({ cmd: "check_shifts" }), { cmd: "check_shifts" });
    assert.deepEqual(validatePcMailCommand({ cmd: "sync_archive" }), { cmd: "sync_archive" });
    assert.deepEqual(validatePcMailCommand({ cmd: "done", ref: "A12" }), { cmd: "done", ref: "A12" });
    assert.deepEqual(validatePcMailCommand({ cmd: "snooze", ref: "B304", when: "tmrw08" }), {
      cmd: "snooze",
      ref: "B304",
      when: "tmrw08",
    });
  });

  it("rejects non-allowlisted commands, bad refs, extra fields, and clinical policy strings", () => {
    assert.throws(() => validatePcMailCommand({ cmd: "send_email" }));
    assert.throws(() => validatePcMailCommand({ cmd: "done", ref: "a12" }));
    assert.throws(() => validatePcMailCommand({ cmd: "done", ref: "A12345" }));
    assert.throws(() => validatePcMailCommand({ cmd: "snooze", ref: "A12", when: "forever" }));
    assert.throws(() => validatePcMailCommand({ cmd: "run_catchup", body: "email text" }));
    assert.throws(() => validatePcMailCommand({ cmd: "done", ref: "UMRN" }));
    assert.throws(() => validatePcMailCommand({ cmd: "run_catchup", ref: "health.wa.gov.au" }));
  });
});

describe("resolveSecret", () => {
  it("prefers Secrets Store binding and falls back to Worker secret", async () => {
    const ss = { async get() { return "  from-secrets-store  "; } };
    assert.equal(await resolveSecret("fallback", ss), "from-secrets-store");

    const brokenSs = { async get() { throw new Error("store unavailable"); } };
    assert.equal(await resolveSecret("fallback-val", brokenSs), "fallback-val");
    assert.equal(await resolveSecret("direct-only"), "direct-only");
  });
});

describe("monitor targets and probes", () => {
  it("builds mail-mcp, clinical-rag, and zotero-mcp targets with Secrets Store auth", async () => {
    const { env } = createFakeEnv({
      SS_CF_ACCESS_CLIENT_ID: { async get() { return "ss-client-id"; } },
      SS_CF_ACCESS_CLIENT_SECRET: { async get() { return "ss-client-secret"; } },
      SS_MAIL_MCP_TOKEN: { async get() { return "ss-mail-token"; } },
    });
    const targets = await buildMonitorTargetsAsync(env);
    const mail = targets.find((t) => t.name === "mail-mcp");
    const rag = targets.find((t) => t.name === "clinical-rag");
    const zotero = targets.find((t) => t.name === "zotero-mcp");

    assert.equal(mail?.url, "https://mail-mcp.joshsimpson.me/health/deep");
    assert.equal(mail?.expectDeepHealth, true);
    assert.equal(mail?.headers?.["CF-Access-Client-Id"], "ss-client-id");
    assert.equal(mail?.headers?.["CF-Access-Client-Secret"], "ss-client-secret");
    assert.equal(mail?.headers?.["Authorization"], "Bearer ss-mail-token");

    assert.equal(rag?.url, "https://clinical-rag.joshsimpson.me/health");
    assert.equal(rag?.expectJsonOk, true);
    assert.equal(rag?.headers?.["CF-Access-Client-Id"], "ss-client-id");

    assert.equal(zotero?.url, "https://zotero-mcp.joshsimpson.me/health");
    assert.equal(zotero?.expectJsonOk, true);
    assert.equal(zotero?.headers?.["CF-Access-Client-Id"], "ss-client-id");
  });

  it("probeEndpoint verifies mail-mcp ok && com_ok", async () => {
    const { env } = createFakeEnv();
    const mailTarget = buildMonitorTargets(env).find((t) => t.name === "mail-mcp")!;
    const origFetch = globalThis.fetch;

    try {
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ ok: true, com_ok: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      const failRes = await probeEndpoint(mailTarget, env);
      assert.equal(failRes.ok, false);
      assert.match(failRes.error || "", /com_ok=false/);

      globalThis.fetch = async () =>
        new Response(JSON.stringify({ ok: true, com_ok: true, result: { tools: [{ name: "stub" }] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      const okRes = await probeEndpoint(mailTarget, env);
      assert.equal(okRes.ok, true);
      assert.equal(okRes.error, null);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("PC mail command queue flush", () => {
  it("delivers queued pc-mail-cmd items to mail-mcp /api/pc-cmd with Access + Bearer headers", async () => {
    const { env, items } = createFakeEnv();
    const state = env.HUB_STATE.get(env.HUB_STATE.idFromName("primary"));
    await state.enqueueItem({
      id: "cmd-1",
      source: "mcp",
      title: "pc-cmd: done A12",
      body: JSON.stringify({ cmd: "done", ref: "A12" }),
      target: "pc-mail-cmd",
    });

    const requests: Array<{ url: string; headers: Headers; body: string }> = [];
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input, init) => {
        requests.push({
          url: String(input),
          headers: new Headers(init?.headers),
          body: String(init?.body || ""),
        });
        return new Response(JSON.stringify({ ok: true, cmd: "done" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      };

      const flush = await flushPcMailCommandQueue(env);
      assert.deepEqual(flush, { checked: 1, delivered: 1, failed: 0 });
      assert.equal(items.get("cmd-1")?.status, "delivered");
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, "https://mail-mcp.joshsimpson.me/api/pc-cmd");
      assert.equal(requests[0].headers.get("cf-access-client-id"), "access-id-fallback");
      assert.equal(requests[0].headers.get("cf-access-client-secret"), "access-secret-fallback");
      assert.equal(requests[0].headers.get("authorization"), "Bearer mail-mcp-bearer");
      assert.deepEqual(JSON.parse(requests[0].body), { cmd: "done", ref: "A12" });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("Telegram webhook (approval workflow retired 19 Dec 2026)", () => {
  it("verifies the secret token and ignores retired wf:approve/reject callbacks without sending any workflow event", async () => {
    const { env, sentEvents } = createFakeEnv();
    const origFetch = globalThis.fetch;
    const tgCalls: Array<{ url: string; body: unknown }> = [];

    try {
      globalThis.fetch = async (input, init) => {
        tgCalls.push({ url: String(input), body: JSON.parse(String(init?.body || "{}")) });
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      };

      // 1. Missing/invalid secret -> 401
      const badSecretResp = await handleTelegramWebhook(
        new Request("https://edge.joshsimpson.me/webhooks/telegram", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-telegram-bot-api-secret-token": "wrong",
          },
          body: JSON.stringify({}),
        }),
        env,
      );
      assert.equal(badSecretResp.status, 401);

      // 2. An old Approve button tap is ignored: no workflow event, no Telegram call.
      const okResp = await handleTelegramWebhook(
        new Request("https://edge.joshsimpson.me/webhooks/telegram", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-telegram-bot-api-secret-token": "test-telegram-secret",
          },
          body: JSON.stringify({
            callback_query: {
              id: "cbq-2",
              from: { id: 7094862245, username: "josh" },
              message: { message_id: 10, text: "Approval requested: test", chat: { id: -1003978991425 } },
              data: "wf:approve:wf-test-1",
            },
          }),
        }),
        env,
      );
      assert.equal(okResp.status, 200);
      const okJson = (await okResp.json()) as { ignored: boolean; reason: string };
      assert.equal(okJson.ignored, true);
      assert.equal(okJson.reason, "unsupported_callback");
      assert.equal(sentEvents.length, 0);
      assert.equal(tgCalls.length, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("prefers SS_TELEGRAM_APPROVAL_BOT_TOKEN and TELEGRAM_APPROVAL_CHAT_ID for approvals while keeping alerts on TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID", async () => {
    const { env } = createFakeEnv({
      TELEGRAM_BOT_TOKEN: "111:OPS_ALERT_TOKEN",
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      SS_TELEGRAM_APPROVAL_BOT_TOKEN: { async get() { return "222:APPROVAL_BOT_TOKEN"; } },
    });
    assert.equal(await getApprovalTelegramToken(env), "222:APPROVAL_BOT_TOKEN");
    assert.equal(getApprovalTelegramChatId(env), "7094862245");

    const calls: Array<{ url: string; chatId: string }> = [];
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as { chat_id?: string };
        calls.push({ url: String(input), chatId: String(body.chat_id || "") });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      };
      await sendApprovalTelegramMessage(env, "Approve?");
      await sendTelegramAlert(env, "Ops alert");
      assert.match(calls[0].url, /bot222:APPROVAL_BOT_TOKEN\/sendMessage$/);
      assert.equal(calls[0].chatId, "7094862245");
      assert.match(calls[1].url, /bot111:OPS_ALERT_TOKEN\/sendMessage$/);
      assert.equal(calls[1].chatId, "-1003978991425");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("validates pc-cmd-deliver workflow payloads and rejects the retired approval-gated-job kind", () => {
    assert.deepEqual(validateWorkflowPayload({ kind: "pc-cmd-deliver", maxAttempts: 4 }), {
      kind: "pc-cmd-deliver",
      maxAttempts: 4,
    });
    assert.throws(
      () => validateWorkflowPayload({ kind: "approval-gated-job", title: "Refresh brief", action: { kind: "noop" } }),
      /kind must be one of/,
    );
  });
});

describe("MCP tools & tail error endpoint", () => {
  it("exposes and executes edge_pc_cmd_enqueue; the approval workflow tool is gone", async () => {
    const { env, createdWorkflows } = createFakeEnv();

    const listResp = await handleMcp(
      new Request("https://edge.joshsimpson.me/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-edge-hub-token",
          "x-edge-client-id": "pc-operator",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      env,
    );
    assert.equal(listResp.status, 200);
    const listData = (await listResp.json()) as { result: { tools: Array<{ name: string }> } };
    const names = listData.result.tools.map((t) => t.name);
    assert.ok(names.includes("edge_pc_cmd_enqueue"));
    assert.ok(!names.includes("edge_approval_workflow_start"));

    const cmdResp = await handleMcp(
      new Request("https://edge.joshsimpson.me/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-edge-hub-token",
          "x-edge-client-id": "pc-operator",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "edge_pc_cmd_enqueue",
            arguments: { cmd: "run_catchup", deliverNow: false },
          },
        }),
      }),
      env,
    );
    const cmdData = (await cmdResp.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    assert.notEqual(cmdData.result.isError, true);

    assert.equal(createdWorkflows.length, 0);
  });

  it("gates POST /api/test-tail-error behind Bearer auth and reports crash to TAIL_MONITOR before 500", async () => {
    const tailReports: Array<{ url: string; headers: Headers; body: unknown }> = [];
    const waitPromises: Promise<unknown>[] = [];
    const { env } = createFakeEnv({
      TAIL_MONITOR: {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          tailReports.push({
            url: String(input),
            headers: new Headers(init?.headers),
            body: JSON.parse(String(init?.body || "{}")),
          });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      } as unknown as Fetcher,
    });
    const ctx = {
      waitUntil(p: Promise<unknown>) {
        waitPromises.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;

    const unauth = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/test-tail-error", { method: "POST" }),
      env,
      ctx,
    );
    assert.equal(unauth.status, 401);

    const errResp = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/test-tail-error", {
        method: "POST",
        headers: { authorization: "Bearer test-edge-hub-token" },
      }),
      env,
      ctx,
    );
    await Promise.all(waitPromises);
    assert.equal(errResp.status, 500);
    assert.equal(tailReports.length, 1);
    assert.equal(tailReports[0].url, "https://tail-monitor.internal/ingest");
    assert.equal(tailReports[0].headers.get("x-tail-monitor-source"), "josh-edge-hub");
    const payload = tailReports[0].body as { script: string; outcome: string; path: string; status: number };
    assert.equal(payload.script, "josh-edge-hub");
    assert.equal(payload.outcome, "exception");
    assert.equal(payload.path, "/api/test-tail-error");
    assert.equal(payload.status, 500);
  });
});

describe("Wave 3: D1 Ops, Workers AI Triage, Voice, Watchers, and R2 Shares", () => {
  it("enforces strictly read-only bounded SELECT queries in edge_ops_query", async () => {
    const opsDb = createMemoryD1();
    const { env } = createFakeEnv({ OPS_DB: opsDb });

    assert.throws(() => validateReadOnlySelectSql("DELETE FROM share_links"), /Only read-only SELECT/);
    assert.throws(() => validateReadOnlySelectSql("SELECT * FROM share_links; DROP TABLE share_links"), /Multiple statements/);
    assert.throws(() => validateReadOnlySelectSql("SELECT * FROM sqlite_master"), /Write, DDL, PRAGMA/);
    assert.throws(() => validateReadOnlySelectSql("SELECT * FROM share_links -- comment"), /SQL comments/);

    const res = await runReadOnlyOpsQuery(env, "SELECT id, name FROM watcher_snapshots ORDER BY id ASC", 50);
    assert.equal(res.ok, true);
    assert.equal(res.count, 3);
    assert.deepEqual(
      res.rows.map((r) => r.id),
      ["ranzcp-guidelines", "tga-safety-alerts", "wa-mha-2014"],
    );
  });

  it("runs Workers AI triage with patient numbers hidden and deterministic fallback", async () => {
    const prompts: string[] = [];
    const { env } = createFakeEnv({
      AI: {
        async run(_model: string, input: unknown) {
          prompts.push(JSON.stringify(input));
          return {
            choices: [
              { message: { content: '{"urgency":"high","summary":"Deploy failed on main workflow"}' } },
            ],
          };
        },
      } as unknown as Ai,
    });
    const ok = await summarizeNonClinicalTriage(env, {
      source: "github",
      title: "workflow_run failure",
      text: "Build failed on step test",
    });
    assert.equal(ok.urgency, "high");
    assert.equal(ok.summary, "Deploy failed on main workflow");
    assert.equal(ok.model, "@cf/ibm-granite/granite-4.0-h-micro");

    const patient = await summarizeNonClinicalTriage(env, {
      source: "email",
      title: "Patient: Jane Citizen UMRN A1234567",
      text: "DOB: 14/03/1988 discharge summary",
    });
    assert.doesNotMatch(JSON.stringify(patient), /A1234567/);
    assert.equal(prompts.length, 2);
    assert.doesNotMatch(prompts.join("\n"), /A1234567/);
    assert.match(prompts[1], /\[patient number hidden\]/);
  });

  it("handles POST /api/voice-note Whisper transcription, hidden patient numbers, and task enqueue", async () => {
    let lastTranscript = "Remind me to review Cloudflare D1 metrics tomorrow morning";
    const prompts: string[] = [];
    const { env, items } = createFakeEnv({
      AI: {
        async run(model: string, input: unknown) {
          if (!model.includes("whisper")) prompts.push(JSON.stringify(input));
          if (model.includes("whisper")) {
            return { text: lastTranscript };
          }
          return {
            response: '{"title":"Review Cloudflare D1 metrics","body":"Check D1 table sizes tomorrow","priority":"normal"}',
          };
        },
      } as unknown as Ai,
    });

    const okResp = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/voice-note", {
        method: "POST",
        headers: {
          authorization: "Bearer test-edge-hub-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ audio_base64: btoa("fake-m4a-bytes"), target: "inbox" }),
      }),
      env,
      {} as ExecutionContext,
    );
    assert.equal(okResp.status, 202);
    const okJson = (await okResp.json()) as { ok: boolean; structured: { title: string } };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.structured.title, "Review Cloudflare D1 metrics");
    assert.equal(items.size, 1);

    lastTranscript = "Dictating discharge note for Patient: Avery Example UMRN A1234567";
    const maskedResp = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/voice-note", {
        method: "POST",
        headers: {
          authorization: "Bearer test-edge-hub-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ audio_base64: btoa("fake-m4a-bytes") }),
      }),
      env,
      {} as ExecutionContext,
    );
    assert.equal(maskedResp.status, 202);
    const maskedText = await maskedResp.text();
    assert.doesNotMatch(maskedText, /A1234567/);
    assert.equal(items.size, 2);
    const stored = JSON.stringify([...items.values()]);
    assert.doesNotMatch(stored, /A1234567/);
    assert.doesNotMatch(prompts.join("\n"), /A1234567/);
    assert.match(`${maskedText}\n${prompts.at(-1)}`, /\[patient number hidden\]/);
  });

  it("checks public guideline watchers baseline then alerts Telegram only on content change", async () => {
    const opsDb = createMemoryD1();
    const { env } = createFakeEnv({ OPS_DB: opsDb });
    const origFetch = globalThis.fetch;
    let pageVersion = 1;
    const tgAlerts: string[] = [];

    try {
      globalThis.fetch = async (input, init) => {
        const u = String(input);
        if (u.includes("api.telegram.org")) {
          const body = JSON.parse(String(init?.body || "{}")) as { text: string };
          tgAlerts.push(body.text);
          return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
        }
        const pad = "Public psychiatry guideline content ".repeat(12);
        return new Response(`<html><body><h1>Guideline v${pageVersion}</h1><p>${pad}</p></body></html>`, {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      };

      const seeded = await listWatchers(env);
      assert.equal(seeded.length, 3);

      // Baseline run -> 0 alerts
      const base = await checkWatchers(env, { ids: ["tga-safety-alerts"], notify: true });
      assert.equal(base.checked, 1);
      assert.equal(base.changed, 0);
      assert.equal(base.results[0].baseline, true);
      assert.equal(tgAlerts.length, 0);

      // Unchanged re-check -> 0 alerts
      const same = await checkWatchers(env, { ids: ["tga-safety-alerts"], notify: true });
      assert.equal(same.changed, 0);
      assert.equal(tgAlerts.length, 0);

      // Content changed -> routine guideline update queues for the 07:30 AWST digest (nothing sent immediately)
      pageVersion = 2;
      const changed = await checkWatchers(env, { ids: ["tga-safety-alerts"], notify: true });
      assert.equal(changed.changed, 1);
      assert.equal(changed.results[0].changed, true);
      assert.equal(tgAlerts.length, 0);
      const queued = await readAlertDigestState(env);
      assert.equal(queued?.items.length, 1);
      assert.match(queued!.items[0].text, /TGA Safety Alerts/);

      // Flushing the next 07:30 AWST digest delivers the single Telegram message
      const now = Date.now();
      const { cutoffMs } = awstDigestWindow(now);
      const flushAt = now <= cutoffMs ? cutoffMs : cutoffMs + 24 * 3600 * 1000;
      const flushed = await flushAlertDigest(env, flushAt);
      assert.equal(flushed.sent, true);
      assert.equal(tgAlerts.length, 1);
      assert.match(tgAlerts[0], /TGA Safety Alerts/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("ignores site chrome changes, alerts on main-content changes, and re-baselines old hashes quietly", async () => {
    const opsDb = createMemoryD1();
    const { env } = createFakeEnv({ OPS_DB: opsDb });
    const origFetch = globalThis.fetch;
    let banner = "All systems normal";
    let portalToken = "abc123";
    let alertTitle = "Safety warning A";
    const tgAlerts: string[] = [];

    try {
      globalThis.fetch = async (input, init) => {
        const u = String(input);
        if (u.includes("api.telegram.org")) {
          const body = JSON.parse(String(init?.body || "{}")) as { text: string };
          tgAlerts.push(body.text);
          return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
        }
        const pad = "Safety alerts tell you about a possible risk with a medicine. ".repeat(6);
        const html = `<html><body>
          <div class="site-notice">${banner}</div>
          <header><nav><a href="/portal?wctx=${portalToken}">Portal ${portalToken}</a></nav></header>
          <main id="main-content"><h1>Safety alerts</h1><p>${pad}</p><ul><li>${alertTitle}</li></ul>
            <aside>Share ${portalToken}</aside></main>
          <footer>Updated ${banner}</footer></body></html>`;
        return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
      };

      // Simulate a hash stored by the previous (whole-page) format: must re-baseline without an alert.
      await listWatchers(env); // creates and seeds the watcher table
      await opsDb
        .prepare("UPDATE watcher_snapshots SET content_sha256 = ? WHERE id = ?")
        .bind("0".repeat(64), "tga-safety-alerts")
        .run();
      const rebase = await checkWatchers(env, { ids: ["tga-safety-alerts"], notify: true });
      assert.equal(rebase.changed, 0);
      assert.equal(rebase.results[0].baseline, true);
      assert.match(String(rebase.results[0].sha256), /^v2:[0-9a-f]{64}$/);
      assert.equal(tgAlerts.length, 0);

      // Banner, menu, per-session link and footer change -> no alert.
      banner = "Some systems are offline";
      portalToken = "zzz999";
      const chrome = await checkWatchers(env, { ids: ["tga-safety-alerts"], notify: true });
      assert.equal(chrome.changed, 0);
      assert.equal(tgAlerts.length, 0);

      // A new alert in the main content -> queued once for the 07:30 AWST digest (nothing sent immediately).
      alertTitle = "Safety warning B";
      const real = await checkWatchers(env, { ids: ["tga-safety-alerts"], notify: true });
      assert.equal(real.changed, 1);
      assert.equal(tgAlerts.length, 0);
      const now = Date.now();
      const { cutoffMs } = awstDigestWindow(now);
      const flushAt = now <= cutoffMs ? cutoffMs : cutoffMs + 24 * 3600 * 1000;
      const flushed = await flushAlertDigest(env, flushAt);
      assert.equal(flushed.sent, true);
      assert.equal(tgAlerts.length, 1);
      assert.match(tgAlerts[0], /TGA Safety Alerts/);
      assert.match(String(real.results[0].sha256), /^v2:[0-9a-f]{64}$/);
      assert.doesNotMatch(tgAlerts[0], /Safety warning B/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("keeps header and form content inside <main> but strips them as chrome when there is no <main>", () => {
    const page = (title: string, item: string) => `<html><body>
      <header><nav>Menu</nav></header>
      <main><nav>Breadcrumb</nav>
        <article><header><h2>${title}</h2></header><p>Summary text</p></article>
        <form action="/search"><select><option>All</option></select><ul><li>${item}</li></ul></form>
        <aside>Share this page</aside>
      </main>
      <footer>Footer</footer></body></html>`;
    const base = normalizePageText(page("Alert title A", "Listing item A"));

    // A title-only change inside <main><article><header> is detected.
    assert.notEqual(normalizePageText(page("Alert title B", "Listing item A")), base);
    // A list change inside a <form> in <main> is detected.
    assert.notEqual(normalizePageText(page("Alert title A", "Listing item B")), base);
    assert.match(base, /Alert title A/);
    assert.match(base, /Listing item A/);
    // Nav and aside inside <main>, and everything outside <main>, are still ignored.
    assert.doesNotMatch(base, /Breadcrumb|Share this page|Menu|Footer/);

    // Without <main>, the page's header, form, nav, aside and footer are stripped as site chrome.
    const noMain = (headerText: string, formText: string) =>
      `<html><body><header>${headerText}</header><form>${formText}</form>
        <nav>Menu</nav><div><h1>Guidance</h1><p>Body text</p></div><aside>Related</aside>
        <footer>Footer</footer></body></html>`;
    assert.equal(normalizePageText(noMain("Banner one", "Search one")), "Guidance Body text");
    assert.equal(normalizePageText(noMain("Banner two", "Search two")), "Guidance Body text");
  });

  it("creates, serves, blocks clinical, and revokes R2 expiring share links", async () => {
    const opsDb = createMemoryD1();
    const r2 = createMemoryR2();
    const { env } = createFakeEnv({ OPS_DB: opsDb, BACKUPS_R2: r2 });

    await assert.rejects(
      () => createShareLink(env, { filename: "patient_summary.txt", content: "Patient: Avery Example UMRN A1234567" }),
      /clinical privacy policy/,
    );
    await assert.rejects(
      () => createShareLink(env, { filename: "Patient_Avery_Example_UMRN_A1234567_note.txt", content: "harmless text" }),
      /clinical privacy policy/,
    );
    await assert.rejects(
      () => createShareLink(env, { filename: "summary.md", content: "Patient: Jane Citizen, DOB: 14/03/1988" }),
      /clinical privacy policy/,
    );

    const created = await createShareLink(env, {
      filename: "ops-checklist.txt",
      content: "Non-clinical checklist v1",
      ttlHours: 2,
    });
    assert.equal(created.ok, true);
    assert.match(created.url, /^https:\/\/edge\.joshsimpson\.me\/s\//);

    const dlResp = await servePublicShare(env, created.token);
    assert.equal(dlResp.status, 200);
    assert.match(dlResp.headers.get("content-disposition") || "", /attachment; filename="ops-checklist\.txt"/);
    assert.match(dlResp.headers.get("cache-control") || "", /no-store/);
    assert.equal(await dlResp.text(), "Non-clinical checklist v1");

    const rev = await revokeShareLink(env, created.token);
    assert.equal(rev.revoked, true);

    const goneResp = await servePublicShare(env, created.token);
    assert.equal(goneResp.status, 410);
  });

  it("exposes Wave 3 MCP tools in tools/list", async () => {
    const { env } = createFakeEnv({ OPS_DB: createMemoryD1(), BACKUPS_R2: createMemoryR2() });
    const listResp = await handleMcp(
      new Request("https://edge.joshsimpson.me/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-edge-hub-token",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
      }),
      env,
    );
    const listData = (await listResp.json()) as { result: { tools: Array<{ name: string }> } };
    const names = listData.result.tools.map((t) => t.name);
    for (const expected of [
      "edge_ops_query",
      "edge_watcher_list",
      "edge_watcher_check",
      "edge_share_create",
      "edge_share_revoke",
    ]) {
      assert.ok(names.includes(expected), `Missing MCP tool ${expected}`);
    }
  });
});

describe("Telegram Bot Commands & Voice Notes (DM-locked)", () => {
  const tgReq = (body: unknown) =>
    new Request("https://edge.joshsimpson.me/webhooks/telegram", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-telegram-bot-api-secret-token": "test-telegram-secret",
      },
      body: JSON.stringify(body),
    });

  it("accepts only Telegram's own secret on the Telegram route, never the shared webhook secret", async () => {
    const calls: string[] = [];
    const origFetch = globalThis.fetch;
    // A resume tap carrying Josh's ids, as a forger who knows the public chat id would send it.
    const forged = (secret: string) =>
      new Request("https://edge.joshsimpson.me/webhooks/telegram", {
        method: "POST",
        headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
        body: JSON.stringify({
          callback_query: {
            id: "cb-forged",
            from: { id: 7094862245 },
            message: { message_id: 1, chat: { id: 7094862245 } },
            data: "bot:estop:go:confirm",
          },
        }),
      });
    try {
      globalThis.fetch = async (input) => {
        calls.push(String(input));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      };
      const { env } = createFakeEnv({ TELEGRAM_APPROVAL_CHAT_ID: "7094862245" });
      assert.equal((await handleWebhook(forged("test-webhook-secret"), env, "telegram")).status, 401);

      // With no Telegram secret set, the route is closed instead of falling back to the shared one.
      const unset = createFakeEnv({ TELEGRAM_APPROVAL_CHAT_ID: "7094862245", TELEGRAM_WEBHOOK_SECRET: undefined });
      assert.equal((await handleWebhook(forged("test-webhook-secret"), unset.env, "telegram")).status, 500);
      assert.equal(calls.length, 0);

      assert.equal((await handleWebhook(forged("test-telegram-secret"), env, "telegram")).status, 200);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("answers commands addressed to the hub's own bot by name, and ignores ones for other bots", async () => {
    const { env } = createFakeEnv({ TELEGRAM_APPROVAL_CHAT_ID: "7094862245" });
    const origFetch = globalThis.fetch;
    let sent = 0;
    try {
      globalThis.fetch = async () => {
        sent += 1;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      };
      const send = (text: string) =>
        handleTelegramWebhook(tgReq({ message: { message_id: 1, chat: { id: 7094862245 }, from: { id: 7094862245 }, text } }), env);
      for (const name of ["hubstop_8391_bot", "HubStop_8391_Bot", "joshs_antigravity_bot"]) {
        sent = 0;
        await send(`/help@${name}`);
        assert.equal(sent, 1, name);
      }
      sent = 0;
      const other = (await (await send("/help@somebody_elses_bot")).json()) as { reason?: string };
      assert.equal(other.reason, "other_bot_mention");
      assert.equal(sent, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces strict DM lock (chat.id=7094862245 and from.id=7094862245) with zero replies on reject", async () => {
    const { env, webhooks } = createFakeEnv({ TELEGRAM_APPROVAL_CHAT_ID: "7094862245" });
    const tgCalls: string[] = [];
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input) => {
        tgCalls.push(String(input));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      };

      const badChatMsg = await handleTelegramWebhook(
        tgReq({ message: { message_id: 1, chat: { id: -1003978991425 }, from: { id: 7094862245 }, text: "/status" } }),
        env,
      );
      assert.equal(badChatMsg.status, 403);

      const badUserMsg = await handleTelegramWebhook(
        tgReq({ message: { message_id: 2, chat: { id: 7094862245 }, from: { id: 999999 }, text: "/kill" } }),
        env,
      );
      assert.equal(badUserMsg.status, 403);

      const badUserCb = await handleTelegramWebhook(
        tgReq({
          callback_query: {
            id: "cb-bad",
            from: { id: 999999 },
            message: { message_id: 3, chat: { id: 7094862245 } },
            data: "bot:kill:confirm",
          },
        }),
        env,
      );
      assert.equal(badUserCb.status, 403);
      assert.equal(tgCalls.length, 0);
      assert.equal(webhooks.length, 3);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("handles /help, /status, and bot:status:recheck with DO, OAUTH_KV, and D1 24h counts", async () => {
    const oauthKv = createMemoryKV();
    const opsDb = createMemoryD1();
    const { env } = createFakeEnv({
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      OAUTH_KV: oauthKv,
      OPS_DB: opsDb,
      SS_TELEGRAM_APPROVAL_BOT_TOKEN: { async get() { return "222:APPROVAL_BOT"; } },
    });

    const tgCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input, init) => {
        const u = String(input);
        if (u.includes("api.telegram.org")) {
          tgCalls.push({ url: u, body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown> });
          return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true, status: "ok", com_ok: true, result: { tools: [{ name: "stub" }] } }), { status: 200 });
      };

      const helpResp = await handleTelegramWebhook(
        tgReq({ message: { message_id: 1, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/help" } }),
        env,
      );
      assert.equal(helpResp.status, 200);
      assert.match(String(tgCalls[0].body.text), /\/status/);
      assert.match(String(tgCalls[0].body.text), /Voice tip:/);

      const statusResp = await handleTelegramWebhook(
        tgReq({ message: { message_id: 2, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/status" } }),
        env,
      );
      assert.equal(statusResp.status, 200);
      assert.match(String(tgCalls[1].body.text), /PC commands: allowed/);
      assert.match(String(tgCalls[1].body.text), /last 24 hours/);

      const recheckResp = await handleTelegramWebhook(
        tgReq({
          callback_query: {
            id: "cb-recheck",
            from: { id: 7094862245, username: "JoshuaSimpson99" },
            message: { message_id: 42, chat: { id: 7094862245 } },
            data: "bot:status:recheck",
          },
        }),
        env,
      );
      assert.equal(recheckResp.status, 200);
      const editCall = tgCalls.find((c) => c.url.endsWith("/editMessageText"));
      assert.ok(editCall);
      assert.match(String(editCall.body.text), /Checked just now/);
      assert.match(String(editCall.body.text), /services answering: [^\n]*Paperclip/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("handles /kill and /restore confirmations updating OAUTH_KV and 6-field audit entry", async () => {
    const oauthKv = createMemoryKV();
    const { env } = createFakeEnv({
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      OAUTH_KV: oauthKv,
      SS_TELEGRAM_APPROVAL_BOT_TOKEN: { async get() { return "222:APPROVAL_BOT"; } },
    });
    const tgCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input, init) => {
        tgCalls.push({ url: String(input), body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown> });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 50 } }), { status: 200 });
      };

      const killPrompt = await handleTelegramWebhook(
        tgReq({ message: { message_id: 1, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/kill" } }),
        env,
      );
      assert.equal(killPrompt.status, 200);
      assert.match(JSON.stringify(tgCalls[0].body.reply_markup), /bot:kill:confirm/);

      const killConfirm = await handleTelegramWebhook(
        tgReq({
          callback_query: {
            id: "cb-kill",
            from: { id: 7094862245, username: "JoshuaSimpson99" },
            message: { message_id: 50, chat: { id: 7094862245 } },
            data: "bot:kill:confirm",
          },
        }),
        env,
      );
      assert.equal(killConfirm.status, 200);
      const rawKilled = await oauthKv.get("config:remote_pc_bridge_enabled");
      assert.ok(rawKilled);
      assert.equal(JSON.parse(rawKilled).remote_pc_bridge_enabled, false);
      assert.equal(JSON.parse(rawKilled).updated_by, "telegram:7094862245");

      const restoreConfirm = await handleTelegramWebhook(
        tgReq({
          callback_query: {
            id: "cb-restore",
            from: { id: 7094862245, username: "JoshuaSimpson99" },
            message: { message_id: 50, chat: { id: 7094862245 } },
            data: "bot:restore:confirm",
          },
        }),
        env,
      );
      assert.equal(restoreConfirm.status, 200);
      const rawRestored = await oauthKv.get("config:remote_pc_bridge_enabled");
      assert.equal(JSON.parse(rawRestored!).remote_pc_bridge_enabled, true);

      const audits = await oauthKv.list({ prefix: "audit:" });
      assert.equal(audits.keys.length, 2);
      const firstAudit = JSON.parse((await oauthKv.get(audits.keys[0].name))!);
      assert.deepEqual(Object.keys(firstAudit).sort(), ["latency_ms", "scope", "status", "target", "timestamp", "tool_name"]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("/rag never shows a hidden flowchart or an answer written from one, and can show passages only", async () => {
    const pub = { privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 };
    const hidden = { text: "No: address the illness.", item: { key: "library__b1__MDD_Episode_Algorithm.md", metadata: pub } };
    const other = { text: "Lithium levels every 3 months.", item: { key: "guides/lithium.md", metadata: pub } };
    let answers = 0;
    const ask = async (chunks: unknown[] | undefined, switchValue: string | undefined = "on", found: unknown[] = chunks ?? [], list?: string | null, gateway: unknown = GATEWAY_PASSES) => {
      const { env } = createFakeEnv({
        TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
        RAG_WRITTEN_ANSWERS: switchValue,
        GATEWAY_READS: gateway as Env["GATEWAY_READS"],
        PUBLIC_RAG_SEARCH: {
          async chatCompletions() {
            answers += 1;
            return { choices: [{ message: { content: "WRITTEN ANSWER" } }], chunks };
          },
          async search() {
            return { chunks: found };
          },
        } as unknown as Env["PUBLIC_RAG_SEARCH"],
      });
      env.OAUTH_KV = withLibraryHides(env.OAUTH_KV, list);
      const texts: string[] = [];
      const origFetch = globalThis.fetch;
      try {
        globalThis.fetch = async (_input, init) => {
          const body = JSON.parse(String(init?.body || "{}")) as { text?: string };
          if (body.text) texts.push(body.text);
          return new Response(JSON.stringify({ ok: true, result: { message_id: 61 } }), { status: 200 });
        };
        await handleTelegramWebhook(
          tgReq({ message: { message_id: 3, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/rag lithium monitoring" } }),
          env,
        );
      } finally {
        globalThis.fetch = origFetch;
      }
      return texts.join("\n");
    };
    const mixed = await ask([hidden, other]);
    assert.doesNotMatch(mixed, /WRITTEN ANSWER|address the illness|MDD_Episode/);
    assert.match(mixed, /Lithium levels/);
    assert.doesNotMatch(await ask([hidden]), /WRITTEN ANSWER|address the illness|MDD_Episode/);
    assert.match(await ask([other]), /WRITTEN ANSWER/);
    // The gateway hides part of a passage, or can't check it: no written answer, and never the unchecked words.
    const partly = { checkPublicPassages: async () => ({ state: "ok", passages: [{ at: 0, text: "[Withheld: made up]" }] }) };
    for (const switched of ["on", "off"]) {
      const shown = await ask([other], switched, [other], undefined, partly);
      assert.match(shown, /\[Withheld: made up\]/);
      assert.doesNotMatch(shown, /WRITTEN ANSWER|every 3 months/);
      const unchecked = await ask([other], switched, [other], undefined, {});
      assert.match(unchecked, /couldn't be checked just now/);
      assert.doesNotMatch(unchecked, /WRITTEN ANSWER|Lithium levels/);
    }
    for (const unsourced of [undefined, [], [other, { text: "No name." }], [{ text: "No name.", item: { key: " " } }]]) {
      const shown = await ask(unsourced, "on", [hidden, other]);
      assert.doesNotMatch(shown, /WRITTEN ANSWER|address the illness/);
      assert.doesNotMatch(shown, /No name/);
    }
    // The same for a document on the private list, and for a wrong passage from it.
    const listed = { text: "Quokka dose.", item: { key: "library__0f0f0f0f0f0f__Quokka.md", metadata: pub } };
    const refilled = await ask([listed], "on", [listed, other]);
    assert.doesNotMatch(refilled, /WRITTEN ANSWER|Quokka/);
    assert.match(refilled, /Lithium levels/);
    const wrong = await ask([{ text: "Give 900 mg of eucalyptus.", item: { key: "Wombat_Guide.md", metadata: pub } }, other]);
    assert.doesNotMatch(wrong, /WRITTEN ANSWER|900 mg/);
    // Without the list, nothing is asked or shown.
    answers = 0;
    for (const list of [null, "{"]) assert.match(await ask([other], "on", [other], list), /^The library is paused/);
    assert.equal(answers, 0);
    const off = await ask([hidden, other], "off");
    assert.equal(answers, 0);
    assert.match(off, /Written answers are off[\s\S]*Lithium levels/);
    assert.doesNotMatch(off, /address the illness/);
    // Unset RAG_WRITTEN_ANSWERS fails closed to passages only.
    answers = 0;
    const unset = await ask([other], null as unknown as string);
    assert.equal(answers, 0);
    assert.match(unset, /Written answers are off[\s\S]*Lithium levels/);
  });

  it("handles /rag with patient numbers hidden before AI Search and in the answer", async () => {
    let ragCalled = 0;
    const ragInputs: string[] = [];
    let mockAnswer =
      "Check serum lithium 12h post-dose after 5-7 days and document in the electronic patient record (see Mental Health Act guidance).";
    const { env } = createFakeEnv({
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      RAG_WRITTEN_ANSWERS: "on",
      GATEWAY_READS: GATEWAY_PASSES,
        PUBLIC_RAG_SEARCH: {
        async chatCompletions(input: unknown) {
          ragCalled += 1;
          ragInputs.push(JSON.stringify(input));
          return {
            choices: [{ message: { content: mockAnswer } }],
            chunks: [{ item: { key: "Bipolar_disorder_in_adults_2299ed0f.md", metadata: { title: "BMJ Bipolar Disorder", privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 } }, text: "..." }],
          };
        },
        async search() {
          ragCalled += 1;
          return { chunks: [] };
        },
        async info() {
          return { paused: false };
        },
        async stats() {
          return { completed: 62 };
        },
      },
    });
    env.OAUTH_KV = withLibraryHides(env.OAUTH_KV);
    const tgTexts: string[] = [];
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as { text?: string };
        if (body.text) tgTexts.push(body.text);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 60 } }), { status: 200 });
      };

      const maskedResp = await handleTelegramWebhook(
        tgReq({ message: { message_id: 1, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/rag Patient: Avery Example UMRN A1234567" } }),
        env,
      );
      assert.equal(maskedResp.status, 200);
      assert.equal(((await maskedResp.json()) as { blocked?: boolean }).blocked, false);
      assert.equal(ragCalled, 1);
      assert.doesNotMatch(ragInputs.join("\n"), /A1234567/);
      assert.match(ragInputs[0], /\[patient number hidden\]/);
      assert.doesNotMatch(tgTexts.join("\n"), /A1234567/);
      tgTexts.length = 0;

      const okResp = await handleTelegramWebhook(
        tgReq({ message: { message_id: 2, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/rag lithium monitoring guideline" } }),
        env,
      );
      assert.equal(okResp.status, 200);
      assert.equal(((await okResp.json()) as { blocked?: boolean }).blocked, false);
      assert.equal(ragCalled, 2);
      assert.match(tgTexts[0], /electronic patient record/);
      assert.match(tgTexts[0], /BMJ Bipolar Disorder/);

      mockAnswer = "Leaked UMRN 123456 from wa health";
      const strictResp = await handleTelegramWebhook(
        tgReq({ message: { message_id: 3, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/rag lithium monitoring" } }),
        env,
      );
      assert.equal(strictResp.status, 200);
      assert.equal(((await strictResp.json()) as { blocked?: boolean }).blocked, false);
      assert.match(tgTexts[1], /Leaked UMRN \[patient number hidden\]/);
      assert.doesNotMatch(tgTexts.join("\n"), /123456/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("handles /pc menu and Draft-Only trigger delivery with offline queue fallback", async () => {
    const { env, items, queuedIntake } = createFakeEnv({
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      SS_TELEGRAM_APPROVAL_BOT_TOKEN: { async get() { return "222:APPROVAL_BOT"; } },
    });
    const tgCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let pcOnline = true;
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input, init) => {
        const u = String(input);
        if (u.includes("api.telegram.org")) {
          tgCalls.push({ url: u, body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown> });
          return new Response(JSON.stringify({ ok: true, result: { message_id: 70 } }), { status: 200 });
        }
        if (u.includes("/api/pc-cmd")) {
          if (!pcOnline) return new Response("tunnel down", { status: 502 });
          return new Response(JSON.stringify({ ok: true, id: "cmd-123" }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const menuResp = await handleTelegramWebhook(
        tgReq({ message: { message_id: 1, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/pc" } }),
        env,
      );
      assert.equal(menuResp.status, 200);
      assert.match(JSON.stringify(tgCalls[0].body.reply_markup), /bot:pc:run_catchup/);

      const onlineTap = await handleTelegramWebhook(
        tgReq({
          callback_query: {
            id: "cb-pc-1",
            from: { id: 7094862245 },
            message: { message_id: 70, chat: { id: 7094862245 } },
            data: "bot:pc:run_catchup",
          },
        }),
        env,
      );
      assert.equal(onlineTap.status, 200);
      assert.equal(items.size, 1);
      assert.equal(Array.from(items.values())[0].status, "delivered");

      pcOnline = false;
      const offlineTap = await handleTelegramWebhook(
        tgReq({
          callback_query: {
            id: "cb-pc-2",
            from: { id: 7094862245 },
            message: { message_id: 70, chat: { id: 7094862245 } },
            data: "bot:pc:refresh_brief",
          },
        }),
        env,
      );
      assert.equal(offlineTap.status, 200);
      assert.equal(queuedIntake.length, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("handles Telegram voice notes: hidden patient numbers, single-use Paperclip, Inbox, and Discard", async () => {
    const oauthKv = createMemoryKV();
    let transcriptToReturn = "Patient: Jane Citizen UMRN A9988776 consult note";
    const { env, items, webhooks } = createFakeEnv({
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      BACKUPS_KV: undefined,
      OAUTH_KV: oauthKv,
      SS_TELEGRAM_APPROVAL_BOT_TOKEN: { async get() { return "222:APPROVAL_BOT"; } },
      AI: {
        async run(model: string) {
          if (model.includes("whisper")) return { text: transcriptToReturn };
          return { response: JSON.stringify({ title: "Review edge worker logs", body: "Check queue metrics", priority: "high" }) };
        },
      } as unknown as Ai,
    });

    const tgCalls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input, init) => {
        const u = String(input);
        if (u.includes("/getFile")) {
          return new Response(JSON.stringify({ ok: true, result: { file_path: "voice/file_1.oga", file_size: 12 } }), { status: 200 });
        }
        if (u.includes("/file/bot")) {
          return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
        }
        if (u.includes("api.telegram.org")) {
          tgCalls.push({ url: u, body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown> });
          return new Response(JSON.stringify({ ok: true, result: { message_id: 80 } }), { status: 200 });
        }
        if (u.includes("/issues")) {
          return new Response(JSON.stringify({ id: "iss-1", identifier: "PAP-99" }), { status: 201 });
        }
        return new Response("not found", { status: 404 });
      };

      // 1. Clinical voice note -> a draft with the patient number hidden, nowhere holding its digits
      const clinicalResp = await handleTelegramWebhook(
        tgReq({ message: { message_id: 1, chat: { id: 7094862245 }, from: { id: 7094862245 }, voice: { file_id: "f1", file_size: 12 } } }),
        env,
      );
      assert.equal(clinicalResp.status, 200);
      const clinicalDrafts = (await oauthKv.list({ prefix: "tg_voice_draft:" })).keys;
      assert.equal(clinicalDrafts.length, 1);
      const clinicalDraft = String(await oauthKv.get(clinicalDrafts[0].name));
      assert.match(clinicalDraft, /\[patient number hidden\]/);
      assert.doesNotMatch(clinicalDraft, /A9988776/);
      assert.doesNotMatch(JSON.stringify(tgCalls), /A9988776/);
      assert.doesNotMatch(JSON.stringify(webhooks), /A9988776/);

      // 2. Non-clinical voice note -> KV draft + Paperclip delivery (single-use deletes draft)
      transcriptToReturn = "Remind me to review edge worker logs tomorrow";
      const okVoice = await handleTelegramWebhook(
        tgReq({ message: { message_id: 2, chat: { id: 7094862245 }, from: { id: 7094862245 }, voice: { file_id: "f2", file_size: 12 } } }),
        env,
      );
      assert.equal(okVoice.status, 200);
      const { draftId } = (await okVoice.json()) as { draftId: string };
      assert.ok(await oauthKv.get(`tg_voice_draft:${draftId}`));

      const pcpTap = await handleTelegramWebhook(
        tgReq({
          callback_query: {
            id: "cb-v-pcp",
            from: { id: 7094862245 },
            message: { message_id: 80, chat: { id: 7094862245 } },
            data: `bot:voice:paperclip:${draftId}`,
          },
        }),
        env,
      );
      assert.equal(pcpTap.status, 200);
      assert.equal(await oauthKv.get(`tg_voice_draft:${draftId}`), null);
      assert.equal(items.get(`tgvoice_${draftId}`)?.status, "delivered");
      assert.equal(items.get(`tgvoice_${draftId}`)?.remote_id, "PAP-99");

      // 3. Second voice note -> Inbox, third -> Discard
      const vInbox = await handleTelegramWebhook(
        tgReq({ message: { message_id: 3, chat: { id: 7094862245 }, from: { id: 7094862245 }, voice: { file_id: "f3", file_size: 12 } } }),
        env,
      );
      const { draftId: inboxDraftId } = (await vInbox.json()) as { draftId: string };
      const inboxTap = await handleTelegramWebhook(
        tgReq({
          callback_query: {
            id: "cb-v-in",
            from: { id: 7094862245 },
            message: { message_id: 80, chat: { id: 7094862245 } },
            data: `bot:voice:inbox:${inboxDraftId}`,
          },
        }),
        env,
      );
      assert.equal(inboxTap.status, 200);
      assert.equal(items.get(`tgvoice_${inboxDraftId}`)?.target, "inbox");

      const vDiscard = await handleTelegramWebhook(
        tgReq({ message: { message_id: 4, chat: { id: 7094862245 }, from: { id: 7094862245 }, voice: { file_id: "f4", file_size: 12 } } }),
        env,
      );
      const { draftId: discardDraftId } = (await vDiscard.json()) as { draftId: string };
      const discardTap = await handleTelegramWebhook(
        tgReq({
          callback_query: {
            id: "cb-v-del",
            from: { id: 7094862245 },
            message: { message_id: 80, chat: { id: 7094862245 } },
            data: `bot:voice:discard:${discardDraftId}`,
          },
        }),
        env,
      );
      assert.equal(discardTap.status, 200);
      assert.equal(await oauthKv.get(`tg_voice_draft:${discardDraftId}`), null);
      assert.equal(items.has(`tgvoice_${discardDraftId}`), false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("redirects /dashboard and / to the hub, and the workflow decision route stays gone", async () => {
    const { env, sentEvents } = createFakeEnv({ OPS_DB: createMemoryD1() });
    for (const [path, headers] of [
      ["/dashboard", {}],
      ["/dashboard/", {}],
      ["/", { accept: "text/html" }],
    ] as const) {
      const r = await worker.fetch(new Request(`https://edge.joshsimpson.me${path}`, { headers }), env, {} as ExecutionContext);
      assert.equal(r.status, 302, path);
      assert.equal(r.headers.get("location"), "https://hub.joshsimpson.me/", path);
    }

    const decision = await worker.fetch(
      new Request("https://edge.joshsimpson.me/dashboard-api/workflow/wf-valid-99/decision", {
        method: "POST",
        headers: { authorization: "Bearer test-edge-hub-token", "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve" }),
      }),
      env,
      {} as ExecutionContext,
    );
    assert.ok(decision.status >= 400, `decision route should be gone, got ${decision.status}`);
    assert.equal(sentEvents.length, 0);
  });

  it("serves the ESTOP-only fallback page behind auth, with stop but no clear control", async () => {
    const { env } = createFakeEnv({ OPS_DB: createMemoryD1() });
    const ctx = {} as ExecutionContext;
    const anon = await worker.fetch(new Request("https://edge.joshsimpson.me/dashboard/estop"), env, ctx);
    assert.equal(anon.status, 401);
    const anonApi = await worker.fetch(new Request("https://edge.joshsimpson.me/dashboard-api/estop"), env, ctx);
    assert.equal(anonApi.status, 401);
    const anonStop = await worker.fetch(
      new Request("https://edge.joshsimpson.me/dashboard-api/estop/stop", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
      env,
      ctx,
    );
    assert.equal(anonStop.status, 401);

    const auth = { authorization: "Bearer test-edge-hub-token" };
    const page = await worker.fetch(new Request("https://edge.joshsimpson.me/dashboard/estop", { headers: auth }), env, ctx);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
    const html = await page.text();
    assert.match(html, /STOP all agents/);
    assert.match(html, /\/dashboard-api\/estop\/stop/);
    assert.match(html, /cannot clear a stop/);
    assert.doesNotMatch(html, /estop\/(go|release)/);
    // Fail closed: "clear" only after an HTTP-OK response with ok === true and stopped === false.
    assert.match(html, /d\.httpOk=r\.ok/);
    assert.match(html, /d\.httpOk===true&&\(stopped\|\|\(d\.ok===true&&d\.stopped===false\)\)/);

    const before = await (await worker.fetch(new Request("https://edge.joshsimpson.me/dashboard-api/estop", { headers: auth }), env, ctx)).json() as { stopped: boolean };
    assert.equal(before.stopped, false);

    const noJson = await worker.fetch(
      new Request("https://edge.joshsimpson.me/dashboard-api/estop/stop", { method: "POST", headers: { ...auth, "content-type": "text/plain" }, body: "x" }),
      env,
      ctx,
    );
    assert.equal(noJson.status, 415);

    const stop = await worker.fetch(
      new Request("https://edge.joshsimpson.me/dashboard-api/estop/stop", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ reason: "fallback test" }) }),
      env,
      ctx,
    );
    assert.equal(stop.status, 200);
    const after = await (await worker.fetch(new Request("https://edge.joshsimpson.me/dashboard-api/estop", { headers: auth }), env, ctx)).json() as { stopped: boolean; reason: string };
    assert.equal(after.stopped, true);
    assert.match(after.reason, /fallback test/);

    const release = await worker.fetch(
      new Request("https://edge.joshsimpson.me/dashboard-api/estop/go", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" }),
      env,
      ctx,
    );
    assert.equal(release.status, 404);
  });

  it("handles /stop [reason] and /go Telegram DM flow with inline confirmation, estop.v2 schema, and /status display", async () => {
    const oauthKv = createMemoryKV();
    const { env } = createFakeEnv({
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      OAUTH_KV: oauthKv,
      SS_TELEGRAM_APPROVAL_BOT_TOKEN: { async get() { return "222:APPROVAL_BOT"; } },
    });

    const tgCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input, init) => {
        tgCalls.push({ url: String(input), body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown> });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), { status: 200 });
      };

      // 1. /stop with custom reason -> prompts with inline confirm button
      const stopPrompt = await handleTelegramWebhook(
        tgReq({
          message: {
            message_id: 1,
            chat: { id: 7094862245 },
            from: { id: 7094862245, username: "JoshuaSimpson99" },
            text: "/stop Ward drill hold",
          },
        }),
        env,
      );
      assert.equal(stopPrompt.status, 200);
      const stopKeyboard = (tgCalls[0].body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
      const confirmData = stopKeyboard[0][0].callback_data;
      assert.match(confirmData, /^bot:estop:stop:confirm:[A-Za-z0-9_-]+$/);
      // Telegram colours the risky choice red; Cancel keeps the default look.
      assert.equal((stopKeyboard[0][0] as { style?: string }).style, "danger");
      assert.equal((stopKeyboard[0][1] as { style?: string }).style, undefined);

      // 2. Tap Confirm Global STOP -> writes estop.v2 + disables remote_pc_bridge + writes 6-field audit
      const stopConfirm = await handleTelegramWebhook(
        tgReq({
          callback_query: {
            id: "cb-estop-stop",
            from: { id: 7094862245, username: "JoshuaSimpson99" },
            message: { message_id: 101, chat: { id: 7094862245 } },
            data: confirmData,
          },
        }),
        env,
      );
      assert.equal(stopConfirm.status, 200);

      const rawEstop = await oauthKv.get(ESTOP_KV_KEY);
      assert.ok(rawEstop);
      const parsed = JSON.parse(rawEstop);
      assert.equal(parsed.schema_version, 2);
      assert.equal(parsed.active, true);
      assert.equal(parsed.mode, "until_cleared");
      assert.equal(parsed.reason, "Ward drill hold");
      assert.equal(parsed.source, "telegram");
      assert.equal(parsed.set_by, "josh:telegram:7094862245");
      assert.equal(parsed.expires_at, null);
      assert.equal(parsed.reminder_interval_hours, 12);
      assert.equal(parsed.integrity.alg, "sha256");
      assert.equal(parsed.integrity.value, await computeEstopDigest(parsed));

      // Verify /status shows Global ESTOP: ACTIVE
      const statusResp = await handleTelegramWebhook(
        tgReq({ message: { message_id: 2, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/status" } }),
        env,
      );
      assert.equal(statusResp.status, 200);
      const statusMsg = tgCalls.find((c) => String(c.body.text || "").includes("Global ESTOP:"));
      assert.ok(statusMsg);
      assert.match(String(statusMsg.body.text), /Global ESTOP: ACTIVE/);

      // 3. /go -> prompts confirm -> clears ESTOP and restores bridge
      const goPrompt = await handleTelegramWebhook(
        tgReq({ message: { message_id: 3, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/go" } }),
        env,
      );
      assert.equal(goPrompt.status, 200);

      const goMarkup = tgCalls.at(-1)?.body.reply_markup as { inline_keyboard?: Array<Array<{ callback_data?: string }>> } | undefined;
      const goConfirmData = goMarkup?.inline_keyboard?.[0]?.[0]?.callback_data as string;
      assert.match(goConfirmData, /^bot:estop:go:confirm:[a-z0-9]{1,24}$/);
      const goConfirm = await handleTelegramWebhook(
        tgReq({
          callback_query: {
            id: "cb-estop-go",
            from: { id: 7094862245, username: "JoshuaSimpson99" },
            message: { message_id: 101, chat: { id: 7094862245 } },
            data: goConfirmData,
          },
        }),
        env,
      );
      assert.equal(goConfirm.status, 200);

      const evAfterGo = await readEstopState(env);
      assert.equal(evAfterGo.ok, true);
      assert.equal(evAfterGo.stopped, false);
      assert.equal(evAfterGo.corrupt, false);
      assert.equal(evAfterGo.state?.active, false);
      assert.equal(evAfterGo.state?.released_by, "josh:telegram:7094862245");
      const bridgeAfterGo = JSON.parse((await oauthKv.get("config:remote_pc_bridge_enabled"))!);
      assert.equal(bridgeAfterGo.remote_pc_bridge_enabled, true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("a Resume button lifts only the stop it was sent for, and /restore and /pc wait for the stop to be lifted", async () => {
    const oauthKv = createMemoryKV();
    const { env, items } = createFakeEnv({
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      OAUTH_KV: oauthKv,
      SS_TELEGRAM_APPROVAL_BOT_TOKEN: { async get() { return "222:APPROVAL_BOT"; } },
    });
    const sent: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    const who = { chat: { id: 7094862245 }, from: { id: 7094862245 } };
    const say = async (text: string) => {
      await handleTelegramWebhook(tgReq({ message: { message_id: 1, ...who, text } }), env);
      return JSON.stringify(sent.at(-1));
    };
    const tap = async (data: string) => {
      const res = await handleTelegramWebhook(tgReq({ callback_query: { id: "cb", from: who.from, message: { message_id: 101, chat: who.chat }, data } }), env);
      return ((await res.json()) as { action?: string }).action;
    };
    const button = (text: string) => /bot:estop:go:confirm:[a-z0-9]+/.exec(text)?.[0] ?? "";
    const stop = (nowMs?: number) => setGlobalEstop(env, { setBy: "test", source: "telegram", nowMs });
    const stopped = async () => (await readEstopState(env)).stopped;
    try {
      globalThis.fetch = async (_input, init) => {
        sent.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), { status: 200 });
      };
      // With no stop on there is nothing to lift, so /go offers no button and leaves a /kill pause alone.
      const bridgeOn = async () => JSON.parse((await oauthKv.get("config:remote_pc_bridge_enabled"))!).remote_pc_bridge_enabled as boolean;
      assert.equal(await tap("bot:kill:confirm"), "bot:kill:confirm");
      const noStop = await say("/go");
      assert.match(noStop, /isn't on, so nothing was changed/);
      assert.equal(button(noStop), "");
      assert.equal(await tap("bot:estop:go:confirm:clear"), "estop_go_not_set");
      assert.equal(await bridgeOn(), false);
      const whenClear = "bot:estop:go:confirm:clear";
      await stop();
      const first = button(await say("/go"));
      assert.ok(first && first.length <= 64);
      assert.equal(await tap(whenClear), "estop_go_stale");
      assert.equal(await tap("bot:estop:go:confirm"), "estop_go_stale", "a button from before this change is old");
      await stop();
      assert.equal(await tap(first), "estop_go_stale");
      assert.equal(await stopped(), true);
      assert.equal(JSON.parse((await oauthKv.get("config:remote_pc_bridge_enabled"))!).remote_pc_bridge_enabled, false);

      assert.match(await say("/restore"), /emergency stop is on/);
      assert.equal(await tap("bot:restore:confirm"), "restore_held");
      assert.match(await say("/pc"), /emergency stop is on/);
      assert.equal(await tap("bot:pc:run_catchup"), "pc_held");
      assert.equal(items.size, 0);
      assert.equal(JSON.parse((await oauthKv.get("config:remote_pc_bridge_enabled"))!).remote_pc_bridge_enabled, false);
      assert.equal(await tap("bot:kill:confirm"), "bot:kill:confirm", "pausing the PC still works during a stop");

      // The 12-hour reminder carries the current stop's button, and sending it does not make that button old.
      const t0 = Date.now() - ESTOP_REMINDER_MS;
      await stop(t0);
      const early = button(await say("/go"));
      assert.equal((await checkEstopReminderAndExpiry(env)).action, "reminder_sent");
      assert.equal(button(JSON.stringify(sent.at(-1))), early);
      assert.equal(await tap(early), "estop_go");
      assert.equal(await stopped(), false);
      assert.equal(await tap(early), "estop_go_stale", "a used button does nothing the second time");
      assert.equal(await tap("bot:restore:confirm"), "bot:restore:confirm");

      // An unreadable stop is tied to its exact contents too.
      await oauthKv.put(ESTOP_KV_KEY, "{broken one");
      const corrupt = button(await say("/go"));
      await oauthKv.put(ESTOP_KV_KEY, "{broken two");
      assert.equal(await tap(corrupt), "estop_go_stale");
      assert.equal(await tap("bot:restore:confirm"), "restore_held");
      assert.equal(await tap(button(await say("/go"))), "estop_go");
      assert.equal(await stopped(), false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("never lifts, or writes over, a newer stop that KV does not show here yet", async () => {
    const live = createMemoryKV();
    const old = new Map<string, string>(); // what this location still serves from its cache
    let readFails = false;
    let onPut: (() => Promise<unknown>) | null = null;
    let onBridge: (() => Promise<unknown>) | null = null;
    const kv = {
      ...live,
      async get(k: string) {
        if (readFails && k === ESTOP_KV_KEY) throw new Error("kv down");
        return old.get(k) ?? live.get(k);
      },
      async put(k: string, v: string, o?: KVNamespacePutOptions) {
        const bridge = onBridge;
        if (bridge && k === "config:remote_pc_bridge_enabled") { onBridge = null; await bridge(); }
        await live.put(k, v, o);
        const hook = onPut;
        if (hook && k === ESTOP_KV_KEY) { onPut = null; await hook(); }
      },
    } as unknown as KVNamespace;
    const { env } = createFakeEnv({
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      OAUTH_KV: kv,
      SS_TELEGRAM_APPROVAL_BOT_TOKEN: { async get() { return "222:APPROVAL_BOT"; } },
    });
    const truth = async () => JSON.parse((await live.get(ESTOP_KV_KEY))!) as { active: boolean; stop_id: string; mode: string };
    const tagNow = async () => estopResumeTag(await readEstopState(env));
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      const from = { id: 7094862245 };
      const tap = async (data: string) => {
        const res = await handleTelegramWebhook(tgReq({ callback_query: { id: "cb", from, message: { message_id: 1, chat: from }, data } }), env);
        return { status: res.status, action: ((await res.json()) as { action?: string }).action };
      };

      // Josh's tap on the older stop's button.
      await setGlobalEstop(env, { setBy: "test", source: "telegram" });
      const first = await tagNow();
      old.set(ESTOP_KV_KEY, (await live.get(ESTOP_KV_KEY))!);
      const second = await setGlobalEstop(env, { setBy: "test", source: "telegram" });
      assert.ok(second.ok);
      assert.equal((await tap(`bot:estop:go:confirm:${first}`)).action, "estop_go_stale");
      assert.deepEqual([(await truth()).active, (await truth()).stop_id], [true, second.state.stop_id]);

      // A timed stop running out just as a stop with no end is pressed, and its 12-hour reminder.
      const t0 = Date.now();
      await setGlobalEstop(env, { setBy: "test", source: "edge-api", durationMs: 13 * 3600_000, nowMs: t0 });
      old.set(ESTOP_KV_KEY, (await live.get(ESTOP_KV_KEY))!);
      await setGlobalEstop(env, { setBy: "test", source: "telegram" });
      assert.equal((await checkEstopReminderAndExpiry(env, t0 + 14 * 3600_000)).action, "active_no_reminder");
      assert.equal((await checkEstopReminderAndExpiry(env, t0 + 12.5 * 3600_000)).action, "active_no_reminder");
      assert.deepEqual([(await truth()).active, (await truth()).mode], [true, "until_cleared"]);

      // KV still says "not stopped" here: /restore and /pc wait all the same.
      old.delete(ESTOP_KV_KEY);
      await setGlobalEstop(env, { setBy: "test", source: "telegram" });
      const clearKv = createMemoryKV();
      const realGet = kv.get;
      (kv as { get: unknown }).get = async (k: string) => (k === ESTOP_KV_KEY ? clearKv.get(k) : live.get(k));
      assert.equal((await readEstopState(env)).stopped, false);
      assert.equal((await tap("bot:restore:confirm")).action, "restore_held");
      assert.equal((await tap("bot:pc:run_catchup")).action, "pc_held");
      (kv as { get: unknown }).get = realGet;

      // The state can't be read: no button lifts it, and Telegram is told not to repeat the tap.
      readFails = true;
      assert.equal(await tagNow(), "unreadable");
      assert.deepEqual(await tap("bot:estop:go:confirm:unreadable"), { status: 200, action: "estop_go_unreadable" });
      readFails = false;
      assert.equal((await truth()).active, true);

      // The newest stop can't be checked: leave the stop on.
      const good = env.HUB_STATE;
      const tag = await tagNow();
      env.HUB_STATE = undefined as unknown as Env["HUB_STATE"];
      assert.equal((await releaseGlobalEstop(env, { releasedBy: "josh", source: "telegram", expectTag: tag })).ok, false);
      assert.equal((await truth()).active, true);
      assert.equal((await setGlobalEstop(env, { setBy: "test", source: "telegram" })).ok, true, "a stop never needs that check");
      env.HUB_STATE = good;

      // A stop pressed while the release is being written ends stopped, whichever write lands last.
      await setGlobalEstop(env, { setBy: "test", source: "telegram" });
      const current = await tagNow();
      onPut = async () => {
        const lifted = (await live.get(ESTOP_KV_KEY))!;
        await setGlobalEstop(env, { setBy: "test", source: "edge-api" });
        await live.put(ESTOP_KV_KEY, lifted);
      };
      assert.equal((await releaseGlobalEstop(env, { releasedBy: "josh", source: "telegram", expectTag: current })).ok, false);
      assert.equal((await truth()).active, true);
      assert.equal(JSON.parse((await live.get("config:remote_pc_bridge_enabled"))!).remote_pc_bridge_enabled, false);

      // The PC link write fails while a newer stop is being overwritten: that stop still comes back.
      await setGlobalEstop(env, { setBy: "test", source: "telegram" });
      const failing = await tagNow();
      onBridge = async () => {
        const lifted = (await live.get(ESTOP_KV_KEY))!;
        await setGlobalEstop(env, { setBy: "test", source: "edge-api" });
        await live.put(ESTOP_KV_KEY, lifted);
        throw new Error("kv down");
      };
      assert.equal((await releaseGlobalEstop(env, { releasedBy: "josh", source: "telegram", expectTag: failing })).ok, false);
      assert.equal((await truth()).active, true);

      // A 12-hour reminder that still sees a stop Josh has already lifted must not switch it back on.
      const early = Date.now() - 13 * 3600_000;
      await setGlobalEstop(env, { setBy: "test", source: "edge-api", nowMs: early });
      const seen = (await live.get(ESTOP_KV_KEY))!;
      assert.equal((await tap(`bot:estop:go:confirm:${await tagNow()}`)).action, "estop_go");
      old.set(ESTOP_KV_KEY, seen);
      assert.equal((await checkEstopReminderAndExpiry(env)).action, "reminder_sent");
      old.delete(ESTOP_KV_KEY);
      assert.equal((await truth()).active, false);

      // A stop pressed while /restore is switching the PC link on leaves it off.
      await setGlobalEstop(env, { setBy: "test", source: "telegram" });
      assert.equal((await tap(`bot:estop:go:confirm:${await tagNow()}`)).action, "estop_go");
      onBridge = () => setGlobalEstop(env, { setBy: "test", source: "telegram" });
      assert.equal((await tap("bot:restore:confirm")).action, "restore_held");
      assert.equal(JSON.parse((await live.get("config:remote_pc_bridge_enabled"))!).remote_pc_bridge_enabled, false);

      // A button for an unreadable value is never tied to a newer stop read a moment later.
      await live.put(ESTOP_KV_KEY, "{broken");
      const broken = await readEstopState(env);
      const brokenTag = await estopResumeTag(broken);
      await setGlobalEstop(env, { setBy: "test", source: "telegram" });
      assert.equal(await estopResumeTag(broken), brokenTag);
      assert.equal((await tap(`bot:estop:go:confirm:${brokenTag}`)).action, "estop_go_stale");

      // And Josh can still lift the stop that is really there.
      assert.equal((await tap(`bot:estop:go:confirm:${await tagNow()}`)).action, "estop_go");
      assert.equal((await truth()).active, false);
      assert.equal((await tap("bot:restore:confirm")).action, "bot:restore:confirm");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("shows ACTIVE with reason on /status and /stop during KV lag or DO fault while keeping /go on readEstopState", async () => {
    const live = createMemoryKV();
    let staleValue: string | null | undefined = undefined;
    let faultRecentStop = false;
    const kv = {
      ...live,
      async get(k: string) {
        if (k === ESTOP_KV_KEY && staleValue !== undefined) return staleValue;
        return live.get(k);
      },
    } as unknown as KVNamespace;
    const { env } = createFakeEnv({
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      OAUTH_KV: kv,
      SS_TELEGRAM_APPROVAL_BOT_TOKEN: { async get() { return "222:APPROVAL_BOT"; } },
    });
    const realHubState = env.HUB_STATE;
    env.HUB_STATE = {
      idFromName: (name: string) => realHubState.idFromName(name),
      get: (id: DurableObjectId) => {
        const stub = realHubState.get(id) as unknown as Record<string, unknown> & { recentStop(): Promise<string | null> };
        return new Proxy(stub, {
          get(target, prop, receiver) {
            if (prop === "recentStop" && faultRecentStop) {
              return async () => {
                throw new Error("do down");
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        }) as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace;

    const sent: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    const reason = "A stop was just pressed, or the newest stop could not be checked";
    const who = { chat: { id: 7094862245 }, from: { id: 7094862245 } };
    const send = async (text: string) => {
      const res = await handleTelegramWebhook(tgReq({ message: { message_id: 1, ...who, text } }), env);
      assert.equal(res.status, 200);
      return { body: (await res.json()) as { ok?: boolean; handled?: string; stopped?: boolean }, msg: sent.at(-1)! };
    };
    const assertNoGoButton = (msg: Record<string, unknown>) => {
      assert.match(String(msg.text), /isn't on, so nothing was changed/);
      assert.doesNotMatch(JSON.stringify(msg), /bot:estop:go:confirm/);
    };

    try {
      globalThis.fetch = async (_input, init) => {
        sent.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      };

      // Capture an expired timed stop before any until_cleared stop is recorded in DO.
      const expiredSetup = await setGlobalEstop(env, {
        setBy: "test",
        source: "edge-api",
        durationMs: 60_000,
        nowMs: Date.now() - 120_000,
      });
      assert.ok(expiredSetup.ok);
      const expiredJson = (await live.get(ESTOP_KV_KEY))!;
      const expiredStopId = expiredSetup.state.stop_id;
      const expiredIso = expiredSetup.state.expires_at!;

      // Active non-expired stop still renders mode/expiry on /status and stop_id on /stop.
      const activeStop = await setGlobalEstop(env, { setBy: "test", source: "telegram" });
      assert.ok(activeStop.ok);
      assert.match(String((await send("/status")).msg.text), /Global ESTOP: ACTIVE \(until_cleared, holds until you lift it\)/);
      assert.match(String((await send("/stop")).msg.text), new RegExp(`Global ESTOP is currently ACTIVE \\(${activeStop.state.stop_id}\\)\\.`));

      // Lift it and capture the released record; then press a newer stop so DO is ahead of stale KV reads.
      const rel = await releaseGlobalEstop(env, {
        releasedBy: "josh",
        source: "telegram",
        expectTag: await estopResumeTag(await readEstopState(env)),
      });
      assert.ok(rel.ok);
      const releasedJson = (await live.get(ESTOP_KV_KEY))!;
      const releasedStopId = rel.state.stop_id;
      const newerStop = await setGlobalEstop(env, { setBy: "test", source: "telegram" });
      assert.ok(newerStop.ok);

      // 1. KV lag: clear KV (null).
      staleValue = null;
      assert.equal((await readEstopState(env)).stopped, false);
      const clearStatus = String((await send("/status")).msg.text);
      assert.ok(clearStatus.includes(`Global ESTOP: ACTIVE (${reason})`), clearStatus);
      assert.doesNotMatch(clearStatus, /Global ESTOP: CLEAR|until_cleared|holds until you lift it/);
      const clearStop = String((await send("/stop")).msg.text);
      assert.ok(clearStop.includes(`Global ESTOP is currently ACTIVE (${reason}).`), clearStop);
      assert.doesNotMatch(clearStop, /CLEAR/);
      const clearGo = await send("/go");
      assert.equal(clearGo.body.stopped, false);
      assertNoGoButton(clearGo.msg);

      // 2. KV lag: previously released stop (!state.active).
      staleValue = releasedJson;
      const relEval = await readEstopState(env);
      assert.equal(relEval.stopped, false);
      assert.equal(relEval.state?.active, false);
      const relStatus = String((await send("/status")).msg.text);
      assert.ok(relStatus.includes(`Global ESTOP: ACTIVE (${reason})`), relStatus);
      assert.doesNotMatch(relStatus, /Global ESTOP: CLEAR|until_cleared|holds until you lift it|expires /);
      const relStop = String((await send("/stop")).msg.text);
      assert.ok(relStop.includes(`Global ESTOP is currently ACTIVE (${reason}).`), relStop);
      assert.ok(!relStop.includes(releasedStopId), relStop);
      const relGo = await send("/go");
      assert.equal(relGo.body.stopped, false);
      assertNoGoButton(relGo.msg);

      // 3. KV lag: expired timed stop (expired === true, stale mode/effective_expiry/stop_id).
      staleValue = expiredJson;
      const expEval = await readEstopState(env);
      assert.equal(expEval.stopped, false);
      assert.equal(expEval.expired, true);
      assert.equal(expEval.state?.mode, "timed");
      const expStatus = String((await send("/status")).msg.text);
      assert.ok(expStatus.includes(`Global ESTOP: ACTIVE (${reason})`), expStatus);
      assert.doesNotMatch(expStatus, /Global ESTOP: CLEAR|timed/);
      assert.ok(!expStatus.includes(expiredIso), expStatus);
      const expStop = String((await send("/stop")).msg.text);
      assert.ok(expStop.includes(`Global ESTOP is currently ACTIVE (${reason}).`), expStop);
      assert.ok(!expStop.includes(expiredStopId), expStop);

      // Clear DO recent stop, then verify DO fault (recentStop throws) fails closed on /status and /stop
      // while /go still enforces NO_STOP_SET when KV is clear or released.
      staleValue = undefined;
      assert.ok(
        (await releaseGlobalEstop(env, {
          releasedBy: "josh",
          source: "telegram",
          expectTag: await estopResumeTag(await readEstopState(env)),
        })).ok,
      );
      assert.match(String((await send("/status")).msg.text), /Global ESTOP: CLEAR/);

      faultRecentStop = true;
      for (const [label, snap, staleId] of [
        ["clear", null, ""],
        ["released", releasedJson, releasedStopId],
        ["expired", expiredJson, expiredStopId],
      ] as const) {
        staleValue = snap;
        const st = String((await send("/status")).msg.text);
        assert.ok(st.includes(`Global ESTOP: ACTIVE (${reason})`), `${label}: ${st}`);
        assert.doesNotMatch(st, /Global ESTOP: CLEAR|until_cleared|timed|holds until you lift it/);
        if (label === "expired") assert.ok(!st.includes(expiredIso), st);

        const sp = String((await send("/stop")).msg.text);
        assert.ok(sp.includes(`Global ESTOP is currently ACTIVE (${reason}).`), `${label}: ${sp}`);
        if (staleId) assert.ok(!sp.includes(staleId), `${label}: ${sp}`);

        if (label !== "expired") {
          const go = await send("/go");
          assert.equal(go.body.stopped, false, label);
          assertNoGoButton(go.msg);
        }
      }
      faultRecentStop = false;

      // HUB_STATE completely unavailable: /stop fails closed with reason; /go still rejects with NO_STOP_SET.
      const savedHubState = env.HUB_STATE;
      env.HUB_STATE = undefined as unknown as Env["HUB_STATE"];
      for (const [label, snap, staleId] of [
        ["clear", null, ""],
        ["released", releasedJson, releasedStopId],
      ] as const) {
        staleValue = snap;
        const sp = String((await send("/stop")).msg.text);
        assert.ok(sp.includes(`Global ESTOP is currently ACTIVE (${reason}).`), `${label}: ${sp}`);
        if (staleId) assert.ok(!sp.includes(staleId), `${label}: ${sp}`);

        const go = await send("/go");
        assert.equal(go.body.stopped, false, label);
        assertNoGoButton(go.msg);
      }
      env.HUB_STATE = savedHubState;
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("the hub's own record of the newest stop forgets only the stop that was lifted, and lapses after five minutes", async () => {
    const store = new Map<string, unknown>();
    const storage = { async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); }, async delete(k: string) { return store.delete(k); } };
    const state = Object.assign(Object.create(EdgeHubState.prototype), { ctx: { storage } }) as EdgeHubState;
    const origNow = Date.now;
    try {
      assert.equal(await state.recentStop(), null);
      await state.noteStop("aaaa");
      await state.noteStop("bbbb");
      await state.forgetStop("aaaa");
      assert.equal(await state.recentStop(), "bbbb");
      const at = origNow();
      Date.now = () => at + 4 * 60_000;
      assert.equal(await state.recentStop(), "bbbb");
      Date.now = () => at + 6 * 60_000;
      assert.equal(await state.recentStop(), null);
      await state.forgetStop("bbbb");
      assert.equal(store.size, 0);
    } finally {
      Date.now = origNow;
    }
  });

  it("fails CLOSED on corrupt ESTOP KV, tampered SHA-256 digest, missing OAUTH_KV, and corrupt kill-switch JSON", async () => {
    // 1. Missing OAUTH_KV -> fail-closed STOP
    const { env: noKvEnv } = createFakeEnv({ OAUTH_KV: undefined });
    const noKvEval = await readEstopState(noKvEnv);
    assert.equal(noKvEval.ok, false);
    assert.equal(noKvEval.stopped, true);
    assert.equal(noKvEval.corrupt, true);
    assert.equal(noKvEval.reason, "OAUTH_KV_UNAVAILABLE");

    // 2. Truncated/corrupt JSON in estop:global -> fail-closed STOP
    const oauthKv = createMemoryKV();
    const { env } = createFakeEnv({
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      OAUTH_KV: oauthKv,
    });
    await oauthKv.put(ESTOP_KV_KEY, '{"schema_version":2,"active":tr');
    const corruptEval = await readEstopState(env);
    assert.equal(corruptEval.ok, false);
    assert.equal(corruptEval.stopped, true);
    assert.equal(corruptEval.corrupt, true);

    // 3. Valid JSON with active=false but tampered SHA-256 -> fail-closed STOP
    const setRes = await setGlobalEstop(env, { reason: "Legit stop", setBy: "josh:cli", source: "cli" });
    assert.equal(setRes.ok, true);
    if (setRes.ok) {
      const tampered = { ...setRes.state, active: false }; // digest still matches active=true!
      await oauthKv.put(ESTOP_KV_KEY, JSON.stringify(tampered));
    }
    const tamperedEval = await readEstopState(env);
    assert.equal(tamperedEval.ok, false);
    assert.equal(tamperedEval.stopped, true);
    assert.equal(tamperedEval.corrupt, true);

    // 4. Corrupt JSON in config:remote_pc_bridge_enabled -> fails CLOSED (fixes botCommands.ts:131 open bias)
    await oauthKv.put("config:remote_pc_bridge_enabled", "{corrupt-json");
    const tgTexts: string[] = [];
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body || "{}")) as { text?: string };
        if (body.text) tgTexts.push(body.text);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 102 } }), { status: 200 });
      };
      const statusResp = await handleTelegramWebhook(
        tgReq({ message: { message_id: 10, chat: { id: 7094862245 }, from: { id: 7094862245 }, text: "/status" } }),
        env,
      );
      assert.equal(statusResp.status, 200);
      assert.match(tgTexts[0], /Global ESTOP: CORRUPT \(STOP/);
      assert.match(tgTexts[0], /PC commands are paused, because their setting can't be read/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces 12h Telegram reminder without invalidating digest and until_cleared never auto-releases", async () => {
    const oauthKv = createMemoryKV();
    const { env } = createFakeEnv({
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      OAUTH_KV: oauthKv,
      SS_TELEGRAM_APPROVAL_BOT_TOKEN: { async get() { return "222:APPROVAL_BOT"; } },
    });

    const t0 = Date.parse("2026-12-08T00:00:00.000Z");
    const setRes = await setGlobalEstop(env, {
      reason: "Overnight incident hold",
      setBy: "josh:telegram:7094862245",
      source: "telegram",
      nowMs: t0,
    });
    assert.equal(setRes.ok, true);

    const tgCalls: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (_input, init) => {
        tgCalls.push(JSON.parse(String(init?.body || "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 200 } }), { status: 200 });
      };

      // T0 + 6h: active, no reminder yet
      const r6h = await checkEstopReminderAndExpiry(env, t0 + 6 * 3600 * 1000);
      assert.equal(r6h.action, "active_no_reminder");
      assert.equal(tgCalls.length, 0);

      // T0 + 12h: reminder sent with [Resume (/go)] button, and digest remains valid!
      const r12h = await checkEstopReminderAndExpiry(env, t0 + ESTOP_REMINDER_MS);
      assert.equal(r12h.action, "reminder_sent");
      assert.equal(r12h.notified, true);
      assert.equal(tgCalls.length, 1);
      assert.match(String(tgCalls[0].text), /Global ESTOP Reminder/);
      assert.match(JSON.stringify(tgCalls[0].reply_markup), /bot:estop:go:confirm/);

      // Verify state is STILL valid & active and reminder timestamp is stored separately (estop:global untouched)
      const evAfterReminder = await readEstopState(env, t0 + ESTOP_REMINDER_MS + 60_000);
      assert.equal(evAfterReminder.ok, true);
      assert.equal(evAfterReminder.stopped, true);
      assert.equal(evAfterReminder.corrupt, false);
      const reminded = JSON.parse((await oauthKv.get("estop:last-reminder"))!);
      assert.equal(reminded.at, new Date(t0 + ESTOP_REMINDER_MS).toISOString());

      // T0 + 18h: only 6h since last reminder -> no duplicate
      const r18h = await checkEstopReminderAndExpiry(env, t0 + 18 * 3600 * 1000);
      assert.equal(r18h.action, "active_no_reminder");
      assert.equal(tgCalls.length, 1);

      // T0 + 6d 23h: still active (does NOT lapse early)
      const ev6d23h = await readEstopState(env, t0 + ESTOP_MAX_HOLD_MS - 3600 * 1000);
      assert.equal(ev6d23h.stopped, true);
      assert.equal(ev6d23h.expired, false);

      // T0 + 7d + 1m and far beyond: an owner-set stop with no timer NEVER auto-clears
      for (const later of [ESTOP_MAX_HOLD_MS + 60_000, 30 * 24 * 3600 * 1000, 365 * 24 * 3600 * 1000]) {
        const ev = await readEstopState(env, t0 + later);
        assert.equal(ev.stopped, true);
        assert.equal(ev.expired, false);
        assert.equal(ev.effective_expiry, null);
        const cron = await checkEstopReminderAndExpiry(env, t0 + later);
        assert.notEqual(cron.action, "expired_released");
        assert.notEqual(cron.action, "clear");
      }
      const stillActive = await readEstopState(env, t0 + 400 * 24 * 3600 * 1000);
      assert.equal(stillActive.state?.active, true);
      assert.equal(stillActive.state?.released_by, null);

      // Only the owner's release clears it
      const released = await releaseGlobalEstop(env, {
        releasedBy: "josh",
        source: "telegram",
        expectTag: await estopResumeTag(stillActive),
        nowMs: t0 + 400 * 24 * 3600 * 1000,
      });
      assert.equal(released.ok, true);
      assert.equal((await readEstopState(env, t0 + 401 * 24 * 3600 * 1000)).stopped, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("still expires an explicitly timed stop as the owner asked, and fails closed on a damaged record", async () => {
    const oauthKv = createMemoryKV();
    const { env } = createFakeEnv({
      TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
      OAUTH_KV: oauthKv,
      SS_TELEGRAM_APPROVAL_BOT_TOKEN: { async get() { return "222:APPROVAL_BOT"; } },
    });
    const t0 = Date.parse("2026-12-08T00:00:00.000Z");
    const hour = 3600 * 1000;
    const setRes = await setGlobalEstop(env, { reason: "Timed hold", setBy: "josh:cli", source: "cli", durationMs: 2 * hour, nowMs: t0 });
    assert.equal(setRes.ok, true);
    assert.equal((await readEstopState(env, t0 + hour)).stopped, true);
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      const ev = await readEstopState(env, t0 + 3 * hour);
      assert.equal(ev.stopped, false);
      assert.equal(ev.reason, "timed_expiry_reached");
      const cron = await checkEstopReminderAndExpiry(env, t0 + 3 * hour);
      assert.equal(cron.action, "expired_released");
      assert.equal(cron.detail, "system:timed_expiry");
    } finally {
      globalThis.fetch = origFetch;
    }

    // A damaged record still fails closed (never silently clears)
    await oauthKv.put("estop:global", "{not json");
    const bad = await readEstopState(env, t0 + 1000 * hour);
    assert.equal(bad.stopped, true);
    assert.equal(bad.corrupt, true);
  });

  it("exposes GET /api/estop, POST /api/estop/stop, denies POST /api/estop/go (403), and gates execution routes (423) & queue()", async () => {
    const oauthKv = createMemoryKV();
    const { env } = createFakeEnv({ OAUTH_KV: oauthKv });
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const authHeaders = { authorization: "Bearer test-edge-hub-token", "content-type": "application/json" };

    // Unauthenticated GET /api/estop -> 401
    const unauth = await worker.fetch(new Request("https://edge.joshsimpson.me/api/estop"), env, ctx);
    assert.equal(unauth.status, 401);

    // Authenticated GET /api/estop -> clear
    const clearResp = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/estop", { headers: authHeaders }),
      env,
      ctx,
    );
    assert.equal(clearResp.status, 200);
    const clearJson = (await clearResp.json()) as { ok: boolean; stopped: boolean; corrupt: boolean; server_time: string };
    assert.equal(clearJson.ok, true);
    assert.equal(clearJson.stopped, false);
    assert.equal(clearJson.corrupt, false);
    assert.ok(Date.parse(clearJson.server_time) > 0);

    // POST /api/estop/stop rejects > 7d duration
    const tooLong = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/estop/stop", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ reason: "too long", durationMs: ESTOP_MAX_HOLD_MS + 60_000 }),
      }),
      env,
      ctx,
    );
    assert.equal(tooLong.status, 400);

    // POST /api/estop/stop engages global ESTOP
    const stopResp = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/estop/stop", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ reason: "Automated safety trip" }),
      }),
      env,
      ctx,
    );
    assert.equal(stopResp.status, 200);
    const stopJson = (await stopResp.json()) as { ok: boolean; stopped: boolean; state: { schema_version: number } };
    assert.equal(stopJson.stopped, true);
    assert.equal(stopJson.state.schema_version, 2);

    // POST /api/estop/go and /api/estop/release MUST return 403 agent_release_denied
    for (const releasePath of ["/api/estop/go", "/api/estop/release"]) {
      const denyResp = await worker.fetch(
        new Request(`https://edge.joshsimpson.me${releasePath}`, { method: "POST", headers: authHeaders }),
        env,
        ctx,
      );
      assert.equal(denyResp.status, 403);
      const denyJson = (await denyResp.json()) as { error: string };
      assert.equal(denyJson.error, "agent_release_denied");
    }

    // Gated routes return 423 Locked while ESTOP is active
    for (const [path, body] of [
      ["/api/inbox/enqueue", { title: "Blocked task", body: "Should be 423", target: "inbox" }],
      ["/api/inbox/flush", {}],
      ["/api/pc-cmd/enqueue", { cmd: "run_catchup" }],
      ["/api/pc-cmd/flush", {}],
      ["/api/workflows/run", { kind: "health-audit" }],
    ] as const) {
      const gated = await worker.fetch(
        new Request(`https://edge.joshsimpson.me${path}`, {
          method: "POST",
          headers: { ...authHeaders, "x-edge-client-id": "pc-operator" },
          body: JSON.stringify(body),
        }),
        env,
        ctx,
      );
      assert.equal(gated.status, 423, `Expected 423 on ${path} while ESTOP active`);
    }

    // queue() defers delivery (calls retry(), not ack()) while ESTOP is active
    let acked = 0;
    let retried = 0;
    await worker.queue(
      {
        queue: "josh-edge-intake",
        messages: [
          {
            id: "q-1",
            body: { id: "i-1", source: "api", title: "Task", body: "Run", priority: "normal", target: "paperclip" },
            ack() { acked += 1; },
            retry() { retried += 1; },
          },
        ],
      } as unknown as MessageBatch<import("../src/types.ts").IntakeMessage>,
      env,
      ctx,
    );
    assert.equal(acked, 0);
    assert.equal(retried, 1);

    // After human release, /api/workflows/run succeeds again (202)
    await releaseGlobalEstop(env, {
      releasedBy: "josh:telegram:7094862245",
      source: "telegram",
      expectTag: await estopResumeTag(await readEstopState(env)),
    });
    const afterRelease = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/workflows/run", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ kind: "health-audit" }),
      }),
      env,
      ctx,
    );
    assert.equal(afterRelease.status, 202);
  });

  it("blocks mutating MCP tools (active & corrupt ESTOP) while keeping read-only tools accessible", async () => {
    const oauthKv = createMemoryKV();
    const sharesBucket = createMemoryR2();
    const opsDb = createMemoryD1();
    const { env, items, createdWorkflows } = createFakeEnv({
      OAUTH_KV: oauthKv,
      SHARES_BUCKET: sharesBucket,
      OPS_DB: opsDb,
    });

    const callMcp = async (toolName: string, args: Record<string, unknown>) => {
      const resp = await handleMcp(
        new Request("https://edge.joshsimpson.me/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer test-edge-hub-token",
            "x-edge-client-id": "pc-operator",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 100,
            method: "tools/call",
            params: { name: toolName, arguments: args },
          }),
        }),
        env,
      );
      assert.equal(resp.status, 200);
      return (await resp.json()) as { result: { content: Array<{ text: string }>; isError?: boolean } };
    };

    const mutatingCalls: Array<[string, Record<string, unknown>]> = [
      ["edge_inbox_enqueue", { title: "Task", body: "Details", target: "inbox" }],
      ["edge_workflow_start", { kind: "health-audit" }],
      ["edge_pc_cmd_enqueue", { cmd: "run_catchup", deliverNow: false }],
      ["edge_share_create", { filename: "notes.txt", content: "non-clinical note" }],
    ];

    // 1. Active ESTOP -> all mutating tools return isError=true with estop_blocked (estop_active)
    const setRes = await setGlobalEstop(env, { reason: "MCP gate test", setBy: "josh:cli", source: "cli" });
    assert.equal(setRes.ok, true);

    for (const [toolName, args] of mutatingCalls) {
      const res = await callMcp(toolName, args);
      assert.equal(res.result.isError, true, `Expected isError=true on ${toolName} under active ESTOP`);
      assert.match(res.result.content[0].text, /estop_blocked \(estop_active\)/);
    }
    assert.equal(items.size, 0);
    assert.equal(createdWorkflows.length, 0);

    // Read-only MCP tools remain readable while ESTOP is active
    const statusRes = await callMcp("edge_status", {});
    assert.notEqual(statusRes.result.isError, true);
    const listRes = await callMcp("edge_inbox_list", {});
    assert.notEqual(listRes.result.isError, true);

    // 2. Corrupt ESTOP -> all mutating tools fail-closed with estop_blocked (estop_corrupt_stop)
    await oauthKv.put(ESTOP_KV_KEY, "{corrupt-estop-json");
    for (const [toolName, args] of mutatingCalls) {
      const res = await callMcp(toolName, args);
      assert.equal(res.result.isError, true, `Expected isError=true on ${toolName} under corrupt ESTOP`);
      assert.match(res.result.content[0].text, /estop_blocked \(estop_corrupt_stop\)/);
    }

    // Corrupt ESTOP also returns 423 on POST /api/inbox/enqueue and POST /api/inbox/flush
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const authHeaders = { authorization: "Bearer test-edge-hub-token", "content-type": "application/json" };
    for (const [path, body] of [
      ["/api/inbox/enqueue", { title: "Blocked", body: "Corrupt estop" }],
      ["/api/inbox/flush", {}],
    ] as const) {
      const resp = await worker.fetch(
        new Request(`https://edge.joshsimpson.me${path}`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify(body),
        }),
        env,
        ctx,
      );
      assert.equal(resp.status, 423, `Expected 423 on ${path} under corrupt ESTOP`);
      const json = (await resp.json()) as { error: string };
      assert.equal(json.error, "estop_corrupt_stop");
    }
  });

  it("skips Paperclip and PC-mail queue flushes in runMonitorCycle when ESTOP is active or corrupt", async () => {
    const oauthKv = createMemoryKV();
    const { env, items } = createFakeEnv({ OAUTH_KV: oauthKv });

    items.set("pcp-1", {
      id: "pcp-1",
      created_at: new Date().toISOString(),
      source: "api",
      title: "Queued Paperclip item",
      body: "Should not flush under ESTOP",
      priority: "normal",
      target: "paperclip",
      status: "queued",
      attempts: 0,
      last_error: null,
      delivered_at: null,
      remote_id: null,
    });
    items.set("cmd-1", {
      id: "cmd-1",
      created_at: new Date().toISOString(),
      source: "api",
      title: "pc-cmd: run_catchup",
      body: JSON.stringify({ cmd: "run_catchup" }),
      priority: "high",
      target: "pc-mail-cmd",
      status: "queued",
      attempts: 0,
      last_error: null,
      delivered_at: null,
      remote_id: null,
    });

    const flushFetchCalls: string[] = [];
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input) => {
        const u = String(input);
        if (u.includes("/issues") || u.includes("/api/pc-cmd")) {
          flushFetchCalls.push(u);
          return new Response(JSON.stringify({ ok: true, id: "should-not-happen" }), { status: 200 });
        }
        if (u.includes("/api/health")) {
          return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
        }
        if (u.includes("/health/deep")) {
          return new Response(JSON.stringify({ ok: true, com_ok: true, result: { tools: [{ name: "stub" }] } }), { status: 200 });
        }
        if (u.includes("/health")) {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response("ok", { status: 200 });
      };

      // 1. Active ESTOP -> skips both flushes even though paperclip-hub and mail-mcp are healthy
      await setGlobalEstop(env, { reason: "Pause monitor flushes", setBy: "josh:cli", source: "cli" });
      const activeCycle = await runMonitorCycle(env, { flushInboxIfHealthy: true, notifyOnTransition: false });
      assert.equal(activeCycle.inboxFlush, null);
      assert.equal(activeCycle.pcCmdFlush, null);
      assert.equal(activeCycle.inboxDrain, null);
      assert.equal(flushFetchCalls.length, 0);
      assert.equal(items.get("pcp-1")?.status, "queued");
      assert.equal(items.get("cmd-1")?.status, "queued");

      // 2. Corrupt ESTOP -> also skips both flushes (fail-closed)
      await oauthKv.put(ESTOP_KV_KEY, "{bad-json");
      const corruptCycle = await runMonitorCycle(env, { flushInboxIfHealthy: true, notifyOnTransition: false });
      assert.equal(corruptCycle.inboxFlush, null);
      assert.equal(corruptCycle.pcCmdFlush, null);
      assert.equal(corruptCycle.inboxDrain, null);
      assert.equal(flushFetchCalls.length, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("Phase A4: S1a-calibrated store_send patient filter & MCP result filter", () => {
  it("passes non-patient WA Health SOPs, Mental Health Act 2014 discussions, and bare UMRN code references while keeping health.wa.gov.au URL host block", () => {
    const mustPass = [
      "WA Health Clinical Handover SOP (contact guidelines@health.wa.gov.au) under Mental Health Act 2014.",
      "Update WA Health clozapine monitoring SOP summary for Mental Health Act 2014 Form 1A workflow.",
      "Refactor patient-filter.mjs so the UMRN regex slot reads from sensitive-patterns.json.",
      "Submit WA Health Q4 leave request before Friday 17:00 AWST.",
      "From: Dr Sarah Example <sarah.example@health.wa.gov.au>\nSubject: Roster swap for Friday shift.",
      "Fix Ward Flow bed-board badge spacing on mobile breakpoint (synthetic demo fixtures only).",
    ];
    for (const sample of mustPass) {
      const res = strictStoreSendPatientData(sample);
      assert.equal(res.blocked, false, `Expected PASS for: ${sample} (got ${res.reasons.join(",")})`);
      assert.equal(res.s1aCalibrated, true);
    }

    // assertSafePublicUrl MUST still block health.wa.gov.au hosts
    assert.throws(() => assertSafePublicUrl("https://health.wa.gov.au/guidelines"), /Blocked destination host/);
    assert.throws(() => assertSafePublicUrl("https://ww2.health.wa.gov.au/Articles/A_E"), /Blocked destination host/);
  });

  it("does not read a UUID's first group (letter + 7 digits) as a UMRN, but still blocks a real one", () => {
    const uuidText = "Patient: Jane Citizen task d5872133-18e1-40d4-8f1f-0cc9a6d479d2 needs closing";
    const res = strictStoreSendPatientData(uuidText);
    assert.equal(res.reasons.includes("read_umrn_and_name"), false, `got [${res.reasons.join(", ")}]`);
    const real = strictStoreSendPatientData("Patient: Jane Citizen | UMRN: A1234567, task d5872133-18e1-40d4-8f1f-0cc9a6d479d2");
    assert.equal(real.blocked, true);
    assert.ok(real.reasons.includes("read_umrn_and_name"));
    const bare = strictStoreSendPatientData("Patient: Jane Citizen | ref d5872133 for review");
    assert.equal(bare.blocked, true);
  });

  it("blocks an unlabelled name next to a UMRN (owner rule 10 Dec 2026), but not a bare UMRN", () => {
    for (const t of [
      "Jane Citizen A1234567 referral for involuntary bed.",
      "Voluntary referral Jane Citizen-Smith E1234567",
      "Re: Referral for Jane Citizen J1234567",
      "Re: jane citizen A1234567",
      "Jane Citizen mrn 1234567",
      "Jane Citizen umrn: 1234567",
      "Jane_Citizen A1234567",
      "Jane\u200bCitizen A1234567",
    ]) {
      const res = strictStoreSendPatientData(t);
      assert.ok(res.reasons.includes("read_umrn_and_name"), `${t}: got [${res.reasons.join(", ")}]`);
    }
    for (const t of ["Voluntary Referral - C1234567", "Weekend Shift A1234567", "RPH MH Bed Flow Report 13.12.26 AM", "Claude Code pushed e1234567 to main"]) {
      assert.equal(strictStoreSendPatientData(t).blocked, false, t);
    }
    const uuid = strictStoreSendPatientData("Jane Citizen task d5872133-18e1-40d4-8f1f-0cc9a6d479d2 needs closing");
    assert.equal(uuid.reasons.includes("read_umrn_and_name"), false, `got [${uuid.reasons.join(", ")}]`);
  });

  it("exempts only an A-F (hex) first letter; G-Z plus 7 digits blocks even with a UUID-shaped tail", () => {
    for (const lead of ["a1234567", "F7654321", "d5872133"]) {
      const res = strictStoreSendPatientData(`Patient: Jane Citizen task ${lead}-18ea-b0da-bf1e-ecc9a6d479d2 needs closing`);
      assert.equal(res.reasons.includes("read_umrn_and_name"), false, `${lead}: got [${res.reasons.join(", ")}]`);
    }
    for (const lead of ["Z1234567", "g1234567"]) {
      const res = strictStoreSendPatientData(`Patient: Jane Citizen task ${lead}-18ea-b0da-bf1e-ecc9a6d479d2 needs closing`);
      assert.equal(res.blocked, true, lead);
      assert.ok(res.reasons.includes("read_umrn_and_name"), `${lead}: got [${res.reasons.join(", ")}]`);
    }
  });

  it("blocks a lower-case name after a patient/name label near a bare UMRN (ai-rules lowercase_name_plus_umrn)", () => {
    // All names and numbers are made up.
    const mustBlock = [
      "Patient: john smith A1234567",
      "A1234567 Patient: jane doe",
      "patient name: jane doe | ref b7654321",
      "Surname: doe given jane, Z7654321 for review",
      "Pt: jane doe\nWard 4B\nG1234567",
    ];
    for (const text of mustBlock) {
      const res = strictStoreSendPatientData(text);
      assert.equal(res.blocked, true, text);
      assert.ok(res.reasons.includes("lowercase_name_plus_umrn"), `${text}: got [${res.reasons.join(", ")}]`);
    }

    // Split across fields: the projected key label "name" is enough.
    const split = strictObjectStoreSendPatientData({ patient: { name: "jane doe" }, ref: { id: "A1234567" } });
    assert.equal(split.blocked, true);
    assert.ok(split.reasons.includes("lowercase_name_plus_umrn"));

    // A labelled lower-case name with no number, or a number with no name, still passes.
    const mustPass = [
      "Patient: jane doe needs a follow-up call",
      "Patient: see below for the fix",
      "Review task A1234567 today",
      "Patient: jane doe task d5872133-18e1-40d4-8f1f-0cc9a6d479d2",
      "Patient: jane doe task a1234567-18ea-b0da-bf1e-ecc9a6d479d2",
    ];
    for (const text of mustPass) {
      const res = strictStoreSendPatientData(text);
      assert.equal(res.blocked, false, `${text}: got [${res.reasons.join(", ")}]`);
    }
  });

  it("still reads a UMRN glued straight onto a UUID (no separator) as a UMRN", () => {
    // 9f3e2a10 is not UMRN-shaped, so only the glued number can trip the rule. All values are made up.
    const uuid = "9f3e2a10-18e1-40d4-8f1f-0cc9a6d479d2";
    const named: Array<[string, string]> = [
      [`Patient: Jane Citizen task A1234567${uuid}`, "read_umrn_and_name"],
      [`Patient: Jane Citizen task ${uuid}B7654321`, "read_umrn_and_name"],
      [`Patient: Jane Citizen task ${uuid}a1234567`, "read_umrn_and_name"],
      [`Patient: Jane Citizen task z1234567${uuid}`, "read_umrn_and_name"],
      [`Patient: Jane Citizen task d5872133-18e1-40d4-8f1f-0cc9a6d479d2B7654321`, "read_umrn_and_name"],
      [`Patient: john smith ${uuid}Z1234567`, "lowercase_name_plus_umrn"],
      [`UMRN: A1234567${uuid}`, "labelled_umrn_mrn"],
      [`UMRN 1234567${uuid}`, "labelled_umrn_mrn"],
    ];
    for (const [text, reason] of named) {
      assertFlagged(strictStoreSendPatientData(text), reason, text);
    }

    // Split across fields: name in one, glued id in another.
    const split = strictObjectStoreSendPatientData({ title: "Patient: Jane Citizen", task: `${uuid}B7654321` });
    assert.equal(split.blocked, true);
  });

  it("does not bring back the UUID false alarm: complete UUIDs, GitHub IDs and ordinary words pass", () => {
    const mustPass = [
      // A complete hex UUID whose first group is A-F + 7 digits, alone and next to a name.
      "a1234567-18ea-b0da-bf1e-ecc9a6d479d2",
      "F7654321-18EA-B0DA-BF1E-ECC9A6D479D2",
      "Patient: Jane Citizen task a1234567-18ea-b0da-bf1e-ecc9a6d479d2 needs closing",
      "Patient: jane doe task d5872133-18e1-40d4-8f1f-0cc9a6d479d2 needs closing",
      "Patient: Jane Citizen tasks d5872133-18e1-40d4-8f1f-0cc9a6d479d2, 9f3e2a10-18e1-40d4-8f1f-0cc9a6d479d2",
      "Patient: Jane Citizen paperclip_task_d5872133-18e1-40d4-8f1f-0cc9a6d479d2",
      // A bare glued UMRN with no name nearby passes, like any bare UMRN.
      "A12345679f3e2a10-18e1-40d4-8f1f-0cc9a6d479d2",
      "9f3e2a10-18e1-40d4-8f1f-0cc9a6d479d2B7654321",
      // GitHub run, job and check-run IDs and commit SHAs.
      "Patient: Jane Citizen https://github.com/o/r/actions/runs/48924146661/job/150470384016",
      "Patient: jane doe https://github.com/o/r/commit/c5b98f3a1b2c3d4e5f60718293a4b5c6d7e8f901/checks/48924146661",
      "Patient: jane doe run 48924146661 job 150470384016 sha c5b98f3",
      // Ordinary words and codes.
      "Patient: jane doe asked about the COVID19 booster and form B12",
      "Patient: jane doe prefers the ward 4B handover at 0730",
    ];
    for (const text of mustPass) {
      const res = strictStoreSendPatientData(text);
      assert.equal(res.blocked, false, `${text}: got [${res.reasons.join(", ")}]`);
    }
  });

  it("reads an MRN/UMRN/URN label glued straight after a complete UUID as a labelled number", () => {
    // All values are made up. 9f3e2a10 is not UMRN-shaped, so only the glued label can trip the rule.
    const uuid = "9f3e2a10-18e1-40d4-8f1f-0cc9a6d479d2";
    const hexEnd = "9f3e2a10-18e1-40d4-8f1f-0cc9a6d4abcd";
    const mustBlock = [
      `${uuid}MRN 1234567`,
      `${uuid}UMRN: 1234567`,
      `${uuid}URN #1234567`,
      `${hexEnd}MRN 1234567`,
      `${hexEnd}mrn no. 1234567`,
      `task ${uuid}MRN1234567 done`,
    ];
    for (const text of mustBlock) {
      assertFlagged(strictStoreSendPatientData(text), "labelled_umrn_mrn", text);
    }

    // A label glued onto something that is not a complete UUID, or a UUID alone, still passes.
    const mustPass = [
      "a1234567-18ea-b0da-bf1e-ecc9a6d479d2",
      `${uuid}`,
      "18e1-40d4-8f1f-0cc9a6d479d2MRN 1234567",
      "XMRN 1234567",
    ];
    for (const text of mustPass) {
      const res = strictStoreSendPatientData(text);
      assert.equal(res.blocked, false, `${text}: got [${res.reasons.join(", ")}]`);
    }
  });

  it("keeps every labelled form matching after the whitespace rewrite", () => {
    // All values are made up.
    const mustBlock: Array<[string, string]> = [
      ["MRN 1234567", "labelled_umrn_mrn"],
      ["MRN1234567", "labelled_umrn_mrn"],
      ["UMRN: A1234567", "labelled_umrn_mrn"],
      ["UMRN no. 1234567", "labelled_umrn_mrn"],
      ["URN number : 12345", "labelled_umrn_mrn"],
      ["MRN # 1234567", "labelled_umrn_mrn"],
      ["MRN #: 1234567", "labelled_umrn_mrn"],
      ["MRN no.-1234567", "labelled_umrn_mrn"],
      [`MRN${" ".repeat(40)}1234567`, "labelled_umrn_mrn"],
      [`MRN no.${" ".repeat(20)}:${" ".repeat(20)}1234567`, "labelled_umrn_mrn"],
      ["IHI no. : 800360 1234 5678 90", "ihi_number"],
      ["IHI 8003601234567890", "ihi_number"],
      ["NDIS participant number: 431234567", "ndis_id"],
      ["NDIS 431234567", "ndis_id"],
      ["DVA file no: QX123456", "dva_id"],
      ["DVA NX123456", "dva_id"],
      ["MHA id: AB12-3456", "mha_patient_id"],
      ["MHA order ref - 12345678", "mha_patient_id"],
      ["Medicare no. : 2123 45670 1", "medicare_number"],
      ["Name: Jane Citizen DOB : 01/02/1980", "name_plus_dob"],
      ["Name: Jane Citizen DOB01/02/1980", "name_plus_dob"],
    ];
    for (const [text, reason] of mustBlock) {
      assertFlagged(strictStoreSendPatientData(text), reason, text);
    }
  });

  it("stays fast on long whitespace runs and large mixed input (no catastrophic backtracking)", () => {
    const LIMIT_MS = 1000;
    const timed = (label: string, text: string) => {
      const start = performance.now();
      strictStoreSendPatientData(text);
      const ms = performance.now() - start;
      assert.ok(ms < LIMIT_MS, `${label}: took ${ms.toFixed(0)} ms`);
    };

    // Each label followed only by whitespace used to take seconds (cubic or quadratic in the run length).
    const spaces = " ".repeat(50_000);
    for (const label of [
      "MRN",
      "UMRN no.",
      "URN #",
      "IHI",
      "NDIS participant",
      "DVA no",
      "MHA id",
      "medicare no",
      "Name: Jane Citizen DOB",
    ]) {
      timed(`${label} + 50,000 spaces`, `${label}${spaces}`);
      timed(`${label} + 50,000 mixed whitespace`, `${label}${" \t\n".repeat(16_667)}`);
    }

    // 1 MB of pseudo-random digits, hex, hyphens and spaces (fixed seed, so the input is the same every run).
    const alphabet = "0123456789abcdefABCDEF- ";
    let seed = 12345;
    const chars: string[] = [];
    for (let i = 0; i < 1_000_000; i++) {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      chars.push(alphabet[(seed >>> 16) % alphabet.length]);
    }
    timed("1 MB mixed digits/hex/hyphens/spaces", chars.join(""));
    timed("1 MB of repeated MRN labels and spaces", `MRN ${"1234-abcd ".repeat(3)}  `.repeat(30_000));
  });

  it("blocks all synthetic S1a PHI identifiers and co-occurrence rules in strings and split objects", () => {
    const mustBlock: Array<[string, string]> = [
      ["Patient: Jane Citizen | UMRN: A1234567 — please review triage form.", "read_umrn_and_name"],
      ["Patient: Jane Citizen | ref a1234567 — please review triage form.", "read_umrn_and_name"],
      ["CITIZEN, Jane (A7654321) scheduled for Thursday review.", "read_umrn_and_name"],
      ["Re: John Sample\nWard 4B handover note.\nUMRN A9876543", "read_umrn_and_name"],
      ["Follow up UMRN: A1234567 on Monday.", "labelled_umrn_mrn"],
      ["Hospital MRN #904512 needs discharge coding.", "labelled_umrn_mrn"],
      ["Clinic UMRN: 54321 follow-up required.", "labelled_umrn_mrn"],
      ["Clinic MRN #A1234567890 follow-up required.", "labelled_umrn_mrn"],
      ["Clinic URN 9876543210 follow-up required.", "labelled_umrn_mrn"],
      ["Medicare number: 2950 12345 1 (ref 2)", "medicare_number"],
      ["IHI: 800360 1234 5678 90", "ihi_number"],
      ["NDIS participant number: 430123456", "ndis_id"],
      ["DVA file number: WX123456A", "dva_id"],
      ["MHA order ref: MHA-2026-00991", "mha_patient_id"],
      ["Patient: Jane Citizen, DOB: 14/03/1988", "name_plus_dob"],
      ["Re: John Sample — admitted involuntary under MHA, commenced clozapine titration.", "name_plus_clinical_detail"],
    ];

    for (const [sample, expectedReason] of mustBlock) {
      assertFlagged(strictStoreSendPatientData(sample), expectedReason, sample);
    }

    // Split object fields (sibling projection catches WebPAS UMRN + patient name across fields, including lowercase)
    const splitObjRes = strictObjectStoreSendPatientData({
      subject: "Re: Alex Example",
      body: "Ref B2345678",
    });
    assert.equal(splitObjRes.blocked, true);
    assert.ok(splitObjRes.reasons.includes("read_umrn_and_name"));

    const splitLowerRes = strictObjectStoreSendPatientData({
      subject: "Re: Alex Example",
      body: "Ref b2345678",
    });
    assert.equal(splitLowerRes.blocked, true);
    assert.ok(splitLowerRes.reasons.includes("read_umrn_and_name"));

    // Codex P1 #2: single-field object clinical labels and nested split fields
    const singleFieldUmrn = strictObjectStoreSendPatientData({ umrn: "A1234567" });
    assert.equal(singleFieldUmrn.blocked, false, "a lone record number in one field is not a patient (Josh, 30 Dec 2026)");

    const nestedSingleFieldUmrn = strictObjectStoreSendPatientData({ content: { umrn: "A1234567" } });
    assert.equal(nestedSingleFieldUmrn.blocked, false, "a lone record number in one field is not a patient (Josh, 30 Dec 2026)");

    const nestedSplitNameDob = strictObjectStoreSendPatientData({
      patient: { name: "Jane Citizen" },
      meta: { dob: "01/02/1980" },
    });
    assert.equal(nestedSplitNameDob.blocked, true);
    assert.ok(nestedSplitNameDob.reasons.includes("name_plus_dob"));

    const nestedSplitNameUmrn = strictObjectStoreSendPatientData({
      patient: { name: "Jane Citizen" },
      ref: { umrn: "A1234567" },
    });
    assert.equal(nestedSplitNameUmrn.blocked, true);
    assert.ok(nestedSplitNameUmrn.reasons.includes("read_umrn_and_name"));

    const allowedSingleFieldSop = strictObjectStoreSendPatientData({ title: "WA Health Handover SOP" });
    assert.equal(allowedSingleFieldSop.blocked, false);
    assert.deepEqual(allowedSingleFieldSop.reasons, []);
  });

  it("does not mistake GitHub run and job IDs for Medicare numbers, but still blocks real ones nearby", () => {
    const githubNotices = [
      "[github] check_run.failure | Medicare filter tests | https://github.com/BigSimmo/ai-rules/actions/runs/48924146661/job/150470384016",
      "medicare canary | https://github.com/BigSimmo/ai-rules/runs/48924146661",
      "Medicare guard | https://github.com/BigSimmo/ai-rules/commit/c5b98f3/checks/48924146661",
      "medicare retry | https://github.com/o/r/actions/runs/48924146661/attempts/2?pr=12#summary",
    ].join("\n");
    const allowed = strictStoreSendPatientData(githubNotices);
    assert.equal(allowed.blocked, false, JSON.stringify(allowed.reasons));

    const allowedObject = strictObjectStoreSendPatientData([
      { title: "[github] check_run.failure", body: "Medicare filter | https://github.com/o/r/actions/runs/48924146661" },
      { title: "[github] workflow_run.success", body: "https://github.com/o/r/actions/runs/48924173407" },
    ]);
    assert.equal(allowedObject.blocked, false, JSON.stringify(allowedObject.reasons));

    // A real Medicare number alongside a GitHub link is still blocked.
    const mixed = strictStoreSendPatientData(
      "https://github.com/o/r/actions/runs/48924146661 Medicare number: 2950 12345 1",
    );
    assertFlagged(mixed, "medicare_number", "GitHub link beside a Medicare number");

    // A Medicare-shaped number in a non-GitHub URL is still blocked.
    const otherUrl = strictStoreSendPatientData("medicare https://example.com/runs/29501234561");
    assertFlagged(otherUrl, "medicare_number", "Medicare-shaped number in a non-GitHub URL");

    // Only the run/job/check-run ID digits are exempt. A Medicare-shaped number anywhere else in a
    // GitHub run link (owner, repo, query string, fragment) is still blocked. All numbers are fake.
    const stillBlocked = [
      "medicare https://github.com/29501234561/r/actions/runs/48924146661",
      "medicare https://github.com/o/29501234561/actions/runs/48924146661",
      "medicare https://github.com/o/r-2950123456/actions/runs/48924146661",
      "medicare https://github.com/o/r/actions/runs/48924146661?ref=29501234561",
      "medicare https://github.com/o/r/actions/runs/48924146661/job/150470384016#2950-12345-1",
      "medicare https://github.com/o/r/actions/runs/48924146661 2950 12345 1",
      // 10-digit IDs are never exempt: a bare 10-digit Medicare-shaped number still blocks.
      "medicare https://github.com/o/r/actions/runs/2950123456",
      "medicare https://github.com/o/r/commit/c5b98f3/checks/2950123456",
      // An 11-digit ID that passes the Medicare check digit is not exempt either.
      "medicare https://github.com/o/r/actions/runs/29501234811",
      "medicare https://github.com/o/r/runs/48924146661/job/29501234811",
      // Digits glued to the ID are not an ID.
      "medicare https://github.com/o/r/actions/runs/29501234561-2",
    ];
    for (const text of stillBlocked) {
      const result = strictStoreSendPatientData(text);
      assertFlagged(result, "medicare_number", text);
    }

    // Edge Hub's own workflow item IDs carry the same GitHub run ID. One inbox item that says
    // "Medicare" must not make another item's ID look like a Medicare number (12 Dec 2026 bug:
    // edge_inbox_list returned blocked/medicare_number for a plain list of GitHub notices).
    const inboxList = strictObjectStoreSendPatientData([
      { id: "wh_github_workflow_1424276467_48919952555_1_completed_failure", title: "[github] workflow_run.failure" },
      { id: "wh_github_del_x", title: "[github] pull_request.opened", body: "Medicare filter: fix" },
    ]);
    assert.equal(inboxList.blocked, false, JSON.stringify(inboxList.reasons));
    const inboxText = strictStoreSendPatientData(
      "medicare | wh_github_workflow_1424276467_48919952555_1_completed_failure | wh github workflow 1424276467 48919952555 1 completed failure",
    );
    assert.equal(inboxText.blocked, false, JSON.stringify(inboxText.reasons));
    // Same limits as run links: a check-digit-valid 11-digit ID, a 10-digit Medicare-shaped repo ID,
    // or a Medicare number outside the ID slots still blocks. All numbers are fake.
    for (const text of [
      "medicare wh_github_workflow_1424276467_29501234811_1_completed_failure",
      "medicare wh_github_workflow_2950123456_48919952555_1_completed_failure",
      "medicare wh_github_workflow_1424276467_48919952555_29501234561_completed_failure",
      "medicare wh_github_workflow_1424276467_48919952555_1_completed_failure 2950 12345 1",
      "medicare wh_github_workflow_1424276467_29501234561",
    ]) {
      const result = strictStoreSendPatientData(text);
      assertFlagged(result, "medicare_number", text);
    }

    // A real-looking run link with a long (11+ digit, non-Medicare) ID passes.
    const longId = strictStoreSendPatientData(
      "Medicare canary | https://github.com/BigSimmo/ai-rules/actions/runs/48924146661/job/150470384016",
    );
    assert.equal(longId.blocked, false, JSON.stringify(longId.reasons));
  });

  it("hides patient numbers in MCP tool results while passing WA Health SOP results through", async () => {
    const { env, items } = createFakeEnv();

    // 1. Non-patient WA Health SOP item in inbox passes through MCP edge_inbox_list untouched
    items.set("sop-1", {
      id: "sop-1",
      created_at: new Date().toISOString(),
      source: "api",
      title: "WA Health Clozapine SOP",
      body: "Mental Health Act 2014 Form 1A workflow guidance for registrars.",
      priority: "normal",
      target: "inbox",
      status: "queued",
      attempts: 0,
      last_error: null,
      delivered_at: null,
      remote_id: null,
    });

    const passResp = await handleMcp(
      new Request("https://edge.joshsimpson.me/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-edge-hub-token",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 41,
          method: "tools/call",
          params: { name: "edge_inbox_list", arguments: { status: "queued" } },
        }),
      }),
      env,
    );
    const passJson = (await passResp.json()) as { result: { content: Array<{ text: string }> } };
    assert.match(passJson.result.content[0].text, /WA Health Clozapine SOP/);
    assert.doesNotMatch(passJson.result.content[0].text, /blocked_patient_store_send_filter/);

    // 2. A labelled patient number already sitting in the inbox is hidden in the MCP result; the rest goes through
    items.set("phi-1", {
      id: "phi-1",
      created_at: new Date().toISOString(),
      source: "api",
      title: "Re: Alex Example",
      body: "UMRN B2345678",
      priority: "normal",
      target: "inbox",
      status: "queued",
      attempts: 0,
      last_error: null,
      delivered_at: null,
      remote_id: null,
    });

    const maskedResp = await handleMcp(
      new Request("https://edge.joshsimpson.me/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer test-edge-hub-token",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          method: "tools/call",
          params: { name: "edge_inbox_list", arguments: { status: "queued" } },
        }),
      }),
      env,
    );
    const maskedJson = (await maskedResp.json()) as { result: { content: Array<{ text: string }> } };
    const maskedText = maskedJson.result.content[0].text;
    assert.doesNotMatch(maskedText, /blocked_patient_store_send_filter/);
    assert.match(maskedText, /Alex Example/);
    assert.match(maskedText, /\[patient number hidden\]/);
    assert.doesNotMatch(maskedText, /B2345678/);
  });
});

describe("Lane C hardening: D1 pruning, inbox TTL, /webhooks/cloudflare, openclaw marker, R2-only backups", () => {
  it("prunes monitor_history >30d and webhook_audit filtered_noise >7d while preserving recent/accepted rows", async () => {
    const db = createMemoryD1();
    const { env } = createFakeEnv({ OPS_DB: db });
    await ensureOpsSchema(env);

    const nowMs = Date.parse("2026-12-09T01:00:00.000Z");
    const oldMon = new Date(nowMs - 35 * 24 * 3600 * 1000).toISOString();
    const freshMon = new Date(nowMs - 2 * 24 * 3600 * 1000).toISOString();
    const oldNoise = new Date(nowMs - 10 * 24 * 3600 * 1000).toISOString();
    const freshNoise = new Date(nowMs - 2 * 24 * 3600 * 1000).toISOString();

    await db.prepare("INSERT INTO monitor_history (checked_at, target, url, ok, code, latency_ms) VALUES (?, 't', 'https://a', 1, 200, 10)").bind(oldMon).run();
    await db.prepare("INSERT INTO monitor_history (checked_at, target, url, ok, code, latency_ms) VALUES (?, 't', 'https://a', 1, 200, 10)").bind(freshMon).run();
    await db.prepare("INSERT INTO webhook_audit (id, received_at, source, event_type, accepted, reason) VALUES ('n1', ?, 'github', 'check_run.created', 0, 'filtered_noise')").bind(oldNoise).run();
    await db.prepare("INSERT INTO webhook_audit (id, received_at, source, event_type, accepted, reason) VALUES ('n2', ?, 'github', 'check_run.created', 0, 'filtered_noise')").bind(freshNoise).run();
    await db.prepare("INSERT INTO webhook_audit (id, received_at, source, event_type, accepted, reason) VALUES ('a1', ?, 'github', 'pull_request.opened', 1, 'queued')").bind(oldNoise).run();

    const pruned = await pruneOpsDb(env, { monitorRetentionDays: 30, noiseRetentionDays: 7, nowMs });
    assert.equal(pruned.ok, true);
    assert.equal(pruned.monitorDeleted, 1);
    assert.equal(pruned.noiseDeleted, 1);

    const remainingMon = await runReadOnlyOpsQuery(env, "SELECT COUNT(*) AS c FROM monitor_history");
    const remainingAud = await runReadOnlyOpsQuery(env, "SELECT id FROM webhook_audit ORDER BY id");
    assert.equal(Number(remainingMon.rows[0].c), 1);
    assert.deepEqual(remainingAud.rows.map((r) => r.id), ["a1", "n2"]);
  });

  it("handles POST /webhooks/cloudflare fail-closed auth, verification test POST, and alert forwarding to Telegram", async () => {
    const db = createMemoryD1();
    const { env, webhooks } = createFakeEnv({
      OPS_DB: db,
      CF_WEBHOOK_AUTH_SECRET: "cf-alert-secret-123",
    });

    const unauth = await worker.fetch(
      new Request("https://edge.joshsimpson.me/webhooks/cloudflare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Hello World! This is a test message" }),
      }),
      env,
      {} as ExecutionContext,
    );
    assert.equal(unauth.status, 401);

    const tgCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async (input, init) => {
        tgCalls.push({ url: String(input), body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown> });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 99 } }), { status: 200 });
      };

      const verifyResp = await handleCloudflareWebhook(
        new Request("https://edge.joshsimpson.me/webhooks/cloudflare", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-webhook-auth": "cf-alert-secret-123" },
          body: JSON.stringify({ text: "Hello World! This is a test message sent from Cloudflare." }),
        }),
        env,
      );
      assert.equal(verifyResp.status, 200);
      const verifyJson = (await verifyResp.json()) as { ok: boolean; verification: boolean };
      assert.equal(verifyJson.ok, true);
      assert.equal(verifyJson.verification, true);
      assert.equal(tgCalls.length, 0);

      // Missing dedicated secret must fail closed (500) rather than falling back to shared WEBHOOK_SECRET.
      const { env: missingSecretEnv } = createFakeEnv({ OPS_DB: db, CF_WEBHOOK_AUTH_SECRET: undefined, EDGE_WEBHOOK_SECRET: undefined });
      const missingResp = await handleWebhook(
        new Request("https://edge.joshsimpson.me/webhooks/cloudflare", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-webhook-auth": "test-webhook-secret" },
          body: JSON.stringify({ name: "Tunnel Disconnected", text: "Tunnel pc-tunnel went unhealthy", alert_type: "tunnel_health_event" }),
        }),
        missingSecretEnv,
        "cloudflare",
      );
      assert.equal(missingResp.status, 500);
      assert.equal(tgCalls.length, 0);

      // Alert authenticated with dedicated EDGE_WEBHOOK_SECRET succeeds.
      const { env: edgeSecretEnv } = createFakeEnv({ OPS_DB: db, CF_WEBHOOK_AUTH_SECRET: undefined, EDGE_WEBHOOK_SECRET: "edge-cf-secret-123" });
      const alertResp = await handleWebhook(
        new Request("https://edge.joshsimpson.me/webhooks/cloudflare", {
          method: "POST",
          headers: { "content-type": "application/json", "cf-webhook-auth": "edge-cf-secret-123" },
          body: JSON.stringify({
            name: "Tunnel Disconnected",
            text: "Tunnel pc-tunnel went unhealthy",
            alert_type: "tunnel_health_event",
            ts: 1796800000,
            data: { tunnel_name: "pc-tunnel" },
          }),
        }),
        edgeSecretEnv,
        "cloudflare",
      );
      assert.equal(alertResp.status, 200);
      const alertJson = (await alertResp.json()) as { ok: boolean; verification: boolean; alertSent: boolean };
      assert.equal(alertJson.ok, true);
      assert.equal(alertJson.verification, false);
      assert.equal(alertJson.alertSent, true);
      assert.equal(tgCalls.length, 1);
      assert.match(String(tgCalls[0].body.text), /\[CLOUDFLARE\] Tunnel Disconnected/);
      assert.ok(webhooks.length >= 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("hides the patient number in an alert name sent to Telegram and returns 502 when Telegram forwarding fails", async () => {
    const mk = (name: string) =>
      new Request("https://edge.joshsimpson.me/webhooks/cloudflare", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-webhook-auth": "cf-alert-secret-123" },
        body: JSON.stringify({ name, text: "Tunnel went unhealthy", alert_type: "tunnel_health_event" }),
      });
    const origFetch = globalThis.fetch;
    try {
      const calls: string[] = [];
      globalThis.fetch = async (_i, init) => {
        calls.push(String(JSON.parse(String(init?.body || "{}")).text));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
      };
      const { env } = createFakeEnv({ OPS_DB: createMemoryD1(), CF_WEBHOOK_AUTH_SECRET: "cf-alert-secret-123" });
      const resp = await handleWebhook(mk("Patient name: John Citizen UMRN A1234567"), env, "cloudflare");
      assert.equal(resp.status, 200);
      assert.equal(calls.length, 1);
      assert.match(calls[0], /^\[CLOUDFLARE\] Patient name: John Citizen UMRN \[patient number hidden\]/);
      assert.doesNotMatch(calls[0], /A1234567/);

      globalThis.fetch = async () => new Response("unavailable", { status: 503 });
      const { env: env2 } = createFakeEnv({ OPS_DB: createMemoryD1(), CF_WEBHOOK_AUTH_SECRET: "cf-alert-secret-123" });
      const failed = await handleWebhook(mk("Tunnel Disconnected"), env2, "cloudflare");
      assert.equal(failed.status, 502);
      const fj = (await failed.json()) as { ok: boolean; alertSent: boolean };
      assert.equal(fj.ok, false);
      assert.equal(fj.alertSent, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("treats openclaw-cloud login HTML as unverified unknown (never false-green up), accepts JSON ok, keeps 503 down, and enforces R2-only backups", async () => {
    const { env } = createFakeEnv({ BACKUPS_KV: undefined, BACKUPS_R2: undefined });
    const targets = buildMonitorTargets(env);
    const oc = targets.find((t) => t.name === "openclaw-cloud");
    assert.equal(oc?.expectJsonOk, true);
    assert.equal(oc?.unverifiedOnHtml, true);
    assert.equal(oc?.expectBodyIncludes, "OpenClaw");

    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () =>
        new Response("<!DOCTYPE html><title>OpenClaw</title>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      const htmlCtProbe = await probeEndpoint(oc!, env);
      assert.equal(htmlCtProbe.ok, false);
      assert.equal(htmlCtProbe.status, "unknown");
      assert.equal(htmlCtProbe.unverified, true);
      assert.equal(htmlCtProbe.code, 200);

      globalThis.fetch = async () =>
        new Response("  <!doctype html><html><title>OpenClaw</title></html>", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      const htmlSniffProbe = await probeEndpoint(oc!, env);
      assert.equal(htmlSniffProbe.ok, false);
      assert.equal(htmlSniffProbe.status, "unknown");
      assert.equal(htmlSniffProbe.unverified, true);
      assert.equal(htmlSniffProbe.code, 200);

      globalThis.fetch = async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      const okProbe = await probeEndpoint(oc!, env);
      assert.equal(okProbe.ok, true);
      assert.equal(okProbe.status, "up");
      assert.equal(Boolean(okProbe.unverified), false);

      globalThis.fetch = async () =>
        new Response(JSON.stringify({ ok: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      const badJsonProbe = await probeEndpoint(oc!, env);
      assert.equal(badJsonProbe.ok, false);
      assert.equal(badJsonProbe.status, "down");
      assert.equal(Boolean(badJsonProbe.unverified), false);

      globalThis.fetch = async () => new Response("bad gateway", { status: 503 });
      const downProbe = await probeEndpoint(oc!, env);
      assert.equal(downProbe.ok, false);
      assert.equal(downProbe.status, "down");
      assert.equal(Boolean(downProbe.unverified), false);
      assert.equal(downProbe.code, 503);
    } finally {
      globalThis.fetch = origFetch;
    }

    await assert.rejects(
      () =>
        putEncryptedBackup(env, {
          label: "test",
          ciphertextB64: btoa("hello"),
          ivB64: btoa("123456789012"),
          sha256: "a".repeat(64),
        }),
      /BACKUPS_R2 binding is not configured/,
    );
  });

  it("readCappedText rejects oversized content-length without reading stream and caps !resp.body text/bytes", async () => {
    let bodyRead = false;
    const streamResp = new Response(
      new ReadableStream({
        pull() {
          bodyRead = true;
          throw new Error("stream must not be read when content-length exceeds max");
        },
      }),
      { status: 200, headers: { "content-length": "2048" } },
    );
    assert.equal(await readCappedText(streamResp, 1024), null);
    assert.equal(bodyRead, false);

    assert.equal(await readCappedText(new Response(null, { status: 200 }), 16), "");
    const synthSmall = { headers: new Headers(), body: null, async text() { return "hello"; } } as unknown as Response;
    assert.equal(await readCappedText(synthSmall, 16), "hello");
    const synthLong = { headers: new Headers(), body: null, async text() { return "x".repeat(20); } } as unknown as Response;
    assert.equal(await readCappedText(synthLong, 16), null);
    const synthUtf8 = { headers: new Headers(), body: null, async text() { return "é".repeat(10); } } as unknown as Response; // 10 chars, 20 UTF-8 bytes
    assert.equal(await readCappedText(synthUtf8, 16), null);
  });

  it("unverified probe results stay unknown without down_alert, incident paging, or health-audit outage", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      const opsDb = createMemoryD1();
      const { env: baseEnv } = createFakeEnv({ OPS_DB: opsDb, TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "123" });
      const state = createHubState(baseEnv, db);
      const env = {
        ...baseEnv,
        HUB_STATE: { idFromName: () => "primary", get: () => state },
      } as unknown as Env;

      const unverified = {
        target: "openclaw-cloud",
        url: "https://joshsimpson.me/",
        ok: false,
        status: "unknown" as const,
        unverified: true,
        code: 200,
        latencyMs: 12,
        error: "Unverified HTML login response (JSON health endpoint not configured)",
      };
      for (let i = 0; i < 3; i++) {
        const res = await state.updateMonitorResult(unverified);
        assert.equal(res.transition, "none");
        assert.equal(res.row.last_ok, 0);
        assert.equal(res.row.consecutive_failures, 0);
        assert.equal(res.row.alerted_down, 0);
        assert.equal(classifyMonitor(res.row, Date.now()), "unknown");
      }

      const incidentRes = await runRepairThenAlert(env, [unverified], Date.now());
      assert.equal(incidentRes?.repairs ?? 0, 0);
      assert.equal(incidentRes?.alerts ?? 0, 0);

      // The retry list says whether it kept the message: 20 at most, and a repeat counts as kept.
      for (let i = 0; i < 20; i++) assert.equal(await state.queueTelegramRetry(`m${i}`), true);
      assert.equal(await state.queueTelegramRetry("m0"), true);
      assert.equal(await state.queueTelegramRetry("one too many"), false);
      await state.takeTelegramRetries();

      // Health audit workflow formats unverified as UNKNOWN and queues routine digest instead of outage page.
      const telegramSent: string[] = [];
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input instanceof Request ? input.url : input);
        if (u.startsWith("https://api.telegram.org/")) {
          telegramSent.push(JSON.parse(String(init?.body)).text);
          return Response.json({ ok: true, result: { message_id: 1 } });
        }
        if (u.startsWith(env.OPENCLAW_PUBLIC_URL)) {
          return new Response("<!DOCTYPE html><title>OpenClaw</title>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        if (u.includes("/api/health")) {
          return Response.json({ status: "ok", ok: true });
        }
        return Response.json({ ok: true, status: "ok", com_ok: true, result: { tools: [{ name: "stub" }] } });
      }) as typeof fetch;
      try {
        await ensureOpsSchema(env);
        const wf = new (EdgeJobWorkflow as unknown as new (c: unknown, e: Env) => {
          run(ev: unknown, step: unknown): Promise<{ results: Array<{ target: string; unverified?: boolean }>; alertsSent: string[] }>;
        })({}, env);
        const step = { do: async (_n: string, fn: () => Promise<unknown>) => fn() };
        const out = await wf.run({ payload: { kind: "health-audit", notify: true }, instanceId: "unv-1" }, step);
        assert.equal(out.results.find((r) => r.target === "openclaw-cloud")?.unverified, true);
        assert.equal(telegramSent.length, 0);
        const digestRows = await opsDb.prepare("SELECT category, text FROM alert_digest_queue").all<{ category: string; text: string }>();
        assert.equal(digestRows.results.length, 1);
        assert.equal(digestRows.results[0].category, "health_audit");
      } finally {
        globalThis.fetch = origFetch;
      }
    } finally {
      db.close();
    }
  });

  it("ends an openclaw-cloud outage when its login page answers again, so the next outage still alerts", async () => {
    const { env: baseEnv } = createFakeEnv({ OPS_DB: createMemoryD1(), TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "123" });
    const state = createHubState(baseEnv);
    const env = { ...baseEnv, HUB_STATE: { idFromName: () => "primary", get: () => state } } as unknown as Env;
    const target = buildMonitorTargets(env).find((t) => t.name === "openclaw-cloud")!;
    const origFetch = globalThis.fetch;
    const telegram: string[] = [];
    let page = () => new Response("bad gateway", { status: 503 });
    const login = () => new Response("<!DOCTYPE html><title>OpenClaw</title>", { status: 200, headers: { "content-type": "text/html" } });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).startsWith("https://api.telegram.org/")) {
        telegram.push(JSON.parse(String(init?.body)).text);
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      return page();
    }) as typeof fetch;
    let now = Date.now();
    const cycle = async () => runRepairThenAlert(env, [await probeEndpoint(target, env)], now += 5 * 60_000);
    try {
      assert.equal((await cycle())?.alerts, 1);
      page = login;
      assert.equal((await cycle())?.recovered, 1);
      assert.match(telegram.at(-1)!, /^OK: monitor:openclaw-cloud is answering again, but its health can't be confirmed\.$/);
      page = () => new Response("bad gateway", { status: 503 });
      assert.equal((await cycle())?.alerts, 1);
      page = login;
      assert.equal((await cycle())?.recovered, 1);

      // A blip that is over by the repair's re-check is not an outage.
      const blip = await probeEndpoint({ ...target, url: "https://joshsimpson.me/" }, env);
      const failed = { ...blip, ok: false, status: "down" as const, unverified: undefined, code: 503 };
      assert.equal((await runRepairThenAlert(env, [failed], now += 5 * 60_000))?.alerts, 0);

      // The monitor's own down flag is released the same way.
      assert.equal((await state.updateMonitorResult(failed)).transition, "none");
      assert.equal((await state.updateMonitorResult(failed)).transition, "down_alert");
      // Running out of time is neither a failure nor a recovery.
      const late = { ...failed, code: 0, timedOut: true };
      assert.deepEqual([await state.updateMonitorResult(late)].map((r) => [r.transition, r.row.alerted_down, r.row.consecutive_failures]), [["none", 1, 2]]);
      assert.deepEqual((await runRepairThenAlert(env, [late], now += 5 * 60_000))?.recovered, 0);
      const back = await state.updateMonitorResult(blip);
      assert.equal(back.transition, "recovered_alert");
      assert.equal(classifyMonitor(back.row, Date.now()), "unknown");
      await state.updateMonitorResult(failed);
      assert.equal((await state.updateMonitorResult(failed)).transition, "down_alert");

      // A page that isn't OpenClaw's (say a parked domain) is still a failure.
      page = () => new Response("<html><title>Parked Domain</title></html>", { status: 200, headers: { "content-type": "text/html" } });
      const parked = await probeEndpoint(target, env);
      assert.equal(parked.status, "down");
      assert.equal(parked.unverified, undefined);
      assert.match(parked.error || "", /Missing expected marker/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
