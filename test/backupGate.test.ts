import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.ts";
import { buildHubSummary } from "../src/hub.ts";
import { HUB_JS } from "../src/hubPage.ts";
import { BACKUP_GATE_KEY, BACKUP_GATE_STALE_DAYS, REAL_DRILL_KEY, REAL_DRILL_STALE_DAYS, backupsOpenFrom, isRealDrill, realDrillFrom, validateBackupGate } from "../src/backupGate.ts";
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

const good = (over: Record<string, unknown> = {}) => ({
  checkedAt: iso(NOW - 3600000),
  ok: true,
  passed: 3,
  failed: 0,
  skipped: 0,
  kinds: [
    { kind: "mail-archive", ok: true, files: 12, msElapsed: 340 },
    { kind: "notes", ok: true, files: 4, msElapsed: 90 },
    { kind: "photos", ok: true, files: 0, msElapsed: 1, skipped: true, reason: "not mounted" },
  ],
  ...over,
});

const post = (s: ReturnType<typeof setup>, body: unknown, headers: Record<string, string> = { authorization: "Bearer test-edge-hub-token" }, path = "/api/backup-gate") =>
  worker.fetch(new Request(`https://edge.joshsimpson.me${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }), s.env, s.ctx);

describe("POST /api/backup-gate", () => {
  it("requires the same bearer auth as /api/checkin", async () => {
    const s = setup();
    const gate = await post(s, good(), {});
    const checkin = await post(s, { agent: "x" }, {}, "/api/checkin");
    assert.ok(gate.status === 401 || gate.status === 403);
    assert.equal(gate.status, checkin.status);
    const bad = await post(s, good(), { authorization: "Bearer wrong" });
    const badCheckin = await post(s, { agent: "x" }, { authorization: "Bearer wrong" }, "/api/checkin");
    assert.ok(bad.status === 401 || bad.status === 403);
    assert.equal(bad.status, badCheckin.status);
    assert.equal(s.kv.store.size, 0);
  });

  it("is not reachable on the hub host", async () => {
    const s = setup();
    const r = await worker.fetch(new Request("https://hub.joshsimpson.me/api/backup-gate", { method: "POST", headers: { authorization: "Bearer test-edge-hub-token" }, body: JSON.stringify(good()) }), s.env, s.ctx);
    assert.equal(r.status, 404);
  });

  it("rejects invalid bodies with 400 and stores nothing", async () => {
    const s = setup();
    const bads: unknown[] = [
      "not json",
      [],
      good({ checkedAt: "yesterday" }),
      good({ checkedAt: undefined }),
      good({ ok: "yes" }),
      good({ passed: -1 }),
      good({ failed: 1.5 }),
      good({ skipped: "0" }),
      good({ kinds: "x" }),
      good({ kinds: [{ kind: "Bad Kind", ok: true, files: 1, msElapsed: 1 }] }),
      good({ kinds: [{ kind: "-lead", ok: true, files: 1, msElapsed: 1 }] }),
      good({ kinds: [{ kind: "a".repeat(41), ok: true, files: 1, msElapsed: 1 }] }),
      good({ kinds: [{ kind: "a", ok: true, files: -1, msElapsed: 1 }] }),
      good({ kinds: [{ kind: "a", ok: "true", files: 1, msElapsed: 1 }] }),
      good({ kinds: [{ kind: "a", ok: true, files: 1, msElapsed: 1, reason: 5 }] }),
      good({ kinds: Array.from({ length: 21 }, (_, i) => ({ kind: `k${i}`, ok: true, files: 1, msElapsed: 1 })) }),
      good({ reason: "x".repeat(20000) }),
    ];
    for (const b of bads) assert.equal((await post(s, b)).status, 400, JSON.stringify(b).slice(0, 80));
    assert.equal(s.kv.store.size, 0);
  });

  it("stores only validated fields and trims/redacts reasons", async () => {
    const s = setup();
    const fakeToken = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2";
    const r = await post(s, good({ extra: "drop me", reason: `  gate said ${fakeToken} ${"y".repeat(300)}  `, kinds: [{ kind: "notes", ok: false, files: 2, msElapsed: 5, reason: `Bearer ${"Z".repeat(30)} failed`, junk: 1 }], ok: false, passed: 0, failed: 1 }));
    assert.equal(r.status, 200);
    const raw = s.kv.store.get(BACKUP_GATE_KEY)!;
    assert.ok(raw);
    assert.ok(!raw.includes(fakeToken) && !raw.includes("ZZZZZZ") && !raw.includes("drop me") && !raw.includes("junk"));
    const stored = JSON.parse(raw);
    assert.ok(stored.reason.length <= 160);
    assert.match(stored.reason, /gh_\[REDACTED\]/);
    assert.match(stored.kinds[0].reason, /\[REDACTED\]/);
  });

  it("validateBackupGate normalises timestamps and defaults skipped", () => {
    const v = validateBackupGate(good({ checkedAt: "2026-12-18T08:00:00+08:00" }), NOW);
    assert.equal(v.checkedAt, "2026-12-18T00:00:00.000Z");
    assert.equal(v.kinds[0].skipped, false);
  });
});

describe("hub summary backups_open", () => {
  async function summaryAfter(body: unknown | null) {
    const s = setup();
    if (body !== null) {
      const r = await post(s, body);
      assert.equal(r.status, 200);
    }
    return (await buildHubSummary(s.env, NOW)).backups_open;
  }

  it("is unknown when nothing is stored", async () => {
    const b = await summaryAfter(null);
    assert.equal(b.known, false);
    assert.equal(b.state, "unknown");
    assert.equal(b.ok, null);
    assert.equal(b.checked_at, null);
    assert.deepEqual(b.kinds, []);
  });

  it("is green for a fresh passing result", async () => {
    const b = await summaryAfter(good());
    assert.equal(b.state, "green");
    assert.equal(b.ok, true);
    assert.equal(b.known, true);
    assert.equal(b.kinds.length, 3);
    assert.equal(b.kinds[2].skipped, true);
    assert.ok(b.age_days !== null && b.age_days < 1);
  });

  it("is red when older than 35 days (36 d)", async () => {
    const b = await summaryAfter(good({ checkedAt: iso(NOW - 36 * DAY) }));
    assert.equal(BACKUP_GATE_STALE_DAYS, 35);
    assert.equal(b.state, "red");
    assert.equal(Math.floor(b.age_days!), 36);
  });

  it("is green at 34 days", async () => {
    assert.equal((await summaryAfter(good({ checkedAt: iso(NOW - 34 * DAY) }))).state, "green");
  });

  it("is red when a kind failed even if top-level ok is true", async () => {
    const b = await summaryAfter(good({ kinds: [{ kind: "notes", ok: false, files: 0, msElapsed: 3, reason: "empty" }] }));
    assert.equal(b.state, "red");
  });

  it("is red when ok is false", async () => {
    assert.equal((await summaryAfter(good({ ok: false, failed: 1 }))).state, "red");
  });

  it("is unknown (not red) when the stored value is corrupt", async () => {
    const s = setup();
    s.kv.store.set(BACKUP_GATE_KEY, "{not json");
    const b = (await buildHubSummary(s.env, NOW)).backups_open;
    assert.equal(b.state, "unknown");
  });
});

describe("hub page backups-open tile", () => {
  it("page JS parses and renders the tile via the h() helper", () => {
    assert.doesNotThrow(() => new Function(HUB_JS));
    assert.match(HUB_JS, /backups-open/);
    assert.match(HUB_JS, /No backup gate result yet/);
    assert.ok(!/backups_open[^;]{0,200}innerHTML/.test(HUB_JS));
  });
});

describe("backup gate review fixes", () => {
  const base = { checkedAt: "2026-12-18T00:00:00Z", ok: true, passed: 4, failed: 0, skipped: 0, kinds: [{ kind: "paperclip", ok: true, files: 3, msElapsed: 10 }] };
  it("hides a patient number in a reason (top level and per kind)", () => {
    const phi = "copy failed: D:\\Letters\\Patient Avery Example URN 1234567 DOB 01/02/1980 discharge.docx";
    for (const body of [{ ...base, ok: false, reason: phi }, { ...base, kinds: [{ kind: "paperclip", ok: false, files: 0, msElapsed: 1, reason: phi }] }]) {
      const out = JSON.stringify(validateBackupGate(body, NOW));
      assert.doesNotMatch(out, /1234567/);
      assert.match(out, /\[patient number hidden\]/);
    }
  });
  it("shows red when the failed count is above zero even if ok is true", () => {
    const r = validateBackupGate({ ...base, failed: 3, kinds: [] }, NOW);
    assert.equal(backupsOpenFrom(r, NOW).state, "red");
    assert.equal(backupsOpenFrom(validateBackupGate(base, NOW), NOW).state, "green");
  });
});

describe("real restore drill result", () => {
  const real = (over: Record<string, unknown> = {}) => good({ source: "real-drill", kinds: [{ kind: "real-notes", ok: true, files: 5, msElapsed: 20 }], passed: 1, ...over });

  it("source real-drill is stored under the second key and leaves the synthetic key alone", async () => {
    const s = setup();
    assert.equal((await post(s, good())).status, 200);
    const synthetic = s.kv.store.get(BACKUP_GATE_KEY);
    assert.equal((await post(s, real())).status, 200);
    assert.equal(s.kv.store.get(BACKUP_GATE_KEY), synthetic);
    assert.equal(JSON.parse(s.kv.store.get(REAL_DRILL_KEY)!).source, "real-drill");
    // and a later synthetic post does not overwrite the real one
    const realRaw = s.kv.store.get(REAL_DRILL_KEY);
    assert.equal((await post(s, good())).status, 200);
    assert.equal(s.kv.store.get(REAL_DRILL_KEY), realRaw);
  });

  it("all kinds starting real- also routes to the real key, even without source", async () => {
    const s = setup();
    assert.equal((await post(s, real({ source: undefined }))).status, 200);
    assert.ok(s.kv.store.has(REAL_DRILL_KEY));
    assert.ok(!s.kv.store.has(BACKUP_GATE_KEY));
  });

  it("mixed kinds without source, and empty kinds, stay on the synthetic key", async () => {
    const s = setup();
    assert.equal((await post(s, good({ kinds: [{ kind: "real-notes", ok: true, files: 1, msElapsed: 1 }, { kind: "notes", ok: true, files: 1, msElapsed: 1 }] }))).status, 200);
    assert.equal((await post(s, good({ kinds: [] }))).status, 200);
    assert.ok(s.kv.store.has(BACKUP_GATE_KEY));
    assert.ok(!s.kv.store.has(REAL_DRILL_KEY));
    assert.equal(isRealDrill(validateBackupGate(good({ kinds: [] }), NOW)), false);
  });

  it("rejects an unknown or non-string source with 400 and stores nothing", async () => {
    const s = setup();
    for (const src of ["other", "REAL-DRILL", 5, {}, "x".repeat(500)]) assert.equal((await post(s, good({ source: src }))).status, 400);
    assert.equal(s.kv.store.size, 0);
  });

  it("keeps source in the stored record; synthetic posts without source are unchanged", async () => {
    const s = setup();
    await post(s, good());
    assert.ok(!("source" in JSON.parse(s.kv.store.get(BACKUP_GATE_KEY)!)));
  });

  it("summary shows never run as neutral (not red) when the key is absent", async () => {
    const s = setup();
    const d = (await buildHubSummary(s.env, NOW)).real_restore_drill;
    assert.equal(d.state, "never");
    assert.equal(d.known, false);
    assert.equal(d.ok, null);
  });

  it("is green when fresh, green at 34 d, red at 36 d, red when failed", async () => {
    assert.equal(REAL_DRILL_STALE_DAYS, 35);
    const st = async (body: unknown) => {
      const s = setup();
      await post(s, body);
      return (await buildHubSummary(s.env, NOW)).real_restore_drill.state;
    };
    assert.equal(await st(real()), "green");
    assert.equal(await st(real({ checkedAt: iso(NOW - 34 * DAY) })), "green");
    assert.equal(await st(real({ checkedAt: iso(NOW - 36 * DAY) })), "red");
    assert.equal(await st(real({ ok: false, failed: 1 })), "red");
  });

  it("does not change the synthetic tile when only a real drill is stored", async () => {
    const s = setup();
    await post(s, real());
    const sum = await buildHubSummary(s.env, NOW);
    assert.equal(sum.backups_open.state, "unknown");
    assert.equal(sum.real_restore_drill.state, "green");
  });

  it("corrupt stored real result is never-run (not red), and realDrillFrom(null) is never", async () => {
    const s = setup();
    s.kv.store.set(REAL_DRILL_KEY, "{nope");
    assert.equal((await buildHubSummary(s.env, NOW)).real_restore_drill.state, "never");
    assert.equal(realDrillFrom(null, NOW).state, "never");
  });

  it("hub page renders a Real restore drill row with a never-run state", () => {
    assert.doesNotThrow(() => new Function(HUB_JS));
    assert.match(HUB_JS, /real-restore-drill/);
    assert.match(HUB_JS, /Never run/);
  });
});
