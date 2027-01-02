// Approval notary (JOSA-993, B4): the one place that holds the owner-approval signing key.
//
// Agents point their Telegram bot at this Worker as the Bot API base URL (Hermes: telegram extra.base_url).
// Allowlisted bots' Bot API calls pass through unchanged to api.telegram.org; unknown bots are rejected with 403. On the way back the notary reads:
//   - the bot's own sent or edited messages: an ask carries one "Approval ref: target=... step=..." line;
//   - updates fetched with getUpdates: a reply from the owner's allowlisted account, in his private chat, to the ask
//     exactly as the notary recorded it, is checked with the channel_approval rules and signed into ONE record.
// The owner must reply to the ask (agents send asks with force_reply, so he just types). The reply carries the
// message he answered, so the notary checks that it is the same bot message, text and edit it recorded: an agent
// cannot pin his yes on something he did not see. Records go to the shared OPS_DB approvals table, where agents
// read them through the hub's /api/approvals. The notary only signs what it fetched from Telegram itself.
// It never changes or delays the agent's Telegram traffic: notarising runs after the response is returned.
// When the owner says yes and it is not accepted, the notary itself replies to him through the same bot, once per
// message, so a refusal never looks like an approval. The reply uses fixed wording and is never an ask.
// Invocation logs are off for this Worker because Bot API paths carry the bot token.

import { canonicalJson } from "./approvals";
import {
  affirmative, AGENTS, awst, checkTelegramEvent, Declined, HARD_TTL_MS, isoUtc, LOW_TTL_MS, meansStop, meantYes, namesOnlyPart, needsReply, onlyCourtesy, parseAsk, recordTtlMs, withdraws,
  type Ask, type OwnerEvent,
} from "./notaryRules";

export interface NotaryEnv {
  OPS_DB: D1Database;
  /** base64 of the raw 32-byte Ed25519 private seed. Secret; set once, never stored anywhere else. */
  NOTARY_SIGNING_KEY?: string;
  NOTARY_KEY_ID?: string;
  /** JSON {"<bot numeric id>": "<agent name>"}: allowlisted bots whose traffic is proxied and notarised. */
  NOTARY_BOTS?: string;
  /** Comma-separated numeric Telegram user ids of the owner. */
  NOTARY_OWNER_TELEGRAM_IDS?: string;
  /** "on": a typed yes without Reply may answer the only question waiting. Anything else: every yes needs a Reply. */
  NOTARY_YES_WITHOUT_REPLY?: string;
}

// Fixed upstream: no variable or secret can point the notary at another server.
const TELEGRAM_API = "https://api.telegram.org";
const ASK_TTL_MS = 24 * 3600_000;
const PURGE_AFTER_MS = 30 * 24 * 3600_000;
const MAX_PARSE_BYTES = 4 * 1024 * 1024;
// Cap for the text calls the notary reads. Uploads (photos, voice, documents) stream through up to MAX_UPLOAD_BYTES.
const MAX_REQUEST_BYTES = 1024 * 1024;
// Streaming ceiling for non-text Bot API calls (Telegram's 50 MiB upload limit plus multipart framing headroom).
const MAX_UPLOAD_BYTES = 52 * 1024 * 1024;
// Canonical Telegram numeric IDs: 3-20 digits with no leading zero.
const BOT_ID_RE = /^[1-9]\d{2,19}$/;
// Bot API calls must target one exact method segment (no //, trailing /, dot segments, /test/, or % encoding).
const BOT_API_PATH = /^\/bot([1-9]\d{2,19}):([A-Za-z0-9_-]{20,80})\/([A-Za-z][A-Za-z0-9_]{0,63})$/;
// File downloads (/file/bot<id>:<token>/<path>) must be non-empty relative paths with no empty or dot segments.
const BOT_FILE_PATH = /^\/file\/bot([1-9]\d{2,19}):([A-Za-z0-9_-]{20,80})\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)$/;
const HOP_BY_HOP_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
]);
// getUpdates (owner replies) and the bot's own text sends and edits (asks).
const WATCHED = /^(getupdates|sendmessage|editmessagetext)$/;
// Formatting that cannot hide text. Spoilers, (expandable) blockquotes, text links, custom emoji and pre blocks (which
// do not wrap, so a long line scrolls off screen) can, so an ask using them is not registered.
const VISIBLE_ENTITIES = new Set(["bold", "italic", "underline", "code", "url", "mention", "hashtag", "cashtag",
  "bot_command", "email", "phone_number"]);

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY NOT NULL, expires_at_us INTEGER NOT NULL, record_json TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS notary_asks (
    bot_id TEXT NOT NULL, chat_id TEXT NOT NULL, message_id TEXT NOT NULL, asked_by TEXT NOT NULL,
    target TEXT NOT NULL, step TEXT NOT NULL, question TEXT NOT NULL, hard_line TEXT, ask_sha256 TEXT NOT NULL,
    edit_date INTEGER NOT NULL DEFAULT 0, asked_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'open', record_id TEXT, mac TEXT NOT NULL, PRIMARY KEY (bot_id, chat_id, message_id))`,
  `CREATE TABLE IF NOT EXISTS notary_events (at_ms INTEGER NOT NULL, bot_id TEXT NOT NULL, code TEXT NOT NULL)`,
  // Owner answers he edited or took back. A tombstone outlives the batch, so the original yes fetched again later
  // (an agent can re-read an unconfirmed update on its own) can never be signed.
  `CREATE TABLE IF NOT EXISTS notary_withdrawn (bot_id TEXT NOT NULL, rec_id TEXT NOT NULL, at_ms INTEGER NOT NULL,
    PRIMARY KEY (bot_id, rec_id))`,
  // Owner messages he has been told were not accepted, so an agent fetching the same update again repeats nothing.
  `CREATE TABLE IF NOT EXISTS notary_told (bot_id TEXT NOT NULL, note_id TEXT NOT NULL, at_ms INTEGER NOT NULL,
    PRIMARY KEY (bot_id, note_id))`,
];
const schemaReady = new WeakMap<D1Database, Promise<void>>();

function ensureSchema(db: D1Database): Promise<void> {
  let ready = schemaReady.get(db);
  if (!ready) {
    ready = db.batch(SCHEMA.map((sql) => db.prepare(sql))).then(() => undefined);
    ready.catch(() => schemaReady.delete(db));
    schemaReady.set(db, ready);
  }
  return ready;
}

function jsonParse(value: string | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function botAgents(env: NotaryEnv): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, agent] of Object.entries(jsonParse(env.NOTARY_BOTS))) {
    if (BOT_ID_RE.test(id) && typeof agent === "string" && AGENTS.has(agent)) out.set(id, agent);
  }
  return out;
}

function ownerIds(env: NotaryEnv): Set<string> {
  return new Set((env.NOTARY_OWNER_TELEGRAM_IDS || "").split(",").map((s) => s.trim()).filter((s) => BOT_ID_RE.test(s)));
}

function seedBytes(env: Pick<NotaryEnv, "NOTARY_SIGNING_KEY">): Uint8Array | null {
  try {
    const seed = Uint8Array.from(atob((env.NOTARY_SIGNING_KEY || "").trim()), (c) => c.charCodeAt(0));
    return seed.length === 32 ? seed : null;
  } catch {
    return null;
  }
}

/** HMAC key derived from the signing seed. Ask rows live in a database other credentials can write, so every row
 * carries a MAC and a row that fails it is never used: only the notary can create an ask. */
async function macKey(env: NotaryEnv): Promise<CryptoKey | null> {
  const seed = seedBytes(env);
  if (!seed) return null;
  try {
    const base = await crypto.subtle.importKey("raw", seed, "HKDF", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode("josh-approval-notary ask-mac v1") },
      base, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]);
  } catch {
    return null;
  }
}

function askMacInput(f: (string | number | null)[]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(f));
}

async function askMac(key: CryptoKey, f: (string | number | null)[]): Promise<string> {
  const mac = await crypto.subtle.sign("HMAC", key, askMacInput(f));
  return btoa(String.fromCharCode(...new Uint8Array(mac)));
}

async function askMacOk(key: CryptoKey, f: (string | number | null)[], mac: string): Promise<boolean> {
  try {
    const bytes = Uint8Array.from(atob(mac), (c) => c.charCodeAt(0));
    return await crypto.subtle.verify("HMAC", key, bytes, askMacInput(f));
  } catch {
    return false;
  }
}

export async function signingKey(env: Pick<NotaryEnv, "NOTARY_SIGNING_KEY">): Promise<CryptoKey | null> {
  try {
    const seed = seedBytes(env);
    if (!seed) return null;
    const prefix = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];
    return await crypto.subtle.importKey("pkcs8", new Uint8Array([...prefix, ...seed]), "Ed25519", false, ["sign"]);
  } catch {
    return null;
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function logEvent(db: D1Database, botId: string, code: string, nowMs: number): Promise<void> {
  await db.prepare("INSERT INTO notary_events (at_ms, bot_id, code) VALUES (?, ?, ?)").bind(nowMs, botId, code).run();
}

type TgMessage = Record<string, any>;

/** Sends one fixed notice to the owner, as a reply to a message. Throws if Telegram did not take it. Returns the sent
 * message, which carries Telegram's own copy of the message it replies to. */
export type TellOwner = (chatId: string, replyTo: number, text: string) => Promise<TgMessage | void>;
/** A notice waits until every update in the batch has been signed, refused or withdrawn, so it can't delay any of that. */
type Notice = () => Promise<void>;

const NOT_ACCEPTED = "\u26a0\ufe0f I couldn't accept that message, so it didn't approve anything.";
const ASK_AGAIN = "Please have the agent ask you again.";
const UNREPLIED_WINDOW_MS = 60 * 60_000;
const WHY: Record<string, string> = {
  "not-a-reply": "Please reply directly to the question: press and hold it, tap Reply, then type your answer.",
  "several-waiting": "More than one question is waiting, so I can't tell which one you mean. Press and hold the question, tap Reply, then type your answer.",
  "sent-something-since": "I've sent you something else since that question, so I can't tell which one you mean. Press and hold the question, tap Reply, then type your answer.",
  "answered-too-fast": "That came so soon after the question that I can't tell if it was meant for it. Press and hold the question, tap Reply, then type your answer.",
  "ask-not-confirmed": `I couldn't check the question with Telegram. ${ASK_AGAIN}`,
  "names-only-part": "You named only part of what I asked, and I can't split it. Reply with a plain yes for all of it, or have the agent ask for that part alone.",
  "hard-line-needs-reply": "This one needs a direct reply. Press and hold the question, tap Reply, then name what you are approving.",
  "reply-to-notice": "Please reply to the question itself, not to this message.",
  "not-affirmative": "It wasn't a clear yes. If you do approve, reply to the question again with a plain yes.",
  "hard-line-needs-explicit-words": "This one needs more than a yes. Reply to the question again and name what you are approving.",
  "stale-answer": `Your answer reached me too late. ${ASK_AGAIN}`,
  "ask-expired": `That question is no longer open. ${ASK_AGAIN}`,
  "edited": `An edited message doesn't count. ${ASK_AGAIN}`,
  "forwarded": "A forwarded message doesn't count. Please type your answer as a reply to the question.",
  "ask-withdrawn": `That approval has been withdrawn. ${ASK_AGAIN}`,
  "signing-key-unavailable": "The approval service has a fault. Please tell Claude.",
  "estop-josh-only": "Stopping or resuming agents can't be approved here.",
};

/** Tell the owner that a yes of his was not accepted. Private chat only, once per note, and never throws. */
async function tellRefused(db: D1Database, botId: string, msg: TgMessage, noteId: string, code: string,
                           tell: TellOwner | undefined, nowMs: number): Promise<void> {
  const chatId = String(msg?.chat?.id ?? "");
  if (!tell || msg?.chat?.type !== "private" || chatId !== String(msg?.from?.id ?? "") || !meantYes(String(msg?.text ?? ""))) return;
  try {
    // If another answer of his to the same question was accepted, a warning about this one would only mislead.
    const accepted = await db.prepare("SELECT 1 AS w FROM notary_asks WHERE bot_id = ? AND chat_id = ? AND message_id = ? AND status = 'used'")
      .bind(botId, chatId, String(msg?.reply_to_message?.message_id ?? "")).first("w");
    if (accepted) return;
    const claimed = await db.prepare("INSERT OR IGNORE INTO notary_told (bot_id, note_id, at_ms) VALUES (?, ?, ?)")
      .bind(botId, noteId, nowMs).run();
    if (!claimed.meta?.changes) return;
    const word = code === "not-affirmative" && /\b(?:stop|hold|held)\b/i.exec(String(msg.text))?.[0].toLowerCase();
    try {
      await tell(chatId, Number(msg.message_id), `${NOT_ACCEPTED} ${word ? `It has the word "${word}" in it. ` : ""}${WHY[code] ?? `Something about the question didn't check out. ${ASK_AGAIN}`}`);
    } catch {
      // Not told, so a later fetch of the same update may try again.
      await db.prepare("DELETE FROM notary_told WHERE bot_id = ? AND note_id = ?").bind(botId, noteId).run();
      await logEvent(db, botId, "notice-failed", nowMs);
    }
  } catch { /* the notice is a courtesy: it never affects what is signed or refused */ }
}

const ALREADY_HANDLED = "answer-already-handled";

/** Before a yes typed without Reply is signed: answer the ask itself, saying his yes was taken for it and how to undo it.
 * Telegram returns its own copy of that ask, so one deleted or changed out of our sight is caught. Null when it stands. */
async function confirmShown(db: D1Database, botId: string, msg: TgMessage, recId: string, row: AskRow,
                            tell: TellOwner | undefined, nowMs: number): Promise<string | null> {
  if (!tell) return "ask-not-confirmed";
  const noteId = `${recId}:taken`;
  const claimed = await db.prepare("INSERT OR IGNORE INTO notary_told (bot_id, note_id, at_ms) VALUES (?, ?, ?)")
    .bind(botId, noteId, nowMs).run();
  if (!claimed.meta?.changes) return ALREADY_HANDLED;   // another copy of this answer is being handled, or was refused and explained
  let sent: TgMessage | void;
  try {
    sent = await tell(String(msg.chat.id), Number(row.message_id),
      "I'm reading your yes as the answer to this question. It counts only if the question hasn't changed since. Not what you meant? Send \"no\" to take it back.");
  } catch {
    // Not confirmed, so nothing is signed. A later fetch of the same update may try again.
    await db.prepare("DELETE FROM notary_told WHERE bot_id = ? AND note_id = ?").bind(botId, noteId).run();
    return "ask-not-confirmed";
  }
  const copy = sent?.reply_to_message;
  if (!copy || String(copy.message_id) !== row.message_id) return "reply-to-text-differs";
  return askDiffers(copy, row, botId);
}

/** Why an answer bound to no open ask still deserves a notice, or null when it is ordinary chat. */
async function unboundReason(db: D1Database, botId: string, chatId: string, msg: TgMessage): Promise<string | null> {
  const replied = msg?.reply_to_message;
  if (replied && typeof replied === "object") {
    const text = String(replied.text ?? "");
    if (String(replied?.from?.id ?? "") === botId && text.startsWith(NOT_ACCEPTED)) return "reply-to-notice";
    const known = await db.prepare("SELECT status FROM notary_asks WHERE bot_id = ? AND chat_id = ? AND message_id = ?")
      .bind(botId, chatId, String(replied.message_id)).first<string>("status");
    // An expired ask is still 'open' in the table. A ref line with no row is an ask the notary would not register.
    if (known === "open") return "ask-expired";
    // Another copy of this same answer may have just been signed, so an answered ask is not a refusal.
    if (known === "used" || known === "revoked") return null;
    return known || /^[ \t]*Approval ref:/m.test(text) ? "ask-not-valid" : null;
  }
  const sentAtMs = Number(msg?.date) * 1000;
  const waiting = await db.prepare(`SELECT 1 AS w FROM notary_asks WHERE bot_id = ? AND chat_id = ? AND status = 'open'
    AND asked_at_ms > ? AND asked_at_ms <= ?`).bind(botId, chatId, sentAtMs - UNREPLIED_WINDOW_MS, sentAtMs).first("w");
  return waiting ? "not-a-reply" : null;
}

export function hidesText(msg: TgMessage): boolean {
  // Buttons, link preview cards, and quoted or replied-to text are agent-chosen visible text outside the question.
  if (msg?.reply_markup?.inline_keyboard !== undefined) return true;
  if (msg?.reply_to_message !== undefined || msg?.quote !== undefined || msg?.external_reply !== undefined) return true;
  const preview = msg?.link_preview_options;
  if (preview && typeof preview === "object" && preview.is_disabled !== true) return true;
  if (Array.isArray(msg?.entities) && msg.entities.some((e: any) => e?.type === "url") && preview?.is_disabled !== true) return true;
  const entities = msg?.entities;
  if (entities === undefined) return false;
  return !Array.isArray(entities) || entities.some((e) => !VISIBLE_ENTITIES.has(String(e?.type)));
}

// Anything else the bot shows him after an ask is one more thing his "yes" could mean, whatever its wording. A new message
// shows up in Telegram's own numbering (see bindAsk), so only edits need a record. That record is written before the edit
// goes out, as "pending", so his answer can never overtake it.
const otherMessage = (messageId: string | number) => `other-message:${messageId}`;
const EDITS = /^(?:edit|stoppoll$|stopmessage|sendmessagedraft$)/;
const PENDING_EDIT_MS = 60_000;
const MIN_ANSWER_MS = 5000;
const LATE_EDIT_MS = 5 * 60_000;

/** A message the bot sent or edited. An ask is registered or re-read (streamed replies arrive as edits) with its exact
 * text and edit date; an edit that drops the ref line, or hides text, voids it. A used ask never reopens. */
async function noteOutbound(db: D1Database, env: NotaryEnv, botId: string, agent: string, msg: TgMessage,
                            owners: Set<string>, nowMs: number, edited: boolean): Promise<void> {
  const chatId = String(msg?.chat?.id ?? "");
  const messageId = Number(msg?.message_id);
  if (!owners.has(chatId) || msg?.chat?.type !== "private" || !Number.isSafeInteger(messageId)) return;
  if (String(msg?.from?.id ?? "") !== botId) return;
  const text = typeof msg.text === "string" ? msg.text : "";
  const hidden = hidesText(msg);
  const ask = hidden ? null : parseAsk(text);
  const saidAtMs = (edited ? Number(msg.edit_date) : Number(msg.date)) * 1000;
  // Telegram's own time says whether he saw the edit before he answered. Without it, the edit's pending record must stay.
  const isTime = (t: unknown) => typeof t === "number" && Number.isSafeInteger(t) && t > 0;
  if (edited && !(isTime(msg.edit_date) && isTime(msg.date))) throw new Error("edit without a time");
  // An old message turned into an ask may not have been noticed, so his answer to it needs a Reply too.
  const lateAsk = ask && edited && saidAtMs - Number(msg.date) * 1000 > LATE_EDIT_MS;
  if (Number.isFinite(saidAtMs) && (!ask || lateAsk)) await logEvent(db, botId, otherMessage(lateAsk ? "late" : messageId), saidAtMs);
  if (!ask) {
    if (edited) {
      await db.prepare("UPDATE notary_asks SET status = 'void' WHERE bot_id = ? AND chat_id = ? AND message_id = ? AND status = 'open'")
        .bind(botId, chatId, String(messageId)).run();
    }
    if (hidden && parseAsk(text)) await logEvent(db, botId, "ask-hides-text", nowMs);
    return;
  }
  const editDate = edited ? Number(msg.edit_date) : 0;
  const askedAtMs = (edited ? editDate : Number(msg.date)) * 1000;
  if (!Number.isFinite(askedAtMs) || !Number.isSafeInteger(editDate)) return;
  const key = await macKey(env);
  if (!key) {
    await logEvent(db, botId, "signing-key-unavailable", nowMs);
    return;
  }
  const askSha = await sha256Hex(text);
  const expiresAtMs = nowMs + ASK_TTL_MS;
  const fields = [botId, chatId, String(messageId), agent, ask.target, ask.step, ask.question, ask.hardLine, askSha,
    editDate, askedAtMs, expiresAtMs];
  const mac = await askMac(key, fields);
  await db.prepare(`INSERT INTO notary_asks (bot_id, chat_id, message_id, asked_by, target, step, question, hard_line,
      ask_sha256, edit_date, asked_at_ms, expires_at_ms, mac) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(bot_id, chat_id, message_id) DO UPDATE SET asked_by = excluded.asked_by, target = excluded.target,
      step = excluded.step, question = excluded.question, hard_line = excluded.hard_line,
      ask_sha256 = excluded.ask_sha256, edit_date = excluded.edit_date, asked_at_ms = excluded.asked_at_ms,
      expires_at_ms = excluded.expires_at_ms, mac = excluded.mac, status = 'open'
      WHERE notary_asks.status IN ('open', 'void')`)
    .bind(...fields.slice(0, 11), expiresAtMs, mac).run();
  await logEvent(db, botId, edited ? "ask-updated" : "ask-registered", nowMs);
}

interface AskRow {
  message_id: string; asked_by: string; target: string; step: string; question: string; hard_line: string | null;
  ask_sha256: string; edit_date: number; asked_at_ms: number; expires_at_ms: number; mac: string; status: string;
  record_id: string | null;
}

/** The open ask this owner message answers: the one it replies to, checked against the message Telegram itself attached,
 * or, typed without Reply, the only one waiting (Josh, 31 Dec 2026). */
async function bindAsk(db: D1Database, env: NotaryEnv, botId: string, chatId: string, msg: TgMessage,
                       nowMs: number): Promise<AskRow | string> {
  const replied = msg?.reply_to_message;
  const unlinked = replied === undefined && msg?.quote === undefined && msg?.external_reply === undefined;
  if (!unlinked && (!replied || typeof replied !== "object")) return "not-a-reply";
  let row: AskRow | null;
  // Off unless the setting says "on": then every yes needs a Reply, as before.
  if (unlinked && env.NOTARY_YES_WITHOUT_REPLY !== "on") return "not-a-reply";
  if (unlinked) {
    // Typed without Reply: it can only answer the one question waiting. A question voided or expired since he
    // wrote still counts as waiting, so losing one of two can't turn an unclear yes into an answer to the other.
    const rows = (await db.prepare(`SELECT * FROM notary_asks WHERE bot_id = ? AND chat_id = ?
      AND status IN ('open', 'void') AND expires_at_ms > ? LIMIT 2`).bind(botId, chatId, Number(msg?.date) * 1000).all<AskRow>()).results ?? [];
    if (rows.length > 1) return "several-waiting";
    row = rows[0]?.status === "open" && Number(rows[0].expires_at_ms) > nowMs ? rows[0] : null;
    if (!row) return "not-a-reply";
    // Telegram numbers the messages in a chat one after another, whoever sends them and by whatever route. His answer must
    // come straight after the ask, so nothing sent in between can be missed, recorded here or not.
    if (Number(msg?.message_id) !== Number(row.message_id) + 1) return "sent-something-since";
    // A yes this quick may have been on its way to something earlier when the ask appeared.
    const askedAt = Number(row.asked_at_ms);
    const answeredAt = Number(msg?.date) * 1000;
    if (!(answeredAt - askedAt >= MIN_ANSWER_MS)) return "answered-too-fast";
    // Edits of earlier messages, finished or under way. The streamed drafts of the ask itself don't count.
    const other = await db.prepare(`SELECT 1 AS w FROM notary_events WHERE bot_id = ? AND code LIKE 'other-message:%' AND code <> ?
      AND at_ms >= CASE WHEN code LIKE 'other-message:pending-%' THEN ? ELSE ? END AND at_ms <= ?`)
      .bind(botId, otherMessage(row.message_id), askedAt - PENDING_EDIT_MS, askedAt, answeredAt + 999).first("w");
    if (other) return "sent-something-since";
  } else {
    row = await db.prepare(`SELECT * FROM notary_asks WHERE bot_id = ? AND chat_id = ? AND message_id = ?
      AND status = 'open' AND expires_at_ms > ?`).bind(botId, chatId, String(replied.message_id), nowMs).first<AskRow>();
    if (!row) return "reply-to-not-an-open-ask";
  }
  const key = await macKey(env);
  if (!key) return "signing-key-unavailable";
  const fields = [botId, chatId, row.message_id, row.asked_by, row.target, row.step, row.question, row.hard_line,
    row.ask_sha256, Number(row.edit_date), Number(row.asked_at_ms), Number(row.expires_at_ms)];
  if (!await askMacOk(key, fields, row.mac)) return "ask-row-tampered";
  if (unlinked) return row;
  return await askDiffers(replied, row, botId) ?? row;
}

/** How Telegram's copy of an ask differs from the one recorded here, or null when it is the same. */
async function askDiffers(copy: TgMessage, row: AskRow, botId: string): Promise<string | null> {
  if (String(copy?.from?.id ?? "") !== botId) return "reply-to-not-this-bot";
  if (typeof copy.text !== "string" || await sha256Hex(copy.text) !== row.ask_sha256) return "reply-to-text-differs";
  if (Number(copy.edit_date ?? 0) !== Number(row.edit_date)) return "reply-to-edit-differs";
  return hidesText(copy) ? "ask-hides-text" : null;
}

async function signRecord(key: CryptoKey, unsigned: Record<string, unknown>): Promise<Record<string, unknown>> {
  const sig = await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(canonicalJson(unsigned)));
  return { ...unsigned, sig: btoa(String.fromCharCode(...new Uint8Array(sig))) };
}

/** An update fetched from Telegram: if it is the owner answering an open ask, sign and store one record. */
export function recordIdFor(botId: string, chatId: string, messageId: number): Promise<string> {
  return sha256Hex(`telegram|${botId}:${chatId}|${messageId}`).then((h) => "ch-" + h.slice(0, 20));
}

/** He took it back: drop the record. Fails closed; an agent that withholds the update can still delay this. */
async function revoke(db: D1Database, botId: string, recId: string, code: string, nowMs: number): Promise<void> {
  // Mark the ask revoked in the same batch, so a duplicate in-flight copy of the yes can never store it again.
  // The tombstone also covers an answer that has not made a record yet.
  // The row goes afterwards, on its own: a refusal an agent filed points at it, so the database won't delete it, and that
  // must not undo the withdrawal. A row left behind is never offered or claimed, and is purged with its refusals.
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO notary_withdrawn (bot_id, rec_id, at_ms) VALUES (?, ?, ?)").bind(botId, recId, nowMs),
    db.prepare("UPDATE notary_asks SET status = 'revoked' WHERE bot_id = ? AND record_id = ?").bind(botId, recId),
  ]);
  let withdrew = true;
  try {
    withdrew = Boolean((await db.prepare("DELETE FROM approvals WHERE id = ?").bind(recId).run()).meta?.changes);
  } catch { /* still there, and withdrawn */ }
  if (withdrew) await logEvent(db, botId, code, nowMs);
}

// A stop typed without Reply withdraws every approval he gave before it, for as long as that approval lasts (up to 24 hours).
// It was the last ten minutes until yeses lasted longer than that. One he sent before the yes withdraws nothing.
export function stopReaches(record: { said_at?: unknown } | null, stopAtMs: number): boolean {
  return Date.parse(String(record?.said_at ?? "")) <= stopAtMs;
}
const WITHDRAWN_NOTE = "\u21a9\ufe0f Withdrawn. Your earlier yes in this chat no longer approves anything. Anything already done isn't undone. Please have the agent ask you again.";

/** "no wait" typed without Reply: withdraw every approval of his still in force in this chat, and tell him once. */
async function stopRecent(db: D1Database, botId: string, chatId: string, msg: TgMessage, nowMs: number, notices: Notice[],
                          tell?: TellOwner): Promise<boolean> {
  // An edit is said when he edits it.
  const sentAtMs = Number(msg?.edit_date || msg?.date) * 1000;
  // Only his own words count: a forwarded message or one sent through a bot is not a stop.
  const forwarded = Boolean(msg.forward_origin || msg.forward_from || msg.forward_from_chat || msg.forward_date || msg.forward_sender_name);
  if (forwarded || msg.via_bot || msg?.from?.is_bot || msg.sender_business_bot || msg.business_connection_id) return false;
  if (!Number.isFinite(sentAtMs) || !meansStop(typeof msg?.text === "string" ? msg.text : "")) return false;
  const rows = (await db.prepare(`SELECT n.record_id AS record_id, a.record_json AS record_json FROM notary_asks n
      JOIN approvals a ON a.id = n.record_id WHERE n.bot_id = ? AND n.chat_id = ? AND n.status = 'used'
      AND a.expires_at_us > ?`).bind(botId, chatId, nowMs * 1000).all<{ record_id: string; record_json: string }>()).results ?? [];
  const live = rows.filter((r) => {
    try { return stopReaches(JSON.parse(r.record_json), sentAtMs); } catch { return false; /* unreadable: leave it */ }
  });
  if (!live.length) return false;
  for (const r of live) await revoke(db, botId, r.record_id, "revoked-by-stop", nowMs);
  const noteId = `${await recordIdFor(botId, chatId, Number(msg.message_id))}:stop`;
  notices.push(async () => {
    if (!tell || msg?.chat?.type !== "private" || chatId !== String(msg?.from?.id ?? "")) return;
    try {
      const claimed = await db.prepare("INSERT OR IGNORE INTO notary_told (bot_id, note_id, at_ms) VALUES (?, ?, ?)")
        .bind(botId, noteId, nowMs).run();
      if (!claimed.meta?.changes) return;
      try {
        await tell(chatId, Number(msg.message_id), WITHDRAWN_NOTE);
      } catch {
        await db.prepare("DELETE FROM notary_told WHERE bot_id = ? AND note_id = ?").bind(botId, noteId).run();
        await logEvent(db, botId, "notice-failed", nowMs);
      }
    } catch { /* the notice is a courtesy */ }
  });
  return true;
}

// Anything he says that isn't a yes or a thank-you, kept before the rest of the message is looked at. His yes can be waiting
// on Telegram while it is checked, so a "no" sent after it may be read first, when there is no approval to withdraw yet.
// The signing looks here, in the same step that claims the ask. Nothing is kept once no ask is open: the ordinary
// withdrawals cover an approval that exists.
// Telegram numbers messages in order, so the number says which came first within a second. An edit goes by its time alone.
const ownerNo = (chatId: string, about: string | number, id = 0) => `owner-no:${chatId}:${about}:${String(id).padStart(16, "0")}`;
const AN_EDIT = Number.MAX_SAFE_INTEGER;
async function noteNo(db: D1Database, botId: string, chatId: string, msg: TgMessage, nowMs: number): Promise<void> {
  const text = typeof msg.text === "string" ? msg.text : "";
  const replied = msg?.reply_to_message;
  const about = replied && typeof replied === "object" && Number.isSafeInteger(Number(replied.message_id)) ? String(replied.message_id) : null;
  const ask = about && await db.prepare(`SELECT target, step, question, hard_line AS hardLine FROM notary_asks WHERE bot_id = ? AND chat_id = ?
    AND message_id = ?`).bind(botId, chatId, about).first<{ target: string; step: string; question: string; hardLine: string | null }>();
  const stop = meansStop(text);
  if (!stop && text.length <= 400 && (onlyCourtesy(text) || !withdraws(text, ask || { target: "", step: "", question: "" }))) return;
  const saidAtMs = Number(msg.edit_date || msg.date) * 1000;
  // Under one of the agent's other messages, only a plain stop is about the approval.
  const id = msg.edit_date ? AN_EDIT : Number(msg.message_id);
  const codes = [about === null || (stop && !ask) ? ownerNo(chatId, "any", id) : null, about === null ? null : ownerNo(chatId, about, id)];
  for (const code of codes) {
    if (code) await db.prepare(`INSERT INTO notary_events (at_ms, bot_id, code) SELECT ?, ?, ? WHERE EXISTS
      (SELECT 1 FROM notary_asks WHERE bot_id = ? AND chat_id = ? AND status = 'open')`)
      .bind(saidAtMs > 0 ? saidAtMs : nowMs, botId, code, botId, chatId).run();
  }
}
// Said after the yes, about that ask, about the yes itself, or about nothing in particular.
const SAID_NO = `SELECT 1 FROM notary_events WHERE bot_id = ? AND at_ms >= ?
  AND ((code > ? AND code <= ?) OR (code > ? AND code <= ?) OR (code > ? AND code <= ?))`;

async function noteInbound(db: D1Database, env: NotaryEnv, botId: string, agent: string, update: TgMessage,
                           owners: Set<string>, nowMs: number, editedInBatch: Set<string>, notices: Notice[],
                           tell?: TellOwner): Promise<void> {
  const edited = update?.edited_message;
  const msg = update?.message ?? edited;
  if (!msg || !owners.has(String(msg?.from?.id ?? ""))) return;
  const chatId = String(msg?.chat?.id ?? "");
  const messageId = Number(msg?.message_id);
  if (!Number.isSafeInteger(messageId)) return;
  await noteNo(db, botId, chatId, msg, nowMs);
  if (edited) {
    // An edited answer never counts, and an edit to one that already made a record withdraws it.
    const editedId = await recordIdFor(botId, chatId, messageId);
    await revoke(db, botId, editedId, "revoked-by-edit", nowMs);
    // An edited later reply to an approved ask reads like a new one: a "thanks" he edits into "no wait" withdraws it.
    const repliedTo = msg?.reply_to_message?.message_id;
    if (repliedTo !== undefined && repliedTo !== null) {
      const ownYes = String(msg?.reply_to_message?.from?.id ?? "") === String(msg?.from?.id ?? "") && Number.isSafeInteger(Number(repliedTo))
        ? await recordIdFor(botId, chatId, Number(repliedTo)) : null;
      const row = await db.prepare(`SELECT record_id, target, step, question, hard_line AS hardLine FROM notary_asks WHERE bot_id = ? AND chat_id = ?
        AND status IN ('used', 'revoked') AND (message_id = ? OR (? IS NOT NULL AND record_id = ?))`)
        .bind(botId, chatId, String(repliedTo), ownYes, ownYes)
        .first<{ record_id: string | null; target: string; step: string; question: string; hardLine: string | null }>();
      const n = typeof msg.text === "string" ? msg.text : "";
      if (row?.record_id && row.record_id !== editedId && withdraws(n, row)) {
        await revoke(db, botId, row.record_id, "revoked-by-edit", nowMs);
      }
    }
    // Edits of ordinary chat are not answers: only an edit of a message he sent as an answer gets a notice.
    notices.push(async () => {
      const wasAnswer = await db.prepare("SELECT 1 AS w FROM notary_asks WHERE bot_id = ? AND record_id = ?").bind(botId, editedId).first("w")
        || await db.prepare("SELECT 1 AS w FROM notary_asks WHERE bot_id = ? AND chat_id = ? AND message_id = ?")
          .bind(botId, chatId, String(msg?.reply_to_message?.message_id ?? "")).first("w");
      if (wasAnswer) await tellRefused(db, botId, msg, `${editedId}:${Number(msg.edit_date) || 0}`, "edited", tell, nowMs);
    });
    // An unlinked message he edits into a stop ("ok" into "no wait") withdraws his recent yes too.
    const editReplied = msg?.reply_to_message;
    const editToOther = editReplied && typeof editReplied === "object" && !await db.prepare(
      "SELECT 1 AS w FROM notary_asks WHERE bot_id = ? AND chat_id = ? AND message_id = ?").bind(botId, chatId, String(editReplied.message_id)).first("w");
    if (!editReplied || editToOther) await stopRecent(db, botId, chatId, msg, nowMs, notices, tell);
    return;
  }
  if (editedInBatch.has(`${chatId}:${messageId}`)) {
    await logEvent(db, botId, "edited", nowMs);
    return;
  }
  const replied = msg?.reply_to_message;
  if (replied && typeof replied === "object") {
    // A negative reply to an ask he already approved withdraws that approval.
    // He may reply to the ask, or to his own yes ("no wait" under the yes he sent).
    const ownYes = String(replied?.from?.id ?? "") === String(msg?.from?.id ?? "") && Number.isSafeInteger(Number(replied.message_id))
      ? await recordIdFor(botId, chatId, Number(replied.message_id)) : null;
    const answered = await db.prepare(`SELECT record_id, status, target, step, question, hard_line AS hardLine FROM notary_asks WHERE bot_id = ? AND chat_id = ?
      AND status IN ('used', 'revoked') AND (message_id = ? OR (? IS NOT NULL AND record_id = ?))`)
      .bind(botId, chatId, String(replied.message_id), ownYes, ownYes)
      .first<{ record_id: string; status: string; target: string; step: string; question: string; hardLine: string | null }>();
    const used = answered?.record_id;
    if (used) {
      const n = (typeof msg.text === "string" ? msg.text : "");
      const id = await recordIdFor(botId, chatId, messageId);
      // Only a thank-you or a plain repeat of the yes keeps it.
      if (withdraws(n, answered)) {
        await revoke(db, botId, used, "revoked-by-reply", nowMs);
        notices.push(() => tellRefused(db, botId, msg, id, "ask-withdrawn", tell, nowMs));
      } else {
        await logEvent(db, botId, "ask-already-used", nowMs);
        // A second yes to a live approval changes nothing. One to a withdrawn approval does not bring it back.
        if (answered.status === "revoked" && id !== used) notices.push(() => tellRefused(db, botId, msg, id, "ask-withdrawn", tell, nowMs));
      }
      return;
    }
  }
  // A stop without Reply, or as a Reply to one of the agent's other messages ("Merging PR 12 now"), not to a question.
  const toOtherMessage = replied && typeof replied === "object" && !await db.prepare(
    "SELECT 1 AS w FROM notary_asks WHERE bot_id = ? AND chat_id = ? AND message_id = ?").bind(botId, chatId, String(replied.message_id)).first("w");
  if ((!(replied && typeof replied === "object") || toOtherMessage) && await stopRecent(db, botId, chatId, msg, nowMs, notices, tell)) return;
  const recId = await recordIdFor(botId, chatId, messageId);
  if (await db.prepare("SELECT 1 AS w FROM notary_withdrawn WHERE bot_id = ? AND rec_id = ?").bind(botId, recId).first("w")) {
    await logEvent(db, botId, "withdrawn", nowMs);
    return;
  }
  const bound = await bindAsk(db, env, botId, chatId, msg, nowMs);
  // Only a direct reply carries Telegram's copy of the question he saw. The asking agent holds the bot token and can
  // delete or edit an ask straight at Telegram, unseen here. So a yes typed without Reply never clears a hard line, and
  // before it is signed the notary answers the ask itself and compares Telegram's copy with its own (confirmShown).
  if (typeof bound === "string") {
    if (bound !== "not-a-reply") await logEvent(db, botId, bound, nowMs);
    // Unclear when he said it, so it stays unclear: fetched again later, it can't answer whichever question is left.
    if (["several-waiting", "sent-something-since", "answered-too-fast"].includes(bound) && meantYes(String(msg?.text ?? ""))) {
      await db.prepare("INSERT OR IGNORE INTO notary_withdrawn (bot_id, rec_id, at_ms) VALUES (?, ?, ?)").bind(botId, recId, nowMs).run();
    }
    notices.push(async () => {
      const why = bound === "not-a-reply" || bound === "reply-to-not-an-open-ask" ? await unboundReason(db, botId, chatId, msg) : bound;
      if (why) await tellRefused(db, botId, msg, recId, why, tell, nowMs);
    });
    return;
  }
  const replyTo = `telegram:${botId}:${chatId}:${bound.message_id}`;
  const cnt = await db.prepare(`SELECT COUNT(*) AS n FROM notary_asks WHERE bot_id = ? AND chat_id = ? AND status = 'open'
    AND expires_at_ms > ?`).bind(botId, chatId, nowMs).first<number>("n");
  const pendingCount = Math.max(Number(cnt ?? 1), 1);
  const ask: Ask = {
    requestId: replyTo, chatId, askedAtMs: Number(bound.asked_at_ms),
    target: bound.target, step: bound.step, question: bound.question, askedBy: bound.asked_by, hardLine: bound.hard_line,
    expiresAtMs: Number(bound.expires_at_ms), pendingCount,
  };
  const unlinked = msg?.reply_to_message === undefined;
  const ev = telegramEvent(msg, unlinked ? "" : replyTo, Boolean(edited));
  let risk: "low" | "hard_line";
  try {
    if (unlinked && needsReply(ask) && !namesOnlyPart(ev.text, ask)) throw new Declined("hard-line-needs-reply");
    risk = checkTelegramEvent(ev, ask, owners, nowMs);
    if (unlinked && risk !== "low") throw new Declined("hard-line-needs-reply");
  } catch (err) {
    const code = err instanceof Declined ? err.code : "check-error";
    await logEvent(db, botId, code, nowMs);
    notices.push(() => tellRefused(db, botId, msg, recId, code, tell, nowMs));
    return;
  }
  const key = await signingKey(env);
  if (!key) {
    await logEvent(db, botId, "signing-key-unavailable", nowMs);
    notices.push(() => tellRefused(db, botId, msg, recId, "signing-key-unavailable", tell, nowMs));
    return;
  }
  if (unlinked) {
    const differs = await confirmShown(db, botId, msg, recId, bound, tell, nowMs);
    if (differs) {
      await logEvent(db, botId, differs, nowMs);
      if (differs !== ALREADY_HANDLED) notices.push(() => tellRefused(db, botId, msg, recId, differs, tell, nowMs));
      return;
    }
  }
  const { record, expiresMs } = await signedTelegramRecord(key, env.NOTARY_KEY_ID || "notary-1",
    recId, botId, agent, ev, ask, nowMs, risk, "typed", recordTtlMs(risk, ask, ev.text));
  const saidNo = [botId, ev.sentAtMs, ...["any", bound.message_id, messageId]
    .flatMap((about) => [ownerNo(chatId, about, messageId), ownerNo(chatId, about, AN_EDIT)])];
  // Claim the ask and store the record together: either both happen or neither does.
  const [, stored] = await db.batch([
    db.prepare(`UPDATE notary_asks SET status = 'used', record_id = ?
      WHERE bot_id = ? AND chat_id = ? AND message_id = ? AND status = 'open' AND expires_at_ms > ?
        AND NOT EXISTS (SELECT 1 FROM notary_withdrawn WHERE bot_id = ? AND rec_id = ?) AND NOT EXISTS (${SAID_NO})`)
      .bind(recId, botId, chatId, bound.message_id, nowMs, botId, recId, ...saidNo),
    db.prepare(`INSERT INTO approvals (id, expires_at_us, record_json)
      SELECT ?, ?, ? WHERE changes() > 0 AND EXISTS (SELECT 1 FROM notary_asks WHERE bot_id = ? AND chat_id = ? AND message_id = ?
        AND status = 'used' AND record_id = ?) ON CONFLICT(id) DO NOTHING`)
      .bind(recId, expiresMs * 1000, canonicalJson(record), botId, chatId, bound.message_id, recId),
  ]) as { meta?: { changes?: number } }[];
  if (!stored?.meta?.changes && await db.prepare(SAID_NO).bind(...saidNo).first()) {
    await logEvent(db, botId, "said-no-since", nowMs);
    notices.push(() => tellRefused(db, botId, msg, recId, "ask-withdrawn", tell, nowMs));
    return;
  }
  await logEvent(db, botId, stored?.meta?.changes ? (risk === "hard_line" ? "signed-hard-line" : "signed") : "ask-already-used", nowMs);
}

export function telegramEvent(msg: TgMessage, replyTo: string, edited: boolean): OwnerEvent {
  return {
    chatId: String(msg.chat?.id ?? ""), chatType: String(msg.chat?.type ?? ""), senderId: String(msg.from?.id ?? ""),
    messageId: String(Number(msg.message_id)), text: typeof msg.text === "string" ? msg.text : "",
    sentAtMs: Number(msg.date) * 1000, inbound: true, replyTo,
    forwarded: Boolean(msg.forward_origin || msg.forward_from || msg.forward_from_chat || msg.forward_date || msg.forward_sender_name),
    viaBot: Boolean(msg.via_bot || msg.from?.is_bot || msg.sender_business_bot || msg.business_connection_id),
    edited: Boolean(edited || msg.edit_date),
  };
}

export async function signedTelegramRecord(key: CryptoKey, keyId: string, recId: string, botId: string,
    agent: string, ev: OwnerEvent, ask: Ask, nowMs: number, risk: "low" | "hard_line", kind: "typed" | "owner_declined",
    ttlMs = risk === "hard_line" ? HARD_TTL_MS : LOW_TTL_MS) {
  const expiresMs = Math.min(nowMs, ev.sentAtMs) + ttlMs;
  const record = await signRecord(key, {
    v: 1, id: recId, kind, claude_msg_id: "", said_at: isoUtc(ev.sentAtMs), issued_at: isoUtc(nowMs),
    expires_at: isoUtc(expiresMs), scope: { targets: [ask.target], steps: [ask.step] }, risk,
    key_id: keyId, words: ev.text,
    channel: "telegram", chat: "telegram:private", msg_ref: `telegram:${botId}:${ev.messageId}`,
    request_id: ask.requestId, taken_by: agent, asked_by: ask.askedBy, said_at_awst: awst(ev.sentAtMs),
    expires_at_awst: awst(expiresMs), question: ask.question,
  });
  return { record, expiresMs };
}

async function purgeOld(db: D1Database, nowMs: number): Promise<void> {
  await db.prepare("DELETE FROM notary_events WHERE at_ms < ?").bind(nowMs - PURGE_AFTER_MS).run();
  await db.prepare("DELETE FROM notary_asks WHERE expires_at_ms < ?").bind(nowMs - PURGE_AFTER_MS).run();
  await db.prepare("DELETE FROM notary_told WHERE at_ms < ?").bind(nowMs - PURGE_AFTER_MS).run();
  // Answers older than the 10-minute freshness window can never be signed, so old tombstones are safe to drop.
  await db.prepare("DELETE FROM notary_withdrawn WHERE at_ms < ?").bind(nowMs - PURGE_AFTER_MS).run();
}

const TEXT_ENCODER = new TextEncoder();

/** Read a Bot API JSON response and notarise what it shows. Never throws; one bad item never stops the rest. True when all of it was read. */
export async function notarise(env: NotaryEnv, botId: string, method: string, body: string, nowMs = Date.now(),
                                tell?: TellOwner): Promise<boolean> {
  const agent = botAgents(env).get(botId);
  const owners = ownerIds(env);
  const m = method.toLowerCase();
  if (!agent || owners.size === 0 || !env.OPS_DB || !WATCHED.test(m)) return false;
  if (body.length > MAX_PARSE_BYTES || (body.length > Math.floor(MAX_PARSE_BYTES / 3) && TEXT_ENCODER.encode(body).byteLength > MAX_PARSE_BYTES)) {
    try {
      await ensureSchema(env.OPS_DB);
      await logEvent(env.OPS_DB, botId, "body-too-large", nowMs);
    } catch {
      // Never throw from notarise().
    }
    return false;
  }
  let parsed: any;
  try {
    parsed = JSON.parse(body);
    if (parsed?.ok !== true) return false;
    await ensureSchema(env.OPS_DB);
  } catch {
    return false;
  }
  const items = m === "getupdates" ? (Array.isArray(parsed.result) ? parsed.result : []) : [parsed.result];
  const editedInBatch = new Set<string>();
  const notices: Notice[] = [];
  for (const item of items) {
    const e = item?.edited_message;
    if (e) editedInBatch.add(`${e?.chat?.id}:${e?.message_id}`);
  }
  let allRead = true;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    try {
      if (m === "getupdates") await noteInbound(env.OPS_DB, env, botId, agent, item, owners, nowMs, editedInBatch, notices, tell);
      else await noteOutbound(env.OPS_DB, env, botId, agent, item, owners, nowMs, m === "editmessagetext");
    } catch {
      allRead = false;
      await logEvent(env.OPS_DB, botId, "item-error", nowMs).catch(() => undefined);
    }
  }
  await Promise.all(notices.map((notice) => notice().catch(() => undefined)));
  if (m === "getupdates" && Math.random() < 0.01) await purgeOld(env.OPS_DB, nowMs).catch(() => undefined);
  return allRead;
}

function notaryError(status: number, description: string): Response {
  return new Response(JSON.stringify({ ok: false, error_code: status, description }), {
    status, headers: { "content-type": "application/json" },
  });
}

type BotRoute =
  | { isFile: false; botId: string; token: string; method: string; canonicalPath: string }
  | { isFile: true; botId: string; token: string; filePath: string; canonicalPath: string };

function parseBotRoute(pathname: string): BotRoute | null {
  const apiMatch = BOT_API_PATH.exec(pathname);
  if (apiMatch) {
    const [, botId, token, method] = apiMatch;
    return { isFile: false, botId, token, method, canonicalPath: `/bot${botId}:${token}/${method}` };
  }
  const fileMatch = BOT_FILE_PATH.exec(pathname);
  if (fileMatch) {
    const [, botId, token, filePath] = fileMatch;
    if (filePath.split("/").some((seg) => seg === "." || seg === "..")) return null;
    return { isFile: true, botId, token, filePath, canonicalPath: `/file/bot${botId}:${token}/${filePath}` };
  }
  return null;
}

function parseContentLength(raw: string | null): number | "invalid" | "overflow" | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return "overflow";
  return value;
}

async function readBoundedBody(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export default {
  async fetch(request: Request, env: NotaryEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response(JSON.stringify({ ok: true, service: "approval-notary" }), {
      headers: { "content-type": "application/json" },
    });
    const route = parseBotRoute(url.pathname);
    if (!route) return notaryError(404, "Not Found");
    if (!botAgents(env).has(route.botId)) return notaryError(403, "Forbidden");
    const logBodyTooLarge = () => {
      if (!env.OPS_DB) return;
      ctx.waitUntil(
        ensureSchema(env.OPS_DB)
          .then(() => logEvent(env.OPS_DB, route.botId, "body-too-large", Date.now()))
          .catch(() => undefined),
      );
    };
    const httpMethod = request.method.toUpperCase();
    if (route.isFile && httpMethod !== "GET" && httpMethod !== "HEAD") {
      return notaryError(405, "Method Not Allowed");
    }
    const rawContentLength = request.headers.get("content-length");
    if (request.headers.has("transfer-encoding") && rawContentLength !== null) {
      return notaryError(400, "Bad Request");
    }
    const declaredLength = parseContentLength(rawContentLength);
    if (declaredLength === "invalid") return notaryError(400, "Bad Request");
    const hasBodyMethod = httpMethod !== "GET" && httpMethod !== "HEAD";
    if (!hasBodyMethod && (request.headers.has("transfer-encoding") || declaredLength === "overflow" || (typeof declaredLength === "number" && declaredLength > 0))) {
      return notaryError(400, "Bad Request");
    }
    const upstream = new URL(route.canonicalPath + url.search, TELEGRAM_API);
    if (upstream.origin !== TELEGRAM_API) return notaryError(404, "Not Found");
    const headers = new Headers(request.headers);
    for (const name of [...headers.keys()]) {
      const lower = name.toLowerCase();
      if (lower === "host" || lower.startsWith("cf-") || lower.startsWith("x-forwarded") || HOP_BY_HOP_HEADERS.has(lower)) {
        headers.delete(name);
      }
    }
    const init: RequestInit = { method: httpMethod, headers, redirect: "manual" };
    const watched = !route.isFile && WATCHED.test(route.method.toLowerCase());
    let streamOverflow = false;
    if (!hasBodyMethod) {
      headers.delete("content-length");
    } else {
      const maxBytes = watched ? MAX_REQUEST_BYTES : MAX_UPLOAD_BYTES;
      if (declaredLength === "overflow" || (typeof declaredLength === "number" && declaredLength > maxBytes)) {
        logBodyTooLarge();
        return notaryError(413, "Payload Too Large");
      }
      headers.delete("content-length");
      if (watched) {
        if (request.body) {
          const bodyBytes = await readBoundedBody(request.body, MAX_REQUEST_BYTES);
          if (bodyBytes === null) {
            logBodyTooLarge();
            return notaryError(413, "Payload Too Large");
          }
          init.body = bodyBytes;
        }
      } else if (request.body && typeof declaredLength === "number") {
        // The runtime holds the body to its declared length, and passing the same stream on keeps that length upstream.
        init.body = request.body;
      } else if (request.body) {
        let total = 0;
        init.body = request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            total += chunk.byteLength;
            if (total > MAX_UPLOAD_BYTES) {
              streamOverflow = true;
              controller.error(new Error("Payload Too Large"));
              return;
            }
            controller.enqueue(chunk);
          },
        }));
      }
    }
    const method = route.isFile ? "" : route.method.toLowerCase();
    let pendingEdit = "";
    if (EDITS.test(method) && env.OPS_DB && botAgents(env).has(route.botId)) {
      pendingEdit = otherMessage(`pending-${crypto.randomUUID()}`);
      try {
        await ensureSchema(env.OPS_DB);
        await logEvent(env.OPS_DB, route.botId, pendingEdit, Date.now());
      } catch {
        return notaryError(503, "Service Unavailable");   // an edit nobody recorded could change what his next yes means
      }
    }
    // Only a text edit can be settled: refused by Telegram, or read in full below. Any other edit's record stays.
    const settleEdit = () => env.OPS_DB.prepare("DELETE FROM notary_events WHERE bot_id = ? AND code = ?").bind(route.botId, pendingEdit).run();
    let response: Response;
    try {
      response = await fetch(upstream.toString(), init);
    } catch (err) {
      if (streamOverflow) {
        logBodyTooLarge();
        return notaryError(413, "Payload Too Large");
      }
      throw err;
    }
    if (streamOverflow) {
      logBodyTooLarge();
      return notaryError(413, "Payload Too Large");
    }
    if (pendingEdit && response.status >= 400 && response.status < 500) ctx.waitUntil(settleEdit().catch(() => undefined));
    const type = (response.headers.get("content-type") || "").toLowerCase();
    if (!watched || !type.includes("application/json") || response.status === 204 || response.status === 304) return response;
    const body = await response.text();
    // Sent straight to Telegram, not back through this Worker, so a notice is never read as an ask.
    const tell: TellOwner = async (chatId, replyTo, text) => {
      const sent = await fetch(`${TELEGRAM_API}/bot${route.botId}:${route.token}/sendMessage`, {
        method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000), redirect: "manual",
        body: JSON.stringify({ chat_id: chatId, text, reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }),
      });
      if (!sent.ok) throw new Error("notice not sent");
      return (await sent.json<{ result?: TgMessage }>())?.result;
    };
    ctx.waitUntil((async () => {
      const read = await notarise(env, route.botId, route.method, body, Date.now(), tell);
      if (read && pendingEdit) await settleEdit().catch(() => undefined);
    })());
    // The body was decoded once; drop length and encoding headers so the client does not decode it again.
    const out = new Headers(response.headers);
    out.delete("content-length");
    out.delete("content-encoding");
    return new Response(body, { status: response.status, statusText: response.statusText, headers: out });
  },
};
