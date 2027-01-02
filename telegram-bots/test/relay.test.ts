import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, test } from "node:test";
import worker, { Relay } from "../src/index.ts";
import {
  allowedCallback,
  allowedRedirect,
  balanceFences,
  cleanButtons,
  hmac,
  makeReplyToken,
  markdownToTelegramHtml,
  readReplyToken,
  splitText,
} from "../src/core.ts";

const SECRET = "s".repeat(48);
const OWNER = "111222333";
const SUB_SECRET = "whsec_" + Buffer.alloc(32, 7).toString("base64");
type Call = { url: string; init: any; body: any };
let calls: Call[];
let handlers: Record<string, (c: Call) => Response>;
let stop: () => Response;
let env: any;
let boxes: Map<string, any>;
let update = 1;

function makeBox(name: string) {
  const db = new DatabaseSync(":memory:");
  const ctx: any = {
    alarm: null,
    storage: {
      sql: {
        exec(q: string, ...a: any[]) {
          if (q.trim().includes(";\n")) return db.exec(q), { toArray: () => [] };
          const rows = db.prepare(q).all(...a);
          return { toArray: () => rows };
        },
      },
      getAlarm: async () => ctx.alarm,
      setAlarm: async (t: number) => void (ctx.alarm = t),
    },
  };
  const box: any = new (Relay as any)(ctx, env);
  box.db = db;
  box.testCtx = ctx;
  return box;
}

beforeEach(() => {
  calls = [];
  stop = () => Response.json({ stopped: false, corrupt: false });
  boxes = new Map();
  handlers = {};
  env = {
    OWNER_ID: OWNER, PUBLIC_ORIGIN: "https://bots.example.test", RELAY_SECRET: SECRET,
    GROK_BOT_TOKEN: "1:g", DOT_BOT_TOKEN: "2:d", CLAUDE_BOT_TOKEN: "3:c",
    GROK_WAKE_URL: "https://hooks.grok.com/r/1", GROK_WAKE_KEY: "gk",
    CLAUDE_FIRE_URL: "https://api.anthropic.com/v1/claude_code/routines/trig_1/fire", CLAUDE_FIRE_TOKEN: "ck",
    STOP_URL: "https://hub.example.test/api/estop/state",
    RELAY: { idFromName: (n: string) => n, get: (n: string) => boxes.get(n) ?? (boxes.set(n, makeBox(n)), boxes.get(n)) },
  };
  globalThis.fetch = (async (input: any, init: any) => {
    if (String(input).includes("/estop/state")) return stop();
    const c = { url: String(input), init, body: JSON.parse(init.body) };
    calls.push(c);
    for (const [part, h] of Object.entries(handlers)) if (c.url.includes(part)) return h(c);
    if (c.url.includes("getWebhookInfo")) return Response.json({ ok: true, result: { url: "" } });
    return Response.json({ ok: true, result: {} });
  }) as any;
});

const to = (part: string) => calls.filter((c) => c.url.includes(part));
const says = () => to("sendMessage").map((c) => c.body.text);
const call = (path: string, init: any = {}) => worker.fetch(new Request("https://bots.example.test" + path, init), env);
async function send(bot: string, text: string | undefined, over: any = {}, secret?: string) {
  const { id, ...msg } = over;
  return call("/tg/" + bot, {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": secret ?? (await hmac(SECRET, "webhook:" + bot)) },
    body: JSON.stringify({ update_id: id ?? update++, message: { message_id: 50, text, from: { id: Number(OWNER) }, chat: { id: Number(OWNER), type: "private" }, ...msg } }),
  });
}
const reply = (token: string, body: any) => call("/reply", { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(body) });

test("a wrong or another bot's webhook secret is refused", async () => {
  assert.equal((await send("grok", "hi", {}, "x")).status, 401);
  assert.equal((await send("grok", "hi", {}, await hmac(SECRET, "webhook:dot"))).status, 401);
  assert.equal(calls.length, 0);
});

test("strangers, groups and bots get silence", async () => {
  await send("grok", "hi", { from: { id: 999 } });
  await send("grok", "hi", { chat: { id: -5, type: "group" } });
  await send("grok", "hi", { from: { id: Number(OWNER), is_bot: true } });
  assert.equal(calls.length, 0);
});

test("Grok is woken with the message and can answer once", async () => {
  await send("grok", "What is on today?");
  const wake = to("hooks.grok.com")[0];
  assert.equal(wake.init.headers.authorization, "Bearer gk");
  assert.equal(wake.body.message, "What is on today?");
  assert.equal(to("setMessageReaction").length, 1);
  assert.equal(to("sendChatAction")[0].body.action, "typing");
  assert.equal((await reply(wake.body.reply_token, { text: "Two meetings." })).status, 200);
  assert.deepEqual(to("setMessageReaction").map((c) => c.body.reaction[0].emoji), ["👀", "👍"]);
  assert.equal((await (await reply(wake.body.reply_token, { text: "Two meetings." })).json() as any).note, "Already sent.");
  assert.equal((await reply(wake.body.reply_token, { text: "Another" })).status, 409);
  assert.deepEqual(says(), ["Two meetings."]);
  assert.equal(to("sendMessage")[0].body.chat_id, OWNER);
  await send("grok", "And tomorrow?");
  assert.deepEqual(to("hooks.grok.com")[1].body.earlier_messages, [{ from: "Josh", text: "What is on today?" }, { from: "you", text: "Two meetings." }]);
});

test("Claude routine gets the documented call", async () => {
  await send("claude", "Hello");
  const c = to("api.anthropic.com")[0];
  assert.equal(c.init.headers["anthropic-version"], "2026-10-21");
  assert.equal(JSON.parse(c.body.text).message, "Hello");
});

test("a repeated Telegram update wakes only once", async () => {
  await send("grok", "one", { id: 9001 });
  await send("grok", "one", { id: 9001 });
  assert.equal(to("hooks.grok.com").length, 1);
});

test("a key is never sent to an unexpected site", async () => {
  env.GROK_WAKE_URL = "https://grok.com.evil.test/x";
  await send("grok", "hi");
  assert.equal(to("evil").length, 0);
  assert.match(says()[0], /address looks wrong/);
});

test("refusals are explained in plain words", async () => {
  handlers["hooks.grok.com"] = () => new Response("", { status: 402 });
  await send("grok", "hi");
  assert.match(says()[0], /out of credit/);
});

test("emergency stop blocks both directions, and an unreadable stop counts as on", async () => {
  await send("grok", "hi");
  const t = to("hooks.grok.com")[0].body.reply_token;
  stop = () => Response.json({ stopped: true, corrupt: false });
  assert.equal((await reply(t, { text: "late" })).status, 409);
  await send("grok", "again");
  assert.equal(to("hooks.grok.com").length, 1);
  assert.match(says().at(-1)!, /emergency stop is on/);
  for (const bad of [() => { throw new Error("down"); }, () => new Response("<html>"), () => Response.json({}), () => Response.json({ stopped: false, corrupt: true })]) {
    stop = bad as any;
    await send("grok", "again");
  }
  await send("grok", "again");
  assert.equal(to("hooks.grok.com").length, 1);
});

test("a record number is hidden in both directions", async () => {
  const risky = "Patient Jane Citizen UMRN A1234567 needs review";
  await send("grok", risky);
  assert.equal(to("hooks.grok.com").length, 1);
  assert.match(to("hooks.grok.com")[0].body.message, /Patient Jane Citizen UMRN \[patient number hidden\]/);
  await send("grok", "hi");
  assert.equal((await reply(to("hooks.grok.com")[1].body.reply_token, { text: risky })).status, 200);
  assert.match(says().at(-1)!, /\[patient number hidden\]/);
  const box = boxes.get("grok");
  const tables = (box.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]).map((t) => box.db.prepare(`SELECT * FROM "${t.name}"`).all());
  assert.doesNotMatch(JSON.stringify([calls, tables]), /A1234567/);
});

test("reply tokens can't be altered, reused elsewhere or used late", async () => {
  const t = await makeReplyToken(SECRET, "grok", 5, Date.now() + 1000);
  assert.deepEqual(await readReplyToken(SECRET, t), { bot: "grok", messageId: 5 });
  assert.equal(await readReplyToken(SECRET, t.replace("grok", "dot")), null);
  assert.equal(await readReplyToken(SECRET, t, Date.now() + 2000), null);
  assert.equal(await readReplyToken("z".repeat(48), t), null);
});

test("overlapping answers post only once", async () => {
  await send("grok", "hi");
  const t = to("hooks.grok.com")[0].body.reply_token;
  const same = await Promise.all([reply(t, { text: "A" }), reply(t, { text: "A" }), reply(t, { text: "B" })]);
  assert.equal(says().length, 1);
  assert.equal(same.filter((r) => r.status === 409).length, 1);
});

test("a failed Telegram send can be retried", async () => {
  await send("grok", "hi");
  const t = to("hooks.grok.com")[0].body.reply_token;
  handlers.sendMessage = () => Response.json({ ok: false });
  assert.equal((await reply(t, { text: "A" })).status, 409);
  delete handlers.sendMessage;
  assert.equal((await reply(t, { text: "A" })).status, 200);
});

test("no answer after ten minutes is reported once, and a late answer still posts", async () => {
  await send("grok", "hi");
  const box = boxes.get("grok");
  assert.ok(box.testCtx.alarm);
  box.db.exec("UPDATE messages SET created=created-700000");
  await box.alarm();
  await box.alarm();
  assert.equal(says().filter((s) => /hasn't answered/.test(s)).length, 1);
  assert.equal((await reply(to("hooks.grok.com")[0].body.reply_token, { text: "Sorry" })).status, 200);
});

const age = (box: any, ms: number) => box.db.exec(`UPDATE messages SET created=created-${ms}`);
const notices = () => to("sendMessage").filter((c) => /^Nothing back|hasn't answered/.test(c.body.text));

test("Claude silent for four minutes is reported once, with Try again that works once and is watched again", async () => {
  await send("claude", "hi");
  const box = boxes.get("claude");
  assert.ok(box.testCtx.alarm <= Date.now() + 240_000);
  age(box, 250_000);
  await box.alarm();
  age(box, 700_000);
  await box.alarm();
  assert.equal(notices().length, 1);
  assert.match(notices()[0].body.text, /may have reached its usage limit/);
  const retry = notices()[0].body.reply_markup.inline_keyboard[0][0].callback_data;
  await send("claude", "/waiting");
  assert.match(says().at(-1)!, /1 message is still waiting for Claude/);
  box.testCtx.alarm = null;
  await tap("claude", retry);
  await tap("claude", retry);
  assert.equal(to("api.anthropic.com").length, 2);
  assert.ok(box.testCtx.alarm <= Date.now() + 240_000);
  age(box, 250_000);
  await box.alarm();
  assert.equal(notices().length, 2);
  const [first, second] = to("api.anthropic.com").map((c) => JSON.parse(c.body.text).reply_token);
  assert.equal((await reply(second, { text: "Done" })).status, 200);
  assert.equal((await reply(first, { text: "Done too" })).status, 409);
  await tap("claude", retry);
  assert.equal(to("api.anthropic.com").length, 2);
});

test("a retry that can't be sent leaves the message late, and the stop still blocks it", async () => {
  await send("claude", "hi");
  const box = boxes.get("claude");
  age(box, 250_000);
  await box.alarm();
  const retry = notices()[0].body.reply_markup.inline_keyboard[0][0].callback_data;
  const row = () => box.db.prepare("SELECT state,created FROM messages WHERE role='user'").get();
  const before = row();
  stop = () => Response.json({ stopped: true, corrupt: false });
  await tap("claude", retry);
  assert.equal(to("api.anthropic.com").length, 1);
  assert.deepEqual(row(), before);
  stop = () => Response.json({ stopped: false, corrupt: false });
  handlers["api.anthropic.com"] = () => new Response("", { status: 429 });
  await tap("claude", retry);
  assert.deepEqual(row(), before);
  delete handlers["api.anthropic.com"];
  await tap("claude", retry);
  assert.equal(row().state, "waiting");
});

test("a notice Telegram refuses is tried again, without a busy loop, and gives up after half an hour", async () => {
  await send("claude", "hi");
  const box = boxes.get("claude");
  const state = () => box.db.prepare("SELECT state FROM messages WHERE role='user'").get().state;
  age(box, 250_000);
  handlers.sendMessage = () => Response.json({ ok: false });
  await box.alarm();
  assert.equal(state(), "waiting");
  assert.ok(box.testCtx.alarm >= Date.now() + 55_000);
  delete handlers.sendMessage;
  await box.alarm();
  assert.equal(state(), "late");
  assert.equal(notices().length, 2);
  await send("claude", "two");
  age(box, 1_900_000);
  handlers.sendMessage = () => Response.json({ ok: false });
  await box.alarm();
  assert.equal(box.db.prepare("SELECT COUNT(*) n FROM messages WHERE state='waiting'").get().n, 0);
});

test("Try again is refused once Claude has started after all", async () => {
  await send("claude", "hi");
  const box = boxes.get("claude");
  age(box, 250_000);
  await box.alarm();
  const retry = notices()[0].body.reply_markup.inline_keyboard[0][0].callback_data;
  await reply(JSON.parse(to("api.anthropic.com")[0].body.text).reply_token, { text: "Working", final: false });
  await tap("claude", retry);
  assert.equal(to("api.anthropic.com").length, 1);
  assert.match(to("answerCallbackQuery").at(-1)!.body.text, /already working/);
});

test("Claude showing progress keeps the ten-minute notice", async () => {
  await send("claude", "hi");
  const box = boxes.get("claude");
  await reply(JSON.parse(to("api.anthropic.com")[0].body.text).reply_token, { text: "Working", final: false });
  age(box, 250_000);
  await box.alarm();
  assert.equal(notices().length, 0);
  assert.ok(box.testCtx.alarm > Date.now() + 300_000);
  age(box, 400_000);
  await box.alarm();
  assert.match(notices()[0].body.text, /10 minutes ago/);
  assert.equal(notices()[0].body.reply_markup, undefined);
});

test("other bots are not reported before ten minutes", async () => {
  await send("grok", "hi");
  const box = boxes.get("grok");
  assert.ok(box.testCtx.alarm > Date.now() + 590_000);
  age(box, 250_000);
  await box.alarm();
  assert.equal(notices().length, 0);
});

test("the alarm moves earlier for a newer message that is due first", async () => {
  await send("claude", "one");
  const box = boxes.get("claude");
  await reply(JSON.parse(to("api.anthropic.com")[0].body.text).reply_token, { text: "Working", final: false });
  box.testCtx.alarm = Date.now() + 600_000;
  await send("claude", "two");
  assert.ok(box.testCtx.alarm <= Date.now() + 240_000);
  await box.alarm();
  assert.ok(box.testCtx.alarm > Date.now());
});

test("linking never takes over a bot something else is using", async () => {
  handlers["bot1:g/getWebhookInfo"] = () => Response.json({ ok: true, result: { url: "https://other.test" } });
  await worker.scheduled({} as any, env);
  assert.equal(to("bot1:g/setWebhook").length, 0);
  const set = to("bot2:d/setWebhook")[0].body;
  assert.equal(set.url, "https://bots.example.test/tg/dot");
  assert.deepEqual(set.allowed_updates, ["message", "callback_query"]);
  assert.deepEqual(to("bot2:d/setMyCommands")[0].body.commands.map((c: any) => c.command), ["status", "waiting", "new", "help"]);
  assert.equal(set.secret_token, await hmac(SECRET, "webhook:dot"));
});

test("with no bot codes, nothing is contacted", async () => {
  env.GROK_BOT_TOKEN = env.DOT_BOT_TOKEN = env.CLAUDE_BOT_TOKEN = undefined;
  await worker.scheduled({} as any, env);
  assert.equal(calls.length, 0);
});

async function signIn(bot = "dot", redirect = "https://chatgpt.com/connector/oauth/abc") {
  const reg: any = await (await call(`/${bot}/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [redirect] }) })).json();
  const verifier = "v".repeat(50);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "st" });
  const html = await (await call(`/${bot}/authorize?${q}`)).text();
  const r = /name="r" value="([^"]+)"/.exec(html)![1];
  const code = /Sign-in code: (\d{8})/.exec(says().at(-1)!)![1];
  return { reg, verifier, redirect, r, code };
}
const post = (path: string, f: any) => call(path, { method: "POST", body: new URLSearchParams(f) });

async function connect() {
  const s = await signIn();
  const done = await post("/dot/authorize", { r: s.r, code: s.code });
  const loc = new URL(done.headers.get("location")!);
  assert.equal(loc.searchParams.get("state"), "st");
  const form = { grant_type: "authorization_code", code: loc.searchParams.get("code")!, client_id: s.reg.client_id, redirect_uri: s.redirect, code_verifier: s.verifier };
  const tok: any = await (await post("/dot/token", form)).json();
  return { ...s, form, tok };
}
const rpc = async (token: string, method: string, params: any = {}, bot = "dot") =>
  (await call(`/${bot}/mcp`, { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json() as any;

test("sign-in needs the code from Telegram, works once, and stays with its bot", async () => {
  assert.equal((await call("/dot/mcp", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await call("/dot/register", { method: "POST", body: JSON.stringify({ redirect_uris: ["https://evil.test/cb"] }) })).status, 400);
  const c = await connect();
  assert.ok(c.tok.access_token);
  assert.equal((await post("/dot/authorize", { r: c.r, code: c.code })).status, 400);
  assert.equal((await post("/dot/token", c.form)).status, 400);
  assert.equal((await rpc(c.tok.access_token, "tools/list")).result.tools.length, 2);
  assert.equal((await rpc(c.tok.access_token, "tools/list", {}, "claude")).error, "unauthorized");
  const again: any = await (await post("/dot/token", { grant_type: "refresh_token", refresh_token: c.tok.refresh_token, client_id: c.reg.client_id })).json();
  assert.ok(again.access_token);
});

test("sign-in codes can't be guessed: five tries, three requests", async () => {
  const s = await signIn();
  for (let i = 0; i < 5; i++) assert.equal((await post("/dot/authorize", { r: s.r, code: "x" })).status, 400);
  assert.equal((await post("/dot/authorize", { r: s.r, code: s.code })).status, 400);
  await signIn();
  await signIn();
  await assert.rejects(signIn());
});

test("the wrong code verifier gets no access", async () => {
  const s = await signIn();
  const loc = new URL((await post("/dot/authorize", { r: s.r, code: s.code })).headers.get("location")!);
  assert.equal((await post("/dot/token", { grant_type: "authorization_code", code: loc.searchParams.get("code")!, client_id: s.reg.client_id, redirect_uri: s.redirect, code_verifier: "wrong" })).status, 400);
});

test("Dot subscribes, is woken with a valid signature, and answers", async () => {
  const { tok } = await connect();
  const p = { name: "telegram.message", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.openai.com/e/1", secret: SUB_SECRET }, ttlMs: null };
  handlers["hooks.openai.com"] = () => Response.json({ challenge: "no" });
  assert.equal((await rpc(tok.access_token, "events/subscribe", p)).error.code, -32015);
  await send("dot", "early");
  assert.match(says().at(-1)!, /isn't connected yet/);
  handlers["hooks.openai.com"] = (c) => Response.json(c.body.type === "verification" ? { challenge: c.body.challenge } : {});
  assert.match((await rpc(tok.access_token, "events/subscribe", p)).result.id, /^sub_/);
  calls = [];
  await send("dot", "hello Dot");
  const d = to("hooks.openai.com")[0];
  const h = d.init.headers;
  const want = createHmac("sha256", Buffer.alloc(32, 7)).update(`${h["webhook-id"]}.${h["webhook-timestamp"]}.${d.init.body}`).digest("base64");
  assert.equal(h["webhook-signature"], "v1," + want);
  assert.equal(d.body.data.message, "hello Dot");
  assert.equal(JSON.stringify(d.body).includes("reply_token"), false);
  const id = d.body.data.message_id;
  const r = await rpc(tok.access_token, "tools/call", { name: "telegram_reply", arguments: { message_id: id, text: "Hi Josh" } });
  assert.equal(r.result.isError, false);
  assert.deepEqual(says(), ["Hi Josh"]);
});

test("Dot verification cancels unused response body on non-ok reply", async () => {
  const { tok } = await connect();
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("error body")); },
    cancel() { cancelled = true; },
  });
  handlers["hooks.openai.com"] = () => new Response(stream, { status: 500 });
  const p = { name: "telegram.message", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.openai.com/e/cancel", secret: SUB_SECRET }, ttlMs: null };
  assert.equal((await rpc(tok.access_token, "events/subscribe", p)).error.code, -32015);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(cancelled, true);
});

test("callback and redirect addresses are limited to the right companies", () => {
  for (const bad of ["http://chatgpt.com/x", "https://chatgpt.com.evil.test", "https://evilchatgpt.com", "https://a@chatgpt.com/", "https://chatgpt.com:8443/"]) {
    assert.equal(allowedCallback(bad), null, bad);
    assert.equal(allowedRedirect("dot", bad), null, bad);
  }
  assert.ok(allowedRedirect("claude", "https://claude.ai/api/mcp/auth_callback"));
  assert.equal(allowedRedirect("claude", "https://chatgpt.com/x"), null);
});

test("long answers split under Telegram's limit without losing words", () => {
  const text = Array.from({ length: 3000 }, (_, i) => "word" + i).join(" ");
  const parts = splitText(text);
  assert.ok(parts.every((p) => p.length <= 4000));
  assert.equal(parts.join(" "), text);
});

test("commands and unsupported messages don't wake anyone", async () => {
  await send("grok", "/status");
  await send("grok", undefined, { photo: [{}] });
  await send("grok", "/new");
  assert.equal(to("hooks.grok.com").length, 0);
  assert.equal(says().length, 3);
});

// ---- Richer replies ------------------------------------------------------------------------------------------------

async function tap(bot: string, data: string, over: any = {}) {
  return call("/tg/" + bot, {
    method: "POST",
    headers: { "x-telegram-bot-api-secret-token": await hmac(SECRET, "webhook:" + bot) },
    body: JSON.stringify({
      update_id: update++,
      callback_query: {
        id: "cb" + update, data, from: { id: Number(OWNER) },
        message: { message_id: 77, chat: { id: Number(OWNER), type: "private" } }, ...over,
      },
    }),
  });
}

test("progress notes update one message in place, and the final answer tidies it away", async () => {
  let next = 600;
  handlers.sendMessage = () => Response.json({ ok: true, result: { message_id: next++ } });
  await send("grok", "Big job please");
  const t = to("hooks.grok.com")[0].body.reply_token;
  assert.equal((await reply(t, { text: "Step 1 of 3", final: false })).status, 200);
  assert.equal((await reply(t, { text: "Step 2 of 3", final: false })).status, 200);
  assert.equal(to("sendMessage").length, 1);
  const edit = to("editMessageText")[0].body;
  assert.equal(edit.text, "Step 2 of 3");
  assert.equal(edit.message_id, 600);
  assert.equal((await reply(t, { text: "All done." })).status, 200);
  assert.deepEqual(says(), ["Step 1 of 3", "All done."]);
  assert.equal(to("deleteMessage")[0].body.message_id, 600);
});

test("a progress note whose message was deleted posts a fresh one", async () => {
  handlers.sendMessage = () => Response.json({ ok: true, result: { message_id: 900 } });
  handlers.editMessageText = () => Response.json({ ok: false, description: "Bad Request: message to edit not found" });
  await send("grok", "go");
  const t = to("hooks.grok.com")[0].body.reply_token;
  await reply(t, { text: "one", final: false });
  await reply(t, { text: "two", final: false });
  assert.deepEqual(says(), ["one", "two"]);
});

test("markdown answers go as Telegram HTML, and fall back to plain text if Telegram refuses them", async () => {
  await send("grok", "format please");
  const t = to("hooks.grok.com")[0].body.reply_token;
  assert.equal((await reply(t, { text: "**Bold** and `code`", format: "markdown" })).status, 200);
  const sent = to("sendMessage").at(-1)!.body;
  assert.equal(sent.parse_mode, "HTML");
  assert.equal(sent.text, "<b>Bold</b> and <code>code</code>");

  await send("grok", "again");
  const t2 = to("hooks.grok.com")[1].body.reply_token;
  handlers.sendMessage = (c) => (c.body.parse_mode ? Response.json({ ok: false, description: "Bad Request: can't parse entities" }) : Response.json({ ok: true, result: {} }));
  assert.equal((await reply(t2, { text: "**x**", format: "markdown" })).status, 200);
  assert.equal(to("sendMessage").at(-1)!.body.text, "**x**");
  assert.equal(to("sendMessage").at(-1)!.body.parse_mode, undefined);
  assert.equal((await reply(t2, { text: "y", format: "html" } as any)).status, 409);
});

test("quick-reply buttons send the tapped label back once, as Josh's next message", async () => {
  await send("grok", "Book the dentist?");
  const t = to("hooks.grok.com")[0].body.reply_token;
  assert.equal((await reply(t, { text: "Which day?", buttons: ["Tuesday", "Thursday"] })).status, 200);
  const kb = to("sendMessage").at(-1)!.body.reply_markup.inline_keyboard;
  assert.deepEqual(kb.map((r: any) => r[0].text), ["Tuesday", "Thursday"]);
  const data = kb[1][0].callback_data;
  await tap("grok", data);
  const wake = to("hooks.grok.com")[1];
  assert.equal(wake.body.message, "Thursday");
  assert.deepEqual(wake.body.earlier_messages.slice(-2), [{ from: "Josh", text: "Book the dentist?" }, { from: "you", text: "Which day?" }]);
  assert.equal(to("editMessageReplyMarkup")[0].body.reply_markup.inline_keyboard[0][0].text, "✓ Thursday");
  assert.match(to("answerCallbackQuery")[0].body.text, /Sent to Grok Bot: Thursday/);
  await tap("grok", data);
  assert.equal(to("hooks.grok.com").length, 2);
  assert.match(to("answerCallbackQuery")[1].body.text, /already sent/);
  // The answer to a tap replies under the choices, with no reaction on the bot's own message.
  const reactions = to("setMessageReaction").length;
  assert.equal((await reply(wake.body.reply_token, { text: "Booked Thursday." })).status, 200);
  assert.equal(to("setMessageReaction").length, reactions);
});

test("button taps from anyone else, or in another chat, are ignored", async () => {
  await send("grok", "hi");
  await reply(to("hooks.grok.com")[0].body.reply_token, { text: "Pick", buttons: ["A"] });
  const data = to("sendMessage").at(-1)!.body.reply_markup.inline_keyboard[0][0].callback_data;
  await tap("grok", data, { from: { id: 999 } });
  await tap("grok", data, { message: { message_id: 77, chat: { id: -5, type: "group" } } });
  assert.equal(to("hooks.grok.com").length, 1);
  assert.equal(to("answerCallbackQuery").length, 0);
});

test("a tap during an emergency stop is held, and the choices stay for later", async () => {
  await send("grok", "hi");
  await reply(to("hooks.grok.com")[0].body.reply_token, { text: "Pick", buttons: ["A"] });
  const data = to("sendMessage").at(-1)!.body.reply_markup.inline_keyboard[0][0].callback_data;
  stop = () => Response.json({ stopped: true, corrupt: false });
  await tap("grok", data);
  assert.equal(to("hooks.grok.com").length, 1);
  assert.match(to("answerCallbackQuery")[0].body.text, /emergency stop/);
  stop = () => Response.json({ stopped: false, corrupt: false });
  await tap("grok", data);
  assert.equal(to("hooks.grok.com")[1].body.message, "A");
});

test("bad buttons are refused before anything is sent", async () => {
  await send("grok", "hi");
  const t = to("hooks.grok.com")[0].body.reply_token;
  for (const b of [["x".repeat(41)], ["a\nb"], Array(7).fill("y"), "A"]) {
    assert.equal((await reply(t, { text: "Pick", buttons: b })).status, 409);
  }
  assert.equal((await reply(t, { text: "note", final: false, buttons: ["A"] })).status, 409);
  assert.equal(says().length, 0);
});

test("a failed hand-off offers Try again, which wakes the assistant with the same message", async () => {
  handlers["hooks.grok.com"] = () => new Response("", { status: 503 });
  await send("grok", "Please check my calendar");
  assert.match(says()[0], /couldn't take this message/);
  const retry = to("sendMessage")[0].body.reply_markup.inline_keyboard[0][0].callback_data;
  assert.match(retry, /^rt:\d+$/);
  delete handlers["hooks.grok.com"];
  await tap("grok", retry);
  assert.equal(to("hooks.grok.com").at(-1)!.body.message, "Please check my calendar");
  assert.match(to("answerCallbackQuery").at(-1)!.body.text, /Sent to Grok Bot/);
  await tap("grok", retry);
  assert.equal(to("hooks.grok.com").length, 2);
});

test("/waiting lists unanswered messages and /help explains the chat", async () => {
  await send("grok", "/waiting");
  assert.match(says().at(-1)!, /Nothing is waiting/);
  await send("grok", "First question");
  await send("grok", "/waiting");
  assert.match(says().at(-1)!, /1 message is still waiting for Grok Bot:\n• First question/);
  await send("grok", "/help");
  assert.match(says().at(-1)!, /tap sends that choice/);
  assert.equal(to("hooks.grok.com").length, 1);
});

test("a captioned photo goes on as its caption, with a note for the assistant", async () => {
  await send("grok", undefined, { photo: [{}], caption: "Is this rash worth a GP visit?" });
  const msg = to("hooks.grok.com")[0].body.message;
  assert.match(msg, /^Is this rash worth a GP visit\?/);
  assert.match(msg, /attached a photo, which this chat can't pass on/);
});

test("an older link gains button taps and the new menu on the next cron, without dropping messages", async () => {
  handlers["bot1:g/getWebhookInfo"] = () =>
    Response.json({ ok: true, result: { url: "https://bots.example.test/tg/grok", allowed_updates: ["message"] } });
  env.DOT_BOT_TOKEN = env.CLAUDE_BOT_TOKEN = undefined;
  await worker.scheduled({} as any, env);
  const set = to("bot1:g/setWebhook")[0].body;
  assert.deepEqual(set.allowed_updates, ["message", "callback_query"]);
  assert.equal(set.drop_pending_updates, undefined);
  assert.equal(to("bot1:g/setMyCommands").length, 1);
  await worker.scheduled({} as any, env);
  assert.equal(to("bot1:g/setMyCommands").length, 1);
});

test("markdown conversion covers the common cases and escapes everything else", () => {
  const html = markdownToTelegramHtml(
    "# Plan\n- **one** and *two* and _three_\n- snake_case_name stays\n[docs](https://example.com/a?b=1&c=2)\n> quoted <tag>\n```ts\nconst a = 1 < 2;\n```\n~~old~~",
  );
  assert.equal(
    html,
    '<b>Plan</b>\n• <b>one</b> and <i>two</i> and <i>three</i>\n• snake_case_name stays\n<a href="https://example.com/a?b=1&amp;c=2">docs</a>\n<blockquote>quoted &lt;tag&gt;</blockquote>\n<pre><code class="language-ts">const a = 1 &lt; 2;</code></pre>\n<s>old</s>',
  );
  assert.match(markdownToTelegramHtml(Array(8).fill("> line").join("\n")), /^<blockquote expandable>/);
  assert.equal(markdownToTelegramHtml("a < b & `x<y`"), "a &lt; b &amp; <code>x&lt;y</code>");
  assert.equal(markdownToTelegramHtml("[bad](javascript:alert(1))"), "[bad](javascript:alert(1))");
});

test("code blocks cut by a split are closed and reopened", () => {
  assert.deepEqual(balanceFences(["intro\n```\ncode", "more code\n```\nend"]), ["intro\n```\ncode\n```", "```\nmore code\n```\nend"]);
});

test("button labels are checked", () => {
  assert.deepEqual(cleanButtons(undefined), []);
  assert.deepEqual(cleanButtons([" Yes ", "No", "Yes"]), ["Yes", "No"]);
  assert.equal(cleanButtons([""]), null);
  assert.equal(cleanButtons("Yes"), null);
});

test("per-agent stop blocks only the paused bot across send, button tap, retry, reply, waiting, and status", async () => {
  let agentStop: () => Response = () => Response.json({
    ok: true,
    stopped: false,
    corrupt: false,
    agent_stops: { ok: true, corrupt: false, agents: [{ agent: "grok-bot", reason: "manual pause", set_by: "josh", created_at: "2026-12-27T00:00:00Z" }] },
  });
  let agentAuthSeen: string | undefined;
  let agentUrlSeen: string | undefined;
  const baseFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    const u = String(input);
    if (u.includes("/api/estop") && !u.includes("/estop/state")) {
      agentUrlSeen = u;
      agentAuthSeen = init?.headers?.authorization;
      return agentStop();
    }
    return baseFetch(input, init);
  }) as any;

  env.AGENT_STOP_URL = "https://hub.example.test/api/estop";
  env.EDGE_HUB_TOKEN = "hub-test-bearer";

  // grok paused (via grok-bot alias), dot & claude unaffected
  await send("grok", "hello grok");
  assert.equal(agentUrlSeen, "https://hub.example.test/api/estop");
  assert.equal(agentAuthSeen, "Bearer hub-test-bearer");
  assert.equal(to("hooks.grok.com").length, 0);
  assert.match(says().at(-1)!, /Grok Bot is paused/);

  await send("grok", "/status");
  assert.match(says().at(-1)!, /Grok Bot is paused/);

  await send("claude", "hello claude");
  assert.equal(to("api.anthropic.com").length, 1);

  // dot subscribe + paused via openai-dot alias blocks waiting/reply too
  const { tok } = await connect();
  const sub = { name: "telegram.message", arguments: {}, delivery: { mode: "webhook", url: "https://hooks.openai.com/e/1", secret: SUB_SECRET }, ttlMs: null };
  handlers["hooks.openai.com"] = (c) => Response.json(c.body.type === "verification" ? { challenge: c.body.challenge } : {});
  assert.match((await rpc(tok.access_token, "events/subscribe", sub)).result.id, /^sub_/);
  await send("dot", "hi dot");
  const dotMsgId = to("hooks.openai.com").at(-1)!.body.data.message_id;

  // Pause grok after a message with quick-reply buttons -> buttons preserved
  agentStop = () => Response.json({
    ok: true,
    stopped: false,
    corrupt: false,
    agent_stops: { ok: true, corrupt: false, agents: [] },
  });
  await send("grok", "pick");
  const grokToken = to("hooks.grok.com")[0].body.reply_token;
  await reply(grokToken, { text: "Choose", buttons: ["One"] });
  const btn = to("sendMessage").at(-1)!.body.reply_markup.inline_keyboard[0][0].callback_data;

  // Pause grokbot alias and verify reply + button tap blocked and buttons restored
  agentStop = () => Response.json({
    ok: true,
    stopped: false,
    corrupt: false,
    agent_stops: { ok: true, corrupt: false, agents: [{ agent: "grokbot", reason: "pause", set_by: "josh", created_at: "2026-12-27T00:00:00Z" }] },
  });
  assert.equal((await reply(grokToken, { text: "Extra" })).status, 409);
  await tap("grok", btn);
  assert.equal(to("hooks.grok.com").length, 1);
  assert.match(to("answerCallbackQuery").at(-1)!.body.text, /Grok Bot is paused/);

  // Clear grok pause -> restored button works
  agentStop = () => Response.json({
    ok: true,
    stopped: false,
    corrupt: false,
    agent_stops: { ok: true, corrupt: false, agents: [] },
  });
  await tap("grok", btn);
  assert.equal(to("hooks.grok.com").length, 2);

  // Pause dot via openai-dot alias -> waiting and reply fail closed
  agentStop = () => Response.json({
    ok: true,
    stopped: false,
    corrupt: false,
    agent_stops: { ok: true, corrupt: false, agents: [{ agent: "openai-dot", reason: "pause", set_by: "josh", created_at: "2026-12-27T00:00:00Z" }] },
  });
  const waitingRes = await rpc(tok.access_token, "tools/call", { name: "telegram_waiting", arguments: {} });
  assert.equal(waitingRes.result.isError, true);
  assert.match(waitingRes.result.content[0].text, /Dot is paused/);
  const replyRes = await rpc(tok.access_token, "tools/call", { name: "telegram_reply", arguments: { message_id: dotMsgId, text: "Hi" } });
  assert.equal(replyRes.result.isError, true);

  // Pause claude via claude-cli alias
  agentStop = () => Response.json({
    ok: true,
    stopped: false,
    corrupt: false,
    agent_stops: { ok: true, corrupt: false, agents: [{ agent: "claude-cli", reason: "pause", set_by: "josh", created_at: "2026-12-27T00:00:00Z" }] },
  });
  await send("claude", "blocked now");
  assert.equal(to("api.anthropic.com").length, 1);
  assert.match(says().at(-1)!, /Claude is paused/);
});

test("per-agent stop fails closed on partial config, cross-origin URL, corrupt state, or global DO gate override", async () => {
  let agentHits = 0;
  let agentStop: () => Response = () => Response.json({
    ok: true,
    stopped: false,
    corrupt: false,
    agent_stops: { ok: true, corrupt: false, agents: [] },
  });
  const baseFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    const u = String(input);
    if (u.includes("/api/estop") && !u.includes("/estop/state")) {
      agentHits++;
      return agentStop();
    }
    return baseFetch(input, init);
  }) as any;

  // Partial config (token without URL, URL without token) -> fail closed
  env.EDGE_HUB_TOKEN = "hub-test-bearer";
  await send("grok", "half1");
  assert.equal(to("hooks.grok.com").length, 0);
  assert.equal(agentHits, 0);

  delete env.EDGE_HUB_TOKEN;
  env.AGENT_STOP_URL = "https://hub.example.test/api/estop";
  await send("grok", "half2");
  assert.equal(to("hooks.grok.com").length, 0);

  // Cross-origin or http AGENT_STOP_URL refuses to send bearer token and fails closed
  env.EDGE_HUB_TOKEN = "hub-test-bearer";
  for (const badUrl of ["https://evil.example.test/api/estop", "http://hub.example.test/api/estop"]) {
    env.AGENT_STOP_URL = badUrl;
    await send("grok", "bad-url");
  }
  assert.equal(to("hooks.grok.com").length, 0);
  assert.equal(agentHits, 0);

  // Corrupt / malformed / error / corrupt_entry responses fail closed
  env.AGENT_STOP_URL = "https://hub.example.test/api/estop";
  for (const bad of [
    () => new Response("err", { status: 500 }),
    () => Response.json({ ok: true, stopped: true, corrupt: false, agent_stops: { ok: true, corrupt: false, agents: [] } }),
    () => Response.json({ ok: true, stopped: false, corrupt: false, agent_stops: { ok: false, corrupt: true, agents: [] } }),
    () => Response.json({ ok: true, stopped: false, corrupt: false }),
    () => Response.json({ ok: true, stopped: false, corrupt: false, agent_stops: { ok: true, corrupt: false, agents: [{}] } }),
    () => Response.json({ ok: true, stopped: false, corrupt: false, agent_stops: { ok: true, corrupt: false, agents: [{ agent: "other", reason: "corrupt_entry", set_by: "system", created_at: "1970-01-01T00:00:00.000Z" }] } }),
  ]) {
    agentStop = bad;
    await send("grok", "bad-state");
  }
  assert.equal(to("hooks.grok.com").length, 0);

  // Global DO gate (/api/estop/state) wins even when /api/estop is clear
  agentStop = () => Response.json({ ok: true, stopped: false, corrupt: false, agent_stops: { ok: true, corrupt: false, agents: [] } });
  stop = () => Response.json({ stopped: true, corrupt: false });
  const hitsBefore = agentHits;
  await send("grok", "global-wins");
  assert.equal(to("hooks.grok.com").length, 0);
  assert.equal(agentHits, hitsBefore);
});
