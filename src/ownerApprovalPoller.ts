import { checkTelegramEvent, checkTelegramSource, Declined, LOW_TTL_MS, meansStop, withdraws, type Ask } from "./notaryRules";
import { hidesText, recordIdFor, signedTelegramRecord, signingKey, STOP_WINDOW_MS, telegramEvent } from "./notaryWorker";
import { jsonResponse, parseBoundedJsonObject, requireBearerAuth } from "./security";
import { sha256Hex } from "./checkinKeys";
import type { OwnerBoundaryEnv } from "./ownerApprovalBoundary";

export const TARGET = "josa993-check", STEP = "verify", QUESTION = "Verify the temporary test marker?";
const TEXT = QUESTION + "\nApproval ref: target=" + TARGET + " step=" + STEP;
const ISSUER = "hermes-cloud";
const POLL_MS = 15_000;
type Message = Record<string, any>;
const failure = (status: number) => jsonResponse({ error: "owner_intake_unavailable" }, status, { "cache-control": "no-store" });

export function initOwnerPoll(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS owner_sends (
    nonce TEXT PRIMARY KEY NOT NULL, request_id TEXT UNIQUE, asked_at INTEGER, until_ms INTEGER NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS owner_poll (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1), cursor INTEGER NOT NULL, busy INTEGER NOT NULL, last_ok INTEGER NOT NULL)`);
}

// A failed or incomplete batch must never permit claims against stale state.
export function pollHeld(sql: SqlStorage) {
  const now = Date.now();
  return sql.exec(`SELECT 1 FROM owner_poll WHERE singleton = 1 AND busy = 0 AND cursor >= 0
    AND last_ok BETWEEN ? AND ?`, now - 3 * POLL_MS, now).toArray().length !== 1;
}

function configured(env: OwnerBoundaryEnv) {
  return env.OWNER_APPROVAL_ENABLED === "true" && /^\d{3,20}$/.test(env.OWNER_APPROVAL_CHAT_ID || "") &&
    /^[1-9]\d{2,19}:[A-Za-z0-9_-]{20,80}$/.test(env.OWNER_APPROVAL_BOT_TOKEN || "") &&
    env.OWNER_APPROVAL_BOT_TOKEN!.split(":")[0] === env.OWNER_APPROVAL_BOT_ID &&
    env.NOTARY_KEY_ID && env.NOTARY_SIGNING_KEY;
}

async function telegram(env: OwnerBoundaryEnv, method: "sendMessage" | "getUpdates", body: object) {
  const response = await fetch("https://api.telegram.org/bot" + env.OWNER_APPROVAL_BOT_TOKEN + "/" + method, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(10_000),
    headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error("Telegram unavailable");
  const payload = await response.json<Message>();
  if (payload?.ok !== true) throw new Error("Invalid Telegram response");
  return payload.result;
}

function matchingAsk(msg: Message, env: OwnerBoundaryEnv) {
  return Number.isSafeInteger(msg?.message_id) && msg.message_id > 0 && Number.isSafeInteger(msg.date) &&
    msg.text === TEXT && msg.chat?.type === "private" && String(msg.chat.id) === env.OWNER_APPROVAL_CHAT_ID &&
    msg.from?.is_bot === true && String(msg.from.id) === env.OWNER_APPROVAL_BOT_ID && !msg.edit_date && !hidesText(msg);
}

// Sender supplies one idempotency key only. Never proxy an arbitrary Telegram call.
export async function sendFixedAsk(ctx: DurableObjectState, env: OwnerBoundaryEnv, request: Request, claimDigest: string) {
  const issuer = env.OWNER_APPROVAL_ISSUER_TOKEN?.trim();
  if (!configured(env) || !issuer || issuer.length < 32 || issuer === env.OWNER_APPROVAL_RECIPIENT_TOKEN?.trim() ||
      await sha256Hex(issuer) === claimDigest || issuer === env.OWNER_APPROVAL_BOT_TOKEN) return failure(503);
  const auth = requireBearerAuth(request, issuer);
  if (auth) return auth;
  const body = await parseBoundedJsonObject(request, 512).catch(() => null);
  const nonce = body?.nonce;
  if (!body || Object.keys(body).length !== 1 || typeof nonce !== "string" ||
      !/^[a-zA-Z0-9_-]{20,80}$/.test(nonce)) return failure(400);
  const sql = ctx.storage.sql;
  const receipt = (id: string) => jsonResponse({ request_id: id }, 200, { "cache-control": "no-store" });
  const old = sql.exec<{request_id: string | null}>("SELECT request_id FROM owner_sends WHERE nonce = ?", nonce).toArray()[0];
  if (old) {
    if (!old.request_id) return failure(409);
    if (await ctx.storage.getAlarm() === null) await ctx.storage.setAlarm(Date.now() + 1000);
    return receipt(old.request_id);
  }
  try {
    const gate = await fetch("https://edge.joshsimpson.me/api/estop/state", { redirect: "manual", signal: AbortSignal.timeout(5000) });
    const state = await gate.json<Message>();
    if (!gate.ok || state?.stopped !== false || state.corrupt !== false ||
        !(Math.abs(Date.now() - Date.parse(state.server_time)) <= 90_000)) return failure(503);
    // One unresolved ask across all nonces. An uncertain send never expires by assumption.
    const now = Date.now();
    if (!sql.exec(`INSERT INTO owner_sends (nonce, until_ms) SELECT ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM owner_sends s WHERE s.request_id IS NULL OR s.asked_at IS NULL
          OR (s.asked_at >= ? AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.request_id = s.request_id)))
        ON CONFLICT DO NOTHING RETURNING nonce`, nonce, now + LOW_TTL_MS * 2, now - LOW_TTL_MS).toArray().length) return failure(409);
    const sent = await telegram(env, "sendMessage", {chat_id: env.OWNER_APPROVAL_CHAT_ID, text: TEXT,
      reply_markup: {force_reply:true}, link_preview_options:{is_disabled:true}});
    if (!matchingAsk(sent, env) || Math.abs(sent.date * 1000 - Date.now()) > 90_000) return failure(503);
    const id = "telegram:" + env.OWNER_APPROVAL_BOT_ID + ":" + env.OWNER_APPROVAL_CHAT_ID + ":" + sent.message_id;
    ctx.storage.transactionSync(() => {
      sql.exec("UPDATE owner_sends SET request_id = ?, asked_at = ? WHERE nonce = ?", id, sent.date * 1000, nonce);
      sql.exec("INSERT OR IGNORE INTO owner_poll VALUES (1, 0, 1, 0)");
    });
    await ctx.storage.setAlarm(Date.now() + 1000);
    return receipt(id);
  } catch { return failure(503); }
}

type Sink = (requestId: string, record: Message | null) => Promise<void>;

async function applyUpdate(sql: SqlStorage, env: OwnerBoundaryEnv, update: Message, save: Sink) {
  const msg = update.edited_message ?? update.message;
  const chat = env.OWNER_APPROVAL_CHAT_ID!, bot = env.OWNER_APPROVAL_BOT_ID!;
  if (!msg || !Number.isSafeInteger(msg.message_id) || msg.message_id <= 0 ||
      String(msg.chat?.id) !== chat || String(msg.from?.id) !== chat || msg.chat.type !== "private" ||
      msg.from.is_bot !== false || !Number.isSafeInteger(msg.date)) return;
  const ref = "telegram:" + bot + ":" + chat + ":" + msg.reply_to_message?.message_id;
  const ev = telegramEvent(msg, ref, Boolean(update.edited_message));
  if (ev.forwarded || ev.viaBot) return;
  const now = Date.now();
  if (ev.edited) {
    const prior = sql.exec<{request_id:string}>("SELECT request_id FROM decisions WHERE reply = ?",
      "telegram:" + bot + ":" + ev.messageId).toArray()[0];
    if (prior) await save(prior.request_id, null);
  }
  const original = msg.reply_to_message;
  // A negative reply to the owner's own yes withdraws it, without issuing a new refusal.
  if (String(original?.from?.id) === chat && Number.isSafeInteger(original?.message_id) &&
      withdraws(ev.text, { target:TARGET, step:STEP, question:QUESTION })) {
    const prior = sql.exec<{request_id:string}>("SELECT request_id FROM decisions WHERE declined = 0 AND reply = ?",
      "telegram:" + bot + ":" + original.message_id).toArray()[0];
    if (prior) return save(prior.request_id, null);
  }
  const row = sql.exec<{asked_at:number}>("SELECT asked_at FROM owner_sends WHERE request_id = ?", ref).toArray()[0];
  if (!row) {
    // Unlinked stops include replies to unrelated messages and edits. Use the
    // Telegram event time, not the poll time. Never create a refusal receipt.
    if (!meansStop(ev.text)) return;
    const stopAt = Number(msg.edit_date || msg.date) * 1000;
    const recent = sql.exec<{request_id:string; record:string}>(`SELECT request_id, record FROM decisions
      WHERE declined = 0 AND withdrawn = 0 AND request_id LIKE ?`, "telegram:" + bot + ":" + chat + ":%").toArray();
    for (const prior of recent) {
      const said = Date.parse(JSON.parse(prior.record).said_at);
      if (said <= stopAt && said > stopAt - STOP_WINDOW_MS) await save(prior.request_id, null);
    }
    return;
  }
  if (!matchingAsk(original, env) || row.asked_at !== original.date * 1000) return;
  const ask: Ask = { requestId:ref, chatId:chat, askedAtMs:row.asked_at, expiresAtMs:row.asked_at + LOW_TTL_MS,
    target:TARGET, step:STEP, question:QUESTION, askedBy:ISSUER, hardLine:null };
  const owners = new Set([chat]);
  const decline = /^(?:no|decline)$/i.test(ev.text.trim());
  const active = sql.exec("SELECT 1 FROM decisions WHERE request_id = ? AND declined = 0", ref).toArray().length;
  if (active && (ev.edited || !decline) && withdraws(ev.text, ask)) {
    await save(ref, null);
    return;
  }
  try {
    if (decline) checkTelegramSource(ev, ask, owners, now);
    else if (!/^(?:yes|approve|i approve)$/i.test(ev.text.trim()) ||
        checkTelegramEvent(ev, ask, owners, now) !== "low") return;
  } catch (err) {
    if (!(err instanceof Declined)) throw err;
    if (active && decline) await save(ref, null);
    return;
  }
  const key = await signingKey(env);
  if (!key) throw new Error("Signing unavailable");
  const id = await recordIdFor(bot, chat, msg.message_id);
  const { record } = await signedTelegramRecord(key, env.NOTARY_KEY_ID!, id, bot, ISSUER, ev, ask, now,
    "low", decline ? "owner_declined" : "typed");
  await save(ref, record);
}

// Only the named object alarm calls this. Never accept a URL, update or offset from a request.
export async function pollOwner(ctx: DurableObjectState, env: OwnerBoundaryEnv, save: Sink) {
  const sql = ctx.storage.sql;
  const state = sql.exec<{cursor:number}>("SELECT cursor FROM owner_poll").toArray()[0];
  if (!state || !configured(env) ||
      !sql.exec("SELECT 1 FROM owner_sends WHERE until_ms > ?", Date.now()).toArray().length) return;
  sql.exec("UPDATE owner_poll SET busy = 1");
  try {
    await ctx.storage.setAlarm(Date.now() + POLL_MS);
    const batch = await telegram(env, "getUpdates", {
      offset:state.cursor, timeout:0, limit:50, allowed_updates:["message","edited_message"],
    });
    if (!Array.isArray(batch) || batch.length > 50) throw new Error("Invalid update batch");
    // Do not acknowledge a fast reply until the matching send has been durably registered.
    if (sql.exec("SELECT 1 FROM owner_sends WHERE request_id IS NULL").toArray().length) {
      throw new Error("Unresolved send");
    }
    let next = state.cursor;
    for (const update of batch) {
      if (!Number.isSafeInteger(update?.update_id) || update.update_id < next) throw new Error("Out of order");
      next = update.update_id + 1;
    }
    for (const update of batch) {
      await applyUpdate(sql, env, update, save);
      sql.exec("UPDATE owner_poll SET cursor = ?", update.update_id + 1);
    }
    sql.exec("UPDATE owner_poll SET busy = ?, last_ok = ?", Number(batch.length === 50), Date.now());
  } catch {
    // The cursor still points at the first unfinished event. Never log the token-bearing URL.
    throw new Error("Owner intake incomplete");
  }
}
