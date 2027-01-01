import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import worker from "../src/index.ts";
import { HUB_SYSTEMS_PATH, isSystemsItem, listSystems, systemsOp } from "../src/hubSystems.ts";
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
  const r = await worker.fetch(new Request(`https://hub.joshsimpson.me${HUB_SYSTEMS_PATH}`, { method: body ? "POST" : "GET", ...(body ? { body: JSON.stringify(body) } : {}), headers: { "cf-access-jwt-assertion": jwt, "content-type": "application/json", "x-hub-action": "1", ...headers } }), env, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);
  return { status: r.status, json: await r.json().catch(() => null) };
}
const op = (env: Env, o: object, nowMs = 1000) => systemsOp(env, JSON.stringify(o), nowMs) as Promise<any>;
const item = (over: object = {}) => ({ id: "policy-tracker", kind: "self", name: "Policy tracker", what: "Looks for changes.", when: "Mondays", off_means: "You won't hear of changes.", state: "on", ...over });
const put = (env: Env, ...items: object[]) => op(env, { op: "put", items });
const one = async (env: Env, id = "policy-tracker") => ((await listSystems(env)) as any).systems.find((s: any) => s.id === id);

describe("new systems", () => {
  it("tells a system that asks for itself to stop when he switches it off, and records that it asked", async () => {
    const env = makeEnv();
    await put(env, item());
    assert.equal((await one(env)).asked_at, null);
    assert.equal((await op(env, { op: "start", id: "policy-tracker" }, 2000)).go, true);
    const r = await hub(env, { id: "policy-tracker", state: "off" });
    assert.deepEqual([r.status, r.json.systems[0].want, r.json.changes[0].who], [200, "off", "you"]);
    assert.equal((await op(env, { op: "start", id: "policy-tracker" }, 3000)).go, false);
    assert.deepEqual([(await one(env)).asked_at, (await one(env)).asked_answer], [3000, "off"]);
    await put(env, item({ what: "Reworded." }));
    assert.deepEqual([(await one(env)).want, (await one(env)).what], ["off", "Reworded."], "an agent's rewording never changes his setting");
    await op(env, { op: "close", id: "policy-tracker" });
    await assert.rejects(op(env, { op: "start", id: "policy-tracker" }), /no open system/);
    await put(env, item());
    assert.equal((await one(env)).want, "off", "a system that comes back keeps his setting");
  });
  it("files each system under one of the page's own headings", async () => {
    const env = makeEnv();
    await put(env, item({ category: "Clinical and law" }), item({ id: "no-heading" }));
    assert.deepEqual([(await one(env)).category, (await one(env, "no-heading")).category], ["Clinical and law", "Other"]);
    await assert.rejects(put(env, item({ category: "Misc" })), /must be one of/);
  });
  it("shows a change an agent must make as waiting until that agent reports it, whatever he taps meanwhile", async () => {
    const env = makeEnv();
    await put(env, item({ id: "referral-tracker", name: "Referral tracker", kind: "agent", state: "off" }));
    assert.equal((await one(env, "referral-tracker")).waiting, false);
    await hub(env, { id: "referral-tracker", state: "on" });
    assert.deepEqual([(await one(env, "referral-tracker")).waiting, (await one(env, "referral-tracker")).actual], [true, "off"]);
    await op(env, { op: "applied", id: "referral-tracker", state: "on" });
    assert.equal((await one(env, "referral-tracker")).waiting, false);
    // He taps Off, On, then Off while an agent is still turning it on: the late report must show as waiting, never as off.
    await op(env, { op: "applied", id: "referral-tracker", state: "off" });
    await hub(env, { id: "referral-tracker", state: "off" });
    assert.equal((await op(env, { op: "applied", id: "referral-tracker", state: "on" })).want, "off");
    assert.deepEqual([(await one(env, "referral-tracker")).waiting, (await one(env, "referral-tracker")).actual], [true, "on"]);
    await op(env, { op: "applied", id: "referral-tracker", state: "off" });
    await op(env, { op: "close", id: "referral-tracker" });
    await put(env, item({ id: "referral-tracker", name: "Referral tracker", kind: "agent", state: "on" }));
    assert.deepEqual([(await one(env, "referral-tracker")).waiting, (await one(env, "referral-tracker")).actual], [true, "on"], "set up again running while he wants it off");
    await assert.rejects(op(env, { op: "start", id: "referral-tracker" }), /no open system/);
  });
  it("keeps the switch to his own sign-in, and shows him when an agent used it on his words", async () => {
    const env = makeEnv();
    await put(env, item());
    assert.equal((await hub(env, { id: "policy-tracker", state: "off" }, { "x-hub-action": "" })).status, 403);
    assert.equal((await hub(env, { id: "policy-tracker", state: "off" }, { "cf-access-jwt-assertion": "x" })).status, 401);
    assert.equal((await hub(env, undefined, { "cf-access-jwt-assertion": "x" })).status, 401);
    assert.equal((await hub(env, { id: "policy-tracker", state: "maybe" })).status, 400);
    assert.equal((await hub(env, { id: "not-there", state: "off" })).status, 409);
    assert.equal((await one(env)).want, "on");
    await assert.rejects(op(env, { op: "switch", id: "policy-tracker", state: "off" }), /because is needed/);
    await op(env, { op: "switch", id: "policy-tracker", state: "off", because: "Josh asked in chat" });
    const l = (await listSystems(env)) as any;
    assert.deepEqual([l.systems[0].want, l.changes[0].why], ["off", "Josh asked in chat"]);
  });
  it("never gives a safety part, key or backup a switch, and saves nothing when one item is refused", async () => {
    const env = makeEnv();
    for (const name of ["Emergency stop", "Patient filter", "Safety guard check", "Nightly backup", "Password check"]) await assert.rejects(put(env, item({ id: "fine-one" }), item({ name })), /can't have an ordinary switch/, name);
    await assert.rejects(put(env, item({ what: "Patient: Jane Citizen UMRN Z1234567" })), /not|nothing was saved/);
    await assert.rejects(put(env, item({ link: "http://example.test" })), /plain https/);
    await assert.rejects(put(env, item(), item()), /same id/);
    assert.equal(((await listSystems(env)) as any).systems.length, 0);
  });
  it("only takes items meant for it", () => {
    assert.deepEqual([isSystemsItem({ source: "systems" }), isSystemsItem({ source: "systems", target: "paperclip" }), isSystemsItem({ source: "mcp" })], [true, false, false]);
  });
});
