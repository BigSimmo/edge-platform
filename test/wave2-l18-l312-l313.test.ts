import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker from "../src/index.ts";
import { handleMcp } from "../src/mcp.ts";
import { handleWebhook } from "../src/webhooks.ts";
import {
  DEADMAN_KV_KEY,
  buildMonitorTargets,
  evaluateCloudDeadManAlarm,
  probeEndpoint,
  recordCloudHeartbeat,
} from "../src/monitor.ts";
import {
  READONLY_PC_CMD_TIMEOUT_MS,
  executeReadonlyPcCommand,
  isToolAllowedForClient,
  validateReadonlyPcCommand,
} from "../src/clientPolicy.ts";
import { redeliverFailedGithubWebhooks } from "../src/webhookRedelivery.ts";
import { setGlobalEstop } from "../src/estop.ts";
import type { Env, WebhookEventRecord } from "../src/types.ts";

function createMemoryKV() {
  const store = new Map<string, string>();
  return {
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async put(key: string, value: string) {
      store.set(key, value);
    },
    async delete(key: string) {
      store.delete(key);
    },
    store,
  };
}

function createWave2Env(overrides: Record<string, unknown> = {}) {
  const oauthKv = createMemoryKV();
  const webhookMap = new Map<string, WebhookEventRecord>();
  const queued: unknown[] = [];

  const stateStub = {
    async noteStop(_tag: string, until: number | null = null) { return until; },
    async recentStop() { return null; },
    async forgetStop() {},
    async requeueUnsentGithubWorkflow() {},
    async enqueueItem(input: Record<string, unknown>) {
      return {
        id: String(input.id || "item-1"),
        created_at: new Date().toISOString(),
        source: String(input.source || "test"),
        title: String(input.title || ""),
        body: String(input.body || ""),
        priority: String(input.priority || "normal"),
        target: String(input.target || "inbox"),
        status: "queued",
        attempts: 0,
        last_error: null,
        delivered_at: null,
        remote_id: null,
      };
    },
    async listItems() {
      return [];
    },
    async recordWebhook(ev: WebhookEventRecord) {
      webhookMap.set(ev.id, ev);
    },
    async hasWebhookEvent(id: string) {
      return webhookMap.has(id);
    },
    async getUnresolvedGithubWorkflowEffects(id: string) {
      return id.includes("999") ? [{ effect: "telegram" as const, status: "uncertain" as const, ageMs: 1200 }] : [];
    },
    async getGithubWorkflowEffectSummary(id: string) {
      return {
        queue: "sent" as const,
        telegram: id.includes("999") ? ("uncertain" as const) : ("sent" as const),
        paperclip: "not_required" as const,
      };
    },
    async getSummary() {
      return {
        inboxQueued: 0,
        inboxDelivered: 0,
        inboxAcked: 0,
        monitors: [],
        recentWebhooks: Array.from(webhookMap.values()),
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
      async create() {
        return { id: "wf-1", async status() { return { status: "queued" }; } };
      },
      async get() {
        return { id: "wf-1", async status() { return { status: "waiting" }; } };
      },
    },
    INTAKE_QUEUE: {
      async send(msg: unknown) {
        queued.push(msg);
      },
    },
    BROWSER: {},
    BACKUPS_KV: createMemoryKV(),
    OAUTH_KV: oauthKv,
    EDGE_HUB_TOKEN: "wave2-token",
    WEBHOOK_SECRET: "wave2-webhook-secret",
    TELEGRAM_BOT_TOKEN: "123456:WAVE2_BOT",
    TELEGRAM_CHAT_ID: "-1003978991425",
    PAPERCLIP_API_KEY: "pcp_wave2",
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

  return { env, oauthKv, webhookMap, queued };
}

describe("Wave 2 L1.8: Per-client tool allow-lists, readonly PC cmd, and Grok-box hook", () => {
  it("removes edge_pc_cmd_enqueue and patient_lookup from anonymous, dot, and cloud clients", async () => {
    const { env } = createWave2Env();
    for (const clientHeader of [undefined, "anonymous", "dot", "hermes-cloud", "openclaw", "grok"]) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        authorization: "Bearer wave2-token",
      };
      if (clientHeader) headers["x-edge-client-id"] = clientHeader;

      const listResp = await handleMcp(
        new Request("https://edge.joshsimpson.me/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        env,
      );
      assert.equal(listResp.status, 200);
      const listJson = (await listResp.json()) as { result: { tools: Array<{ name: string }> } };
      const names = listJson.result.tools.map((t) => t.name);
      assert.equal(names.includes("edge_pc_cmd_enqueue"), false, `${clientHeader ?? "no-header"} must not see edge_pc_cmd_enqueue`);
      assert.equal(names.includes("patient_lookup"), false, `${clientHeader ?? "no-header"} must not see patient_lookup`);
      assert.equal(names.includes("edge_pc_readonly_cmd"), false, "readonly PC cmd stays disabled until S3");

      const callResp = await handleMcp(
        new Request("https://edge.joshsimpson.me/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "edge_pc_cmd_enqueue", arguments: { cmd: "run_catchup" } },
          }),
        }),
        env,
      );
      const callJson = (await callResp.json()) as { error?: { code: number; message: string } };
      assert.equal(callJson.error?.code, -32003);
      assert.match(callJson.error?.message || "", /client_tool_denied/);

      // HTTP /api/pc-cmd/enqueue also denies non-local clients with 403
      const httpResp = await worker.fetch(
        new Request("https://edge.joshsimpson.me/api/pc-cmd/enqueue", {
          method: "POST",
          headers,
          body: JSON.stringify({ cmd: "run_catchup" }),
        }),
        env,
        { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
      );
      assert.equal(httpResp.status, 403);
    }

    // Dot gets mail search only (no read, draft or send tool exists here)
    assert.equal(isToolAllowedForClient("dot", "mail_outlook_read", env), false);
    assert.equal(isToolAllowedForClient("dot", "mail_outlook_search", env), true);
    assert.equal(isToolAllowedForClient("dot", "mail_outlook_draft", env), false);
    assert.equal(isToolAllowedForClient("dot", "mail_outlook_send", env), false);
    assert.equal(isToolAllowedForClient("dot", "edge_pc_cmd_enqueue", env), false);
  });

  it("keeps readonly PC cmd and Grok-box route disabled until S3, and enforces 20s allowlist when enabled", async () => {
    const { env } = createWave2Env();
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
    const headers = {
      "content-type": "application/json",
      authorization: "Bearer wave2-token",
      "x-edge-client-id": "hermes-cloud",
    };

    const disabledReadonly = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/pc-cmd/readonly", {
        method: "POST",
        headers,
        body: JSON.stringify({ cmd: "health" }),
      }),
      env,
      ctx,
    );
    assert.equal(disabledReadonly.status, 403);
    assert.equal(((await disabledReadonly.json()) as { error: string }).error, "readonly_pc_cmd_disabled_pending_s3_access");

    const disabledGrok = await worker.fetch(
      new Request("https://edge.joshsimpson.me/api/grok-box/route", {
        method: "POST",
        headers,
        body: JSON.stringify({ cmd: "health" }),
      }),
      env,
      ctx,
    );
    assert.equal(disabledGrok.status, 403);
    assert.equal(((await disabledGrok.json()) as { error: string }).error, "grok_box_route_disabled_pending_s3_access");

    assert.throws(() => validateReadonlyPcCommand({ cmd: "rm -rf /" }));
    assert.deepEqual(validateReadonlyPcCommand({ cmd: "disk_free" }), { cmd: "disk_free" });

    // When S3 enables ENABLE_READONLY_PC_CMD & ENABLE_GROK_BOX_ROUTE, 20s timeout + number hiding apply
    const enabledEnv = createWave2Env({
      ENABLE_READONLY_PC_CMD: "true",
      ENABLE_GROK_BOX_ROUTE: "true",
      GROK_BOX_ROUTE_URL: "https://grok-route.joshsimpson.me",
    }).env;

    let capturedUrl = "";
    const okRes = await executeReadonlyPcCommand(enabledEnv, "rag_health", {
      route: "grok-box",
      fetcher: (async (url: string | URL | Request) => {
        capturedUrl = String(url);
        return Response.json({ ok: true, tier: "B1+B2+B3" });
      }) as typeof fetch,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.timeoutMs, READONLY_PC_CMD_TIMEOUT_MS);
    assert.equal(okRes.timeoutMs, 20_000);
    assert.equal(capturedUrl, "https://grok-route.joshsimpson.me/api/pc-cmd/readonly");

    // A patient number in the output is hidden before it is returned
    const phiRes = await executeReadonlyPcCommand(enabledEnv, "health", {
      route: "primary",
      fetcher: (async () => Response.json({ ok: true, note: "Patient: Jane Citizen UMRN A1234567" })) as typeof fetch,
    });
    assert.equal(phiRes.ok, true);
    assert.doesNotMatch(JSON.stringify(phiRes), /A1234567/);
    assert.match(JSON.stringify(phiRes.output), /Jane Citizen UMRN \[patient number hidden\]/);

    // The same made-up details written as JSON escapes are caught after decoding.
    const escaped = `{"ok":true,"note":"\\u0050atient: Jane Citizen \\u0055MRN A1234567"}`;
    const escapedRes = await executeReadonlyPcCommand(enabledEnv, "health", {
      route: "primary",
      fetcher: (async () => new Response(escaped)) as typeof fetch,
    });
    assert.equal(escapedRes.ok, true);
    assert.doesNotMatch(JSON.stringify(escapedRes), /A1234567/);
    assert.match(JSON.stringify(escapedRes.output), /\[patient number hidden\]/);
  });
});

describe("Wave 2 L3-12: Truthful monitors (200 only, 405=down, tunnel=unknown, dead-man, zero prescribing.tools)", () => {
  it("enforces HTTP 200 only, excludes prescribing.tools, and marks dead tunnel upstream as unknown", async () => {
    const { env } = createWave2Env({
      WARD_FLOW_URL: "https://prescribing.tools/health", // must be filtered out by Q79 guard!
      COMMUNICATION_URL: "https://comm.joshsimpson.me/health",
    });

    const targets = buildMonitorTargets(env);
    assert.ok(targets.every((t) => t.expectedStatuses.length === 1 && t.expectedStatuses[0] === 200));
    assert.ok(targets.some((t) => t.url === "https://psychiatry.tools"));
    assert.ok(targets.some((t) => t.url === "https://bedchart.com/sign-in"));
    assert.equal(targets.find((t) => t.name === "ward-flow-backend")?.expectJsonStatusOk, true);
    const legacyEnv = { ...env, CROSSWALK_RELAY_URL: "https://retired.invalid/health" };
    assert.deepEqual(buildMonitorTargets(legacyEnv), targets);
    assert.ok(!targets.some((t) => t.name === "crosswalk-relay"));
    assert.equal(
      targets.some((t) => t.url.includes("prescribing.tools")),
      false,
      "Q79 hard deferral: prescribing.tools must NEVER appear in monitor targets",
    );

    const origFetch = globalThis.fetch;
    try {
      let sawNoStoreHeader = false;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const u = String(input);
        const hdrs = (init?.headers || {}) as Record<string, string>;
        if ((hdrs["cache-control"] || "").includes("no-store")) sawNoStoreHeader = true;
        if (u.includes("method-test.invalid")) return new Response("Method Not Allowed", { status: 405 });
        if (u.includes("clinical-rag")) return new Response("Origin DNS error", { status: 530 });
        if (u === "https://bedchart.com") {
          return new Response(null, { status: 307, headers: { location: "/sign-in" } });
        }
        return new Response("OK", { status: 200 });
      }) as typeof fetch;

      const blocked = await probeEndpoint({ name: "method-test", url: "https://method-test.invalid/health", expectedStatuses: [200] });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.status, "down");
      assert.equal(blocked.code, 405);
      assert.equal(sawNoStoreHeader, true);

      const bedchartApex = await probeEndpoint({ name: "bedchart", url: "https://bedchart.com", expectedStatuses: [200] });
      assert.equal(bedchartApex.ok, false);
      assert.equal(bedchartApex.status, "down");
      assert.equal(bedchartApex.code, 307);

      const bedchartTarget = targets.find((t) => t.name === "bedchart");
      assert.ok(bedchartTarget);
      const bedchartCanonical = await probeEndpoint(bedchartTarget);
      assert.equal(bedchartCanonical.ok, true);
      assert.equal(bedchartCanonical.status, "up");
      assert.equal(bedchartCanonical.code, 200);

      const rag = await probeEndpoint({
        name: "clinical-rag",
        url: "https://clinical-rag.joshsimpson.me/health",
        expectedStatuses: [200],
        expectJsonOk: true,
        tunneled: true,
      });
      assert.equal(rag.ok, false);
      assert.equal(rag.status, "unknown");
      assert.equal(rag.code, 530);

      // Direct probe against prescribing.tools is also blocked without touching network
      const q79 = await probeEndpoint({
        name: "deferred",
        url: "https://prescribing.tools",
        expectedStatuses: [200],
      });
      assert.equal(q79.ok, false);
      assert.equal(q79.status, "unknown");
      assert.match(q79.error || "", /Q79/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("triggers cloud dead-man alarm once when stale and resets on fresh heartbeat", async () => {
    const { env, oauthKv } = createWave2Env();
    const t0 = Date.UTC(2026, 11, 8, 0, 0, 0);
    await recordCloudHeartbeat(env, "test-cycle", t0);

    const fresh = await evaluateCloudDeadManAlarm(env, { nowMs: t0 + 5 * 60_000, notify: false });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.triggered, false);

    let tgCalls = 0;
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => {
        tgCalls++;
        return Response.json({ ok: true, result: { message_id: 55 } });
      }) as typeof fetch;

      const stale1 = await evaluateCloudDeadManAlarm(env, { nowMs: t0 + 20 * 60_000, notify: true });
      assert.equal(stale1.ok, false);
      assert.equal(stale1.triggered, true);
      assert.equal(stale1.alerted, true);
      assert.equal(tgCalls, 1);

      // Second evaluation while still stale does not spam Telegram
      const stale2 = await evaluateCloudDeadManAlarm(env, { nowMs: t0 + 25 * 60_000, notify: true });
      assert.equal(stale2.triggered, true);
      assert.equal(stale2.alerted, false);
      assert.equal(tgCalls, 1);
      assert.ok(oauthKv.store.has(DEADMAN_KV_KEY));
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("JOSA-500: GitHub notices are logged only (GITHUB_NOTICES_TO_INBOX)", () => {
  const prBody = JSON.stringify({
    action: "opened",
    repository: { full_name: "BigSimmo/cloudflare-edge-hub" },
    pull_request: { title: "notice", html_url: "https://github.com/BigSimmo/cloudflare-edge-hub/pull/9" },
  });
  const checkFailBody = JSON.stringify({
    action: "completed",
    repository: { full_name: "BigSimmo/cloudflare-edge-hub" },
    check_run: { name: "ci", conclusion: "failure", html_url: "https://github.com/x/y/runs/1" },
  });
  const mk = (event: string, payload: string, delivery: string) =>
    new Request("https://edge.joshsimpson.me/webhooks/github", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": delivery,
        "x-hub-signature-256": "sha256=" + createHmac("sha256", "wave2-webhook-secret").update(payload).digest("hex"),
      },
      body: payload,
    });

  it("does not queue a non-failure notice by default", async () => {
    const { env, queued } = createWave2Env();
    const res = await handleWebhook(mk("pull_request", prBody, "josa500-a"), env, "github");
    assert.equal(res.status, 200);
    const json = (await res.json()) as { queued?: boolean; logOnly?: boolean };
    assert.equal(json.queued, false);
    assert.equal(json.logOnly, true);
    assert.equal(queued.length, 0);
  });

  it("queues the notice again when GITHUB_NOTICES_TO_INBOX=true", async () => {
    const { env, queued } = createWave2Env();
    (env as unknown as Record<string, string>).GITHUB_NOTICES_TO_INBOX = "true";
    const res = await handleWebhook(mk("pull_request", prBody, "josa500-b"), env, "github");
    assert.equal(res.status, 202);
    assert.equal(queued.length, 1);
  });

  it("still queues a check_run failure with the flag unset", async () => {
    const { env, queued } = createWave2Env();
    const res = await handleWebhook(mk("check_run", checkFailBody, "josa500-c"), env, "github");
    assert.equal(res.status, 202);
    assert.equal(queued.length, 1);
  });
});

describe("Wave 2 L3-13: Webhook idempotency, effect-status read, and auto-redelivery helper", () => {
  it("deduplicates replayed x-github-delivery webhooks and exposes edge_webhook_effect_status", async () => {
    const { env, queued } = createWave2Env();
    (env as unknown as Record<string, string>).GITHUB_NOTICES_TO_INBOX = "true";
    const payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "BigSimmo/cloudflare-edge-hub" },
      pull_request: { title: "L1.8 allowlists", html_url: "https://github.com/BigSimmo/cloudflare-edge-hub/pull/1" },
    });
    const sig = "sha256=" + createHmac("sha256", "wave2-webhook-secret").update(payload).digest("hex");

    const makeReq = () =>
      new Request("https://edge.joshsimpson.me/webhooks/github", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "deliv-abc-123",
          "x-hub-signature-256": sig,
        },
        body: payload,
      });

    const first = await handleWebhook(makeReq(), env, "github");
    assert.equal(first.status, 202);
    assert.equal(queued.length, 1);

    const replay = await handleWebhook(makeReq(), env, "github");
    assert.equal(replay.status, 200);
    const replayJson = (await replay.json()) as { duplicate?: boolean; queued?: boolean };
    assert.equal(replayJson.duplicate, true);
    assert.equal(replayJson.queued, false);
    assert.equal(queued.length, 1);

    // MCP effect-status read tool
    const statusResp = await handleMcp(
      new Request("https://edge.joshsimpson.me/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer wave2-token",
          "x-edge-client-id": "hermes-cloud",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: {
            name: "edge_webhook_effect_status",
            arguments: { id: "wh_github_workflow_1_999_1_completed_failure" },
          },
        }),
      }),
      env,
    );
    const statusJson = (await statusResp.json()) as { result: { content: Array<{ text: string }> } };
    const parsed = JSON.parse(statusJson.result.content[0].text) as {
      ok: boolean;
      summary: { queue: string; telegram: string };
      unresolved: Array<{ effect: string; status: string }>;
    };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.summary.telegram, "uncertain");
    assert.equal(parsed.unresolved.length, 1);
  });

  it("auto-redelivers failed GitHub webhooks safely, skips processed IDs, and honors ESTOP", async () => {
    const { env, webhookMap } = createWave2Env({ GITHUB_WEBHOOK_TOKEN: "gh_test_token" });
    webhookMap.set("wh_github_del_already-done", {
      id: "wh_github_del_already-done",
      received_at: new Date().toISOString(),
      source: "github",
      event_type: "pull_request.opened",
      accepted: 1,
      reason: "queued",
      summary: "done",
    });

    const redeliveredPosts: string[] = [];
    const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === "POST") {
        redeliveredPosts.push(u);
        return new Response(null, { status: 202 });
      }
      return Response.json([
        { id: 101, guid: "ok-200", delivered_at: "2026-12-08T00:00:00Z", redelivery: false, status_code: 200, event: "push" },
        { id: 102, guid: "already-done", delivered_at: "2026-12-08T00:01:00Z", redelivery: false, status_code: 503, event: "pull_request" },
        { id: 103, guid: "needs-retry", delivered_at: "2026-12-08T00:02:00Z", redelivery: false, status_code: 502, event: "workflow_run" },
      ]);
    }) as typeof fetch;

    const liveRes = await redeliverFailedGithubWebhooks(env, {
      owner: "BigSimmo",
      repo: "cloudflare-edge-hub",
      hookId: 42,
      dryRun: false,
      fetcher: fakeFetch,
    });
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.failedFound, 2);
    assert.equal(liveRes.skippedAlreadyProcessed, 1);
    assert.deepEqual(liveRes.redelivered, [103]);
    assert.equal(redeliveredPosts.length, 1);

    // ESTOP active blocks redelivery
    await setGlobalEstop(env, { reason: "Pause redeliveries", setBy: "josh:cli", source: "cli" });
    const stoppedRes = await redeliverFailedGithubWebhooks(env, {
      owner: "BigSimmo",
      repo: "cloudflare-edge-hub",
      hookId: 42,
      dryRun: false,
      fetcher: fakeFetch,
    });
    assert.equal(stoppedRes.ok, false);
    assert.equal(stoppedRes.skippedReason, "estop_active");
  });
});
