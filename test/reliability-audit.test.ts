import assert from "node:assert/strict";
import { readAgentAnswers, saveAgentAnswers } from "../src/agentAnswers.ts";
import { agentRoster } from "../src/agentRoster.ts";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { buildMonitorTargets, probeEndpoint } from "../src/monitor.ts";
import { isRetiredMonitorTarget, observedMonitorStatus } from "../src/monitorStatus.ts";
import { findPlaybook } from "../src/playbooks.ts";
import { runLibraryDaily, LIBRARY_DAILY_ID, LIBRARY_DAILY_KEY } from "../src/libraryDaily.ts";
import { LIBRARY_HIDES_KEY, LIBRARY_READINGS_KEY } from "../src/libraryHides.ts";
import { withLibraryHides } from "./libraryHidesFixture.ts";
import { collectHealth, evaluateHealthAlerts, oldestWaitingWork, renderHealthHtml } from "../src/health.ts";
import { listCheckins } from "../src/hub.ts";
import { ensureOpsSchema } from "../src/opsDb.ts";
import { runFinishedTaskCopyCheck } from "../src/finishedTaskCopy.ts";
import { redeliverFailedGithubWebhooks } from "../src/webhookRedelivery.ts";
import { sendTelegramMessage } from "../src/telegram.ts";
import type { Env } from "../src/types.ts";

function memoryD1() {
  const db = new DatabaseSync(":memory:");
  const prep = (sql: string) => {
    let args: unknown[] = [];
    const stmt = {
      bind(...a: unknown[]) { args = a; return stmt; },
      async run() {
        const r = db.prepare(sql).run(...(args as []));
        return { success: true, meta: { changes: Number(r.changes) } };
      },
      async first<T>() { return ((db.prepare(sql).get(...(args as [])) as T | undefined) ?? null); },
      async all<T>() { return { success: true, results: db.prepare(sql).all(...(args as [])) as T[], meta: {} }; },
    };
    return stmt;
  };
  return {
    raw: db,
    d1: {
      prepare: prep,
      async batch(list: Array<{ run(): Promise<unknown> }>) {
        const out = [];
        for (const s of list) out.push(await s.run());
        return out;
      },
      async exec(sql: string) { db.exec(sql); return { count: 1, duration: 1 }; },
    } as unknown as D1Database,
  };
}

function memoryKV(initial: Record<string, string> = {}): KVNamespace {
  const m = new Map(Object.entries(initial));
  return {
    async get(k: string, type?: string) {
      const v = m.get(k) ?? null;
      if (v === null) return null;
      return type === "json" ? JSON.parse(v) : v;
    },
    async put(k: string, v: string) { m.set(k, v); },
    async delete(k: string) { m.delete(k); },
    async list() { return { keys: [...m.keys()].map((name) => ({ name })), list_complete: true }; },
  } as unknown as KVNamespace;
}

describe("retired crosswalk monitor handling", () => {
  it("classifies both crosswalk-relay and openclaw-crosswalk-relay as retired", () => {
    const now = Date.parse("2026-12-27T10:00:00Z");
    for (const target of ["crosswalk-relay", "openclaw-crosswalk-relay"]) {
      assert.equal(isRetiredMonitorTarget(target), true);
      assert.equal(observedMonitorStatus({
        target,
        last_ok: 0,
        consecutive_failures: 9,
        last_checked_at: "2026-12-17T00:00:00Z",
      }, now), "retired");
    }
    assert.equal(isRetiredMonitorTarget("paperclip-hub"), false);
  });

  it("collectHealth marks openclaw-crosswalk-relay retired even in persist=true mode and evaluateHealthAlerts ignores it", async () => {
    const now = Date.parse("2026-12-27T10:00:00Z");
    const recorded: Array<{ sourceKey: string; op: string }> = [];
    const env = {
      ALERTS_TO_PAPERCLIP: "health-only",
      OAUTH_KV: memoryKV(),
      PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
      PAPERCLIP_COMPANY_ID: "co-1",
      PAPERCLIP_ALERTS_API_KEY: "alerts-key",
      PAPERCLIP_API_KEY: "shared-key",
      PAPERCLIP_SERVICE: { fetch: async () => Response.json([{ id: "a1", name: "hermes-cloud", status: "idle", lastHeartbeatAt: new Date(now - 30 * 60_000).toISOString() }]) },
      RECOVERY_QUEUE: { metrics: async () => ({ backlogCount: 0 }) },
      HUB_STATE: {
        idFromName: () => "primary",
        get: () => ({
          getSummary: async () => ({
            inboxQueued: 0,
            monitors: [
              { target: "openclaw-crosswalk-relay", last_ok: 0, consecutive_failures: 5, last_checked_at: new Date(now - 60_000).toISOString(), last_code: 503 },
              { target: "crosswalk-relay", last_ok: 0, consecutive_failures: 5, last_checked_at: new Date(now - 60_000).toISOString(), last_code: 503 },
            ],
          }),
          countStalledInbox: async () => 0,
          recordAlertEvent: async (ev: { sourceKey: string; op: string }) => { recorded.push(ev); return { inserted: true }; },
        }),
      },
    } as unknown as Env;

    const report = await collectHealth(env, { nowMs: now, persist: true });
    assert.deepEqual(report.monitors, [
      { target: "openclaw-crosswalk-relay", status: "retired" },
      { target: "crosswalk-relay", status: "retired" },
    ]);
    await evaluateHealthAlerts(env, {
      ...report,
      monitors: [{ target: "openclaw-crosswalk-relay", status: "down" }, { target: "crosswalk-relay", status: "down" }],
    }, now);
    assert.equal(recorded.some((e) => e.sourceKey.includes("crosswalk")), false);
  });
});

describe("core Cloudflare Worker optional probes and playbooks", () => {
  it("adds optional probes only when their env URLs are configured and maps each to a dedicated playbook", () => {
    const base = { PAPERCLIP_PUBLIC_URL: "https://p.example", OPENCLAW_PUBLIC_URL: "https://o.example" } as unknown as Env;
    const withoutOpt = buildMonitorTargets(base).map((t) => t.name);
    for (const name of ["josh-mcp-gateway", "josh-telegram-bots", "josh-approval-notary"]) {
      assert.equal(withoutOpt.includes(name), false);
    }

    const withOpt = buildMonitorTargets({
      ...base,
      MCP_GATEWAY_HEALTH_URL: "https://mcp.joshsimpson.me/health",
      TELEGRAM_BOTS_HEALTH_URL: "https://bots.joshsimpson.me/health",
      APPROVAL_NOTARY_HEALTH_URL: "https://tg-notary.joshsimpson.me/health",
    } as unknown as Env);

    for (const [name, url] of [
      ["josh-mcp-gateway", "https://mcp.joshsimpson.me/health"],
      ["josh-telegram-bots", "https://bots.joshsimpson.me/health"],
      ["josh-approval-notary", "https://tg-notary.joshsimpson.me/health"],
    ] as const) {
      const target = withOpt.find((t) => t.name === name);
      assert.equal(target?.url, url);
      assert.equal(target?.expectJsonOk, true);
      const pb = findPlaybook(`monitor:${name}`);
      assert.equal(pb.id, `monitor-${name}`);
      assert.ok(pb.autoAction);
      assert.ok(pb.steps.length >= 2 && pb.steps.length <= 4);
      for (const s of pb.steps) {
        assert.ok(s.length <= 140);
        assert.doesNotMatch(s, /retry|press|\bask josh\b|\btell josh\b|\bfor josh(?![-\w])/i);
      }
    }
  });

  it("caps oversized JSON health responses in probeEndpoint", async () => {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, pad: "x".repeat(70 * 1024) }), { status: 200 });
      const res = await probeEndpoint({
        name: "josh-mcp-gateway",
        url: "https://mcp.joshsimpson.me/health",
        expectedStatuses: [200],
        expectJsonOk: true,
      });
      assert.equal(res.ok, false);
      assert.equal(res.error, "Health JSON response too large");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("libraryDaily diagnostics and whitespace normalization", () => {
  it("reports fixed LibraryHidesError wording when clinical hides lists are missing without leaking query or title", async () => {
    const now = Date.parse("2026-12-27T01:00:00Z");
    const db = memoryD1();
    const env = {
      OPS_DB: db.d1,
      OAUTH_KV: memoryKV({ [LIBRARY_DAILY_KEY]: JSON.stringify({ query: "secret query", title: "Secret Doc" }) }),
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
      PUBLIC_RAG_SEARCH: { search: async () => ({ chunks: [] }) },
    } as unknown as Env;
    await runLibraryDaily(env, now);
    const row = (await listCheckins(env, now))!.find((r) => r.agent === LIBRARY_DAILY_ID)!;
    assert.equal(row.observed, "fail");
    assert.match(row.note ?? "", /^library paused: its list of wrong pages( readings)? is missing$/);
    assert.equal((row.note ?? "").includes("secret query"), false);
    assert.equal((row.note ?? "").includes("Secret Doc"), false);
  });

  it("matches exact title across collapsed whitespace when hides lists are present", async () => {
    const now = Date.parse("2026-12-27T01:00:00Z");
    const db = memoryD1();
    const kv = withLibraryHides(memoryKV({
      [LIBRARY_DAILY_KEY]: JSON.stringify({ query: "quokka garden", title: "Made Up  Guide" }),
    }));
    assert.ok(await kv.get(LIBRARY_HIDES_KEY));
    assert.ok(await kv.get(LIBRARY_READINGS_KEY));
    const env = {
      GATEWAY_READS: { searchPublicCanary: async () => ({ state: "ok", items: [
        { key: "k/1", title: "Made\u00a0Up Guide", metadata: { privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 } },
      ] }) },
      OPS_DB: db.d1,
      OAUTH_KV: kv,
      HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: async () => null }) },
      PUBLIC_RAG_SEARCH: { search: async () => ({ chunks: [{ text: "ok", item: { key: "k/1", metadata: { title: "Made\u00a0Up Guide", privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 } } }] }) },
    } as unknown as Env;
    await runLibraryDaily(env, now);
    const row = (await listCheckins(env, now))!.find((r) => r.agent === LIBRARY_DAILY_ID)!;
    assert.equal(row.observed, "ok");
    assert.equal(row.note, "found at rank 1");
  });
});

describe("cloud agent health check-in evidence and wording", () => {
  it("matches hyphenated and spaced assignees in oldestWaitingWork", () => {
    const now = Date.parse("2026-12-27T10:00:00Z");
    const cache = {
      built_at: now - 60_000,
      count: 1,
      withheld: 0,
      truncated: false,
      issues: [{ id: "1", title: "t", snippet: "", text: "", status: "todo", assignee: "Hermes Cloud", updatedAt: new Date(now - 3 * 3_600_000).toISOString() }],
    };
    const since = oldestWaitingWork(cache, "hermes-cloud", now - 5 * 3_600_000, now);
    assert.equal(since, now - 3 * 3_600_000);
  });

  it("does not falsely alarm a cloud agent with no Paperclip run when it has a fresh Hub check-in and no waiting work, and clarifies wording when work is waiting", async () => {
    const now = Date.parse("2026-12-27T10:00:00Z");
    const db = memoryD1();
    db.raw.exec(`CREATE TABLE agent_checkins (agent TEXT PRIMARY KEY, kind TEXT NOT NULL, host TEXT, version TEXT, rules_version TEXT, status TEXT NOT NULL, note TEXT, interval_min INTEGER NOT NULL, lane TEXT NOT NULL DEFAULT 'system', rules_json TEXT, metrics_json TEXT, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL)`);
    db.raw.prepare("INSERT INTO agent_checkins (agent, kind, status, interval_min, first_seen_at, last_seen_at) VALUES (?, 'agent', 'ok', 60, ?, ?)")
      .run("hermes-cloud", new Date(now - 10 * 60_000).toISOString(), new Date(now - 5 * 60_000).toISOString());

    const makeEnv = (issues: unknown[]) => ({
      OPS_DB: db.d1,
      ALERTS_TO_PAPERCLIP: "true",
      OAUTH_KV: memoryKV({
        "cache:paperclip-issues:v1": JSON.stringify({ built_at: now - 60_000, count: issues.length, withheld: 0, truncated: false, issues }),
      }),
      PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
      PAPERCLIP_COMPANY_ID: "co-1",
      PAPERCLIP_API_KEY: "k",
      PAPERCLIP_SERVICE: { fetch: async () => Response.json([{ id: "hc", name: "hermes-cloud", status: "idle", lastHeartbeatAt: null }]) },
      HUB_STATE: {
        idFromName: () => "primary",
        get: () => ({
          getSummary: async () => ({ inboxQueued: 0, monitors: [] }),
          countStalledInbox: async () => 0,
          recordAlertEvent: async (ev: { title: string; detail: string; sourceKey: string }) => { events.push(ev); return { inserted: true }; },
        }),
      },
    } as unknown as Env);

    const events: Array<{ title: string; detail: string; sourceKey: string }> = [];
    const quiet = await collectHealth(makeEnv([]), { nowMs: now });
    assert.deepEqual(quiet.agents.silent, []);
    assert.equal(quiet.agents.items[0].checkinFresh, true);
    assert.equal(quiet.agents.items[0].confirmedHealthy, false);

    const waiting = await collectHealth(makeEnv([
      { id: "1", title: "t", snippet: "", text: "", status: "todo", assignee: "Hermes Cloud", updatedAt: new Date(now - 3 * 3_600_000).toISOString() },
    ]), { nowMs: now });
    assert.deepEqual(waiting.agents.silent, ["hermes-cloud"]);
    assert.match(waiting.problems[0], /no Paperclip run for waiting work; Hub check-in fresh/);
    assert.match(await renderHealthHtml(waiting).text(), /check-in fresh/);

    // The whole way to the page: a made-up agent that goes silent while work waits is "waiting", which the Hub shows red.
    const env = makeEnv([]);
    await saveAgentAnswers(env, waiting, now);
    const shown = agentRoster({ agents: [{ id: "hermes-cloud", place: "VM" }], answers: await readAgentAnswers(env, now), out: [], talk: null, checkins: [], monitors: [], stopped: [], nowMs: now });
    assert.equal(shown.items[0].state, "waiting");

    await evaluateHealthAlerts(makeEnv([]), waiting, now);
    const ev = events.find((e) => e.sourceKey === "health:silent:hermes-cloud")!;
    assert.equal(ev.title, "Paperclip work waiting: hermes-cloud");
    assert.match(ev.detail, /Last Hub check-in:/);
    assert.match(ev.detail, /tracks its last Paperclip job/);
  });
});

describe("schema.sql parity, finishedTaskCopy bounds, and webhookRedelivery fetch options", () => {
  it("schema.sql defines alert_digest_queue, alert_digest_sent, and rule_source matching ensureOpsSchema", async () => {
    const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
    for (const table of ["alert_digest_queue", "alert_digest_sent", "rule_source"]) {
      assert.match(schema, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`));
    }
    const db = memoryD1();
    await ensureOpsSchema({ OPS_DB: db.d1 } as unknown as Env);
    const fromOps = db.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
    const db2 = new DatabaseSync(":memory:");
    db2.exec(schema);
    const fromSchema = db2.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
    assert.deepEqual(fromSchema, fromOps);
  });

  it("finishedTaskCopy rejects oversized streams without buffering past the cap", async () => {
    const origFetch = globalThis.fetch;
    try {
      let chunksSent = 0;
      const oversized = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksSent++;
          controller.enqueue(new Uint8Array(2 * 1024 * 1024));
        },
      });
      globalThis.fetch = async (url) => {
        if (String(url).includes("system-ledger")) return new Response(oversized, { status: 200 });
        return Response.json([]);
      };
      const env = {
        ALERTS_TO_PAPERCLIP: "true",
        OAUTH_KV: memoryKV(),
        PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
        PAPERCLIP_COMPANY_ID: "co-1",
        PAPERCLIP_API_KEY: "k",
        PAPERCLIP_SERVICE: { fetch: async () => Response.json([]) },
        HUB_STATE: { idFromName: () => "primary", get: () => ({ recordAlertEvent: async () => ({ inserted: true }) }) },
      } as unknown as Env;
      await runFinishedTaskCopyCheck(env, Date.parse("2026-12-27T01:00:00Z"));
      assert.ok(chunksSent <= 6, `stream should abort near 10 MiB cap, sent ${chunksSent} chunks`);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("webhookRedelivery passes redirect: manual and AbortSignal timeout", async () => {
    const inits: Array<RequestInit | undefined> = [];
    const env = {
      OAUTH_KV: memoryKV(),
      GITHUB_WEBHOOK_TOKEN: "gh-tok",
      HUB_STATE: { idFromName: () => "primary", get: () => ({ hasWebhookEvent: async () => false, recentStop: async () => null }) },
    } as unknown as Env;
    const out = await redeliverFailedGithubWebhooks(env, {
      owner: "BigSimmo",
      repo: "edge-platform",
      hookId: 42,
      dryRun: false,
      fetcher: async (_url, init) => {
        inits.push(init);
        if ((init?.method ?? "GET") === "GET") {
          return Response.json([{ id: 7, guid: "g-7", delivered_at: "2026-12-27T00:00:00Z", redelivery: false, status_code: 500, event: "push" }]);
        }
        return new Response(null, { status: 202 });
      },
    });
    assert.equal(out.ok, true);
    assert.deepEqual(out.redelivered, [7]);
    assert.equal(inits.length, 2);
    for (const init of inits) {
      assert.equal(init?.redirect, "manual");
      assert.ok(init?.signal instanceof AbortSignal);
    }
  });
});

describe("telegram error redaction and default timeout", () => {
  it("strips bot token and secrets from HTTP and network errors while keeping Telegram HTTP prefix and AbortSignal", async () => {
    const origFetch = globalThis.fetch;
    const token = "syn-bot-token-000";
    const env = { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: "12345" } as unknown as Env;
    try {
      let seenSignal: AbortSignal | null | undefined;
      globalThis.fetch = async (_url, init) => {
        seenSignal = init?.signal;
        return new Response(`bad https://api.telegram.org/bot${token}/sendMessage`, { status: 401 });
      };
      const httpErr = await sendTelegramMessage(env, "hi");
      assert.equal(httpErr.ok, false);
      assert.ok(seenSignal instanceof AbortSignal);
      assert.match(httpErr.error ?? "", /^Telegram HTTP 401: /);
      assert.equal((httpErr.error ?? "").includes(token), false);

      globalThis.fetch = async () => {
        throw new Error(`connect failed for https://api.telegram.org/bot${token}/sendMessage`);
      };
      const netErr = await sendTelegramMessage(env, "hi");
      assert.equal(netErr.ok, false);
      assert.equal((netErr.error ?? "").includes(token), false);
      assert.match(netErr.error ?? "", /\[REDACTED\]/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

