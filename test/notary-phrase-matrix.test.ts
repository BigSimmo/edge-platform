import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { checkTelegramEvent, Declined, explicitTargetConflict, meansStop, meantYes, onlyCourtesy, withdraws, type Ask, type OwnerEvent } from "../src/notaryRules.ts";
import worker, { type NotaryEnv } from "../src/notaryWorker.ts";

const MATRIX = JSON.parse(readFileSync(new URL("./fixtures/approval-phrase-matrix.json", import.meta.url), "utf8"));
const NOW_MS = Date.parse("2026-12-19T10:30:00Z");

function makeD1(db: DatabaseSync) {
  return {
    prepare(sql: string) {
      const bound = (args: (string | number | null)[]) => ({
        async run() { return { meta: { changes: Number(db.prepare(sql).run(...args).changes) } }; },
        async first<T>(col?: string) {
          const row = db.prepare(sql).get(...args) as Record<string, unknown> | undefined;
          return ((col ? row?.[col] : row) ?? null) as T;
        },
        async all<T>() { return { results: db.prepare(sql).all(...args) as T[] }; },
      });
      return { ...bound([]), bind(...args: (string | number | null)[]) { return bound(args); } };
    },
    async batch(stmts: { run(): Promise<unknown> }[]) {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (err) { db.exec("ROLLBACK"); throw err; }
    },
  } as unknown as D1Database;
}

/** The notary answers a question itself before signing a yes typed without Reply; Telegram returns its copy of that question. */
function telegramCopy(shown: Map<number, unknown>, init?: RequestInit): Response | null {
  const note = typeof init?.body === "string" ? JSON.parse(init.body) : null;
  return note?.reply_parameters ? Response.json({ ok: true, result: { reply_to_message: shown.get(note.reply_parameters.message_id) } }) : null;
}

it("passes the shared approval phrase matrix identically to ai-rules", () => {
  const owner = String(MATRIX.synthetic_owner_id);
  const owners = new Set([owner]);
  const base = MATRIX.base_request;
  for (let i = 0; i < MATRIX.cases.length; i++) {
    const c = MATRIX.cases[i];
    const askedAtMs = c.expired ? NOW_MS - 2 * 3600_000 : NOW_MS - 2 * 60_000;
    const sentAtMs = NOW_MS + (c.sent_offset_s ?? -60) * 1000;
    const ask: Ask = {
      requestId: base.request_id,
      chatId: owner,
      askedAtMs,
      target: c.target ?? base.target,
      step: c.step ?? base.step,
      question: c.question ?? base.question,
      askedBy: "hermes-cloud",
      hardLine: c.hard_line ?? base.hard_line,
      ...(c.expired ? { expiresAtMs: NOW_MS - 5 * 60_000 } : {}),
      ...(c.pending_count !== undefined ? { pendingCount: c.pending_count } : {}),
      ...(c.action_digest !== undefined ? { actionDigest: c.action_digest } : {}),
      ...(c.expected_digest !== undefined ? { expectedDigest: c.expected_digest } : {}),
    };
    const ev: OwnerEvent = {
      chatId: c.chat_id ?? owner,
      chatType: "private",
      senderId: c.sender_id ?? owner,
      messageId: `m-${i}`,
      text: c.text,
      sentAtMs,
      forwarded: Boolean(c.forwarded),
      viaBot: Boolean(c.via_bot),
      edited: Boolean(c.edited),
      inbound: c.inbound ?? true,
      replyTo: c.reply_to ?? "",
    };
    if (c.expect === "accept") {
      assert.equal(checkTelegramEvent(ev, ask, owners, NOW_MS), c.risk, c.id);
    } else {
      assert.throws(() => checkTelegramEvent(ev, ask, owners, NOW_MS), (err: unknown) => err instanceof Declined, c.id);
    }
  }
});

it("drives unlinked refusal and direct-reply target-mismatch matrix cases through notaryWorker intake", async (t) => {
  t.mock.method(Date, "now", () => NOW_MS);
  const owner = Number(MATRIX.synthetic_owner_id);
  const bot = "1111111";
  const token = `${bot}:AAsyntheticTokenForTestsOnly_1234567`;
  const seed = createHash("sha256").update("synthetic matrix notary key").digest().toString("base64");
  const base = MATRIX.base_request;
  const intakeIds = new Set([
    "accept-please-merge-pr12-named",
    "accept-yes-restart-named",
    "accept-i-approve-only-one-waiting",
    "accept-bare-yes-only-one-waiting",
    "refuse-two-pending-generic-step",
    "refuse-direct-reply-wrong-pr",
    "refuse-direct-reply-extra-pr",
    "accept-direct-reply-matching-repo-pr",
    "refuse-direct-reply-wrong-repo-same-pr",
    "refuse-direct-reply-wrong-owner-same-repo-pr",
    "refuse-direct-reply-repo-qualified-on-unqualified-req",
    "accept-direct-reply-matching-pr-url",
    "refuse-direct-reply-wrong-pr-url-repo",
    "refuse-direct-reply-wrong-pr-url-number",
    "refuse-direct-reply-autolink-wrong-pr",
    "accept-direct-reply-autolink-matching-pr",
    "accept-direct-reply-schemeless-pr-url",
    "refuse-direct-reply-schemeless-wrong-pr",
    "refuse-direct-reply-schemeless-wrong-repo",
    "refuse-direct-reply-ambiguous-link",
    "refuse-direct-reply-ambiguous-pr-word",
    "refuse-same-verb-different-target",
    "refuse-generic-step-single-pending",
    "refuse-shared-question-words-without-target",
    "refuse-hardline-target-only",
    "refuse-hardline-wrong-operation",
    "refuse-hardline-verb-only-inside-target",
    "refuse-hardline-placeholder-step",
    "refuse-hardline-normalized-placeholder-step",
    "refuse-hardline-placeholder-combo-step",
    "accept-hardline-operation-and-target",
    "refuse-hardline-bare-yes",
    "refuse-hardline-i-approve",
    "accept-hardline-named",
    "refuse-hardline-question-words-only",
  ]);
  const realFetch = globalThis.fetch;
  try {
    for (let i = 0; i < MATRIX.cases.length; i++) {
      const c = MATRIX.cases[i];
      if (!intakeIds.has(c.id)) continue;
      const db = new DatabaseSync(":memory:");
      const env: NotaryEnv = {
        OPS_DB: makeD1(db),
        NOTARY_SIGNING_KEY: seed,
        NOTARY_KEY_ID: "notary-matrix",
        NOTARY_BOTS: JSON.stringify({ [bot]: "hermes-cloud" }),
        NOTARY_OWNER_TELEGRAM_IDS: String(owner), NOTARY_YES_WITHOUT_REPLY: "on",
      };
      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
      let nextReply: unknown = { ok: true, result: [] };
      const shown = new Map<number, unknown>();
      globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => telegramCopy(shown, init) ?? new Response(JSON.stringify(nextReply), {
        status: 200, headers: { "content-type": "application/json", "content-length": "1" },
      })) as typeof fetch;
      const call = async (method: string, reply: unknown) => {
        nextReply = reply;
        const seen = (reply as { result?: { message_id?: number } }).result;
        if (seen?.message_id) shown.set(seen.message_id, seen);
        const res = await worker.fetch(new Request(`https://notary.example/bot${token}/${method}`, { method: "POST", body: "{}" }), env, ctx);
        await res.text();
        await Promise.all(pending.splice(0));
      };
      const target = String(c.target ?? base.target);
      const step = c.step ?? base.step;
      const question = c.question ?? base.question;
      const hardSuffix = c.hard_line ? ` hard=${c.hard_line}` : "";
      const askMsg = {
        message_id: 10,
        date: Math.floor((NOW_MS - 120_000) / 1000),
        chat: { id: owner, type: "private" },
        from: { id: Number(bot), is_bot: true },
        text: `${question}\nApproval ref: target=${target} step=${step}${hardSuffix}`,
      };
      await call("sendMessage", { ok: true, result: askMsg });
      if (c.pending_count === 2) {
        const ask2 = {
          message_id: 11,
          date: Math.floor((NOW_MS - 120_000) / 1000),
          chat: { id: owner, type: "private" },
          from: { id: Number(bot), is_bot: true },
          text: "Merge PR 13?\nApproval ref: target=pr-13 step=merge",
        };
        await call("sendMessage", { ok: true, result: ask2 });
      }
      const msg: Record<string, unknown> = {
        message_id: 11 + (c.pending_count === 2 ? 1 : 0),   // straight after the last question
        date: Math.floor((NOW_MS - 60_000) / 1000),
        chat: { id: owner, type: "private" },
        from: { id: owner, is_bot: false },
        text: c.text,
      };
      if (c.reply_to === "req1") msg.reply_to_message = askMsg;
      await call("getUpdates", { ok: true, result: [{ update_id: 500 + i, message: msg }] });
      const rows = db.prepare("SELECT record_json FROM approvals").all() as { record_json: string }[];
      // Typed without Reply, an answer binds only to the one ask waiting, and never to a hard line.
      if (c.expect === "accept" && (c.reply_to === "req1" || c.risk === "low")) {
        assert.equal(rows.length, 1, c.id);
      } else {
        assert.equal(rows.length, 0, c.id);
      }
    }
    // Free-text PR mention inside question must NOT authorize replying for that PR when authoritative target differs.
    const db = new DatabaseSync(":memory:");
    const env: NotaryEnv = {
      OPS_DB: makeD1(db),
      NOTARY_SIGNING_KEY: seed,
      NOTARY_KEY_ID: "notary-matrix",
      NOTARY_BOTS: JSON.stringify({ [bot]: "hermes-cloud" }),
      NOTARY_OWNER_TELEGRAM_IDS: String(owner), NOTARY_YES_WITHOUT_REPLY: "on",
    };
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
    let nextReply: unknown = { ok: true, result: [] };
    globalThis.fetch = (async () => new Response(JSON.stringify(nextReply), {
      status: 200, headers: { "content-type": "application/json", "content-length": "1" },
    })) as typeof fetch;
    const call = async (method: string, reply: unknown) => {
      nextReply = reply;
      const res = await worker.fetch(new Request(`https://notary.example/bot${token}/${method}`, { method: "POST", body: "{}" }), env, ctx);
      await res.text();
      await Promise.all(pending.splice(0));
    };
    const askMsg = {
      message_id: 20,
      date: Math.floor((NOW_MS - 120_000) / 1000),
      chat: { id: owner, type: "private" },
      from: { id: Number(bot), is_bot: true },
      text: "Merge BigSimmo/ai-rules#12 (not BigSimmo/other#99)?\nApproval ref: target=BigSimmo/ai-rules#12 step=merge",
    };
    await call("sendMessage", { ok: true, result: askMsg });
    await call("getUpdates", { ok: true, result: [{
      update_id: 999,
      message: {
        message_id: 99,
        date: Math.floor((NOW_MS - 60_000) / 1000),
        chat: { id: owner, type: "private" },
        from: { id: owner, is_bot: false },
        text: "yes, merge BigSimmo/other#99",
        reply_to_message: askMsg,
      },
    }] });
    assert.equal((db.prepare("SELECT record_json FROM approvals").all() as unknown[]).length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

it("matches ai-rules fail-closed PR reference table (including scheme-less and ambiguous links)", () => {
  const ask = { target: "BigSimmo/ai-rules#12", step: "merge" };
  const url = "https://github.com/BigSimmo/ai-rules/pull/";
  const same = [
    "PR 12", "PR #12", "pr-12", "#12", "12", "ai-rules#12", "BigSimmo/ai-rules#12", "BigSimmo/ai-rules PR 12",
    "pull request 12", url + "12", "<" + url + "12>", "[PR 12](" + url + "12)", url + "12/files#diff-1",
    "github.com/BigSimmo/ai-rules/pull/12.", "**" + url + "12**", "in BigSimmo/ai-rules",
  ];
  const other = [
    "PR 99", "PR#99", "#99", "99", "**PR** 99", "PR\u200b99", "PR \uff19\uff19", "PR \\#99",
    "pull request number 99", "pull/99", "PRs 12 and 99", "#12, #99", "PR 12 and 99", "PR 12-99", "PR 12a",
    "PR twelve", "the other PR", "other#12", "Someone/ai-rules#12", "BigSimmo/other PR 12",
    "hermes-agent PR 12", "BigSimmo/other", "BigSimmo/other/pull/12",
    "<" + url + "99>", "<" + url.replace("ai-rules", "other") + "12>", "[PR 12](" + url + "99)",
    "[" + url + "12](" + url + "99)", "(" + url + "99)", "`" + url + "99`", url + "99|PR 12",
    "HTTPS://GitHub.com/BigSimmo/ai-rules/pull/99", "github.com/BigSimmo/ai-rules/pull/99",
    "https://api.github.com/repos/BigSimmo/ai-rules/pulls/12", url.replace("/pull/", "/pull%2F") + "12",
    "https://github.com@evil.example/BigSimmo/ai-rules/pull/12", "https://github.com/BigSimmo/ai-rules",
    "https://bit.ly/abc", "bit.ly/abc", url + "12..99", url + "12abc",
  ];
  for (const text of same) assert.equal(explicitTargetConflict(`yes, merge ${text}`, ask), false, text);
  for (const text of other) assert.equal(explicitTargetConflict(`yes, merge ${text}`, ask), true, text);
});

it("notaryWorker passes true open pending count and requires exact target for hard-line asks", async (t) => {
  t.mock.method(Date, "now", () => NOW_MS);
  const owner = Number(MATRIX.synthetic_owner_id);
  const bot = "1111111";
  const token = `${bot}:AAsyntheticTokenForTestsOnly_1234567`;
  const seed = createHash("sha256").update("synthetic hardline count key").digest().toString("base64");
  const db = new DatabaseSync(":memory:");
  const env: NotaryEnv = {
    OPS_DB: makeD1(db), NOTARY_SIGNING_KEY: seed, NOTARY_KEY_ID: "notary-hl",
    NOTARY_BOTS: JSON.stringify({ [bot]: "hermes-cloud" }), NOTARY_OWNER_TELEGRAM_IDS: String(owner), NOTARY_YES_WITHOUT_REPLY: "on",
  };
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
  let nextReply: unknown = { ok: true, result: [] };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify(nextReply), {
    status: 200, headers: { "content-type": "application/json", "content-length": "1" },
  })) as typeof fetch;
  try {
    const call = async (method: string, reply: unknown) => {
      nextReply = reply;
      const res = await worker.fetch(new Request(`https://notary.example/bot${token}/${method}`, { method: "POST", body: "{}" }), env, ctx);
      await res.text();
      await Promise.all(pending.splice(0));
    };
    const hlAsk = {
      message_id: 30, date: Math.floor((NOW_MS - 120_000) / 1000),
      chat: { id: owner, type: "private" }, from: { id: Number(bot), is_bot: true },
      text: "Send the WA Health reply?\nApproval ref: target=wa-mail step=send-mail hard=wa-health-send",
    };
    const otherAsk = {
      message_id: 31, date: Math.floor((NOW_MS - 120_000) / 1000),
      chat: { id: owner, type: "private" }, from: { id: Number(bot), is_bot: true },
      text: "Restart worker-x?\nApproval ref: target=worker-x step=restart",
    };
    await call("sendMessage", { ok: true, result: hlAsk });
    await call("sendMessage", { ok: true, result: otherAsk });
    // Generic step-only reply with 2 open asks must NOT approve the hard-line ask.
    await call("getUpdates", { ok: true, result: [{ update_id: 1001, message: {
      message_id: 40, date: Math.floor((NOW_MS - 60_000) / 1000),
      chat: { id: owner, type: "private" }, from: { id: owner, is_bot: false },
      text: "yes, send-mail", reply_to_message: hlAsk,
    } }] });
    assert.equal((db.prepare("SELECT record_json FROM approvals").all() as unknown[]).length, 0);
    // Correct target with missing, wrong, or partial operation must NOT approve the hard-line ask (direct or unlinked).
    for (const [idx, text] of ["yes, wa-mail", "yes, restart wa-mail", "yes, mail wa-mail", "yes, send wa-mail"].entries()) {
      await call("getUpdates", { ok: true, result: [{ update_id: 1010 + idx, message: {
        message_id: 50 + idx, date: Math.floor((NOW_MS - 60_000) / 1000),
        chat: { id: owner, type: "private" }, from: { id: owner, is_bot: false },
        text, reply_to_message: hlAsk,
      } }] });
      assert.equal((db.prepare("SELECT record_json FROM approvals").all() as unknown[]).length, 0, `direct: ${text}`);
      await call("getUpdates", { ok: true, result: [{ update_id: 1020 + idx, message: {
        message_id: 60 + idx, date: Math.floor((NOW_MS - 60_000) / 1000),
        chat: { id: owner, type: "private" }, from: { id: owner, is_bot: false },
        text,
      } }] });
      assert.equal((db.prepare("SELECT record_json FROM approvals").all() as unknown[]).length, 0, `unlinked: ${text}`);
    }
    // Matching operation + exact target accepts the hard-line ask.
    await call("getUpdates", { ok: true, result: [{ update_id: 1002, message: {
      message_id: 69, date: Math.floor((NOW_MS - 60_000) / 1000),
      chat: { id: owner, type: "private" }, from: { id: owner, is_bot: false },
      text: "yes, send-mail for wa-mail", reply_to_message: hlAsk,
    } }] });
    assert.equal((db.prepare("SELECT record_json FROM approvals").all() as unknown[]).length, 1);
    // Repeated target name containing the step verb must NOT lend the verb token to step.
    const dupTargetAsk = {
      message_id: 32, date: Math.floor((NOW_MS - 120_000) / 1000),
      chat: { id: owner, type: "private" }, from: { id: Number(bot), is_bot: true },
      text: "Delete prod-delete-db?\nApproval ref: target=prod-delete-db step=delete hard=unrecoverable-delete",
    };
    await call("sendMessage", { ok: true, result: dupTargetAsk });
    await call("getUpdates", { ok: true, result: [{ update_id: 1030, message: {
      message_id: 70, date: Math.floor((NOW_MS - 60_000) / 1000),
      chat: { id: owner, type: "private" }, from: { id: owner, is_bot: false },
      text: "yes, prod-delete-db prod-delete-db", reply_to_message: dupTargetAsk,
    } }] });
    assert.equal((db.prepare("SELECT record_json FROM approvals").all() as unknown[]).length, 1);
    // Registered underscore/mixed-case placeholder step (EXEC_APPROVAL) must be refused by namesHardLineAction.
    const comboPlaceholderAsk = {
      message_id: 33, date: Math.floor((NOW_MS - 120_000) / 1000),
      chat: { id: owner, type: "private" }, from: { id: Number(bot), is_bot: true },
      text: "Delete prod-db?\nApproval ref: target=prod-db step=EXEC_APPROVAL hard=unrecoverable-delete",
    };
    await call("sendMessage", { ok: true, result: comboPlaceholderAsk });
    assert.ok(db.prepare("SELECT 1 FROM notary_asks WHERE message_id = '33' AND status = 'open'").get(), "EXEC_APPROVAL registered");
    await call("getUpdates", { ok: true, result: [{ update_id: 1031, message: {
      message_id: 71, date: Math.floor((NOW_MS - 60_000) / 1000),
      chat: { id: owner, type: "private" }, from: { id: owner, is_bot: false },
      text: "yes, exec approval prod-db", reply_to_message: comboPlaceholderAsk,
    } }] });
    assert.equal((db.prepare("SELECT record_json FROM approvals").all() as unknown[]).length, 1);
    const lastEv = db.prepare("SELECT code FROM notary_events ORDER BY rowid DESC LIMIT 1").get() as { code?: string } | undefined;
    assert.equal(lastEv?.code, "hard-line-needs-explicit-words");
  } finally {
    globalThis.fetch = realFetch;
  }
});

it("refuses look-alike targets, extra wording, contrary words, look-alike letters and another recipient (review 23 Dec 2026)", () => {
  const owner = String(MATRIX.synthetic_owner_id);
  const owners = new Set([owner]);
  const ask = (over: Partial<Ask>): Ask => ({
    requestId: "req1", chatId: owner, askedAtMs: NOW_MS - 120_000, target: "pr-12", step: "merge",
    question: "Merge PR 12?", askedBy: "hermes-cloud", hardLine: null, ...over,
  });
  const ev = (text: string): OwnerEvent => ({
    chatId: owner, chatType: "private", senderId: owner, messageId: "m", text, sentAtMs: NOW_MS - 60_000,
    forwarded: false, viaBot: false, edited: false, inbound: true, replyTo: "req1",
  });
  const code = (text: string, a: Ask): string => {
    try { checkTelegramEvent(ev(text), a, owners, NOW_MS); } catch (err) { if (err instanceof Declined) return err.code; throw err; }
    return "accepted";
  };
  const db = ask({ target: "prod-db", step: "delete", question: "Delete prod-db?", hardLine: "unrecoverable-delete" });
  for (const t of ["approve delete prod-db-backup", "approve delete old-prod-db", "approve delete prod-db-2",
    "approve delete the backup of prod-db", "ok, keeping prod-db, delete the logs", "approve delete staging-db, forget prod-db",
    "ok veto delete prod-db", "yes, d\u043e n\u043et delete prod-db", "yeah right, delete prod-db", "yes delete prod-db /s"]) {
    assert.ok(["hard-line-needs-explicit-words", "not-affirmative", "target-mismatch"].includes(code(t, db)), t);
  }
  assert.equal(checkTelegramEvent(ev("approve delete prod-db"), db, owners, NOW_MS), "hard_line");
  for (const t of ["yes, forget it", "ok, scratch that", "ok, keeping it", "ok, aborting", "yes, denied", "ok \u{1F44E}",
    "yeah right", "ok /s", "y\u0435s, go ahead"]) {
    assert.equal(code(t, ask({})), "not-affirmative", t);
  }
  assert.equal(checkTelegramEvent(ev("yes"), ask({}), owners, NOW_MS), "low");
  const logs = ask({ target: "bucket-logs", step: "delete", question: "Delete old files in bucket-logs?" });
  assert.ok(["not-affirmative", "target-mismatch"].includes(code("yes, delete staging-logs", logs)));
  assert.equal(checkTelegramEvent(ev("yes, delete bucket-logs"), logs, owners, NOW_MS), "low");
  for (const hardLine of [null, "patient-data"]) {
    const ds = ask({ target: "discharge-summary", step: "send", question: "Send discharge-summary to Dr Smith?", hardLine });
    assert.equal(code("yes send discharge-summary to Dr Jones", ds), "target-mismatch");
    assert.equal(checkTelegramEvent(ev("yes send discharge-summary to Dr Smith"), ds, owners, NOW_MS), hardLine ? "hard_line" : "low");
  }
});

it("a yes without Reply reaches only a question he was plainly shown last (review 25 Dec, Josh 31 Dec 2026)", async (t) => {
  t.mock.method(Date, "now", () => NOW_MS);
  const owner = Number(MATRIX.synthetic_owner_id);
  const bot = "1111111";
  const token = `${bot}:AAsyntheticTokenForTestsOnly_1234567`;
  const seed = createHash("sha256").update("synthetic unlinked window key").digest().toString("base64");
  const realFetch = globalThis.fetch;
  try {
    const run = async (askAgeMs: number, text: string, linked: boolean, extraAgeMs?: number, editedAgeMs?: number, deleted = false) => {
      const db = new DatabaseSync(":memory:");
      const env: NotaryEnv = {
        OPS_DB: makeD1(db), NOTARY_SIGNING_KEY: seed, NOTARY_KEY_ID: "notary-window",
        NOTARY_BOTS: JSON.stringify({ [bot]: "hermes-cloud" }), NOTARY_OWNER_TELEGRAM_IDS: String(owner), NOTARY_YES_WITHOUT_REPLY: "on",
      };
      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
      let nextReply: unknown = { ok: true, result: [] };
      const shown = new Map<number, unknown>();
      globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => telegramCopy(shown, init) ?? new Response(JSON.stringify(nextReply), {
        status: 200, headers: { "content-type": "application/json", "content-length": "1" },
      })) as typeof fetch;
      const call = async (method: string, reply: unknown) => {
        nextReply = reply;
        const seen = (reply as { result?: { message_id?: number } }).result;
        if (seen?.message_id) shown.set(seen.message_id, seen);
        const res = await worker.fetch(new Request(`https://notary.example/bot${token}/${method}`, { method: "POST", body: "{}" }), env, ctx);
        await res.text();
        await Promise.all(pending.splice(0));
      };
      const askMsg = {
        message_id: 10, date: Math.floor((NOW_MS - askAgeMs) / 1000),
        chat: { id: owner, type: "private" }, from: { id: Number(bot), is_bot: true },
        text: "Restart prod-api?\nApproval ref: target=prod-api step=restart",
      };
      if (editedAgeMs === undefined) {
        await call("sendMessage", { ok: true, result: askMsg });
      } else {
        // An ordinary message from long ago, edited into an ask a few minutes ago.
        await call("sendMessage", { ok: true, result: { ...askMsg, text: "Morning." } });
        await call("editMessageText", { ok: true, result: { ...askMsg, edit_date: Math.floor((NOW_MS - editedAgeMs) / 1000) } });
      }
      if (deleted) {
        // The ask is deleted and a different question without a ref shown in its place.
        await call("deleteMessage", { ok: true, result: true });
        await call("sendMessage", { ok: true, result: {
          message_id: 12, date: Math.floor((NOW_MS - 90_000) / 1000),
          chat: { id: owner, type: "private" }, from: { id: Number(bot), is_bot: true },
          text: "The dev cache is stuck. Want me to restart it?",
        } });
      }
      if (extraAgeMs !== undefined) {
        await call("sendMessage", { ok: true, result: {
          message_id: 11, date: Math.floor((NOW_MS - extraAgeMs) / 1000),
          chat: { id: owner, type: "private" }, from: { id: Number(bot), is_bot: true },
          text: "Merge PR 13?\nApproval ref: target=pr-13 step=merge",
        } });
      }
      const msg: Record<string, unknown> = {
        message_id: deleted ? 13 : extraAgeMs !== undefined ? 12 : 11, date: Math.floor((NOW_MS - 60_000) / 1000),
        chat: { id: owner, type: "private" }, from: { id: owner, is_bot: false }, text,
      };
      if (linked) msg.reply_to_message = editedAgeMs === undefined ? askMsg : { ...askMsg, edit_date: Math.floor((NOW_MS - editedAgeMs) / 1000) };
      await call("getUpdates", { ok: true, result: [{ update_id: 500, message: msg }] });
      return (db.prepare("SELECT record_json FROM approvals").all() as unknown[]).length;
    };
    // Without Reply it answers the only ask waiting.
    assert.equal(await run(2 * 60_000, "yes, restart prod-api", false), 1);
    assert.equal(await run(2 * 60_000, "yes, restart it", false), 1);
    assert.equal(await run(23 * 3600_000, "yes, restart prod-api", false), 1);
    // Not when another ask is waiting, an old message was turned into the ask, or a different question was put since.
    assert.equal(await run(5 * 60_000, "yes, restart prod-api", false, 2 * 60_000), 0);
    assert.equal(await run(23 * 3600_000, "yes, restart prod-api", false, undefined, 5 * 60_000), 0);
    assert.equal(await run(5 * 60_000, "yes, restart it", false, undefined, undefined, true), 0);
    // Direct replies sign, to fresh, old and edited asks.
    assert.equal(await run(2 * 60_000, "yes, restart it", true), 1);
    assert.equal(await run(23 * 3600_000, "yes, restart it", true), 1);
    assert.equal(await run(23 * 3600_000, "yes, restart it", true, undefined, 5 * 60_000), 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

it("an answer that doesn't reply can't borrow the question's words as plain wording (review 25 Dec 2026)", () => {
  const owner = String(MATRIX.synthetic_owner_id);
  const owners = new Set([owner]);
  const ask = (target: string, step: string, question: string, hardLine: string | null = null): Ask => ({
    requestId: "req1", chatId: owner, askedAtMs: NOW_MS - 120_000, target, step, question, askedBy: "hermes-cloud", hardLine,
  });
  const ev = (text: string, replyTo: string): OwnerEvent => ({
    chatId: owner, chatType: "private", senderId: owner, messageId: "m", text, sentAtMs: NOW_MS - 60_000,
    forwarded: false, viaBot: false, edited: false, inbound: true, replyTo,
  });
  const signs = (text: string, a: Ask, replyTo: string) => {
    try { checkTelegramEvent(ev(text, replyTo), a, owners, NOW_MS); return true; } catch (err) { if (err instanceof Declined) return false; throw err; }
  };
  const backup = ask("prod-db", "delete", "Delete the backup of prod-db?", "unrecoverable-delete");
  assert.equal(signs("yes, delete the backup of prod-db", backup, ""), false);
  assert.equal(signs("yes delete prod-db backup", ask("prod-db", "delete", "Delete prod-db backup?"), ""), false);
  assert.equal(signs("yes restart prod api", ask("prod", "restart", "Restart prod api?"), ""), false);
  // A direct reply proves he saw the question, so repeating it whole still reads as plain approval.
  assert.equal(signs("yes, delete the backup of prod-db", backup, "req1"), true);
  assert.equal(signs("yes, delete prod-db", backup, ""), true);
});

it("a direct reply may carry courtesy around its yes, and nothing else changes (Josh, 26 Dec 2026)", () => {
  const owner = String(MATRIX.synthetic_owner_id);
  const owners = new Set([owner]);
  const ask = (target: string, step: string, question: string, hardLine: string | null = null): Ask => ({
    requestId: "req1", chatId: owner, askedAtMs: NOW_MS - 120_000, target, step, question, askedBy: "hermes-cloud", hardLine,
  });
  const result = (text: string, a: Ask, replyTo = "req1") => {
    const ev: OwnerEvent = { chatId: owner, chatType: "private", senderId: owner, messageId: "m", text, sentAtMs: NOW_MS - 60_000,
      forwarded: false, viaBot: false, edited: false, inbound: true, replyTo };
    try { return checkTelegramEvent(ev, a, owners, NOW_MS); } catch (err) { if (err instanceof Declined) return "refused"; throw err; }
  };
  const pr = ask("pr-12", "merge", "Merge PR 12?");
  const db = ask("prod-db", "delete", "Delete prod-db?", "unrecoverable-delete");
  for (const t of ["yes thanks", "ok thank you", "yes, merge it, thanks!", "yes, looks good", "lgtm", "looks good", "approved, ship it",
    "yes go ahead and merge", "ok \u{1F44D}", "\u{1F44D}", "\u{1F44D}\u{1F3FD}", "yes merge PR 12 \u{1F642}", "yes, merge 12", "ok fine",
    "great, go ahead", "yes please, cheers", "yes merge pr-12, ty"]) {
    assert.equal(result(t, pr), "low", t);
    assert.equal(result(t, pr, ""), /[a-z]/i.test(t) ? "low" : "refused", `typed without Reply: ${t}`);
  }
  for (const t of ["yes thanks", "lgtm", "ok fine", "great, go ahead"]) assert.equal(result(t, { ...pr, pendingCount: 2 }, ""), "refused", `two waiting: ${t}`);
  for (const t of ["yes, delete prod-db, thanks", "yes delete prod-db \u{1F44D}"]) assert.equal(result(t, db), "hard_line", t);
  // Courtesy never stands in for the target and operation on a hard line, or hides a no, a condition or another target.
  for (const t of ["\u{1F44D}", "lgtm", "yes, delete it", "yes, ship it", "yes delete prod-db and the backups"]) {
    assert.equal(result(t, db), "refused", t);
  }
  for (const t of ["thanks", "nice try", "thanks, no", "yes, looks good but wait", "yes \u{1F44D} not yet", "\u{1F44D} \u{1F44E}",
    "\u{1F44D} /s", "ok \u{1F44E}", "yes, merge 13", "yes, merge 12 and 13", "yes merge 120", "yes and close PR 12",
    "yes and delete the branch", "great, now deploy", "ok, ship it to prod", "perfect, close it instead", "\"thanks\" yes"]) {
    assert.equal(result(t, pr), "refused", t);
  }
  // A courtesy word inside a name is part of the name.
  const great = ask("great-db", "delete", "Delete great-db?", "unrecoverable-delete");
  assert.equal(result("yes delete great-db", great), "hard_line");
  assert.equal(result("yes delete -db", great), "refused");
});

it("a thank-you after the yes withdraws nothing, and courtesy stays narrow (review 26 Dec 2026)", async (t) => {
  t.mock.method(Date, "now", () => NOW_MS);
  const owner = Number(MATRIX.synthetic_owner_id);
  const bot = "1111111";
  const token = `${bot}:AAsyntheticTokenForTestsOnly_1234567`;
  const seed = createHash("sha256").update("synthetic courtesy key").digest().toString("base64");
  const realFetch = globalThis.fetch;
  try {
    const run = async (followUp: string, editTo?: string, underOwnYes = false) => {
      const db = new DatabaseSync(":memory:");
      const env: NotaryEnv = {
        OPS_DB: makeD1(db), NOTARY_SIGNING_KEY: seed, NOTARY_KEY_ID: "notary-courtesy",
        NOTARY_BOTS: JSON.stringify({ [bot]: "hermes-cloud" }), NOTARY_OWNER_TELEGRAM_IDS: String(owner), NOTARY_YES_WITHOUT_REPLY: "on",
      };
      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
      let nextReply: unknown = { ok: true, result: [] };
      const shown = new Map<number, unknown>();
      globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => telegramCopy(shown, init) ?? new Response(JSON.stringify(nextReply), {
        status: 200, headers: { "content-type": "application/json", "content-length": "1" },
      })) as typeof fetch;
      const call = async (method: string, reply: unknown) => {
        nextReply = reply;
        const seen = (reply as { result?: { message_id?: number } }).result;
        if (seen?.message_id) shown.set(seen.message_id, seen);
        const res = await worker.fetch(new Request(`https://notary.example/bot${token}/${method}`, { method: "POST", body: "{}" }), env, ctx);
        await res.text();
        await Promise.all(pending.splice(0));
      };
      const askMsg = {
        message_id: 10, date: Math.floor((NOW_MS - 120_000) / 1000),
        chat: { id: owner, type: "private" }, from: { id: Number(bot), is_bot: true },
        text: "Merge PR 12?\nApproval ref: target=pr-12 step=merge",
      };
      await call("sendMessage", { ok: true, result: askMsg });
      const say = (id: number, text: string, offsetS: number) => call("getUpdates", { ok: true, result: [{ update_id: id, message: {
        message_id: id, date: Math.floor((NOW_MS - offsetS * 1000) / 1000),
        chat: { id: owner, type: "private" }, from: { id: owner, is_bot: false }, text, reply_to_message: askMsg,
      } }] });
      await say(50, "yes merge 12", 60);
      if (underOwnYes) {
        await call("getUpdates", { ok: true, result: [{ update_id: 51, message: {
          message_id: 51, date: Math.floor((NOW_MS - 30_000) / 1000), chat: { id: owner, type: "private" }, from: { id: owner, is_bot: false },
          text: followUp, reply_to_message: { message_id: 50, date: Math.floor((NOW_MS - 60_000) / 1000), chat: { id: owner, type: "private" },
            from: { id: owner, is_bot: false }, text: "yes merge 12", reply_to_message: askMsg },
        } }] });
      } else {
        await say(51, followUp, 30);
      }
      if (editTo !== undefined) {
        await call("getUpdates", { ok: true, result: [{ update_id: 52, edited_message: {
          message_id: 51, date: Math.floor((NOW_MS - 30_000) / 1000), edit_date: Math.floor((NOW_MS - 10_000) / 1000),
          chat: { id: owner, type: "private" }, from: { id: owner, is_bot: false }, text: editTo, reply_to_message: askMsg,
        } }] });
      }
      const live = db.prepare("SELECT 1 FROM approvals a WHERE NOT EXISTS (SELECT 1 FROM notary_withdrawn w WHERE w.rec_id = a.id)").all();
      return live.length;
    };
    for (const f of ["thanks!", "\u{1F44D}", "lgtm", "cheers \u{1F64F}"]) assert.equal(await run(f), 1, f);
    for (const f of ["no thanks", "thanks but no", "wait", "\u{1F44E}"]) assert.equal(await run(f), 0, f);
    for (const f of ["thanks.", "Perfect.", "thanks..."]) assert.equal(await run(f), 1, f);
    // Editing the thank-you into a no withdraws the approval.
    assert.equal(await run("thanks", "no wait, don't merge"), 0);
    assert.equal(await run("\u{1F44D}", "stop"), 0);
    assert.equal(await run("yes", "no"), 0);
    // A yes that undoes the step takes the approval back.
    for (const f of ["yes roll it back", "ok revert it", "yes, back it out", "ok undo that", "ok i changed my mind"]) assert.equal(await run(f), 0, f);
    assert.equal(await run("thanks", "ok i changed my mind"), 0);
    // A no sent as a reply to his own yes takes it back too; a thank-you there keeps it.
    assert.equal(await run("no wait", undefined, true), 0);
    assert.equal(await run("don't merge", undefined, true), 0);
    assert.equal(await run("thanks", undefined, true), 1);
  } finally {
    globalThis.fetch = realFetch;
  }
  const o = String(MATRIX.synthetic_owner_id);
  const result = (text: string, step: string, question: string) => {
    const a: Ask = { requestId: "req1", chatId: o, askedAtMs: NOW_MS - 120_000, target: "pr-12", step, question, askedBy: "hermes-cloud", hardLine: null };
    const ev: OwnerEvent = { chatId: o, chatType: "private", senderId: o, messageId: "m", text, sentAtMs: NOW_MS - 60_000,
      forwarded: false, viaBot: false, edited: false, inbound: true, replyTo: "req1" };
    try { return checkTelegramEvent(ev, a, new Set([o]), NOW_MS); } catch (err) { if (err instanceof Declined) return "refused"; throw err; }
  };
  assert.equal(result("ship it", "merge", "Merge PR 12?"), "low");
  assert.equal(result("ship it.", "deploy", "Deploy PR 12?"), "low");
  for (const [step, q] of [["close", "Close PR 12 without merging?"], ["revert", "Revert PR 12?"], ["hold", "Hold PR 12?"],
    ["revert-merge", "Revert the merge of PR 12?"], ["rollback-deploy", "Roll back the PR 12 deploy?"], ["force-push", "Force push PR 12?"],
    ["cancel-release", "Cancel the PR 12 release?"], ["block-merge", "Block merging PR 12?"], ["undo-push", "Undo the PR 12 push?"]]) {
    assert.equal(result("ship it", step, q), "refused", step);
    assert.equal(result("approved, ship it", step, q), "refused", step);
  }
  assert.equal(result("ok cool it", "merge", "Merge PR 12?"), "refused");
  for (const m of ["lgtm", "looks good", "sounds good"]) assert.ok(meantYes(m), m);
  assert.equal(onlyCourtesy("thanks"), true);
  assert.equal(onlyCourtesy("no thanks"), false);
  assert.equal(onlyCourtesy(""), false);
  const merge = { target: "pr-12", step: "merge", question: "Merge PR 12?" };
  const revert = { target: "pr-12", step: "revert", question: "Revert PR 12?" };
  assert.equal(withdraws("yes, revert it", revert), false);
  assert.equal(withdraws("yes, revert it", merge), true);
  for (const f of ["thanks", "\u{1F44D}", "yes", "yes, merge it", "yes merge PR 12, thanks", "ok"]) assert.equal(withdraws(f, merge), false, f);
  for (const f of ["ok i changed my mind", "ok take it back", "ok reverse that", "ok unmerge it", "ok, scrap that", "ok close it",
    "yes, roll the merge back", "ok rolled back please", "ok re-vert it", "yes merge PR 13", ""]) assert.equal(withdraws(f, merge), true, f);
  assert.equal(withdraws("ok revert it", { target: "revert-tool", step: "merge", question: "Merge revert-tool?" }), true);
  assert.equal(result("ship it", "deploy-shutdown", "Deploy the shutdown of PR 12?"), "refused");
  assert.equal(result("ship it", "push-reset", "Push the reset of PR 12?"), "refused");
});

it("a stop typed without Reply withdraws his yes for as long as it lasts", async (t) => {
  t.mock.method(Date, "now", () => NOW_MS);
  const owner = Number(MATRIX.synthetic_owner_id);
  const bot = "1111111";
  const token = `${bot}:AAsyntheticTokenForTestsOnly_1234567`;
  const seed = createHash("sha256").update("synthetic stop key").digest().toString("base64");
  const realFetch = globalThis.fetch;
  try {
    const run = async (stop: string, opts: { yesAgoS?: number; stopAgoS?: number; editFrom?: string; extra?: Record<string, unknown> } = {}) => {
      const db = new DatabaseSync(":memory:");
      const env: NotaryEnv = {
        OPS_DB: makeD1(db), NOTARY_SIGNING_KEY: seed, NOTARY_KEY_ID: "notary-stop",
        NOTARY_BOTS: JSON.stringify({ [bot]: "hermes-cloud" }), NOTARY_OWNER_TELEGRAM_IDS: String(owner), NOTARY_YES_WITHOUT_REPLY: "on",
      };
      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil(p: Promise<unknown>) { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
      const sent: string[] = [];
      let nextReply: unknown = { ok: true, result: [] };
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes("/sendMessage") && init?.body) sent.push(String(init.body));
        return new Response(JSON.stringify(nextReply), { status: 200, headers: { "content-type": "application/json", "content-length": "1" } });
      }) as typeof fetch;
      const call = async (method: string, reply: unknown) => {
        nextReply = reply;
        const res = await worker.fetch(new Request(`https://notary.example/bot${token}/${method}`, { method: "POST", body: "{}" }), env, ctx);
        await res.text();
        await Promise.all(pending.splice(0));
      };
      const yesAgoS = opts.yesAgoS ?? 120;
      const stopAgoS = opts.stopAgoS ?? 30;
      const askMsg = {
        message_id: 10, date: Math.floor((NOW_MS - (yesAgoS + 60) * 1000) / 1000),
        chat: { id: owner, type: "private" }, from: { id: Number(bot), is_bot: true },
        text: "Merge PR 12?\nApproval ref: target=pr-12 step=merge",
      };
      t.mock.method(Date, "now", () => NOW_MS - (yesAgoS - 5) * 1000);
      await call("sendMessage", { ok: true, result: askMsg });
      await call("getUpdates", { ok: true, result: [{ update_id: 50, message: {
        message_id: 50, date: Math.floor((NOW_MS - yesAgoS * 1000) / 1000),
        chat: { id: owner, type: "private" }, from: { id: owner, is_bot: false }, text: "yes merge 12", reply_to_message: askMsg,
      } }] });
      t.mock.method(Date, "now", () => NOW_MS);
      const before = (db.prepare("SELECT 1 FROM approvals").all() as unknown[]).length;
      const base = { message_id: 51, date: Math.floor((NOW_MS - stopAgoS * 1000) / 1000), chat: { id: owner, type: "private" },
        from: { id: owner, is_bot: false } };
      if (opts.editFrom !== undefined) {
        await call("getUpdates", { ok: true, result: [{ update_id: 51, message: { ...base, text: opts.editFrom } }] });
        await call("getUpdates", { ok: true, result: [{ update_id: 52, edited_message: { ...base, text: stop,
          edit_date: Math.floor((NOW_MS - 5_000) / 1000) } }] });
      } else {
        await call("getUpdates", { ok: true, result: [{ update_id: 51, message: { ...base, text: stop, ...(opts.extra ?? {}) } }] });
      }
      const after = (db.prepare("SELECT 1 FROM approvals").all() as unknown[]).length;
      return { before, after, told: sent.filter((b) => b.includes("Withdrawn")).length };
    };
    for (const s of ["no wait", "No, wait!", "wait", "stop", "hold on", "don't merge", "dont merge it", "do not merge",
      "I changed my mind", "actually no", "cancel that", "nvm", "\u{1F44E}", "hang on a sec", "please stop", "pls don't",
      "actually wait", "oh wait", "on second thought no", "pause", "roll it back", "withdraw that", "wrong PR", "not now",
      "no thanks", "No thank you.", "definitely not", "absolutely not!", "of course not", "no way", "thanks but no", "forget it"]) {
      const r = await run(s);
      assert.equal(r.before, 1, s);
      assert.equal(r.after, 0, s);
      assert.equal(r.told, 1, s);
    }
    // Everyday chat that isn't a stop leaves the yes alone, and says nothing.
    for (const s of ["no worries", "no problem, thanks", "thanks", "ok", "great", "sounds good", "no need to ask again", "noted",
      "wait for CI then merge", "no, go ahead", "never mind, merge it", "don't forget to merge it", "don't worry", "no issues",
      "no thanks needed", "definitely not a problem", "no thanks, go ahead", "hold on, yes merge", "wait, that's fine", "nah all good", "no objections", "stop asking, just merge"]) {
      const r = await run(s);
      assert.deepEqual([r.before, r.after, r.told], [1, 1, 0], s);
    }
    // However long ago the yes was, while it lasts, but only one he gave before the stop.
    assert.equal((await run("no wait", { yesAgoS: 11 * 60, stopAgoS: 30 })).after, 0);
    assert.deepEqual(await run("stop", { yesAgoS: 23 * 3600, stopAgoS: 30 }), { before: 1, after: 0, told: 1 });
    assert.equal((await run("stop", { yesAgoS: 23 * 3600, stopAgoS: 24 * 3600 })).after, 1);
    // Once the yes has run out, there is nothing to withdraw and nothing to tell him.
    assert.equal((await run("stop", { yesAgoS: 25 * 3600, stopAgoS: 30 })).told, 0);
    assert.equal((await run("no wait", { yesAgoS: 9 * 60, stopAgoS: 30 })).after, 0);
    // A forwarded "no" is not his stop. A stop sent as a Reply to the agent's other message is.
    assert.equal((await run("no", { extra: { forward_origin: { type: "user" } } })).after, 1);
    assert.equal((await run("no wait", { extra: { reply_to_message: { message_id: 40, date: Math.floor((NOW_MS - 50_000) / 1000),
      chat: { id: owner, type: "private" }, from: { id: Number(bot), is_bot: true }, text: "Merging PR 12 now." } } })).after, 0);
    // An unlinked message he edits into a stop withdraws too.
    assert.equal((await run("no wait, don't merge", { editFrom: "ok" })).after, 0);
    assert.equal((await run("ok thanks", { editFrom: "ok" })).after, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
  for (const s of ["no", "nope", "wait!", "hold off", "please don't deploy", "take it back", "yes stop", "fine, stop", "stop, I'll do it",
    "lgtm but wait", "merge it - no wait", "approved... wait no", "no, that's not fine", "don't proceed", "don't ship it", "yeah nah",
    "nooo stop", "noooo", "wait on second thought", "cancel the merge", "nope, not yet", "no, don't merge it", "Stop, I didn't say yes",
    "No, I didn't approve that", "No, I never said yes", "no I haven't approved it", "No, that isn't fine", "no no", "no no no",
    "no that's wrong", "no, I said no", "no, not that", "no not that one", "no, not 167", "no, the other one"]) assert.ok(meansStop(s), s);
  for (const s of ["no worries", "> no wait", "yes", "no need to ask again", "", "now merge it", "nowhere near done", "no that's it",
    "nope, that's all", "no more questions", "no changes needed", "no comment", "don't stop", "don't cancel", "don't hesitate",
    "cancel my 3pm", "pause the music", "stop by later", "nvm found it", "wrong chat sorry", "wait, why?", "hold on, what PR is this?",
    "go ahead, no rush", "no wait, yes merge it", "wait, actually fine", "Yes, no need to wait", "Go ahead, don't wait for me",
    "Thanks, wait for CI then merge", "yes but wait for CI", "no, go for it", "nope, go for it", "no, do it", "No, that's right",
    "no that's correct", "No, I don't mind, go ahead", "no I don't mind",
    "No, no need to wait, thanks", "No, don't wait please", "nope, don't stop thanks", "no, no need to hold, mate", "No, don't wait",
    "no, don't stop", "no no, don't wait"]) assert.ok(!meansStop(s), s);
});
