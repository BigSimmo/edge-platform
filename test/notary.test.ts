import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { verify } from "../src/approvals.ts";
import { affirmative, norm, ownerOnly, parseAsk } from "../src/notaryRules.ts";
import worker, { type NotaryEnv } from "../src/notaryWorker.ts";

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
    NOTARY_BOTS: JSON.stringify(bots), NOTARY_OWNER_TELEGRAM_IDS: String(OWNER),
  };
  let nextReply: unknown = { ok: true, result: [] };
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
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
    assert.equal(Date.parse(rec.expires_at) - Date.parse(rec.said_at), 60 * 60_000);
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
    const bad = await worker.fetch(new Request("https://notary.example/other"), known.env, noopCtx);
    assert.equal(bad.status, 404);
  } finally { known.restore(); }
});

it("a plain yes that replies to nothing is never signed (it could belong to anything)", async (t) => {
  t.mock.method(Date, "now", () => T0 + 10_000);
  const n = setup();
  try {
    await n.ask(ASK);
    await n.owner("yes");
    assert.equal(n.records().length, 0);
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

it("refuses an old yes the agent held back, and a yes sent before the ask", async (t) => {
  let now = T0 + 10_000;
  t.mock.method(Date, "now", () => now);
  const n = setup();
  try {
    const id = await n.ask(ASK);
    const held = n.update("yes", n.replyTo(id));
    now = T0 + 20 * 3600_000;
    await n.call("getUpdates", { ok: true, result: [held] });
    assert.equal(n.records().length, 0);
    assert.ok(n.events().includes("stale-answer"));
  } finally { n.restore(); }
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

it("a hard line needs typed words naming the action and lasts 30 minutes", async (t) => {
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
    assert.equal(Date.parse(rec.expires_at) - Date.parse(rec.said_at), 30 * 60_000);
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
