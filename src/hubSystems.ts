import { hasProtectedWording } from "./alertSettings";
import { verifyOwnerHubAuth } from "./dashboard";
import { csrfProblem } from "./hubActions";
import { checkStoreSendPatientData, jsonResponse, parseBoundedJsonObject, redactSecrets } from "./security";
import type { Env } from "./types";

/**
 * "New systems": the set-ups made for Josh, some of them temporary, each with a real On and Off switch (he asked for it on 2 Jan 2027).
 *
 * How a switch really stops something:
 * - kind "self": the system asks this list before each run ({op:"start"}) and stops there when it is off. The page shows when it last asked.
 * - kind "agent": the system runs where it can't ask. His tap is a request. An agent makes the change, checks it, and only then reports it
 *   ({op:"applied"}). Until that report the page says it is still waiting, never that it is done.
 * The emergency stop, guards, patient filter, keys and backups are refused here: they never get an ordinary switch.
 * Nothing is erased: closing a system only takes it off the list.
 */
export const HUB_SYSTEMS_PATH = "/hub-api/systems";
const MAX_OPEN = 60;
/** The headings on the page, in this order. */
const CATEGORIES = ["Clinical and law", "Work", "Email", "To-dos and reminders", "AI system and agents", "Other"];
type State = "on" | "off";
const isState = (v: unknown): v is State => v === "on" || v === "off";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS new_systems (id TEXT PRIMARY KEY, kind TEXT NOT NULL, card TEXT NOT NULL, put_at INTEGER NOT NULL, want TEXT NOT NULL, want_at INTEGER NOT NULL,
  actual TEXT, actual_at INTEGER, asked_at INTEGER, asked_answer TEXT, closed_at INTEGER)`,
  "CREATE TABLE IF NOT EXISTS new_systems_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, system TEXT NOT NULL, state TEXT NOT NULL, who TEXT NOT NULL, why TEXT NOT NULL)",
];
let readyDb: D1Database | null = null;
async function systemsDb(env: Env): Promise<D1Database> {
  const db = env.OPS_DB;
  if (!db) throw new Error("systems_unavailable");
  if (readyDb !== db) {
    await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
    readyDb = db;
  }
  return db;
}

interface Card { name: string; category: string; what: string; when: string; off_means: string; made: string; temporary: boolean; review: string; link: string | null }
interface Row {
  id: string; kind: "self" | "agent"; card: string; put_at: number; want: State; want_at: number;
  actual: State | null; actual_at: number | null; asked_at: number | null; asked_answer: State | null; closed_at: number | null;
}

/** A refusal whose code is safe to show. */
class SystemsError extends Error {
  readonly status: number;
  constructor(code: string, status = 400) { super(code); this.status = status; }
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (name: string, why: string) => new SystemsError(`systems: ${name} ${why}`);

function words(name: string, v: unknown, max: number, needed = false): string {
  if (v !== undefined && v !== null && typeof v !== "string") throw bad(name, "must be text");
  const text = (v ?? "").replace(/\s+/g, " ").trim();
  if (needed && !text) throw bad(name, "is needed");
  if (text.length > max) throw bad(name, `is too long, ${max} characters at most`);
  if (redactSecrets(text) !== text || checkStoreSendPatientData(text).blocked) throw bad(name, "looks like it holds a private detail or a key, so nothing was saved");
  return text;
}
function dayOf(name: string, v: unknown): string {
  if (v === undefined || v === null || v === "") return "";
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\d$/.test(v) || new Date(`${v}T00:00:00Z`).toJSON()?.slice(0, 10) !== v) throw bad(name, "must be a date like 2027-01-31");
  return v;
}
function linkOf(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  let u: URL | null = null;
  try { u = new URL(String(v)); } catch { /* refused below */ }
  if (!u || u.protocol !== "https:" || u.username || u.password || u.port || u.href.length > 500) throw bad("link", "must be a plain https link");
  words("link", u.href, 500);
  return u.href;
}
const idOf = (v: unknown): string => {
  if (typeof v !== "string" || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(v)) throw new SystemsError("invalid_id");
  return v;
};
function readCard(id: string, v: Record<string, unknown>): Card {
  const name = words("name", v.name, 80, true);
  if (hasProtectedWording(id, name)) throw bad(name, "is a safety part, a key or a backup, so it can't have an ordinary switch");
  if (v.temporary !== undefined && typeof v.temporary !== "boolean") throw bad("temporary", "must be true or false");
  const category = v.category ?? "Other";
  if (typeof category !== "string" || !CATEGORIES.includes(category)) throw bad("category", `must be one of: ${CATEGORIES.join(", ")}`);
  return {
    name, category, what: words("what", v.what, 240, true), when: words("when", v.when, 80, true), off_means: words("off_means", v.off_means, 300, true),
    made: dayOf("made", v.made), temporary: v.temporary === true, review: dayOf("review", v.review), link: linkOf(v.link),
  };
}

const rows = async (db: D1Database): Promise<Row[]> => (await db.prepare("SELECT * FROM new_systems WHERE closed_at IS NULL ORDER BY id").all<Row>()).results ?? [];
const view = (r: Row) => ({
  id: r.id, kind: r.kind, want: r.want, want_at: r.want_at, actual: r.actual, actual_at: r.actual_at,
  waiting: r.kind === "agent" && r.actual !== r.want, asked_at: r.asked_at, asked_answer: r.asked_answer, ...(JSON.parse(r.card) as Card),
});

export async function listSystems(env: Env, nowMs = Date.now()): Promise<Record<string, unknown>> {
  const db = await systemsDb(env), all = await rows(db);
  const names = new Map(all.map((r) => [r.id, (JSON.parse(r.card) as Card).name]));
  const log = (await db.prepare("SELECT at, system, state, who, why FROM new_systems_log ORDER BY id DESC LIMIT 20").all<{ at: number; system: string; state: State; who: string; why: string }>()).results ?? [];
  return { now: nowMs, categories: CATEGORIES, systems: all.map(view), changes: log.flatMap((l) => (names.has(l.system) ? [{ at: l.at, name: names.get(l.system), state: l.state, who: l.who, why: l.why }] : [])) };
}

async function setWant(db: D1Database, id: string, state: unknown, who: string, why: string, nowMs: number): Promise<void> {
  if (!isState(state)) throw new SystemsError("invalid_value");
  const open = await db.prepare("SELECT want FROM new_systems WHERE id = ? AND closed_at IS NULL").bind(id).first<{ want: State }>();
  if (!open) throw new SystemsError("closed", 409);
  if (open.want === state) return;
  await db.batch([
    db.prepare("UPDATE new_systems SET want = ?, want_at = ? WHERE id = ? AND closed_at IS NULL").bind(state, nowMs, id),
    db.prepare("INSERT INTO new_systems_log (at, system, state, who, why) VALUES (?, ?, ?, ?, ?)").bind(nowMs, id, state, who, why),
  ]);
}

/** Owner only, for reading as well. */
export async function handleHubSystems(request: Request, env: Env): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const owner = await verifyOwnerHubAuth(request, env);
  if (owner instanceof Response) return owner;
  try {
    if (request.method === "POST") {
      const problem = csrfProblem(request);
      if (problem) return jsonResponse({ error: problem }, problem === "json_required" ? 415 : 403, headers);
      const body = await parseBoundedJsonObject(request, 512).catch(() => null);
      if (!body) throw new SystemsError("invalid_body");
      await setWant(await systemsDb(env), idOf(body.id), body.state, "you", "", Date.now());
    }
    return jsonResponse(await listSystems(env), 200, headers);
  } catch (err) {
    if (err instanceof SystemsError) return jsonResponse({ error: err.message }, err.status, headers);
    return jsonResponse({ error: "systems_unavailable" }, 503, headers);
  }
}

/** True for an inbox item meant for this list: agents reach it through the tool they already have, with source "systems". */
export const isSystemsItem = (args: Record<string, unknown>): boolean => args.source === "systems" && (args.target === undefined || args.target === null || args.target === "inbox");

/**
 * Agents' side. The item's body is JSON:
 * - {op:"start", id}: a "self" system asks this first in every run. {go:false} means stop now. An unknown id is an error, never a yes.
 * - {op:"list"}: everything, with `waiting: true` where an agent still has to make his change.
 * - {op:"applied", id, state}: what is true now, after checking. If he has changed his mind since, the reply says so and it stays waiting.
 * - {op:"switch", id, state, because}: only when Josh said so in chat; `because` is shown to him.
 * - {op:"put", items:[{id, kind, category, name, what, when, off_means, state, made?, temporary?, review?, link?}]}: add or reword. `state` counts only the first time.
 * - {op:"close", id}: take it off the list. It does not stop anything by itself.
 */
export async function systemsOp(env: Env, raw: string, nowMs = Date.now()): Promise<Record<string, unknown>> {
  let body: unknown;
  try { body = JSON.parse(raw); } catch { /* refused below */ }
  if (!isObj(body)) throw new SystemsError("systems: body must be a JSON object with an op");
  const db = await systemsDb(env);
  if (body.op === "list") return { ok: true, ...(await listSystems(env, nowMs)) };
  if (body.op === "start") {
    const id = idOf(body.id);
    const r = await db.prepare("UPDATE new_systems SET asked_at = ?, asked_answer = want WHERE id = ? AND kind = 'self' AND closed_at IS NULL RETURNING want").bind(nowMs, id).first<{ want: State }>();
    if (!r) throw new SystemsError(`systems: no open system called ${id} that asks for itself`);
    return { ok: true, id, go: r.want === "on" };
  }
  if (body.op === "applied") {
    // What is really true is always recorded, even when he has changed his mind since: the page then says waiting, and the reply says what he wants now.
    if (!isState(body.state)) throw bad("state", "must be on or off");
    const id = idOf(body.id);
    const r = await db.prepare("UPDATE new_systems SET actual = ?, actual_at = ? WHERE id = ? AND kind = 'agent' AND closed_at IS NULL RETURNING want").bind(body.state, nowMs, id).first<{ want: State }>();
    if (!r) throw new SystemsError("systems: no open system with that id that an agent switches");
    return r.want === body.state ? { ok: true, id, state: body.state } : { ok: true, id, state: body.state, waiting: true, want: r.want, next: `He now wants it ${r.want}. Make that change, check it, and report again.` };
  }
  if (body.op === "switch") {
    await setWant(db, idOf(body.id), body.state, "an agent, as you asked", words("because", body.because, 160, true), nowMs);
    return { ok: true, id: body.id, want: body.state };
  }
  if (body.op === "close") {
    const r = await db.prepare("UPDATE new_systems SET closed_at = ? WHERE id = ? AND closed_at IS NULL").bind(nowMs, idOf(body.id)).run();
    return { ok: Boolean(r.meta.changes), id: body.id };
  }
  if (body.op !== "put" || !Array.isArray(body.items) || !body.items.length || body.items.length > 30 || !body.items.every(isObj)) throw new SystemsError("systems: op must be start, list, applied, switch, close, or put with 1 to 30 items");
  const old = new Map((await rows(db)).map((r) => [r.id, r]));
  // Every item is read before any is saved, so one bad item can't leave half a list.
  const items = (body.items as Array<Record<string, unknown>>).map((v) => {
    const id = idOf(v.id), kind = v.kind;
    if (kind !== "self" && kind !== "agent") throw bad("kind", "must be self or agent");
    if (!isState(v.state)) throw bad("state", "must be on or off");
    if (old.has(id) && old.get(id)!.kind !== kind) throw bad("kind", "can't change while it is on the list. Close it first");
    return { id, kind, state: v.state, card: readCard(id, v) };
  });
  if (new Set(items.map((i) => i.id)).size !== items.length) throw new SystemsError("systems: the same id is there twice");
  if (old.size + items.filter((i) => !old.has(i.id)).length > MAX_OPEN) throw new SystemsError("systems: the list is full, close something first");
  // One that was closed and comes back keeps the setting he last chose.
  await db.batch(items.map(({ id, kind, state, card }) => db.prepare(`INSERT INTO new_systems (id, kind, card, put_at, want, want_at, actual, actual_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, card = excluded.card, put_at = excluded.put_at,
    actual = CASE WHEN closed_at IS NULL THEN actual ELSE excluded.actual END, actual_at = CASE WHEN closed_at IS NULL THEN actual_at ELSE excluded.actual_at END, closed_at = NULL`)
    .bind(id, kind, JSON.stringify(card), nowMs, state, nowMs, kind === "agent" ? state : null, kind === "agent" ? nowMs : null)));
  return { ok: true, saved: items.length };
}
