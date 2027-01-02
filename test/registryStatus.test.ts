import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.ts";
import { buildHubSummary } from "../src/hub.ts";
import { HUB_JS } from "../src/hubPage.ts";
import { REGISTRY_STATUS_KEY, validateRegistryStatus } from "../src/registryStatus.ts";
import { PC_JOBS_KEY, pcReadings } from "../src/hubJobs.ts";
import type { Env } from "../src/types.ts";

const NOW = Date.parse("2026-12-19T00:00:00Z");
const DAY = 86400000;
const iso = (ms: number) => new Date(ms).toISOString();

function memoryKV() {
  const store = new Map<string, string>();
  return {
    store,
    async get(k: string) { return store.get(k) ?? null; },
    async put(k: string, v: string) { store.set(k, String(v)); },
    async delete(k: string) { store.delete(k); },
    async list() { return { keys: [], list_complete: true, cursor: "" }; },
  };
}

function memoryD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const prep = (sql: string) => {
    let params: unknown[] = [];
    const s = {
      bind(...a: unknown[]) { params = a; return s; },
      async run() { const r = db.prepare(sql).run(...(params as [])); return { success: true, meta: { changes: Number(r.changes) } }; },
      async first() { return (db.prepare(sql).get(...(params as [])) as unknown) ?? null; },
      async all() { return { results: db.prepare(sql).all(...(params as [])) as unknown[], success: true }; },
    };
    return s;
  };
  return { prepare: prep, async exec(sql: string) { db.exec(sql); return { count: 1, duration: 0 }; }, async batch(stmts: any[]) { return Promise.all(stmts.map((x) => x.run())); } } as unknown as D1Database;
}

function setup() {
  const kv = memoryKV();
  const env = { OAUTH_KV: kv, OPS_DB: memoryD1(), EDGE_HUB_TOKEN: "test-edge-hub-token" } as unknown as Env;
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  return { kv, env, ctx };
}

const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const item = (id: string, daysFromNow: number | null, over: Record<string, unknown> = {}) => ({
  id, kind: "token", owner: "josh", expectedVersion: "1", expiresOn: daysFromNow === null ? null : ymd(NOW + daysFromNow * DAY), checkedOn: ymd(NOW - DAY), stale: false, ...over,
});
const good = (over: Record<string, unknown> = {}) => ({
  generatedAt: iso(NOW - 3600000),
  counts: { total: 4, expiring30: 1, expiring14: 0, expired: 0, retired: 0, stale: 0 },
  items: [item("tokens:cf-api", 20), item("keys:far", 200), item("cards:none", null), item("tokens:old", -3)],
  ...over,
});
const counts = (o: Record<string, number>) => ({ total: 10, expiring30: 0, expiring14: 0, expired: 0, retired: 0, stale: 0, ...o });

const post = (s: ReturnType<typeof setup>, body: unknown, headers: Record<string, string> = { authorization: "Bearer test-edge-hub-token" }, path = "/api/registry-status") =>
  worker.fetch(new Request(`https://edge.joshsimpson.me${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }), s.env, s.ctx);

describe("POST /api/registry-status", () => {
  it("requires the same bearer auth as /api/checkin", async () => {
    const s = setup();
    const r = await post(s, good(), {});
    const checkin = await post(s, { agent: "x" }, {}, "/api/checkin");
    assert.ok(r.status === 401 || r.status === 403);
    assert.equal(r.status, checkin.status);
    const bad = await post(s, good(), { authorization: "Bearer wrong" });
    const badCheckin = await post(s, { agent: "x" }, { authorization: "Bearer wrong" }, "/api/checkin");
    assert.equal(bad.status, badCheckin.status);
    assert.equal(s.kv.store.size, 0);
  });

  it("keeps the PC's job results apart, without task names, and never lets them fail the post", async () => {
    const s = setup();
    const ok = await post(s, good({ jobs: [
      { task: "Example_Copy", last: "2026-12-18T20:30:00Z", result: "failed", off: false },
      { task: "Never Ran", last: null, result: "never", off: true },
      { task: "Odd", result: "great", off: false }, { task: 7 }, null,
      { task: "Future", last: "2099-01-01T00:00:00Z", result: "ok", off: false },
    ] }));
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as any).stored_jobs, 2);
    const kept = s.kv.store.get(PC_JOBS_KEY)!;
    assert.deepEqual(JSON.parse(kept).jobs, [
      { id: "pc-example-copy", last: "2026-12-18T20:30:00.000Z", result: "failed", off: false },
      { id: "pc-never-ran", result: "never", off: true },
    ]);
    for (const jobs of [undefined, "x", [], [{}], Array(601).fill({ task: "a", result: "ok", off: false })]) {
      assert.equal((await post(s, good({ jobs }))).status, 200);
      assert.equal(s.kv.store.get(PC_JOBS_KEY), kept, "a bad or missing list keeps the last one");
    }
    assert.equal(s.kv.store.get(REGISTRY_STATUS_KEY)!.includes("Example"), false);
    assert.equal(pcReadings([{ task: "A", result: "ok", off: false }], NOW)!.checked, iso(NOW));
  });

  it("is not reachable on the hub host", async () => {
    const s = setup();
    const r = await worker.fetch(new Request("https://hub.joshsimpson.me/api/registry-status", { method: "POST", headers: { authorization: "Bearer test-edge-hub-token" }, body: JSON.stringify(good()) }), s.env, s.ctx);
    assert.equal(r.status, 404);
  });

  it("rejects invalid bodies with 400 and stores nothing", async () => {
    const s = setup();
    const bads: unknown[] = [
      "not json", [],
      good({ generatedAt: "yesterday" }), good({ generatedAt: undefined }),
      good({ counts: undefined }), good({ counts: counts({ expired: -1 }) }), good({ counts: counts({ stale: 1.5 }) }), good({ counts: { ...counts({}), total: "9" } }),
      good({ items: "x" }), good({ items: [item("Bad Id!", 5)] }), good({ items: [item("-lead", 5)] }), good({ items: [item("a".repeat(101), 5)] }),
      good({ items: [{ ...item("a", 5), expiresOn: "soon" }] }), good({ items: [{ ...item("a", 5), checkedOn: "2026-13-45" }] }),
      good({ items: [{ ...item("a", 5), stale: "no" }] }), good({ items: [{ ...item("a", 5), owner: 5 }] }), good({ items: [5] }),
    ];
    for (const b of bads) assert.equal((await post(s, b)).status, 400, JSON.stringify(b).slice(0, 90));
    assert.equal((await post(s, "x".repeat(300 * 1024))).status, 400);
    assert.equal(s.kv.store.size, 0);
  });

  it("stores free text with a patient number hidden", async () => {
    const s = setup();
    const r = await post(s, good({ items: [item("tokens:a", 5, { owner: "Patient Avery Example URN 1234567 DOB 01/02/1980" })] }));
    assert.equal(r.status, 200);
    const stored = JSON.stringify([...s.kv.store]);
    assert.doesNotMatch(stored, /1234567/);
    assert.match(stored, /\[patient number hidden\]/);
  });

  it("stores counts and only expired/expiring items, soonest first, max 50", async () => {
    const s = setup();
    const many = Array.from({ length: 70 }, (_, i) => item(`k:item${i}`, (i * 7919) % 30 - 5));
    const items = [...many, item("far:one", 90), item("none:one", null)];
    for (let i = 0; i < 520; i++) items.push(item(`bulk:${i}`, 100 + i));
    const r = await post(s, good({ counts: counts({ total: items.length, expired: 3 }), items, extra: "drop" }));
    assert.equal(r.status, 200);
    const stored = JSON.parse(s.kv.store.get(REGISTRY_STATUS_KEY)!);
    assert.equal(stored.items.length, 50);
    assert.ok(stored.items.every((i: any) => i.expiresOn <= ymd(NOW + 30 * DAY)));
    assert.deepEqual(stored.items.map((i: any) => i.expiresOn), [...stored.items.map((i: any) => i.expiresOn)].sort());
    assert.deepEqual(Object.keys(stored.items[0]).sort(), ["expiresOn", "id", "kind", "owner"]);
    assert.equal(stored.counts.total, items.length);
    assert.ok(!s.kv.store.get(REGISTRY_STATUS_KEY)!.includes("bulk:") && !s.kv.store.get(REGISTRY_STATUS_KEY)!.includes("drop") && !s.kv.store.get(REGISTRY_STATUS_KEY)!.includes("far:one"));
  });

  it("keeps a small view's items in order and caps strings at 80", () => {
    const v = validateRegistryStatus(good({ items: [item("b:two", 25, { owner: "o".repeat(200) }), item("a:one", -2), item("c:three", 31)] }), NOW);
    assert.deepEqual(v.items.map((i) => i.id), ["a:one", "b:two"]);
    assert.equal(v.items[1].owner.length, 80);
  });
});

describe("hub summary registry_status", () => {
  async function summaryAfter(body: unknown | null, at = NOW) {
    const s = setup();
    if (body !== null) assert.equal((await post(s, body)).status, 200);
    return buildHubSummary(s.env, at);
  }
  it("is unknown when nothing is stored", async () => {
    const r = (await summaryAfter(null)).registry_status;
    assert.equal(r.known, false);
    assert.equal(r.state, "unknown");
    assert.deepEqual(r.expiring, []);
  });
  it("is green with no expiring counts", async () => {
    const r = (await summaryAfter(good({ counts: counts({}), items: [] }))).registry_status;
    assert.equal(r.state, "green");
    assert.ok(r.age_days! < 1);
  });
  it("is warn when expiring14 > 0, red when expired > 0 (red wins)", async () => {
    assert.equal((await summaryAfter(good({ counts: counts({ expiring14: 2, expiring30: 2 }) }))).registry_status.state, "warn");
    assert.equal((await summaryAfter(good({ counts: counts({ expiring14: 2, expired: 1 }) }))).registry_status.state, "red");
    assert.equal((await summaryAfter(good({ counts: counts({ expiring30: 4 }) }))).registry_status.state, "green");
  });
  it("is warn with 'registry view is old' when older than 8 days, red stays red", async () => {
    const old = iso(NOW - 9 * DAY);
    const w = (await summaryAfter(good({ generatedAt: old, counts: counts({}) }))).registry_status;
    assert.equal(w.state, "warn");
    assert.equal(w.note, "registry view is old");
    assert.equal((await summaryAfter(good({ generatedAt: iso(NOW - 7 * DAY), counts: counts({}) }))).registry_status.state, "green");
    assert.equal((await summaryAfter(good({ generatedAt: old, counts: counts({ expired: 1 }) }))).registry_status.state, "red");
  });
  it("is unknown (not red) when the stored value is corrupt", async () => {
    const s = setup();
    s.kv.store.set(REGISTRY_STATUS_KEY, "{not json");
    assert.equal((await buildHubSummary(s.env, NOW)).registry_status.state, "unknown");
  });
  it("feeds the expiry radar alongside existing items without removing them", async () => {
    const base = await summaryAfter(null);
    const sum = await summaryAfter(good({ counts: counts({ expired: 1 }) }));
    assert.ok(sum.expiry.connected);
    assert.equal(sum.registry_status.expiring.length, 2);
    for (const it of base.expiry.items) assert.ok(sum.expiry.items.some((x) => x.id === it.id));
    const fromView = sum.expiry.items.filter((x) => x.id.startsWith("registry:"));
    assert.equal(fromView.length, 2);
    assert.ok(fromView.some((x) => x.days_left < 0));
    assert.ok(Array.isArray(sum.registry_status.expiring) && sum.registry !== undefined);
  });
});

describe("hub page expiry radar", () => {
  it("page JS parses and renders the registry row via the h() helper", () => {
    assert.doesNotThrow(() => new Function(HUB_JS));
    assert.match(HUB_JS, /registry_status/);
    assert.match(HUB_JS, /Registry view/);
    assert.ok(!/registry_status[^;]{0,300}innerHTML/.test(HUB_JS));
  });
});

describe("registry status: real build.py output shape", () => {
  // Shape copied from agent-estate registry/build.py status (made-up ids): bare-date generatedAt, null fields.
  const real = {
    generatedAt: "2026-12-18",
    counts: { total: 3, expiring30: 1, expiring14: 1, expired: 0, retired: 0, stale: 3 },
    items: [
      { id: "connections:example-a", kind: "connections", owner: "unknown", expectedVersion: null, expiresOn: null, checkedOn: null, stale: true },
      { id: "renewals:example-b", kind: "renewals", owner: null, expectedVersion: null, expiresOn: "2026-12-25", checkedOn: null, stale: true },
      { id: "credentials:example-c", kind: "credentials", owner: "x", expectedVersion: null, expiresOn: "2026-12-21", checkedOn: null, stale: true },
    ],
  };
  it("accepts a date-only generatedAt as midnight UTC", () => {
    const v = validateRegistryStatus(real, NOW);
    assert.equal(v.generatedAt, "2026-12-18T00:00:00.000Z");
  });
  it("accepts owner null (stored as unknown) and never keeps credentials items", () => {
    const v = validateRegistryStatus(real, NOW);
    assert.deepEqual(v.items.map((i) => [i.id, i.owner]), [["renewals:example-b", "unknown"]]);
  });
});

describe("registry status: optional renew* counts", () => {
  it("accepts absent renew* counts without adding keys", async () => {
    const s = setup();
    assert.equal((await post(s, good({ counts: counts({}), items: [] }))).status, 200);
    const sum = (await buildHubSummary(s.env, NOW)).registry_status;
    assert.equal(sum.state, "green");
    assert.equal("renewOverdue" in sum.counts!, false);
    assert.equal("renewDue14" in sum.counts!, false);
    assert.equal("renewDue30" in sum.counts!, false);
  });

  it("stores and round-trips present renew* counts while keeping state green", async () => {
    const s = setup();
    const withRenew = good({
      counts: { ...counts({}), renewOverdue: 2, renewDue14: 3, renewDue30: 5 },
      items: [],
    });
    assert.equal((await post(s, withRenew)).status, 200);
    const stored = JSON.parse(s.kv.store.get(REGISTRY_STATUS_KEY)!);
    assert.equal(stored.counts.renewOverdue, 2);
    assert.equal(stored.counts.renewDue14, 3);
    assert.equal(stored.counts.renewDue30, 5);
    const sum = (await buildHubSummary(s.env, NOW)).registry_status;
    assert.equal(sum.state, "green");
    assert.equal(sum.counts?.renewOverdue, 2);
    assert.equal(sum.counts?.renewDue14, 3);
    assert.equal(sum.counts?.renewDue30, 5);
    assert.match(HUB_JS, /renewOverdue/);
    assert.match(HUB_JS, /renewDue14/);
    assert.match(HUB_JS, /renewDue30/);
  });

  it("rejects invalid renew* count values with 400", async () => {
    const s = setup();
    for (const key of ["renewOverdue", "renewDue14", "renewDue30"] as const) {
      for (const bad of [-1, 1.5, "3", null]) {
        const res = await post(s, good({ counts: { ...counts({}), [key]: bad }, items: [] }));
        assert.equal(res.status, 400, `${key}=${JSON.stringify(bad)}`);
      }
    }
    assert.equal(s.kv.store.size, 0);
  });
});
