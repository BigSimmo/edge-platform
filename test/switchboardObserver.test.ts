import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { SWITCHBOARD_AGENTS_KEY, SwitchboardObserver, readSwitchboardAgents } from "../src/switchboardObserver.ts";
import type { Env } from "../src/types.ts";

const base = "https://switchboard.internal";
const asOfMs = Date.UTC(2026, 11, 22);
const dayMs = 86_400_000;
const keyOf = (body: string) => `switchboard/receipts/2026-12-22/${createHash("sha256").update(body).digest("hex")}.json`;
const verified = "switchboard/receipts/2026-12-22.verified";
const heartbeatKey = "switchboard/monitor/heartbeat.json";
const row = {
  id: "c2af37cb-b2a3-44ad-8a2e-d0c5065dc9b4",
  from: "openclaw-cloud", to: "hermes-local", by: "hermes-local",
  at: asOfMs - 20, startAt: asOfMs - 10, ended: asOfMs - 1, status: "answered",
};

function exported(receipts: unknown[] = [row], date = asOfMs): string {
  return JSON.stringify({ version: 1, asOfMs: date, cutoffMs: date - 90 * dayMs, count: receipts.length, receipts });
}

function fixture() {
  const objects = new Map<string, string>();
  const marks = new Map<string, string>();
  const reads: string[] = [];
  const writes: string[] = [];
  const heads: string[] = [];
  const kvWrites: string[] = [];
  const faults = { badRestore: false, heartbeat: false, head: false };
  // Runs once, just before the named storage call, to model an overlapping request.
  const overlap: { before?: string; run?: () => void | Promise<void> } = {};
  async function interleave(step: string) {
    if (overlap.before !== step || !overlap.run) return;
    const run = overlap.run;
    overlap.run = undefined;
    await run();
  }
  let etag = 0;
  const env = {
    OAUTH_KV: { put: async (name: string) => { kvWrites.push(name); } },
    BACKUPS_R2: {
      async put(name: string, body: string, options?: R2PutOptions) {
        await interleave(`put:${name}`);
        if (name === heartbeatKey && faults.heartbeat) throw new Error("Heartbeat write failed");
        const onlyIf = options?.onlyIf as { etagMatches?: string; etagDoesNotMatch?: string } | undefined;
        if (onlyIf === undefined) {
          // Only a snapshot (under its own hash) or the latest agents list may be written unconditionally.
          if (name !== SWITCHBOARD_AGENTS_KEY) assert.equal(name, keyOf(body));
        } else if (name === heartbeatKey && objects.has(name)) {
          // Only the mutable heartbeat may be replaced, and only against its current ETag.
          if (onlyIf.etagMatches !== String(etag)) return null;
        } else {
          assert.deepEqual(onlyIf, { etagDoesNotMatch: "*" });
          // A snapshot is only ever stored under its own hash; the marker only ever names one.
          if (name === verified) assert.match(String(options?.customMetadata?.key), /^switchboard\/receipts\/2026-12-22\/[0-9a-f]{64}\.json$/);
          else if (name !== heartbeatKey) assert.equal(name, keyOf(body));
          if (objects.has(name)) return null;
        }
        if (name === heartbeatKey) etag++;
        writes.push(name);
        objects.set(name, body);
        if (name === verified) marks.set(name, String(options?.customMetadata?.key));
        return { key: name };
      },
      async get(name: string) {
        await interleave(`get:${name}`);
        reads.push(name);
        if (name === heartbeatKey) {
          const heartbeat = objects.get(name);
          return heartbeat === undefined ? null : { etag: String(etag), json: async () => JSON.parse(heartbeat) };
        }
        if (!objects.has(name)) return null;
        const value = faults.badRestore ? exported([]) : objects.get(name)!;
        return { size: new TextEncoder().encode(value).byteLength, body: new Response(value).body };
      },
      async head(name: string) {
        await interleave(`head:${name}`);
        heads.push(name);
        if (faults.head) throw new Error("Backup lookup failed");
        if (!objects.has(name)) return null;
        const mark = marks.get(name);
        return { key: name, customMetadata: mark === undefined ? {} : { key: mark } };
      },
    },
  } as unknown as Env;
  function send(path: string, body?: string, method = "POST") {
    // Each request gets its own entrypoint instance, as the runtime gives overlapping requests.
    return new SwitchboardObserver({} as ExecutionContext, env).fetch(new Request(base + path, { method, body }));
  }
  const observer = new SwitchboardObserver({} as ExecutionContext, env);
  return { env, observer, send, objects, marks, writes, reads, heads, faults, kvWrites, overlap };
}

test("observer accepts only its exact private POST routes and rejects heartbeat bodies", async () => {
  const { observer, send, writes, reads, kvWrites } = fixture();
  for (const [path, method] of [["/heartbeat?ignored=1", "POST"], ["/heartbeat", "GET"], ["/backup/", "POST"], ["/status", "POST"]]) {
    assert.equal((await send(path, undefined, method)).status, 404);
  }
  assert.equal((await observer.fetch(new Request("https://other.invalid/backup", { method: "POST" }))).status, 404);
  assert.equal((await send("/heartbeat", "{}")).status, 400);
  assert.deepEqual({ writes, reads, kvWrites }, { writes: [], reads: [], kvWrites: [] });
});

test("heartbeat requests the current UTC backup until it has been verified", async t => {
  t.mock.method(Date, "now", () => asOfMs + dayMs - 10);
  const { send, objects, marks, writes } = fixture();
  objects.set("switchboard/receipts/2026-12-21/" + "0".repeat(64) + ".json", exported());

  const missing = await send("/heartbeat");
  assert.equal(missing.status, 202);
  assert.equal(missing.body, null);
  // A snapshot that never passed readback is not a backup yet.
  objects.set(keyOf(exported()), exported());
  assert.equal((await send("/heartbeat")).status, 202);
  // A marker counts only if it names a snapshot of that day that is stored.
  objects.set(verified, "");
  assert.equal((await send("/heartbeat")).status, 202);
  for (const bad of ["switchboard/receipts/2026-12-21/" + "0".repeat(64) + ".json", keyOf(exported([])), "switchboard/monitor/heartbeat.json"]) {
    marks.set(verified, bad);
    assert.equal((await send("/heartbeat")).status, 202, bad);
  }
  marks.set(verified, keyOf(exported()));
  const present = await send("/heartbeat");
  assert.equal(present.status, 204);
  assert.equal(present.body, null);
  assert.deepEqual(writes, [heartbeatKey]);
});

test("heartbeat returns an empty 503 on recording or backup storage failures", async t => {
  t.mock.method(Date, "now", () => asOfMs + 10);
  const { send, env, faults, heads, writes } = fixture();
  faults.heartbeat = true;
  assert.equal((await send("/heartbeat")).status, 503);
  assert.deepEqual(heads, []);

  faults.heartbeat = false;
  faults.head = true;
  const failedHead = await send("/heartbeat");
  assert.equal(failedHead.status, 503);
  assert.equal(failedHead.body, null);
  assert.deepEqual(writes, [heartbeatKey]);
  assert.deepEqual(heads, [verified]);

  delete env.BACKUPS_R2;
  assert.equal((await send("/heartbeat")).status, 503);
});

test("backup is UTC-dated, stored under its own hash, exactly restored and committed once", async t => {
  t.mock.method(Date, "now", () => asOfMs + 10);
  const { send, objects, marks, writes, reads } = fixture();
  const key = keyOf(exported());
  for (let i = 0; i < 2; i++) {
    const result = await send("/backup", exported());
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { ok: true, count: 1, asOfMs });
  }
  // Once verified, a different snapshot for that day is refused and nothing is written.
  const conflict = await send("/backup", exported([]));
  assert.equal(conflict.status, 409);
  assert.equal(await conflict.text(), "");
  assert.deepEqual(writes, [key, verified]);
  assert.deepEqual(reads, [key, key]);
  assert.equal(objects.get(key), exported());
  assert.equal(marks.get(verified), key);
  assert.equal(objects.has(keyOf(exported([]))), false);
});

test("a stored snapshot that never passed readback is repaired and verified, never trusted", async t => {
  t.mock.method(Date, "now", () => asOfMs + 10);
  const { send, objects, writes } = fixture();
  const key = keyOf(exported());
  // An earlier write under this hash stored other bytes, and an unverified snapshot of another export exists.
  objects.set(key, "");
  objects.set(keyOf(exported([])), exported([]));
  assert.equal((await send("/heartbeat")).status, 202);
  const repaired = await send("/backup", exported());
  assert.equal(repaired.status, 200);
  assert.equal(objects.get(key), exported());
  assert.deepEqual(writes, [heartbeatKey, key, verified]);
  assert.equal((await send("/heartbeat")).status, 204);
  assert.equal((await send("/backup", exported([]))).status, 409);
  assert.equal(objects.get(key), exported());
});

test("overlapping backups for one day never replace or miscount a verified snapshot", async t => {
  t.mock.method(Date, "now", () => asOfMs + 10);
  const first = exported();
  const second = exported([]);
  // The other request runs to completion just before each storage call this request makes.
  const steps = [`head:${verified}`, `put:${keyOf(first)}`, `get:${keyOf(first)}`, `put:${verified}`];
  for (const step of steps) {
    const { send, objects, marks, overlap } = fixture();
    let other = 0;
    overlap.before = step;
    overlap.run = async () => { other = (await send("/backup", second)).status; };
    const mine = await send("/backup", first);
    // The other request verified its snapshot first, so it is the day's backup and stays untouched.
    assert.equal(other, 200, step);
    assert.equal(mine.status, 409, step);
    assert.equal(await mine.text(), "", step);
    assert.equal(marks.get(verified), keyOf(second), step);
    assert.equal(objects.get(keyOf(second)), second, step);
    assert.equal((await send("/heartbeat")).status, 204, step);
    assert.equal((await send("/backup", second)).status, 200, step);
    assert.equal((await send("/backup", first)).status, 409, step);
  }

  // Two requests with the same snapshot both succeed, whichever commits.
  for (const step of steps) {
    const { send, marks, overlap } = fixture();
    let other = 0;
    overlap.before = step;
    overlap.run = async () => { other = (await send("/backup", first)).status; };
    assert.equal((await send("/backup", first)).status, 200, step);
    assert.equal(other, 200, step);
    assert.equal(marks.get(verified), keyOf(first), step);
  }

  // Truly concurrent requests: exactly one snapshot wins and the loser reports 409.
  {
    const { send, marks } = fixture();
    const results = await Promise.all([send("/backup", first), send("/backup", second)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const winner = results[0].status === 200 ? first : second;
    assert.equal(marks.get(verified), keyOf(winner));
  }
});

test("bad shape, order, window, size or count never accesses backup storage", async t => {
  t.mock.method(Date, "now", () => asOfMs + 10);
  const { send, writes, reads } = fixture();
  const invalid = [
    "{", "\uFEFF" + exported(), exported().replace('"count":1', '"count":1,"count":1'),
    exported([{ ...row, question: "synthetic fixture" }]), exported([{ ...row, status: "waiting" }]),
    exported([row, row]), exported([row, { ...row, id: "a2af37cb-b2a3-44ad-8a2e-d0c5065dc9b4" }]),
    exported([{ ...row, ended: asOfMs }]), exported([{ ...row, ended: asOfMs - 91 * dayMs }]),
    exported([{ ...row, startAt: row.at - 1 }]), exported([{ ...row, from: row.to }]),
    exported([row], asOfMs - dayMs), exported(new Array(4097).fill(null)), " ".repeat(1024 * 1024 + 1),
  ];
  for (const body of invalid) assert.equal((await send("/backup", body)).status, 400);
  assert.deepEqual({ writes, reads }, { writes: [], reads: [] });
});

test("no success receipt is returned when the isolated restore differs or storage is missing", async t => {
  t.mock.method(Date, "now", () => asOfMs + 10);
  const { send, faults, env, objects } = fixture();
  faults.badRestore = true;
  const badRestore = await send("/backup", exported());
  assert.equal(badRestore.status, 503);
  assert.equal(await badRestore.text(), "");
  assert.equal(objects.has(verified), false);
  delete env.BACKUPS_R2;
  assert.equal((await send("/backup", exported())).status, 503);
});

test("second and third heartbeats replace the stored pulse against its ETag", async t => {
  let now = asOfMs + 10;
  t.mock.method(Date, "now", () => now);
  const { send, objects, writes } = fixture();
  for (let i = 0; i < 3; i++, now += 60_000) {
    assert.equal((await send("/heartbeat")).status, 202);
    assert.equal(JSON.parse(objects.get(heartbeatKey)!).lastHeartbeatAt, new Date(now).toISOString());
  }
  assert.deepEqual(writes, [heartbeatKey, heartbeatKey, heartbeatKey]);
});

test("backup accepts a receipt between any two board agents", async t => {
  t.mock.method(Date, "now", () => asOfMs + 10);
  const { send } = fixture();
  const other = { ...row, from: "dot", to: "codex", by: "codex" };
  const result = await send("/backup", exported([other]));
  assert.equal(result.status, 200);
  assert.equal((await send("/backup", exported([{ ...other, from: "stranger" }]))).status >= 400, true);
});

test("POST /agents validates canonical shape, accepts paperclip, ignores older reports, and reads back", async t => {
  const now = asOfMs + 60_000;
  t.mock.method(Date, "now", () => now);
  const { env, send, objects } = fixture();
  const makeAgents = (ts: number, extra: Record<string, unknown> = {}) => JSON.stringify({
    version: 1,
    asOfMs: ts,
    lineUp: true,
    agents: [
      { id: "codex", canAsk: true, askedAtMs: ts - 10, answeredAtMs: ts - 5, triedAtMs: ts - 5, lastResult: "answered", reason: null },
      { id: "paperclip", canAsk: true, askedAtMs: null, answeredAtMs: null, triedAtMs: ts - 1, lastResult: "unresolved", reason: "host full" },
    ],
    ...extra,
  });

  const ok = await send("/agents", makeAgents(now));
  assert.equal(ok.status, 204);
  assert.ok(objects.has(SWITCHBOARD_AGENTS_KEY));
  const stored = await readSwitchboardAgents(env.BACKUPS_R2, now);
  assert.equal(stored?.agents.length, 2);
  assert.equal(stored?.agents[1].id, "paperclip");
  assert.equal(stored?.agents[1].reason, "host full");

  // Older report does not overwrite newer stored state.
  const older = await send("/agents", makeAgents(now - 5000));
  assert.equal(older.status, 204);
  assert.equal((await readSwitchboardAgents(env.BACKUPS_R2, now))?.asOfMs, now);

  // Invalid payloads are rejected with 400.
  const badPayloads = [
    "{",
    makeAgents(now, { extra: true }),
    makeAgents(now + 120_000),
    JSON.stringify({ version: 1, asOfMs: now, lineUp: true, agents: [{ id: "stranger", canAsk: true, askedAtMs: null, answeredAtMs: null, triedAtMs: null, lastResult: null, reason: null }] }),
    JSON.stringify({ version: 1, asOfMs: now, lineUp: true, agents: [{ id: "codex", canAsk: true, askedAtMs: null, answeredAtMs: null, triedAtMs: null, lastResult: "answered", reason: "host full" }] }),
    JSON.stringify({ version: 1, asOfMs: now, lineUp: true, agents: [{ id: "codex", canAsk: true, askedAtMs: null, answeredAtMs: null, triedAtMs: null, lastResult: "unresolved", reason: "Jane Citizen UMRN 1234567" }] }),
  ];
  for (const body of badPayloads) {
    assert.equal((await send("/agents", body)).status, 400, body.slice(0, 80));
  }
});
