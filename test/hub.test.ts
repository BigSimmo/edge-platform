import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.ts";
import { EdgeHubState } from "../src/state.ts";
import { collectCheckinObservations } from "../src/incidents.ts";
import {
  RULES_SOURCE_ID,
  buildHubSummary,
  compareRules,
  hubHostRouteAllowed,
  listCheckins,
  observeCheckin,
  recordCheckin,
  renderHubHtml,
  validateCheckin,
} from "../src/hub.ts";
import { HUB_PUBLIC_ASSET_PATHS, HUB_SW_JS, hubManifest, servePwaAsset } from "../src/hubPwa.ts";
import type { Env } from "../src/types.ts";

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


const env = () => ({ OPS_DB: createMemoryD1() }) as unknown as Env;

describe("hub check-ins", () => {
  it("validates and normalises a check-in", () => {
    const c = validateCheckin({ agent: "Hermes-Cloud", status: "ok", interval_min: 15, rules: { "b.md": "ABCDEF1", "a.md": "1234567" } });
    assert.equal(c.agent, "hermes-cloud");
    assert.equal(c.kind, "agent");
    assert.equal(c.lane, "system");
    assert.equal(c.rules_json, '{"a.md":"1234567","b.md":"abcdef1"}');
  });

  it("refuses bad fields", () => {
    for (const bad of [
      { agent: "" },
      { agent: "x y" },
      { agent: "a", status: "great" },
      { agent: "a", kind: "robot" },
      { agent: "a", lane: "secret" },
      { agent: "a", interval_min: 0 },
      { agent: "a", interval_min: 2.5 },
      { agent: "a", host: "<script>" },
      { agent: "a", rules: { "x.md": "not-a-hash" } },
      { agent: "a", rules: ["x"] },
      { agent: "a", note: 5 },
    ]) {
      assert.throws(() => validateCheckin(bad as Record<string, unknown>), /invalid_/);
    }
  });

  it("hides a patient number next to a name in the note", () => {
    const c = validateCheckin({ agent: "a", note: "Jane Citizen UMRN A1234567" });
    assert.equal(c.note, "Jane Citizen UMRN [patient number hidden]");
    assert.ok(!JSON.stringify(c).includes("A1234567"));
  });

  it("upserts one row per agent and keeps first_seen_at", async () => {
    const e = env();
    const t0 = Date.parse("2026-12-19T00:00:00Z");
    const first = await recordCheckin(e, validateCheckin({ agent: "codex" }), t0);
    const second = await recordCheckin(e, validateCheckin({ agent: "codex", status: "warn" }), t0 + 60000);
    assert.equal(second.first_seen_at, first.first_seen_at);
    const rows = await listCheckins(e, t0 + 60000);
    assert.equal(rows?.length, 1);
    assert.equal(rows?.[0].status, "warn");
  });

  it("marks a check-in stale after twice its interval", () => {
    const row = { ...validateCheckin({ agent: "a", interval_min: 10 }), first_seen_at: "2026-12-19T00:00:00Z", last_seen_at: "2026-12-19T00:00:00Z" };
    const t = Date.parse("2026-12-19T00:00:00Z");
    assert.equal(observeCheckin(row, t + 19 * 60000).observed, "ok");
    assert.equal(observeCheckin(row, t + 21 * 60000).observed, "stale");
  });

  it("retires a finished B8 proof while leaving live proof and ordinary stale observations intact", async () => {
    const token = "synthetic-edge-token";
    const e = { ...env(), EDGE_HUB_TOKEN: token };
    const post = (body: object, auth = true) => worker.fetch(new Request("https://edge.example/api/checkin", {
      method: "POST",
      headers: auth ? { authorization: `Bearer ${token}` } : {},
      body: JSON.stringify(body),
    }), e, {} as ExecutionContext);
    const t0 = Date.parse("2026-12-19T00:00:00Z");
    const later = t0 + 11 * 60_000;
    const input = validateCheckin({ agent: "b8-gate-test", kind: "connection", interval_min: 5 });
    const old = await recordCheckin(e, input, t0 - 60_000);
    const current = await recordCheckin(e, input, t0);
    await recordCheckin(e, { ...input, agent: "ordinary-connection" }, t0);
    const retire = { agent: input.agent, status: "retired", last_seen_at: current.last_seen_at };
    assert.equal((await post(retire, false)).status, 401);
    assert.equal((await post({ ...retire, agent: "ordinary-connection" })).status, 400);
    assert.equal((await post({ ...retire, last_seen_at: old.last_seen_at })).status, 409);
    const statuses = async (now: number) => (await buildHubSummary(e, now)).tiles.connections.items
      .map(({ name, status }) => [name, status]);
    assert.deepEqual(await statuses(later), [[input.agent, "stale"], ["ordinary-connection", "stale"]]);
    assert.ok((await collectCheckinObservations(e, later)).some((o) => o.key === `checkin:${input.agent}` && !o.ok));
    assert.equal((await post(retire)).status, 200);
    assert.equal((await post(retire)).status, 200, "retirement can be retried");
    assert.deepEqual(await statuses(later), [["ordinary-connection", "stale"]]);
    assert.deepEqual(await collectCheckinObservations(e, later), [
      { key: `checkin:${input.agent}`, ok: true }, { key: "checkin:ordinary-connection", ok: false },
    ]);
    await recordCheckin(e, input, later);
    assert.deepEqual(await statuses(later), [[input.agent, "ok"], ["ordinary-connection", "stale"]]);
  });
});

describe("rules source check-ins", () => {
  const token = "synthetic-edge-token";
  const request = (e: Env, view: string, body?: object, auth = true) =>
    worker.fetch(new Request(
      "https://edge.example/api/checkin" + (view ? "?id=ai-rules&view=" + view : ""),
      {
        method: body === undefined ? "GET" : "POST",
        headers: auth ? { authorization: "Bearer " + token, "content-type": "application/json" } : {},
        body: body === undefined ? undefined : JSON.stringify(body),
      },
    ), e, {} as ExecutionContext);

  const fixture = () => {
    const values = new Map();
    const storage = {
      sql: { exec: () => ({ toArray: () => [], one: () => ({ c: 0 }) }) },
      transactionSync: (fn: () => unknown) => fn(),
      get: async (key: string) => values.get(key),
      put: async (key: string, value: unknown) => { values.set(key, value); },
    };
    const e = { ...env(), EDGE_HUB_TOKEN: token, GITHUB_RULES_READ_TOKEN: "fixture-read-token", CLOUD_RULES_CANARY_HOST: "fixture-" + crypto.randomUUID() };
    const restart = () => {
      const state = new EdgeHubState({ storage, blockConcurrencyWhile: (fn: Function) => fn() }, e);
      e.HUB_STATE = { idFromName: () => "primary", get: () => state } as unknown as Env["HUB_STATE"];
    };
    restart();
    return { e, restart };
  };
  const session = {
    host: "worker-fixture", source: "session", manifest_sha256: "a".repeat(64),
    commit: "b".repeat(40), reported_utc: "2026-12-19T09:00:00Z", status: "installed", hold: false,
  };
  const envelope = { agent: "ai-rules", kind: "source" };

  const clock = (t: { mock: { timers: { enable: (o: object) => void } } }, iso = "2026-12-19T09:00:00Z") =>
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(iso) });
  const tick = (t: { mock: { timers: { tick: (ms: number) => void } } }, ms: number) => t.mock.timers.tick(ms);
  const MIN = 60_000;

  it("stores the session report in agent_checkins and preserves the canonical source check-in", async (t) => {
    clock(t);
    const { e } = fixture();
    assert.equal((await request(e, "", { ...envelope, rules: { "core.md": "abcdef0" } })).status, 200);
    assert.equal((await request(e, "", { ...envelope, ...session })).status, 200);
    assert.deepEqual(await (await request(e, "reports")).json(), [session]);
    assert.equal((await listCheckins(e))?.[0].rules_json, '{"core.md":"abcdef0"}');
    assert.equal((await listCheckins(e))?.length, 1);
    const count = await e.OPS_DB!.prepare("SELECT COUNT(*) AS n FROM agent_checkins").first<{ n: number }>();
    assert.equal(count?.n, 2);
  });

  it("rejects invalid, incomplete and extra fields and keeps reads behind edge auth", async (t) => {
    clock(t);
    const { e } = fixture();
    for (const bad of [
      { agent: "other" }, { kind: "agent" }, { host: "a/b" }, { host: " worker" }, { host: "worker\n" },
      { source: "disk" }, { manifest_sha256: "a".repeat(63) }, { commit: "z".repeat(40) }, { commit: "b".repeat(40) + "\n" },
      { reported_utc: "2026-02-30T09:00:00Z" }, { reported_utc: "2026-12-19T09:00:00+00:00" },
      { status: "ok" }, { hold: "false" }, { hold: undefined }, { note: "extra" },
    ]) {
      const body = { ...envelope, ...session, ...bad };
      const status = (await request(e, "", body)).status;
      // agent/kind mismatches are not fingerprint check-ins; they take the ordinary path.
      if ("agent" in bad || "kind" in bad) assert.notEqual(status, 500, JSON.stringify(bad));
      else assert.equal(status, 400, JSON.stringify(bad));
    }
    const { source: _, ...missingSource } = session;
    assert.equal((await request(e, "", { ...envelope, ...missingSource })).status, 400);
    for (const view of ["reports", "canary", "manifest"]) {
      assert.equal((await request(e, view, undefined, false)).status, 401);
    }
    assert.deepEqual(await (await request(e, "reports")).json(), []);
  });

  it("lists the newest report per host by server receive time, not reported_utc", async (t) => {
    clock(t);
    const { e } = fixture();
    const file = { ...session, source: "file", reported_utc: "2026-12-19T09:05:00Z" };
    const other = { ...session, host: "another-fixture" };
    for (const report of [file, other, session]) {
      assert.equal((await request(e, "", { ...envelope, ...report })).status, 200);
      tick(t, 1000);
    }
    assert.deepEqual(await (await request(e, "reports")).json(), [other, session]);
  });

  it("serves the configured canary with the server receive time of its newest report", async (t) => {
    clock(t);
    const { e } = fixture();
    await request(e, "", { ...envelope, ...session });
    assert.equal((await request(e, "canary")).status, 404);
    const canary = { ...session, host: e.CLOUD_RULES_CANARY_HOST };
    await request(e, "", { ...envelope, ...canary });
    tick(t, 12 * MIN);
    await request(e, "", { ...envelope, ...canary, status: "unchanged", reported_utc: "2026-12-19T09:12:00Z" });
    tick(t, 3 * MIN);
    await request(e, "", { ...envelope, ...session, reported_utc: "2026-12-19T09:15:00Z", hold: true });
    assert.deepEqual(await (await request(e, "canary")).json(), {
      status: "unchanged", manifest_sha256: canary.manifest_sha256, installed_utc: "2026-12-19T09:00:00.000Z",
      checked_utc: "2026-12-19T09:12:00.000Z", hold: false, source: "session",
    });
    tick(t, 5 * MIN);
    await request(e, "", { ...envelope, ...canary, status: "rolled-back", reported_utc: "2026-12-19T09:20:00Z", hold: true });
    assert.deepEqual(await (await request(e, "canary")).json(), {
      status: "rolled-back", manifest_sha256: canary.manifest_sha256, installed_utc: "2026-12-19T09:20:00.000Z",
      checked_utc: "2026-12-19T09:20:00.000Z", hold: true, source: "session",
    });
  });

  it("does not let a sender clock drive installed_utc or last_seen_at", async (t) => {
    clock(t);
    const { e } = fixture();
    const canary = { ...session, host: e.CLOUD_RULES_CANARY_HOST };
    assert.equal((await request(e, "", { ...envelope, ...canary, reported_utc: "2026-12-19T03:00:00Z" })).status, 200);
    assert.deepEqual(await (await request(e, "canary")).json(), {
      status: "installed", manifest_sha256: canary.manifest_sha256, installed_utc: "2026-12-19T09:00:00.000Z",
      checked_utc: "2026-12-19T09:00:00.000Z", hold: false, source: "session",
    });
  });

  it("rejects a report dated more than five minutes ahead of the server", async (t) => {
    clock(t);
    const { e } = fixture();
    assert.equal((await request(e, "", { ...envelope, ...session, reported_utc: "2026-12-19T09:06:00Z" })).status, 400);
    assert.equal((await request(e, "", { ...envelope, ...session, reported_utc: "2026-12-19T09:05:00Z" })).status, 200);
  });

  it("restarts the streak after a failing report", async (t) => {
    clock(t);
    const { e } = fixture();
    const canary = { ...session, host: e.CLOUD_RULES_CANARY_HOST };
    await request(e, "", { ...envelope, ...canary });
    tick(t, 10 * MIN);
    await request(e, "", { ...envelope, ...canary, status: "refused" });
    tick(t, 10 * MIN);
    await request(e, "", { ...envelope, ...canary });
    const view = await (await request(e, "canary")).json() as { installed_utc: string };
    assert.equal(view.installed_utc, "2026-12-19T09:20:00.000Z");
  });

  it("restarts the streak when more than 45 minutes pass between reports", async (t) => {
    clock(t);
    const { e } = fixture();
    const canary = { ...session, host: e.CLOUD_RULES_CANARY_HOST };
    await request(e, "", { ...envelope, ...canary });
    tick(t, 45 * MIN);
    await request(e, "", { ...envelope, ...canary, status: "unchanged" });
    assert.equal(((await (await request(e, "canary")).json()) as { installed_utc: string }).installed_utc, "2026-12-19T09:00:00.000Z");
    tick(t, 46 * MIN);
    await request(e, "", { ...envelope, ...canary, status: "unchanged" });
    assert.equal(((await (await request(e, "canary")).json()) as { installed_utc: string }).installed_utc, "2026-12-19T10:31:00.000Z");
  });

  it("never starts or extends a healthy streak from file-sourced reports", async (t) => {
    clock(t);
    const { e } = fixture();
    const canary = { ...session, host: e.CLOUD_RULES_CANARY_HOST };
    await request(e, "", { ...envelope, ...canary, source: "file" });
    const first = await (await request(e, "canary")).json() as { status: string; installed_utc: string | null; source: string };
    assert.equal(first.source, "file");
    assert.notEqual(first.status, "installed");
    assert.equal(first.installed_utc, null);
    tick(t, 5 * MIN);
    await request(e, "", { ...envelope, ...canary });
    tick(t, 5 * MIN);
    await request(e, "", { ...envelope, ...canary, source: "file", status: "unchanged" });
    tick(t, 5 * MIN);
    await request(e, "", { ...envelope, ...canary, status: "unchanged" });
    const view = await (await request(e, "canary")).json() as { status: string; installed_utc: string; source: string };
    assert.equal(view.source, "session");
    assert.equal(view.status, "unchanged");
    assert.equal(view.installed_utc, "2026-12-19T09:15:00.000Z");
  });

  it("normalises the agent id before routing so malformed variants get 400", async (t) => {
    clock(t);
    const { e } = fixture();
    assert.equal((await request(e, "", { agent: " AI-Rules", kind: "source", ...session })).status, 400);
    assert.equal((await request(e, "", { agent: "ai-rules", kind: " Source", ...session })).status, 400);
    assert.deepEqual(await (await request(e, "reports")).json(), []);
  });

  it("marks the canary receipt stale when its last report is over 45 minutes old", async (t) => {
    clock(t);
    const { e } = fixture();
    const canary = { ...session, host: e.CLOUD_RULES_CANARY_HOST };
    await request(e, "", { ...envelope, ...canary });
    tick(t, 45 * MIN);
    assert.equal(((await (await request(e, "canary")).json()) as { status: string }).status, "installed");
    tick(t, MIN);
    const view = await (await request(e, "canary")).json() as { status: string; checked_utc: string };
    assert.equal(view.status, "stale");
    assert.equal(view.checked_utc, "2026-12-19T09:00:00.000Z");
  });

  it("lowercases the host on write and the configured canary host on read", async (t) => {
    clock(t);
    const { e } = fixture();
    e.CLOUD_RULES_CANARY_HOST = "Canary-Fixture";
    assert.equal((await request(e, "", { ...envelope, ...session, host: "CANARY-Fixture" })).status, 200);
    assert.deepEqual(((await (await request(e, "reports")).json()) as Array<{ host: string }>).map((r) => r.host), ["canary-fixture"]);
    assert.equal((await request(e, "canary")).status, 200);
  });

  it("leaves ordinary check-ins with extra fields on their existing path", async (t) => {
    clock(t);
    const { e } = fixture();
    assert.equal((await request(e, "", { agent: "plain-agent", kind: "agent", hold: true })).status, 200);
    assert.deepEqual(await (await request(e, "reports")).json(), []);
    assert.equal((await listCheckins(e))?.[0].agent, "plain-agent");
    assert.equal((await request(e, "", { agent: "ai-rules", kind: "agent", hold: true })).status, 200);
  });

  it("coalesces concurrent manifest reads and persists the ten-minute cache across restarts", async (t) => {
    const { e, restart } = fixture();
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(session.reported_utc) });
    const upstream = mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(url, "https://api.github.com/repos/BigSimmo/ai-rules/commits/main/statuses?per_page=100");
      return Response.json([
        { context: "unrelated", state: "success", description: "manifest " + "c".repeat(64) },
        { context: "cloud-rules/manifest", state: "success", creator: { login: "github-actions[bot]" },
          description: "manifest " + session.manifest_sha256 },
      ]);
    });
    t.after(() => upstream.mock.restore());
    for (const result of await Promise.all([request(e, "manifest"), request(e, "manifest")])) {
      assert.deepEqual(await result.json(), { manifest_sha256: session.manifest_sha256 });
    }
    restart();
    t.mock.timers.tick(599_999);
    assert.equal((await request(e, "manifest")).status, 200);
    assert.equal(upstream.mock.callCount(), 1);
    t.mock.timers.tick(1);
    assert.equal((await request(e, "manifest")).status, 200);
    assert.equal(upstream.mock.callCount(), 2);
  });

  it("serves the last good manifest for an hour across transient errors, then 503", async (t) => {
    const { e } = fixture();
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(session.reported_utc) });
    let fail = false;
    const upstream = mock.method(globalThis, "fetch", async () => {
      if (fail) return new Response("nope", { status: 502 });
      return Response.json([{ context: "cloud-rules/manifest", state: "success", creator: { login: "github-actions[bot]" },
        description: "manifest " + session.manifest_sha256 }]);
    });
    t.after(() => upstream.mock.restore());
    assert.equal((await request(e, "manifest")).status, 200);
    fail = true;
    tick(t, 10 * MIN);
    assert.deepEqual(await (await request(e, "manifest")).json(), { manifest_sha256: session.manifest_sha256 });
    assert.equal(upstream.mock.callCount(), 2);
    tick(t, 5 * MIN);
    assert.equal((await request(e, "manifest")).status, 200);
    assert.equal(upstream.mock.callCount(), 2);
    tick(t, 45 * MIN + 1);
    assert.equal((await request(e, "manifest")).status, 503);
  });

  for (const status of [401, 403]) {
    it(`drops the cached manifest when upstream rejects the credential (${status})`, async (t) => {
      const { e } = fixture();
      t.mock.timers.enable({ apis: ["Date"], now: Date.parse(session.reported_utc) });
      let reject = false;
      const upstream = mock.method(globalThis, "fetch", async () => {
        if (reject) return new Response("denied", { status });
        return Response.json([{ context: "cloud-rules/manifest", state: "success", creator: { login: "github-actions[bot]" },
          description: "manifest " + session.manifest_sha256 }]);
      });
      t.after(() => upstream.mock.restore());
      assert.equal((await request(e, "manifest")).status, 200);
      reject = true;
      tick(t, 10 * MIN);
      assert.equal((await request(e, "manifest")).status, 503);
      reject = false;
      tick(t, 5 * MIN);
      assert.equal((await request(e, "manifest")).status, 503, "rejection result is cached for the ten-minute window, never the old manifest");
    });
  }

  for (const headers of [{ "x-ratelimit-remaining": "0" }, { "retry-after": "60" }]) {
    it(`keeps the last good manifest when a 403 is a rate limit (${Object.keys(headers)[0]})`, async (t) => {
      const { e } = fixture();
      t.mock.timers.enable({ apis: ["Date"], now: Date.parse(session.reported_utc) });
      let limited = false;
      const upstream = mock.method(globalThis, "fetch", async () => {
        if (limited) return new Response("rate limited", { status: 403, headers });
        return Response.json([{ context: "cloud-rules/manifest", state: "success", creator: { login: "github-actions[bot]" },
          description: "manifest " + session.manifest_sha256 }]);
      });
      t.after(() => upstream.mock.restore());
      assert.equal((await request(e, "manifest")).status, 200);
      limited = true;
      tick(t, 10 * MIN);
      assert.deepEqual(await (await request(e, "manifest")).json(), { manifest_sha256: session.manifest_sha256 });
    });
  }

  it("never serves a stale manifest once upstream reports a non-success status", async (t) => {
    const { e } = fixture();
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(session.reported_utc) });
    let state = "success";
    const upstream = mock.method(globalThis, "fetch", async () => Response.json([
      { context: "cloud-rules/manifest", state, creator: { login: "github-actions[bot]" }, description: "manifest " + session.manifest_sha256 }]));
    t.after(() => upstream.mock.restore());
    assert.equal((await request(e, "manifest")).status, 200);
    state = "failure";
    tick(t, 10 * MIN);
    assert.equal((await request(e, "manifest")).status, 503);
  });

  it("keeps an unsuccessful lookup closed and throttles retries", async (t) => {
    const { e, restart } = fixture();
    const upstream = mock.method(globalThis, "fetch", async () => Response.json([
      { context: "cloud-rules/manifest", state: "success", creator: { login: "someone-else" },
        description: "manifest " + session.manifest_sha256 },
    ]));
    t.after(() => upstream.mock.restore());
    assert.equal((await request(e, "manifest")).status, 503);
    restart();
    assert.equal((await request(e, "manifest")).status, 503);
    assert.equal(upstream.mock.callCount(), 1);
  });
});

describe("hub summary heartbeat windows", () => {
  it("includes never-seen configured monitors and preserves the status of fresh and stale heartbeats", async () => {
    const now = Date.parse("2026-12-19T20:30:00Z");
    const e = Object.assign(env(), {
      PAPERCLIP_PUBLIC_URL: "https://paperclip.example",
      OPENCLAW_PUBLIC_URL: "https://openclaw.example",
      HUB_STATE: {
        idFromName: () => "primary",
        get: () => ({
          getSummary: async () => ({
            monitors: [
              { target: "paperclip-hub", last_ok: 1, last_checked_at: new Date(now - 900_001).toISOString() },
              { target: "openclaw-cloud", last_ok: 1, last_checked_at: new Date(now - 900_000).toISOString() },
            ],
          }),
        }),
      },
    }) as Env;
    await recordCheckin(e, validateCheckin({ agent: "codex", interval_min: 30 }), now - 3_600_001);
    const summary = await buildHubSummary(e, now);
    assert.equal(summary.tiles.agents.items[0].observed, "stale");
    assert.equal(summary.tiles.agents.items[0].heartbeat_expires_at, now - 1);
    const publisher = summary.tiles.agents.items.find(item => item.agent === RULES_SOURCE_ID);
    assert.equal(publisher?.observed, "stale");
    assert.equal(publisher?.heartbeat_expires_at, null);
    const connections = new Map(summary.tiles.connections.items.map(item => [item.name, item]));
    assert.equal(connections.get("paperclip-hub")?.status, "stale");
    assert.equal(connections.get("openclaw-cloud")?.heartbeat_expires_at, now);
    assert.equal(connections.get("openclaw-cloud")?.status, "ok");
    assert.equal(connections.get("bedchart")?.status, "stale");
    assert.equal(connections.get("bedchart")?.as_of, null);
  });
});

describe("rules alignment", () => {
  const now = Date.parse("2026-12-19T00:00:00Z");
  const view = (body: Record<string, unknown>) =>
    observeCheckin({ ...validateCheckin(body), first_seen_at: "2026-12-19T00:00:00Z", last_seen_at: "2026-12-19T00:00:00Z" }, now);

  it("reports aligned, drift, missing and unreported", () => {
    const rows = [
      view({ agent: RULES_SOURCE_ID, kind: "source", rules: { "global-rules.md": "aaaaaaa", "SOUL.md": "bbbbbbb" } }),
      view({ agent: "hermes-cloud", rules: { "global-rules.md": "aaaaaaa", "SOUL.md": "bbbbbbb" } }),
      view({ agent: "openclaw-cloud", rules: { "global-rules.md": "ccccccc" } }),
      view({ agent: "codex" }),
    ];
    const r = compareRules(rows, "x");
    const by = Object.fromEntries(r.items.map((i) => [i.agent, i]));
    assert.equal(by["hermes-cloud"].state, "aligned");
    assert.equal(by["openclaw-cloud"].state, "drift");
    assert.deepEqual(by["openclaw-cloud"].drift, ["global-rules.md"]);
    assert.deepEqual(by["openclaw-cloud"].missing, ["SOUL.md"]);
    assert.equal(by["codex"].state, "unreported");
    assert.equal(r.ok, false);
  });

  it("is not ok without a canonical source", () => {
    const r = compareRules([view({ agent: "a", rules: { "x.md": "aaaaaaa" } })], "x");
    assert.equal(r.ok, false);
    assert.equal(r.items[0].state, "no_source");
  });

  it("reports missing state and ok=false when an agent lacks canonical files without drift", () => {
    const rows = [
      view({ agent: RULES_SOURCE_ID, kind: "source", rules: { "global-rules.md": "aaaaaaa", "SOUL.md": "bbbbbbb" } }),
      view({ agent: "codex", rules: { "global-rules.md": "aaaaaaa" } }),
    ];
    const r = compareRules(rows, "x");
    assert.equal(r.ok, false);
    assert.equal(r.items[0].state, "missing");
    assert.deepEqual(r.items[0].drift, []);
    assert.deepEqual(r.items[0].missing, ["SOUL.md"]);
  });

  it("excludes timers, hosts, parked agents, and joshmail while enforcing active coding agents", () => {
    const aligned = { "global-rules.md": "aaaaaaa", "SOUL.md": "bbbbbbb" };
    const rows = [
      view({ agent: RULES_SOURCE_ID, kind: "source", rules: aligned }),
      view({ agent: "codex", kind: "agent", rules: aligned }),
      view({ agent: "claude-cli", kind: "agent", rules: aligned }),
      view({ agent: "hermes-local", kind: "agent", rules: aligned }),
      view({ agent: "hermes-cloud", kind: "agent", rules: aligned }),
      view({ agent: "openclaw-local", kind: "agent", rules: aligned }),
      view({ agent: "openclaw-cloud", kind: "agent", rules: aligned }),
      view({ agent: "dot", kind: "agent", rules: aligned }),
      view({ agent: "antigravity", kind: "agent" }),
      view({ agent: "grokbot", kind: "agent" }),
      view({ agent: "joshmail", kind: "agent" }),
      view({ agent: "b2-gate", kind: "timer" }),
      view({ agent: "library-cloud-sync", kind: "timer" }),
      view({ agent: "pc-health-metrics", kind: "host" }),
      view({ agent: "windows-pc", kind: "host" }),
      view({ agent: "edge-hub", kind: "connection" }),
      view({ agent: "cloudflare-edge", kind: "service" }),
    ];
    const clean = compareRules(rows, "x");
    assert.equal(clean.ok, true);
    assert.deepEqual(
      clean.items.map((i) => i.agent),
      ["codex", "claude-cli", "hermes-local", "hermes-cloud", "openclaw-local", "openclaw-cloud", "dot"],
    );

    const drifted = compareRules(
      rows.map((r) => (r.agent === "dot" ? view({ agent: "dot", kind: "agent" }) : r)),
      "x",
    );
    assert.equal(drifted.ok, false);
    assert.equal(drifted.items.find((i) => i.agent === "dot")?.state, "unreported");
  });
});

describe("rules page", () => {
  const sourceAt = "2026-12-19T00:00:00.000Z";
  const agentAt = "2026-12-19T00:05:00.000Z";

  async function report() {
    const e = env();
    await recordCheckin(e, validateCheckin({ agent: RULES_SOURCE_ID, kind: "source", rules: {
      "global-rules.md": "aaaaaaa",
      "core/main.md": "bbbbbbbbbbbbbbbb",
      "core/nested/other.md": "ccccccc",
      "adapters/pc.md": "ddddddd",
      "skills/demo/SKILL.md": "eeeeeee",
    } }), Date.parse(sourceAt));
    await recordCheckin(e, validateCheckin({ agent: "codex", rules: {
      "global-rules.md": "aaaaaaa",
      "core/main.md": "bbbbbbb",
      "core/nested/other.md": "fffffff",
      "adapters/pc.md": "ddddddd",
      "extra/local.md": "abcdef1",
    } }), Date.parse(agentAt));
    await recordCheckin(e, validateCheckin({ agent: "hermes-cloud" }), Date.parse(agentAt));
    return (await buildHubSummary(e, Date.parse(agentAt))).tiles.rules;
  }

  it("groups canonical file paths by first segment and shortens the displayed hashes", async () => {
    const rules = await report();
    assert.equal(rules.as_of, sourceAt);
    assert.deepEqual(rules.families, [
      { family: "Root files", files: [{ path: "global-rules.md", hash: "aaaaaaa" }] },
      { family: "adapters/", files: [{ path: "adapters/pc.md", hash: "ddddddd" }] },
      { family: "core/", files: [{ path: "core/main.md", hash: "bbbbbbbbbbbb" }, { path: "core/nested/other.md", hash: "ccccccc" }] },
      { family: "skills/", files: [{ path: "skills/demo/SKILL.md", hash: "eeeeeee" }] },
    ]);
  });

  it("marks the differing and missing families independently", async () => {
    const rules = await report();
    const codex = rules.family_agents.find(a => a.agent === "codex");
    assert.equal(codex?.as_of, agentAt);
    assert.deepEqual(codex?.states, ["match", "match", "differ", "missing"]);
  });

  it("keeps both absent check-ins and absent fingerprints unknown", async () => {
    const rules = await report();
    const absent = rules.family_agents.find(a => a.agent === "codex-cloud");
    const unreported = rules.family_agents.find(a => a.agent === "hermes-cloud");
    assert.equal(absent?.as_of, null);
    assert.equal(unreported?.as_of, agentAt);
    assert.deepEqual(absent?.states, rules.families.map(() => "unknown"));
    assert.deepEqual(unreported?.states, absent?.states);
  });

  it("keeps the summary behind the hub's Access check", async () => {
    const e = { ...env(), EDGE_HUB_TOKEN: "synthetic-edge-token", HUB_ACCESS_AUD: "synthetic-hub-audience" } as Env;
    const response = await worker.fetch(new Request("https://hub.joshsimpson.me/hub-api/summary", {
      headers: { authorization: "Bearer synthetic-edge-token" },
    }), e, {} as ExecutionContext);
    assert.equal(response.status, 401);
  });
});

describe("hub host", () => {
  it("includes the generated registry in the summary without the work mailbox", async () => {
    const summary = await buildHubSummary({} as Env);
    assert.ok(summary.registry.agents.some((agent) => agent.id === "codex"));
    assert.ok(!summary.registry.mailboxes.some((mailbox) => mailbox.id === "wa-health"));
    assert.equal(summary.tiles.agents.ok, false);
  });

  it("serves only the hub routes", () => {
    assert.equal(hubHostRouteAllowed("GET", "/"), true);
    assert.equal(hubHostRouteAllowed("GET", "/hub-api/summary"), true);
    assert.equal(hubHostRouteAllowed("GET", "/mcp"), false);
    assert.equal(hubHostRouteAllowed("GET", "/dashboard"), false);
    assert.equal(hubHostRouteAllowed("POST", "/api/checkin"), false);
    assert.equal(hubHostRouteAllowed("POST", "/hub"), false);
    for (const p of ["/manifest.webmanifest", "/sw.js", "/icon.svg", "/apple-touch-icon.png"]) {
      assert.equal(hubHostRouteAllowed("GET", p), true, p);
      assert.equal(hubHostRouteAllowed("POST", p), false, p);
    }
    assert.equal(hubHostRouteAllowed("GET", "/sw.js.map"), false);
  });

  it("renders with a strict CSP and escapes the user label", async () => {
    const res = renderHubHtml("n0nce", { ok: true, via: "access", user: "</script><b>x" });
    const csp = res.headers.get("content-security-policy") || "";
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    const html = await res.text();
    assert.ok(!html.includes("</script><b>x"));
  });

  it("allows no external hosts at all (no fonts, no CDNs) and no inline style attrs or SAMPLE data", async () => {
    const res = renderHubHtml("n0nce", { ok: true, via: "access", user: "josh@example.com" });
    const csp = res.headers.get("content-security-policy") || "";
    assert.match(csp, /style-src 'nonce-n0nce'(;|$)/);
    assert.ok(!/font-src/.test(csp));
    assert.match(csp, /connect-src 'self'/);
    assert.match(csp, /manifest-src 'self'/);
    assert.match(csp, /worker-src 'self'/);
    assert.match(csp, /base-uri 'none'/);
    assert.match(csp, /form-action 'none'/);
    const hosts = csp.match(/https?:\/\/[^\s;]+/g) || [];
    assert.deepEqual(hosts, []);
    assert.ok(!/unsafe-inline|unsafe-eval/.test(csp));
    const html = await res.text();
    assert.ok(!/SAMPLE/.test(html));
    assert.ok(html.includes('<style nonce="n0nce">') && html.includes('<script nonce="n0nce">'));
    assert.match(html, /apple-mobile-web-app-capable/);
    assert.match(html, /black-translucent/);
    assert.match(html, /viewport-fit=cover/);
    assert.ok(html.includes('<link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials">'));
    assert.match(html, /\/sw\.js/);
    assert.match(html, /data-who="josh@example\.com"/);
  });

  it("serves a valid manifest and public icons", async () => {
    const m = servePwaAsset("/manifest.webmanifest", "hub.joshsimpson.me", "GET")!;
    assert.match(m.headers.get("content-type") || "", /manifest\+json/);
    const j = JSON.parse(await m.text());
    assert.equal(j.name, "Josh's hub");
    assert.equal(j.short_name, "Hub");
    assert.equal(j.display, "standalone");
    assert.equal(j.start_url, "/");
    assert.equal(hubManifest("edge.joshsimpson.me").start_url, "/hub");
    assert.ok(Array.isArray(j.icons) && j.icons.length >= 2);
    const png = servePwaAsset("/apple-touch-icon.png", "hub.joshsimpson.me", "GET")!;
    const bytes = new Uint8Array(await png.arrayBuffer());
    assert.deepEqual([...bytes.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.match((servePwaAsset("/icon.svg", "x", "GET")!.headers.get("content-type")) || "", /svg/);
    assert.deepEqual([...HUB_PUBLIC_ASSET_PATHS].sort(), ["/apple-touch-icon.png", "/icon-192.png", "/icon-512.png", "/icon-maskable-512.png", "/icon.svg", "/manifest.webmanifest"]);
    assert.equal(servePwaAsset("/hub", "x", "GET"), null);
  });

  it("service worker never caches /hub-api and versions its cache", () => {
    assert.match(HUB_SW_JS, /hub-shell-v\d+/);
    assert.match(HUB_SW_JS, /skipWaiting/);
    assert.match(HUB_SW_JS, /clients\.claim/);
    assert.match(HUB_SW_JS, /startsWith\("\/hub-api\/"\)\) return;/);
    assert.ok(!/cache\.add|c\.add\(.*hub-api/.test(HUB_SW_JS));
    assert.ok(!HUB_SW_JS.includes('"/hub-api/summary"'));
  });
});

describe("admin audit check-ins", () => {
  const token = "synthetic-audit-agent-token";
  const record = {
    kind: "admin-audit", ts: "2026-12-19T00:00:00.000Z", host: "fixture-pc",
    agent: "fixture-agent", command: "service_status", tier: "routine",
    requester: "fixture-user@example.test", approver: null, outcome: "succeeded",
    args_sha256: "a".repeat(64),
  };
  const setup = () => ({
    ...env(), EDGE_HUB_TOKEN: token, ACCESS_TEAM_DOMAIN: "audit-fixture.cloudflareaccess.com",
    HUB_ACCESS_AUD: "fixture-owner-audience", ACCESS_AUD: "fixture-dashboard-audience",
  });
  const write = (e: Env, body: object, authenticated = true) => worker.fetch(
    new Request("https://edge.example/api/checkin", {
      method: "POST", body: JSON.stringify(body),
      headers: authenticated ? { authorization: "Bearer " + token } : {},
    }), e, {} as ExecutionContext,
  );
  const read = (e: Env, headers: Record<string, string>, query = "", host = "hub.joshsimpson.me") =>
    worker.fetch(new Request("https://" + host + "/hub-api/admin-audit" + query, { headers }), e, {} as ExecutionContext);

  it("stores only audit metadata and lists newest first with the requested limit", async (t) => {
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const e = setup();
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(url, "https://audit-fixture.cloudflareaccess.com/cdn-cgi/access/certs");
      return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256" }] });
    });
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const assertion = (aud: string, email?: string) => {
      const header = encode({ alg: "RS256", kid: "fixture" });
      const claims = encode({
        aud, email, iss: "https://audit-fixture.cloudflareaccess.com",
        exp: Math.floor(Date.now() / 1000) + 60,
      });
      const signed = header + "." + claims;
      return { "cf-access-jwt-assertion": signed + "." + sign("sha256", Buffer.from(signed), privateKey).toString("base64url") };
    };
    const newer = { ...record, ts: "2026-12-19T00:01:00.000Z", tier: "risky", approver: "fixture-owner@example.test" };
    for (const entry of [newer, record]) {
      assert.equal((await write(e, entry)).status, 200);
    }
    const owner = assertion(e.HUB_ACCESS_AUD, "fixture-owner@example.test");
    const response = await read(e, owner);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { kind: newerKind, ...newerRow } = newer;
    const { kind: olderKind, ...olderRow } = record;
    assert.deepEqual(await response.json(), [newerRow, olderRow]);
    assert.deepEqual(await (await read(e, owner, "?limit=1")).json(), [newerRow]);
    assert.equal((await read(e, owner, "?limit=-1")).status, 400);
    assert.equal((await read(e, assertion(e.ACCESS_AUD, "fixture-owner@example.test"))).status, 401);
    assert.equal((await read(e, assertion(e.HUB_ACCESS_AUD))).status, 401);
  });

  it("refuses extra fields, including args and secret, before touching D1", async () => {
    const e = setup();
    for (const field of ["args", "argv", "env", "token", "secret", "password", "key", "extra", "__proto__"]) {
      const response = await write(e, { ...record, [field]: "synthetic" });
      assert.equal(response.status, 400, field);
      assert.deepEqual(await response.json(), { error: "invalid_admin_audit" }, field);
    }
  });

  it("refuses command lines, malformed metadata, and unauthenticated writes", async () => {
    const e = setup();
    for (const invalid of [
      { command: "service_status --detail" }, { command: "C:/scripts/status.ps1" },
      { requester: { secret: "synthetic" } }, { args_sha256: "not-a-digest" },
      { tier: "other" }, { ts: "2026-02-30T00:00:00.000Z" },
    ]) {
      const response = await write(e, { ...record, ...invalid });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "invalid_admin_audit" });
    }
    assert.equal((await write(e, record, false)).status, 401);
  });

  it("requires owner Access even when the dashboard allows agent tokens", async () => {
    const e = setup();
    const agent = { authorization: "Bearer " + token };
    assert.equal((await read(e, {})).status, 401);
    assert.equal((await read(e, agent)).status, 401);
    assert.equal((await read({ ...e, HUB_ACCESS_AUD: undefined }, agent)).status, 401);
    assert.equal((await read(e, agent, "", "edge.example")).status, 404);
    assert.equal((await read(e, { "cf-access-jwt-assertion": "x.y.z" })).status, 401);
  });

  it("excludes the audit table from generic agent SQL queries", async () => {
    const { validateReadOnlySelectSql } = await import("../src/opsDb.ts");
    assert.throws(() => validateReadOnlySelectSql('SELECT * FROM "ADMIN_AUDIT"'), /owner-only/);
  });
});
