import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  CHECKIN_MAX_AGENTS,
  buildHubSummary,
  buildHubV3,
  handleCheckinPost,
  handleRuleManualPost,
  recordCheckin,
  validateCheckin,
} from "../src/hub.ts";
import { ACTION_HEADER, NOT_CONFIRMED, csrfProblem, handleHubAction } from "../src/hubActions.ts";
import { handleHubSearch } from "../src/hubSearch.ts";
import { reconcileRuleDrift, rulesDb } from "../src/hubRules.ts";
import { MAX_NEW_TASKS_PER_RUN, runHubDailyChecks } from "../src/hubDaily.ts";
import { listOpenIncidents, loadIncident, runIncidentCycle, type IncidentState } from "../src/incidents.ts";
import { dispatchTelegramAlert, flushAlertDigest } from "../src/alertBudget.ts";
import { classifyMonitor, observedMonitorStatus } from "../src/monitorStatus.ts";
import { validateBackupGate } from "../src/backupGate.ts";
import { validateRegistryStatus } from "../src/registryStatus.ts";
import { readAgentTalk } from "../src/agentTalk.ts";
import { ensureOpsSchema, pruneOpsDb, validateReadOnlySelectSql } from "../src/opsDb.ts";
import { EdgeHubState } from "../src/state.ts";
import type { Env } from "../src/types.ts";

function createMemoryD1(opts: { onBatch?: (count: number) => void; failFirstBatch?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  let failed = false;
  let batchCalls = 0;
  const makePrepared = (sql: string) => {
    let params: unknown[] = [];
    const stmt = {
      bind(...args: unknown[]) {
        params = args;
        return stmt;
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
    return stmt;
  };
  const d1 = {
    prepare: (sql: string) => makePrepared(sql),
    async batch(stmts: Array<{ run(): Promise<unknown> }>) {
      batchCalls++;
      opts.onBatch?.(stmts.length);
      if (opts.failFirstBatch && !failed) {
        failed = true;
        throw new Error("transient_d1_error");
      }
      await Promise.resolve();
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    async exec(sql: string) {
      db.exec(sql);
      return { count: 1, duration: 1 };
    },
  } as unknown as D1Database;
  return { d1, raw: db, getBatchCalls: () => batchCalls };
}

function createMemoryKV() {
  const store = new Map<string, string>();
  let puts = 0;
  let gets = 0;
  const kv = {
    async get(key: string, type?: string) {
      gets++;
      const val = store.get(key) ?? null;
      if (val !== null && type === "json") return JSON.parse(val);
      return val;
    },
    async put(key: string, value: string) {
      puts++;
      store.set(key, String(value));
    },
    async delete(key: string) {
      store.delete(key);
    },
    async list(opts?: { prefix?: string; limit?: number; cursor?: string }) {
      const prefix = opts?.prefix ?? "";
      const all = Array.from(store.keys()).filter((k) => k.startsWith(prefix)).sort();
      const start = opts?.cursor ? Number(opts.cursor) : 0;
      const limit = opts?.limit ?? 1000;
      const slice = all.slice(start, start + limit);
      const next = start + slice.length;
      return {
        keys: slice.map((name) => ({ name })),
        list_complete: next >= all.length,
        cursor: next >= all.length ? "" : String(next),
      };
    },
  } as unknown as KVNamespace;
  return { kv, store, getPuts: () => puts, getGets: () => gets, resetCounts: () => { puts = 0; gets = 0; } };
}

function b64url(s: string): string {
  return Buffer.from(s).toString("base64url");
}

function makeAccessJwt(email = "fixture-owner@example.test", aud = "aud-fixture"): string {
  const header = b64url(JSON.stringify({ alg: "RS256", kid: "k1" }));
  const payload = b64url(JSON.stringify({ email, aud: [aud], exp: Math.floor(Date.now() / 1000) + 3600 }));
  return `${header}.${payload}.sig`;
}

describe("hub audit races, validation, and ops hardening", () => {
  it("returns 400 invalid_json on invalid UTF-8 and non-object JSON bodies", async () => {
    const { d1 } = createMemoryD1();
    const env = { OPS_DB: d1 } as unknown as Env;
    const badUtf8 = new Request("https://edge.test/api/checkin", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: new Uint8Array([0xff, 0xfe, 0x80]),
    });
    const r1 = await handleCheckinPost(badUtf8, env);
    assert.equal(r1.status, 400);
    assert.equal(((await r1.json()) as { error: string }).error, "invalid_json");

    const nullReq = new Request("https://edge.test/api/rules-manual", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
    });
    const r2 = await handleRuleManualPost(nullReq, env);
    assert.equal(r2.status, 400);
    assert.equal(((await r2.json()) as { error: string }).error, "invalid_json");
  });

  it("hides patient numbers in check-in host and version", () => {
    const masked = validateCheckin({ agent: "alpha", host: "Jane Doe UMRN 1234567", version: "MRN 7654321" });
    assert.equal(masked.host, "Jane Doe UMRN [patient number hidden]");
    assert.doesNotMatch(JSON.stringify(masked), /1234567|7654321/);
    const ok = validateCheckin({ agent: "alpha", host: "pc-main", version: "2026.12.27" });
    assert.equal(ok.host, "pc-main");
    assert.equal(ok.version, "2026.12.27");
  });

  it("enforces CHECKIN_MAX_AGENTS atomically under concurrent inserts while preserving upserts and slash keys", async () => {
    const { d1, raw } = createMemoryD1();
    const env = { OPS_DB: d1 } as unknown as Env;
    const results = await Promise.allSettled(
      Array.from({ length: CHECKIN_MAX_AGENTS + 5 }, (_, i) =>
        recordCheckin(env, validateCheckin({ agent: `agent-${String(i).padStart(3, "0")}` }), 1_700_000_000_000 + i),
      ),
    );
    const okCount = results.filter((r) => r.status === "fulfilled").length;
    const cappedCount = results.filter((r) => r.status === "rejected" && r.reason?.message === "too_many_agents").length;
    assert.equal(okCount, CHECKIN_MAX_AGENTS);
    assert.equal(cappedCount, 5);

    const existing = await recordCheckin(env, validateCheckin({ agent: "agent-000", status: "warn" }), 1_700_000_100_000);
    assert.equal(existing.status, "warn");
    const total = raw.prepare("SELECT COUNT(*) AS n FROM agent_checkins WHERE instr(agent, '/') = 0").get() as { n: number };
    assert.equal(Number(total.n), CHECKIN_MAX_AGENTS);

    // Direct slash-keyed insert bypasses the 200 cap cleanly.
    const slash = await recordCheckin(env, { ...validateCheckin({ agent: "ai-rules" }), agent: "ai-rules/host" }, 1_700_000_200_000);
    assert.equal(slash.agent, "ai-rules/host");
  });

  it("uses readStopGate in buildHubSummary and buildHubV3 (DO error fails closed)", async () => {
    const { d1 } = createMemoryD1();
    const { kv } = createMemoryKV();
    const stateStub = {
      async recentStop() { throw new Error("do_boom"); },
      async getSummary() { return { monitors: [], inboxQueued: 0 }; },
      async getInboxStuck() { return { count: 0, oldestAgeMs: null, breakdown: null }; },
      async paperclipKeyRejected() { return false; },
    };
    const env = {
      OPS_DB: d1,
      OAUTH_KV: kv,
      HUB_STATE: { idFromName: () => "p", get: () => stateStub },
    } as unknown as Env;
    const sum = await buildHubSummary(env, 1_700_000_000_000);
    assert.equal(sum.tiles.estop.stopped, true);
    assert.equal(sum.tiles.estop.ok, false);

    const v3 = await buildHubV3(env, 1_700_000_000_000);
    const estopLine = v3.review?.lines.find((l) => /estop/i.test(l.area));
    if (estopLine) assert.notEqual(estopLine.status, "ok");
  });

  it("handles case-insensitive JSON Content-Type in hubActions and hubSearch", async () => {
    const req = new Request("https://hub.test/hub-api/action", {
      method: "POST",
      headers: { [ACTION_HEADER]: "1", "content-type": "Application/JSON; charset=utf-8" },
    });
    assert.equal(csrfProblem(req), null);

    const searchReq = new Request("https://hub.test/hub-api/search", {
      method: "POST",
      headers: { "content-type": "APPLICATION/JSON; charset=utf-8", "cf-access-jwt-assertion": makeAccessJwt() },
      body: JSON.stringify({ query: "test" }),
    });
    const env = { HUB_ACCESS_AUD: "aud-fixture", ACCESS_TEAM_DOMAIN: "team.test" } as unknown as Env;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ keys: [] })) as typeof fetch;
    try {
      const resp = await handleHubSearch(searchReq, env);
      assert.notEqual(resp.status, 415);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("enforces atomic D1 dedupe and 20/hr rate limit in handleHubAction", async () => {
    const { d1 } = createMemoryD1();
    const { kv } = createMemoryKV();
    const stateStub = { async recentStop() { return null; } };
    const env = {
      OPS_DB: d1,
      OAUTH_KV: kv,
      HUB_ACTIONS_ENABLED: "true",
      HUB_ACCESS_AUD: "aud-fixture",
      ACCESS_TEAM_DOMAIN: "team.test",
      PAPERCLIP_API_KEY: "pk_test",
      PAPERCLIP_COMPANY_ID: "c1",
      PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
      HUB_STATE: { idFromName: () => "p", get: () => stateStub },
    } as unknown as Env;

    const summary = {
      needs_you: {
        items: Array.from({ length: 25 }, (_, i) => ({ id: `item-${i}`, title: `Item ${i}`, detail: "d" })),
      },
    };
    let createdCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/cdn-cgi/access/certs")) return Response.json({ keys: [] });
      createdCalls++;
      await new Promise((r) => setTimeout(r, 10));
      return Response.json({ id: `id-${createdCalls}`, identifier: `JOSA-${createdCalls}` });
    }) as typeof fetch;

    // Bypass JWT crypto check by testing with a real-signed mock is unnecessary if we check rate limit directly via crypto.subtle
    // Generate an ephemeral RS256 keypair and serve its JWK from Access certs!
    const kp = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
    const signJwt = async () => {
      const h = b64url(JSON.stringify({ alg: "RS256", kid: "k1" }));
      const p = b64url(JSON.stringify({
        email: "fixture-owner@example.test",
        aud: ["aud-fixture"],
        iss: "https://team.test",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }));
      const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(`${h}.${p}`));
      return `${h}.${p}.${Buffer.from(sig).toString("base64url")}`;
    };
    const jwt = await signJwt();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/cdn-cgi/access/certs")) return Response.json({ keys: [{ ...jwk, kid: "k1", use: "sig", alg: "RS256" }] });
      createdCalls++;
      await new Promise((r) => setTimeout(r, 15));
      return Response.json({ id: `id-${createdCalls}`, identifier: `JOSA-${createdCalls}` });
    }) as typeof fetch;

    try {
      const post = (itemId: string) => handleHubAction(
        new Request("https://hub.test/hub-api/action", {
          method: "POST",
          headers: {
            [ACTION_HEADER]: "1",
            "content-type": "Application/JSON",
            "cf-access-jwt-assertion": jwt,
          },
          body: JSON.stringify({ item_id: itemId, verb: "retry" }),
        }),
        env,
        async () => summary,
      );

      // Simultaneous double-click on same item creates exactly 1 task.
      const [a, b] = await Promise.all([post("item-0"), post("item-0")]);
      assert.deepEqual([a.status, b.status].sort(), [200, 409]);
      assert.equal(createdCalls, 1);
      const conflict = a.status === 409 ? await a.json() : await b.json();
      assert.equal((conflict as { error: string }).error, NOT_CONFIRMED);

      // Simultaneous burst across 24 more items hits the global 20/hr cap cleanly.
      const burst = await Promise.all(Array.from({ length: 24 }, (_, i) => post(`item-${i + 1}`)));
      assert.equal(burst.filter((r) => r.status === 200).length, 19);
      assert.equal(burst.filter((r) => r.status === 429).length, 5);
      assert.equal(createdCalls, 20);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("chunks reconcileRuleDrift D1 batches to <= 100 statements", async () => {
    const batchSizes: number[] = [];
    const { d1, raw } = createMemoryD1({ onBatch: (n) => batchSizes.push(n) });
    const env = { OPS_DB: d1 } as unknown as Env;
    await rulesDb(env);
    for (let i = 0; i < 250; i++) {
      raw.prepare("INSERT INTO rule_source (path, sha, family, stale, snap) VALUES (?, ?, 'core', 0, '2026-12-27T00:00:00Z')")
        .run(`core/f-${i}.md`, "abcdef1234567890");
    }
    const checkins = [{
      agent: "codex", kind: "agent", host: null, version: null, rules_version: null, status: "ok" as const,
      note: null, interval_min: 30, lane: "system", rules_json: "{}", metrics_json: null,
      first_seen_at: "2026-12-27T00:00:00Z", last_seen_at: "2026-12-27T00:00:00Z",
      observed: "ok" as const, age_min: 0, heartbeat_expires_at: null, metrics: null,
    }];
    batchSizes.length = 0;
    const res = await reconcileRuleDrift(env, checkins, Date.parse("2026-12-27T00:00:00Z"));
    assert.equal(res.differing, 250);
    assert.deepEqual(batchSizes, [100, 100, 50]);
  });

  it("short-circuits hubDaily expiry loop before KV.get when cap is reached", async () => {
    const { kv, resetCounts } = createMemoryKV();
    const stateStub = { async recentStop() { return null; } };
    const expiries = Array.from({ length: 12 }, (_, i) => ({
      id: `credentials:item-${i}`,
      expiresOn: `2026-12-${String(20 + i).padStart(2, "0")}`,
    }));
    let created = 0;
    const env = {
      OAUTH_KV: kv,
      HUB_STATE: { idFromName: () => "p", get: () => stateStub },
      HUB_REGISTRY_CHECKS: JSON.stringify({ agents: [], connections: [], expiries }),
      PAPERCLIP_API_KEY: "shared",
      PAPERCLIP_ALERTS_API_KEY: "alerts-only",
      PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
      PAPERCLIP_COMPANY_ID: "c1",
      PAPERCLIP_SERVICE: {
        async fetch() {
          created++;
          return Response.json({ id: `t-${created}` });
        },
      },
    } as unknown as Env;
    let receiptGets = 0;
    const origGet = kv.get.bind(kv);
    (kv as unknown as { get: (k: string, t?: string) => Promise<unknown> }).get = (key: string, t?: string) => {
      if (key.startsWith("hub-daily:task:")) receiptGets++;
      return origGet(key, t as never);
    };
    resetCounts();
    await runHubDailyChecks(env, async () => [], Date.parse("2026-12-19T01:00:00Z"));
    assert.equal(created, MAX_NEW_TASKS_PER_RUN);
    // Only the first 5 receipts are read; the 7 deferred items never hit KV.get!
    assert.equal(receiptGets, MAX_NEW_TASKS_PER_RUN);
    const report = JSON.parse((await kv.get("hub-daily:report"))!) as { tasksDeferred: number };
    assert.equal(report.tasksDeferred, 7);
  });

  it("coalesces incident KV writes, keeps write-before-alert, leases per key, and paginates listOpenIncidents", async () => {
    const { kv, getPuts, resetCounts } = createMemoryKV();
    const { d1, raw } = createMemoryD1();
    const env = { OAUTH_KV: kv, OPS_DB: d1 } as unknown as Env;
    await ensureOpsSchema(env);

    // 1) Coalesced writes + write-before-alert ordering.
    let seenInAlert: IncidentState | null = null;
    resetCounts();
    await runIncidentCycle(
      env,
      [{ key: "monitor:svc", ok: false }],
      {
        async repair() { return { result: "re-probed", ok: false }; },
        async alert() { seenInAlert = await loadIncident(env, "monitor:svc"); },
        async recovered() {},
      },
      { nowMs: 1000 },
    );
    assert.equal(seenInAlert?.phase, "alerted");
    assert.equal(seenInAlert?.alert_pending, true);
    assert.equal(getPuts(), 2, "must coalesce from 4 rapid KV writes down to 2 (write-before-alert + final)");
    assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM incident_locks").get() as { n: number }).n, 0, "lease released");

    // 2) Overlapping cycle skips locked key instead of double-firing repair.
    let repairCount = 0;
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let letFirstFinish!: () => void;
    const firstHold = new Promise<void>((r) => { letFirstFinish = r; });
    const c1 = runIncidentCycle(
      env,
      [{ key: "monitor:locktest", ok: false }],
      {
        async repair() {
          repairCount++;
          releaseFirst();
          await firstHold;
          return { result: "held" };
        },
        async alert() {},
        async recovered() {},
      },
      { nowMs: 2000 },
    );
    await firstEntered;
    await runIncidentCycle(
      env,
      [{ key: "monitor:locktest", ok: false }],
      {
        async repair() { repairCount++; return { result: "dup" }; },
        async alert() {},
        async recovered() {},
      },
      { nowMs: 2000 },
    );
    letFirstFinish();
    await c1;
    assert.equal(repairCount, 1);

    // 3) Paginates listOpenIncidents past page 1 (>100 closed records).
    for (let i = 0; i < 110; i++) {
      await kv.put(
        `incident:v1:closed-${String(i).padStart(3, "0")}`,
        JSON.stringify({
          key: `closed-${String(i).padStart(3, "0")}`,
          phase: "closed", opened_at: 1000, repair_result: null, repaired_at: null,
          alerted_at: null, alert_kind: null, alert_pending: false, closed_at: 2000,
          alert_times: [], flap_alerted_at: null,
        }),
      );
    }
    await kv.put(
      "incident:v1:zzz-open",
      JSON.stringify({
        key: "zzz-open",
        phase: "alerted", opened_at: 5000, repair_result: "tried", repaired_at: null,
        alerted_at: 6000, alert_kind: "alert", alert_pending: false, closed_at: null,
        alert_times: [6000], flap_alerted_at: null,
      }),
    );
    const open = await listOpenIncidents(env);
    assert.ok(open.open.some((x) => x.key === "zzz-open"));
  });

  it("bases each incident lease on acquisition time after an earlier key exceeds lease lifetime", async () => {
    const { kv } = createMemoryKV();
    const { d1, raw } = createMemoryD1();
    const env = { OAUTH_KV: kv, OPS_DB: d1 } as unknown as Env;
    await ensureOpsSchema(env);

    const cycleStart = 1_700_000_000_000;
    let clock = cycleStart;
    const leaseNowMs = () => clock;
    const repairs = new Map<string, number>();
    const bump = (key: string) => repairs.set(key, (repairs.get(key) ?? 0) + 1);

    let signalSecondEntered!: () => void;
    const secondEntered = new Promise<void>((r) => { signalSecondEntered = r; });
    let releaseSecond!: () => void;
    const secondHold = new Promise<void>((r) => { releaseSecond = r; });

    const c1 = runIncidentCycle(
      env,
      [
        { key: "monitor:first-slow", ok: false },
        { key: "monitor:second-shared", ok: false },
      ],
      {
        async repair(key) {
          bump(key);
          if (key === "monitor:first-slow") {
            clock += 61_000;
            return { result: "slow-first" };
          }
          signalSecondEntered();
          await secondHold;
          return { result: "held-second" };
        },
        async alert() {},
        async recovered() {},
      },
      { nowMs: cycleStart, leaseNowMs },
    );

    await secondEntered;
    const r2 = await runIncidentCycle(
      env,
      [{ key: "monitor:second-shared", ok: false }],
      {
        async repair(key) {
          bump(key);
          return { result: "dup-second" };
        },
        async alert() {},
        async recovered() {},
      },
      { nowMs: clock, leaseNowMs },
    );

    releaseSecond();
    const r1 = await c1;

    assert.equal(repairs.get("monitor:first-slow"), 1);
    assert.equal(repairs.get("monitor:second-shared"), 1, "overlapping cycle must not double-repair shared second key");
    assert.equal(r1.errors, 0);
    assert.equal(r2.errors, 0);
    const secondState = await loadIncident(env, "monitor:second-shared");
    assert.equal(secondState?.opened_at, cycleStart, "incident timestamps stay on cycle nowMs clock");
    assert.equal((raw.prepare("SELECT COUNT(*) AS n FROM incident_locks").get() as { n: number }).n, 0, "both locks released");
  });

  it("renews claimed_at in alert_digest_sent between multi-part digest sends", async () => {
    const { d1, raw } = createMemoryD1();
    const { kv } = createMemoryKV();
    const stateStub = { async recentStop() { return null; } };
    const env = {
      OPS_DB: d1,
      OAUTH_KV: kv,
      TELEGRAM_BOT_TOKEN: "123:TEST",
      TELEGRAM_CHAT_ID: "42",
      HUB_STATE: { idFromName: () => "p", get: () => stateStub },
    } as unknown as Env;
    const t0 = Date.parse("2026-12-19T14:00:00Z");
    for (let i = 0; i < 45; i++) {
      await dispatchTelegramAlert(env, "x", {
        category: "routine_notice",
        digestText: `line-${String(i).padStart(2, "0")}-${"a".repeat(95)}`,
        nowMs: t0 + i,
      });
    }
    let sends = 0;
    const claims: number[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      sends++;
      const row = raw.prepare("SELECT claimed_at FROM alert_digest_sent").get() as { claimed_at: number } | undefined;
      if (row) claims.push(Number(row.claimed_at));
      await new Promise((r) => setTimeout(r, 5));
      return Response.json({ ok: true, result: { message_id: sends } });
    }) as typeof fetch;
    try {
      const flushAt = Date.parse("2026-12-19T23:30:00Z");
      const res = await flushAlertDigest(env, flushAt, flushAt);
      assert.equal(res.sent, true);
      assert.ok(sends >= 2, `expected multi-part digest, got ${sends} send(s)`);
      assert.ok(claims[1] >= claims[0], "second part claim timestamp must stay fresh/non-decreasing");
      assert.ok(claims[1] > flushAt, "claimed_at must be renewed after wall time elapsed");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("uses failuresBeforeAlert(target) in monitorStatus", () => {
    const now = Date.parse("2026-12-27T00:00:00Z");
    assert.equal(classifyMonitor({ last_ok: 0, consecutive_failures: 2, target: "mail-mcp" }), "degraded");
    assert.equal(classifyMonitor({ last_ok: 0, consecutive_failures: 3, target: "mail-mcp" }), "down");
    assert.equal(observedMonitorStatus({ last_ok: 0, consecutive_failures: 2, last_checked_at: "2026-12-27T00:00:00Z", target: "clinical-rag" }, now), "degraded");
    assert.equal(observedMonitorStatus({ last_ok: 0, consecutive_failures: 2, last_checked_at: "2026-12-27T00:00:00Z", target: "paperclip-hub" }, now), "down");
    assert.equal(classifyMonitor({ last_ok: 0, consecutive_failures: 2 }), "down");
  });

  it("rejects calendar rollover dates like 2026-02-30 in backupGate and registryStatus", () => {
    assert.throws(
      () => validateBackupGate({ checkedAt: "2026-02-30T00:00:00Z", ok: true, passed: 1, failed: 0, skipped: 0, kinds: [] }),
      /invalid_checkedAt/,
    );
    assert.throws(
      () => validateRegistryStatus({
        generatedAt: "2026-02-30",
        counts: { total: 0, expiring30: 0, expiring14: 0, expired: 0, retired: 0, stale: 0 },
        items: [],
      }),
      /invalid_generatedAt/,
    );
    assert.throws(
      () => validateRegistryStatus({
        generatedAt: "2026-02-28",
        counts: { total: 1, expiring30: 0, expiring14: 0, expired: 0, retired: 0, stale: 0 },
        items: [{ id: "a", kind: "token", owner: "josh", expiresOn: "2026-02-30", checkedOn: null, stale: false }],
      }),
      /invalid_item_expiresOn/,
    );
  });

  it("strips zero-width format characters before agentTalk WITHHELD_CONTENT check", async () => {
    const env = {
      PAPERCLIP_FEED_READ_KEY: "feed-key",
      PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test",
      PAPERCLIP_COMPANY_ID: "c1",
    } as unknown as Env;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/comments")) {
        return Response.json([
          { body: "Hidden <pri\u200bvate> tag", createdAt: "2026-12-27T00:00:00Z" },
          { body: "Mentions WA\u200d Health inside", createdAt: "2026-12-27T00:01:00Z" },
          { body: "Benign status update", createdAt: "2026-12-27T00:02:00Z" },
        ]);
      }
      return Response.json([
        {
          id: "00000000-0000-0000-0000-000000000001",
          identifier: "JOSA-10",
          title: "Normal open issue",
          visibility: "open",
        },
        {
          id: "00000000-0000-0000-0000-000000000002",
          identifier: "JOSA-11",
          title: "he\ufeffalth.wa.gov.au note",
          visibility: "open",
        },
      ]);
    }) as typeof fetch;
    try {
      const feed = await readAgentTalk(env);
      assert.ok(feed);
      assert.equal(feed.comments.length, 1);
      assert.equal(feed.comments[0].text, "Benign status update");
      assert.equal(feed.withheld, 2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("coalesces concurrent ensureOpsSchema calls, clears on failure, blocks sensitive tables, and prunes expired rows", async () => {
    const f = createMemoryD1({ failFirstBatch: true });
    const env = { OPS_DB: f.d1 } as unknown as Env;
    await assert.rejects(() => ensureOpsSchema(env), /transient_d1_error/);
    await Promise.all([ensureOpsSchema(env), ensureOpsSchema(env), ensureOpsSchema(env)]);
    assert.equal(f.getBatchCalls(), 2, "1 failed attempt + 1 coalesced successful init");

    for (const table of [
      "approvals",
      "approval_refusals",
      "alert_held",
      "alert_prefs_log",
      "hub_action_dedupe",
      "hub_action_rate",
      "incident_locks",
    ]) {
      assert.throws(() => validateReadOnlySelectSql(`SELECT * FROM ${table}`), /not readable/, table);
    }

    const nowMs = Date.parse("2026-12-27T00:00:00Z");
    const old31d = new Date(nowMs - 31 * 86_400_000).toISOString();
    const fresh5d = new Date(nowMs - 5 * 86_400_000).toISOString();
    f.raw.prepare("INSERT INTO webhook_audit (id, received_at, source, event_type, accepted, reason) VALUES ('old', ?, 'gh', 'push', 1, 'accepted')").run(old31d);
    f.raw.prepare("INSERT INTO webhook_audit (id, received_at, source, event_type, accepted, reason) VALUES ('new', ?, 'gh', 'push', 1, 'accepted')").run(fresh5d);
    f.raw.prepare("INSERT INTO hub_action_dedupe (dedupe_key, task_ref, expires_at) VALUES ('exp', NULL, ?)").run(nowMs - 1);
    f.raw.prepare("INSERT INTO hub_action_dedupe (dedupe_key, task_ref, expires_at) VALUES ('live', 'JOSA-1', ?)").run(nowMs + 1000);
    f.raw.prepare("INSERT INTO hub_action_rate (bucket, count, expires_at) VALUES (1, 5, ?)").run(nowMs - 1);
    f.raw.prepare("INSERT INTO incident_locks (key, token, expires_at) VALUES ('k', 't', ?)").run(nowMs - 1);

    // Works cleanly even before alert_prefs_log exists.
    await pruneOpsDb(env, { nowMs });
    assert.equal((f.raw.prepare("SELECT COUNT(*) AS n FROM webhook_audit").get() as { n: number }).n, 1);
    assert.equal((f.raw.prepare("SELECT COUNT(*) AS n FROM hub_action_dedupe").get() as { n: number }).n, 1);
    assert.equal((f.raw.prepare("SELECT COUNT(*) AS n FROM hub_action_rate").get() as { n: number }).n, 0);
    assert.equal((f.raw.prepare("SELECT COUNT(*) AS n FROM incident_locks").get() as { n: number }).n, 0);

    f.raw.exec("CREATE TABLE alert_prefs_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, alert TEXT NOT NULL, change TEXT NOT NULL)");
    f.raw.prepare("INSERT INTO alert_prefs_log (at, alert, change) VALUES (?, 'a', 'old')").run(nowMs - 91 * 86_400_000);
    f.raw.prepare("INSERT INTO alert_prefs_log (at, alert, change) VALUES (?, 'a', 'new')").run(nowMs - 10 * 86_400_000);
    await pruneOpsDb(env, { nowMs });
    assert.equal((f.raw.prepare("SELECT COUNT(*) AS n FROM alert_prefs_log").get() as { n: number }).n, 1);
  });

  it("prunes expired/revoked share_links older than noiseRetentionDays with best-effort R2 cleanup and chunking", async () => {
    const f = createMemoryD1();
    const deletedKeys: string[] = [];
    const env = {
      OPS_DB: f.d1,
      BACKUPS_R2: {
        async delete(key: string) {
          deletedKeys.push(key);
          if (key.includes("fail-delete")) throw new Error("r2_delete_failed");
        },
      },
    } as unknown as Env;
    await ensureOpsSchema(env);

    const noDb = await pruneOpsDb({} as unknown as Env);
    assert.deepEqual(noDb, { ok: false, monitorDeleted: 0, noiseDeleted: 0, sharesDeleted: 0 });

    const nowMs = Date.parse("2026-12-27T00:00:00Z");
    const created = new Date(nowMs - 20 * 86_400_000).toISOString();
    const old10d = new Date(nowMs - 10 * 86_400_000).toISOString();
    const recent2d = new Date(nowMs - 2 * 86_400_000).toISOString();
    const future2d = new Date(nowMs + 2 * 86_400_000).toISOString();
    const insert = f.raw.prepare(
      "INSERT INTO share_links (token, r2_key, filename, content_type, size_bytes, created_at, expires_at, revoked_at) VALUES (?, ?, 'a.txt', 'text/plain', 5, ?, ?, ?)",
    );
    insert.run("tok-expired-old", "shares/tok-expired-old/a.txt", created, old10d, null);
    insert.run("tok-revoked-old", "shares/tok-revoked-old/fail-delete.txt", created, future2d, old10d);
    insert.run("tok-expired-new", "shares/tok-expired-new/a.txt", created, recent2d, null);
    insert.run("tok-revoked-new", "shares/tok-revoked-new/a.txt", created, future2d, recent2d);
    insert.run("tok-active", "shares/tok-active/a.txt", created, future2d, null);

    const pruned = await pruneOpsDb(env, { noiseRetentionDays: 7, nowMs });
    assert.equal(pruned.ok, true);
    assert.equal(pruned.monitorDeleted, 0);
    assert.equal(pruned.noiseDeleted, 0);
    assert.equal(pruned.sharesDeleted, 2);
    assert.deepEqual(deletedKeys.sort(), [
      "shares/tok-expired-old/a.txt",
      "shares/tok-revoked-old/fail-delete.txt",
    ]);
    const remaining = (f.raw.prepare("SELECT token FROM share_links ORDER BY token").all() as { token: string }[]).map((r) => r.token);
    assert.deepEqual(remaining, ["tok-active", "tok-expired-new", "tok-revoked-new"]);

    // Verify chunked deletion (>50 rows) works even when BACKUPS_R2 is absent.
    for (let i = 0; i < 55; i++) {
      insert.run(`tok-bulk-${i}`, `shares/tok-bulk-${i}/a.txt`, created, old10d, null);
    }
    const bulkPruned = await pruneOpsDb({ OPS_DB: f.d1 } as unknown as Env, { noiseRetentionDays: 7, nowMs });
    assert.equal(bulkPruned.sharesDeleted, 55);
  });

  it("creates idx_alert_events_source_seq index in EdgeHubState", async () => {
    const db = new DatabaseSync(":memory:");
    const pending: Promise<unknown>[] = [];
    const ctx = {
      blockConcurrencyWhile: (fn: () => Promise<void>) => {
        const p = Promise.resolve().then(fn);
        pending.push(p);
        return p;
      },
      storage: {
        transactionSync: (fn: () => unknown) => fn(),
        sql: {
          exec(query: string, ...args: (string | number | null)[]) {
            if (!args.length && /CREATE (TABLE|INDEX)/.test(query)) {
              db.exec(query);
              return { toArray: () => [], one: () => undefined };
            }
            const rows = db.prepare(query).all(...args);
            return { toArray: () => rows, one: () => rows[0] };
          },
        },
        get: async () => undefined,
        put: async () => {},
        delete: async () => {},
      },
    } as unknown as DurableObjectState;
    new EdgeHubState(ctx, {} as Env);
    await Promise.all(pending);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='alert_events'").all() as Array<{ name: string }>;
    assert.ok(indexes.some((i) => i.name === "idx_alert_events_source_seq"));
  });
});
