import { withLibraryHides } from "./libraryHidesFixture.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { runLibraryDaily, LIBRARY_DAILY_ID, LIBRARY_DAILY_KEY } from "../src/libraryDaily.ts";
import { runHubDailyChecks } from "../src/hubDaily.ts";
import { listCheckins, recordCheckin, validateCheckin } from "../src/hub.ts";
import { collectCheckinObservations } from "../src/incidents.ts";
import { ESTOP_KV_KEY } from "../src/estop.ts";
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
  } as unknown as Env;
}

async function outcome(env: Env, at = now) {
  const row = (await listCheckins(env, at))!.find((r) => r.agent === LIBRARY_DAILY_ID)!;
  const alerting = (await collectCheckinObservations(env, at)).some((o) => o.key === `checkin:${LIBRARY_DAILY_ID}` && !o.ok);
  const text = JSON.stringify(row);
  for (const bad of [QUERY, TITLE, BODY]) assert.equal(text.includes(bad), false, "check-in leaked content");
  return { observed: row.observed, note: row.note, alerting };
}

describe("daily library test", () => {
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
