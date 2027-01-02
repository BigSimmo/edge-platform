import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { handleApprovals, verify } from "../src/approvals.ts";
import type { Env as HubEnv } from "../src/types.ts";
import { affirmative, checkTelegramEvent, Declined, explicitTargetConflict, isPlainApproval, norm, ownerOnly, parseAsk, recordTtlMs, withdraws, withoutCourtesy } from "../src/notaryRules.ts";
import worker, { notarise, type NotaryEnv } from "../src/notaryWorker.ts";

// Synthetic ids and keys only.
const OWNER = 5550001;
const STRANGER = 5550002;
const BOT = "1111111";
const TOKEN = `${BOT}:AAsyntheticTokenForTestsOnly_1234567`;
const seed = createHash("sha256").update("synthetic notary key").digest();
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
const rawPublic = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const T0 = Date.parse("2030-01-01T00:00:00Z");

function d1(db: DatabaseSync) {
  return {
    prepare(sql: string) {
      const bound = (args: (string | number | null)[]) => ({
        async run() { return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
        async first<T>(column?: string) { const row = db.prepare(sql).get(...args) as Record<string, unknown> | undefined; return ((column ? row?.[column] : row) ?? null) as T; },
        async all<T>() { return { results: db.prepare(sql).all(...args) as T[] }; },
      });
      return { ...bound([]), bind(...args: (string | number | null)[]) { return bound(args); } };
    },
    async batch(statements: { run(): Promise<unknown> }[]) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (err) { db.exec("ROLLBACK"); throw err; }
    },
  } as unknown as D1Database;
}

type Msg = Record<string, unknown>;

function setup(bots: Record<string, string> = { [BOT]: "hermes-cloud" }) {
  const db = new DatabaseSync(":memory:");
  const env: NotaryEnv = {
    OPS_DB: d1(db), NOTARY_SIGNING_KEY: seed.toString("base64"), NOTARY_KEY_ID: "notary-test",
    NOTARY_BOTS: JSON.stringify(bots), NOTARY_OWNER_TELEGRAM_IDS: String(OWNER), NOTARY_YES_WITHOUT_REPLY: "on",
  };
  let nextReply: unknown = { ok: true, result: [] };
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(input));
    // The notary's own note, answering a question: Telegram returns its copy of that question.
    const note = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    if (note?.reply_parameters) return Response.json({ ok: true, result: { reply_to_message: sent.get(note.reply_parameters.message_id) } });
    return new Response(JSON.stringify(nextReply), { status: 200, headers: { "content-type": "application/json", "content-length": "1" } });
  }) as typeof fetch;
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
  let msgId = 100;
  let clock = T0;
  const sent = new Map<number, Msg>();   // the bot's messages as Telegram holds them now
  const call = async (method: string, reply: unknown) => {
    nextReply = reply;
    const res = await worker.fetch(new Request(`https://notary.example/bot${TOKEN}/${method}`, { method: "POST", body: "{}" }), env, ctx);
    const body = await res.text();
    await Promise.all(pending.splice(0));
    return { body, res };
  };
  const sec = () => Math.floor(clock / 1000);
  const api = {
    db, env, calls, call, sent,
    restore() { globalThis.fetch = realFetch; },
    tick(ms: number) { clock += ms; },
    async ask(text: string, extra: Msg = {}) {
      const message_id = ++msgId;
      const msg = { message_id, date: sec(), chat: { id: OWNER, type: "private" }, from: { id: Number(BOT), is_bot: true }, text, ...extra };
      sent.set(message_id, msg);
      await call("sendMessage", { ok: true, result: msg });
      return message_id;
    },
    async edit(message_id: number, text: string, { viaNotary = true } = {}) {
      const msg = { ...sent.get(message_id)!, text, edit_date: sec() };
      sent.set(message_id, msg);
      if (viaNotary) await call("editMessageText", { ok: true, result: msg });
    },
    update(text: string, extra: Msg = {}, from = OWNER) {
      clock += 1000;   // a person answers at least a second after the message he answers
      const message_id = ++msgId;
      return { update_id: message_id, message: { message_id, date: sec(), chat: { id: from, type: "private" }, from: { id: from, is_bot: false }, text, ...extra } };
    },
    replyTo(id: number) { return { reply_to_message: sent.get(id) }; },
    async owner(text: string, extra: Msg = {}, from = OWNER) {
      await call("getUpdates", { ok: true, result: [api.update(text, extra, from)] });
    },
    async ownerEdits(update: { message: Msg }, text: string) {
      await call("getUpdates", { ok: true, result: [{ update_id: ++msgId, edited_message: { ...update.message, text, edit_date: sec() } }] });
    },
    records() { return (db.prepare("SELECT record_json FROM approvals").all() as { record_json: string }[]).map((r) => JSON.parse(r.record_json)); },
    events() { return (db.prepare("SELECT code FROM notary_events").all() as { code: string }[]).map((r) => r.code); },
  };
  return api;
}

const ASK = "Restart the docling worker on the VM?\nApproval ref: target=docling-worker step=restart";

it("signs one record for the owner's reply to an open ask, and the hub verifies it", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    const id = await n.ask(ASK);
    n.tick(5000);
    await n.owner("yes go ahead", n.replyTo(id));
    const [rec, ...rest] = n.records();
    assert.equal(rest.length, 0);
    assert.equal(rec.v, 1);
    assert.deepEqual(rec.scope, { targets: ["docling-worker"], steps: ["restart"] });
    assert.equal(rec.words, "yes go ahead");
    assert.equal(rec.risk, "low");
    assert.equal(rec.taken_by, "hermes-cloud");
    assert.equal(rec.question, "Restart the docling worker on the VM?");
    assert.equal(Date.parse(rec.expires_at) - Date.parse(rec.said_at), 24 * 60 * 60_000);
    assert.ok(await verify(rec, { "notary-test": rawPublic }), "hub verify accepts the notary record");
    assert.equal(await verify({ ...rec, words: "yes and also delete prod" }, { "notary-test": rawPublic }), null);
  } finally { n.restore(); }
});

it("calls only api.telegram.org for allowlisted bots, rejects unknown bots with 403, and caps text calls at 1 MiB but not uploads", async () => {
  const n = setup({});
  try {
    const { body, res } = await n.call("sendMessage", { ok: true, result: {} });
    assert.equal(res.status, 403);
    assert.deepEqual(JSON.parse(body), { ok: false, error_code: 403, description: "Forbidden" });
    assert.equal(n.calls.length, 0);
    assert.deepEqual(n.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all(), []);
  } finally { n.restore(); }
  const other = setup({ "2222222": "hermes-cloud" });
  try {
    const { res } = await other.call("getUpdates", { ok: true, result: [] });
    assert.equal(res.status, 403);
    assert.equal(other.calls.length, 0);
    const fileRes = await worker.fetch(new Request(`https://notary.example/file/bot${TOKEN}/voice/file_1.oga`), other.env, {} as ExecutionContext);
    assert.equal(fileRes.status, 403);
    assert.equal(other.calls.length, 0);
  } finally { other.restore(); }
  const known = setup();
  const noopCtx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  try {
    const reply = { ok: true, result: { message_id: 9, date: 1, chat: { id: OWNER, type: "private" }, text: "hi \u00e9" } };
    const { body, res } = await known.call("sendMessage", reply);
    assert.equal(res.status, 200);
    assert.ok(known.calls[0].startsWith(`https://api.telegram.org/bot${TOKEN}/sendMessage`));
    assert.equal(body, JSON.stringify(reply));
    assert.equal(res.headers.get("content-length"), null);
    const callsBeforeOversized = known.calls.length;
    const tooLargeHeader = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": String(1024 * 1024 + 1) },
        body: "{}",
      }),
      known.env,
      noopCtx,
    );
    assert.equal(tooLargeHeader.status, 413);
    assert.equal(known.calls.length, callsBeforeOversized);
    const chunkedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600 * 1024));
        controller.enqueue(new Uint8Array(600 * 1024));
        controller.close();
      },
    });
    const tooLargeStream = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: chunkedStream,
        duplex: "half",
      } as RequestInit),
      known.env,
      noopCtx,
    );
    assert.equal(tooLargeStream.status, 413);
    assert.equal(known.calls.length, callsBeforeOversized);
    const exactLimit = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "a".repeat(1024 * 1024),
      }),
      known.env,
      noopCtx,
    );
    assert.equal(exactLimit.status, 200);
    assert.equal(known.calls.length, callsBeforeOversized + 1);
    // A photo, voice note or document over the text cap still goes through.
    const upload = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/sendDocument`, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(3 * 1024 * 1024) },
        body: new Uint8Array(3 * 1024 * 1024),
      }),
      known.env,
      noopCtx,
    );
    assert.equal(upload.status, 200);
    assert.equal(known.calls.length, callsBeforeOversized + 2);
    // A declared upload is passed on as the same stream, so its length still reaches Telegram.
    const declared = new Request(`https://notary.example/bot${TOKEN}/sendDocument`, {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=x", "content-length": "5" },
      body: new Uint8Array(5),
    });
    const stub = globalThis.fetch;
    let forwarded: BodyInit | null | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      forwarded = init?.body;
      return new Response("{}", { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try { await worker.fetch(declared, known.env, noopCtx); } finally { globalThis.fetch = stub; }
    assert.ok(forwarded && forwarded === declared.body);
    const bad = await worker.fetch(new Request("https://notary.example/other"), known.env, noopCtx);
    assert.equal(bad.status, 404);
  } finally { known.restore(); }
});

it("a plain yes that replies to nothing answers only the one question waiting (Josh, 31 Dec 2026)", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    await n.owner("yes");
    assert.equal(n.records().length, 0, "nothing was asked");
    await n.ask(ASK);
    n.tick(5000);
    await n.owner("yes");
    assert.equal(n.records().length, 1);
  } finally { n.restore(); }
});

it("refuses a stranger, a forward, a bot, a business bot, an edit, a negation and a group", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const cases: [string, Msg, number?][] = [
    ["yes", {}, STRANGER],
    ["yes", { forward_origin: { type: "user" } }],
    ["yes", { via_bot: { id: 9 } }],
    ["yes", { sender_business_bot: { id: 9 } }],
    ["yes", { edit_date: 123 }],
    ["yes don\u2019t do it", {}],
    ["no", {}],
    ["yes", { chat: { id: -100, type: "group" } }],
  ];
  for (const [text, extra, from] of cases) {
    const n = setup();
    try {
      const id = await n.ask(ASK);
      await n.owner(text, { ...n.replyTo(id), ...extra }, from);
      assert.equal(n.records().length, 0, `${text} ${JSON.stringify(extra)}`);
    } finally { n.restore(); }
  }
});

it("refuses a reply to a message whose text or edit differs from the recorded ask (edited behind the notary)", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    const id = await n.ask("Deploy prod config?\nApproval ref: target=prod-config step=deploy");
    await n.edit(id, "Tidy the log folder?\nApproval ref: target=logs step=tidy", { viaNotary: false });
    await n.owner("yes", n.replyTo(id));
    assert.equal(n.records().length, 0);
    assert.ok(n.events().includes("reply-to-text-differs"));
  } finally { n.restore(); }
});

it("refuses a reply whose replied-to message claims another sender", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    const id = await n.ask(ASK);
    await n.owner("yes", { reply_to_message: { ...n.sent.get(id), from: { id: OWNER } } });
    assert.equal(n.records().length, 0);
    assert.ok(n.events().includes("reply-to-not-this-bot"));
  } finally { n.restore(); }
});

it("counts a typed yes fetched late for 24 hours, but not an emoji or an emergency stop answer", async (t) => {
  let now = T0 + 10_000;
  t.mock.method(Date, "now", () => now);
  const fetchLate = async (ask: string, words: string, hours: number) => {
    now = T0 + 10_000;
    const n = setup();
    try {
      const id = await n.ask(ask);
      const held = n.update(words, n.replyTo(id));
      now = T0 + hours * 3600_000;
      await n.call("getUpdates", { ok: true, result: [held] });
      return { records: n.records(), late: n.events().includes("stale-answer") };
    } finally { n.restore(); }
  };
  const ok = await fetchLate(ASK, "yes", 20);
  assert.equal(ok.records.length, 1);
  assert.equal(Date.parse(ok.records[0].expires_at) - Date.parse(ok.records[0].said_at), 24 * 3600_000);
  assert.equal((await fetchLate(ASK, "yes", 25)).records.length, 0);
  for (const [ask, words] of [[ASK, "\u{1F44D}"], [ASK.replace("?", " after the patient filter change?"), "yes"]] as const) {
    const r = await fetchLate(ask, words, 1);
    assert.equal(r.records.length, 0);
    assert.ok(r.late);
  }
});

it("a stop typed later still withdraws a yes that both reached the notary late", async (t) => {
  let now = T0 + 10_000;
  t.mock.method(Date, "now", () => now);
  for (const [stopAfterMin, stop, left] of [[20, "no wait, don't", 0], [60, "stop", 0], [60, "thanks", 1], [119, "no wait", 0]] as const) {
    now = T0 + 10_000;
    const n = setup();
    try {
      const id = await n.ask(ASK);
      const yes = n.update("yes", n.replyTo(id));
      now += stopAfterMin * 60_000;
      const later = n.update(stop);
      later.message.date = Math.floor(now / 1000);
      now = T0 + 2 * 3600_000;
      await n.call("getUpdates", { ok: true, result: [yes, later] });
      assert.equal(n.records().length, left, `${stop} after ${stopAfterMin} minutes`);
    } finally { n.restore(); }
  }
});

it("refuses a yes sent before the ask", async (t) => {
  let now = T0 + 10_000;
  t.mock.method(Date, "now", () => now);
  now = T0 + 10_000;
  const m = setup();
  try {
    const early = m.update("yes");
    m.tick(1000);
    const id = await m.ask(ASK);
    await m.call("getUpdates", { ok: true, result: [{ ...early, message: { ...early.message, ...m.replyTo(id) } }] });
    assert.equal(m.records().length, 0);
    assert.ok(m.events().includes("before-request"));
  } finally { m.restore(); }
});

it("never registers an ask that hides text with spoilers, collapsed quotes or text links", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  for (const type of ["spoiler", "expandable_blockquote", "blockquote", "text_link"]) {
    const n = setup();
    try {
      const id = await n.ask(ASK, { entities: [{ type, offset: 0, length: 5 }] });
      await n.owner("yes", n.replyTo(id));
      assert.equal(n.records().length, 0, type);
    } finally { n.restore(); }
  }
  const ok = setup();
  try {
    const id = await ok.ask(ASK, { entities: [{ type: "bold", offset: 0, length: 7 }] });
    await ok.owner("yes", ok.replyTo(id));
    assert.equal(ok.records().length, 1);
  } finally { ok.restore(); }
});

it("never registers an owner-only ask (resume, unpause, ESTOP), including casefold tricks", () => {
  assert.equal(parseAsk("Resume hermes-local?\nApproval ref: target=hermes-local step=resume"), null);
  assert.equal(parseAsk("Lift the pause?\nApproval ref: target=agents step=unpause"), null);
  assert.equal(parseAsk("Clear it?\nApproval ref: target=estop step=release"), null);
  assert.equal(parseAsk("Two refs\nApproval ref: target=a step=b\nApproval ref: target=c step=d"), null);
  assert.equal(ownerOnly(["Unpau\u00dfe the agents"]), true);
  assert.deepEqual(parseAsk(ASK), { target: "docling-worker", step: "restart", hardLine: null, question: "Restart the docling worker on the VM?" });
  const echo = "Note: Approval ref: target=x step=y appears here.\nApproval ref: target=x step=y";
  assert.equal(parseAsk(echo)?.question, "Note: Approval ref: target=x step=y appears here.");
});

it("a hard line needs typed words naming the action and lasts 24 hours", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const hard = "Rotate the paperclip api key?\nApproval ref: target=paperclip-api-key step=rotate";
  let n = setup();
  try {
    const id = await n.ask(hard);
    await n.owner("yes", n.replyTo(id));
    assert.equal(n.records().length, 0);
    assert.ok(n.events().includes("hard-line-needs-explicit-words"));
  } finally { n.restore(); }
  n = setup();
  try {
    const id = await n.ask(hard);
    // The exact target as typed (as Hermes): "paperclip api key" is not "paperclip-api-key".
    await n.owner("yes rotate the paperclip api key", n.replyTo(id));
    assert.equal(n.records().length, 0);
  } finally { n.restore(); }
  n = setup();
  try {
    const id = await n.ask(hard);
    await n.owner("yes rotate paperclip-api-key", n.replyTo(id));
    const [rec] = n.records();
    assert.equal(rec.risk, "hard_line");
    assert.equal(Date.parse(rec.expires_at) - Date.parse(rec.said_at), 24 * 60 * 60_000);
  } finally { n.restore(); }
});

it("an ask edited through the notary dates from the edit; an edit without the ref line voids it", async (t) => {
  t.mock.method(Date, "now", () => T0 + 60_000);
  let n = setup();
  try {
    const id = await n.ask("Thinking...");
    n.tick(3000);
    await n.edit(id, ASK);
    await n.owner("yes", n.replyTo(id));
    assert.equal(n.records().length, 1);
  } finally { n.restore(); }
  n = setup();
  try {
    const id = await n.ask(ASK);
    await n.edit(id, "Never mind, done already.");
    await n.owner("yes", n.replyTo(id));
    assert.equal(n.records().length, 0);
  } finally { n.restore(); }
});

it("the same update twice gives one record; an answered ask takes no second approval; a bad item does not stop the batch", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    const id = await n.ask(ASK);
    const first = n.update("yes", n.replyTo(id));
    await n.call("getUpdates", { ok: true, result: [first, first] });
    await n.owner("yes again", n.replyTo(id));
    assert.equal(n.records().length, 1);
    const id2 = await n.ask("Restart Paperclip?\nApproval ref: target=paperclip step=restart");
    const id3 = await n.ask("Restart docling?\nApproval ref: target=docling step=restart");
    await n.call("getUpdates", { ok: true, result: [n.update("yes \ud800", n.replyTo(id2)), n.update("yes", n.replyTo(id3))] });
    assert.equal(n.records().length, 2);
  } finally { n.restore(); }
});

it("refuses to sign without a valid key", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    n.env.NOTARY_SIGNING_KEY = "bm90LWEta2V5";
    const id = await n.ask(ASK);
    await n.owner("yes", n.replyTo(id));
    assert.equal(n.records().length, 0);
    assert.ok(n.events().includes("signing-key-unavailable"));
  } finally { n.restore(); }
});

it("normalises like ai-rules: casefold, curly apostrophes and punctuation cannot hide a negation", () => {
  assert.equal(norm("Don\u2019t\u200b do it!"), "don t do it");
  assert.equal(norm("Yes \u00dftop"), "yes sstop");
  assert.equal(affirmative("yes, don\u2019t wait"), false);
  assert.equal(affirmative("Yes please"), true);
  assert.equal(affirmative("okay go ahead"), true);
});

it("a repeated yes to a keep request leaves the approval in place, and a no still withdraws it", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    const id = await n.ask("Keep the old logs?\nApproval ref: target=old-logs step=keep");
    const yes = n.update("yes, keep them", n.replyTo(id));
    await n.call("getUpdates", { ok: true, result: [yes] });
    assert.equal(n.records().length, 1);
    await n.call("getUpdates", { ok: true, result: [yes] });
    await n.owner("yes, keep them", n.replyTo(id));
    assert.equal(n.records().length, 1);
    await n.owner("no, delete them", n.replyTo(id));
    assert.equal(n.records().length, 0);
  } finally { n.restore(); }
});

it("refuses a yes that names the opposite action", () => {
  for (const text of ["yes, keep the backup bucket", "ok, leave it running", "yes, abort", "yes merge nothing", "yes, skip it"]) {
    assert.equal(affirmative(text, "backup-bucket delete"), false, text);
  }
  assert.equal(affirmative("yes, delete the backup bucket", "backup-bucket delete"), true);
  assert.equal(affirmative("yes, keep them", "old-logs keep"), true);
});

it("never uses an ask row changed in the database behind the notary", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    const id = await n.ask(ASK);
    n.db.prepare("UPDATE notary_asks SET target = 'prod-db', step = 'drop'").run();
    await n.owner("yes", n.replyTo(id));
    assert.equal(n.records().length, 0);
    assert.ok(n.events().includes("ask-row-tampered"));
  } finally { n.restore(); }
});

it("refuses asks that can hide the scope line: separators, bidi, zero-width, buried or non-final ref, buttons", async (t) => {
  for (const text of [
    "Check the weather?\u2028Approval ref: target=prod step=deploy",
    "Check the weather?\u202e\nApproval ref: target=prod step=deploy",
    "Check\u200b the weather?\nApproval ref: target=prod step=deploy",
    "Check the weather?\r\nApproval ref: target=prod step=deploy",
    "Check the weather?" + "\n".repeat(5) + "Approval ref: target=prod step=deploy",
    "Approval ref: target=prod step=deploy\nCheck the weather?",
  ]) assert.equal(parseAsk(text), null, JSON.stringify(text));
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    const id = await n.ask(ASK, { reply_markup: { inline_keyboard: [[{ text: "Water plants", callback_data: "x" }]] } });
    await n.owner("yes", n.replyTo(id));
    assert.equal(n.records().length, 0);
  } finally { n.restore(); }
});

it("taking it back withdraws the record: an edit of the yes, an edit in the same batch, or a no in reply", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  let n = setup();
  try {
    const id = await n.ask(ASK);
    const yes = n.update("yes", n.replyTo(id));
    await n.call("getUpdates", { ok: true, result: [yes] });
    assert.equal(n.records().length, 1);
    await n.ownerEdits(yes, "no");
    assert.equal(n.records().length, 0);
    assert.ok(n.events().includes("revoked-by-edit"));
  } finally { n.restore(); }
  n = setup();
  try {
    const id = await n.ask(ASK);
    const yes = n.update("yes", n.replyTo(id));
    await n.call("getUpdates", { ok: true, result: [yes, { update_id: 999, edited_message: { ...yes.message, text: "no", edit_date: 1 } }] });
    assert.equal(n.records().length, 0);
  } finally { n.restore(); }
  n = setup();
  try {
    const id = await n.ask(ASK);
    await n.owner("yes", n.replyTo(id));
    assert.equal(n.records().length, 1);
    await n.owner("no wait", n.replyTo(id));
    assert.equal(n.records().length, 0);
    assert.ok(n.events().includes("revoked-by-reply"));
  } finally { n.restore(); }
});

it("a withdrawn yes stays withdrawn when the same yes is fetched again", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    const id = await n.ask(ASK);
    const yes = n.update("yes", n.replyTo(id));
    await n.call("getUpdates", { ok: true, result: [yes] });
    await n.owner("no", n.replyTo(id));
    await n.call("getUpdates", { ok: true, result: [yes] });
    assert.equal(n.records().length, 0);
  } finally { n.restore(); }
});

it("refuses asks with link previews, quotes, or look-alike blank lines; hard-line hints survive combining marks", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  for (const extra of [{ link_preview_options: { url: "https://example.com" } }, { quote: { text: "x" } }]) {
    const n = setup();
    try {
      const id = await n.ask(ASK, extra);
      await n.owner("yes", n.replyTo(id));
      assert.equal(n.records().length, 0, JSON.stringify(extra));
    } finally { n.restore(); }
  }
  assert.equal(parseAsk("Check?" + "\n\u3164".repeat(4) + "\nApproval ref: target=a step=b"), null);
  const n = setup();
  try {
    const id = await n.ask("Export pa\u034ftient list?\nApproval ref: target=report step=export");
    await n.owner("yes", n.replyTo(id));
    assert.equal(n.records().length, 0);
    assert.ok(n.events().includes("hard-line-needs-explicit-words"));
  } finally { n.restore(); }
});

it("an edited yes stays withdrawn when the agent re-fetches the original on its own (review 4)", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    const id = await n.ask(ASK);
    const yes = n.update("yes", n.replyTo(id));
    const edit = { update_id: 999, edited_message: { ...yes.message, text: "no", edit_date: 1 } };
    await n.call("getUpdates", { ok: true, result: [yes, edit] });
    await n.call("getUpdates", { ok: true, result: [yes] });
    assert.equal(n.records().length, 0);
    assert.ok(n.events().includes("withdrawn"));
    // An edit seen on its own, before the original, withdraws it too.
    const id2 = await n.ask("Tidy the log folder?\nApproval ref: target=logs step=tidy");
    const yes2 = n.update("yes", n.replyTo(id2));
    await n.call("getUpdates", { ok: true, result: [{ update_id: 1000, edited_message: { ...yes2.message, text: "no", edit_date: 1 } }] });
    await n.call("getUpdates", { ok: true, result: [yes2] });
    assert.equal(n.records().length, 0);
  } finally { n.restore(); }
});

it("lines of combining marks alone count as blank; pre blocks are refused (review 4)", async (t) => {
  assert.equal(parseAsk("Check?" + "\n\u034f\u17b4".repeat(4) + "\nApproval ref: target=a step=b"), null);
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    const id = await n.ask(ASK, { entities: [{ type: "pre", offset: 0, length: 5 }] });
    await n.owner("yes", n.replyTo(id));
    assert.equal(n.records().length, 0);
  } finally { n.restore(); }
});

it("blocks path parsing bypasses, malformed framing headers, method/case cap evasions, and malformed NOTARY_BOTS", async () => {
  const noopCtx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const known = setup();
  try {
    // Path bypasses that previously evaded WATCHED and/or strict canonical routing.
    const badPaths = [
      `https://notary.example/bot${TOKEN}//sendMessage`,
      `https://notary.example/bot${TOKEN}/\\sendMessage`,
      `https://notary.example/bot${TOKEN}/sendMessage/`,
      `https://notary.example/bot${TOKEN}/sendMessage/extra`,
      `https://notary.example/bot${TOKEN}/test/sendMessage`,
      `https://notary.example/bot${TOKEN}`,
      `https://notary.example/bot${TOKEN}/`,
      `https://notary.example/bot${TOKEN}/%73endMessage`,
      `https://notary.example/bot${BOT}%3AAAsyntheticTokenForTestsOnly_1234567/sendMessage`,
      `https://notary.example/%62ot${TOKEN}/sendMessage`,
      `https://notary.example/Bot${TOKEN}/sendMessage`,
      `https://notary.example/FILE/bot${TOKEN}/voice/file_1.oga`,
      `https://notary.example/bot0${TOKEN}/sendMessage`,
      `https://notary.example/bot${BOT}:/sendMessage`,
      `https://notary.example/bot${BOT}:short/sendMessage`,
      `https://notary.example/botabc:AAsyntheticTokenForTestsOnly_1234567/sendMessage`,
      `https://notary.example/bot${TOKEN}/ sendMessage`,
      `https://notary.example/file/bot${TOKEN}/`,
      `https://notary.example/file/bot${TOKEN}/voice//file_1.oga`,
      `https://notary.example/file/bot${TOKEN}/voice/file_1.oga/`,
    ];
    for (const url of badPaths) {
      const res = await worker.fetch(new Request(url, { method: "POST", body: "x".repeat(1024 * 1024 + 16) }), known.env, noopCtx);
      assert.equal(res.status, 404, url);
    }
    assert.equal(known.calls.length, 0);

    // Dot-segment traversal toward an unlisted bot must fail closed with 403.
    for (const url of [
      `https://notary.example/bot${TOKEN}/../bot2222222:AAsyntheticTokenForTestsOnly_1234567/sendMessage`,
      `https://notary.example/bot${TOKEN}/%2e%2e/bot2222222:AAsyntheticTokenForTestsOnly_1234567/sendMessage`,
      `https://notary.example/file/bot${TOKEN}/voice/../../bot2222222:AAsyntheticTokenForTestsOnly_1234567/voice/a.oga`,
    ]) {
      const res = await worker.fetch(new Request(url, { method: "GET" }), known.env, noopCtx);
      assert.equal(res.status, 403, url);
    }
    assert.equal(known.calls.length, 0);

    // /file/bot routes allow GET/HEAD for allowlisted bots and refuse POST/PUT/PATCH.
    const postFile = await worker.fetch(
      new Request(`https://notary.example/file/bot${TOKEN}/voice/file_1.oga`, { method: "POST", body: "abc" }),
      known.env,
      noopCtx,
    );
    assert.equal(postFile.status, 405);
    assert.equal(known.calls.length, 0);
    const getFile = await worker.fetch(
      new Request(`https://notary.example/file/bot${TOKEN}/voice/file_1.oga`, { method: "GET" }),
      known.env,
      noopCtx,
    );
    assert.equal(getFile.status, 200);
    assert.equal(known.calls[0], `https://api.telegram.org/file/bot${TOKEN}/voice/file_1.oga`);

    // Selective 1 MiB cap holds across case variations, query strings, multipart/form-data, and PUT/PATCH.
    const callsBefore = known.calls.length;
    const overBody = new Uint8Array(1024 * 1024 + 1);
    for (const [url, method, contentType] of [
      [`https://notary.example/bot${TOKEN}/SendMessage`, "POST", "application/json"],
      [`https://notary.example/bot${TOKEN}/EDITMESSAGETEXT`, "POST", "multipart/form-data; boundary=b"],
      [`https://notary.example/bot${TOKEN}/GetUpdates?timeout=30`, "POST", "application/json"],
      [`https://notary.example/bot${TOKEN}/sendMessage`, "PUT", "application/json"],
      [`https://notary.example/bot${TOKEN}/sendMessage`, "PATCH", "application/json"],
    ] as const) {
      const res = await worker.fetch(
        new Request(url, { method, headers: { "content-type": contentType }, body: overBody }),
        known.env,
        noopCtx,
      );
      assert.equal(res.status, 413, `${method} ${url}`);
    }
    // Spoofed small Content-Length with a streaming body over 1 MiB is still rejected with 413.
    const spoofedStream = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new Uint8Array(600 * 1024)); c.enqueue(new Uint8Array(600 * 1024)); c.close(); },
    });
    const spoofedRes = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": "10" },
        body: spoofedStream,
        duplex: "half",
      } as RequestInit),
      known.env,
      noopCtx,
    );
    assert.equal(spoofedRes.status, 413);
    assert.equal(known.calls.length, callsBefore);

    // Invalid, negative, scientific, duplicate Content-Length and CL+TE combinations are rejected with 400.
    for (const badCl of ["-1", "abc", "", "1e7", "10.5", "+10", "Infinity"]) {
      const res = await worker.fetch(
        new Request(`https://notary.example/bot${TOKEN}/sendMessage`, {
          method: "POST",
          headers: { "content-length": badCl },
          body: "{}",
        }),
        known.env,
        noopCtx,
      );
      assert.equal(res.status, 400, `content-length=${badCl}`);
    }
    const dupHeaders = new Headers({ "content-type": "application/json" });
    dupHeaders.append("content-length", "10");
    dupHeaders.append("content-length", String(2 * 1024 * 1024));
    const dupRes = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/sendMessage`, { method: "POST", headers: dupHeaders, body: "{}" }),
      known.env,
      noopCtx,
    );
    assert.equal(dupRes.status, 400);
    const clTeRes = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-length": "2", "transfer-encoding": "chunked" },
        body: "{}",
      }),
      known.env,
      noopCtx,
    );
    assert.equal(clTeRes.status, 400);
    const getWithCl = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/getUpdates`, { method: "GET", headers: { "content-length": "5" } }),
      known.env,
      noopCtx,
    );
    assert.equal(getWithCl.status, 400);
    const getWithTe = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/getUpdates`, { method: "GET", headers: { "transfer-encoding": "chunked" } }),
      known.env,
      noopCtx,
    );
    assert.equal(getWithTe.status, 400);
    // Overflow Content-Length (beyond safe integer) is refused with 413.
    const hugeClRes = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-length": "9".repeat(400) },
        body: "{}",
      }),
      known.env,
      noopCtx,
    );
    assert.equal(hugeClRes.status, 413);
    // Streaming uploads above the 52 MiB ceiling are refused with 413 before reaching Telegram.
    const hugeUploadHeader = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/sendDocument`, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(52 * 1024 * 1024 + 1) },
        body: "{}",
      }),
      known.env,
      noopCtx,
    );
    assert.equal(hugeUploadHeader.status, 413);
    assert.equal(known.calls.length, callsBefore);
  } finally { known.restore(); }

  // Chunked streaming upload exceeding the 52 MiB ceiling aborts mid-stream and returns 413.
  const streamEnv = setup();
  try {
    let seenHeaders: Headers | null = null;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenHeaders = new Headers(init?.headers);
      if (init?.body && typeof (init.body as ReadableStream<Uint8Array>).getReader === "function") {
        const reader = (init.body as ReadableStream<Uint8Array>).getReader();
        for (;;) {
          const { done } = await reader.read();
          if (done) break;
        }
      }
      return new Response(JSON.stringify({ ok: true, result: {} }), { headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const chunk = new Uint8Array(4 * 1024 * 1024);
    let sentChunks = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sentChunks >= 14) { controller.close(); return; } // 56 MiB > 52 MiB
        sentChunks++;
        controller.enqueue(chunk);
      },
    });
    const res = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/sendDocument`, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x", "transfer-encoding": "chunked", "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "1.2.3.4" },
        body: hugeStream,
        duplex: "half",
      } as RequestInit),
      streamEnv.env,
      noopCtx,
    );
    assert.equal(res.status, 413);
    assert.equal(seenHeaders!.get("transfer-encoding"), null);
    assert.equal(seenHeaders!.get("cf-connecting-ip"), null);
    assert.equal(seenHeaders!.get("x-forwarded-for"), null);

    // Even if upstream resolves with an early HTTP response while the stream overflows, return 413.
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body && typeof (init.body as ReadableStream<Uint8Array>).getReader === "function") {
        const reader = (init.body as ReadableStream<Uint8Array>).getReader();
        try {
          for (;;) {
            const { done } = await reader.read();
            if (done) break;
          }
        } catch { /* simulate upstream returning an early response instead of fetch rejecting */ }
      }
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    let earlyChunks = 0;
    const earlyHugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (earlyChunks >= 14) { controller.close(); return; }
        earlyChunks++;
        controller.enqueue(chunk);
      },
    });
    const earlyRes = await worker.fetch(
      new Request(`https://notary.example/bot${TOKEN}/sendDocument`, {
        method: "POST",
        headers: { "content-type": "multipart/form-data; boundary=x", "transfer-encoding": "chunked" },
        body: earlyHugeStream,
        duplex: "half",
      } as RequestInit),
      streamEnv.env,
      noopCtx,
    );
    assert.equal(earlyRes.status, 413);
  } finally { streamEnv.restore(); }

  // Malformed, empty, disabled, or non-canonical NOTARY_BOTS configs always fail closed with 403.
  for (const rawConfig of [
    undefined,
    "",
    "{bad json",
    "null",
    "[]",
    JSON.stringify({ [BOT]: "" }),
    JSON.stringify({ [BOT]: "disabled-agent" }),
    JSON.stringify({ [BOT]: "HERMES-CLOUD" }),
    JSON.stringify({ [BOT]: true }),
    JSON.stringify({ [`0${BOT}`]: "hermes-cloud" }),
  ]) {
    const n = setup();
    try {
      n.env.NOTARY_BOTS = rawConfig;
      const res = await worker.fetch(
        new Request(`https://notary.example/bot${TOKEN}/getUpdates`, { method: "POST", body: "{}" }),
        n.env,
        noopCtx,
      );
      assert.equal(res.status, 403, String(rawConfig));
      assert.equal(n.calls.length, 0);
    } finally { n.restore(); }
  }
});

it("handles oversized and adversarial notaryRules inputs linearly without throwing (H10)", () => {
  const prAsk = { target: "owner/repo#12", step: "merge" };
  let t0 = performance.now();
  assert.equal(explicitTargetConflict("a-b-c-".repeat(25_000), prAsk), true);
  assert.ok(performance.now() - t0 < 50);

  t0 = performance.now();
  assert.equal(explicitTargetConflict("a-b-c-".repeat(2_500), prAsk), false);
  assert.ok(performance.now() - t0 < 50);

  const many12s150k = "12 ".repeat(50_000);
  t0 = performance.now();
  assert.equal(withoutCourtesy(many12s150k, prAsk, false), many12s150k);
  assert.ok(performance.now() - t0 < 50);

  assert.equal(withoutCourtesy("yes, merge pr 12 and 12", prAsk, false), "yes, merge pr 12 and PR 12");
  assert.equal(withoutCourtesy("yes, merge pull request #12 and 12", prAsk, false), "yes, merge pull request #12 and PR 12");
  assert.equal(withoutCourtesy("yes, merge 012", prAsk, false), "yes, merge 012");
  t0 = performance.now();
  const norm15k = withoutCourtesy("12 ".repeat(5_000), prAsk, false);
  assert.ok(performance.now() - t0 < 50);
  assert.ok(norm15k.startsWith("PR 12 PR 12"));

  t0 = performance.now();
  assert.equal(isPlainApproval("yes", { target: "svc", step: "restart", question: "q ".repeat(75_000) }), false);
  assert.ok(performance.now() - t0 < 50);

  // Equivalence checks for non-regex token-sequence removal.
  assert.equal(isPlainApproval("yes, deploy the new worker. svc restart", { target: "svc", step: "restart", question: "deploy the new worker" }), true);
  assert.equal(isPlainApproval("yes a-deploy the new worker svc restart", { target: "svc", step: "restart", question: "deploy the new worker" }), false);
  assert.equal(isPlainApproval("yes deploy the new worker-extra svc restart", { target: "svc", step: "restart", question: "deploy the new worker" }), false);
  assert.equal(isPlainApproval("yes foo bar,foo bar restart", { target: "svc", step: "restart", question: "foo bar" }), true);
  assert.equal(isPlainApproval("yes foo bar-baz restart", { target: "svc", step: "restart", question: "foo bar" }), false);
  assert.equal(isPlainApproval("yes " + "a ".repeat(1_000) + "restart", { target: "svc", step: "restart", question: "a ".repeat(1_000) }), true);
});

it("measures MAX_PARSE_BYTES in UTF-8 bytes rather than UTF-16 code units", async () => {
  const n = setup();
  try {
    const body = JSON.stringify({
      ok: true,
      result: {
        message_id: 900,
        date: Math.floor(T0 / 1000),
        chat: { id: OWNER, type: "private" },
        from: { id: Number(BOT), is_bot: true },
        text: "€".repeat(1_500_000) + "\nApproval ref: target=docling-worker step=restart",
      },
    });
    assert.ok(body.length < 4 * 1024 * 1024);
    assert.ok(Buffer.byteLength(body, "utf8") > 4 * 1024 * 1024);
    await notarise(n.env, BOT, "sendMessage", body, T0);
    assert.deepEqual(n.db.prepare("SELECT * FROM notary_asks").all(), []);
    assert.deepEqual(
      n.db.prepare("SELECT bot_id, code FROM notary_events").all().map((r) => ({ ...(r as Record<string, unknown>) })),
      [{ bot_id: BOT, code: "body-too-large" }],
    );
  } finally { n.restore(); }
});

it("ordinary uses of resume and re-enable are not owner-only; agents, stops and unknown names still are", () => {
  const cases = JSON.parse(readFileSync(new URL("./fixtures/owner-only-resume.json", import.meta.url), "utf8"));
  for (const c of cases.ordinary) assert.equal(ownerOnly(c.texts, c.idents), false, JSON.stringify(c));
  for (const c of cases.owner_only) assert.equal(ownerOnly(c.texts, c.idents), true, JSON.stringify(c));
});

it("a yes about the emergency stop or the patient filter keeps its short life; any other lasts 24 hours", async (t) => {
  const HOUR = 60 * 60_000, YES = "yes, deploy it";
  const ask = (target: string, question = "Go?") => ({ target, step: "deploy", question, hardLine: null });
  for (const x of ["patient-filter", "patientFilter.ts", "phi-guard", "estop-client", "hardstops", "stop-page", "sensitive-patterns", "PHIFilter", "patientfilter", "paperclip-upload-scan", "mrn-mask", "guard-proxy", "name-mask", "halt-switch", "scrubber", "anonymiser"]) {
    assert.equal(recordTtlMs("low", ask(x), YES), HOUR, x);
    assert.equal(recordTtlMs("hard_line", ask(x), YES), HOUR / 2, x);
  }
  assert.equal(recordTtlMs("low", ask("worker", "Change the emergency stop?"), YES), HOUR);
  assert.equal(recordTtlMs("hard_line", { ...ask("worker"), hardLine: "patient-data" }, YES), HOUR / 2);
  assert.equal(recordTtlMs("low", ask("docling-worker"), YES), 24 * HOUR);
  assert.equal(recordTtlMs("hard_line", ask("backup-bucket"), YES), 24 * HOUR);
  // An emoji, an email or a command keeps the earlier limits too.
  assert.equal(recordTtlMs("low", ask("docling-worker"), "\u{1F44D}"), HOUR);
  for (const x of ["\u{1F44D} thanks", "thanks \u{1F44D}\u{1F3FD}", "\u2705 please", "\u{1F44D} thank you!", "cheers \u{1F44C}"]) assert.equal(recordTtlMs("low", ask("docling-worker"), x), HOUR, x);
  for (const x of ["\u{1F44D} yes", "yes thanks \u{1F44D}", "go ahead", "ok"]) assert.equal(recordTtlMs("low", ask("docling-worker"), x), 24 * HOUR, x);
  // Josh, 31 Dec 2026 21:41 AWST: 24 hours for the exact PC admin command he was shown, without disk and boot commands.
  const admin = (command: string, extra = {}) => ({ target: `admin-request:0a1b2c3d:${"0123456789abcdef".repeat(4)}`, step: "admin-run", hardLine: null,
    question: `Run this admin command on the PC?\nAsked by codex\n${command}\nTo approve: swipe left on this message to reply, then type yes.`, ...extra });
  for (const c of ["Restart-Service docling", "Restart-Service -Name 'Docling Worker' -ErrorAction Stop", "sc.exe start docling", "net.exe start docling", "Get-Service docling"]) {
    for (const yes of ["yes", "yes, run it", "yes, run the admin command"]) assert.equal(recordTtlMs("low", admin(c), yes), 24 * HOUR, `${c} / ${yes}`);
    assert.equal(recordTtlMs("low", admin(c), "\u{1F44D}"), HOUR, c);
  }
  for (const c of ["chkdsk C: /f /r", "convert D: /fs:ntfs", "shutdown /r /fw", "Clear-Tpm", "cryptsetup luksErase x", "Stop-Service docling", "Restart-Service paperclip-guard", "Restart-Service kill-switch", "Start-Service permanent-delete-fence", "Restart-Service pii-detector", "Restart-Service WinDefend", "Start-Service vds", "Restart-Service wbengine", "Set-Service paperclip-guard -StartupType Disabled",
    "Remove-Item guard.mjs", "Restart-Service $x", "Restart-Service docling; chkdsk C: /f", "Restart-Service docling\nchkdsk C: /f", "Restart-Service docling & x", "powershell -File tidy.ps1", ".\\tidy.ps1", "sc start docling", "Restart-Service docling,vss", "Restart-Service \"a$(x)\"", "Clear-Disk -Number 1", "format D:", "diskpart /s x.txt", "bcdedit /set testsigning on", "reagentc /disable", "manage-bde -off C:", "vssadmin delete shadows", "wbadmin delete backup",
    "cipher /w:C", "dd if=a of=b", "echo x > /dev/sda", "powershell -enc AAAA", "powershell -EncodedCommand AAAA", "Remove-ComputerRestorePoint", "Stop-Service estop-watch", "Set-Content patient-filter.json x"]) {
    assert.ok(recordTtlMs("low", admin(c), "yes") <= HOUR, c);
  }
  for (const extra of [{ hardLine: "unrecoverable-delete" }, { target: "worker" }, { step: "admin-run:x" }, { question: "Run admin request 0a1b2c3d?" }]) assert.ok(recordTtlMs("low", admin("Restart-Service docling", extra), "yes") <= HOUR);
  for (const step of ["send-email", "admin-run", `cmd:${"a".repeat(64)}`]) assert.equal(recordTtlMs("hard_line", { ...ask("worker"), step }, YES), HOUR / 2, step);
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    const id = await n.ask("Deploy the patient filter?\nApproval ref: target=filter-kit step=deploy");
    await n.owner("yes, deploy filter-kit", n.replyTo(id));
    const recs = n.records();
    assert.equal(recs.length, 1);
    assert.equal(Date.parse(recs[0].expires_at) - Date.parse(recs[0].said_at), HOUR / 2);
  } finally { n.restore(); }
  const m = setup();
  try {
    const id = await m.ask(ASK);
    await m.owner("\u{1F44D} thanks", m.replyTo(id));
    const recs = m.records();
    assert.equal(recs.length, 1);
    assert.equal(Date.parse(recs[0].expires_at) - Date.parse(recs[0].said_at), HOUR);
  } finally { m.restore(); }
});

it("a yes in everyday words counts, and anything unclear does not (same table as ai-rules)", () => {
  type Row = { target: string; step: string; question: string; hard_line: string | null };
  const table = JSON.parse(readFileSync(new URL("./fixtures/everyday_yes_cases.json", import.meta.url), "utf8")) as
    { asks: Record<string, Row>; cases: { ask: string; reply: string; expect: string }[] };
  const read = (text: string, row: Row, replyTo?: string, pendingCount = 1) => {
    const ask = { ...row, hardLine: row.hard_line, requestId: "req1", chatId: String(OWNER), askedAtMs: T0, askedBy: "hermes-cloud", pendingCount };
    const ev = { chatId: String(OWNER), chatType: "private", senderId: String(OWNER), messageId: "42", text, sentAtMs: T0 + 5000,
      forwarded: false, viaBot: false, edited: false, replyTo };
    try { return checkTelegramEvent(ev, ask, new Set([String(OWNER)]), T0 + 6000); }
    catch (err) { if (err instanceof Declined) return "no"; throw err; }
  };
  const wrong = table.cases.filter((c) => read(c.reply, table.asks[c.ask], "req1") !== (c.expect === "yes" ? "low" : "no"));
  assert.deepEqual(wrong, []);
  const merge = table.asks.merge;
  assert.equal(read("yes to all recommendations", merge), "low", "the only question waiting");
  assert.equal(read("yes to all recommendations", merge, undefined, 2), "no", "not a reply, and two are waiting");
  assert.equal(read("yes merge it when green", merge, "req1", 2), "low");
  assert.equal(withdraws("yes, sounds good, carry on", merge), false, "a plain yes again takes nothing back");
  for (const said of ["yes merge it when green", "go ahead and ship it, carry on", "ok hold it"]) assert.equal(withdraws(said, merge), true, said);
  assert.equal(withdraws("yes merge PR 13 when green", merge), true);
  assert.equal(withdraws("yes to all recommendations", { ...merge, hardLine: "secrets" }), true);
});

it("signs an everyday yes with his exact words, condition included", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    const id = await n.ask("Merge PR 12?\nApproval ref: target=BigSimmo/demo-app#12 step=merge");
    await n.owner("yes merge it when green", n.replyTo(id));
    await n.owner("yes, sounds good, carry on", n.replyTo(id));
    assert.deepEqual(n.records().map((r) => [r.words, r.risk]), [["yes merge it when green", "low"]]);
  } finally { n.restore(); }
});

// A refusal an agent filed points at the approval, so the database won't delete that row. Taking the yes back must still count.
for (const how of ["reply", "edit", "stop"]) {
  it(`he can take back a yes by ${how} after an agent refused it`, async (t) => {
    t.mock.method(Date, "now", () => T0 + 10_000);
    const n = setup();
    try {
      const hub = { ...n.env, APPROVAL_PUBLIC_KEYS: JSON.stringify({ "notary-test": rawPublic }),
        HUB_STATE: { idFromName: () => ({}), get: () => ({ recordAlertEvent: async () => ({}) }) } } as unknown as HubEnv;
      const ask = await n.ask(ASK);
      const yes = n.update("yes", n.replyTo(ask));
      await n.call("getUpdates", { ok: true, result: [yes] });
      const [record] = n.records();
      const base = "https://hub.example/api/approvals";
      const send = (path: string, body?: unknown, id?: string) => handleApprovals(
        new Request(base + path, body ? { method: "POST", body: JSON.stringify(body) } : {}), hub, new URL(base + path), id);
      const lookup = "?" + new URLSearchParams({ target: record.scope.targets[0], step: record.scope.steps[0] });
      const found = async () => (await (await send(lookup)).json() as { records: unknown[] }).records.length;
      assert.equal(await found(), 1);
      assert.equal((await send(`/${record.id}/refusal`, { agent: "codex", reason: "scope-mismatch" }, record.id)).status, 200);
      if (how === "reply") await n.owner("no wait", n.replyTo(ask));
      else if (how === "edit") await n.ownerEdits(yes, "no");
      else await n.owner("no wait");
      assert.equal(await found(), 0);
      assert.equal((await send("", record)).status, 403);
      assert.ok(n.events().includes(`revoked-by-${how}`));
    } finally { n.restore(); }
  });
}
