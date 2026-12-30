import { LIBRARY_HIDES_KEY, LIBRARY_READINGS_KEY } from "../src/libraryHides.ts";
import { MADE_UP_LIST, MADE_UP_READINGS } from "./libraryHidesFixture.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { expiryTasks, outOfDateTask, perthDay, readHubDailyReport, runHubDailyChecks, versionReport } from "../src/hubDaily.ts";
import { observeCheckin, validateCheckin } from "../src/hub.ts";
import type { Env } from "../src/types.ts";

const now = Date.parse("2026-12-19T01:00:00Z");
const checkin = (seen: number) => observeCheckin({
  ...validateCheckin({ agent: "example", version: "1.0", interval_min: 15 }),
  first_seen_at: new Date(seen).toISOString(),
  last_seen_at: new Date(seen).toISOString(),
}, now);

describe("Hub daily checks", () => {
  it("uses Perth dates and gives the same infra expiry distinct 30- and 14-day task keys", () => {
    assert.equal(perthDay(Date.parse("2026-12-19T16:00:00Z")), "2026-12-20");
    const expiry = [{ id: "credentials:test-token", expiresOn: "2027-01-18" }];
    assert.equal(expiryTasks(expiry, "2026-12-18").length, 0);
    assert.equal(expiryTasks(expiry, "2026-12-19")[0].key, "expiry:credentials:test-token:2027-01-18:30");
    assert.equal(expiryTasks(expiry, "2027-01-04")[0].key, "expiry:credentials:test-token:2027-01-18:14");
    assert.equal(expiryTasks(expiry, "2027-01-04")[0].title, "Expires 2027-01-18: credentials:test-token (14-day reminder)");
    assert.equal(expiryTasks(expiry, "2027-01-19")[0].title, "Expired 2027-01-18: credentials:test-token (14-day reminder)");
    const several = [...expiry, { id: "connections:test-conn", expiresOn: "2027-01-18" }, { id: "credentials:test-other", expiresOn: "2027-01-18" }];
    const titles = ["2026-12-19", "2027-01-04"].flatMap((day) => expiryTasks(several, day)).map((task) => task.title);
    assert.equal(new Set(titles).size, 6);
  });

  it("never emits Paperclip tasks for personal/billing renewals:* items (29 Dec 2026)", () => {
    const personal = [
      { id: "renewals:telegram-premium-apple-plan", expiresOn: "2026-12-28" },
      { id: "renewals:chatgpt-pro-apple-plan", expiresOn: "2026-12-29" },
      { id: "renewals:old-sub", expiresOn: "2026-11-01" },
    ];
    assert.deepEqual(expiryTasks(personal, "2026-12-29"), []);
    assert.deepEqual(outOfDateTask(personal, "2026-12-29"), []);
  });

  it("compares the expected version only with fresh check-ins", () => {
    const registry = [{ id: "example", expectedVersion: "2.0" }];
    assert.equal(versionReport(registry, [checkin(now)])[0].state, "drift");
    assert.equal(versionReport(registry, [checkin(now - 31 * 60_000)])[0].state, "unreported");
  });

  it("checks Outlook with a store-list tool call and treats an MCP error as a failed read", async (t) => {
    const config = {
      HUB_REGISTRY_CHECKS: JSON.stringify({ agents: [], connections: ["outlook-local"], expiries: [] }),
      OAUTH_KV: { get: () => null, put: t.mock.fn() },
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
      MAIL_MCP_URL: "https://mail.example.test",
      MAIL_MCP_TOKEN: "fixture",
      CF_ACCESS_CLIENT_ID: "fixture",
      CF_ACCESS_CLIENT_SECRET: "fixture",
    };
    const remote = t.mock.method(globalThis, "fetch", async (input, init) => {
      assert.equal(input, "https://mail.example.test/mcp");
      assert.equal(init?.redirect, "manual");
      assert.deepEqual(JSON.parse(String(init?.body)).params, { name: "outlook_stores", arguments: {} });
      return Response.json({ id: 1, result: { content: [{ type: "text", text: "private fixture" }] } });
    });

    const env = config as unknown as Env;
    await runHubDailyChecks(env, async () => [], now);
    const report = () => JSON.parse(config.OAUTH_KV.put.mock.calls.at(-1)!.arguments[1]);
    assert.deepEqual(report().connections, [{ id: "outlook-local", state: "ok" }]);
    assert.equal(JSON.stringify(report()).includes("private fixture"), false);

    remote.mock.mockImplementation(async () => Response.json({ id: 1, result: { isError: true } }));
    await runHubDailyChecks(env, async () => [], now + 86_400_000);
    assert.deepEqual(report().connections, [{ id: "outlook-local", state: "failed" }]);
    assert.equal(report().taskErrors, 1);
  });

  it("performs real read-only probe calls through the bound clients and reuses task keys", async () => {
    const stored = new Map<string, string>();
    const requests: { route: string; method: string; key?: string }[] = [];
    let failResponse = true;
    const env = {
      HUB_REGISTRY_CHECKS: JSON.stringify({
        agents: [{ id: "example", expectedVersion: "2.0" }],
        connections: ["paperclip", "clinical-rag", "unconfigured-example"],
        expiries: [{ id: "credentials:test-token", expiresOn: "2027-01-18" }],
      }),
      OAUTH_KV: {
        get(key: string, type?: string) {
          if (key === LIBRARY_HIDES_KEY) return JSON.stringify(MADE_UP_LIST);
          if (key === LIBRARY_READINGS_KEY) return JSON.stringify(MADE_UP_READINGS);
          const value = stored.get(key);
          return value && type === "json" ? JSON.parse(value) : value ?? null;
        },
        put(key: string, value: string) { stored.set(key, value); },
      },
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
      PAPERCLIP_API_KEY: "shared-fixture",
      PAPERCLIP_ALERTS_API_KEY: "dedicated-fixture",
      PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
      PAPERCLIP_COMPANY_ID: "test",
      PAPERCLIP_SERVICE: { fetch(url: string, init: RequestInit) {
        const route = new URL(url).pathname;
        const body = init.body ? JSON.parse(String(init.body)) : null;
        assert.equal(new Headers(init.headers).get("authorization"), "Bearer dedicated-fixture");
        requests.push({ route, method: init.method ?? "GET", key: body?.idempotencyKey });
        if (route.endsWith("/agents")) return new Response("unavailable", { status: 503 });
        if (failResponse && body.title.startsWith("Reconnect")) {
          failResponse = false;
          throw new Error("reply lost after issue create");
        }
        return Response.json({ id: body.idempotencyKey });
      } },
      PUBLIC_RAG_SEARCH: { search() {
        requests.push({ route: "public-library", method: "read" });
        return { chunks: [] };
      } },
    } as unknown as Env;
    const rows = () => Promise.resolve([checkin(now)]);
    await runHubDailyChecks(env, rows, now);
    await runHubDailyChecks(env, rows, now);
    const report = await readHubDailyReport(env) as { taskErrors: number; connections: unknown[] };
    assert.equal(report.taskErrors, 0);
    assert.deepEqual(report.connections, [
      { id: "paperclip", state: "failed" },
      { id: "clinical-rag", state: "ok" },
      { id: "unconfigured-example", state: "unconfigured" },
    ]);
    const creates = requests.filter((entry) => entry.method === "POST");
    assert.deepEqual(creates.map((entry) => entry.key), [
      // Broken connections come first, so a backlog of date reminders can't push them to another day.
      "josa-951:reconnect:paperclip", "josa-951:expiry:credentials:test-token:2027-01-18:30", "josa-951:version:example",
      "josa-951:reconnect:paperclip",
    ]);
    assert.equal(requests.filter((entry) => entry.method === "GET").length, 2);
    assert.equal(requests.filter((entry) => entry.method === "read").length, 2);
    const count = requests.length;
    await runHubDailyChecks(env, rows, now);
    assert.equal(requests.length, count);
    stored.set("estop:global", "corrupt");
    await runHubDailyChecks(env, rows, now + 86_400_000);
    assert.equal(requests.length, count);
  });
});

describe("Hub daily checks switched on (A11-24, A27-5)", () => {
  const setup = (registry: unknown, probeOk = { value: true }) => {
    const stored = new Map<string, string>();
    const posts: { title: string; idempotencyKey: string }[] = [];
    const env = {
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
      HUB_REGISTRY_CHECKS: JSON.stringify(registry),
      OAUTH_KV: {
        get(key: string, type?: string) { const v = stored.get(key); return v && type === "json" ? JSON.parse(v) : v ?? null; },
        put(key: string, value: string) { stored.set(key, value); },
        delete(key: string) { stored.delete(key); },
      },
      PAPERCLIP_API_KEY: "shared-fixture",
      PAPERCLIP_ALERTS_API_KEY: "dedicated-fixture",
      PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
      PAPERCLIP_COMPANY_ID: "company",
      PAPERCLIP_SERVICE: { async fetch(url: string, init?: RequestInit) {
        if (init?.method === "POST") { posts.push(JSON.parse(String(init.body))); return Response.json({ id: `t${posts.length}` }); }
        return probeOk.value ? Response.json([]) : new Response("no", { status: 500 });
      } },
    } as unknown as Env;
    const report = () => JSON.parse(stored.get("hub-daily:report")!);
    return { env, posts, report, probeOk };
  };

  it("creates at most 5 tasks a day, soonest first, and never repeats one", async () => {
    const expiries = Array.from({ length: 12 }, (_, i) => ({ id: `credentials:made-up-${i}`, expiresOn: `2026-12-${String(31 - i).padStart(2, "0")}` }));
    const f = setup({ agents: [], connections: [], expiries });
    await runHubDailyChecks(f.env, async () => [], now);
    assert.equal(f.posts.length, 5);
    assert.match(f.posts[0].idempotencyKey, /made-up-11:2026-12-20/);
    assert.equal(f.report().tasksDeferred, 7);
    await runHubDailyChecks(f.env, async () => [], now);
    assert.equal(f.posts.length, 5);
    for (let d = 1; d <= 4; d++) await runHubDailyChecks(f.env, async () => [], now + d * 86_400_000);
    assert.equal(new Set(f.posts.map((p) => p.idempotencyKey)).size, 12);
    assert.equal(f.posts.length, 12);
  });

  it("raises a new task when a connection fails again after recovering", async () => {
    const f = setup({ agents: [], connections: ["paperclip"], expiries: [] }, { value: false });
    const run = (d: number) => runHubDailyChecks(f.env, async () => [], now + d * 86_400_000);
    await run(0);
    await run(1);
    assert.equal(f.posts.length, 1);
    f.probeOk.value = true;
    await run(2);
    f.probeOk.value = false;
    await run(3);
    assert.equal(f.posts.length, 2);
    assert.notEqual(f.posts[0].idempotencyKey, f.posts[1].idempotencyKey);
  });

  it("keeps 20 reminders as 20 tasks on a board that merges equal titles", async () => {
    const expiries = Array.from({ length: 20 }, (_, i) => ({ id: `credentials:made-up-${i}`, expiresOn: perthDay(now + 5 * 86_400_000) }));
    const f = setup({ agents: [], connections: [], expiries });
    for (let d = 0; d < 5; d++) await runHubDailyChecks(f.env, async () => [], now + d * 86_400_000);
    assert.equal(f.posts.length, 20);
    assert.equal(new Set(f.posts.map((p) => p.title)).size, 20);
  });

  it("says once a month when passed infra dates were never updated", async () => {
    const f = setup({ agents: [], connections: [], expiries: [{ id: "credentials:made-up", expiresOn: perthDay(now - 8 * 86_400_000) }] });
    await runHubDailyChecks(f.env, async () => [], now);
    await runHubDailyChecks(f.env, async () => [], now + 86_400_000);
    assert.equal(f.posts.filter((p) => p.title.startsWith("Update passed renewal dates")).length, 1);
    assert.equal(outOfDateTask([{ id: "credentials:made-up", expiresOn: "2027-01-01" }], "2027-01-08").length, 0);
  });

  it("skips renewals:* during runHubDailyChecks and never POSTs them to Paperclip", async () => {
    const f = setup({ agents: [], connections: [], expiries: [{ id: "renewals:personal-plan", expiresOn: perthDay(now + 3 * 86_400_000) }] });
    await runHubDailyChecks(f.env, async () => [], now);
    assert.equal(f.posts.length, 0);
    assert.equal(f.report().expiryThresholds, 0);
  });

  it("runs strictly read-only daily probes for zotero, edge-hub, josh-gateway, openclaw-cloud, hermes-cloud, telegram, and notion", async (t) => {
    const stored = new Map<string, string>();
    const seenUrls: string[] = [];
    const secretToken = "synthetic-bot-secret-token";
    t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
      const u = String(input);
      seenUrls.push(u);
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "manual");
      if (u === "https://zotero.example.test/health") return Response.json({ ok: true });
      if (u === "https://mcp.joshsimpson.me/health") return Response.json({ ok: true });
      if (u === "https://openclaw.example.test/") return new Response("<html><title>OpenClaw</title>OpenClaw ready</html>", { status: 200 });
      if (u === "https://hermes.example.test/health") return Response.json({ ok: false });
      if (u === `https://api.telegram.org/bot${secretToken}/getMe`) return Response.json({ ok: true, result: { is_bot: true } });
      if (u === "https://api.notion.com/v1/users/me") {
        assert.equal(new Headers(init?.headers).get("notion-version"), "2026-03-11");
        return Response.json({ object: "user", id: "u-1" });
      }
      return new Response("unexpected", { status: 404 });
    });
    const env = {
      HUB_REGISTRY_CHECKS: JSON.stringify({
        agents: [],
        connections: ["zotero", "edge-hub", "josh-gateway", "openclaw-cloud", "hermes-cloud", "telegram", "notion", "todoist"],
        expiries: [],
      }),
      OAUTH_KV: {
        get(key: string, type?: string) { const v = stored.get(key); return v && type === "json" ? JSON.parse(v) : v ?? null; },
        put(key: string, value: string) { stored.set(key, value); },
        delete(key: string) { stored.delete(key); },
      },
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null, getSummary: async () => ({ monitors: [] }) }) },
      ZOTERO_MCP_URL: "https://zotero.example.test",
      CF_ACCESS_CLIENT_ID: "cid",
      CF_ACCESS_CLIENT_SECRET: "csec",
      OPENCLAW_PUBLIC_URL: "https://openclaw.example.test",
      HERMES_AGENT_HEALTH_URL: "https://hermes.example.test/health",
      TELEGRAM_BOT_TOKEN: secretToken,
      NOTION_SEARCH_TOKEN: "ntn_synthetic_fixture",
    } as unknown as Env;
    await runHubDailyChecks(env, async () => [], now);
    const report = JSON.parse(stored.get("hub-daily:report")!);
    assert.deepEqual(report.connections, [
      { id: "zotero", state: "ok" },
      { id: "edge-hub", state: "ok" },
      { id: "josh-gateway", state: "ok" },
      { id: "openclaw-cloud", state: "ok" },
      { id: "hermes-cloud", state: "failed" },
      { id: "telegram", state: "ok" },
      { id: "notion", state: "ok" },
      { id: "todoist", state: "unconfigured" },
    ]);
    assert.equal(JSON.stringify(report).includes(secretToken), false);
    assert.equal(seenUrls.length, 6);
    assert.equal(report.checked_at, new Date(now).toISOString());
  });

  it("does not treat an OpenClaw Access login page as healthy", async (t) => {
    const stored = new Map<string, string>();
    t.mock.method(globalThis, "fetch", async (input: string | URL) => {
      const u = String(input);
      if (u === "https://openclaw.example.test/") {
        return new Response("<html><title>Sign in · Cloudflare Access</title>OpenClaw</html>", { status: 200, headers: { "content-type": "text/html" } });
      }
      return new Response("unexpected", { status: 404 });
    });
    const env = {
      HUB_REGISTRY_CHECKS: JSON.stringify({ agents: [], connections: ["openclaw-cloud"], expiries: [] }),
      OAUTH_KV: {
        get(key: string, type?: string) { const v = stored.get(key); return v && type === "json" ? JSON.parse(v) : v ?? null; },
        put(key: string, value: string) { stored.set(key, value); },
        delete(key: string) { stored.delete(key); },
      },
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null, getSummary: async () => ({ monitors: [] }) }) },
      OPENCLAW_PUBLIC_URL: "https://openclaw.example.test",
    } as unknown as Env;
    await runHubDailyChecks(env, async () => [], now);
    const report = JSON.parse(stored.get("hub-daily:report")!);
    assert.deepEqual(report.connections, [{ id: "openclaw-cloud", state: "failed" }]);
  });

  it("runs optional A13 worker probes and daily page-fetch probe while blocking prescribing.tools", async (t) => {
    const stored = new Map<string, string>();
    const seen: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
      const u = String(input);
      seen.push(u);
      assert.equal(init?.method, "GET");
      assert.equal(init?.redirect, "manual");
      if (u.startsWith("https://mcp-")) {
        assert.equal(new Headers(init?.headers).get("CF-Access-Client-Id"), "cid");
        assert.equal(new Headers(init?.headers).get("CF-Access-Client-Secret"), "csec");
        return Response.json({ ok: true });
      }
      if (u === "https://psychiatry.tools/" || u === "https://psychiatry.tools") return new Response("<html>ok</html>", { status: 200 });
      return new Response("unexpected", { status: 404 });
    });
    const env = {
      HUB_REGISTRY_CHECKS: JSON.stringify({
        agents: [],
        connections: ["josh-mcp-broker", "josh-mcp-comms", "josh-mcp-control", "josh-estate-mcp-portal", "page-fetch"],
        expiries: [],
      }),
      OAUTH_KV: {
        get(key: string, type?: string) { const v = stored.get(key); return v && type === "json" ? JSON.parse(v) : v ?? null; },
        put(key: string, value: string) { stored.set(key, value); },
        delete(key: string) { stored.delete(key); },
      },
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
      CF_ACCESS_CLIENT_ID: "cid",
      CF_ACCESS_CLIENT_SECRET: "csec",
      MCP_BROKER_HEALTH_URL: "https://mcp-broker.joshsimpson.me/health",
      MCP_COMMS_HEALTH_URL: "https://mcp-comms.joshsimpson.me/health",
      MCP_CONTROL_HEALTH_URL: "https://mcp-control.joshsimpson.me/health",
      MCP_PORTAL_HEALTH_URL: "https://mcp-portal.joshsimpson.me/health",
    } as unknown as Env;
    await runHubDailyChecks(env, async () => [], now);
    const report = JSON.parse(stored.get("hub-daily:report")!);
    assert.deepEqual(report.connections, [
      { id: "josh-mcp-broker", state: "ok" },
      { id: "josh-mcp-comms", state: "ok" },
      { id: "josh-mcp-control", state: "ok" },
      { id: "josh-estate-mcp-portal", state: "ok" },
      { id: "page-fetch", state: "ok" },
    ]);
    assert.equal(seen.length, 5);

    // Blocked prescribing.tools host must never be fetched
    const blockedEnv = {
      ...env,
      PAGE_FETCH_PROBE_URL: "https://prescribing.tools",
    } as unknown as Env;
    await runHubDailyChecks(blockedEnv, async () => [], now + 86_400_000);
    assert.equal(seen.some((u) => u.includes("prescribing.tools")), false);
    const blockedReport = JSON.parse(stored.get("hub-daily:report")!);
    assert.equal(blockedReport.connections.find((c: { id: string }) => c.id === "page-fetch")?.state, "unconfigured");
  });

  it("uses MCP_GATEWAY_HEALTH_URL when set and rejects oversized outlook/paperclip probe bodies", async (t) => {
    const stored = new Map<string, string>();
    const seenUrls: string[] = [];
    const oversized = JSON.stringify({ pad: "x".repeat(70 * 1024) });
    t.mock.method(globalThis, "fetch", async (input: string | URL) => {
      const u = String(input);
      seenUrls.push(u);
      if (u === "https://gateway-override.example.test/health") return Response.json({ ok: true });
      if (u === "https://mail.example.test/mcp") return new Response(oversized, { status: 200 });
      return new Response("unexpected", { status: 404 });
    });
    const env = {
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
      HUB_REGISTRY_CHECKS: JSON.stringify({ agents: [], connections: ["josh-gateway", "outlook-local", "paperclip"], expiries: [] }),
      OAUTH_KV: {
        get(key: string, type?: string) { const v = stored.get(key); return v && type === "json" ? JSON.parse(v) : v ?? null; },
        put(key: string, value: string) { stored.set(key, value); },
        delete(key: string) { stored.delete(key); },
      },
      MCP_GATEWAY_HEALTH_URL: "https://gateway-override.example.test/health",
      MAIL_MCP_URL: "https://mail.example.test",
      MAIL_MCP_TOKEN: "fixture",
      CF_ACCESS_CLIENT_ID: "cid",
      CF_ACCESS_CLIENT_SECRET: "csec",
      PAPERCLIP_API_KEY: "shared-fixture",
      PAPERCLIP_ALERTS_API_KEY: "dedicated-fixture",
      PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
      PAPERCLIP_COMPANY_ID: "company",
      PAPERCLIP_SERVICE: { async fetch(_url: string, init?: RequestInit) {
        if (init?.method === "POST") return Response.json({ id: "t1" });
        return new Response(oversized, { status: 200 });
      } },
    } as unknown as Env;
    await runHubDailyChecks(env, async () => [], now);
    const report = JSON.parse(stored.get("hub-daily:report")!);
    assert.deepEqual(seenUrls.sort(), ["https://gateway-override.example.test/health", "https://mail.example.test/mcp"]);
    assert.deepEqual(report.connections, [
      { id: "josh-gateway", state: "ok" },
      { id: "outlook-local", state: "failed" },
      { id: "paperclip", state: "failed" },
    ]);
  });
});
