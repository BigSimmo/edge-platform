import { validateReadOnlySelectSql } from "../src/opsDb.ts";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import worker from "../src/index.ts";
import { HUB_BOARDS_PATH, boardsOp, isBoardsItem } from "../src/hubBoards.ts";
import type { Env } from "../src/types.ts";

function memoryD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");
  const prepare = (sql: string) => {
    let params: unknown[] = [];
    const stmt = {
      bind(...args: unknown[]) { params = args; return stmt; },
      async run() { return { success: true, meta: { changes: Number(sqlite.prepare(sql).run(...(params as [])).changes) } }; },
      async all() { return { success: true, results: sqlite.prepare(sql).all(...(params as [])), meta: {} }; },
      async first() { return sqlite.prepare(sql).get(...(params as [])) ?? null; },
    };
    return stmt;
  };
  return { prepare, async batch(stmts: Array<{ run(): Promise<unknown> }>) { const out = []; for (const s of stmts) out.push(await s.run()); return out; } } as unknown as D1Database;
}
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const makeEnv = () => ({ OPS_DB: memoryD1(), HUB_STATE: { idFromName: () => "p", get: () => ({ recentStop: async () => null }) }, ACCESS_TEAM_DOMAIN: "systems-fixture.cloudflareaccess.com", HUB_ACCESS_AUD: "o", ACCESS_AUD: "d" }) as unknown as Env;
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
async function hub(env: Env, body?: object, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  globalThis.fetch = (async () => Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] })) as typeof fetch;
  const now = Math.floor(Date.now() / 1000), data = `${b64({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64({ aud: ["o"], iss: "https://systems-fixture.cloudflareaccess.com", email: "o@example.test", sub: "o", type: "app", iat: now - 5, nbf: now - 5, exp: now + 600 })}`;
  const jwt = `${data}.${sign("sha256", Buffer.from(data), privateKey).toString("base64url")}`;
  const r = await worker.fetch(new Request(`https://hub.joshsimpson.me${HUB_BOARDS_PATH}`, { method: body ? "POST" : "GET", ...(body ? { body: JSON.stringify(body) } : {}), headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", "x-hub-action": "1", ...headers } }), env, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);
  return { status: r.status, json: await r.json().catch(() => null) };
}
const op = (env: Env, o: object, nowMs = 1000) => boardsOp(env, JSON.stringify(o), nowMs) as Promise<any>;
const mine = (over: object = {}) => ({ i: "t1", k: "habit", t: "Exercise", g: "", w: "2027-01-02", log: [["2027-01-02", 1]], ...over });

describe("hub boards", () => {
  it("shows what agents last put there, whole, with its time", async () => {
    const env = makeEnv();
    await op(env, { op: "put", board: "signoffs", rows: [{ name: "Chart A" }, { name: "Chart B", link: "https://github.com/x/y" }] });
    await op(env, { op: "put", board: "signoffs", rows: [{ name: "Chart B" }] }, 5000);
    await op(env, { op: "put", board: "deadlines", rows: [{ date: "2027-01-20", what: "A key ends", you: true }] });
    await op(env, { op: "put", board: "apps", rows: [{ name: "Ward Flow", up: "up", test: "passed", good_test_at: "1970-01-01T00:00:00Z", backup_at: null }] });
    const { status, json } = await hub(env);
    assert.equal(status, 200);
    assert.deepEqual([json.boards.signoffs.at, json.boards.signoffs.rows.map((r: any) => r.name)], [5000, ["Chart B"]]);
    assert.deepEqual([json.boards.deadlines.rows[0].you, json.boards.apps.rows[0].backup_at, json.trackers], [true, null, { version: 0, at: null, rows: [] }]);
  });
  it("refuses a bad row whole and keeps the last good list", async () => {
    const env = makeEnv();
    await op(env, { op: "put", board: "deadlines", rows: [{ date: "2027-01-20", what: "A key ends", you: false }] });
    for (const r of [{ date: "2027-02-30", what: "x", you: true }, { date: "2027-01-20", what: "x" }, { date: "2027-01-20", what: "Jane Citizen UMRN A1234567", you: true }]) {
      await assert.rejects(op(env, { op: "put", board: "deadlines", rows: [{ date: "2027-01-21", what: "Fine", you: true }, r] }), /boards:/);
    }
    await assert.rejects(op(env, { op: "put", board: "apps", rows: [{ name: "A", up: "yes", test: "passed" }] }), /up must be one of/);
    await assert.rejects(op(env, { op: "put", board: "apps", rows: [{ name: "A", up: "up", test: "passed", good_test_at: "2999-01-01T00:00:00Z" }] }), /past date/);
    await assert.rejects(op(env, { op: "put", board: "signoffs", rows: [{ name: "A", link: "https://x.test/?key=1" }] }), /plain https/);
    assert.equal((await op(env, { op: "list" })).boards.deadlines.rows[0].what, "A key ends");
  });
  it("keeps one set of trackers for every device and never saves over a newer copy", async () => {
    const env = makeEnv();
    assert.deepEqual((await hub(env, { op: "trackers", version: 0, rows: [mine()] })).json.trackers.rows, [{ ...mine(), end: "" }]);
    assert.equal((await hub(env, { op: "trackers", version: 0, rows: [] })).status, 409, "a second device's first save");
    assert.equal((await hub(env, { op: "trackers", version: 1, rows: [mine(), mine({ i: "t2", k: "count", g: "12" })] })).json.trackers.version, 2);
    const late = await hub(env, { op: "trackers", version: 1, rows: [] });
    assert.deepEqual([late.status, late.json.error], [409, "trackers_changed"]);
    assert.equal((await hub(env)).json.trackers.rows.length, 2);
    assert.equal((await hub(env, { op: "trackers", version: 2, rows: [mine({ t: "Jane Citizen UMRN A1234567" })] })).status, 400);
    assert.equal((await hub(env, { op: "trackers", version: 2, rows: [mine({ log: [["2027-01-02", "1"]] })] })).status, 400);
  });
  it("keeps his trackers to his own sign-in, and his page out of the agents' lists", async () => {
    const env = makeEnv();
    await hub(env, { op: "trackers", version: 0, rows: [mine()] });
    assert.ok(!JSON.stringify(await op(env, { op: "list" })).includes("Exercise"));
    await assert.rejects(op(env, { op: "put", board: "trackers", rows: [] }), /op must be/);
    assert.equal((await hub(env, { op: "put", board: "signoffs", rows: [] })).status, 400);
    assert.equal((await hub(env, { op: "trackers", version: 1, rows: [] }, { "x-hub-action": "" })).status, 403);
    assert.equal((await hub(env, undefined, { "cf-access-jwt-assertion": "" })).status, 401);
    assert.deepEqual([isBoardsItem({ source: "boards" }), isBoardsItem({ source: "boards", target: "pc-mail-cmd" }), isBoardsItem({ source: "x" })], [true, false, false]);
  });
});

it("agents can't read his trackers through the read-only query tool either", () => {
  for (const q of ["SELECT * FROM hub_boards", 'SELECT body FROM "HUB_BOARDS"', "SELECT 1 WHERE EXISTS (SELECT 1 FROM hub_boards WHERE body LIKE 'x%')"]) {
    assert.throws(() => validateReadOnlySelectSql(q, 1), /not readable/, q);
  }
});

it("the models list keeps its known parts and needs an everyday model", async () => {
  const env = { OPS_DB: memoryD1() } as unknown as Env, put = (rows: unknown[]) => boardsOp(env, JSON.stringify({ op: "put", board: "models", rows }));
  await put([{ agent: "codex", everyday: "big-1", quick: "small-1", extra: "x" }]);
  const list = await boardsOp(env, '{"op":"list"}') as { boards: { models: { rows: unknown[] } } };
  assert.deepEqual(list.boards.models.rows, [{ agent: "codex", everyday: "big-1", quick: "small-1", helpers: "", note: "" }]);
  await assert.rejects(put([{ agent: "codex" }]), /everyday is needed/);
});
