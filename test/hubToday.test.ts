import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import worker from "../src/index.ts";
import { hubHostRouteAllowed } from "../src/hub.ts";
import { changeHubSetting } from "../src/hubSettings.ts";
import { answerAsk, captureLine, flushDecisionRound, HUB_TODAY_PATH, isTodayItem, listToday, needsTypedWords, roundSlot, todayAgentOp } from "../src/hubToday.ts";
import type { Env } from "../src/types.ts";

const at = (t: string, day = "2027-01-02") => Date.parse(`${day}T${t}:00+08:00`);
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
const memoryKv = () => { const m = new Map<string, string>(); return { async get(k: string, type?: unknown) { const v = m.get(k) ?? null; return v && type === "json" ? JSON.parse(v) : v; }, async put(k: string, v: string) { m.set(k, v); }, async delete(k: string) { m.delete(k); } }; };
const makeEnv = (extra: object = {}) => ({
  OPS_DB: memoryD1(), OAUTH_KV: memoryKv(), HUB_STATE: { idFromName: () => "p", get: () => ({ recentStop: async () => null }) },
  TELEGRAM_BOT_TOKEN: "synthetic", TELEGRAM_CHAT_ID: "1", TELEGRAM_APPROVAL_BOT_TOKEN: "synthetic", TELEGRAM_APPROVAL_CHAT_ID: "1",
  PAPERCLIP_API_KEY: "synthetic", PAPERCLIP_COMPANY_ID: "c1", PAPERCLIP_PUBLIC_URL: "https://paperclip.example.test", ...extra,
}) as unknown as Env;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
function spy(reply: (url: string) => Response = () => Response.json({ ok: true, result: { message_id: 1 } })) {
  const calls: Array<{ url: string; body: string }> = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => { calls.push({ url: String(url instanceof Request ? url.url : url), body: String(init?.body ?? "") }); return reply(calls.at(-1)!.url); }) as typeof fetch;
  return calls;
}
const ask = (env: Env, over: object = {}, nowMs = at("06:00")) =>
  todayAgentOp(env, JSON.stringify({ op: "ask", id: "test-item", title: "Move the newsletter day?", why: "It clashes with a shift.", yes_means: "It moves to Friday.", agent: "Claude", typed: false, ...over }), nowMs) as Promise<any>;
const op = (env: Env, o: string, id: string, nowMs = at("09:00"), more: object = {}) => todayAgentOp(env, JSON.stringify({ op: o, id, ...more }), nowMs) as Promise<any>;
const today = (env: Env, nowMs = at("08:00")) => listToday(env, nowMs) as Promise<any>;

describe("today: questions", () => {
  it("goes from asked to answered to taken to closed, and a taken answer is final", async () => {
    const env = makeEnv();
    await ask(env);
    const [item] = (await today(env)).asks;
    assert.equal((await op(env, "take", "test-item")).reason, "no_answer_yet");
    await answerAsk(env, { id: item.id, version: item.version, answer: "yes" }, at("08:00"));
    assert.deepEqual([(await today(env)).asks.length, (await today(env)).answered[0].answer], [0, "yes"]);
    const took = await op(env, "take", "test-item");
    assert.deepEqual([took.ok, took.answer, took.yes_means, took.version], [true, "yes", "It moves to Friday.", item.version]);
    assert.equal((await op(env, "take", "test-item")).reason, "already_taken");
    await assert.rejects(answerAsk(env, { id: item.id, version: item.version, answer: "no" }, at("09:01")), /already_picked_up/);
    assert.equal((await op(env, "close", "test-item")).ok, true);
    assert.equal((await today(env)).answered.length, 0);
    const again = await ask(env);
    assert.deepEqual([again.state, again.answer], ["closed", null]);
  });

  it("new wording clears the answer and refuses one given to the old wording", async () => {
    const env = makeEnv();
    await ask(env);
    const [old] = (await today(env)).asks;
    await answerAsk(env, { id: old.id, version: old.version, answer: "yes" }, at("08:00"));
    assert.equal((await ask(env)).state, "answered");
    await ask(env, { yes_means: "It moves to Monday." });
    const [now] = (await today(env)).asks;
    assert.equal(now.answer, null);
    await assert.rejects(answerAsk(env, { id: old.id, version: old.version, answer: "yes" }, at("08:01")), /changed/);
  });

  it("never takes a Yes where his typed words are needed, by flag or by wording", async () => {
    const env = makeEnv();
    await ask(env, { typed: true });
    await ask(env, { id: "worded-item", title: "Install the new mail guard?" });
    for (const item of (await today(env)).asks) {
      assert.equal(item.typed, true);
      await assert.rejects(answerAsk(env, { id: item.id, version: item.version, answer: "yes" }), /needs_typed_words/);
      await answerAsk(env, { id: item.id, version: item.version, answer: "no" }, at("08:00"));
    }
    for (const t of ["Approve the clinical pages going live?", "Sign off the lithium page", "Change the patient filter", "Test the emergency stop", "Permanently delete 17 tables", "Delete the old logs for good", "Wipe the disk", "Put the library live", "Approve the clinical answer changes?", "Publish the clinical guideline update", "Delete the old backups? This can't be undone", "Irreversibly delete 300 files", "Turn off the patient detail check", "Loosen the PHI redaction rules", "Release the stop", "Lift the emergency-stop", "sign it off", "Empty the trash folder", "Drop the old tables", "Turn off the kill switch"]) assert.ok(needsTypedWords(t), t);
    for (const t of ["Move the newsletter day?", "Renew Copilot on 12 January?", "Cancel the unused plan?", "Archive old failure emails after 14 days?"]) assert.ok(!needsTypedWords(t), t);
  });

  it("refuses a question that is too long or doesn't say whether typed words are needed, and never cuts one", async () => {
    const env = makeEnv();
    await assert.rejects(ask(env, { why: `${"Ordinary words. ".repeat(33)}This needs permanent deletion.` }), /too long/);
    await assert.rejects(ask(env, { typed: undefined }), /say typed true or false/);
    await assert.rejects(ask(env, { link: "https://claude.ai/?q=ghp%5Fabcdefghijklmnopqrstuvwxyz1234" }), /invalid_link/);
    assert.equal((await today(env)).asks.length, 0);
  });

  it("Later brings it back at tomorrow's first set time", async () => {
    const env = makeEnv();
    await ask(env);
    const [item] = (await today(env)).asks;
    await answerAsk(env, { id: item.id, version: item.version, answer: "later" }, at("17:35"));
    assert.equal((await today(env, at("07:29", "2027-01-03"))).asks.length, 0);
    assert.equal((await today(env, at("07:30", "2027-01-03"))).asks.length, 1);
    assert.equal((await op(env, "take", "test-item")).ok, false);
  });

  it("hides keys, refuses odd links, and agents have no way to answer", async () => {
    const env = makeEnv();
    await ask(env, { why: "The key is ghp_abcdefghijklmnopqrstuvwxyz1234." });
    assert.doesNotMatch(JSON.stringify(await today(env)), /abcdefghijkl/);
    for (const link of ["http://claude.ai/x", "https://claude.ai.evil.test/", "https://a@claude.ai/", "javascript:alert(1)"]) await assert.rejects(ask(env, { id: "link-item", link }), /invalid_link/);
    for (const o of ["answer", "undo", "capture"]) await assert.rejects(op(env, o, "test-item"), /op must be/);
    assert.ok(isTodayItem({ source: "today" }) && !isTodayItem({ source: "today", target: "paperclip" }) && !isTodayItem({ source: "mcp" }));
  });
});

describe("today: set times", () => {
  it("sends one message at each time, only when something waits, with no question text", async () => {
    const env = makeEnv(), calls = spy();
    assert.deepEqual(await flushDecisionRound(env, at("07:30")), { due: true, sent: false });
    await ask(env);
    assert.equal((await flushDecisionRound(env, at("07:25"))).due, false);
    assert.equal((await flushDecisionRound(env, at("07:35"))).sent, true);
    assert.equal((await flushDecisionRound(env, at("07:40"))).sent, false);
    assert.equal((await flushDecisionRound(env, at("12:00"))).due, false);
    assert.equal((await flushDecisionRound(env, at("17:30"))).sent, true);
    assert.equal(calls.length, 2);
    assert.match(calls[0].body, /1 question is waiting/);
    assert.doesNotMatch(calls[0].body, /newsletter/);
  });

  it("tries again after a failed send, and follows his changed time", async () => {
    const env = makeEnv();
    await ask(env);
    spy(() => new Response("no", { status: 500 }));
    assert.equal((await flushDecisionRound(env, at("07:30"))).sent, false);
    spy();
    assert.equal((await flushDecisionRound(env, at("07:35"))).sent, true);
    await changeHubSetting(env, { key: "decision_2", value: "19:00" });
    assert.equal((await flushDecisionRound(env, at("17:30"))).due, false);
    assert.equal((await flushDecisionRound(env, at("19:00"))).sent, true);
    assert.equal(roundSlot(at("08:30"), ["07:30"]), null);
  });

  it("doesn't repeat a message that may have arrived", async () => {
    const env = makeEnv();
    await ask(env);
    let n = 0;
    globalThis.fetch = (async () => { n++; throw new Error("timed out"); }) as typeof fetch;
    await flushDecisionRound(env, at("07:30"));
    await flushDecisionRound(env, at("07:35"));
    assert.equal(n, 1);
  });

  it("an urgent question is sent at once, once, with a daily limit", async () => {
    const env = makeEnv(), calls = spy();
    assert.equal((await ask(env, { urgent: true })).told_now, true);
    assert.equal((await ask(env, { urgent: true, why: "New reason." })).told_now, false);
    for (let i = 0; i < 6; i++) await ask(env, { id: `urgent-${i}`, urgent: true });
    assert.equal(calls.length, 5);
  });

  it("sends nothing while the stop is on or can't be read", async () => {
    const env = makeEnv({ HUB_STATE: { idFromName: () => "p", get: () => ({ recentStop: async () => { throw new Error("down"); } }) }, OAUTH_KV: { async get() { throw new Error("down"); } } }), calls = spy();
    await ask(env, { urgent: true });
    await flushDecisionRound(env, at("07:30"));
    assert.equal(calls.length, 0);
  });
});

describe("today: capture", () => {
  const line = { id: "line-0001", text: "call the accountant tomorrow 10am", kind: "todo" };
  it("keeps the line when it can't be filed, and files it once when it can", async () => {
    const env = makeEnv();
    assert.equal((await captureLine(env, line)).status, "new");
    assert.equal((await op(env, "list", "x-x")).captures.length, 1);
    await op(env, "filed", "line-0001", at("09:00"), { ref: "todoist 1" });
    assert.equal((await today(env)).captures[0].status, "filed");
    const sent: string[] = [];
    const ready = makeEnv({ GATEWAY_READS: { addTodo: async ({ text }: { text: string }) => { sent.push(text); return { ok: true, ref: "t1" }; } } });
    await captureLine(ready, line);
    assert.equal((await captureLine(ready, line)).status, "filed");
    assert.deepEqual(sent, [line.text]);
  });

  it("a line the Hub wrote is filed word for word", async () => {
    const sent: unknown[] = [];
    await captureLine(makeEnv({ GATEWAY_READS: { addTodo: async (q: unknown) => { sent.push(q); return { ok: true }; } } }), { ...line, plain: true });
    assert.deepEqual(sent, [{ text: line.text, plain: true }]);
  });

  it("a patient number is hidden before anything is stored or sent", async () => {
    const env = makeEnv(), calls = spy(), text = "Patient: Jane Example DOB 01/02/1980 UMRN Z1234567";
    const captured = await captureLine(env, { id: "line-pt", text, kind: "agent" });
    await ask(env, { why: text, urgent: true });
    const list = await today(env);
    assert.deepEqual([list.asks.length, list.captures.length], [1, 1]);
    assert.ok(calls.length > 0);
    const out = JSON.stringify([captured, list, calls]);
    assert.doesNotMatch(out, /Z1234567/);
    assert.match(out, /\[patient number hidden\]/);
  });

  it("an unclear result is marked for checking, never filed blindly again", async () => {
    const env = makeEnv({ GATEWAY_READS: { addTodo: async () => { throw new Error("lost"); } } });
    assert.equal((await captureLine(env, line)).status, "check");
    assert.equal((await captureLine(makeEnv({ GATEWAY_READS: { addTodo: async () => ({ ok: false, sent: false }) } }), line)).status, "new");
  });

  it("an agent job becomes one task; a kept line goes nowhere; keys are hidden first", async () => {
    const env = makeEnv(), calls = spy(() => Response.json({ id: "i", identifier: "JOSA-1" }, { status: 201 }));
    assert.equal((await captureLine(env, { id: "line-keep", text: "gate code idea", kind: "keep" })).status, "kept");
    assert.equal(calls.length, 0);
    const got = await captureLine(env, { id: "line-agent", text: "tidy up, token ghp_abcdefghijklmnopqrstuvwxyz1234", kind: "agent" });
    assert.deepEqual([got.status, got.ref, calls.length], ["filed", "JOSA-1", 1]);
    assert.doesNotMatch(calls[0].body + got.text, /abcdefghijkl/);
    assert.match(calls[0].body, /today-capture-line-agent/);
  });
});

describe("today: the page's route", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const signIn = (aud = "owner-aud") => {
    const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url"), now = Math.floor(Date.now() / 1000);
    const data = `${enc({ alg: "RS256", kid: "k1", typ: "JWT" })}.${enc({ aud: [aud], iss: "https://today-fixture.cloudflareaccess.com", email: "owner@example.test", sub: "owner", type: "app", iat: now - 5, nbf: now - 5, exp: now + 600 })}`;
    return { "cf-access-jwt-assertion": `${data}.${sign("sha256", Buffer.from(data), privateKey).toString("base64url")}` };
  };
  const H = { "content-type": "application/json", "x-hub-action": "1" };
  it("only Josh's own sign-in can read, answer or capture", async () => {
    const env = makeEnv({ EDGE_HUB_TOKEN: "fixture-token", ACCESS_TEAM_DOMAIN: "today-fixture.cloudflareaccess.com", HUB_ACCESS_AUD: "owner-aud", ACCESS_AUD: "dash-aud" });
    spy(() => Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }] }));
    const go = (init: RequestInit = {}) => worker.fetch(new Request(`https://hub.joshsimpson.me${HUB_TODAY_PATH}`, init), env, {} as ExecutionContext);
    await ask(env);
    const { version } = (await today(env)).asks[0];
    const body = JSON.stringify({ op: "answer", id: "test-item", version, answer: "yes" });
    for (const headers of [{}, { authorization: "Bearer fixture-token" }, signIn("dash-aud")]) {
      assert.equal((await go({ headers })).status, 401);
      assert.equal((await go({ method: "POST", body, headers: { ...H, ...headers } })).status, 401);
    }
    assert.equal((await go({ method: "POST", body, headers: { "content-type": "application/json", ...signIn() } })).status, 403);
    assert.equal((await go({ method: "POST", body, headers: { ...H, origin: "https://evil.example", ...signIn() } })).status, 403);
    assert.equal((await today(env)).asks.length, 1);
    const post = async (o: object) => { const r = await go({ method: "POST", body: JSON.stringify(o), headers: { ...H, ...signIn() } }); return [r.status, await r.json()] as [number, any]; };
    assert.equal((await post(JSON.parse(body)))[1].answered[0].answer, "yes");
    assert.equal((await post({ op: "undo", id: "test-item", version }))[1].asks.length, 1);
    assert.equal((await post({ op: "capture", id: "line-0002", text: "milk", kind: "keep" }))[1].captures.length, 1);
    assert.equal((await post({ op: "drop", id: "line-0002" }))[1].captures.length, 0);
    assert.equal((await post({ op: "nonsense" }))[0], 400);
    // His own to-dos: one exact change each, with a clear "no" kept apart from "not sure".
    const tick = { op: "todo", do: "done", id: "a1", due: "2027-01-02", due_at: null };
    assert.deepEqual(await post(tick), [409, { error: "todo_sign_in_needed" }]);
    const asked: unknown[] = []; let reply: any = { ok: true };
    (env as any).GATEWAY_READS = { changeTodo: async (q: unknown) => { asked.push(q); if (reply instanceof Error) throw reply; return reply; } };
    assert.equal((await post(tick))[0], 200);
    assert.equal((await post({ op: "todo", do: "reopen", id: "a1" }))[0], 200);
    assert.equal((await post({ op: "todo", do: "move", id: "a1", due: null, due_at: null, date: "2027-01-05", time: "18:00" }))[0], 200);
    assert.deepEqual(asked, [{ op: "done", id: "a1", due: "2027-01-02", due_at: null }, { op: "reopen", id: "a1" }, { op: "move", id: "a1", due: null, due_at: null, date: "2027-01-05", time: "18:00" }]);
    for (const bad of [{ ...tick, do: "delete" }, { ...tick, id: "../a" }, { ...tick, due: undefined }, { ...tick, due_at: undefined }, { ...tick, due_at: "later" }, { ...tick, do: "move", date: "soon" }]) assert.equal((await post(bad))[0], 400);
    assert.equal(asked.length, 3);
    for (const [r, status, error] of [[{ ok: false, sent: false, why: "changed" }, 409, "todo_changed"], [{ ok: false, sent: false, why: "subtasks" }, 409, "todo_subtasks"], [{ ok: false, sent: false, why: "odd" }, 409, "todo_unavailable"], [{ ok: false, sent: true }, 502, "todo_unsure"], [null, 502, "todo_unsure"], [new Error("lost"), 502, "todo_unsure"]] as const) {
      reply = r;
      assert.deepEqual(await post(tick), [status, { error }]);
    }
    const calls = asked.length;
    assert.equal((await go({ method: "POST", body: JSON.stringify(tick), headers: { ...H, authorization: "Bearer fixture-token" } })).status, 401);
    assert.equal(asked.length, calls);
    // An emergency stop, or one that can't be checked, holds the change before it reaches Todoist.
    (env as any).HUB_STATE = { idFromName: () => "p", get: () => ({ recentStop: async () => { throw new Error("unreadable"); } }) };
    assert.deepEqual(await post(tick), [409, { error: "stopped" }]);
    assert.equal(asked.length, calls);
    for (const [m, ok] of [["GET", true], ["POST", true], ["PUT", false], ["DELETE", false]] as const) assert.equal(hubHostRouteAllowed(m, HUB_TODAY_PATH), ok);
    const edge = await worker.fetch(new Request(`https://edge.joshsimpson.me${HUB_TODAY_PATH}`, { headers: signIn() }), env, {} as ExecutionContext);
    assert.notEqual(edge.status, 200);
  });
});
