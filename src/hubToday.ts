import { verifyOwnerHubAuth } from "./dashboard";
import { readStopGate } from "./estop";
import { createPaperclipTask, csrfProblem } from "./hubActions";
import { hubSettings } from "./hubSettings";
import { checkStoreSendPatientData, jsonResponse, parseBoundedJsonObject, redactSecrets } from "./security";
import { sendApprovalTelegramMessage } from "./telegram";
import type { Env } from "./types";

/**
 * The Today list (Josh asked for it on 1 Jan 2027): what waits on him, with Yes, No and Later; one-line capture; and two
 * set times a day when he is told that questions are waiting.
 *
 * Rules that live here, not on the page:
 * - Only Josh's own sign-in can answer or capture. Agents can ask, read, take and close, never answer.
 * - An answer belongs to the exact wording he saw. New wording clears it.
 * - A question that needs his typed words (clinical sign-off, guards, the patient filter, the emergency stop, permanent
 *   deletion) can't be given a Yes here. The agent's flag or the wording is enough to make it one.
 * - All text passes the Hub's own filter before it is stored, so before it reaches Todoist, Paperclip or Telegram.
 * - Nothing is erased: dropping a captured line or closing a question only marks it.
 */
export const HUB_TODAY_PATH = "/hub-api/today";
const AWST_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
const ROUND_WINDOW_MIN = 60;
const MAX_OPEN = 40;
const MAX_URGENT_PINGS_A_DAY = 5;
const TODAY_URL = "https://hub.joshsimpson.me/#today";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS today_asks (id TEXT PRIMARY KEY, title TEXT NOT NULL, why TEXT NOT NULL, yes_means TEXT NOT NULL, link TEXT, agent TEXT NOT NULL,
    typed INTEGER NOT NULL, urgent INTEGER NOT NULL, version INTEGER NOT NULL, answer TEXT, answered_at INTEGER, later_until INTEGER, taken_at INTEGER, pinged_at INTEGER, closed_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS today_captures (id TEXT PRIMARY KEY, text TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, status TEXT NOT NULL, ref TEXT, filed_at INTEGER)`,
  "CREATE TABLE IF NOT EXISTS today_rounds (slot TEXT PRIMARY KEY, sent_at INTEGER NOT NULL)",
];
let readyDb: D1Database | null = null;
async function todayDb(env: Env): Promise<D1Database> {
  const db = env.OPS_DB;
  if (!db) throw new Error("today_unavailable");
  if (readyDb !== db) {
    await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
    readyDb = db;
  }
  return db;
}

interface Ask {
  id: string; title: string; why: string; yes_means: string; link: string | null; agent: string; typed: number; urgent: number; version: number;
  answer: "yes" | "no" | "later" | null; answered_at: number | null; later_until: number | null; taken_at: number | null; pinged_at: number | null; closed_at: number | null;
}
interface Capture { id: string; text: string; kind: string; created_at: number; status: string; ref: string | null; filed_at: number | null }

/** A refusal whose code is safe to show. */
class TodayError extends Error {
  readonly status: number;
  constructor(code: string, status = 400) { super(code); this.status = status; }
}

const clean = (v: unknown, max: number): string => (typeof v === "string" ? redactSecrets(v.slice(0, 4000)).replace(/\s+/g, " ").trim().slice(0, max) : "");
/** For a question: refused when too long, never cut, so he sees all of it and the wording check reads all of it. */
function whole(name: string, v: unknown, max: number): string {
  const text = typeof v === "string" ? redactSecrets(v).replace(/\s+/g, " ").trim() : "";
  if (!text) throw new TodayError(`today: ${name} is needed`);
  if (text.length > max || (v as string).length > max * 2) throw new TodayError(`today: ${name} is too long, ${max} characters at most`);
  return screened(text);
}
/** The Hub's own patient check, in whichever form is installed, before anything is stored or sent on. */
function screened(text: string): string {
  if (checkStoreSendPatientData(text).blocked) throw new TodayError("patient_details");
  return text;
}
const ID = /^[a-z0-9][a-z0-9-]{2,63}$/;
const idOf = (v: unknown): string => {
  if (typeof v !== "string" || !ID.test(v)) throw new TodayError("invalid_id");
  return v;
};

/** Wording that means the answer has to be Josh's own typed words, whatever the agent said. Wide on purpose: No and Later still work. */
const TYPED_WORDS = /\b(?:clinical\w*|guidelines?|medications?|dos(?:e|es|age|ing)|prescri\w*|patients?|privacy|phi|redact\w*|guard\w*|hard[ -]?(?:stops?|lines?)|e-?stop\w*|emergency\W{0,3}stops?|kill\W{0,3}switch\w*|stop (?:switch|button|test|gate)|(?:the|a) stop|sign\w*[ -](?:\w+ )?off|signoffs?|permanent\w*|irrevers\w*|(?:can(?:not|['’]?t)|unable to) be (?:undone|reversed|recovered|restored)|no undo|(?:for good|forever)|delet\w*|destroy\w*|eras(?:e|es|ed|ing|ure)|wip(?:e|es|ed|ing)|purg\w*|(?:drop|empty|truncate)\w*\b.{0,40}\b(?:tables?|databases?|bins?|trash|buckets?|folders?|backups?)|library\b.{0,40}\b(?:live|upload\w*|releas\w*|publish\w*)|(?:publish|releas|upload)\w*\b.{0,40}\blibrary)\b/i;
export const needsTypedWords = (text: string): boolean => TYPED_WORDS.test(text);

const LINK_HOSTS = /^(?:claude\.ai|github\.com|app\.todoist\.com|(?:[a-z0-9-]+\.)*joshsimpson\.me)$/;
function safeLink(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  try {
    const u = new URL(String(v));
    if (u.protocol === "https:" && !u.username && !u.password && !u.port && LINK_HOSTS.test(u.hostname)) {
      const plain = decodeURIComponent(u.toString());
      if (plain.length <= 400 && redactSecrets(plain) === plain) return u.toString();
    }
  } catch { /* refused below */ }
  throw new TodayError("invalid_link");
}

const perthDay = (ms: number): string => new Date(ms + AWST_MS).toISOString().slice(0, 10);
const perthAt = (day: string, hhmm: string): number => Date.parse(`${day}T${hhmm}:00+08:00`);

/** An unanswered question, or one whose Later has run out. */
const waiting = (a: Ask, nowMs: number): boolean => a.closed_at === null && (a.answer === null || (a.answer === "later" && (a.later_until ?? 0) <= nowMs));

async function openAsks(db: D1Database): Promise<Ask[]> {
  return (await db.prepare("SELECT * FROM today_asks WHERE closed_at IS NULL ORDER BY urgent DESC, version").all<Ask>()).results ?? [];
}
const getAsk = (db: D1Database, id: string) => db.prepare("SELECT * FROM today_asks WHERE id = ?").bind(id).first<Ask>();
async function recentCaptures(db: D1Database, limit: number): Promise<Capture[]> {
  return (await db.prepare("SELECT * FROM today_captures WHERE status != 'dropped' ORDER BY created_at DESC LIMIT ?").bind(limit).all<Capture>()).results ?? [];
}

/** For Josh's page. */
export async function listToday(env: Env, nowMs = Date.now()): Promise<Record<string, unknown>> {
  const db = await todayDb(env);
  const [asks, captures, s] = await Promise.all([openAsks(db), recentCaptures(db, 12), hubSettings(env)]);
  const view = (a: Ask) => ({ id: a.id, title: a.title, why: a.why, yes_means: a.yes_means, link: a.link, agent: a.agent, typed: a.typed === 1, urgent: a.urgent === 1, version: a.version, answer: a.answer, later_until: a.later_until, taken: a.taken_at !== null });
  return {
    now: nowMs,
    times: [s.decision_1, s.decision_2],
    asks: asks.filter((a) => waiting(a, nowMs)).map(view),
    answered: asks.filter((a) => !waiting(a, nowMs)).map(view),
    captures: captures.map((c) => ({ id: c.id, text: c.text, kind: c.kind, at: c.created_at, status: c.status, ref: c.ref })),
  };
}

const ANSWERS = ["yes", "no", "later"];
export async function answerAsk(env: Env, body: Record<string, unknown>, nowMs = Date.now()): Promise<void> {
  const id = idOf(body.id), answer = body.answer;
  if (typeof answer !== "string" || !ANSWERS.includes(answer) || typeof body.version !== "number") throw new TodayError("invalid_body");
  const db = await todayDb(env);
  const ask = await getAsk(db, id);
  if (!ask || ask.closed_at !== null) throw new TodayError("closed", 409);
  if (ask.version !== body.version) throw new TodayError("changed", 409);
  if (answer === "yes" && ask.typed) throw new TodayError("needs_typed_words", 409);
  const later = answer === "later" ? perthAt(perthDay(nowMs + DAY_MS), (await hubSettings(env)).decision_1) : null;
  // The wording and the state are checked again in the write itself, so an answer can't land on a question that just changed.
  const done = await db
    .prepare("UPDATE today_asks SET answer = ?, answered_at = ?, later_until = ? WHERE id = ? AND version = ? AND closed_at IS NULL AND taken_at IS NULL")
    .bind(answer, nowMs, later, id, ask.version).run();
  if (!done.meta.changes) throw new TodayError("already_picked_up", 409);
}

async function undoAnswer(env: Env, body: Record<string, unknown>): Promise<void> {
  const done = await (await todayDb(env))
    .prepare("UPDATE today_asks SET answer = NULL, answered_at = NULL, later_until = NULL WHERE id = ? AND version = ? AND closed_at IS NULL AND taken_at IS NULL")
    .bind(idOf(body.id), typeof body.version === "number" ? body.version : -1).run();
  if (!done.meta.changes) throw new TodayError("already_picked_up", 409);
}

const KINDS = ["todo", "agent", "keep"];
/** Saved first as "check", then filed, so a line is never lost, and one cut off half way is looked for before it is filed again. The page's own id makes a resend harmless. */
export async function captureLine(env: Env, body: Record<string, unknown>, nowMs = Date.now()): Promise<Capture> {
  const id = idOf(body.id), text = clean(body.text, 600), kind = body.kind;
  if (typeof body.text === "string" && body.text.length > 500) throw new TodayError("too_long");
  if (!text || typeof kind !== "string" || !KINDS.includes(kind)) throw new TodayError("invalid_body");
  screened(text);
  const db = await todayDb(env);
  const get = () => db.prepare("SELECT * FROM today_captures WHERE id = ?").bind(id).first<Capture>();
  const added = await db.prepare("INSERT OR IGNORE INTO today_captures (id, text, kind, created_at, status) VALUES (?, ?, ?, ?, ?)").bind(id, text, kind, nowMs, kind === "keep" ? "kept" : "check").run();
  if (added.meta.changes && kind !== "keep") {
    const r = await fileCapture(env, id, text, kind, nowMs, body.plain === true);
    if (r?.status !== "check") await db.prepare("UPDATE today_captures SET status = ?, ref = ?, filed_at = ? WHERE id = ? AND status = 'check'").bind(r?.status ?? "new", r?.ref ?? null, r ? nowMs : null, id).run();
  }
  return (await get())!;
}

/** Null means it waits for the twice-daily filing job. "check" means it may already have arrived, so look before filing it again. */
async function fileCapture(env: Env, id: string, text: string, kind: string, nowMs: number, plain = false): Promise<{ status: string; ref: string | null } | null> {
  const gate = await readStopGate(env, nowMs).catch(() => null);
  if (!gate || gate.stopped || gate.corrupt) return null;
  if (kind === "todo") {
    if (!env.GATEWAY_READS?.addTodo) return null;
    const r = (await env.GATEWAY_READS.addTodo(plain ? { text, plain } : { text }).catch(() => null)) as { ok?: unknown; ref?: unknown; sent?: unknown } | null;
    if (r?.ok === true) return { status: "filed", ref: clean(r.ref, 80) || null };
    return r?.sent === false ? null : { status: "check", ref: null };
  }
  const r = await createPaperclipTask(env, {
    title: `From Josh: ${text}`.slice(0, 140),
    description: `${text}\n\n_Josh wrote this line on his Hub. Do what it asks if it is clear and easy to undo. If it is unclear, ask him one question on his Today list. Guards, permanent deletes, spending, billing, credentials, secrets, messages to other people, and PHI/clinical hard lines still require the owner's explicit approval._`,
  }, `today-capture-${id}`);
  if (r.ok) return { status: "filed", ref: r.ref ?? null };
  return r.ambiguous ? { status: "check", ref: null } : null;
}

async function dropCapture(env: Env, body: Record<string, unknown>): Promise<void> {
  await (await todayDb(env)).prepare("UPDATE today_captures SET status = 'dropped' WHERE id = ?").bind(idOf(body.id)).run();
}

const TODO_ID = /^[A-Za-z0-9]{1,40}$/;
const dayOrNone = (v: unknown): v is string | null => v === null || (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(perthAt(v, "00:00")));
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const timeOrNone = (v: unknown): boolean => v === null || (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]{5,12}(?:Z|[+-]\d{2}:\d{2})$/.test(v) && !Number.isNaN(Date.parse(v)));
/** Ticks off, un-ticks or moves one of his own to-dos. Only his own sign-in reaches this, and the emergency stop holds it. */
async function changeTodo(env: Env, body: Record<string, unknown>, nowMs = Date.now()): Promise<void> {
  const { do: op, id, due, due_at: dueAt, date, time } = body;
  if (typeof id !== "string" || !TODO_ID.test(id) || (op !== "done" && op !== "reopen" && op !== "move")) throw new TodayError("invalid_body");
  if ((op !== "reopen" && (!dayOrNone(due) || !timeOrNone(dueAt))) || (op === "move" && (!dayOrNone(date) || !(time === undefined || CLOCK.test(String(time)))))) throw new TodayError("invalid_body");
  const gate = await readStopGate(env, nowMs).catch(() => null);
  if (!gate || gate.stopped || gate.corrupt) throw new TodayError("stopped", 409);
  if (!env.GATEWAY_READS?.changeTodo) throw new TodayError("todo_sign_in_needed", 409);
  const ask = { op, id, ...(op === "reopen" ? {} : { due: due as string | null, due_at: dueAt as string | null }), ...(op === "move" ? { date: date as string | null, ...(time === undefined ? {} : { time: String(time) }) } : {}) } as const;
  const r = (await env.GATEWAY_READS.changeTodo(ask).catch(() => null)) as { ok?: unknown; sent?: unknown; why?: unknown } | null;
  if (r?.ok === true) return;
  // Only a clear "not sent" is called a refusal. Anything else may have happened, so the page reads the list again.
  if (r?.sent !== false) throw new TodayError("todo_unsure", 502);
  throw new TodayError(r.why === "changed" || r.why === "repeats" || r.why === "subtasks" || r.why === "gone" || r.why === "sign_in_needed" ? `todo_${r.why}` : "todo_unavailable", 409);
}

/** Owner only, for reading as well: the list can hold personal lines. */
export async function handleHubToday(request: Request, env: Env): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const owner = await verifyOwnerHubAuth(request, env);
  if (owner instanceof Response) return owner;
  try {
    if (request.method === "POST") {
      const bad = csrfProblem(request);
      if (bad) return jsonResponse({ error: bad }, bad === "json_required" ? 415 : 403, headers);
      const body = await parseBoundedJsonObject(request, 4096).catch(() => null);
      if (body?.op === "answer") await answerAsk(env, body);
      else if (body?.op === "undo") await undoAnswer(env, body);
      else if (body?.op === "capture") await captureLine(env, body);
      else if (body?.op === "drop") await dropCapture(env, body);
      else if (body?.op === "todo") await changeTodo(env, body);
      else throw new TodayError("invalid_body");
    }
    return jsonResponse(await listToday(env), 200, headers);
  } catch (err) {
    if (err instanceof TodayError) return jsonResponse({ error: err.message }, err.status, headers);
    return jsonResponse({ error: "today_unavailable" }, 503, headers);
  }
}

/** True for an inbox item meant for this list: agents reach it through the tool they already have, with source "today". */
export const isTodayItem = (args: Record<string, unknown>): boolean => args.source === "today" && (args.target === undefined || args.target === null || args.target === "inbox");

/**
 * Agents' side. The item's body is JSON: {op:"ask", id, title, why, yes_means, link?, agent, typed, urgent?}, {op:"list"},
 * {op:"take", id}, {op:"close", id} or {op:"filed", id, ref?}. Take an answer before acting on it: from then on Josh can't
 * change it, and the reply is the answer to act on. Nothing here can set an answer.
 */
export async function todayAgentOp(env: Env, raw: string, nowMs = Date.now()): Promise<Record<string, unknown>> {
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    body = parsed as Record<string, unknown>;
  } catch {
    throw new Error("today: body must be a JSON object with an op");
  }
  const db = await todayDb(env);
  if (body.op === "ask") return await putAsk(env, db, body, nowMs);
  if (body.op === "list") {
    const asks = await openAsks(db);
    const captures = (await db.prepare("SELECT * FROM today_captures WHERE status IN ('new', 'check') OR (status = 'filed' AND filed_at > ?) ORDER BY created_at LIMIT 50").bind(nowMs - 2 * DAY_MS).all<Capture>()).results ?? [];
    return { ok: true, now: nowMs, asks: asks.map((a) => ({ ...a, typed: a.typed === 1, urgent: a.urgent === 1, waiting: waiting(a, nowMs) })), captures };
  }
  const id = idOf(body.id);
  if (body.op === "take") {
    // Claimed and read in one step, so the answer handed over always belongs to the wording handed over with it.
    const got = await db.prepare("UPDATE today_asks SET taken_at = ? WHERE id = ? AND closed_at IS NULL AND taken_at IS NULL AND answer IN ('yes', 'no') RETURNING answer, title, why, yes_means, version, answered_at").bind(nowMs, id).first<Record<string, unknown>>();
    if (got) return { ok: true, id, ...got };
    return { ok: false, id, answer: null, reason: (await getAsk(db, id))?.taken_at ? "already_taken" : "no_answer_yet" };
  }
  if (body.op === "close") {
    const r = await db.prepare("UPDATE today_asks SET closed_at = ? WHERE id = ? AND closed_at IS NULL").bind(nowMs, id).run();
    return { ok: Boolean(r.meta.changes), id };
  }
  if (body.op === "filed") {
    const r = await db.prepare("UPDATE today_captures SET status = 'filed', ref = ?, filed_at = ? WHERE id = ? AND status IN ('new', 'check')").bind(clean(body.ref, 80) || null, nowMs, id).run();
    return { ok: Boolean(r.meta.changes), id };
  }
  throw new Error("today: op must be ask, list, take, close or filed");
}

async function putAsk(env: Env, db: D1Database, body: Record<string, unknown>, nowMs: number): Promise<Record<string, unknown>> {
  const id = idOf(body.id), title = whole("title", body.title, 160), why = whole("why", body.why, 500), yesMeans = whole("yes_means", body.yes_means, 300), agent = whole("agent", body.agent, 40), link = safeLink(body.link);
  if (typeof body.typed !== "boolean") throw new TodayError("today: say typed true or false. True when it needs Josh's own typed words: clinical or patient matters, guards, the emergency stop, or anything that can't be undone");
  const typed = body.typed || needsTypedWords(`${title}. ${why}. ${yesMeans}`) ? 1 : 0, urgent = body.urgent === true ? 1 : 0;
  const old = await getAsk(db, id);
  if (old && old.title === title && old.why === why && old.yes_means === yesMeans && old.link === link && old.typed === typed) {
    return { ok: true, id, state: old.closed_at !== null ? "closed" : waiting(old, nowMs) ? "waiting" : "answered", answer: old.closed_at !== null ? null : old.answer, typed: typed === 1 };
  }
  if (!old || old.closed_at !== null) {
    const open = await db.prepare("SELECT COUNT(*) AS n FROM today_asks WHERE closed_at IS NULL").first<{ n: number }>();
    if ((open?.n ?? 0) >= MAX_OPEN) throw new TodayError("today: the list is full, close something first");
  }
  const version = Math.max(nowMs, (old?.version ?? 0) + 1);
  await db.prepare(`INSERT INTO today_asks (id, title, why, yes_means, link, agent, typed, urgent, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, why = excluded.why, yes_means = excluded.yes_means, link = excluded.link, agent = excluded.agent, typed = excluded.typed, urgent = excluded.urgent,
    version = excluded.version, answer = NULL, answered_at = NULL, later_until = NULL, taken_at = NULL, closed_at = NULL`)
    .bind(id, title, why, yesMeans, link, agent, typed, urgent, version).run();
  const told = urgent ? await pingUrgent(env, db, id, title, nowMs) : false;
  return { ok: true, id, state: "waiting", typed: typed === 1, told_now: told };
}

async function stopped(env: Env, nowMs: number): Promise<boolean> {
  const gate = await readStopGate(env, nowMs).catch(() => null);
  return !gate || gate.stopped || gate.corrupt;
}

/** Only a clear refusal is tried again. After a timeout the message may have arrived, and a repeat every five minutes is worse than one missed. */
const refused = (r: { ok: boolean; error?: string }): boolean => !r.ok && /^Telegram HTTP |not configured/.test(r.error ?? "");

/** One message per urgent question, a few a day at most. Past that it waits for the next set time. */
async function pingUrgent(env: Env, db: D1Database, id: string, title: string, nowMs: number): Promise<boolean> {
  if (await stopped(env, nowMs)) return false;
  const claim = await db.prepare("UPDATE today_asks SET pinged_at = ? WHERE id = ? AND pinged_at IS NULL AND (SELECT COUNT(*) FROM today_asks WHERE pinged_at >= ?) < ?")
    .bind(nowMs, id, perthAt(perthDay(nowMs), "00:00"), MAX_URGENT_PINGS_A_DAY).run();
  if (!claim.meta.changes) return false;
  const sent = await sendApprovalTelegramMessage(env, `Urgent question: ${title}\nAnswer: ${TODAY_URL}`).catch(() => ({ ok: false, error: "unknown" }));
  if (refused(sent)) await db.prepare("UPDATE today_asks SET pinged_at = NULL WHERE id = ?").bind(id).run();
  return sent.ok;
}

/** The set time in force now, as "day hh:mm", or null outside the hour after each. */
export function roundSlot(nowMs: number, times: readonly string[]): string | null {
  const day = perthDay(nowMs);
  for (const t of times) {
    const mins = (nowMs - perthAt(day, t)) / 60_000;
    if (mins >= 0 && mins < ROUND_WINDOW_MIN) return `${day} ${t}`;
  }
  return null;
}

/** From the five-minute run: at each set time, one message if anything waits. It carries a count, never the questions. */
export async function flushDecisionRound(env: Env, nowMs = Date.now()): Promise<{ due: boolean; sent: boolean }> {
  if (!env.OPS_DB) return { due: false, sent: false };
  const s = await hubSettings(env);
  const slot = roundSlot(nowMs, [s.decision_1, s.decision_2]);
  if (!slot) return { due: false, sent: false };
  const db = await todayDb(env);
  const n = (await openAsks(db)).filter((a) => waiting(a, nowMs)).length;
  if (!n || (await stopped(env, nowMs))) return { due: true, sent: false };
  const claim = await db.prepare("INSERT OR IGNORE INTO today_rounds (slot, sent_at) VALUES (?, ?)").bind(slot, nowMs).run();
  if (!claim.meta.changes) return { due: true, sent: false };
  const sent = await sendApprovalTelegramMessage(env, `${n === 1 ? "1 question is" : `${n} questions are`} waiting for you.\n${TODAY_URL}`).catch(() => ({ ok: false, error: "unknown" }));
  if (refused(sent)) await db.prepare("DELETE FROM today_rounds WHERE slot = ?").bind(slot).run();
  return { due: true, sent: sent.ok };
}
