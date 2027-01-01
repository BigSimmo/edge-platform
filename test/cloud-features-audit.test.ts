// Audit tests for cloud features: direct search, search exclusions, MCP, browser, workflow, watchers, voice, email, dependency watch.
// All fixtures are synthetic; no real mail, tokens, clinical or patient data.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { runBrowserAction, renderMarkdownText } from "../src/browser.ts";
import { DEPENDENCY_MAX_BODY_BYTES, DEPENDENCY_PROVIDERS, runDependencyWatchIfDue } from "../src/dependencyWatch.ts";
import {
  MAX_SEARCH_RESPONSE_BYTES,
  searchDriveDirect,
  searchGithubDirect,
  searchNotionDirect,
} from "../src/directSearch.ts";
import { extractPlainTextFromRawEmail, handleIncomingEmail } from "../src/email.ts";
import { setGlobalEstop } from "../src/estop.ts";
import { handleHubSearch } from "../src/hubSearch.ts";
import { getAiGatewayInfo, handleMcp } from "../src/mcp.ts";
import {
  PC_DOOR_SOURCES,
  buildCloudSearchAdapters,
  isAllowedGithubResult,
  runSearchEverywhere,
} from "../src/searchEverywhere.ts";
import { SEARCH_EXCLUSIONS } from "../src/searchExclusions.ts";
import { transcribeAndStructureVoice } from "../src/voice.ts";
import { checkWatchers } from "../src/watchers.ts";
import { EdgeJobWorkflow } from "../src/workflow.ts";
import type { Env } from "../src/types.ts";

function memKV() {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => void m.set(k, String(v)),
    delete: async (k: string) => void m.delete(k),
    list: async () => ({ keys: [...m.keys()].map((name) => ({ name })), list_complete: true, cursor: "" }),
    m,
  };
}

function memD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql: string, args: unknown[] = []): unknown => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    run: async () => {
      if (!args.length && /;\s*\S/.test(sql)) {
        db.exec(sql);
        return { success: true, meta: { changes: 0 } };
      }
      const r = db.prepare(sql).run(...(args as []));
      return { success: true, meta: { changes: Number(r.changes) } };
    },
    first: async () => db.prepare(sql).get(...(args as [])) ?? null,
    all: async () => ({ success: true, results: db.prepare(sql).all(...(args as [])), meta: {} }),
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (list: Array<{ run: () => Promise<unknown> }>) => Promise.all(list.map((s) => s.run())),
    exec: async (sql: string) => { db.exec(sql); },
  } as unknown as D1Database;
}

function streamResponse(chunkBytes: number, chunks: number, opts: { status?: number; onCancel?: () => void; contentType?: string } = {}): Response {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= chunks) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(new Uint8Array(chunkBytes).fill(65));
    },
    cancel() {
      opts.onCancel?.();
    },
  });
  return new Response(body, {
    status: opts.status ?? 200,
    headers: { "content-type": opts.contentType ?? "application/json" },
  });
}

describe("directSearch & searchEverywhere hardening", () => {
  it("cancels oversized Notion responses and clamps page_size", async () => {
    const realFetch = globalThis.fetch;
    let cancelled = false;
    let sentBody = "";
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      sentBody = String(init?.body ?? "");
      if (sentBody.includes("big")) {
        return streamResponse(512 * 1024, 10, { onCancel: () => { cancelled = true; } });
      }
      return Response.json({
        results: [
          {
            id: "n1",
            url: "javascript:alert(1)",
            last_edited_time: "2026-12-20T00:00:00Z",
            title: [{ plain_text: "Safe title" }],
          },
        ],
      });
    }) as typeof fetch;
    try {
      const env = { NOTION_SEARCH_TOKEN: "fixture-notion" } as unknown as Env;
      await assert.rejects(() => searchNotionDirect(env, { query: "big", limit: 500 }), /oversized/);
      assert.equal(cancelled, true);
      const rows = await searchNotionDirect(env, { query: "ok", limit: 500 });
      assert.equal(JSON.parse(sentBody).page_size, 100);
      assert.equal(rows[0].link, undefined, "non-https Notion link dropped");
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("validates Drive ISO dates and non-string parents", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const env = {
      DRIVE_SEARCH_SA_KEY: JSON.stringify({
        client_email: "sa@example.test",
        private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
      }),
    } as unknown as Env;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "tok" });
      if (u.includes("mimeType+%3D")) return Response.json({ files: [] });
      return Response.json({ files: [{ id: "f1", name: "Bad parent", parents: [12345] }] });
    }) as typeof fetch;
    try {
      await assert.rejects(
        () => searchDriveDirect(env, { query: "x", limit: 5, since: "2026-01-01' or name contains 'y" }),
        /invalid since date/,
      );
      const rows = await searchDriveDirect(env, { query: "x", limit: 5, since: null });
      assert.deepEqual(rows, []);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("supports opt-in read-only GitHub issues/PRs fallback with strict exclusions and scope stripping", async () => {
    const realFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.startsWith("https://pc.example.test/")) return new Response("down", { status: 530 });
      if (url.startsWith("https://api.github.com/search/issues?")) {
        if (decodeURIComponent(url).includes("is:pull-request")) return Response.json({ items: [] });
        return Response.json({
          items: [
            {
              id: 1,
              number: 42,
              title: "Fix cache",
              body: "routine",
              url: "https://api.github.com/repos/BigSimmo/edge-platform/issues/42",
              repository_url: "https://api.github.com/repos/BigSimmo/edge-platform",
              html_url: "https://github.com/BigSimmo/edge-platform/pull/42",
              updated_at: "2026-12-20T00:00:00Z",
            },
            {
              id: 2,
              number: 9,
              title: "Excluded repo",
              body: "x",
              url: "https://api.github.com/repos/BigSimmo/PsychSift/issues/9",
              repository_url: "https://api.github.com/repos/BigSimmo/PsychSift",
              html_url: "https://github.com/BigSimmo/PsychSift/issues/9",
            },
            {
              id: 3,
              number: 10,
              title: "Other org",
              body: "x",
              url: "https://api.github.com/repos/OtherOrg/demo/issues/10",
              repository_url: "https://api.github.com/repos/OtherOrg/demo",
              html_url: "https://github.com/OtherOrg/demo/issues/10",
            },
            {
              id: 4,
              number: 11,
              title: "Patient leak",
              body: "UMRN A1234567 Patient: Jane Citizen",
              url: "https://api.github.com/repos/BigSimmo/edge-platform/issues/11",
              repository_url: "https://api.github.com/repos/BigSimmo/edge-platform",
              html_url: "https://github.com/BigSimmo/edge-platform/issues/11",
            },
            {
              id: 5,
              number: 12,
              title: "Spoofed html_url",
              body: "x",
              url: "https://api.github.com/repos/BigSimmo/edge-platform/issues/12",
              repository_url: "https://api.github.com/repos/BigSimmo/PsychSift",
              html_url: "https://github.com/BigSimmo/edge-platform/issues/12",
            },
            {
              id: 6,
              number: 13,
              title: "Late patient leak",
              body: `${"x".repeat(4200)} UMRN A7654321 Patient: John Sample`,
              url: "https://api.github.com/repos/BigSimmo/edge-platform/issues/13",
              repository_url: "https://api.github.com/repos/BigSimmo/edge-platform",
              html_url: "https://github.com/BigSimmo/edge-platform/issues/13",
            },
          ],
        });
      }
      throw new Error(`unexpected ${url}`);
    }) as typeof fetch;
    try {
      const env = {
        OAUTH_KV: memKV(),
        HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
        MAIL_MCP_URL: "https://pc.example.test",
        MAIL_MCP_TOKEN: "pc-tok",
        SS_GITHUB_RULES_READ_TOKEN: { get: async () => "gh-fixture-token" },
      } as unknown as Env;
      const out = await runSearchEverywhere(
        env,
        { query: "cache (repo:BigSimmo/PsychSift) org:OtherOrg", sources: ["github"] },
        { client: "dot-search", audit: () => {}, ...buildCloudSearchAdapters(env) },
      );
      assert.equal(out.sources.github.status, "ok");
      assert.equal(out.sources.github.count, 3);
      assert.equal(out.dropped.patient, 0);
      assert.equal(out.results[0].title, "BigSimmo/edge-platform#42 Fix cache");
      assert.ok(!JSON.stringify(out).includes("A1234567"));
      assert.ok(!JSON.stringify(out).includes("A7654321"));
      assert.ok(JSON.stringify(out.results).includes("[patient number hidden]"));
      const q = new URL(seenUrls.find((u) => u.includes("api.github.com"))!).searchParams.get("q") ?? "";
      assert.ok(q.includes("org:BigSimmo"));
      assert.ok(q.includes("-repo:BigSimmo/PsychSift"));
      assert.ok(!q.includes("org:OtherOrg"));
      assert.ok(!q.includes("(repo:"));

      // Unconfigured token makes zero GitHub calls.
      seenUrls.length = 0;
      const unconf = {
        OAUTH_KV: memKV(),
        HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
        MAIL_MCP_URL: "https://pc.example.test",
        MAIL_MCP_TOKEN: "pc-tok",
      } as unknown as Env;
      const outUnconf = await runSearchEverywhere(
        unconf,
        { query: "cache", sources: ["github"] },
        { client: "dot-search", audit: () => {}, ...buildCloudSearchAdapters(unconf) },
      );
      assert.equal(outUnconf.sources.github.status, "unavailable");
      assert.match(outUnconf.sources.github.reason ?? "", /GITHUB_RULES_READ_TOKEN/);
      assert.ok(seenUrls.every((u) => !u.includes("api.github.com")));

      // 0 matches on direct route reports unavailable (not ok:0) for non-owner.
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        if (String(input).startsWith("https://pc.example.test/")) return new Response("down", { status: 530 });
        return Response.json({ items: [] });
      }) as typeof fetch;
      const empty = await runSearchEverywhere(
        env,
        { query: "nothing", sources: ["github"] },
        { client: "dot-search", audit: () => {}, ...buildCloudSearchAdapters(env) },
      );
      assert.equal(empty.sources.github.status, "unavailable");

      // ESTOP stops direct GitHub route before calling GitHub.
      const stoppedEnv = { ...env, OAUTH_KV: memKV() } as unknown as Env;
      await setGlobalEstop(stoppedEnv, { setBy: "test", source: "cli" });
      let ghCalled = false;
      globalThis.fetch = (async () => { ghCalled = true; return Response.json({ items: [] }); }) as typeof fetch;
      const stopped = await runSearchEverywhere(
        stoppedEnv,
        { query: "cache", sources: ["github"] },
        { client: "dot-search", audit: () => {}, ...buildCloudSearchAdapters(stoppedEnv) },
      );
      assert.equal(stopped.estop, true);
      assert.equal(ghCalled, false);

      // Direct call with unset token throws.
      await assert.rejects(() => searchGithubDirect({} as Env, { query: "x", limit: 5, since: null }), /not configured/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("retires notes/crosswalk cleanly and closes isAllowedGithubResult bypasses", async () => {
    assert.match(SEARCH_EXCLUSIONS.sources.notes, /^Retired/);
    assert.match(SEARCH_EXCLUSIONS.sources.crosswalk, /^Retired/);
    assert.equal((PC_DOOR_SOURCES as readonly string[]).includes("notes"), false);
    assert.equal((PC_DOOR_SOURCES as readonly string[]).includes("crosswalk"), false);
    assert.equal(isAllowedGithubResult({ url: "https://github.com/BigSimmo/PsychSift.git/issues/1" }), false);
    assert.equal(isAllowedGithubResult({ url: "https://github.com/BigSimmo/Psych%53ift/issues/1" }), false);
    assert.equal(
      isAllowedGithubResult({ url: "https://github.com/BigSimmo/demo/issues/1", link: "https://github.com/BigSimmo/PsychSift/issues/1" }),
      false,
    );

    const env = { OAUTH_KV: memKV(), MAIL_MCP_URL: "https://pc.example.test", MAIL_MCP_TOKEN: "t" } as unknown as Env;
    const { adapters, unavailable } = buildCloudSearchAdapters(env);
    assert.equal(adapters.notes, undefined);
    assert.equal(adapters.crosswalk, undefined);
    assert.match(unavailable.notes ?? "", /supermemory/i);
    assert.match(unavailable.crosswalk ?? "", /paperclip/i);
    assert.doesNotMatch(unavailable.notes ?? "", /crosswalk/i);
    assert.doesNotMatch(unavailable.crosswalk ?? "", /crosswalk/i);
    assert.ok(MAX_SEARCH_RESPONSE_BYTES >= 1024 * 1024);
  });

  it("accepts mixed-case Application/JSON content-type in handleHubSearch", async () => {
    const req = new Request("https://hub.example.test/hub-api/search", {
      method: "POST",
      headers: { "content-type": "Application/JSON; charset=utf-8" },
      body: JSON.stringify({ query: "test" }),
    });
    const res = await handleHubSearch(req, {} as Env);
    assert.equal(res.status, 401);
  });
});

describe("MCP, browser, workflow, watchers, voice, email, dependencyWatch hardening", () => {
  it("hardens getAiGatewayInfo, tool descriptions/schema, mail_outlook_search, and MCP request size limit", async () => {
    const info = getAiGatewayInfo({ CF_ACCOUNT_ID: "  ", AI_GATEWAY_ID: "" } as Env);
    assert.equal(info.accountId, "unconfigured");
    assert.equal(info.gatewayId, "josh-ai-gateway");
    assert.equal(info.chatCompletionsEndpoint, "https://gateway.ai.cloudflare.com/v1/unconfigured/josh-ai-gateway/compat/chat/completions");
    assert.deepEqual(info.dynamicRoutes, ["dynamic/non-clinical-default", "dynamic/non-clinical-fallback-probe"]);
    assert.equal(info.scope, "non-clinical only");

    const env = {
      EDGE_HUB_TOKEN: "mcp-tok",
      OAUTH_KV: memKV(),
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
      MAIL_MCP_URL: "https://mail.example.test",
      MAIL_MCP_TOKEN: "mail-tok",
    } as unknown as Env;
    const listResp = await handleMcp(
      new Request("https://edge.example.test/mcp", {
        method: "POST",
        headers: { authorization: "Bearer mcp-tok", "x-edge-client-id": "openclaw", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      env,
    );
    const listJson = (await listResp.json()) as { result: { tools: Array<{ name: string; description: string; inputSchema: { properties: Record<string, { maximum?: number }> } }> } };
    const mon = listJson.result.tools.find((t) => t.name === "edge_monitor_check")!;
    assert.doesNotMatch(mon.description, /crosswalk/i);
    const wf = listJson.result.tools.find((t) => t.name === "edge_workflow_start")!;
    assert.equal(wf.inputSchema.properties.maxAttempts.maximum, 5);

    // Oversized MCP request returns HTTP 413.
    const bigReq = new Request("https://edge.example.test/mcp", {
      method: "POST",
      headers: { authorization: "Bearer mcp-tok", "content-type": "application/json" },
      body: "a".repeat(7_500_010),
    });
    const bigResp = await handleMcp(bigReq, env);
    assert.equal(bigResp.status, 413);

    // mail_outlook_search sanitizes body and clamps limit.
    const realFetch = globalThis.fetch;
    let mailBody = "";
    globalThis.fetch = (async (_u: RequestInfo | URL, init?: RequestInit) => {
      mailBody = String(init?.body ?? "");
      return Response.json({ results: [] });
    }) as typeof fetch;
    try {
      const ok = await handleMcp(
        new Request("https://edge.example.test/mcp", {
          method: "POST",
          headers: { authorization: "Bearer mcp-tok", "x-edge-client-id": "openclaw", "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "mail_outlook_search", arguments: { query: "  roster  ", limit: 999, extra: "drop-me" } },
          }),
        }),
        env,
      );
      assert.equal(ok.status, 200);
      assert.deepEqual(JSON.parse(mailBody), { query: "roster", limit: 25 });
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("redacts browser errors and rejects oversized browser responses", async () => {
    let cancelled = false;
    const fakeSecret = ["sk", "proj", "browserSecret1234567890"].join("-");
    const envErr = {
      BROWSER: {
        quickAction: async () => new Response(`fail ${fakeSecret}`, { status: 500 }),
      },
    } as unknown as Env;
    const errResp = await runBrowserAction(envErr, "markdown", "https://example.com");
    const errText = await errResp.text();
    assert.equal(errResp.status, 500);
    assert.ok(!errText.includes(fakeSecret));

    const envBig = {
      BROWSER: {
        quickAction: async () => streamResponse(512 * 1024, 10, { onCancel: () => { cancelled = true; }, contentType: "text/plain" }),
      },
    } as unknown as Env;
    const bigResp = await runBrowserAction(envBig, "content", "https://example.com");
    assert.equal(bigResp.status, 502);
    assert.equal(cancelled, true);

    await assert.rejects(() => renderMarkdownText(envErr, "https://example.com"), (err: Error) => !err.message.includes(fakeSecret));
  });

  it("workflow rejects unknown kinds, hides patient numbers in scraped pages, and stops on ESTOP", async () => {
    const step = { do: async (_name: string, _optsOrFn: unknown, maybeFn?: () => Promise<unknown>) => (maybeFn ? maybeFn() : (_optsOrFn as () => Promise<unknown>)()), sleep: async () => {} };
    const enqueued: Array<{ title: string; body: string }> = [];
    const env = {
      OAUTH_KV: memKV(),
      HUB_STATE: {
        idFromName: () => "p",
        get: () => ({
          recentStop: async () => null,
          enqueueItem: async (item: { title: string; body: string }) => { enqueued.push(item); return item; },
        }),
      },
      BROWSER: { quickAction: async () => Response.json({ result: "UMRN A1234567 Patient: Jane Citizen" }) },
    } as unknown as Env;
    const wf = new (EdgeJobWorkflow as unknown as new (ctx: unknown, env: Env) => { run: (e: unknown, s: unknown) => Promise<unknown> })({}, env);
    await assert.rejects(() => wf.run({ instanceId: "i0", payload: { kind: "unknown" } }, step), /Unknown workflow kind/);

    await wf.run({ instanceId: "i1", payload: { kind: "url-research", urls: ["https://example.com/a"], title: "Patient: Jane Citizen UMRN A1234567" } }, step);
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].title, "Patient: Jane Citizen UMRN [patient number hidden]");
    assert.match(enqueued[0].body, /UMRN \[patient number hidden\] Patient: Jane Citizen/);
    assert.ok(!JSON.stringify(enqueued).includes("A1234567"));

    await setGlobalEstop(env, { setBy: "test", source: "cli" });
    const out = await wf.run({ instanceId: "i2", payload: { kind: "inbox-deliver", maxAttempts: 3 } }, step) as { stopped?: boolean; attempts: number };
    assert.equal(out.stopped, true);
    assert.equal(out.attempts, 1);

    // Replay semantics: step.do returns cached serialized result without invoking callback -> no sleep/retry.
    let sleeps = 0;
    const replayStep = {
      do: async () => ({ healthy: false, checked: 0, delivered: 0, failed: 0, stopped: true }),
      sleep: async () => { sleeps += 1; },
    };
    const replayInbox = await wf.run({ instanceId: "i3", payload: { kind: "inbox-deliver", maxAttempts: 3 } }, replayStep) as { stopped?: boolean; attempts: number };
    const replayCmd = await wf.run({ instanceId: "i4", payload: { kind: "pc-cmd-deliver", maxAttempts: 3 } }, replayStep) as { stopped?: boolean; attempts: number };
    assert.deepEqual([replayInbox.stopped, replayInbox.attempts], [true, 1]);
    assert.deepEqual([replayCmd.stopped, replayCmd.attempts], [true, 1]);
    assert.equal(sleeps, 0);
  });

  it("watchers cancel non-ok bodies, reject oversized HTML, and reject unsafe URLs", async () => {
    const db = memD1();
    await db.exec("CREATE TABLE IF NOT EXISTS watcher_snapshots (id TEXT PRIMARY KEY, name TEXT, url TEXT, last_checked_at TEXT, last_changed_at TEXT, content_sha256 TEXT, last_status INTEGER, last_error TEXT, snippet TEXT)");
    await db.prepare("INSERT INTO watcher_snapshots (id, name, url) VALUES (?, ?, ?)").bind("w1", "Test", "https://example.com/big").run();
    await db.prepare("INSERT INTO watcher_snapshots (id, name, url) VALUES (?, ?, ?)").bind("w2", "Bad", "http://127.0.0.1/secret").run();
    await db.prepare("INSERT INTO watcher_snapshots (id, name, url) VALUES (?, ?, ?)").bind("w3", "Err", "https://example.com/err").run();
    const cancelled: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.endsWith("/big")) return streamResponse(512 * 1024, 10, { onCancel: () => cancelled.push("big"), contentType: "text/html" });
      if (u.endsWith("/err")) return streamResponse(1024, 1, { status: 503, onCancel: () => cancelled.push("err"), contentType: "text/html" });
      throw new Error(`unexpected ${u}`);
    }) as typeof fetch;
    try {
      const env = { OPS_DB: db } as unknown as Env;
      const res = await checkWatchers(env, { ids: ["w1", "w2", "w3"], notify: false });
      assert.equal(res.results.find((r) => r.id === "w1")?.error, "response too large");
      assert.match(res.results.find((r) => r.id === "w2")?.error ?? "", /Blocked/);
      assert.equal(res.results.find((r) => r.id === "w3")?.error, "HTTP 503");
      assert.deepEqual(cancelled.sort(), ["big", "err"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("voice hides the patient number in Whisper error details", async () => {
    const env = {
      AI: {
        run: async () => {
          throw new Error("Upstream error mentioning Patient: Jane Citizen UMRN A1234567");
        },
      },
    } as unknown as Env;
    const res = await transcribeAndStructureVoice(env, "AAAA");
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 502);
      assert.equal(res.detail, "Upstream error mentioning Patient: Jane Citizen UMRN [patient number hidden]");
    }
  });

  it("email decodes 3-level nested multipart and cancels raw streams past 64 KiB", async () => {
    const nested = [
      'Content-Type: multipart/mixed; boundary="outer"',
      "",
      "--outer",
      'Content-Type: multipart/related; boundary="mid"',
      "",
      "--mid",
      'Content-Type: multipart/alternative; boundary="inner"',
      "",
      "--inner",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Service outage detected on node-2",
      "--inner--",
      "--mid--",
      "--outer--",
    ].join("\r\n");
    assert.match(extractPlainTextFromRawEmail(nested), /Service outage detected on node-2/);

    let cancelled = false;
    const raw = streamResponse(32 * 1024, 10, { onCancel: () => { cancelled = true; }, contentType: "message/rfc822" }).body!;
    const msg = {
      from: "alerts@example.com",
      to: "edge@example.com",
      headers: new Headers({ subject: "Weekly status" }),
      raw,
      setReject() {},
    } as unknown as ForwardableEmailMessage;
    const env = {
      OAUTH_KV: memKV(),
      HUB_STATE: { idFromName: () => "p", get: () => ({ recordEmailEvent: async () => {} }) },
    } as unknown as Env;
    await handleIncomingEmail(msg, env);
    assert.equal(cancelled, true);
  });

  it("email handles folded, missing, empty, absent, and truncated MIME boundaries without dropping body text", async () => {
    // 1. Folded boundary with newline between `=` and quoted value.
    const foldedEq = [
      "Content-Type: multipart/mixed; boundary=",
      ' "outer"',
      "",
      "--outer",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Folded equals outage alert",
      "--outer--",
    ].join("\r\n");
    assert.equal(extractPlainTextFromRawEmail(foldedEq), "Folded equals outage alert");

    // 2. Tab-folded Content-Type boundary line + folded base64 CTE.
    const tabFolded = [
      "Content-Type: multipart/mixed;",
      '\tboundary="outer"',
      "",
      "--outer",
      "Content-Type: text/plain;",
      "\tcharset=utf-8",
      "Content-Transfer-Encoding:",
      " base64",
      "",
      btoa("Tab folded base64 alert"),
      "--outer--",
    ].join("\r\n");
    assert.equal(extractPlainTextFromRawEmail(tabFolded), "Tab folded base64 alert");

    // 3. Nested multipart with folded boundaries and boundary prefix collision (`outer` vs `outer-inner`).
    const nestedFolded = [
      "Content-Type:",
      " multipart/mixed;",
      " boundary=outer;",
      " charset=utf-8",
      "",
      "--outer",
      "Content-Type: multipart/related;",
      "\tboundary=",
      '\t"outer-inner"',
      "",
      "--outer-inner",
      "Content-Type: multipart/alternative",
      "",
      "Nested child missing boundary survives",
      "--outer-inner--",
      "--outer--",
    ].join("\r\n");
    assert.match(extractPlainTextFromRawEmail(nestedFolded), /Nested child missing boundary survives/);

    // 4. Missing boundary parameter does not recurse or drop body to "".
    const missingBoundary = [
      "Content-Type: multipart/mixed",
      "",
      "First paragraph outage detail",
      "",
      "Second paragraph kept",
    ].join("\r\n");
    assert.equal(extractPlainTextFromRawEmail(missingBoundary), "First paragraph outage detail Second paragraph kept");

    // 5. Empty and whitespace-only boundaries do not drop body to "".
    for (const param of ['boundary=""', 'boundary="   "']) {
      const emptyBoundary = [
        `Content-Type: multipart/mixed; ${param}`,
        "",
        "Body survives empty boundary",
      ].join("\r\n");
      assert.equal(extractPlainTextFromRawEmail(emptyBoundary), "Body survives empty boundary", param);
    }

    // 6. Boundary absent from body or only appearing inline does not drop first paragraph as fake headers.
    const absentBoundary = [
      'Content-Type: multipart/mixed; boundary="never-appears"',
      "",
      "First line with --never-appears-inline",
      "",
      "Second paragraph intact",
    ].join("\r\n");
    assert.equal(
      extractPlainTextFromRawEmail(absentBoundary),
      "First line with --never-appears-inline Second paragraph intact",
    );

    // 7. Closing-only delimiter does not recurse or return empty when fallback text exists.
    const closingOnly = [
      'Content-Type: multipart/mixed; boundary="onlyclose"',
      "",
      "Preamble kept when only closing marker exists",
      "--onlyclose--",
    ].join("\r\n");
    assert.match(extractPlainTextFromRawEmail(closingOnly), /Preamble kept when only closing marker exists/);

    // 8. Truncated multipart body missing closing delimiter still decodes available part.
    const truncated = [
      'Content-Type: multipart/mixed; boundary="cut"',
      "",
      "--cut",
      "Content-Type: text/plain",
      "",
      "Truncated stream alert preserved",
    ].join("\r\n");
    assert.equal(extractPlainTextFromRawEmail(truncated), "Truncated stream alert preserved");

    // 9. Unrelated header containing boundary= is ignored.
    const decoyHeader = [
      'Subject: see boundary="decoy"',
      "Content-Type: text/plain",
      "",
      "Keep text before --decoy inline",
      "",
      "Keep text after",
    ].join("\r\n");
    assert.equal(extractPlainTextFromRawEmail(decoyHeader), "Keep text before --decoy inline Keep text after");

    // 10. Depth >= 3 returns stripped fallback text instead of "" or infinite recursion.
    const deep4 = [
      'Content-Type: multipart/mixed; boundary="d1"',
      "",
      "--d1",
      'Content-Type: multipart/mixed; boundary="d2"',
      "",
      "--d2",
      'Content-Type: multipart/mixed; boundary="d3"',
      "",
      "--d3",
      'Content-Type: multipart/mixed; boundary="d4"',
      "",
      "--d4",
      "Content-Type: text/plain",
      "",
      "Deep level four text survives",
      "--d4--",
      "--d3--",
      "--d2--",
      "--d1--",
    ].join("\r\n");
    assert.match(extractPlainTextFromRawEmail(deep4), /Deep level four text survives/);

    // 11. End-to-end: folded boundary body still reaches the patient-number filter in handleIncomingEmail.
    const clinicalRaw = [
      "Content-Type: multipart/mixed; boundary=",
      ' "outer"',
      "",
      "--outer",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Patient: Jane Citizen UMRN A1234567",
      "--outer--",
    ].join("\r\n");
    let rejected = "";
    const msg = {
      from: "alerts@example.com",
      to: "edge@example.com",
      headers: new Headers({ subject: "Alert: backup check" }),
      raw: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(clinicalRaw));
          controller.close();
        },
      }),
      setReject(reason: string) {
        rejected = reason;
      },
    } as unknown as ForwardableEmailMessage;
    const saved: unknown[] = [];
    const env = {
      OAUTH_KV: memKV(),
      HUB_STATE: { idFromName: () => "p", get: () => ({ recordEmailEvent: async (ev: unknown) => { saved.push(ev); } }) },
      INTAKE_QUEUE: { send: async (m: unknown) => { saved.push(m); } },
    } as unknown as Env;
    const result = await handleIncomingEmail(msg, env);
    assert.equal(result.accepted, true);
    assert.equal(rejected, "");
    assert.match(JSON.stringify(saved), /\[patient number hidden\]/);
    assert.doesNotMatch(JSON.stringify([result, saved]), /A1234567/);
  });

  it("email resists boundary DoS, smuggling, duplicates, EOF stripping, preamble/epilogue, and headerless parts", async () => {
    const phi = "Patient: Jane Citizen UMRN A1234567";
    const phiB64 = btoa(phi);
    const sendEmail = async (rawBody: string, subject = "Alert: backup check") => {
      let rejected = "";
      const saved: unknown[] = [];
      const msg = {
        from: "alerts@example.com",
        to: "edge@example.com",
        headers: new Headers({ subject }),
        raw: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(rawBody));
            controller.close();
          },
        }),
        setReject(reason: string) {
          rejected = reason;
        },
      } as unknown as ForwardableEmailMessage;
      const env = {
        OAUTH_KV: memKV(),
        HUB_STATE: { idFromName: () => "p", get: () => ({ recordEmailEvent: async (ev: unknown) => { saved.push(ev); } }) },
        INTAKE_QUEUE: { send: async (m: unknown) => { saved.push(m); } },
      } as unknown as Env;
      const result = await handleIncomingEmail(msg, env);
      return { result, rejected, stored: JSON.stringify([result, saved]) };
    };
    // The parser must still reach the number; it then goes through with the number hidden, never in the clear.
    const leaks: string[] = [];
    const assertMasked = async (label: string, rawBody: string) => {
      const extracted = extractPlainTextFromRawEmail(rawBody);
      assert.match(extracted, /A1234567|2123456789/, label);
      const { result, rejected, stored } = await sendEmail(rawBody);
      assert.equal(result.accepted, true, label);
      assert.equal(rejected, "", label);
      // Collected and asserted at the end, so that every case above and below still runs.
      if (/A1234567|2123456789/.test(stored)) leaks.push(`plain: ${label}`);
      // A number past the 3,500-character body cut is not carried at all.
      if (extracted.search(/A1234567|2123456789/) < 3000 && !/\[(patient|Medicare) number hidden\]/.test(stored)) leaks.push(`no mask: ${label}`);
    };

    // 1. Oversized boundaries (20000, 32766, 60000; closed & unclosed) never throw SyntaxError and stay linear.
    for (const n of [20000, 32766, 60000]) {
      const b = "a".repeat(n);
      for (const closed of [true, false]) {
        const header = `Content-Type: multipart/mixed; boundary="${b}${closed ? '"' : ""}`;
        const unmatched = `${header}\r\n\r\nPatient John Smith Medicare 2123456789`;
        const t0 = performance.now();
        const out = extractPlainTextFromRawEmail(unmatched);
        const elapsed = performance.now() - t0;
        assert.match(out, /Medicare 2123456789/, `n=${n} closed=${closed}`);
        assert.ok(elapsed < 100, `unmatched n=${n} closed=${closed} took ${elapsed.toFixed(2)}ms`);
      }
      const matched = `Content-Type: multipart/mixed; boundary="${b}"\r\n\r\n--${b}\r\nContent-Type: text/plain\r\n\r\nok\r\n--${b}--`;
      const t1 = performance.now();
      assert.equal(extractPlainTextFromRawEmail(matched), "ok", `matched n=${n}`);
      assert.ok(performance.now() - t1 < 100, `matched n=${n} exceeded 100ms`);
    }

    // 2. Prefix-line adversarial fixture stays line-anchored O(N) (marker placed before 64 KiB flood due to 16,000-char slice).
    const prefixBoundary = "a".repeat(2000);
    const prefixBody = `Medicare 2123456789\n${`--${"a".repeat(1999)}!\n`.repeat(32)}`;
    const prefixRaw = `Content-Type: multipart/mixed; boundary="${prefixBoundary}"\r\n\r\n${prefixBody}`;
    const tPrefix = performance.now();
    const prefixOut = extractPlainTextFromRawEmail(prefixRaw);
    assert.match(prefixOut, /^Medicare 2123456789 /);
    assert.equal(prefixOut.length, 16000);
    assert.ok(performance.now() - tPrefix < 50, "prefix-line scan exceeded 50ms");

    // 3. Duplicate-boundary flood: 2000 fake + 1 real, and 1000 matching lines.
    const fakeParams = Array.from({ length: 2000 }, (_, i) => `boundary="fake${i}"`).join("; ");
    const flood2000 = [
      `Content-Type: multipart/mixed; ${fakeParams}; boundary="real"`,
      "",
      "--real",
      "Content-Type: text/plain",
      "Content-Transfer-Encoding: base64",
      "",
      phiB64,
      "--real--",
    ].join("\r\n");
    const tFlood1 = performance.now();
    await assertMasked("2000 fake + 1 real boundary flood", flood2000);
    assert.ok(performance.now() - tFlood1 < 250, "2000 fake boundary flood too slow");

    const matchParams = Array.from({ length: 1000 }, (_, i) => `boundary="f${i}"`).join("; ");
    const matchLines = Array.from({ length: 999 }, (_, i) => `--f${i}`).join("\r\n");
    const flood1000 = [
      `Content-Type: multipart/mixed; ${matchParams}`,
      "",
      matchLines,
      "--f999",
      "Content-Type: text/plain",
      "Content-Transfer-Encoding: base64",
      "",
      phiB64,
      "--f999--",
    ].join("\r\n");
    const tFlood2 = performance.now();
    await assertMasked("1000 matching boundary flood", flood1000);
    assert.ok(performance.now() - tFlood2 < 250, "1000 matching boundary flood too slow");

    // 4. Quoted-param smuggling (plain & base64), escaped quote, escaped backslash, quote inside boundary.
    for (const [label, ctHeader, bName] of [
      ["quoted decoy", 'Content-Type: multipart/mixed; name="x; boundary=decoy; y"; boundary="real"', "real"],
      ["escaped quote in name", 'Content-Type: multipart/mixed; name="x\\"; boundary=decoy"; boundary="real"', "real"],
      ["escaped backslash in name", 'Content-Type: multipart/mixed; name="x\\\\"; boundary="real"', "real"],
      ["escaped quote in boundary", 'Content-Type: multipart/mixed; boundary="foo\\"bar"', 'foo"bar'],
    ] as const) {
      await assertMasked(
        `${label} (base64)`,
        [
          ctHeader,
          "",
          "--decoy",
          "Content-Type: text/plain",
          "",
          "DECOY BODY",
          "--decoy--",
          `--${bName}`,
          "Content-Type: text/plain",
          "Content-Transfer-Encoding: base64",
          "",
          phiB64,
          `--${bName}--`,
        ].join("\r\n"),
      );
    }
    await assertMasked(
      "quoted decoy (plain)",
      [
        'Content-Type: multipart/mixed; name="x; boundary=fake; y"; boundary="real"',
        "",
        "--fake",
        "Content-Type: text/plain",
        "",
        "Alert ok",
        "--fake--",
        "--real",
        "Content-Type: text/plain",
        "",
        phi,
        "--real--",
      ].join("\r\n"),
    );

    // 5. Unclosed quotes (with and without semicolon).
    for (const [label, header] of [
      ["unclosed quote", 'Content-Type: multipart/mixed; boundary="abc'],
      ["unclosed quote w/ semi", 'Content-Type: multipart/mixed; boundary="abc; charset=utf-8'],
    ] as const) {
      await assertMasked(
        label,
        [
          header,
          "",
          "--abc",
          "Content-Type: text/plain",
          "Content-Transfer-Encoding: base64",
          "",
          phiB64,
          "--abc--",
        ].join("\r\n"),
      );
    }

    // 6. Duplicate Content-Type (top-level & nested after application/pdf) and duplicate boundary=.
    await assertMasked(
      "duplicate top-level Content-Type",
      [
        "Content-Type: text/plain",
        'Content-Type: multipart/mixed; boundary="real"',
        "",
        "--real",
        "Content-Type: text/plain",
        "Content-Transfer-Encoding: base64",
        "",
        phiB64,
        "--real--",
      ].join("\r\n"),
    );
    await assertMasked(
      "duplicate nested Content-Type after application/pdf",
      [
        'Content-Type: multipart/mixed; boundary="o"',
        "",
        "--o",
        "Content-Type: application/pdf",
        'Content-Type: multipart/mixed; boundary="i"',
        "",
        "--i",
        "Content-Type: text/plain",
        "Content-Transfer-Encoding: base64",
        "",
        phiB64,
        "--i--",
        "--o--",
      ].join("\r\n"),
    );
    await assertMasked(
      "duplicate boundary= (benign foo, base64 PHI bar)",
      [
        'Content-Type: multipart/mixed; boundary="foo"; boundary="bar"',
        "",
        "--foo",
        "Content-Type: text/plain",
        "",
        "benign notice",
        "--foo--",
        "--bar",
        "Content-Type: text/plain",
        "Content-Transfer-Encoding: base64",
        "",
        phiB64,
        "--bar--",
      ].join("\r\n"),
    );

    // 7. RFC 2231 boundary*=, continuation boundary*0*= / *1*=, unquoted comment, malformed %ZZ.
    for (const [label, header, bName] of [
      ["RFC 2231 single", "Content-Type: multipart/mixed; boundary*=utf-8''my%2Dbound", "my-bound"],
      ["RFC 2231 continuation", "Content-Type: multipart/mixed; boundary*0*=utf-8''my%2D; boundary*1*=bound", "my-bound"],
      ["unquoted trailing comment", "Content-Type: multipart/mixed; boundary=abc (comment)", "abc"],
    ] as const) {
      await assertMasked(
        label,
        [
          header,
          "",
          `--${bName}`,
          "Content-Type: text/plain",
          "Content-Transfer-Encoding: base64",
          "",
          phiB64,
          `--${bName}--`,
        ].join("\r\n"),
      );
    }
    assert.match(
      extractPlainTextFromRawEmail("Content-Type: multipart/mixed; boundary*=utf-8''%ZZ\r\n\r\nMalformed keeps body"),
      /Malformed keeps body/,
    );

    // 8. EOF and CRLF -- lines preserved on text/plain (plain & base64) and missing-boundary fallback.
    await assertMasked("EOF --Medicare on text/plain", "Content-Type: text/plain\r\n\r\n--Patient: Jane Citizen Medicare 2123456789");
    await assertMasked("EOF --Patient on text/plain", `Content-Type: text/plain\r\n\r\n--${phi}`);
    await assertMasked(
      "base64 EOF --Medicare on text/plain",
      `Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${btoa("--Patient: Jane Citizen Medicare 2123456789")}`,
    );
    await assertMasked(
      "CRLF --Medicare on missing-boundary multipart",
      "Content-Type: multipart/mixed\r\n\r\n--Patient: Jane Citizen Medicare 2123456789\r\nAll fine",
    );
    assert.equal(
      extractPlainTextFromRawEmail("Content-Type: text/plain\r\n\r\nPlease run:\r\n--force\r\n---\r\n-- \r\nBest regards"),
      "Please run: --force --- -- Best regards",
    );

    // 9. Crafted boundary="Patient: Jane Citizen Medicare 2123456789" closing-only fallback never strips the line.
    await assertMasked(
      "crafted boundary closing-only fallback",
      'Content-Type: multipart/mixed; boundary="Patient: Jane Citizen Medicare 2123456789"\r\n\r\n--Patient: Jane Citizen Medicare 2123456789--',
    );

    // 10. Multipart preamble (2-paragraph) and epilogue PHI survive.
    await assertMasked(
      "2-paragraph preamble PHI",
      [
        'Content-Type: multipart/mixed; boundary="o"',
        "",
        "Paragraph one: Patient: Jane Citizen Medicare 2123456789",
        "",
        "Paragraph two preamble",
        "--o",
        "Content-Type: text/plain",
        "",
        "Error: benign part",
        "--o--",
      ].join("\r\n"),
    );
    await assertMasked(
      "epilogue PHI",
      [
        'Content-Type: multipart/mixed; boundary="o"',
        "",
        "--o",
        "Content-Type: text/plain",
        "",
        "Error: benign part",
        "--o--",
        phi,
      ].join("\r\n"),
    );

    // 11. Headerless RFC 2046 two-paragraph parts (CRLF, LF, space-padded blank line).
    await assertMasked(
      "headerless 2-para CRLF",
      `Content-Type: multipart/mixed; boundary="o"\r\n\r\n--o\r\n\r\n${phi}\r\n\r\nNormal status ok\r\n--o--`,
    );
    await assertMasked(
      "headerless 2-para LF",
      `Content-Type: multipart/mixed; boundary="o"\n\n--o\n\n${phi}\n\nNormal status ok\n--o--`,
    );
    await assertMasked(
      "headerless 2-para space-padded blank line",
      `Content-Type: multipart/mixed; boundary="o"\r\n\r\n--o\r\n  \r\n${phi}\r\n\r\nNormal status ok\r\n--o--`,
    );

    // 12. Mixed case CONTENT-TYPE / Boundary with whitespace and trailing ';', plus boundary="--" closing "------".
    assert.equal(
      extractPlainTextFromRawEmail(
        [
          'CONTENT-TYPE: Multipart/Mixed ; Boundary = "AbC" ; ',
          "",
          "--AbC",
          "Content-Type: text/plain",
          "Content-Transfer-Encoding: base64",
          "",
          btoa("Mixed case ok"),
          "--AbC--",
        ].join("\r\n"),
      ),
      "Mixed case ok",
    );
    assert.equal(
      extractPlainTextFromRawEmail(
        [
          'Content-Type: multipart/mixed; boundary="--"',
          "",
          "----",
          "Content-Type: text/plain",
          "",
          "Double-dash boundary ok",
          "------",
        ].join("\r\n"),
      ),
      "Double-dash boundary ok",
    );

    // 13. Iteration 3: disjoint single-boundary sibling multiparts never exhaust split budget (31, 40, 50, 500 siblings).
    for (const count of [31, 40, 50, 500]) {
      const siblings = Array.from(
        { length: count },
        (_, i) => `--o\r\nContent-Type: multipart/mixed; boundary="d${i}"\r\n\r\n--d${i}\r\nok${i}\r\n--d${i}--`,
      ).join("\r\n");
      const rawSiblings = [
        'Content-Type: multipart/mixed; boundary="o"',
        "",
        siblings,
        "--o",
        'Content-Type: multipart/mixed; boundary="real"',
        "",
        "--real",
        "Content-Type: text/plain",
        "Content-Transfer-Encoding: base64",
        "",
        phiB64,
        "--real--",
        "--o--",
      ].join("\r\n");
      await assertMasked(`A8 ${count} nested siblings + base64 PHI`, rawSiblings);
    }
    const closingSiblings31 = Array.from(
      { length: 31 },
      (_, i) => `--o\r\nContent-Type: multipart/mixed; boundary="d${i}"\r\n\r\n--d${i}--`,
    ).join("\r\n");
    await assertMasked(
      "A8 31 closing-only nested siblings + base64 PHI",
      [
        'Content-Type: multipart/mixed; boundary="o"',
        "",
        closingSiblings31,
        "--o",
        'Content-Type: multipart/mixed; boundary="real"',
        "",
        "--real",
        "Content-Type: text/plain",
        "Content-Transfer-Encoding: base64",
        "",
        phiB64,
        "--real--",
        "--o--",
      ].join("\r\n"),
    );

    // 14. Iteration 3: multi-boundary single-pass split eliminates K-way amplification and keeps H23/budget_3x masked.
    const amp8Params = Array.from({ length: 8 }, (_, i) => `boundary="b${i}"`).join("; ");
    const amp8Raw = [
      `Content-Type: multipart/mixed; ${amp8Params}`,
      "",
      "--b0",
      "Content-Type: text/plain",
      "",
      `Alert ok ${"x".repeat(2000)}`,
      ...Array.from({ length: 7 }, (_, i) => `--b${i + 1}\r\nAlert ${i + 1}`),
      "--b0--",
    ].join("\r\n");
    const amp8Out = extractPlainTextFromRawEmail(amp8Raw);
    assert.ok(amp8Out.length <= amp8Raw.length, `expected bounded output <= ${amp8Raw.length}, got ${amp8Out.length}`);
    assert.match(amp8Out, /Alert ok/);

    const h23Params = Array.from({ length: 8 }, (_, i) => `boundary="o${i}"`).join("; ");
    const h23Nested = Array.from(
      { length: 25 },
      (_, i) => `--o0\r\nContent-Type: multipart/mixed; boundary="n${i}"\r\n\r\n--n${i}\r\nok${i}\r\n--n${i}--`,
    ).join("\r\n");
    const h23Raw = [
      `Content-Type: multipart/mixed; ${h23Params}`,
      "",
      ...Array.from({ length: 7 }, (_, i) => `--o${i + 1}\r\nx${i}`),
      h23Nested,
      "--o0",
      'Content-Type: multipart/mixed; boundary="n25"',
      "",
      "--n25",
      "Content-Type: text/plain",
      "Content-Transfer-Encoding: base64",
      "",
      phiB64,
      "--n25--",
      "--o0--",
    ].join("\r\n");
    await assertMasked("H23 8 outer + 26 nested siblings + base64 PHI", h23Raw);

    const dup8Group = (g: number) =>
      `--o\r\nContent-Type: multipart/mixed; ${Array.from({ length: 8 }, (_, i) => `boundary="g${g}_${i}"`).join("; ")}\r\n\r\n${Array.from({ length: 8 }, (_, i) => `--g${g}_${i}\r\nok`).join("\r\n")}\r\n--g${g}_0--`;
    const singles7 = Array.from(
      { length: 7 },
      (_, i) => `--o\r\nContent-Type: multipart/mixed; boundary="s${i}"\r\n\r\n--s${i}\r\nok\r\n--s${i}--`,
    ).join("\r\n");
    await assertMasked(
      "budget_3x_dup8_plus_7_singles_before_b64",
      [
        'Content-Type: multipart/mixed; boundary="o"',
        "",
        dup8Group(0),
        dup8Group(1),
        dup8Group(2),
        singles7,
        "--o",
        'Content-Type: multipart/mixed; boundary="evil"',
        "",
        "--evil",
        "Content-Type: text/plain",
        "Content-Transfer-Encoding: base64",
        "",
        phiB64,
        "--evil--",
        "--o--",
      ].join("\r\n"),
    );

    // 15. Iteration 3: splitOnAnyBoundary preserves 2-paragraph epilogue PHI, inter-closing text, and benign alert text.
    const params9 = [...Array.from({ length: 8 }, (_, i) => `boundary="f${i}"`), 'boundary="real"'].join("; ");
    const parts8 = Array.from({ length: 8 }, (_, i) => `--f${i}\r\nok${i}`).join("\r\n");
    await assertMasked(
      "9 boundaries 2-paragraph epilogue PHI",
      `Content-Type: multipart/mixed; ${params9}\r\n\r\n${parts8}\r\n--real\r\nContent-Type: text/plain\r\n\r\nAlert ok\r\n--real--\r\nPatient: Jane Citizen Medicare 2123456789\r\n\r\nFooter`,
    );
    await assertMasked(
      "9 boundaries inter-closing line 1 PHI",
      `Content-Type: multipart/mixed; ${params9}\r\n\r\n${Array.from({ length: 8 }, (_, i) => `--f${i}\r\nok${i}\r\n--f${i}--`).join("\r\n")}\r\nPatient: Jane Citizen Medicare 2123456789\r\n\r\nBenign note\r\n--real\r\nContent-Type: text/plain\r\n\r\nok\r\n--real--`,
    );
    assert.match(
      extractPlainTextFromRawEmail(
        `Content-Type: multipart/mixed; ${params9}\r\n\r\n${parts8}\r\n--real\r\nContent-Type: text/plain\r\n\r\nAlert ok\r\n--real--\r\nCRITICAL: db-primary down\r\n\r\nBenign footer`,
      ),
      /CRITICAL: db-primary down/,
    );
    await assertMasked(
      "boundary name collision a and a-- with epilogue",
      [
        'Content-Type: multipart/mixed; boundary="a"; boundary="a--"',
        "",
        "--a",
        "Content-Type: text/plain",
        "",
        "Alert ok",
        "--a--",
        "Patient: Jane Citizen Medicare 2123456789",
        "",
        "Footer",
      ].join("\r\n"),
    );
    await assertMasked(
      "boundary name collision a and a-- with base64 part",
      [
        'Content-Type: multipart/mixed; boundary="a"; boundary="a--"',
        "",
        "--a",
        "Content-Type: text/plain",
        "",
        "Alert ok",
        "--a--",
        "Content-Type: text/plain",
        "Content-Transfer-Encoding: base64",
        "",
        phiB64,
        "--a----",
        "Footer",
      ].join("\r\n"),
    );

    // 16. Iteration 3: earlier unclosed quote recovers trailing boundary= while well-formed quotes still hide decoys.
    for (const [label, header, bName, bodyPart] of [
      [
        "unclosed name + quoted boundary (base64)",
        'Content-Type: multipart/mixed; name="unclosed; boundary="evil2"',
        "evil2",
        `Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${phiB64}`,
      ],
      [
        "unclosed name + unquoted boundary (base64)",
        'Content-Type: multipart/mixed; name="unclosed; boundary=evil2b',
        "evil2b",
        `Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${phiB64}`,
      ],
      [
        "unclosed name with escaped quote + quoted boundary (base64)",
        'Content-Type: multipart/mixed; name="a\\"unclosed; boundary="evil2d"',
        "evil2d",
        `Content-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${phiB64}`,
      ],
      [
        "unclosed name + quoted boundary (quoted-printable)",
        'Content-Type: multipart/mixed; name="unclosed; boundary="evilqp"',
        "evilqp",
        "Content-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nPatient: Jane Citizen Med=69care 2123456789",
      ],
    ] as const) {
      await assertMasked(label, `${header}\r\n\r\n--${bName}\r\n${bodyPart}\r\n--${bName}--`);
    }
    const decoyMarker = "SYNTH_DECOY_NOT_DECODED_991";
    const decoyB64 = Buffer.from(decoyMarker).toString("base64");
    const wellFormedDecoyOut = extractPlainTextFromRawEmail(
      [
        'Content-Type: multipart/mixed; name="x; boundary=\\"fake\\"; y"; boundary="real"',
        "",
        "--fake",
        "Content-Type: text/plain",
        "Content-Transfer-Encoding: base64",
        "",
        decoyB64,
        "--fake--",
        "--real",
        "Content-Type: text/plain",
        "",
        "REAL_TEXT",
        "--real--",
      ].join("\r\n"),
    );
    assert.match(wellFormedDecoyOut, /REAL_TEXT/);
    assert.doesNotMatch(wellFormedDecoyOut, /SYNTH_DECOY_NOT_DECODED_991/);
    assert.match(wellFormedDecoyOut, /--fake/);

    // 17. Iteration 3: RFC 2231 UTF-16 surrogate pairs, split multi-byte continuations, and 64 KiB CPU ceiling.
    await assertMasked(
      "RFC 2231 UTF-16 surrogate pair emoji boundary",
      `Content-Type: multipart/mixed; boundary*=utf-8''foo😀bar\r\n\r\n--foo😀bar\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${phiB64}\r\n--foo😀bar--`,
    );
    await assertMasked(
      "RFC 2231 split multi-byte UTF-8 continuation (%C3 + %A9 -> é)",
      `Content-Type: multipart/mixed; boundary*0*=utf-8''b%C3; boundary*1*=%A9\r\n\r\n--bé\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${phiB64}\r\n--bé--`,
    );
    for (const [label, payload] of [
      ["64 KiB é", "é".repeat(32000)],
      ["64 KiB emoji", "😀".repeat(16000)],
    ] as const) {
      const rfcSlowInput = `Content-Type: multipart/mixed; boundary*=utf-8''${payload}\r\n\r\nhi`;
      const tRfc = performance.now();
      assert.equal(extractPlainTextFromRawEmail(rfcSlowInput), "hi", label);
      const rfcMs = performance.now() - tRfc;
      assert.ok(rfcMs < 50, `RFC 2231 ${label} took ${rfcMs.toFixed(2)}ms (expected < 50ms)`);
    }

    // 18. Iteration 3 & 4: preserve whitespace inside quoted and RFC 2231 boundaries (with trimmed fallback).
    for (const [label, header, openName, closeName] of [
      ['quoted trailing space boundary="abc "', 'Content-Type: multipart/mixed; boundary="abc "', "abc ", "abc "],
      ['quoted trailing tab boundary="abc\\t"', 'Content-Type: multipart/mixed; boundary="abc\t"', "abc\t", "abc\t"],
      ["RFC 2231 trailing %20 boundary*=utf-8''abc%20", "Content-Type: multipart/mixed; boundary*=utf-8''abc%20", "abc ", "abc "],
      ['quoted leading space boundary=" lead"', 'Content-Type: multipart/mixed; boundary=" lead"', " lead", " lead"],
      ['quoted trailing space with trimmed close', 'Content-Type: multipart/mixed; boundary="abc "', "abc ", "abc"],
      ["quoted RFC 2231 trailing space boundary*=\"utf-8''abc \"", 'Content-Type: multipart/mixed; boundary*="utf-8\'\'abc "', "abc ", "abc "],
    ] as const) {
      await assertMasked(
        label,
        `${header}\r\n\r\n--${openName}\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${phiB64}\r\n--${closeName}--`,
      );
    }

    // 19. Iteration 3: obs-header WSP before colon on Content-Type / CTE while rejecting Subject: Content-Type:.
    for (const [label, header] of [
      ["space before colon", 'Content-Type : multipart/mixed; boundary="real"'],
      ["tab before colon", 'Content-Type\t: multipart/mixed; boundary="real"'],
    ] as const) {
      await assertMasked(
        `obs-header ${label}`,
        `${header}\r\n\r\n--real\r\nContent-Type : text/plain\r\nContent-Transfer-Encoding\t: base64\r\n\r\n${phiB64}\r\n--real--`,
      );
    }
    assert.equal(
      extractPlainTextFromRawEmail(
        'Subject: Content-Type: multipart/mixed; boundary="spoof"\r\nContent-Type: text/plain\r\n\r\nKeep --spoof body intact',
      ),
      "Keep --spoof body intact",
    );
    // Non-RFC-5322 WSP before colon (NBSP / vertical tab) must not be treated as Content-Type.
    for (const [label, wsp] of [
      ["NBSP", "\u00A0"],
      ["VT", "\v"],
    ] as const) {
      const nonWspOut = extractPlainTextFromRawEmail(
        `Content-Type${wsp}: multipart/mixed; boundary="real"\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${phiB64}\r\n--real--`,
      );
      assert.match(nonWspOut, /--real/, `expected ${label} before colon not parsed as Content-Type`);
    }

    // 20. Iteration 4: decoy boundary line inside --real headers must not break CTE/CT decoding (2..8 boundaries).
    const htmlPhiB64 = Buffer.from("<p>Patient: Jane Citizen Medicare 2123456789</p>").toString("base64");
    for (const [label, raw] of [
      [
        "real_first_b64",
        `Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n--f0\r\n\r\n${phiB64}\r\n--real--`,
      ],
      [
        "f0_first_b64",
        `Content-Type: multipart/mixed; boundary="f0"; boundary="real"\r\n\r\n--f0\r\nok\r\n--f0--\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n--f0\r\n\r\n${phiB64}\r\n--real--`,
      ],
      [
        "qp",
        `Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n--f0\r\n\r\nPatient: Jane Citizen Med=69care 2123456789\r\n--real--`,
      ],
      [
        "unclosed_earlier_quote",
        `Content-Type: multipart/mixed; boundary="real"; name="unclosed; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n--f0\r\n\r\n${phiB64}\r\n--real--`,
      ],
      [
        "dup_CT",
        `Content-Type: multipart/mixed; boundary="real"\r\nContent-Type: multipart/mixed; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n--f0\r\n\r\n${phiB64}\r\n--real--`,
      ],
      [
        "f0close_in_headers",
        `Content-Type: multipart/mixed; boundary="f0"; boundary="real"\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n--f0--\r\n\r\n${phiB64}\r\n--real--`,
      ],
      [
        "html_b64_in_headers",
        `Content-Type: multipart/mixed; boundary="f0"; boundary="real"\r\n\r\n--real\r\nContent-Type: text/html\r\nContent-Transfer-Encoding: base64\r\n--f0\r\n\r\n${htmlPhiB64}\r\n--real--`,
      ],
      [
        "f0_trailing_space_in_headers",
        `Content-Type: multipart/mixed; boundary="f0"; boundary="real"\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n--f0 \r\n\r\n${phiB64}\r\n--real--`,
      ],
      [
        "8_boundary_daisy_chain_63k",
        [
          `Content-Type: multipart/mixed; ${Array.from({ length: 8 }, (_, i) => `boundary="d${i}"`).join("; ")}`,
          "",
          ...Array.from(
            { length: 7 },
            (_, i) => `--d${i}\r\nX-Pad: ${"p".repeat(7800)}\r\n--d${i + 1}\r\n\r\nok${i}\r\n--d${i}--`,
          ),
          `--d7\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n--d0\r\n\r\n${phiB64}\r\n--d7--`,
        ].join("\r\n"),
      ],
    ] as const) {
      await assertMasked(`decoy-in-headers ${label}`, raw);
    }

    // 21. Iteration 4 & 5: 8-boundary amplification remains bounded (<= rawLen, << 16000) for plain, HTML (header-interrupted), and QP (=20/=3D + interrupted) parts.
    assert.ok(amp8Out.length < 2 * amp8Raw.length, `expected 8-boundary plain output < ${2 * amp8Raw.length}, got ${amp8Out.length}`);
    for (const [label, bodyLines] of [
      [
        "html-hdr-interrupted",
        Array.from(
          { length: 8 },
          (_, i) =>
            `--b${i}\r\nContent-Type: text/html\r\nX-Note:\r\n--b${(i + 1) % 8}\r\n\r\n<p>Alert ${i} ${"x".repeat(550)}</p>`,
        ),
      ],
      [
        "qp-interrupted",
        Array.from(
          { length: 8 },
          (_, i) =>
            `--b${i}\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n--b${(i + 1) % 8}\r\nAlert=20${i}=3D${"x".repeat(550)}`,
        ),
      ],
    ] as const) {
      const multiAmpRaw = [
        `Content-Type: multipart/mixed; ${amp8Params}`,
        "",
        ...bodyLines,
        "--b0--",
      ].join("\r\n");
      const multiAmpOut = extractPlainTextFromRawEmail(multiAmpRaw);
      assert.ok(
        multiAmpOut.length <= multiAmpRaw.length,
        `expected 8-boundary ${label} output <= ${multiAmpRaw.length}, got ${multiAmpOut.length}`,
      );
      assert.ok(multiAmpOut.length < 10000, `expected 8-boundary ${label} output << 16000, got ${multiAmpOut.length}`);
      assert.match(multiAmpOut, /Alert 0/);
      assert.match(multiAmpOut, /Alert 7/);
      if (label === "qp-interrupted") {
        assert.doesNotMatch(multiAmpOut, /=3D/);
      }
    }

    // 22. Iteration 4: alternating literal + %XX RFC 2231 64 KiB inputs stay fast (< 50ms).
    for (const [label, payload] of [
      ["64 KiB alternating a%2D", "a%2D".repeat(16300)],
      ["64 KiB alternating a%20", "a%20".repeat(16000)],
      ["64 KiB alternating é%2D", "é%2D".repeat(13000)],
      ["64 KiB alternating %C3%A9é", "%C3%A9é".repeat(8100)],
    ] as const) {
      const altRfcInput = `Content-Type: multipart/mixed; boundary*=utf-8''${payload}\r\n\r\nhi`;
      const tAlt = performance.now();
      assert.equal(extractPlainTextFromRawEmail(altRfcInput), "hi", label);
      const altMs = performance.now() - tAlt;
      assert.ok(altMs < 50, `RFC 2231 ${label} took ${altMs.toFixed(2)}ms (expected < 50ms)`);
    }

    // 23. Iteration 5: pre-indexed in-place recovery eliminates duplication/eviction, staircases, starvation, and 8x decode DoS.
    const ct8Q = `multipart/mixed; ${Array.from({ length: 8 }, (_, i) => `boundary="q${i}"`).join("; ")}`;
    const ct7H = `multipart/mixed; ${Array.from({ length: 7 }, (_, i) => `boundary="h${i}"`).join("; ")}`;
    const qp8EvictRaw = [
      `Content-Type: ${ct8Q}`,
      "",
      ...Array.from(
        { length: 8 },
        (_, i) =>
          `--q${i}\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\nX-N:\r\n--q${(i + 1) % 8}\r\n\r\n${"a".repeat(550)}=20`,
      ),
      ...Array.from({ length: 8 }, (_, i) => `--q${i}--`),
      phi,
    ].join("\r\n");
    const qp8EvictOut = extractPlainTextFromRawEmail(qp8EvictRaw);
    assert.ok(qp8EvictOut.length < 6000, `expected qp_8_evicts_epilogue < 6000, got ${qp8EvictOut.length}`);
    await assertMasked("qp_8_evicts_epilogue", qp8EvictRaw);

    const htmlAmpEvictRaw = [
      `Content-Type: ${ct7H}`,
      "",
      ...Array.from(
        { length: 7 },
        (_, i) => `--h${i}\r\nContent-Type: text/html\r\nX-Note:\r\n--h${(i + 1) % 7}\r\n\r\n<p>${"x".repeat(600)}</p>`,
      ),
      ...Array.from({ length: 7 }, (_, i) => `--h${i}--`),
      phi,
    ].join("\r\n");
    const htmlAmpEvictOut = extractPlainTextFromRawEmail(htmlAmpEvictRaw);
    assert.ok(htmlAmpEvictOut.length < 6000, `expected html_amp_evicts_epilogue < 6000, got ${htmlAmpEvictOut.length}`);
    await assertMasked("html_amp_evicts_epilogue", htmlAmpEvictRaw);

    for (const [label, raw, maxLen] of [
      [
        "THRESH_2B_HTML pad=8000",
        `Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/html\r\nX-Note:\r\n--f0\r\n\r\n<p>${"H".repeat(8000)}</p>\r\n--real--\r\n${phi}`,
        8500,
      ],
      [
        "BYPASS_2B_HTML_HDR_DUP",
        `Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/html\r\nX-Note:\r\n--f0\r\n\r\n<p>${"H".repeat(8200)}</p>\r\n--real--\r\n${phi}`,
        8600,
      ],
      [
        "BYPASS_2B_MP_HDR_DUP",
        `Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: multipart/mixed; boundary="n0"\r\nX-Note:\r\n--f0\r\n\r\n--n0\r\nContent-Type: text/html\r\n\r\n<p>${"M".repeat(8200)}</p>\r\n--n0--\r\n--real--\r\n${phi}`,
        8600,
      ],
      [
        "BYPASS_NESTED_OUTER_PART2",
        `Content-Type: multipart/mixed; boundary="outer"\r\n\r\n--outer\r\nContent-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/html\r\nX-Note:\r\n--f0\r\n\r\n<p>${"M".repeat(8200)}</p>\r\n--real--\r\n--outer\r\nContent-Type: text/plain\r\n\r\n${phi}\r\n--outer--`,
        8600,
      ],
      [
        "BYPASS_2B_MP_BODY_DUP",
        `Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: multipart/mixed; boundary="n0"\r\n\r\n--n0\r\nContent-Type: text/html\r\n\r\n<p>${"M".repeat(8200)}</p>\r\n--f0\r\n--n0\r\nContent-Type: text/plain\r\n\r\nmore\r\n--n0--\r\n--real--\r\n${phi}`,
        8700,
      ],
      [
        "BYPASS_QP_DUP rows=110",
        `Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${("row=3D" + "B".repeat(70) + "\r\n").repeat(110)}--f0\r\nend=3D1\r\n--real--\r\n${phi}`,
        8700,
      ],
      [
        "BYPASS_2B_B64_BOTH_CLOSED",
        `Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n--f0\r\n\r\n${Buffer.from("X".repeat(4000)).toString("base64")}\r\n--f0--\r\n${Buffer.from("Y".repeat(4000)).toString("base64")}\r\n--real--\r\n${phi}`,
        11000,
      ],
      [
        "BYPASS_2B_B64_HDR_DUP",
        `Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\nX-Note:\r\n--f0\r\n\r\n${Buffer.from("Z".repeat(8200)).toString("base64")}\r\n--real--\r\n${phi}`,
        8600,
      ],
      [
        "STAIRCASE_8B_QP_ALT_HTML",
        `Content-Type: ${ct8Q}\r\n\r\n${Array.from({ length: 8 }, (_, i) => `--q${i}\r\n${i % 2 === 0 ? "Content-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable" : "Content-Type: text/html"}\r\n\r\n${i % 2 === 0 ? "x=20" + "A".repeat(1000) : "<p>" + "H".repeat(1000) + "</p>"}\r\n`).join("")}${Array.from({ length: 8 }, (_, i) => `--q${i}--\r\n`).join("")}${phi}`,
        9000,
      ],
      [
        "STAIRCASE_8B_QP_OVERLAP_EPILOGUE",
        `Content-Type: ${ct8Q}\r\n\r\n${Array.from({ length: 8 }, (_, i) => `--q${i}\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\np=3D${"A".repeat(1000)}\r\n`).join("")}${Array.from({ length: 8 }, (_, i) => `--q${i}--\r\n`).join("")}${phi}`,
        9200,
      ],
      [
        "G_html_7bit_hdr_interrupt_b64",
        `Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/html\r\nContent-Transfer-Encoding: 7bit\r\n--f0\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${phiB64}\r\n--real--`,
        200,
      ],
    ] as const) {
      const out = extractPlainTextFromRawEmail(raw);
      assert.ok(out.length <= maxLen, `expected ${label} length <= ${maxLen}, got ${out.length}`);
      await assertMasked(label, raw);
    }

    // Benign large interrupted QP and nested outer part 2 preserve trailing ops alert verbatim.
    const critEpilogueRaw = `Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${("row=3D" + "B".repeat(70) + "\r\n").repeat(150)}--f0\r\nend=3D1\r\n--real--\r\nCRITICAL: db-primary down in epilogue`;
    const critEpilogueOut = extractPlainTextFromRawEmail(critEpilogueRaw);
    assert.ok(critEpilogueOut.length < 12000, `expected critEpilogueOut < 12000, got ${critEpilogueOut.length}`);
    assert.match(critEpilogueOut, /CRITICAL: db-primary down in epilogue/);

    const critOuterPart2Raw = `Content-Type: multipart/mixed; boundary="outer"\r\n\r\n--outer\r\nContent-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/html\r\nX-Note:\r\n--f0\r\n\r\n<p>${"M".repeat(8200)}</p>\r\n--real--\r\n--outer\r\nContent-Type: text/plain\r\n\r\nCRITICAL: outer part2 alert\r\n--outer--`;
    assert.match(extractPlainTextFromRawEmail(critOuterPart2Raw), /CRITICAL: outer part2 alert/);

    // AMP_RATIO_8B_QP stays non-empty, QP-decoded, and <= rawLen (no O(B^2) amplification).
    const ampRatio8bQpRaw = `Content-Type: multipart/mixed; ${amp8Params}\r\n\r\n${Array.from({ length: 8 }, (_, i) => `--b${i}\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n--b${(i + 1) % 8}\r\nline=3D${"A".repeat(200)}\r\n`).join("")}--b7--`;
    const ampRatio8bQpOut = extractPlainTextFromRawEmail(ampRatio8bQpRaw);
    assert.ok(ampRatio8bQpOut.length > 0, "expected AMP_RATIO_8B_QP output to be non-empty");
    assert.ok(
      ampRatio8bQpOut.length <= ampRatio8bQpRaw.length,
      `expected AMP_RATIO_8B_QP <= ${ampRatio8bQpRaw.length}, got ${ampRatio8bQpOut.length}`,
    );
    assert.match(ampRatio8bQpOut, /line=A/);
    assert.doesNotMatch(ampRatio8bQpOut, /=3D/);

    // Odd text/html parts in STAIRCASE_8B_QP_ALT_HTML must still strip tags.
    const stairAltHtmlRaw = `Content-Type: ${ct8Q}\r\n\r\n${Array.from({ length: 8 }, (_, i) => `--q${i}\r\n${i % 2 === 0 ? "Content-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable" : "Content-Type: text/html"}\r\n\r\n${i % 2 === 0 ? "x=20" + "A".repeat(1000) : "<p>" + "H".repeat(1000) + "</p>"}\r\n`).join("")}${Array.from({ length: 8 }, (_, i) => `--q${i}--\r\n`).join("")}${phi}`;
    const stairAltHtmlOut = extractPlainTextFromRawEmail(stairAltHtmlRaw);
    assert.doesNotMatch(stairAltHtmlOut, /<p>|<\/p>/i);
    assert.ok(stairAltHtmlOut.length <= 9000);

    // Budget starvation regressions: 62 KiB nested whitespace / pure multipart / image padding must never skip sibling recovery.
    const mParams = Array.from({ length: 8 }, (_, i) => `boundary="m${i}"`).join("; ");
    const mDaisyHeader = Array.from({ length: 7 }, (_, i) => `--m${i}\r\nX:1`).join("\r\n");
    for (const [label, inner, tailPart] of [
      [
        "starve_ws_62k_b1first",
        `${mDaisyHeader}\r\n--m7\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${" ".repeat(62000)}\r\n--m0--`,
        `--b1\r\nContent-Transfer-Encoding: base64\r\nX-Note:\r\n--f0\r\n\r\n${phiB64}\r\n--b1--`,
      ],
      [
        "starve_mp_no_qp",
        `${mDaisyHeader}\r\n--m7\r\nContent-Type: multipart/mixed; boundary="n0"\r\n\r\n--n0\r\n\r\n${" ".repeat(62000)}\r\n--n0--\r\n--m0--`,
        `--b1\r\nContent-Transfer-Encoding: base64\r\nX-Note:\r\n--f0\r\n\r\n${phiB64}\r\n--b1--`,
      ],
      [
        "starve_ws_62k_b1_qp",
        `${mDaisyHeader}\r\n--m7\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${" ".repeat(62000)}\r\n--m0--`,
        `--b1\r\nContent-Transfer-Encoding: quoted-printable\r\nX-Note:\r\n--f0\r\n\r\nPatient: Jane Citizen Med=69care 2123456789\r\n--b1--`,
      ],
      [
        "STARVE_62k_with_ok",
        `${Array.from({ length: 8 }, (_, i) => `--m${i}\r\nContent-Type: image/png\r\n\r\n${"I".repeat(7600)}`).join("\r\n")}\r\n--m0\r\nContent-Type: text/plain\r\n\r\nok\r\n--m0--`,
        `--b1\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\nX-Note:\r\n--f0\r\n\r\n${phiB64}\r\n--b1--`,
      ],
      [
        "STARVE_62k_no_ok",
        `${Array.from({ length: 8 }, (_, i) => `--m${i}\r\nContent-Type: image/png\r\n\r\n${"I".repeat(7600)}`).join("\r\n")}\r\n--m0--`,
        `--b1\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\nX-Note:\r\n--f0\r\n\r\n${phiB64}\r\n--b1--`,
      ],
    ] as const) {
      await assertMasked(
        label,
        `Content-Type: multipart/mixed; boundary="b1"; boundary="b0"; boundary="f0"\r\n\r\n--b0\r\nContent-Type: multipart/mixed; ${mParams}\r\n\r\n${inner}\r\n--b0--\r\n${tailPart}`,
      );
    }

    // Aligned CTE trailing whitespace (LOW-1) and zero raw undecoded residue.
    for (const [label, wsp] of [
      ["VT", "\v"],
      ["NBSP", "\u00A0"],
      ["FF", "\f"],
    ] as const) {
      await assertMasked(
        `P1e_qp_trailing_${label}`,
        `Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Transfer-Encoding: quoted-printable${wsp}\r\n\r\n--f0\r\nPatient: Jane Citizen Med=69care 2123456789\r\n--real--`,
      );
    }
    assert.equal(
      extractPlainTextFromRawEmail(
        'Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n--f0\r\n\r\nstatus=3Dok\r\n--real--',
      ),
      "status=ok",
    );
    assert.equal(
      extractPlainTextFromRawEmail(
        'Content-Type: multipart/mixed; boundary="real"; boundary="f0"\r\n\r\n--real\r\nContent-Type: text/html\r\n--f0\r\n\r\n<div><b>ok</b></div>\r\n--real--',
      ),
      "ok",
    );

    // Capability-specific interval cover and nested multipart closedEnd regressions (Iteration 6).
    const phiQp = Array.from(Buffer.from(phi)).map((b) => `=${b.toString(16).toUpperCase().padStart(2, "0")}`).join("");
    const ct2 = 'multipart/mixed; boundary="b0"; boundary="b1"';
    const ctR = 'multipart/mixed; boundary="real"; boundary="f0"';
    const ctO = 'multipart/mixed; boundary="outer"';
    for (const [label, raw] of [
      ["V1_html_b64_invalid", `Content-Type: ${ctR}\r\n\r\n--real\r\nContent-Type: text/html\r\nContent-Transfer-Encoding: base64\r\nX-Note:\r\n--f0\r\n\r\n--f0\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\n\r\n${phiB64}\r\n--real--`],
      ["V2_html_7bit_qp", `Content-Type: ${ctR}\r\n\r\n--real\r\nContent-Type: text/html\r\nX-Note:\r\n--f0\r\n\r\n<p>hi</p>\r\n--f0\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nPatient: Jane Citizen Med=69care 2123456789\r\n--real--`],
      ["V4b_html_style_plain", `Content-Type: ${ctR}\r\n\r\n--real\r\nContent-Type: text/html\r\nX-Note:\r\n--f0\r\n\r\n<style>\r\n--f0\r\nContent-Type: text/plain\r\n\r\n${phi}\r\n</style><p>ok</p>\r\n--real--`],
      ["V5_html_attr_plain", `Content-Type: ${ctR}\r\n\r\n--real\r\nContent-Type: text/html\r\nX-Note:\r\n--f0\r\n\r\n<div title="\r\n--f0\r\nContent-Type: text/plain\r\n\r\n${phi}\r\n">ok</div>\r\n--real--`],
      ["V6b_html_style_outer", `Content-Type: ${ctR}\r\n\r\n--real\r\nContent-Type: text/html\r\nX-Note:\r\n--f0\r\n\r\n<style>\r\n--f0--\r\n${phi}\r\n</style><p>ok</p>\r\n--real--`],
      ["V7_mp_img_plain", `Content-Type: ${ctR}\r\n\r\n--real\r\nContent-Type: multipart/mixed; boundary="n0"\r\nX-Note:\r\n--f0\r\n\r\n--n0\r\nContent-Type: text/plain\r\n\r\nok\r\n--n0\r\nContent-Type: image/png\r\n\r\n--f0\r\nContent-Type: text/plain\r\n\r\n${phi}\r\n--n0--\r\n--real--`],
      ["V8b_hdr_headerless_phi", `Content-Type: ${ctR}\r\n\r\n--real\r\nContent-Type: text/html\r\nX-Note:\r\n--f0\r\n${phi}\r\n--f0\r\n\r\n<p>ok</p>\r\n--real--`],
      ["V15_html_comment_qp", `Content-Type: ${ctR}\r\n\r\n--real\r\nContent-Type: text/html\r\nX-Note:\r\n--f0\r\n\r\n<!--\r\n--f0\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nPatient: Jane Citizen Med=69care 2123456789\r\n-->\r\n--real--`],
      ["S45_mp_body_qp", `Content-Type: ${ct2}\r\n\r\n--b0\r\nContent-Type: multipart/mixed; boundary="n0"\r\n\r\n--n0\r\n\r\nok\r\n--n0--\r\n--b1\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nPatient: Jane Citizen Med=69care 2123456789\r\n--b1--\r\n--b0--`],
      ["S46_mp_same_n0_b64", `Content-Type: ${ct2}\r\n\r\n--b0\r\nContent-Type: multipart/mixed; boundary="n0"\r\n\r\n--n0\r\n\r\nok\r\n--n0--\r\n--b1\r\nContent-Type: multipart/mixed; boundary="n0"\r\n\r\n--n0\r\nContent-Transfer-Encoding: base64\r\n\r\n${phiB64}\r\n--n0--\r\n--b1--\r\n--b0--`],
      ["S52_b0_mp_b1_html_qp", `Content-Type: ${ct2}\r\n\r\n--b0\r\nContent-Type: multipart/mixed; boundary="n0"\r\n\r\n--n0\r\n\r\nok\r\n--n0--\r\n--b1\r\nContent-Type: text/html\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<p>${phiQp}</p>\r\n--b1--\r\n--b0--`],
      ["S9_mp_same_m0_hdr", `Content-Type: ${ct2}\r\n\r\n--b0\r\nContent-Type: multipart/mixed; boundary="m0"\r\nX-Note:\r\n--b1\r\n\r\n--m0\r\nContent-Type: text/plain\r\n\r\nok\r\n--m0--\r\n--b1\r\nContent-Type: multipart/mixed; boundary="m0"\r\n\r\n--m0\r\nContent-Transfer-Encoding: base64\r\n\r\n${phiB64}\r\n--m0--\r\n--b1--\r\n--b0--`],
      ["S10_mp_epi_qp_hdr", `Content-Type: ${ct2}\r\n\r\n--b0\r\nContent-Type: multipart/mixed; boundary="m0"\r\nX-Note:\r\n--b1\r\n\r\n--m0\r\nContent-Type: text/plain\r\n\r\nok\r\n--m0--\r\n--b1\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${phiQp}\r\n--b1--\r\n--b0--`],
      ["S1_html_qp_phi", `Content-Type: ${ct2}\r\n\r\n--b0\r\nContent-Type: text/html\r\nX-Note:\r\n--b1\r\n\r\n<p>hello</p>\r\n--b1\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${phiQp}\r\n--b1--\r\n--b0--`],
      ["S4_html_attr_phi", `Content-Type: ${ct2}\r\n\r\n--b0\r\nContent-Type: text/html\r\nX-Note:\r\n--b1\r\n\r\n<div title="\r\n--b1\r\nContent-Type: text/plain\r\n\r\n${phi}\r\n--b1--\r\n">ok</div>\r\n--b0--`],
      ["S5_html_comment_phi", `Content-Type: ${ct2}\r\n\r\n--b0\r\nContent-Type: text/html\r\nX-Note:\r\n--b1\r\n\r\n<!--\r\n--b1\r\nContent-Type: text/plain\r\n\r\n${phi}\r\n--b1--\r\n-->\r\n--b0--`],
      ["S7c_mp_body_imgpng", `Content-Type: ${ct2}\r\n\r\n--b0\r\nContent-Type: multipart/mixed; boundary="n0"\r\n\r\n--n0\r\nContent-Type: text/plain\r\n\r\nok\r\n--n0\r\nContent-Type: image/png\r\n\r\n--b1\r\nContent-Type: text/plain\r\n\r\n${phi}\r\n--b1--\r\n--n0--\r\n--b0--`],
      ["S41_b0_html_closes_mid_b1_qp", `Content-Type: ${ct2}\r\n\r\n--b0\r\nContent-Type: text/html\r\nX-Note:\r\n--b1\r\n\r\n<p>hi</p>\r\n--b1\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${phiQp.slice(0, 24)}\r\n--b0--\r\n${phiQp.slice(24)}\r\n--b1--`],
      ["REALISTIC_ATT_BEFORE_TEXT", `Content-Type: ${ctO}\r\n\r\n--outer\r\nContent-Type: multipart/mixed; boundary="att"\r\n\r\n--att\r\nContent-Type: image/png; name="chart.png"\r\nContent-Disposition: attachment; filename="chart.png"\r\nContent-Transfer-Encoding: base64\r\n\r\n${"iVBORw0K".repeat(2500)}\r\n--att--\r\n--outer\r\nContent-Type: text/plain\r\n\r\n${phi}\r\n--outer--`],
      ["EMPTY_TEXT_PLUS_PNG", `Content-Type: ${ctO}\r\n\r\n--outer\r\nContent-Type: multipart/mixed; boundary="att"\r\n\r\n--att\r\nContent-Type: text/plain\r\n\r\n   \r\n--att\r\nContent-Type: image/png\r\nContent-Transfer-Encoding: base64\r\n\r\n${"A".repeat(20000)}\r\n--att--\r\n--outer\r\nContent-Type: text/plain\r\n\r\n${phi}\r\n--outer--`],
      ["PNG_PART1_EPI_PHI", `Content-Type: ${ctO}\r\n\r\n--outer\r\nContent-Type: multipart/mixed; boundary="att"\r\n\r\n--att\r\nContent-Type: image/png\r\n\r\n${"A".repeat(20000)}\r\n--att--\r\n${phi}\r\n--outer--`],
      ["B64_headerless_clean_phi", `Content-Type: ${ctR}\r\n\r\n--real\r\nContent-Type: text/plain\r\nContent-Transfer-Encoding: base64\r\nX-Note:\r\n--f0\r\n\r\nPatient John Smith Medicare 2123456789 AA\r\n--real--`],
    ] as const) {
      await assertMasked(label, raw);
    }

    assert.equal(
      extractPlainTextFromRawEmail(
        `Content-Type: multipart/mixed; boundary="only"\r\n\r\n--only\r\nContent-Type: image/png\r\nContent-Transfer-Encoding: base64\r\n\r\n${"A".repeat(20000)}\r\n--only--`,
      ),
      "",
    );
    const normRelCritOut = extractPlainTextFromRawEmail(
      `Content-Type: ${ctO}\r\n\r\n--outer\r\nContent-Type: multipart/related; boundary="rel"\r\n\r\n--rel\r\nContent-Type: image/png\r\nContent-Transfer-Encoding: base64\r\n\r\n${"A".repeat(20000)}\r\n--rel--\r\n--outer\r\nContent-Type: text/plain\r\n\r\nCRITICAL: db-primary down\r\n--outer--`,
    );
    assert.equal(normRelCritOut, "CRITICAL: db-primary down");
    assert.match(
      extractPlainTextFromRawEmail(
        `Content-Type: ${ct2}\r\n\r\n--b0\r\nContent-Type: multipart/mixed; boundary="n0"\r\n\r\n--n0\r\nContent-Type: text/plain\r\n\r\nok\r\n--n0\r\nContent-Type: image/png\r\n\r\n--b1\r\nContent-Type: text/plain\r\n\r\nCRITICAL: db-primary down\r\n--b1--\r\n--n0--\r\n--b0--`,
      ),
      /CRITICAL: db-primary down/,
    );

    // Deduplicated 8-boundary QP decode does not run 8x (~29ms vs ~303ms in Iteration 4).
    const qp8NonAsciiRaw = `Content-Type: ${ct8Q}\r\n\r\n${Array.from({ length: 8 }, (_, i) => `--q${i}\r\nContent-Transfer-Encoding: quoted-printable`).join("\r\n")}\r\n\r\n${"é".repeat(30000)}=20`;
    extractPlainTextFromRawEmail(qp8NonAsciiRaw);
    const tQp8 = performance.now();
    const qp8NonAsciiOut = extractPlainTextFromRawEmail(qp8NonAsciiRaw);
    const qp8Ms = performance.now() - tQp8;
    assert.equal(qp8NonAsciiOut.length, 16000);
    assert.ok(qp8Ms < 150, `expected deduplicated qp8_nonascii_30k_with_eq20 < 150ms, got ${qp8Ms.toFixed(2)}ms`);
    assert.deepEqual(leaks, []);
  });

  it("dependencyWatch cancels oversized responses during streaming", async () => {
    let cancelled = false;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes(DEPENDENCY_PROVIDERS[0].host)) {
        return streamResponse(128 * 1024, 10, { onCancel: () => { cancelled = true; } });
      }
      if (String(input).includes("status.json")) return Response.json({ status: { indicator: "none" } });
      return Response.json({ version: "1.0.0" });
    }) as typeof fetch;
    try {
      const store = memKV();
      const env = { OAUTH_KV: store } as unknown as Env;
      await runDependencyWatchIfDue(env, Date.parse("2026-12-27T00:00:00Z"));
      assert.equal(cancelled, true);
      assert.ok(DEPENDENCY_MAX_BODY_BYTES === 256 * 1024);
      const saved = JSON.parse(store.m.get("dependency-watch:v1")!);
      assert.equal(saved.providers[0].error, "response too large");
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
