import { verifyOwnerHubAuth } from "./dashboard";
import { csrfProblem } from "./hubActions";
import { checkStoreSendPatientData, jsonResponse, parseBoundedJsonObject, redactSecrets } from "./security";
import type { Env } from "./types";

/**
 * Small lists the page shows as they really are, each with the time it was last checked (Josh approved these on 2 Jan 2027):
 * - "signoffs": clinical sign-offs that wait for his own typed words. It only lists. Nothing here signs anything off.
 * - "deadlines": dates that matter to the AI system (key end dates, renewals, booked checks). Never personal, work or patient dates.
 * - "apps": one line per app: whether it answers, its last good test and its last backup.
 * - "models": which model each agent uses for everyday, quick and helper jobs. Changing one is a job for an agent, not this page.
 * - "trackers": his own trackers, so that his phone and computer show the same ones. Only his sign-in writes or reads these.
 * Agents replace the shared ones whole, so a finished item can't linger. An old list is shown as old, never as current.
 */
export const HUB_BOARDS_PATH = "/hub-api/boards";
const TRACKERS_MAX = 400_000;
const SCHEMA = "CREATE TABLE IF NOT EXISTS hub_boards (id TEXT PRIMARY KEY, body TEXT NOT NULL, at INTEGER NOT NULL, version INTEGER NOT NULL)";
let readyDb: D1Database | null = null;
async function boardsDb(env: Env): Promise<D1Database> {
  const db = env.OPS_DB;
  if (!db) throw new Error("boards_unavailable");
  if (readyDb !== db) {
    await db.prepare(SCHEMA).run();
    readyDb = db;
  }
  return db;
}

/** A refusal whose code is safe to show. */
class BoardsError extends Error {
  readonly status: number;
  constructor(code: string, status = 400) { super(code); this.status = status; }
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (name: string, why: string) => new BoardsError(`boards: ${name} ${why}`);
/** Refused whole, never stored with a gap that could change its meaning. */
function words(name: string, v: unknown, max: number, needed = false): string {
  if (v !== undefined && v !== null && typeof v !== "string") throw bad(name, "must be text");
  const text = (v ?? "").replace(/\s+/g, " ").trim();
  if (needed && !text) throw bad(name, "is needed");
  if (text.length > max) throw bad(name, `is too long, ${max} characters at most`);
  if (redactSecrets(text) !== text || checkStoreSendPatientData(text).blocked) throw bad(name, "looks like it holds a private detail or a key, so nothing was saved");
  return text;
}
function day(name: string, v: unknown): string {
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\d$/.test(v) || new Date(`${v}T00:00:00Z`).toJSON()?.slice(0, 10) !== v) throw bad(name, "must be a date like 2027-01-31");
  return v;
}
function time(name: string, v: unknown, nowMs: number): string | null {
  if (v === undefined || v === null) return null;
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  if (!Number.isFinite(t) || t > nowMs + 300_000) throw bad(name, "must be a past date and time, or null when it isn't known");
  return new Date(t).toISOString();
}
function link(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  let u: URL | null = null;
  try { u = new URL(String(v)); } catch { /* refused below */ }
  if (!u || u.protocol !== "https:" || u.username || u.password || u.port || u.search || u.href.length > 300) throw bad("link", "must be a plain https link");
  return words("link", u.href, 300);
}
const oneOf = <T extends string>(name: string, v: unknown, all: readonly T[]): T => {
  if (!all.includes(v as T)) throw bad(name, `must be one of: ${all.join(", ")}`);
  return v as T;
};
type Reader = (r: Record<string, unknown>, nowMs: number) => Record<string, unknown>;
const READ: Record<"signoffs" | "deadlines" | "apps" | "models", Reader> = {
  signoffs: (r) => ({ name: words("name", r.name, 100, true), detail: words("detail", r.detail, 240), link: link(r.link), since: r.since == null ? null : day("since", r.since) }),
  deadlines: (r) => {
    if (typeof r.you !== "boolean") throw bad("you", "must be true when it needs Josh, or false");
    return { date: day("date", r.date), what: words("what", r.what, 100, true), then: words("then", r.then, 240), you: r.you };
  },
  apps: (r, nowMs) => ({
    name: words("name", r.name, 60, true), up: oneOf("up", r.up, ["up", "down", "unknown"]), test: oneOf("test", r.test, ["passed", "failed", "unknown"]),
    good_test_at: time("good_test_at", r.good_test_at, nowMs), backup_at: time("backup_at", r.backup_at, nowMs), note: words("note", r.note, 160), link: link(r.link),
  }),
  models: (r) => ({ agent: words("agent", r.agent, 40, true), everyday: words("everyday", r.everyday, 60, true), quick: words("quick", r.quick, 60), helpers: words("helpers", r.helpers, 60), note: words("note", r.note, 160) }),
};
const isShared = (v: unknown): v is keyof typeof READ => typeof v === "string" && Object.hasOwn(READ, v);

interface Row { id: string; body: string; at: number; version: number }
async function listBoards(env: Env, own: boolean, nowMs: number): Promise<Record<string, unknown>> {
  const all = (await (await boardsDb(env)).prepare("SELECT id, body, at, version FROM hub_boards").all<Row>()).results ?? [];
  const boards = Object.fromEntries(all.filter((r) => isShared(r.id)).map((r) => [r.id, { at: r.at, rows: JSON.parse(r.body) as unknown[] }]));
  const mine = all.find((r) => r.id === "trackers");
  return { now: nowMs, boards, ...(own ? { trackers: mine ? { version: mine.version, at: mine.at, rows: JSON.parse(mine.body) as unknown[] } : { version: 0, at: null, rows: [] } } : {}) };
}

/** One tracker, rebuilt from known parts only. Same shape as the page keeps on a device. */
function tracker(v: unknown): Record<string, unknown> {
  if (!isObj(v) || typeof v.i !== "string" || !/^[a-z0-9]{2,40}$/.test(v.i)) throw new BoardsError("invalid_tracker");
  const log = Array.isArray(v.log) ? v.log : [];
  if (log.length > 1500) throw new BoardsError("tracker_too_long", 409);
  const date = (x: unknown) => (typeof x === "string" && /^\d{4}-\d\d-\d\d$/.test(x) ? x : "");
  return {
    i: v.i, k: oneOf("kind", v.k, ["habit", "count", "money", "date", "wait", "every"]), t: words("name", v.t, 60, true),
    g: typeof v.g === "string" && /^[\d.-]{0,12}$/.test(v.g) ? v.g : "", w: date(v.w), end: date(v.end),
    log: log.map((x) => {
      if (!Array.isArray(x) || !date(x[0]) || typeof x[1] !== "number" || !Number.isFinite(x[1])) throw new BoardsError("invalid_tracker");
      return [x[0], x[1]];
    }),
  };
}
/** Saves only on top of the copy the page last saw, so a phone left open can't undo what he did on the computer. */
async function saveTrackers(env: Env, body: Record<string, unknown>, nowMs: number): Promise<void> {
  if (!Number.isInteger(body.version) || (body.version as number) < 0 || !Array.isArray(body.rows) || body.rows.length > 60) throw new BoardsError("invalid_body");
  const rows = JSON.stringify(body.rows.map(tracker)), version = body.version as number, db = await boardsDb(env);
  const r = version === 0
    ? await db.prepare("INSERT OR IGNORE INTO hub_boards (id, body, at, version) VALUES ('trackers', ?, ?, 1)").bind(rows, nowMs).run()
    : await db.prepare("UPDATE hub_boards SET body = ?, at = ?, version = version + 1 WHERE id = 'trackers' AND version = ?").bind(rows, nowMs, version).run();
  if (!r.meta.changes) throw new BoardsError("trackers_changed", 409);
}

/** Owner only, for reading as well. He can write his trackers here and nothing else. */
export async function handleHubBoards(request: Request, env: Env): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const owner = await verifyOwnerHubAuth(request, env);
  if (owner instanceof Response) return owner;
  try {
    if (request.method === "POST") {
      const problem = csrfProblem(request);
      if (problem) return jsonResponse({ error: problem }, problem === "json_required" ? 415 : 403, headers);
      const body = await parseBoundedJsonObject(request, TRACKERS_MAX).catch(() => { throw new BoardsError("trackers_too_long", 409); });
      if (!body || body.op !== "trackers") throw new BoardsError("invalid_body");
      await saveTrackers(env, body, Date.now());
    }
    return jsonResponse(await listBoards(env, true, Date.now()), 200, headers);
  } catch (err) {
    if (err instanceof BoardsError) return jsonResponse({ error: err.message }, err.status, headers);
    return jsonResponse({ error: "boards_unavailable" }, 503, headers);
  }
}

/** True for an inbox item meant for these lists: agents use the tool they already have, with source "boards". */
export const isBoardsItem = (args: Record<string, unknown>): boolean => args.source === "boards" && (args.target === undefined || args.target === null || args.target === "inbox");

/** Agents' side. {op:"list"} or {op:"put", board, rows}: the rows replace that list. His trackers can't be read or written here. */
export async function boardsOp(env: Env, raw: string, nowMs = Date.now()): Promise<Record<string, unknown>> {
  let body: unknown;
  try { body = JSON.parse(raw); } catch { /* refused below */ }
  if (isObj(body) && body.op === "list") return { ok: true, ...(await listBoards(env, false, nowMs)) };
  if (!isObj(body) || body.op !== "put" || !isShared(body.board) || !Array.isArray(body.rows) || body.rows.length > 60 || !body.rows.every(isObj)) {
    throw new BoardsError(`boards: op must be list, or put with a board (${Object.keys(READ).join(", ")}) and up to 60 rows`);
  }
  const read = READ[body.board], rows = (body.rows as Array<Record<string, unknown>>).map((r) => read(r, nowMs));
  await (await boardsDb(env)).prepare("INSERT INTO hub_boards (id, body, at, version) VALUES (?, ?, ?, 1) ON CONFLICT(id) DO UPDATE SET body = excluded.body, at = excluded.at, version = version + 1")
    .bind(body.board, JSON.stringify(rows), nowMs).run();
  return { ok: true, board: body.board, saved: rows.length };
}
