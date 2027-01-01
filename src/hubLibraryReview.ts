import { verifyOwnerHubAuth } from "./dashboard";
import { csrfProblem } from "./hubActions";
import { checkStoreSendPatientData, jsonResponse, parseBoundedJsonObject, redactSecrets } from "./security";
import type { Env } from "./types";

/**
 * The library page's "To review" list (Josh asked for it on 2 Jan 2027): guideline, law and medicine changes, places where
 * official sources disagree, and library pages that wait for his judgement.
 *
 * Rules that live here, not on the page:
 * - Agents put cards up and read his choices. Only his own sign-in can choose.
 * - A choice belongs to the wording he saw. If the facts on a card change, it comes back to him.
 * - A choice only sorts the list. Nothing here reads, hides, opens or changes the library, and it is never clinical sign-off.
 * - Text the Hub's filter would alter is refused, never stored with a gap that could change its meaning.
 * - Nothing is erased: closing a card only marks it.
 */
export const LIBRARY_REVIEW_PATH = "/hub-api/library-review";
const DAY_MS = 86_400_000;
const LATER_DAYS = 7;
const MAX_OPEN = 200;

const KINDS = ["change", "clash", "page"] as const;
type Kind = (typeof KINDS)[number];
/** The first two settle a card. "later" brings it back in a week. "open" is him taking a choice back. */
const CHOICES: Record<Kind, readonly string[]> = {
  change: ["Needs updating", "Fine as is", "Later", "open"],
  clash: ["Use the likely one", "Check again", "Later", "open"],
  page: ["Keep hidden", "Looks right", "Later", "open"],
};
const IMPORTANCE = ["Important", "Worth knowing", "Minor"];

const SCHEMA = `CREATE TABLE IF NOT EXISTS library_review (id TEXT PRIMARY KEY, kind TEXT NOT NULL, card TEXT NOT NULL, version INTEGER NOT NULL, put_at INTEGER NOT NULL,
  choice TEXT, choice_version INTEGER, chosen_at INTEGER, noted TEXT, noted_version INTEGER, noted_at INTEGER, closed_at INTEGER)`;
let readyDb: D1Database | null = null;
async function reviewDb(env: Env): Promise<D1Database> {
  const db = env.OPS_DB;
  if (!db) throw new Error("review_unavailable");
  if (readyDb !== db) {
    await db.prepare(SCHEMA).run();
    readyDb = db;
  }
  return db;
}

interface Row {
  id: string; kind: Kind; card: string; version: number; put_at: number; choice: string | null; choice_version: number | null; chosen_at: number | null;
  noted: string | null; noted_version: number | null; noted_at: number | null; closed_at: number | null;
}
interface Said { name: string; says: string; date: string; link: string | null }
interface Card {
  title: string; area: string; importance: string; from: string; found: string; what: string; why: string; docs: string; unsure: string;
  link: string | null; source: string | null; said: Said[]; likely: string;
}

/** A refusal whose code is safe to show. */
class ReviewError extends Error {
  readonly status: number;
  constructor(code: string, status = 400) { super(code); this.status = status; }
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (name: string, why: string) => new ReviewError(`library-review: ${name} ${why}`);

function words(name: string, v: unknown, max: number, needed = false): string {
  if (v !== undefined && v !== null && typeof v !== "string") throw bad(name, "must be text");
  const text = (v ?? "").replace(/\s+/g, " ").trim();
  if (needed && !text) throw bad(name, "is needed");
  if (text.length > max) throw bad(name, `is too long, ${max} characters at most`);
  if (redactSecrets(text) !== text || checkStoreSendPatientData(text).blocked) throw bad(name, "looks like it holds a private detail or a key, so the card was not saved");
  return text;
}
function dayOf(name: string, v: unknown): string {
  if (v === undefined || v === null || v === "") return "";
  if (typeof v !== "string" || !/^\d{4}-\d\d-\d\d$/.test(v) || new Date(`${v}T00:00:00Z`).toJSON()?.slice(0, 10) !== v) throw bad(name, "must be a date like 2027-01-31");
  return v;
}
function linkOf(name: string, v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  let u: URL | null = null;
  try { u = new URL(String(v)); } catch { /* refused below */ }
  if (!u || u.protocol !== "https:" || u.username || u.password || u.port || u.href.length > 500) throw bad(name, "must be a plain https link");
  words(name, u.href, 500);
  return u.href;
}
const idOf = (v: unknown): string => {
  if (typeof v !== "string" || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(v)) throw new ReviewError("invalid_id");
  return v;
};

function readCard(kind: Kind, v: Record<string, unknown>): Card {
  const importance = words("importance", v.importance, 20) || "Worth knowing";
  if (!IMPORTANCE.includes(importance)) throw bad("importance", `must be one of ${IMPORTANCE.join(", ")}`);
  if (v.said !== undefined && (!Array.isArray(v.said) || v.said.length > 6 || !v.said.every(isObj))) throw bad("said", "must be a list of up to 6 sources");
  const said = ((v.said ?? []) as Array<Record<string, unknown>>).map((s) => ({ name: words("said.name", s.name, 120, true), says: words("said.says", s.says, 500, true), date: dayOf("said.date", s.date), link: linkOf("said.link", s.link) }));
  if (kind === "clash" && said.length < 2) throw bad("said", "needs at least two sources that disagree");
  const card: Card = {
    title: words("title", v.title, 200, true), area: words("area", v.area, 60), importance, from: dayOf("from", v.from), found: dayOf("found", v.found),
    what: words("what", v.what, 1500, kind !== "clash"), why: words("why", v.why, 1000), docs: words("docs", v.docs, 1200), unsure: words("unsure", v.unsure, 1500),
    link: linkOf("link", v.link), source: linkOf("source", v.source), said, likely: words("likely", v.likely, 600, kind === "clash"),
  };
  // Once more as a whole, so a detail split across two boxes is caught too.
  words("card", [card.title, card.area, card.what, card.why, card.docs, ...said.flatMap((s) => [s.name, s.says]), card.likely, card.unsure].filter(Boolean).join(" "), 12_000);
  return card;
}
/** The parts a choice rests on. A reworded reason or doubt does not bring a settled card back. */
const facts = (c: Card): string => JSON.stringify([c.title, c.from, c.what, c.docs, c.said, c.likely, c.link]);

const plain = (choice: string | null): string | null => (choice === "open" ? null : choice);
/** The source list was marked differently after he chose here. An agent reported that, so it never replaces his own choice: the card asks him again. */
const conflict = (r: Row): boolean => r.choice !== null && r.noted !== plain(r.choice) && (r.noted_at ?? 0) > (r.chosen_at ?? 0);

/** His choice in force and where it was made: the Hub's own first, otherwise the mark an agent read in the source list. Only for this wording. */
function decision(r: Row, nowMs: number): { value: string | null; from: "hub" | "source list" | null } {
  const none = { value: null, from: null };
  if (conflict(r)) return none;
  const own = r.choice !== null, value = own ? plain(r.choice) : r.noted;
  if (value === null || (own ? r.choice_version : r.noted_version) !== r.version) return none;
  if (value === "Later" && ((own ? r.chosen_at : r.noted_at) ?? 0) + LATER_DAYS * DAY_MS <= nowMs) return none;
  return { value, from: own ? "hub" : "source list" };
}
/** What the source list should now say, or undefined when it is already right. Null means blank. */
function writeBack(r: Row): string | null | undefined {
  if (r.choice === null || r.choice_version !== r.version || conflict(r)) return undefined;
  const want = plain(r.choice);
  return want === r.noted ? undefined : want;
}

const rows = async (db: D1Database): Promise<Row[]> => (await db.prepare("SELECT * FROM library_review WHERE closed_at IS NULL ORDER BY version DESC, id").all<Row>()).results ?? [];
const getRow = (db: D1Database, id: string) => db.prepare("SELECT * FROM library_review WHERE id = ?").bind(id).first<Row>();

export async function listLibraryReview(env: Env, nowMs = Date.now()): Promise<Record<string, unknown>> {
  const all = await rows(await reviewDb(env));
  return {
    now: nowMs,
    updated_at: all.length ? Math.max(...all.map((r) => r.put_at)) : null,
    cards: all.map((r) => {
      const now = decision(r, nowMs), own = r.choice !== null, clash = conflict(r);
      const before = clash ? plain(r.choice) : (own ? r.choice_version : r.noted_version) !== r.version ? plain(own ? r.choice : r.noted) : null;
      return { id: r.id, kind: r.kind, version: r.version, decision: now.value, decision_from: now.from, before, ...(clash ? { marked_elsewhere: r.noted ?? "nothing" } : {}), ...(JSON.parse(r.card) as Card) };
    }),
  };
}

export async function chooseForCard(env: Env, body: Record<string, unknown>, nowMs = Date.now()): Promise<void> {
  const id = idOf(body.id), db = await reviewDb(env), row = await getRow(db, id);
  if (!row || row.closed_at !== null) throw new ReviewError("closed", 409);
  if (typeof body.choice !== "string" || !CHOICES[row.kind].includes(body.choice)) throw new ReviewError("invalid_body");
  // The wording is checked in the write itself, so a choice can't land on a card that just changed.
  const done = await db.prepare("UPDATE library_review SET choice = ?, choice_version = version, chosen_at = ? WHERE id = ? AND version = ? AND closed_at IS NULL")
    .bind(body.choice, nowMs, id, typeof body.version === "number" ? body.version : -1).run();
  if (!done.meta.changes) throw new ReviewError("changed", 409);
}

/** Owner only, for reading as well. */
export async function handleLibraryReview(request: Request, env: Env): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const owner = await verifyOwnerHubAuth(request, env);
  if (owner instanceof Response) return owner;
  try {
    if (request.method === "POST") {
      const problem = csrfProblem(request);
      if (problem) return jsonResponse({ error: problem }, problem === "json_required" ? 415 : 403, headers);
      const body = await parseBoundedJsonObject(request, 2048).catch(() => null);
      if (!body) throw new ReviewError("invalid_body");
      await chooseForCard(env, body);
    }
    return jsonResponse(await listLibraryReview(env), 200, headers);
  } catch (err) {
    if (err instanceof ReviewError) return jsonResponse({ error: err.message }, err.status, headers);
    return jsonResponse({ error: "review_unavailable" }, 503, headers);
  }
}

/** True for an inbox item meant for this list: agents reach it through the tool they already have, with source "library-review". */
export const isLibraryReviewItem = (args: Record<string, unknown>): boolean => args.source === "library-review" && (args.target === undefined || args.target === null || args.target === "inbox");

/**
 * Agents' side. The item's body is JSON: {op:"list"}, {op:"put", items:[card]}, {op:"note", items:[{id, noted}]} or {op:"close", id}. Every card has an id, a kind
 * and a title. For a card that mirrors a row elsewhere, `noted` is the choice that row shows now (left out means unchanged, null means blank), and
 * "list" gives `write_back` when that row should be changed to match what Josh chose here. "note" updates only `noted`; `put_at` is when the agent last
 * sent either. `noted` is an agent's report, so it is labelled as the source list's mark and never replaces or erases a choice he made here.
 */
export async function libraryReviewOp(env: Env, raw: string, nowMs = Date.now()): Promise<Record<string, unknown>> {
  let body: unknown;
  try { body = JSON.parse(raw); } catch { /* refused below */ }
  if (!isObj(body)) throw new ReviewError("library-review: body must be a JSON object with an op");
  const db = await reviewDb(env);
  if (body.op === "list") {
    const all = await rows(db);
    return { ok: true, now: nowMs, cards: all.map((r) => {
      const c = JSON.parse(r.card) as Card, back = writeBack(r), now = decision(r, nowMs);
      return { id: r.id, kind: r.kind, title: c.title, source: c.source, noted: r.noted, put_at: r.put_at, decision: now.value, decision_from: now.from, ...(conflict(r) ? { conflict: true } : {}), chosen_at: r.chosen_at, ...(back === undefined ? {} : { write_back: back }) };
    }) };
  }
  if (body.op === "close") {
    const r = await db.prepare("UPDATE library_review SET closed_at = ? WHERE id = ? AND closed_at IS NULL").bind(nowMs, idOf(body.id)).run();
    return { ok: Boolean(r.meta.changes), id: body.id };
  }
  if ((body.op !== "put" && body.op !== "note") || !Array.isArray(body.items) || !body.items.length || body.items.length > 30 || !body.items.every(isObj)) throw new ReviewError("library-review: op must be list, close, or put or note with 1 to 30 items");
  const old = new Map((await rows(db)).map((r) => [r.id, r]));
  // Every card is read before any is saved, so one bad card can't leave half a list.
  const items = (body.items as Array<Record<string, unknown>>).map((v) => {
    const id = idOf(v.id), had = old.get(id), noteOnly = body.op === "note";
    if (noteOnly && !had) throw bad("note", `has no open card called ${id}`);
    const kind = noteOnly ? had!.kind : (v.kind as Kind);
    if (!KINDS.includes(kind)) throw bad("kind", `must be one of ${KINDS.join(", ")}`);
    if (noteOnly && v.noted === undefined) throw bad("noted", "is needed, null for blank");
    const noted = v.noted === null || v.noted === "" ? null : (v.noted as string | undefined);
    if (typeof noted !== "undefined" && noted !== null && (noted === "open" || !CHOICES[kind].includes(noted))) throw bad("noted", "is not a choice for this kind of card");
    return { id, kind, noted, card: noteOnly ? null : readCard(kind, v) };
  });
  if (new Set(items.map((i) => i.id)).size !== items.length) throw new ReviewError("library-review: the same id is there twice");
  if (old.size + items.filter((i) => !old.has(i.id)).length > MAX_OPEN) throw new ReviewError("library-review: the list is full, close something first");
  await db.batch(await Promise.all(items.map(async ({ id, kind, noted, card }) => {
    const was = old.get(id) ?? (await getRow(db, id));
    const same = card === null || (was !== null && was.kind === kind && facts(JSON.parse(was.card) as Card) === facts(card));
    const version = same ? was!.version : Math.max(nowMs, (was?.version ?? 0) + 1);
    const mark = noted === undefined ? (was?.noted ?? null) : noted, moved = mark !== (was?.noted ?? null);
    // A mark that arrives together with new facts was made on the old ones. One made before his latest choice here stays older than it.
    const markVersion = moved ? (was?.version ?? version) : (was?.noted_version ?? null);
    const markAt = !moved ? (was?.noted_at ?? null) : was && (was.chosen_at ?? 0) > was.put_at ? was.put_at : nowMs;
    if (card === null) return db.prepare("UPDATE library_review SET noted = ?, noted_version = ?, noted_at = ?, put_at = ? WHERE id = ?").bind(mark, markVersion, markAt, nowMs, id);
    return db.prepare(`INSERT INTO library_review (id, kind, card, version, put_at, noted, noted_version, noted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, card = excluded.card, version = excluded.version, put_at = excluded.put_at, noted = excluded.noted, noted_version = excluded.noted_version, noted_at = excluded.noted_at, closed_at = NULL`)
      .bind(id, kind, JSON.stringify(card), version, nowMs, mark, markVersion, markAt);
  })));
  return { ok: true, saved: items.length };
}
