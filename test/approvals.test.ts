import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { it, type MockTracker } from "node:test";
import { purgeExpiredApprovals } from "../src/approvals.ts";
import worker from "../src/index.ts";
import { EdgeHubState } from "../src/state.ts";
import type { Env } from "../src/types.ts";

const fixture = JSON.parse(readFileSync(new URL("./approval-record.fixture.json", import.meta.url), "utf8"));
const seed = createHash("sha256").update("synthetic approval fixture").digest();
const signer = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
  format: "der",
  type: "pkcs8",
});
const rawPublicKey = (key = createPublicKey(signer)) => key.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const now = Date.parse("2030-01-01T00:10:00Z");
const route = "/api/approvals";
const scopeQuery = new URLSearchParams({ target: fixture.scope.targets[0], step: "check" });
const refusalRoute = route + "/" + fixture.id + "/refusal";

function signed(overrides: Record<string, unknown>) {
  const { extension, sig, ...source } = fixture;
  const body = { ...source, ...overrides };
  const sorted = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sorted);
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, item]) => [key, sorted(item)]));
    }
    return value;
  };
  return { ...body, sig: sign(null, Buffer.from(JSON.stringify(sorted(body))), signer).toString("base64") };
}

function setup(mock: MockTracker) {
  mock.method(Date, "now", () => now);
  const db = new DatabaseSync(":memory:");
  const auth = crypto.randomUUID();
  const env = {
    EDGE_HUB_TOKEN: auth,
    APPROVAL_PUBLIC_KEYS: JSON.stringify({ [fixture.key_id]: rawPublicKey() }),
    OPS_DB: {
      prepare(sql: string) {
        // Prepare lazily like D1, so batched DDL can create tables that later statements use.
        const statement = { run: (...a: (string | number)[]) => db.prepare(sql).run(...a), get: (...a: (string | number)[]) => db.prepare(sql).get(...a), all: (...a: (string | number)[]) => db.prepare(sql).all(...a) };
        const bound = (args: (string | number)[]) => ({
          async run() { return { meta: { changes: Number(statement.run(...args).changes) } }; },
          async first(column?: string) {
            const row = statement.get(...args);
            return (column ? row?.[column] : row) ?? null;
          },
          async all() { return { results: statement.all(...args) }; },
        });
        return { ...bound([]), bind(...args: (string | number)[]) { return bound(args); } };
      },
      async batch(statements: { run(): Promise<unknown> }[]) {
        const out = [];
        for (const statement of statements) out.push(await statement.run());
        return out;
      },
    },
    HUB_STATE: { idFromName: () => ({}), get: () => state },
  } as unknown as Env;
  const state = new EdgeHubState({
    blockConcurrencyWhile(fn: () => unknown) { return fn(); },
    storage: {
      sql: { exec(sql: string, ...params: (string | number | null)[]) {
        if (/CREATE TABLE/.test(sql)) return db.exec(sql);
        const rows = db.prepare(sql).all(...params);
        return { toArray: () => rows, one: () => rows[0] };
      } },
      transactionSync(fn: () => unknown) {
        db.exec("BEGIN");
        try {
          const result = fn();
          db.exec("COMMIT");
          return result;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
    },
  } as unknown as DurableObjectState, env);

  const request = (path: string, body?: unknown, authenticated = true, claimKey = "") => worker.fetch(
    new Request(new URL(path, "http://[::1]"), {
      method: body === undefined ? "GET" : "POST",
      headers: authenticated ? { authorization: "Bearer " + auth, "X-Approval-Claim-Key": claimKey } : {},
      body: typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body),
    }), env, {} as ExecutionContext,
  );
  return { db, env, request, state };
}

it("accepts a Python-signed record and uses its ID only once under concurrent submissions", async ({ mock }) => {
  const { db, request } = setup(mock);
  const replies = await Promise.all(Array.from({ length: 20 }, () => request(route, fixture)));
  assert.equal(replies.filter((r) => r.status === 201).length, 1);
  assert.equal(replies.filter((r) => r.status === 200).length, 19);
  assert.equal(db.prepare("SELECT count(*) AS n FROM approvals").get()?.n, 1);
  const conflict = await request(route, signed({ words: "Different synthetic words" }));
  assert.equal(conflict.status, 409);
});

it("binds a single claim to a live Telegram decision across competing recipients", async ({ mock }) => {
  const { request: send, db, env } = setup(mock);
  const target = "fixture-service", step = "check";
  const credential = crypto.randomUUID();
  const request = (path: string, body?: unknown, authenticated = true) => send(path, body, authenticated, credential);
  const record = signed({ channel: "telegram", chat: "telegram:private", scope: { targets: [target], steps: [step] } });
  const body = { id: fixture.id, sig: record.sig, target, step };
  const path = route + "/claim";
  assert.equal((await request(path, body, false)).status, 401);
  assert.equal((await request(path, {})).status, 400);
  assert.equal((await request(route, record)).status, 201);
  assert.equal((await request(path, body)).status, 403);
  env.APPROVAL_CLAIM_KEYS = JSON.stringify({ [target]: createHash("sha256").update(credential).digest("hex") });
  assert.equal((await send(path, body)).status, 403);
  assert.equal((await send(path, body, true, crypto.randomUUID())).status, 403);
  assert.equal((await request(path, { ...body, target: "other" })).status, 403);
  assert.equal((await request(path, body)).status, 503); // no notary schema
  db.exec(`CREATE TABLE notary_asks(record_id TEXT, status TEXT, target TEXT, step TEXT);
    CREATE TABLE notary_withdrawn(rec_id TEXT);`);
  assert.equal((await request(path, body)).status, 409);
  db.prepare("INSERT INTO notary_asks VALUES (?, 'used', ?, ?)").run(body.id, target, step);
  for (const change of [{ step: "other" }, { sig: "other" }, { id: "other" }]) {
    assert.equal((await request(path, { ...body, ...change })).status, 409);
  }
  const trusted = env.APPROVAL_PUBLIC_KEYS;
  env.APPROVAL_PUBLIC_KEYS = "{}";
  assert.equal((await request(path, body)).status, 409);
  env.APPROVAL_PUBLIC_KEYS = trusted;
  db.prepare("INSERT INTO notary_withdrawn VALUES (?)").run(body.id);
  assert.equal((await request(path, body)).status, 409);
  db.exec("DELETE FROM notary_withdrawn");
  // Simulate D1 receiving a queued statement after the deadline while
  // the Worker's request clock is still inside the validity interval.
  let databaseNow = Date.parse(record.expires_at) / 1000;
  db.function("unixepoch", { varargs: true }, () => databaseNow);
  assert.equal((await request(path, body)).status, 409);
  databaseNow = now / 1000;
  const replies = await Promise.all(Array.from({ length: 20 }, () => request(path, body)));
  assert.equal(replies.filter(r => r.status === 201).length, 1);
  assert.equal(replies.filter(r => r.status === 409).length, 19);
  assert.deepEqual(await (await request(route + "?target=fixture-service&step=check")).json(), { records: [] });
  assert.equal((await request(path, body)).status, 409);
  db.exec("DELETE FROM approvals");
  assert.equal((await request(route, record)).status, 201);
  assert.equal((await request(path, body)).status, 409);
});

it("requires agent authentication on all approval routes", async ({ mock }) => {
  const { request } = setup(mock);
  for (const [path, body] of [[route, fixture], [route + "?" + scopeQuery, undefined], [refusalRoute, {}]]) {
    const res = await request(path as string, body, false);
    assert.equal(res.status, 401);
  }
});

it("refuses tampered scope, an unknown key, the wrong public key and empty key configuration", async ({ mock }) => {
  const { db, env, request } = setup(mock);
  assert.equal((await request(route, { ...fixture, scope: { ...fixture.scope, steps: ["other"] } })).status, 403);
  assert.equal((await request(route, { ...fixture, key_id: "unknown" })).status, 403);
  assert.equal((await request(route, JSON.stringify(fixture).replace('"v":1', '"v":1.0'))).status, 400);
  env.APPROVAL_PUBLIC_KEYS = JSON.stringify({ [fixture.key_id]: rawPublicKey(generateKeyPairSync("ed25519").publicKey) });
  assert.equal((await request(route, fixture)).status, 403);
  env.APPROVAL_PUBLIC_KEYS = "{}";
  assert.equal((await request(route, fixture)).status, 403);
  assert.equal(db.prepare("SELECT count(*) AS n FROM approvals").get()?.n, 0);
});

it("refuses expired and overlong records and owner-only actions in words, card, or scope", async ({ mock }) => {
  const { request } = setup(mock);
  for (const record of [
    signed({ expires_at: "2030-01-01T00:10:00Z" }),
    signed({ expires_at: "2030-01-02T00:00:00.123457Z" }),
    signed({ expires_at: "2030-02-30T00:00:00Z" }),
    signed({ words: "Clear ESTOP" }),
    signed({ scope: { ...fixture.scope, steps: ["kill-switch"] } }),
    signed({ scope: { ...fixture.scope, steps: ["resume", "agent"] } }),
    signed({ words: "Resume codex" }),
    signed({ scope: { targets: ["codex"], steps: ["pause"] } }),
    signed({ kind: "card", words: undefined, card: { id: "fixture-card", question: "Clear emergency stop?", option: "Yes" } }),
  ]) {
    assert.equal((await request(route, record)).status, 403);
  }
});

it("accepts a low-risk card and refuses one marked as a hard line", async ({ mock }) => {
  const { request } = setup(mock);
  const card = { kind: "card", words: undefined, card: { id: "fixture-card", question: "Check the draft?", option: "Yes" } };
  assert.equal((await request(route, signed({ ...card, risk: "hard_line" }))).status, 403);
  assert.equal((await request(route, signed(card))).status, 201);
});

it("returns the original signed record only for exact scope and while live and trusted", async ({ mock }) => {
  const { env, request } = setup(mock);
  assert.equal((await request(route, fixture)).status, 201);
  const lookup = () => request(route + "?" + scopeQuery);
  const res = await lookup();
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual((await res.json()).records, [fixture]);
  for (const query of ["target=other&step=check", "target=" + fixture.scope.targets[0] + "&step=other"]) {
    assert.deepEqual((await (await request(route + "?" + query)).json()).records, []);
  }
  env.APPROVAL_PUBLIC_KEYS = "{}";
  assert.deepEqual((await (await lookup()).json()).records, []);
  env.APPROVAL_PUBLIC_KEYS = JSON.stringify({ [fixture.key_id]: rawPublicKey() });
  Date.now = () => Date.parse(fixture.expires_at);
  assert.deepEqual((await (await lookup()).json()).records, []);
});

it("stores a refusal and raises one real alert across retries using only the allowed metadata", async ({ mock }) => {
  const { db, request, state } = setup(mock);
  const report = { agent: "codex", reason: "guard-refused" };
  assert.equal((await request(refusalRoute, report)).status, 404);
  assert.equal((await request(route, fixture)).status, 201);
  assert.equal((await request(refusalRoute, { ...report, reason: fixture.words })).status, 400);
  const realRecord = state.recordAlertEvent.bind(state);
  mock.method(state, "recordAlertEvent", async () => { throw new Error("synthetic outage"); });
  assert.equal((await request(refusalRoute, report)).status, 503);
  state.recordAlertEvent = realRecord;
  Date.now = () => Date.parse(fixture.expires_at);
  assert.equal((await request(refusalRoute, report)).status, 200);
  assert.equal((await request(refusalRoute, report)).status, 200);
  assert.equal((await request(refusalRoute, { ...report, agent: "hermes-local" })).status, 404);
  assert.equal(db.prepare("SELECT count(*) AS n FROM approval_refusals").get()?.n, 1);
  const alerts = db.prepare("SELECT title, detail FROM alert_events").all();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].detail, `Record ${fixture.id}, agent ${report.agent}, reason ${report.reason}`);
  assert.ok(!JSON.stringify(alerts).includes(fixture.words));
  db.exec("DELETE FROM alert_events");
  assert.equal((await request(refusalRoute, { ...report, reason: "already-used" })).status, 200);
  assert.equal(db.prepare("SELECT count(*) AS n FROM alert_events").get()?.n, 0);
});

it("records an approval-refusal alert that the health-only bridge will forward", async ({ mock }) => {
  const { db, env, request, state } = setup(mock);
  env.ALERTS_TO_PAPERCLIP = "health-only";
  const report = { agent: "codex", reason: "guard-refused" };
  assert.equal((await request(route, fixture)).status, 201);
  assert.equal((await request(refusalRoute, report)).status, 200);
  const alerts = db.prepare("SELECT kind, priority, title, detail, source_key, inbox_item_id, status FROM alert_events").all();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, "health");
  assert.equal(alerts[0].title, "Agent refused a valid approval");
  // Must pass the health-only bridge filter (source_key GLOB 'cloud-health:*', kind health, no inbox item).
  assert.match(String(alerts[0].source_key), /^cloud-health:/);
  assert.equal(alerts[0].inbox_item_id, null);
  assert.equal(await state.skipNonHealthPendingAlertEvents(), 0);
  assert.equal(db.prepare("SELECT status FROM alert_events").get()?.status, "pending");
});

it("creates the approval schema at runtime on an empty database", async ({ mock }) => {
  const { db, request } = setup(mock);
  const tables = () => db.prepare("SELECT name FROM sqlite_master WHERE name IN ('approvals','approval_refusals','approvals_expiry')").all();
  assert.equal(tables().length, 0);
  assert.equal((await request(route, fixture)).status, 201);
  assert.equal(tables().length, 3);
  assert.equal(db.prepare("SELECT count(*) AS n FROM approvals").get()?.n, 1);
});

it("purges approvals and refusals expired more than 30 days ago and keeps newer ones", async ({ mock }) => {
  const { db, env, request } = setup(mock);
  assert.equal((await request(route, fixture)).status, 201);
  db.prepare("INSERT INTO approval_refusals (approval_id, agent, reason, refused_at_us) VALUES (?, 'codex', 'guard-refused', 1)").run(fixture.id);
  const expiry = Date.parse(fixture.expires_at);
  await purgeExpiredApprovals(env, expiry + 29 * 86_400_000);
  assert.equal(db.prepare("SELECT count(*) AS n FROM approvals").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM approval_refusals").get()?.n, 1);
  await purgeExpiredApprovals(env, expiry + 31 * 86_400_000);
  assert.equal(db.prepare("SELECT count(*) AS n FROM approvals").get()?.n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM approval_refusals").get()?.n, 0);
  db.exec("DROP TABLE approvals");
  await purgeExpiredApprovals(env, expiry);
});

it("reports loaded approval key ids on authenticated /api/status without key values", async ({ mock }) => {
  const { env, request } = setup(mock);
  const pub = rawPublicKey();
  env.APPROVAL_PUBLIC_KEYS = JSON.stringify({ [fixture.key_id]: pub, "notary-1": rawPublicKey(generateKeyPairSync("ed25519").publicKey) });
  const res = await request("/api/status");
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(text).approval_keys, { key_ids: [fixture.key_id, "notary-1"], count: 2, parse_ok: true });
  assert.ok(!text.includes(pub));
  assert.equal((await request("/api/status", undefined, false)).status, 401);
});

it("reports parse_ok false and no key ids for invalid approval key JSON or entries", async ({ mock }) => {
  const { env, request } = setup(mock);
  env.APPROVAL_PUBLIC_KEYS = "{not json";
  assert.deepEqual((await (await request("/api/status")).json() as any).approval_keys, { key_ids: [], count: 0, parse_ok: false });
  env.APPROVAL_PUBLIC_KEYS = JSON.stringify({ bad: "not-a-key", good: rawPublicKey() });
  const partial = (await (await request("/api/status")).json() as any).approval_keys;
  assert.deepEqual(partial, { key_ids: ["good"], count: 1, parse_ok: false });
  env.APPROVAL_PUBLIC_KEYS = "";
  assert.deepEqual((await (await request("/api/status")).json() as any).approval_keys, { key_ids: [], count: 0, parse_ok: true });
});

it("raises one deduplicated health alert for a refused record claiming to be an owner approval, without leaking values", async ({ mock }) => {
  const { db, request } = setup(mock);
  const forged = { ...fixture, sig: fixture.sig.slice(0, -4) + "AAAA" };
  assert.equal((await request(route, forged)).status, 403);
  assert.equal((await request(route, { ...fixture, key_id: "unknown" })).status, 403);
  assert.equal((await request(route, { ...fixture, scope: { ...fixture.scope, steps: ["other"] } })).status, 403);
  const alerts = db.prepare("SELECT kind, priority, title, detail, source_key, inbox_item_id FROM alert_events").all();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].kind, "health");
  // Must pass the health-only bridge filter (source_key GLOB 'cloud-health:*', kind health, no inbox item).
  assert.match(String(alerts[0].source_key), /^cloud-health:/);
  assert.equal(alerts[0].inbox_item_id, null);
  assert.equal(alerts[0].title, "Refused a forged owner approval");
  const dump = JSON.stringify(alerts);
  for (const secret of [forged.sig, fixture.sig, fixture.words, fixture.key_id, fixture.id]) assert.ok(!dump.includes(secret));
  assert.equal(db.prepare("SELECT count(*) AS n FROM approvals").get()?.n, 0);
});

it("does not alert for a valid record, malformed JSON, or a body that does not claim to be an approval", async ({ mock }) => {
  const { db, request } = setup(mock);
  assert.equal((await request(route, fixture)).status, 201);
  assert.equal((await request(route, "{not json")).status, 400);
  assert.equal((await request(route, { hello: "world" })).status, 403);
  assert.equal(db.prepare("SELECT count(*) AS n FROM alert_events").get()?.n, 0);
});

it("still returns 403 approval_refused when the forgery alert cannot be recorded", async ({ mock }) => {
  const { request, state } = setup(mock);
  mock.method(state, "recordAlertEvent", async () => { throw new Error("synthetic outage"); });
  const res = await request(route, { ...fixture, sig: fixture.sig.slice(0, -4) + "AAAA" });
  assert.equal(res.status, 403);
  assert.deepEqual(await res.json(), { error: "approval_refused" });
});

it("persists one durable DO alert across 50 concurrent identical refusals", async ({ mock }) => {
  const { db, request, state } = setup(mock);
  const report = { agent: "codex", reason: "guard-refused" };
  assert.equal((await request(route, fixture)).status, 201);

  const realRecord = state.recordAlertEvent.bind(state);
  state.recordAlertEvent = (async (...args: Parameters<typeof realRecord>) => {
    await new Promise((r) => setTimeout(r, 5));
    return realRecord(...args);
  }) as typeof state.recordAlertEvent;

  // Duplicate RPCs are allowed under write-first ordering; the DO UNIQUE event_id + INSERT OR IGNORE guarantees one row.
  const replies = await Promise.all(Array.from({ length: 50 }, () => request(refusalRoute, report)));
  assert.equal(replies.filter((r) => r.status === 200).length, 50);
  assert.equal(db.prepare("SELECT count(*) AS n FROM alert_events").get()?.n, 1);
  assert.equal(db.prepare("SELECT alerted FROM approval_refusals WHERE approval_id = ? AND agent = ?").get(fixture.id, report.agent)?.alerted, 1);
});

it("recovers cleanly to one durable alert after pre-insert DO failure, ambiguous DO commit, or failed D1 ack", async ({ mock }) => {
  const report = { agent: "codex", reason: "guard-refused" };
  const alerted = (db: ReturnType<typeof setup>["db"]) =>
    db.prepare("SELECT alerted FROM approval_refusals WHERE approval_id = ? AND agent = ?").get(fixture.id, report.agent)?.alerted;
  const alertCount = (db: ReturnType<typeof setup>["db"]) =>
    db.prepare("SELECT count(*) AS n FROM alert_events").get()?.n;

  // (b) Pre-insert DO failure followed by retry records the 1 durable event.
  {
    const { db, request, state } = setup(mock);
    assert.equal((await request(route, fixture)).status, 201);
    const realRecord = state.recordAlertEvent.bind(state);
    state.recordAlertEvent = (async () => { throw new Error("pre-insert outage"); }) as typeof state.recordAlertEvent;
    assert.equal((await request(refusalRoute, report)).status, 503);
    assert.equal(alerted(db), 0);
    assert.equal(alertCount(db), 0);
    state.recordAlertEvent = realRecord;
    assert.equal((await request(refusalRoute, report)).status, 200);
    assert.equal(alerted(db), 1);
    assert.equal(alertCount(db), 1);
  }

  // (c) Ambiguous DO commit (event persisted, RPC throws) followed by retry converges to 1 durable event.
  {
    const { db, request, state } = setup(mock);
    assert.equal((await request(route, fixture)).status, 201);
    const realRecord = state.recordAlertEvent.bind(state);
    state.recordAlertEvent = (async (...args: Parameters<typeof realRecord>) => {
      await realRecord(...args);
      throw new Error("ambiguous rpc timeout");
    }) as typeof state.recordAlertEvent;
    assert.equal((await request(refusalRoute, report)).status, 503);
    assert.equal(alerted(db), 0);
    assert.equal(alertCount(db), 1);
    state.recordAlertEvent = realRecord;
    assert.equal((await request(refusalRoute, report)).status, 200);
    assert.equal(alerted(db), 1);
    assert.equal(alertCount(db), 1);
  }

  // (d) Failed D1 ack after DO commit followed by retry converges to 1 durable event without silent loss.
  {
    const { db, env, request } = setup(mock);
    assert.equal((await request(route, fixture)).status, 201);
    const realPrepare = env.OPS_DB!.prepare.bind(env.OPS_DB);
    let failAckOnce = true;
    env.OPS_DB!.prepare = ((sql: string) => {
      if (failAckOnce && /UPDATE approval_refusals SET alerted = 1/.test(sql)) {
        failAckOnce = false;
        const failed = { async run() { throw new Error("d1 ack failed"); }, async first() { throw new Error("d1 ack failed"); }, async all() { throw new Error("d1 ack failed"); } };
        return { ...failed, bind: () => failed };
      }
      return realPrepare(sql);
    }) as typeof env.OPS_DB.prepare;
    assert.equal((await request(refusalRoute, report)).status, 503);
    assert.equal(alerted(db), 0);
    assert.equal(alertCount(db), 1);
    assert.equal((await request(refusalRoute, report)).status, 200);
    assert.equal(alerted(db), 1);
    assert.equal(alertCount(db), 1);
  }
});
