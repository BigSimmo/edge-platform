import assert from "node:assert/strict";
import { it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { checkReportedBackups } from "../src/backupReports.ts";
import { backupToldKey } from "../src/checkinMemory.ts";
import { listCheckins, recordCheckin, validateCheckin } from "../src/hub.ts";
import { collectCheckinObservations } from "../src/incidents.ts";
import type { Env } from "../src/types.ts";

const HOUR = 3_600_000;
const T0 = Date.parse("2027-01-04T01:00:00Z"); // 9 am in Perth

function setup(t: { mock: { method: typeof import("node:test").mock.method } }) {
  const db = new DatabaseSync(":memory:"), kv = new Map<string, string>(), sent: string[] = [];
  let up = true;
  const stmt = (sql: string, args: any[] = []) => ({
    bind: (...next: any[]) => stmt(sql, next),
    run: async () => ({ success: true, meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    if (!up) return new Response("", { status: 500 });
    sent.push(String(JSON.parse(String(init?.body)).text));
    return Response.json({ ok: true, result: { message_id: 1 } });
  });
  const env = {
    TELEGRAM_BOT_TOKEN: "1:made-up", TELEGRAM_ALERT_CHAT_ID: "1", TELEGRAM_CHAT_ID: "1",
    OPS_DB: { prepare: (s: string) => stmt(s), batch: async (l: any[]) => Promise.all(l.map((s) => s.run())), exec: async (s: string) => db.exec(s) },
    OAUTH_KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); }, delete: async (k: string) => { kv.delete(k); } },
  } as unknown as Env;
  const ran = (agent: string, at: number, status = "ok") =>
    recordCheckin(env, validateCheckin({ agent, kind: "service", status, interval_min: 1440, note: "copy checked" }), at);
  return { env, kv, sent, ran, setUp: (v: boolean) => { up = v; } };
}

it("one missed backup gives one message, and the next miss gives another", async (t) => {
  const f = setup(t as never);
  await f.ran("backup-openclaw", T0);
  await f.ran("backup-mail", T0);
  assert.deepEqual(await checkReportedBackups(f.env, T0 + 24 * HOUR), []);
  assert.deepEqual(await checkReportedBackups(f.env, T0 + 48 * HOUR), []);
  assert.deepEqual(await checkReportedBackups(f.env, T0 + 72 * HOUR), ["backup-mail"]);
  assert.deepEqual(await checkReportedBackups(f.env, T0 + 96 * HOUR), []);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0], /Backup missed\. Mail: no new copy, last heard from 3 days ago\./);
  await f.ran("backup-mail", T0 + 100 * HOUR);
  assert.deepEqual(await checkReportedBackups(f.env, T0 + 120 * HOUR), []);
  assert.equal(f.kv.has(backupToldKey("backup-mail")), false);
  await f.ran("backup-mail", T0 + 121 * HOUR, "fail");
  await checkReportedBackups(f.env, T0 + 144 * HOUR);
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1], /Mail: the last run failed/);
  // Recovered and failed again between two daily checks: still a new miss.
  await f.ran("backup-mail", T0 + 145 * HOUR);
  await f.ran("backup-mail", T0 + 146 * HOUR, "fail");
  assert.deepEqual(await checkReportedBackups(f.env, T0 + 168 * HOUR), ["backup-mail"]);
});

it("a weekly copy is fine for eight days, and two misses come as one message", async (t) => {
  const f = setup(t as never);
  await f.ran("backup-openclaw", T0);
  await f.ran("backup-hermes-fixes", T0);
  assert.equal((await listCheckins(f.env, T0 + 192 * HOUR))!.every((r) => r.observed === "ok"), true);
  assert.deepEqual(await checkReportedBackups(f.env, T0 + 192 * HOUR), []);
  assert.equal((await checkReportedBackups(f.env, T0 + 216 * HOUR)).length, 2);
  assert.equal(f.sent.length, 1);
  await Promise.all([f.ran("backup-openclaw", T0 + 217 * HOUR), f.ran("backup-hermes-fixes", T0 + 217 * HOUR)]);
  assert.equal(f.kv.size, 0, "both misses are cleared when the two copies finish together");
  assert.deepEqual(await collectCheckinObservations(f.env, T0 + 216 * HOUR), [], "no second alert from the general check");
  assert.deepEqual((await collectCheckinObservations(f.env, T0 + 218 * HOUR)).map((o) => o.ok), [true, true], "good copies still close an older incident");
});

it("a message that fails to send is tried again, and a backup not set up yet is not a miss", async (t) => {
  const f = setup(t as never);
  assert.deepEqual(await checkReportedBackups(f.env, T0), []);
  await f.ran("backup-paperclip-drive", T0);
  f.setUp(false);
  assert.deepEqual(await checkReportedBackups(f.env, T0 + 72 * HOUR), []);
  f.setUp(true);
  assert.deepEqual(await checkReportedBackups(f.env, T0 + 96 * HOUR), ["backup-paperclip-drive"]);
  assert.equal(f.sent.length, 1);
});
