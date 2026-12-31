import { withLibraryHides } from "./libraryHidesFixture.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { runLibraryDaily, LIBRARY_DAILY_ID, LIBRARY_DAILY_KEY } from "../src/libraryDaily.ts";
import { runHubDailyChecks } from "../src/hubDaily.ts";
import { listCheckins, recordCheckin, validateCheckin } from "../src/hub.ts";
import { collectCheckinObservations } from "../src/incidents.ts";
import { ESTOP_KV_KEY } from "../src/estop.ts";
import { openClawTarget, probeEndpoint } from "../src/monitor.ts";
import type { Env } from "../src/types.ts";

// Made-up data only.
const now = Date.parse("2026-12-19T01:00:00Z");
const QUERY = "how often to water a quokka garden";
const TITLE = "Made Up Quokka Garden Guide";
const BODY = "SNIPPET-MUST-NOT-APPEAR";
const chunk = (title: string) => ({
  text: BODY,
  item: {
    key: `k/${title}`,
    metadata: { title, privacy_bucket: "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK", phi_flags: 0 },
  },
});

function d1(db = new DatabaseSync(":memory:")) {
  const stmt = (sql: string, args: any[] = []) => ({
    bind: (...next: any[]) => stmt(sql, next),
    run: async () => { db.prepare(sql).run(...args); return { success: true }; },
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => Promise.all(list.map((s) => s.run())), exec: async (sql: string) => db.exec(sql) };
}

function harness(
  search: () => Promise<unknown>,
  expected: unknown = { query: QUERY, title: TITLE },
  stop: { kv?: string | null; recentStop?: () => Promise<string | null> } = {},
) {
  return {
    OPS_DB: d1(),
    OAUTH_KV: withLibraryHides({
      get: async (key: string, type?: string) =>
        key === LIBRARY_DAILY_KEY ? expected : key === ESTOP_KV_KEY && type !== "json" ? (stop.kv ?? null) : null,
      put: async () => {},
    }),
    HUB_STATE: { idFromName: () => "primary", get: () => ({ recentStop: stop.recentStop ?? (async () => null) }) },
    PUBLIC_RAG_SEARCH: { search },
    GATEWAY_READS: {
      searchPublicCanary: async () => {
        const result = await search() as { chunks?: ReturnType<typeof chunk>[] };
        const items = (result.chunks ?? []).map(({ item }) => ({ ...item, title: item.metadata.title }));
        return { state: "ok", items };
      },
    },
  } as unknown as Env;
}

async function outcome(env: Env, at = now) {
  const row = (await listCheckins(env, at))!.find((r) => r.agent === LIBRARY_DAILY_ID)!;
  const alerting = (await collectCheckinObservations(env, at)).some((o) => o.key === `checkin:${LIBRARY_DAILY_ID}` && !o.ok);
  const text = JSON.stringify(row);
  for (const bad of [QUERY, TITLE, BODY]) assert.equal(text.includes(bad), false, "check-in leaked content");
  return { observed: row.observed, note: row.note, alerting };
}

it("only a recent, matching signed health check can clarify OpenClaw dashboard HTML", async t => {
  const env = harness(async () => ({}));
  const saved = new Map<string, string>();
  env.OAUTH_KV = {
    get: async (k: string) => saved.get(k) ?? null,
    put: async (k: string, v: string) => { saved.set(k, v); },
    delete: async (k: string) => { saved.delete(k); },
  } as unknown as Env["OAUTH_KV"];
  const target = openClawTarget("https://openclaw.example.test/");
  let response = () => new Response('<html><title>OpenClaw</title><form method="POST" action="/login"><input placeholder="Enter your OpenClaw gateway token"></form></html>');
  t.mock.method(globalThis, "fetch", async () => response());
  const probe = () => probeEndpoint(target, env);
  assert.equal((await probe()).status, "unknown");
  const entry = { agent: "openclaw-gateway", kind: "connection", lane: "system", host: "windows-pc",
    interval_min: 15, status: "ok", note: "Signed hosted OpenClaw Gateway health RPC passed." };
  const record = (override = {}, age = 0) =>
    recordCheckin(env, validateCheckin({ ...entry, ...override }), Date.now() - age);
  for (const change of [{ status: "warn" }, { status: "fail" }, { host: "elsewhere" }, { note: "tray ok" }, { interval_min: 720 }]) {
    await record(change);
    assert.equal((await probe()).status, "unknown");
  }
  for (const age of [-60_000, 2 * 3600_000]) {
    await record({}, age);
    assert.equal((await probe()).status, "unknown");
  }
  await record();
  const ok = await probe();
  assert.equal(ok.status, "up");
  assert.equal(ok.evidence, "pc-gateway-health");
  // The good result counts even when nothing looked before the next unclear check.
  saved.clear();
  await record();
  // A busy PC that couldn't check keeps the last good result; a real failure ends it for good.
  await record({ status: "warn", note: "Signed hosted OpenClaw Gateway health could not be verified." });
  assert.equal((await probe()).status, "up");
  await env.OAUTH_KV!.put("openclaw-cloud:last-good", new Date(Date.now() - 2 * 3600_000).toISOString());
  assert.equal((await probe()).status, "unknown");
  await record();
  assert.equal((await probe()).status, "up");
  await record({ status: "fail" });
  assert.equal((await probe()).status, "unknown");
  await record({ status: "warn" });
  assert.equal((await probe()).status, "unknown");
  // The failure still counts when nothing read it before the next unclear check.
  await record();
  assert.equal((await probe()).status, "up");
  await record({ status: "fail" });
  await record({ status: "warn" });
  assert.equal((await probe()).status, "unknown");
  await record();
  response = () => new Response("<html><title>OpenClaw</title>Gateway failed</html>");
  assert.equal((await probe()).status, "unknown");
  response = () => new Response("<html><title>Sign in · Cloudflare Access</title>OpenClaw</html>");
  assert.equal((await probe()).status, "unknown");
  response = () => new Response("<html>other site</html>");
  assert.equal((await probe()).status, "down");
  response = () => Response.json({ ok: false });
  assert.equal((await probe()).status, "down");
  response = () => new Response("OpenClaw", { status: 503 });
  assert.equal((await probe()).status, "down");
});

describe("daily library test", () => {
  function withGateway(reply: unknown) {
    const env = harness(async () => { throw new Error("unexpected direct search"); });
    env.GATEWAY_READS = {
      searchPublicCanary: async ({ query }: { query: string }) => {
        assert.equal(query, QUERY);
        return reply;
      },
    } as unknown as Env["GATEWAY_READS"];
    return env;
  }

  it("checks screened public titles through the binding without exposing them", async () => {
    const items = [chunk("Other").item, chunk(TITLE).item].map(item => ({ ...item, title: item.metadata.title }));
    const env = withGateway({ state: "ok", items });
    await runLibraryDaily(env, now);
    assert.deepEqual(await outcome(env), { observed: "ok", note: "found at rank 2", alerting: false });
  });

  it("keeps hidden, unscreened, conflicting and non-public titles out of the check", async () => {
    const item = { ...chunk(TITLE).item, title: TITLE };
    for (const bad of [
      { ...item, key: "abad1dea.md" },
      { ...item, metadata: {} },
      { ...item, metadata: { ...item.metadata, phi_flags: 1 } },
      { ...item, metadata: { ...item.metadata, privacy_bucket: "BUCKET_2" } },
      { ...item, quarantined: true },
    ]) {
      const env = withGateway({ state: "ok", items: [bad] });
      await runLibraryDaily(env, now);
      assert.equal((await outcome(env)).observed, "fail");
    }
  });

  it("does not switch to a different source when the screened check fails", async () => {
    const env = withGateway({ state: "unavailable", items: [] });
    env.PUBLIC_RAG_SEARCH!.search = async () => ({ chunks: [chunk(TITLE)] });
    await runLibraryDaily(env, now);
    assert.deepEqual(await outcome(env), { observed: "fail", note: "search failed", alerting: true });
  });

  it("does not pass on a direct index hit without a working canary binding", async () => {
    for (const gateway of [undefined, {}]) {
      const env = harness(async () => ({ chunks: [chunk(TITLE)] }));
      env.GATEWAY_READS = gateway as Env["GATEWAY_READS"];
      await runLibraryDaily(env, now);
      assert.deepEqual(await outcome(env), { observed: "fail", note: "search failed", alerting: true });
    }
  });

  it("passes only when the expected document is in the top 5", async () => {
    const env = harness(async () => ({ chunks: [chunk("Other"), chunk(TITLE)] }));
    await runLibraryDaily(env, now);
    assert.deepEqual(await outcome(env), { observed: "ok", note: "found at rank 2", alerting: false });
  });

  const failures: [string, () => Promise<unknown>, string][] = [
    ["wrong answer", async () => ({ chunks: [chunk("Another Made Up Guide")] }), "expected document not in top 5"],
    ["sixth place", async () => ({ chunks: [1, 2, 3, 4, 5].map((n) => chunk(`D${n}`)).concat(chunk(TITLE)) }), "expected document not in top 5"],
    ["empty result", async () => ({ chunks: [] }), "no results"],
    ["unknown shape", async () => ({ hello: "world" }), "no results"],
    ["timeout", () => new Promise(() => {}), "search timed out"],
    ["refused or expired access", async () => { throw new Error(`401 ${BODY}`); }, "search failed"],
  ];
  for (const [name, search, note] of failures) {
    it(`records a failure that alerts: ${name}`, async () => {
      const env = harness(search);
      await runLibraryDaily(env, now, 20);
      assert.deepEqual(await outcome(env), { observed: "fail", note, alerting: true });
    });
  }

  it("shows a warning, not a failure, when it has not been set up", async () => {
    const env = harness(async () => ({ chunks: [chunk(TITLE)] }), null);
    const notSetUp = { observed: "warn", note: "not configured; no search made", alerting: false };
    await runLibraryDaily(env, now);
    assert.deepEqual(await outcome(env), notSetUp);
    // An incident the old "not configured" failure opened is cleared.
    await recordCheckin(env, validateCheckin({ agent: LIBRARY_DAILY_ID, kind: "service", status: "fail", interval_min: 1440, note: "not configured; no search made" }), now);
    assert.equal((await outcome(env)).alerting, true);
    await runLibraryDaily(env, now);
    assert.deepEqual(await outcome(env), notSetUp);
  });

  it("losing the settings never clears a real failure, and damaged settings are a failure", async () => {
    const env = harness(async () => ({ chunks: [] }));
    await runLibraryDaily(env, now);
    const gone = { ...env, OAUTH_KV: harness(async () => ({}), null).OAUTH_KV } as Env;
    for (let day = 0; day < 2; day++) {
      await runLibraryDaily(gone, now);
      assert.deepEqual(await outcome(gone), { observed: "fail", note: "settings gone since the last failure", alerting: true });
    }
    const damaged = harness(async () => ({ chunks: [chunk(TITLE)] }), { query: QUERY });
    await runLibraryDaily(damaged, now);
    assert.deepEqual(await outcome(damaged), { observed: "fail", note: "settings incomplete; no search made", alerting: true });
  });

  it("goes stale and alerts when runs are skipped", async () => {
    const env = harness(async () => ({ chunks: [chunk(TITLE)] }));
    await runLibraryDaily(env, now);
    const later = await outcome(env, now + 49 * 3_600_000);
    assert.equal(later.observed, "stale");
    assert.equal(later.alerting, true);
  });

  it("runs from the daily schedule even without the registry checks", async () => {
    const env = harness(async () => ({ chunks: [chunk(TITLE)] }));
    await runHubDailyChecks(env, async () => [], now);
    assert.equal((await outcome(env)).observed, "ok");
  });

  const held: [string, { kv?: string | null; recentStop?: () => Promise<string | null> }][] = [
    ["a stop was pressed moments ago and KV has not caught up", { recentStop: async () => "fresh-stop-tag" }],
    ["the newest stop cannot be checked", { recentStop: async () => { throw new Error("state unavailable"); } }],
    ["the stop record is unreadable", { kv: "{not json" }],
  ];
  for (const [name, stop] of held) {
    it(`makes no search and records nothing when ${name}`, async () => {
      let searches = 0;
      const env = harness(async () => { searches += 1; return { chunks: [chunk(TITLE)] }; }, undefined, stop);
      await runLibraryDaily(env, now);
      await runHubDailyChecks(env, async () => [], now);
      assert.equal(searches, 0);
      assert.equal((await listCheckins(env, now))!.some((r) => r.agent === LIBRARY_DAILY_ID), false);
    });
  }

  it("makes no retry and records nothing when a stop is pressed during the first attempt", async () => {
    let searches = 0;
    let recent: string | null = null;
    const env = harness(async () => { searches += 1; recent = "stop-pressed-mid-run"; throw new Error("blip"); }, undefined,
      { recentStop: async () => recent });
    await runLibraryDaily(env, now, 20);
    assert.equal(searches, 1);
    assert.equal((await listCheckins(env, now))!.some((r) => r.agent === LIBRARY_DAILY_ID), false);
  });
});
