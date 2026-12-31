// The owner is told when his yes was not accepted. Synthetic ids and keys only.
import { TEST_PLAIN_TARGETS } from "./plain-targets.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { meansStop, namesOnlyPart, meantYes, needsReply, plainTarget } from "../src/notaryRules.ts";
import worker, { notarise, type NotaryEnv } from "../src/notaryWorker.ts";

const OWNER = 5550001;
const BOT = "1111111";
const TOKEN = "AAsyntheticTokenForTestsOnly_1234567";
const T0 = Date.parse("2030-01-01T00:00:00Z");
const ASK = "Restart the docling worker on the VM?\nApproval ref: target=docling-worker step=restart";

function d1(db: DatabaseSync) {
  const bound = (sql: string, args: (string | number | null)[]) => ({
    async run() { return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
    async first(column?: string) { const row = db.prepare(sql).get(...args) as Record<string, unknown> | undefined; return (column ? row?.[column] : row) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args) }; },
  });
  return {
    prepare: (sql: string) => ({ ...bound(sql, []), bind: (...args: (string | number | null)[]) => bound(sql, args) }),
    async batch(statements: { run(): Promise<unknown> }[]) {
      const out = [];
      for (const s of statements) out.push(await s.run());
      return out;
    },
  } as unknown as D1Database;
}

type Msg = Record<string, any>;

function setup() {
  const db = new DatabaseSync(":memory:");
  const env: NotaryEnv = {
    OPS_DB: d1(db), NOTARY_SIGNING_KEY: createHash("sha256").update("synthetic").digest("base64"),
    NOTARY_BOTS: JSON.stringify({ [BOT]: "hermes-cloud" }), NOTARY_OWNER_TELEGRAM_IDS: String(OWNER), NOTARY_YES_WITHOUT_REPLY: TEST_PLAIN_TARGETS,
  };
  const sent = new Map<number, Msg>();   // the bot's messages as Telegram holds them now
  const told: { chatId: string; replyTo: number; text: string }[] = [];
  let failing = false;
  let id = 100;
  const n = {
    db, env, told, sent, now: T0,
    fail(on: boolean) { failing = on; },
    async see(method: string, result: unknown) {
      const seen = result as Msg;
      if (method !== "getUpdates") sent.set(seen.message_id, seen);
      await notarise(env, BOT, method, JSON.stringify({ ok: true, result }), n.now, async (chatId, replyTo, text) => {
        if (failing) throw new Error("offline");
        told.push({ chatId, replyTo, text });
        return { message_id: ++id, reply_to_message: sent.get(replyTo) };
      });
    },
    async ask(text = ASK, extra: Msg = {}) {
      const msg = { message_id: ++id, date: n.now / 1000, chat: { id: OWNER, type: "private" }, from: { id: Number(BOT), is_bot: true }, text, ...extra };
      await n.see("sendMessage", msg);
      return msg;
    },
    async say(text: string, to?: Msg, extra: Msg = {}) {
      n.now += to ? 1000 : 6000;   // without Reply he takes a few seconds to read the question
      const message = { message_id: ++id, date: n.now / 1000, chat: { id: OWNER, type: "private" }, from: { id: OWNER, is_bot: false }, text,
        ...(to ? { reply_to_message: to } : {}), ...extra };
      const update = { update_id: id, message };
      await n.see("getUpdates", [update]);
      return update;
    },
    count: () => Number((db.prepare("SELECT count(*) c FROM approvals").get() as { c: number }).c),
    last: () => told.at(-1)?.text ?? "",
  };
  return n;
}

it("an accepted yes, a no, and ordinary chat bring no notice", async () => {
  const n = setup();
  await n.say("yes that sounds good");
  await n.say("yes", { message_id: 5, from: { id: Number(BOT) }, chat: { id: OWNER }, text: "Want a summary?" });
  const ask = await n.ask();
  const yes = await n.say("yes", ask);
  assert.equal(n.count(), 1);
  await n.see("getUpdates", [yes]);
  await n.say("yes please", ask);
  const second = await n.ask();
  await n.say("no", second);
  await n.say("what does this do?", second);
  assert.deepEqual(n.told, []);
});

it("a yes without Reply answers the only question waiting, and he is told which and how to undo it (Josh, 31 Dec 2026)", async () => {
  const n = setup();
  const ask = await n.ask();
  const yes = await n.say("yes");
  assert.equal(n.count(), 1);
  assert.equal(n.told.length, 1);
  assert.deepEqual([n.told[0].chatId, n.told[0].replyTo], [String(OWNER), ask.message_id]);
  assert.match(n.last(), /reading your yes as the answer to this question\. .*"no"/);
  await n.see("getUpdates", [yes]);
  assert.equal(n.told.length, 1, "the same update again says nothing more");
  await n.say("no");
  assert.equal(n.count(), 0, "a no without Reply takes it back");
});

it("a yes without Reply is signed only once Telegram confirms the question still stands as recorded", async () => {
  for (const [what, change] of [
    ["deleted", (n) => n.sent.clear()],
    ["edited", (n, ask) => n.sent.set(ask.message_id, { ...ask, text: "Never mind.", edit_date: n.now / 1000 + 1 })],
  ] as [string, (n: ReturnType<typeof setup>, ask: Msg) => void][]) {
    const n = setup();
    change(n, await n.ask());
    const yes = await n.say("yes");
    assert.equal(n.count(), 0, what);
    assert.match(n.last(), /didn't check out/);
    await n.see("getUpdates", [yes]);
    assert.equal(n.count(), 0, `${what}, fetched again`);
  }
  const offline = setup();
  await offline.ask();
  offline.fail(true);
  const yes = await offline.say("yes");
  assert.equal(offline.count(), 0, "nothing is signed while Telegram can't be asked");
  offline.fail(false);
  await offline.see("getUpdates", [yes]);
  assert.equal(offline.count(), 1, "the same answer counts once it can");
});

it("a yes to part of a two-part step approves nothing, and a two-part step always needs a Reply (Josh, 31 Dec 2026)", async () => {
  const both = "Restart the worker and clear its cache?\nApproval ref: target=worker step=restart-and-clear-cache";
  for (const [answer, count] of [["yes restart worker", 0], ["yes clear the cache", 0], ["yes restart and clear cache", 1], ["yes", 1]] as const) {
    for (const replied of [true, false]) {
      const n = setup();
      const ask = await n.ask(both);
      await n.say(answer, replied ? ask : undefined);
      assert.equal(n.count(), replied ? count : 0, `${answer}, Reply ${replied}`);
      if (answer === "yes restart worker") assert.match(n.last(), /only part/);
    }
  }
  // A word both halves share names neither.
  const shared = setup();
  await shared.say("yes restart worker", await shared.ask("Restart it and clear it?\nApproval ref: target=worker step=restart-worker-and-clear-worker-cache"));
  assert.equal(shared.count(), 0);
  assert.match(shared.last(), /only part/);
});

it("a yes without Reply counts for nothing when it could mean something else", async () => {
  const SECOND = "Restart the relay on the VM?\nApproval ref: target=relay step=restart";
  const two = setup();
  const first = await two.ask();
  await two.ask(SECOND);
  const unclear = await two.say("yes");
  assert.equal(two.count(), 0);
  assert.match(two.last(), /More than one question is waiting/);
  await two.say("yes", first);
  assert.equal(two.count(), 1);
  await two.see("getUpdates", [unclear]);
  assert.equal(two.count(), 1, "fetched again later, it doesn't answer whichever question is left");

  // The agent drops one of two questions before it collects his answer.
  const dropped = setup();
  await dropped.ask();
  const gone = await dropped.ask(SECOND);
  await dropped.see("editMessageText", { ...gone, text: "Never mind.", edit_date: dropped.now / 1000 + 1 });
  await dropped.say("yes");
  assert.equal(dropped.count(), 0);

  // One of two questions runs out before a slow agent collects his answer.
  const lapsed = setup();
  await lapsed.ask();
  lapsed.now += 3600_000;
  await lapsed.ask(SECOND);
  lapsed.now += 22 * 3600_000;
  const waiting = { update_id: 900, message: { message_id: 900, date: lapsed.now / 1000, chat: { id: OWNER, type: "private" },
    from: { id: OWNER, is_bot: false }, text: "yes" } };
  lapsed.now += 90 * 60_000;
  await lapsed.see("getUpdates", [waiting]);
  assert.equal(lapsed.count(), 0);

  // The bot has put something else to him since, by a new message or an edit.
  for (const other of ["Want a summary?", "Reply yes to see the log.", "I can show the logs now.", "The backup has finished."]) {
    const chat = setup();
    const ask = await chat.ask();
    chat.now += 5000;
    await chat.ask(other);
    await chat.say("yes");
    assert.equal(chat.count(), 0, other);
    assert.match(chat.last(), /something else since/);
    await chat.say("yes", ask);
    assert.equal(chat.count(), 1, "a Reply still counts");
  }
  // An old message turned into an ask, which he may not have noticed.
  const old = setup();
  const note = await old.ask("Morning.");
  old.now += 3600_000;
  await old.see("editMessageText", { ...note, text: ASK, edit_date: old.now / 1000 });
  await old.say("yes");
  assert.equal(old.count(), 0);

  // The draft of the question itself is not another message, and his answer counts however long it has waited.
  const drafted = setup();
  const draft = await drafted.ask("Restart the");
  drafted.now += 2000;
  await drafted.see("editMessageText", { ...draft, text: ASK, edit_date: drafted.now / 1000 });
  drafted.now += 5 * 3600_000;
  await drafted.say("yes, go ahead");
  assert.equal(drafted.count(), 1);

  // A reply to another message, a quote, a forward, an emoji alone and a hard line all need his Reply to the question.
  const strict: [string, string, Msg][] = [
    [ASK, "yes", { reply_to_message: { message_id: 5, from: { id: Number(BOT) }, chat: { id: OWNER }, text: "Morning." } }],
    [ASK, "yes", { quote: { text: "x" } }],
    [ASK, "yes", { external_reply: {} }],
    [ASK, "yes", { forward_origin: { type: "user" } }],
    [ASK, "\u{1F44D}", {}],
    [ASK, "yes?", {}],
    [ASK, "yes, restart the relay", {}],
    ["Publish the docs?\nApproval ref: target=docs-site step=publish", "yes, publish docs-site", {}],
    ["Buy the extra storage purchase?\nApproval ref: target=storage step=purchase", "yes", {}],
    ["Buy the extra storage purchase?\nApproval ref: target=storage step=purchase", "yes, purchase storage", {}],
  ];
  for (const [question, answer, extra] of strict) {
    const n = setup();
    await n.ask(question);
    await n.say(answer, undefined, extra);
    assert.equal(n.count(), 0, `${question.slice(0, 20)} / ${answer} / ${Object.keys(extra)}`);
  }
});

it("each refusal gets its own plain reason and signs nothing", async () => {
  const hard = "Buy the extra storage purchase?\nApproval ref: target=storage step=purchase";
  const cases: [string, RegExp, string, Msg?][] = [
    [hard, /needs more than a yes/, "yes"],
    [ASK, /wasn't a clear yes/, "yes but wait"],
    [ASK, /forwarded message/, "yes", { forward_origin: { type: "user" } }],
    [ASK, /can't be approved here/, "yes and release the estop"],
    [ASK, /wasn't a clear yes/, "yes, I guess"],
  ];
  for (const [text, reason, answer, extra] of cases) {
    const n = setup();
    await n.say(answer, await n.ask(text), extra);
    assert.match(n.last(), reason, answer);
    assert.equal(n.told.length, 1);
    assert.equal(n.count(), 0);
  }
});

it("late, expired, hidden and changed questions are explained", async () => {
  const n = setup();
  let ask = await n.ask();
  const late = { update_id: 1, message: { message_id: 700, date: n.now / 1000 + 5, chat: { id: OWNER, type: "private" }, from: { id: OWNER }, text: "\u{1F44D}", reply_to_message: ask } };
  n.now += 20 * 60_000;
  await n.see("getUpdates", [late]);
  assert.match(n.last(), /too late/);
  n.now += 25 * 3600_000;
  await n.say("yes", ask);
  assert.match(n.last(), /no longer open/);
  ask = await n.ask(ASK, { reply_markup: { inline_keyboard: [] } });
  await n.say("yes", ask);
  assert.match(n.last(), /didn't check out/);
  ask = await n.ask();
  await n.say("yes", { ...ask, text: "Something else\nApproval ref: target=x step=y" });
  assert.match(n.last(), /didn't check out/);
  n.env.NOTARY_SIGNING_KEY = "";
  await n.say("yes", ask);
  assert.match(n.last(), /has a fault/);
  assert.equal(n.told.length, 5);
  assert.equal(n.count(), 0);
});

it("an edited yes and a yes to a withdrawn approval are explained; an edit of ordinary chat is not", async () => {
  const n = setup();
  const ask = await n.ask();
  const yes = await n.say("yes", ask);
  const edit = [{ update_id: 1, edited_message: { ...yes.message, text: "yes please", edit_date: n.now / 1000 + 1 } }];
  await n.see("getUpdates", edit);
  await n.see("getUpdates", edit);
  assert.equal(n.count(), 0);
  assert.equal(n.told.length, 1);
  assert.match(n.last(), /edited message doesn't count/);
  await n.see("getUpdates", [yes]);
  assert.equal(n.told.length, 1);
  await n.say("yes", ask);
  assert.match(n.last(), /has been withdrawn/);
  const chat = await n.say("hello");
  await n.see("getUpdates", [{ update_id: 2, edited_message: { ...chat.message, text: "yes", edit_date: n.now / 1000 + 1 } }]);
  assert.equal(n.told.length, 2);
  assert.equal(n.count(), 0);
});

it("only the owner in his private chat is told, and a failed notice is tried again on the next fetch", async () => {
  const n = setup();
  const ask = await n.ask(ASK.replace("restart", "purchase"));
  await n.say("yes", ask, { from: { id: 5550002 }, chat: { id: 5550002, type: "private" } });
  await n.say("yes", ask, { chat: { id: -100, type: "group" } });
  assert.equal(n.told.length, 0);
  n.fail(true);
  const yes = await n.say("yes", ask);
  assert.equal(n.told.length, 0);
  n.fail(false);
  await n.see("getUpdates", [yes]);
  assert.equal(n.told.length, 1);
  assert.equal(n.count(), 0);
});

it("the notice goes straight to Telegram through the same bot and leaves the agent's reply unchanged", async (t) => {
  const n = setup();
  t.mock.method(Date, "now", () => T0 + 7000);
  const ask = await n.ask();
  n.now += 6000;
  const body = JSON.stringify({ ok: true, result: [{ update_id: 1, message: { message_id: ask.message_id + 1, date: T0 / 1000 + 6, chat: { id: OWNER, type: "private" }, from: { id: OWNER }, text: "yes" } }] });
  const sent: { url: string; body: string }[] = [];
  t.mock.method(globalThis, "fetch", (async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(url), body: typeof init?.body === "string" ? init.body : "" });
    return new Response(String(url).endsWith("/sendMessage") ? JSON.stringify({ ok: true, result: { reply_to_message: ask } }) : body, { headers: { "content-type": "application/json" } });
  }) as typeof fetch);
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
  const res = await worker.fetch(new Request(`https://notary.example/bot${BOT}:${TOKEN}/getUpdates`), n.env, ctx);
  assert.equal(await res.text(), body);
  await Promise.all(pending);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].url, `https://api.telegram.org/bot${BOT}:${TOKEN}/sendMessage`);
  const notice = JSON.parse(sent[1].body);
  assert.deepEqual(notice.reply_parameters, { message_id: ask.message_id, allow_sending_without_reply: true });
  assert.equal(notice.chat_id, String(OWNER));
  assert.equal(n.count(), 1);
});

it("a message of any kind since the question, seen here or not, makes a yes without Reply unclear", async () => {
  const n = setup();
  const ask = await n.ask();
  await n.say("yes", undefined, { message_id: ask.message_id + 2 });   // something took the number in between
  assert.equal(n.count(), 0);
  assert.match(n.last(), /something else since/);
  await n.say("yes", ask);
  assert.equal(n.count(), 1);
});

it("a yes within five seconds of the question may have been meant for something earlier", async () => {
  const n = setup();
  await n.ask();
  n.now -= 2000;   // so say()'s six seconds leave four
  await n.say("yes");
  assert.equal(n.count(), 0);
  assert.match(n.last(), /so soon after/);
});

it("an edit is recorded before it goes out, so an answer can't overtake it, and isn't sent if it can't be recorded", async (t) => {
  const call = async (n: ReturnType<typeof setup>, method: string, reply: Response | Error) => {
    t.mock.method(Date, "now", () => n.now);
    let sent = 0;
    t.mock.method(globalThis, "fetch", (async () => { sent++; if (reply instanceof Error) throw reply; return reply; }) as typeof fetch);
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
    const res = await worker.fetch(new Request(`https://notary.example/bot${BOT}:${TOKEN}/${method}`), n.env, ctx).catch(() => null);
    await Promise.all(pending);
    return { sent, status: res?.status };
  };
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const cases: [string, Response | Error, number][] = [
    ["editMessageText", new Error("connection lost"), 0],                       // may or may not have reached him
    ["editMessageText", json({ ok: false }, 500), 0],
    ["editMessageText", json({ ok: false }, 400), 1],                           // Telegram refused it: nothing changed
    ["editMessageCaption", json({ ok: true, result: {} }), 0],
    ["sendMessageDraft", json({ ok: true, result: true }), 0],
    ["sendChatAction", json({ ok: true, result: true }), 1],
  ];
  for (const [method, reply, count] of cases) {
    const n = setup();
    await n.ask();
    n.now += 2000;
    await call(n, method, reply);
    await n.say("yes");
    assert.equal(n.count(), count, method);
  }
  // An edit that was read in full leaves only its own, dated record.
  const done = setup();
  const note = await done.ask("Morning.");
  await done.ask();
  done.now += 2000;
  await call(done, "editMessageText", json({ ok: true, result: { ...note, text: "Shall I show the logs?", edit_date: done.now / 1000 } }));
  const codes = (done.db.prepare("SELECT code FROM notary_events").all() as { code: string }[]).map((e) => e.code);
  assert.ok(!codes.some((c) => c.includes("pending")) && codes.includes(`other-message:${note.message_id}`));
  await done.say("yes");
  assert.equal(done.count(), 0);
  // The reviewer's case (31 Dec): shown before he answered, read after. Telegram's time decides, not ours.
  const late = async (editDate: number | undefined, notATime?: unknown) => {
    const n = setup();
    const earlier = await n.ask("Morning.");
    n.now += 1000;
    await n.ask();
    n.now += 2000;
    const shownAt = editDate === undefined ? notATime : n.now / 1000 + editDate;
    let answer: (r: Response) => void = () => undefined;
    t.mock.method(Date, "now", () => n.now);
    t.mock.method(globalThis, "fetch", (() => new Promise<Response>((r) => { answer = r; })) as typeof fetch);
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
    const editing = worker.fetch(new Request(`https://notary.example/bot${BOT}:${TOKEN}/editMessageText`), n.env, ctx);
    await new Promise((r) => setTimeout(r, 20));
    n.now += 6000;
    const yes = { update_id: 900, message: { message_id: earlier.message_id + 2, date: n.now / 1000, chat: { id: OWNER, type: "private" },
      from: { id: OWNER, is_bot: false }, text: "yes" } };
    n.now += 5000;
    answer(json({ ok: true, result: { ...earlier, text: "Shall I show the logs?", ...(shownAt === undefined ? {} : { edit_date: shownAt }) } }));
    await editing;
    await Promise.all(pending);
    await n.see("getUpdates", [yes]);
    return n.count();
  };
  assert.equal(await late(1), 0, "edited before he answered");
  assert.equal(await late(undefined), 0, "no time given, so the pending record stays");
  for (const notATime of [-1, 0, true, "1", 1.5, null]) assert.equal(await late(undefined, notATime), 0, `${JSON.stringify(notATime)} is not a time`);
  assert.equal(await late(9), 1, "edited after he answered");
  // No record, no edit.
  const down = setup();
  await down.ask();
  down.db.exec("DROP TABLE notary_events");
  assert.deepEqual(await call(down, "editMessageText", json({ ok: true })), { sent: 0, status: 503 });
});

it("recognises an intended yes without treating a no or a question as one", () => {
  for (const yes of ["I approve the purchase", "Absolutely", "Yup", "Agreed", "yes", "Yes!", "ok do it", "\u{1F44D}", "\u2705 done"]) assert.ok(meantYes(yes), yes);
  for (const no of ["", "no", "not yet", "why?", "later"]) assert.ok(!meantYes(no), no);
});

const update = (n: ReturnType<typeof setup>, id: number, text: string, to?: Msg, extra: Msg = {}) => ({
  update_id: id, message: { message_id: id, date: n.now / 1000, chat: { id: OWNER, type: "private" }, from: { id: OWNER, is_bot: false }, text,
    ...(to ? { reply_to_message: to } : {}), ...extra },
});

it("an edited yes is withdrawn even when every read made for the notice fails", async () => {
  const n = setup();
  const yes = await n.say("yes", await n.ask());
  assert.equal(n.count(), 1);
  const real = n.env.OPS_DB;
  n.env.OPS_DB = { batch: real.batch.bind(real), prepare(sql: string) {
    if (/^SELECT 1 AS w FROM notary_asks/.test(sql)) throw new Error("offline");
    return real.prepare(sql);
  } } as unknown as D1Database;
  await n.see("getUpdates", [{ update_id: 1, edited_message: { ...yes.message, text: "no", edit_date: n.now / 1000 + 1 } }]);
  assert.equal(n.count(), 0);
});

it("a slow notice holds up nothing: later answers in the batch are handled first", async () => {
  const n = setup();
  const a = await n.ask();
  const b = await n.ask(ASK.replace("restart", "check"));
  await n.say("yes", a);
  assert.equal(n.count(), 1);
  let release = () => {};
  let started = () => {};
  const sending = new Promise<void>((r) => { started = r; });
  const slow = new Promise<void>((r) => { release = r; });
  const batch = [update(n, 801, "yes but wait", b), update(n, 802, "no", a)];
  const run = notarise(n.env, BOT, "getUpdates", JSON.stringify({ ok: true, result: batch }), n.now, () => { started(); return slow; });
  await sending;
  assert.equal(n.count(), 0, "his no took effect while the notice was still being sent");
  release();
  await run;
});

it("he is not warned about one message when another answer to the same question was accepted", async () => {
  const n = setup();
  const open = await n.ask();
  n.now += 1000;
  await n.see("getUpdates", [update(n, 801, "yes", open), update(n, 802, "yes", open)]);
  assert.equal(n.count(), 1);
  assert.deepEqual(n.told, []);
  const ask = await n.ask();
  const first = await n.say("yes but wait", ask);
  assert.equal(n.told.length, 1);
  await n.say("yes", ask);
  assert.equal(n.count(), 2);
  await n.see("getUpdates", [{ update_id: 9, edited_message: { ...first.message, text: "yes", edit_date: n.now / 1000 + 1 } }]);
  assert.equal(n.count(), 2);
  assert.equal(n.told.length, 1);
});

it("an ask about what he keeps for his own words needs a Reply, whether or not its agent said so", async () => {
  for (const [question, step] of [
    ["Permanently remove the old backups?", "remove"], ["Turn off PHI masking on uploads?", "turn-off"], ["Disable the halt switch?", "disable"],
    ["Upgrade to the Pro plan at $30 a month?", "upgrade"], ["Overwrite the live database?", "overwrite"], ["Change the lithium dose table?", "change"],
    ["Empty the old folder?", "clear-folder"], ["Tidy the list? It can't be undone.", "tidy"], ["Restart the worker?", "restart-clear-cache"],
    ["Merge and deploy it?", "merge/deploy"], ["Restart w\u043erker?", "restart"],
  ]) {
    const n = setup();
    await n.ask(`${question}\nApproval ref: target=thing step=${step}`);
    await n.say("yes");
    assert.equal(n.count(), 0, question);
    assert.match(n.last(), /direct reply/, question);
  }
});

it("a no read before the yes it answers still stops it", async () => {
  // The yes is waiting on Telegram's copy of the question while another poll brings what he said next.
  const race = async (next: string, opts: { reply?: "ask" | "yes" | "chat" | "other"; linked?: boolean; edit?: boolean } = {}) => {
    const n = setup();
    const chat = await n.ask("Morning.");
    n.now += 1000;
    const ask = await n.ask();
    n.now += 6000;
    const from = { id: OWNER, is_bot: false }, inChat = { id: OWNER, type: "private" };
    const yes = { message_id: ask.message_id + 1, date: n.now / 1000, chat: inChat, from, text: "yes", ...(opts.linked ? { reply_to_message: ask } : {}) };
    const to = opts.reply && { ask, yes, chat, other: { ...chat, message_id: 5 } }[opts.reply];
    const later = { message_id: opts.edit ? 50 : yes.message_id + 2, date: n.now / 1000 - (opts.edit ? 60 : 0), chat: inChat, from, text: next,
      ...(to ? { reply_to_message: to } : {}), ...(opts.edit ? { edit_date: n.now / 1000 } : {}) };
    let told = 0;
    const read = (item: unknown, tell?: Parameters<typeof notarise>[5]) =>
      notarise(n.env, BOT, "getUpdates", JSON.stringify({ ok: true, result: [item] }), n.now + 2000, tell);
    if (opts.linked) await read({ update_id: 2, message: later });   // fetched out of order
    await read({ update_id: 1, message: yes }, async (_chat, replyTo, text) => {
      if (told++ === 0 && !opts.linked) await read(opts.edit ? { update_id: 2, edited_message: later } : { update_id: 2, message: later });
      return { message_id: 900 + told, text, reply_to_message: n.sent.get(replyTo) };
    });
    return n.count();
  };
  for (const no of ["no", "stop", "not that one", "wait, don't", "\u{1F44E}", "PR 13 instead"]) {
    assert.equal(await race(no), 0, no);
    assert.equal(await race(no, { reply: "ask" }), 0, `${no}, as a reply to the question`);
    assert.equal(await race(no, { reply: "yes" }), 0, `${no}, as a reply to his yes`);
    assert.equal(await race(no, { reply: "ask", linked: true }), 0, `${no}, after a yes sent as a Reply`);
  }
  assert.equal(await race("no", { reply: "chat" }), 0, "under another message");
  assert.equal(await race("no", { edit: true }), 0, "an earlier message edited into a no");
  assert.equal(await race("no", { linked: true }), 0, "no without Reply after a yes with one");
  for (const fine of ["thanks", "yes", "\u{1F44D}"]) assert.equal(await race(fine), 1, fine);
  assert.equal(await race("interesting", { reply: "chat" }), 1, "about something else");
});

it("with the setting off, every yes needs a Reply", async () => {
  for (const setting of [undefined, "", "off", "on", "ON "]) {
    const n = setup();
    n.env.NOTARY_YES_WITHOUT_REPLY = setting;
    const ask = await n.ask();
    await n.say("yes");
    assert.equal(n.count(), 0, String(setting));
    assert.match(n.last(), /reply directly to the question/);
    await n.say("yes", ask);
    assert.equal(n.count(), 1, String(setting));
  }
});

it("a yes that names some of a step's words must name them all", () => {
  for (const [text, step, target, part] of [
    ["yes restart it", "restart-clear-cache", "worker", true], ["yes merge PR 12", "merge/deploy", "PR 12", true],
    ["yes merge", "merge,deploy", "PR 12", true], ["yes restart web", "restart", "web,worker", true],
    ["yes restart and clear cache", "restart-clear-cache", "worker", false], ["yes", "restart-clear-cache", "worker", false],
    ["yes merge it", "merge-pr", "PR 12", false], ["yes restart it", "restart-worker", "worker", false],
    ["yes, restarting and clearing cache", "restart-clear-cache", "worker", false], ["yes, restarting it", "restart-clear-cache", "worker", true],
    ["yes, turning it off", "turn-off", "worker", false], ["yes, go ahead", "go-live", "worker", false],
    ["yes, restart web-and-web-worker", "restart", "web-and-web-worker", false], ["yes, restart web-worker", "restart", "web-and-web-worker", true],
    ["yes apply them", "apply recommendations", "audit", false], ["yes merge PR 12", "merge", "ai-rules#12", false],
  ] as const) assert.equal(namesOnlyPart(text, { step, target }), part, `${text} / ${step} / ${target}`);
});

it("a yes needs no Reply only for a few everyday steps, asked in words that name nothing else", () => {
  for (const [target, step, question] of [["docling-worker", "restart", "Restart the docling worker on the VM?"], ["BigSimmo/demo-app#12", "merge", "Merge PR 12?"],
    ["demo-api", "deploy", "Shall I deploy demo-api now?"]]) assert.equal(needsReply({ target, step, question }), false, question);
  for (const [target, step, question] of [["snapshot-pruner", "install", "Install snapshot-pruner?"], ["insulin-chart", "merge", "Merge it?"], ["bitlocker", "install", "Install bitlocker?"], ["old-images", "prune", "Prune old-images?"], ["draft", "discard", "Discard the draft?"], ["usb", "format", "Format the usb?"],
    ["records", "clear", "Clear the records?"], ["worker", "deploy", "Move the worker to the paid tier?"], ["insulin-table", "update", "Update the insulin-table?"],
    ["worker", "run", "Run the worker?"], ["worker", "fix", "Fix the worker?"], ["worker", "apply", "Apply it to the worker?"], ["worker", "update", "Update the worker?"],
    ["halt-switch", "disable", "Disable halt-switch?"], ["old-backups", "remove", "Remove old-backups?"], ["patient-filter", "deploy", "Deploy patient-filter?"],
    ["worker", "restart", "Restart the worker? It then clears old records."]]) assert.equal(needsReply({ target, step, question }), true, question);
});

it("an ask that needs a Reply isn't answered without one, even when he names it", async () => {
  for (const [target, step] of [["halt-switch", "disable"], ["old-backups", "remove"]]) {
    const n = setup();
    const ask = await n.ask(`${step} ${target}?\nApproval ref: target=${target} step=${step}`);
    await n.say(`yes, ${step} ${target}`);
    assert.equal(n.count(), 0, target);
    await n.say(`yes, ${step} ${target}`, ask);
    assert.equal(n.count(), 1, `${target}, as a Reply`);
  }
});

it("leave it is a stop on its own, and not in a longer sentence about something else", () => {
  for (const t of ["leave it", "Leave it for now", "please leave it", "ok leave it", "no leave it"]) assert.equal(meansStop(t), true, t);
  for (const t of ["leave it running", "leave it with me", "leave it to the agent and carry on", "yes"]) assert.equal(meansStop(t), false, t);
});

// Josh, 1 Jan 2027 01:24 AWST: "Any approval that names a medicine, my clinical library or a safety system must always need Reply."
const LIVE_TARGETS = /"NOTARY_YES_WITHOUT_REPLY": "([^"]*)"/.exec(readFileSync(new URL("../notary/wrangler.jsonc", import.meta.url), "utf8"))![1];
const STEPS = ["merge", "land", "ship", "deploy", "release", "install", "restart"];
it("with the live setting a yes without Reply reaches only the listed targets, whatever the step", async () => {
  for (const target of ["yarn#12", "BigSimmo/yarn#12"]) {
    const n = setup();
    n.env.NOTARY_YES_WITHOUT_REPLY = LIVE_TARGETS;
    await n.ask(`Deploy ${target}?\nApproval ref: target=${target} step=deploy`);
    await n.say("yes");
    assert.equal(n.count(), 1, target);
  }
  const kept = ["hub", "edge-hub", "docling-worker", "telegram-bots", "clozapine-page", "cariprazine", "acuphase", "ramipril", "made-up-medicine", "library-upload", "knowledge-base", "flowcharts", "ocr-pages", "clinical-rag-mcp#12",
    "gateway", "medications#3", "psychsift#4", "agent-estate#5", "ai-rules#6", "edge-platform#7", "kill-switch", "pii-detector", "WinDefend", "firewall", "watchdog",
    "dead-man-switch", "sandbox", "notary", "paperclip", "on", "off", "yarn#", "yarn#0", "yarn", "other/yarn#12", "yarn#12x", "hub-notary", "hub/library"];
  for (const target of kept) for (const step of STEPS) assert.equal(plainTarget(LIVE_TARGETS, target), false, `${step} ${target}`);
  for (const target of ["cariprazine", "ocr-pages", "watchdog", "gateway"]) {
    const n = setup();
    n.env.NOTARY_YES_WITHOUT_REPLY = LIVE_TARGETS;
    const ask = await n.ask(`Deploy ${target}?\nApproval ref: target=${target} step=deploy`);
    await n.say("yes");
    assert.equal(n.count(), 0, target);
    await n.say(`yes, deploy ${target}`);
    assert.equal(n.count(), 0, `${target}, named`);
    await n.say("yes", ask);
    assert.equal(n.count(), 1, `${target}, as a Reply`);
  }
});

it("a listed target can't carry a kept name in its question", () => {
  for (const question of ["Deploy the hub with the clozapine page?", "Deploy the hub and the watchdog?", "Deploy the hub library?"])
    assert.equal(needsReply({ target: "hub", step: "deploy", question }), true, question);
});
