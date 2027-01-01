import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.ts";
import {
  assertSafePublicUrl,
  strictObjectStoreSendPatientData,
  strictStoreSendPatientData,
  verifyHmacSha256,
} from "../src/security.ts";
import { authorizeAskKey, authorizeCheckinKey, parseCheckinKeys } from "../src/checkinKeys.ts";
import { extractPlainTextFromRawEmail, ingestStructuredEmail } from "../src/email.ts";
import { checkWatchers } from "../src/watchers.ts";
import { handleMcp } from "../src/mcp.ts";
import { handleDashboardRoute, verifyHubAuth } from "../src/dashboard.ts";
import { handleCloudflareWebhook } from "../src/webhooks.ts";
import { handleTelegramWebhook } from "../src/webhooks.ts";
import { setGlobalEstop } from "../src/estop.ts";
import type { Env, IntakeMessage } from "../src/types.ts";

function makeKv(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    async get(k: string) {
      return map.get(k) ?? null;
    },
    async put(k: string, v: string) {
      map.set(k, v);
    },
    async delete(k: string) {
      map.delete(k);
    },
    async list() {
      return { keys: [...map.keys()].map((name) => ({ name })), list_complete: true, cursor: "" };
    },
  };
}

function makeMemoryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...next: unknown[]) => stmt(sql, next),
    run: async () => {
      db.prepare(sql).run(...(args as []));
      return { success: true };
    },
    first: async () => db.prepare(sql).get(...(args as [])) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(args as [])) }),
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: Array<{ run(): Promise<unknown> }>) => Promise.all(list.map((s) => s.run())),
    exec: async (sql: string) => db.exec(sql),
  } as unknown as D1Database;
}

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
async function makeStoppedKv(extra: Record<string, string> = {}) {
  const kv = makeKv(extra);
  const env = {
    OAUTH_KV: kv,
    HUB_STATE: { idFromName: () => "p", get: () => ({ noteStop: async () => null, recentStop: async () => null }) },
  } as unknown as Env;
  await setGlobalEstop(env, { reason: "test-stop", setBy: "josh", source: "telegram" });
  return kv;
}

describe("PR2 security.ts and checkinKeys.ts hardening", () => {
  it("blocks 6to4 (2002::/16) and Teredo (2001:0000::/32) IPv6 transition prefixes", () => {
    for (const blocked of [
      "http://[2002:7f00:0001::1]/",
      "https://[2002:a9fe:a9fe::1]/latest/meta-data",
      "http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/",
      "http://[2001::1]/",
    ]) {
      assert.throws(() => assertSafePublicUrl(blocked), /Blocked/, blocked);
    }
    assert.equal(assertSafePublicUrl("https://example.com/path").hostname, "example.com");
  });

  it("blocks NFKC, soft-hyphen, CGJ, bidi, and Cyrillic/Greek homoglyph obfuscated identifiers", () => {
    // Josh, 30 Dec 2026: a lone identifier is a notice, a named one blocks. Obfuscation must not hide it either way.
    const seen = (t: string) => {
      const r = strictStoreSendPatientData(t);
      return r.blocked || (r.notices ?? []).length > 0;
    };
    // Soft hyphen and CGJ inserted inside UMRN
    assert.ok(seen("U\u00adM\u00adR\u00adN: A1234567"), "U\u00adM\u00adR\u00adN: A1234567");
    assert.ok(seen("U\u034fMRN: A\u20601234567"), "U\u034fMRN: A\u20601234567");
    // Bidi override inside label and reversed full string (D1 residual)
    assert.ok(seen("\u202eUMRN\u202c: A1234567"), "\u202eUMRN\u202c: A1234567");
    assert.ok(seen("\u202e7654321A NRMU"), "\u202e7654321A NRMU");
    assert.ok(seen("\u20677654321A\u034f :NRMU\u2069"), "\u20677654321A\u034f :NRMU\u2069");
    assert.ok(seen("\u202e7654321A NRMU nezitiC enaJ :tneitaP"), "\u202e7654321A NRMU nezitiC enaJ :tneitaP");
    // Fullwidth NFKC digits + label
    assert.ok(seen("\uff35\uff2d\uff32\uff2e: \uff21\uff11\uff12\uff13\uff14\uff15\uff16\uff17"), "\uff35\uff2d\uff32\uff2e: \uff21\uff11\uff12\uff13\uff14\uff15\uff16\uff17");
    // Cyrillic lookalikes: М (U+041C), е (U+0435), С (U+0421), А (U+0410), О (U+041E)
    assert.ok(seen("\u041cеdicare: 2950 12345 1"), "\u041cеdicare: 2950 12345 1");
    assert.ok(seen("UMRN: \u04101234567"), "UMRN: \u04101234567");
  });

  it("still finds a patient nested deeper than 20 levels, and passes deep plain data", () => {
    let deep: Record<string, unknown> = { leaf: "Patient: Jane Citizen UMRN A1234567" };
    for (let i = 0; i < 22; i++) deep = { nested: deep };
    const res = strictObjectStoreSendPatientData(deep);
    assert.equal(res.blocked, true);
    assert.ok(res.reasons.includes("read_umrn_and_name"), JSON.stringify(res.reasons));
    let plain: Record<string, unknown> = { leaf: "ward round at nine" };
    for (let i = 0; i < 22; i++) plain = { nested: plain };
    assert.equal(strictObjectStoreSendPatientData(plain).blocked, false);
  });

  it("requires sha256= prefix in verifyHmacSha256 by default while allowing explicit empty prefix", async () => {
    const body = new TextEncoder().encode('{"ok":true}');
    const ab = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
    const hex = createHmac("sha256", "sec").update(body).digest("hex");
    assert.equal(await verifyHmacSha256("sec", ab, `sha256=${hex}`), true);
    assert.equal(await verifyHmacSha256("sec", ab, hex), false);
    assert.equal(await verifyHmacSha256("sec", ab, hex, ""), true);
  });

  it("normalizes agent IDs to lowercase in checkinKeys lookups", async () => {
    const key = "fixture-key-1";
    const hash = createHash("sha256").update(key).digest("hex");
    const env = {
      HUB_CHECKIN_KEYS: JSON.stringify({ "Docs-Register": hash }),
      HUB_ASK_KEYS: JSON.stringify({ "Codex-Cloud": hash }),
    } as unknown as Env;
    assert.equal(parseCheckinKeys(env.HUB_CHECKIN_KEYS)?.has("docs-register"), true);
    const okCheckin = await authorizeCheckinKey(
      new Request("https://edge.joshsimpson.me/api/checkin", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ agent: "DOCS-REGISTER", status: "ok" }),
      }),
      env,
      "/api/checkin",
    );
    assert.equal(okCheckin?.agent, "docs-register");

    const okAsk = await authorizeAskKey(
      new Request("https://edge.joshsimpson.me/api/agent/ask", {
        method: "GET",
        headers: { authorization: `Bearer ${key}`, "x-hub-agent": "CODEX-CLOUD" },
      }),
      env,
      "/api/agent/ask",
    );
    assert.equal(okAsk?.agent, "codex-cloud");
  });
});

describe("PR2 routing, ESTOP, queue DLQ guard, email, watchers, MCP, dashboard, and webhooks", () => {
  it("normalizes trailing-dot HUB_HOST, preserves query strings on hub routing, and handles HEAD /health", async () => {
    const env = {
      EDGE_HUB_TOKEN: "tok",
      ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com",
      OAUTH_KV: makeKv(),
    } as unknown as Env;
    const headHealth = await worker.fetch(new Request("https://edge.joshsimpson.me/health", { method: "HEAD" }), env, ctx);
    assert.equal(headHealth.status, 200);
    assert.equal(await headHealth.text(), "");

    // Trailing dot on HUB_HOST must still be treated as hub host (owner Access enforced, non-hub routes 404).
    const hubEnv = { ...env, HUB_ACCESS_AUD: "hub-aud" } as unknown as Env;
    const trailing = await worker.fetch(
      new Request("https://hub.joshsimpson.me./hub-api/ask?q=test", {
        headers: { authorization: "Bearer tok" },
      }),
      hubEnv,
      ctx,
    );
    assert.equal(trailing.status, 401);

    const trailingBlocked = await worker.fetch(
      new Request("https://hub.joshsimpson.me./api/estop/state"),
      hubEnv,
      ctx,
    );
    assert.equal(trailingBlocked.status, 404);

    const noAud = await verifyHubAuth(
      new Request("https://hub.joshsimpson.me./", { headers: { authorization: "Bearer tok" } }),
      hubEnv,
    );
    assert.ok(noAud instanceof Response);
    assert.equal(noAud.status, 401);
  });

  it("gates POST /api/email/ingest and POST /api/watchers/check on readStopGate returning 503", async () => {
    const env = {
      EDGE_HUB_TOKEN: "tok",
      OAUTH_KV: await makeStoppedKv(),
      HUB_STATE: { idFromName: () => "p", get: () => ({ recentStop: async () => null }) },
    } as unknown as Env;
    for (const [path, body] of [
      ["/api/email/ingest", { from: "a@example.test", subject: "Alert down", text: "Server down" }],
      ["/api/watchers/check", { notify: false }],
    ] as const) {
      const resp = await worker.fetch(
        new Request(`https://edge.joshsimpson.me${path}`, {
          method: "POST",
          headers: { authorization: "Bearer tok", "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        env,
        ctx,
      );
      assert.equal(resp.status, 503, path);
      const data = (await resp.json()) as { error: string };
      assert.equal(data.error, "estop_active", path);
    }
  });

  it("acks without replaying unexpected/DLQ queue batches and parks ESTOP-held messages on final attempt", async () => {
    const enqueued: IntakeMessage[] = [];
    const env = {
      OAUTH_KV: await makeStoppedKv(),
      HUB_STATE: {
        idFromName: () => "p",
        get: () => ({
          recentStop: async () => null,
          enqueueItem: async (item: IntakeMessage) => {
            enqueued.push(item);
            return { ...item, status: "queued" };
          },
        }),
      },
    } as unknown as Env;

    let dlqAcked = 0;
    await worker.queue(
      {
        queue: "josh-edge-intake-failed",
        messages: [{ id: "d1", body: { id: "x", source: "api", title: "t", body: "b", priority: "normal", target: "paperclip" }, ack: () => { dlqAcked += 1; }, retry: () => { throw new Error("must not retry DLQ"); } }],
      } as unknown as MessageBatch<IntakeMessage>,
      env,
      ctx,
    );
    assert.equal(dlqAcked, 1);
    assert.equal(enqueued.length, 0);

    const confirmedQueued: string[] = [];
    const claimedTelegram: string[] = [];
    const envWithGh = {
      ...env,
      HUB_STATE: {
        idFromName: () => "primary",
        get: () => ({
          recentStop: async () => null,
          enqueueItem: async (item: IntakeMessage) => {
            enqueued.push(item);
            return { ...item, status: "queued" };
          },
          confirmGithubWorkflowQueued: async (id: string) => { confirmedQueued.push(id); },
          claimGithubWorkflowEffect: async (id: string, channel: string) => {
            if (channel === "telegram") claimedTelegram.push(id);
            return { token: null, status: "sent" };
          },
        }),
      },
    } as unknown as Env;

    let parkedAcked = 0;
    await worker.queue(
      {
        queue: "josh-edge-intake",
        messages: [
          { id: "m1", attempts: 3, body: { id: "p1", source: "api", title: "t", body: "b", priority: "normal", target: "paperclip" }, ack: () => { parkedAcked += 1; }, retry: () => { throw new Error("must not drain to DLQ"); } },
          { id: "m2", attempts: 3, body: { id: "wh_github_workflow_99", source: "github", title: "CI failed", body: "b", priority: "high", target: "paperclip", githubWorkflowCompletion: true, githubWorkflowAlert: "CI failed on repo" }, ack: () => { parkedAcked += 1; }, retry: () => { throw new Error("must not drain to DLQ"); } },
        ],
      } as unknown as MessageBatch<IntakeMessage>,
      envWithGh,
      ctx,
    );
    assert.equal(parkedAcked, 2);
    assert.equal(enqueued.length, 2);
    assert.equal(enqueued[0].id, "p1");
    assert.deepEqual(confirmedQueued, ["wh_github_workflow_99"]);
    assert.deepEqual(claimedTelegram, ["wh_github_workflow_99"]);
  });

  it("decodes HTML entities, recurses 4+ MIME levels, and screens AI triage.summary in email.ts", async () => {
    const b64Phi = Buffer.from("Patient: Jane Citizen UMRN A1234567").toString("base64");
    const rawMime = [
      "Content-Type: multipart/mixed; boundary=b1",
      "",
      "--b1",
      "Content-Type: multipart/mixed; boundary=b2",
      "",
      "--b2",
      "Content-Type: multipart/mixed; boundary=b3",
      "",
      "--b3",
      "Content-Type: multipart/mixed; boundary=b4",
      "",
      "--b4",
      "Content-Type: text/plain",
      "Content-Transfer-Encoding: base64",
      "",
      b64Phi,
      "--b4--",
      "--b3--",
      "--b2--",
      "--b1--",
    ].join("\r\n");
    assert.match(extractPlainTextFromRawEmail(rawMime), /A1234567/);

    const events: Array<{ reason: string; summary: string }> = [];
    const queued: unknown[] = [];
    const env = {
      OAUTH_KV: makeKv(),
      AI: {
        run: async () => ({
          response: JSON.stringify({ urgency: "normal", summary: "Patient: Jane Citizen UMRN A1234567" }),
        }),
      },
      HUB_STATE: {
        idFromName: () => "p",
        get: () => ({ recordEmailEvent: async (ev: { reason: string; summary: string }) => { events.push(ev); } }),
      },
      INTAKE_QUEUE: { send: async (msg: unknown) => { queued.push(msg); } },
    } as unknown as Env;

    const htmlPhi = await ingestStructuredEmail(env, {
      from: "sender@example.test",
      subject: "Server outage status update",
      html: "<p>Patient: Jane Smith &#85;MRN&#58;&nbsp;&#x41;1234567</p>",
      dryRun: true,
    });
    assert.equal(htmlPhi.accepted, true);
    assert.match(JSON.stringify(htmlPhi), /\[patient number hidden\]/);
    assert.doesNotMatch(JSON.stringify(htmlPhi), /1234567/);

    for (const [label, html] of [
      ["leading-zero decimal", "<p>Patient: Jane Smith &#00000085;MRN: &#00000071;1234567 outage</p>"],
      ["leading-zero hex", "<p>Patient: Jane Smith &#x00000055;MRN: &#x00000047;1234567 outage</p>"],
      ["long leading-zero decimal", "<p>Patient: Jane Smith &#00000000000085;MRN: &#00000000000071;1234567 outage</p>"],
    ]) {
      const res = await ingestStructuredEmail(env, {
        from: "alerts@example.test",
        to: "edge@joshsimpson.me",
        subject: "Server outage",
        html,
        dryRun: false,
      });
      assert.equal(res.accepted, true, label);
      assert.match(JSON.stringify(res), /\[patient number hidden\]/, label);
      assert.doesNotMatch(JSON.stringify(res), /1234567/, label);
    }
    assert.equal(queued.length, 3);
    assert.doesNotMatch(JSON.stringify([queued, events]), /1234567/);
    assert.match(JSON.stringify(queued), /\[patient number hidden\]/);

    // Out-of-range (> 0x10FFFF) and codepoint-0 numeric entities must never throw or emit NUL bytes.
    const edgeEntities = await ingestStructuredEmail(env, {
      from: "ops@example.test",
      subject: "Server timeout alert",
      html: "<p>Service timed out &#0; &#x0; &#00000000; &#99999999; &#x110000;</p>",
      dryRun: true,
    });
    assert.equal(edgeEntities.accepted, true);
    assert.ok(!edgeEntities.event.summary.includes("\u0000"));

    const aiLeak = await ingestStructuredEmail(env, {
      from: "ops@example.test",
      subject: "Server timeout alert",
      text: "Service timed out",
      dryRun: true,
    });
    assert.equal(aiLeak.accepted, true);
    assert.ok(!aiLeak.event.summary.includes("A1234567"));
    assert.ok(aiLeak.event.summary.includes("[patient number hidden]"));
  });

  it("blocks SSRF redirects in watchers.ts using manual bounded redirect validation", async () => {
    const db = makeMemoryD1();
    await db.exec(
      "CREATE TABLE watcher_snapshots (id TEXT PRIMARY KEY, name TEXT, url TEXT, last_sha256 TEXT, last_checked_at TEXT, last_changed_at TEXT, last_status INTEGER, last_error TEXT, snippet TEXT)",
    );
    await db.prepare("INSERT INTO watcher_snapshots (id, name, url) VALUES (?, ?, ?)").bind("w1", "Guide", "https://example.com/start").run();
    const origFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrls.push(String(input));
      assert.equal(init?.redirect, "manual");
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
    }) as typeof fetch;
    try {
      const res = await checkWatchers({ OPS_DB: db } as unknown as Env, { ids: ["w1"], notify: false });
      assert.equal(res.results[0].ok, false);
      assert.match(res.results[0].error ?? "", /Blocked private/i);
      assert.deepEqual(seenUrls, ["https://example.com/start"]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("blocks ESTOP-gated MCP tools and voice notes/callbacks, and validates pc-mail-cmd in edge_inbox_enqueue", async () => {
    let voiceFetched = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.includes("/getFile")) voiceFetched = true;
      return Response.json({ ok: true, result: { message_id: 1 } });
    }) as typeof fetch;
    try {
      const kv = await makeStoppedKv({ "tg_voice_draft:draft123": JSON.stringify({ id: "draft123", title: "T", body: "B", transcript: "T", priority: "normal", createdAt: "2026-12-27T00:00:00Z" }) });
      const env = {
        EDGE_HUB_TOKEN: "tok",
        OAUTH_KV: kv,
        TELEGRAM_WEBHOOK_SECRET: "tg-sec",
        SS_TELEGRAM_APPROVAL_BOT_TOKEN: { get: async () => "123:BOT" },
        TELEGRAM_APPROVAL_CHAT_ID: "7094862245",
        HUB_STATE: { idFromName: () => "p", get: () => ({ recentStop: async () => null, recordWebhook: async () => {} }) },
      } as unknown as Env;

      // ESTOP gates new MCP tools
      for (const name of ["mail_outlook_search", "edge_watcher_check", "edge_browser_markdown", "edge_share_revoke"]) {
        const resp = await handleMcp(
          new Request("https://edge.joshsimpson.me/mcp", {
            method: "POST",
            headers: { authorization: "Bearer tok", "x-edge-client-id": "pc-operator", "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
          }),
          env,
        );
        const json = (await resp.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } };
        assert.equal(json.result.isError, true, name);
        assert.match(json.result.content[0].text, /estop_blocked/, name);
      }

      // Voice note & voice callback blocked during ESTOP (draft preserved!)
      const voiceRes = await handleTelegramWebhook(
        new Request("https://edge.joshsimpson.me/webhooks/telegram", {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "tg-sec" },
          body: JSON.stringify({ message: { message_id: 2, chat: { id: 7094862245 }, from: { id: 7094862245 }, voice: { file_id: "f1", file_size: 100 } } }),
        }),
        env,
      );
      assert.equal(((await voiceRes.json()) as { handled: string }).handled, "voice_held");
      assert.equal(voiceFetched, false);

      const cbRes = await handleTelegramWebhook(
        new Request("https://edge.joshsimpson.me/webhooks/telegram", {
          method: "POST",
          headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": "tg-sec" },
          body: JSON.stringify({
            callback_query: {
              id: "cb1",
              data: "bot:voice:paperclip:draft123",
              from: { id: 7094862245 },
              message: { message_id: 3, chat: { id: 7094862245 } },
            },
          }),
        }),
        env,
      );
      assert.equal(((await cbRes.json()) as { action: string }).action, "voice_held");
      assert.ok(kv.map.has("tg_voice_draft:draft123"), "Voice draft must not be deleted while ESTOP is active");

      // edge_inbox_enqueue validates pc-mail-cmd and blocks PHI
      const openEnv = { ...env, OAUTH_KV: makeKv() } as unknown as Env;
      const badCmd = await handleMcp(
        new Request("https://edge.joshsimpson.me/mcp", {
          method: "POST",
          headers: { authorization: "Bearer tok", "x-edge-client-id": "pc-operator", "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "edge_inbox_enqueue", arguments: { title: "Bad", body: JSON.stringify({ cmd: "rm_rf" }), target: "pc-mail-cmd" } },
          }),
        }),
        openEnv,
      );
      assert.equal(((await badCmd.json()) as { result: { isError?: boolean } }).result.isError, true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces crossSiteRefusal and JSON content-type on non-ESTOP dashboard POSTs and updates ESTOP HTML meta", async () => {
    const env = { EDGE_HUB_TOKEN: "tok", OAUTH_KV: makeKv(), HUB_STATE: { idFromName: () => "p", get: () => ({ recentStop: async () => null }) } } as unknown as Env;
    const crossSite = await handleDashboardRoute(
      new Request("https://edge.joshsimpson.me/dashboard-api/monitor/check", {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "application/json", "sec-fetch-site": "cross-site" },
        body: "{}",
      }),
      env,
      new URL("https://edge.joshsimpson.me/dashboard-api/monitor/check"),
    );
    assert.equal(crossSite.status, 403);

    const nonJson = await handleDashboardRoute(
      new Request("https://edge.joshsimpson.me/dashboard-api/monitor/check", {
        method: "POST",
        headers: { authorization: "Bearer tok", "content-type": "text/plain" },
        body: "x",
      }),
      env,
      new URL("https://edge.joshsimpson.me/dashboard-api/monitor/check"),
    );
    assert.equal(nonJson.status, 415);

    const estopPage = await handleDashboardRoute(
      new Request("https://edge.joshsimpson.me/dashboard/estop", { headers: { authorization: "Bearer tok" } }),
      env,
      new URL("https://edge.joshsimpson.me/dashboard/estop"),
    );
    const html = await estopPage.text();
    assert.match(html, /viewport-fit=cover/);
    assert.match(html, /env\(safe-area-inset-top\)/);
    assert.match(html, /<meta name="theme-color"/);
  });

  it("fails closed 500 on Cloudflare webhook when dedicated secret is unset", async () => {
    const resp = await handleCloudflareWebhook(
      new Request("https://edge.joshsimpson.me/webhooks/cloudflare", {
        method: "POST",
        headers: { "content-type": "application/json", "cf-webhook-auth": "shared-webhook-secret" },
        body: JSON.stringify({ name: "Test", alert_type: "real_test" }),
      }),
      { WEBHOOK_SECRET: "shared-webhook-secret" } as unknown as Env,
    );
    assert.equal(resp.status, 500);
    assert.equal(((await resp.json()) as { error: string }).error, "server_misconfigured");
  });
});
