import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import worker from "../src/index.ts";
import { EdgeHubState } from "../src/state.ts";
import type { Env, InboxItem } from "../src/types.ts";

// The iPhone shortcut's voice-only key. All names, keys and text are made up.
const SHARED = "fixture-main-hub-key-0000000000000001";
const VOICE = "fixture-voice-only-key-000000000001";
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

function memKV(): KVNamespace {
  const m = new Map<string, string>();
  return {
    async get(k: string) { return m.get(k) ?? null; }, async put(k: string, v: string) { m.set(k, v); }, async delete(k: string) { m.delete(k); },
    async list() { return { keys: [...m.keys()].map((name) => ({ name })), list_complete: true, cursor: "" }; },
  } as unknown as KVNamespace;
}
function memD1(): D1Database {
  const db = new DatabaseSync(":memory:");
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...a: any[]) => stmt(sql, a),
    run: async () => { if (!args.length && /;\s*\S/.test(sql)) { db.exec(sql); return { success: true, meta: { changes: 0 } }; } const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: Number(r.changes) } }; },
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ success: true, results: db.prepare(sql).all(...args), meta: {} }),
  });
  return { prepare: (sql: string) => stmt(sql), batch: async (list: any[]) => Promise.all(list.map((s) => s.run())), exec: async (sql: string) => { db.exec(sql); } } as unknown as D1Database;
}

function setup(extra: Record<string, unknown> = {}) {
  const db = new DatabaseSync(":memory:");
  const store = new Map<string, unknown>();
  let state!: EdgeHubState;
  const env = {
    HUB_STATE: { idFromName: () => "primary", get: () => state },
    OAUTH_KV: memKV(), OPS_DB: memD1(), INTAKE_QUEUE: { async send() {} },
    EDGE_HUB_TOKEN: SHARED, MAIL_MCP_TOKEN: "fixture", MAIL_MCP_URL: "https://mail-mcp.example.test",
    TELEGRAM_BOT_TOKEN: "fixture", TELEGRAM_CHAT_ID: "fixture",
    HUB_VOICE_KEYS: JSON.stringify({ phone: sha(VOICE) }),
    ...extra,
  } as unknown as Env;
  state = new EdgeHubState({
    blockConcurrencyWhile: (fn: () => Promise<void>) => fn(),
    storage: {
      async get(k: string) { return store.get(k); }, async put(k: string, v: unknown) { store.set(k, v); },
      sql: { exec(q: string, ...a: any[]) { if (!a.length && /CREATE TABLE/.test(q)) return void db.exec(q); const rows = db.prepare(q).all(...a); return { toArray: () => rows, one: () => rows[0] }; } },
      transactionSync: (fn: () => unknown) => fn(),
    },
  } as unknown as DurableObjectState, env);
  const rows = () => db.prepare("SELECT * FROM inbox_items ORDER BY rowid").all() as unknown as InboxItem[];
  return { env, state, rows };
}
async function post(env: Env, path: string, key: string, body: unknown, headers: Record<string, string> = {}, method = "POST") {
  const res = await worker.fetch(new Request(`https://edge.joshsimpson.me${path}`, {
    method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  }), env, ctx);
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}

describe("voice-only key", () => {
  const AI = { run: async (model: string) => (model.includes("whisper") ? { text: "Buy a new kettle" } : { response: "" }) };
  const note = { text: "Buy a new kettle" };
  const recording = { audio_base64: "AAAA" };
  it("saves a voice note and opens nothing else", async () => {
    const { env, rows } = setup({ AI });
    assert.equal((await post(env, "/api/voice-note", VOICE, note)).status, 202);
    assert.equal(rows().length, 1);
    for (const [path, method] of [["/api/voice-note", "GET"], ["/mcp", "POST"], ["/api/status", "GET"], ["/api/inbox", "GET"], ["/api/inbox/enqueue", "POST"], ["/api/approvals", "GET"],
      ["/api/backups", "GET"], ["/api/share", "POST"], ["/api/estop", "GET"], ["/api/estop", "POST"], ["/api/checkin", "POST"], ["/api/agent/ask", "GET"], ["/hub-api/summary", "GET"], ["/dashboard-api/estop", "GET"]]) {
      assert.equal((await post(env, path, VOICE, note, {}, method)).status, 401, `${method} ${path}`);
    }
  });
  it("refuses a wrong key, no setting, and a key listed twice; the main key still works", async () => {
    const off = (HUB_VOICE_KEYS: string | undefined) => setup({ AI, HUB_VOICE_KEYS }).env;
    assert.equal((await post(setup({ AI }).env, "/api/voice-note", "wrong", note)).status, 401);
    assert.equal((await post(off(undefined), "/api/voice-note", VOICE, note)).status, 401);
    assert.equal((await post(off("not json"), "/api/voice-note", VOICE, note)).status, 401);
    assert.equal((await post(off(JSON.stringify({ a: sha(VOICE), b: sha(VOICE) })), "/api/voice-note", VOICE, note)).status, 401);
    assert.equal((await post(off(undefined), "/api/voice-note", SHARED, recording)).status, 202);
  });
  it("can't create an agent task or an urgent item, whatever the request says", async () => {
    let queued = 0;
    const { env, rows } = setup({ AI, INTAKE_QUEUE: { async send() { queued++; } } });
    const r = await post(env, "/api/voice-note?target=paperclip&priority=critical&deliverAsync=true", VOICE, { ...note, target: "paperclip", priority: "critical", deliverAsync: true });
    assert.equal(r.status, 202);
    assert.equal(queued, 0);
    assert.deepEqual([rows()[0].target, rows()[0].priority], ["inbox", "normal"]);
  });
  it("takes text only from the phone: no recording is accepted and no AI model is called", async () => {
    let calls = 0;
    const { env, rows } = setup({ AI: { run: async (m: string) => { calls++; return AI.run(m); } } });
    const sent = await post(env, "/api/voice-note", VOICE, note);
    assert.equal(sent.status, 202);
    assert.equal(sent.body.structured.title, "Buy a new kettle");
    assert.equal((await post(env, "/api/voice-note", VOICE, recording)).body.error, "text_only");
    assert.equal((await post(env, "/api/voice-note", VOICE, recording, { "content-type": "audio/m4a" })).body.error, "text_only");
    for (const bad of [{ text: " " }, { text: 7 }, { ...note, ...recording }]) assert.equal((await post(env, "/api/voice-note", VOICE, bad)).status, 400);
    assert.equal((await post(env, "/api/voice-note", VOICE, { text: "a".repeat(3501) })).status, 413);
    const hidden = await post(env, "/api/voice-note", VOICE, { text: "Patient Jane Citizen UMRN A1234567" });
    assert.equal(hidden.status, 202);
    assert.doesNotMatch(JSON.stringify([hidden.body, rows()]), /A1234567/);
    assert.match(JSON.stringify(rows()), /\[patient number hidden\]/);
    assert.equal(calls, 0);
    assert.equal(rows().length, 2);
  });
  it("saves a typed note when no AI is connected", async () => {
    assert.equal((await post(setup().env, "/api/voice-note", VOICE, note)).status, 202);
  });
  it("stops at 20 notes an hour", async () => {
    const { env, rows } = setup({ AI });
    for (let i = 0; i < 20; i++) assert.equal((await post(env, "/api/voice-note", VOICE, note)).status, 202);
    assert.equal((await post(env, "/api/voice-note", VOICE, note)).status, 429);
    assert.equal(rows().length, 20);
  });
  it("saves nothing while the stop state can't be read", async () => {
    const { env, rows } = setup({ AI });
    (env as any).OAUTH_KV = { get: async () => { throw new Error("down"); }, put: async () => {}, list: async () => ({ keys: [] }) };
    assert.notEqual((await post(env, "/api/voice-note", VOICE, note)).status, 202);
    assert.equal(rows().length, 0);
  });
});
