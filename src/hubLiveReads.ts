/**
 * Owner-only reads for the new dashboard: library totals, the owner's own week, open tasks and mail headings.
 *
 * Off unless a private-store switch reads exactly "on". Read only. Nothing read here is logged. The only thing kept is the
 * last good library totals (numbers and topic names). Failures carry fixed codes only, never any part of what a source
 * sent, because the roster feed also holds other people's names. The feed address and the owner's id live in the private
 * store, never here: this repository is public.
 *
 * Calendars, tasks and mail come from the gateway over a private service binding (GATEWAY_READS). Its replies are treated
 * as unknown shapes: every field is checked, and every title, name and place is filtered again here. Anything that could
 * not be read, or was left out, says so, so it can never read as "nothing listed".
 */
import { verifyOwnerHubAuth } from "./dashboard";
import { readEstopState } from "./estop";
import { perthDay } from "./hubDaily";
import { LIBRARY_STATE_PATH, libraryState } from "./hubLibraryState";
import { parseActionBody, readCappedText, resolveAccessAndBridgeAuth } from "./monitor";
import { WA_HEALTH_MAILBOX_RE, decodedSearchForms, isRecord, redactSearchSecrets } from "./searchEverywhere";
import { NUMBER_HIDDEN, lightCheck } from "./vendor/light/cloud-entry.mjs";
import { assertSafePublicUrl, checkStoreSendPatientData, jsonResponse } from "./security";
import type { Env } from "./types";

export const LIBRARY_COUNTS_PATH = "/hub-api/library-counts";
export const MY_WEEK_PATH = "/hub-api/my-week";
export const TODOS_PATH = "/hub-api/todos";
export const MAIL_PATH = "/hub-api/mail";
export const LIBRARY_SWITCH_KEY = "hub:v2:library";
export const LIBRARY_LAST_KEY = "hub:v2:library:last";
export const WEEK_SWITCH_KEY = "hub:v2:week";
export const ROSTER_KEY = "hub:v2:roster";
export const TODOS_SWITCH_KEY = "hub:v2:todos";
export const MAIL_SWITCH_KEY = "hub:v2:mail";
/** Done, Archive and Flag on the Mail page (src/hubMailActions.ts). Off unless exactly "on". */
export const MAIL_ACTIONS_SWITCH_KEY = "hub:v2:mail-actions";

export const SOURCE_LIMIT_MS = 10_000;
export const GATEWAY_LIMIT_MS = 12_000;
const STORE_LIMIT_MS = 1500;
export const LIBRARY_MAX_BYTES = 2 * 1024 * 1024;
export const ROSTER_MAX_BYTES = 4 * 1024 * 1024;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const PERTH_MS = 8 * HOUR_MS;
const MAX_EVENTS = 200;
const MAX_TASKS = 500;
const MAX_DONE = 100;
const CALENDARS = ["personal", "work", "stoicable", "examined_learning"] as const;
const ACCOUNTS = ["personal", "stoicable", "examined_learning"] as const;
/** Most rows of each mail list kept for one account. */
const MAIL_LISTS = { flagged: 25, unread: 25, waiting: 15, drafts: 25 } as const;
const LINK_HOSTS = new Set(["outlook.live.com", "outlook.office.com", "mail.google.com"]);

export interface LiveReadOptions { limitMs?: number; storeLimitMs?: number; now?: () => number }

export function isLiveReadPath(path: string): boolean {
  return path === LIBRARY_COUNTS_PATH || path === LIBRARY_STATE_PATH || path === MY_WEEK_PATH || path === TODOS_PATH || path === MAIL_PATH;
}

/** Runs one read under a hard limit. Settles even when the source ignores the abort signal. */
async function within<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      run(controller.signal),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("source_timeout")), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** A stored value, null when there is none, undefined when the store could not be read in time. */
async function readStore(env: Env, key: string, limitMs: number): Promise<string | null | undefined> {
  const kv = env.OAUTH_KV;
  if (!kv) return undefined;
  return within(limitMs, () => kv.get(key)).catch(() => undefined);
}

/** The same stop check as the hub search: on, unreadable or too slow to read all mean no source is contacted. */
async function isStopped(env: Env, limitMs: number): Promise<boolean> {
  return within(limitMs, () => readEstopState(env)).then((s) => s.stopped || s.corrupt, () => true);
}

async function readBody(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.ok || Number(resp.headers.get("content-length")) > maxBytes) {
    void resp.body?.cancel().catch(() => {});
    throw new Error("source_refused");
  }
  const text = await readCappedText(resp, maxBytes);
  if (text === null) throw new Error("source_too_large");
  return text;
}

/** One read-only MCP tool call. Returns the tool's own JSON object, or throws a fixed code. */
async function callTool(url: string, headers: Record<string, string>, name: string, args: Record<string, unknown>, maxBytes: number, signal: AbortSignal) {
  const resp = await fetch(url, {
    method: "POST",
    redirect: "manual",
    signal,
    headers: { accept: "application/json, text/event-stream", "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const reply = parseActionBody(await readBody(resp, maxBytes), resp.headers.get("content-type") || "");
  if (!isRecord(reply) || reply.id !== 1 || reply.error || !isRecord(reply.result) || reply.result.isError) throw new Error("tool_failed");
  const { structuredContent, content } = reply.result;
  let data: unknown = structuredContent;
  if (!isRecord(data)) {
    const item = Array.isArray(content) ? content.find((c) => isRecord(c) && c.type === "text" && typeof c.text === "string") : null;
    if (!item) throw new Error("tool_reply_unknown");
    data = JSON.parse(item.text as string);
  }
  if (isRecord(data) && isRecord(data.result) && Object.keys(data).length === 1) data = data.result;
  if (!isRecord(data) || data.ok === false || data.error) throw new Error("tool_reply_unknown");
  return data;
}

// ---------------------------------------------------------------------------------------------------------------------
// Library totals

interface LibraryTotals {
  read_at: string;
  documents: number;
  search_passages: number | null;
  picture_pages: number | null;
  review_overdue: number | null;
  groups: { id: string; count: number }[];
}

const count = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Totals only. Titles, paths, document lists, gaps and bucket names are never copied out of the reply. */
export function libraryTotals(data: Record<string, unknown>, readAt: string): LibraryTotals {
  const documents = count(data.total_docs);
  if (documents === null) throw new Error("library_reply_unknown");
  const passages = isRecord(data.vectors) ? count(data.vectors.row_count) : null;
  const pictures = isRecord(data.visual_pages) && data.visual_pages.available === true ? count(data.visual_pages.page_count) : null;
  const groups = new Map<string, number>();
  for (const [slug, value] of Object.entries(isRecord(data.topic_counts) ? data.topic_counts : {})) {
    const n = count(value);
    if (n === null) continue;
    const id = SLUG.test(slug) && !checkStoreSendPatientData(slug).blocked ? slug : "other";
    groups.set(id, (groups.get(id) ?? 0) + n);
  }
  return {
    read_at: readAt,
    documents,
    // The library says 0 when its index file is missing, so 0 passages for a library with documents is "unknown".
    search_passages: passages === 0 && documents > 0 ? null : passages,
    picture_pages: pictures,
    review_overdue: count(data.overdue_count),
    groups: [...groups].map(([id, n]) => ({ id, count: n })).sort((a, b) => b.count - a.count || a.id.localeCompare(b.id)),
  };
}

function savedTotals(raw: string | null | undefined): LibraryTotals | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (!isRecord(v) || typeof v.read_at !== "string" || !Number.isFinite(Date.parse(v.read_at))) return null;
    const documents = count(v.documents);
    if (documents === null || !Array.isArray(v.groups)) return null;
    return {
      read_at: v.read_at,
      documents,
      search_passages: count(v.search_passages),
      picture_pages: count(v.picture_pages),
      review_overdue: count(v.review_overdue),
      groups: v.groups.flatMap((g) => {
        const n = isRecord(g) ? count(g.count) : null;
        return n !== null && typeof g.id === "string" && SLUG.test(g.id) ? [{ id: g.id, count: n }] : [];
      }),
    };
  } catch {
    return null;
  }
}

/** Last write tried here, so two requests at once, or a store copy not caught up yet, can't write twice in an hour. */
const lastWrite = new WeakMap<object, number>();

async function saveTotals(env: Env, totals: LibraryTotals, nowMs: number, limitMs: number): Promise<void> {
  const kv = env.OAUTH_KV;
  if (!kv) return;
  const recent = (at: number) => nowMs >= at && nowMs - at < HOUR_MS;
  const raw = await readStore(env, LIBRARY_LAST_KEY, limitMs);
  if (raw === undefined) return;
  const saved = savedTotals(raw);
  if (saved && recent(Date.parse(saved.read_at))) return;
  if (recent(lastWrite.get(kv) ?? -Infinity)) return;
  lastWrite.set(kv, nowMs);
  await within(limitMs, () => kv.put(LIBRARY_LAST_KEY, JSON.stringify(totals))).catch(() => {});
}

async function readLibrary(env: Env, signal: AbortSignal): Promise<Record<string, unknown>> {
  const base = env.CLINICAL_RAG_URL?.trim().replace(/\/+$/, "");
  const { clinicalRagToken, accessClientId, accessClientSecret } = await resolveAccessAndBridgeAuth(env);
  if (!base || !clinicalRagToken) throw new Error("library_not_configured");
  const headers: Record<string, string> = { authorization: `Bearer ${clinicalRagToken}` };
  if (accessClientId) headers["CF-Access-Client-Id"] = accessClientId;
  if (accessClientSecret) headers["CF-Access-Client-Secret"] = accessClientSecret;
  return callTool(`${base}/mcp`, headers, "list_library_status", {}, LIBRARY_MAX_BYTES, signal);
}

async function libraryCounts(env: Env, now: () => number, limitMs: number, storeLimitMs: number) {
  const none = { read_at: null, stale: false, documents: null, search_passages: null, picture_pages: null, review_overdue: null, groups: [] };
  if (await readStore(env, LIBRARY_SWITCH_KEY, storeLimitMs) !== "on") return { state: "off", ...none };
  if (await isStopped(env, storeLimitMs)) return { state: "unavailable", ...none };
  try {
    const data = await within(limitMs, (signal) => readLibrary(env, signal));
    const nowMs = now();
    const totals = libraryTotals(data, new Date(nowMs).toISOString());
    await saveTotals(env, totals, nowMs, storeLimitMs);
    return { state: "ok", stale: false, ...totals };
  } catch {
    const saved = savedTotals(await readStore(env, LIBRARY_LAST_KEY, storeLimitMs));
    return saved ? { state: "ok", stale: true, ...saved } : { state: "unavailable", ...none };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// My week

type Calendar = (typeof CALENDARS)[number];
type Account = (typeof ACCOUNTS)[number];
interface WeekEvent { id: string; source: "shifts" | Calendar; calendar: string; title: string; start: string; end: string; all_day: boolean; place: string | null }
interface Timed { event: WeekEvent; startMs: number }
interface Window { from: string; to: string; startMs: number; endMs: number }

/** Midnight in Perth (UTC+8 all year) at the start of a YYYY-MM-DD day. Throws on a day that doesn't exist. */
function perthMidnight(day: string): number {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== day) throw new Error("bad_day");
  return ms - PERTH_MS;
}

const perthIso = (ms: number) => `${new Date(ms + PERTH_MS).toISOString().slice(0, 19)}+08:00`;

/** Overlaps the window. A moment with no length counts on the day it falls. */
const inWindow = (startMs: number, endMs: number, w: Window) => startMs < w.endMs && (endMs > w.startMs || (startMs === endMs && startMs === w.startMs));

/** Minutes after midnight for a shift kind. The times written in its name win: the time fields can be out of date. */
function shiftTimes(kind: Record<string, unknown>): [number, number] {
  const named = /(\d{1,2}):?(\d{2})\s*(?:-|–|to)\s*(\d{1,2}):?(\d{2})/.exec(typeof kind.name === "string" ? kind.name : "");
  const field = (v: unknown) => {
    const m = /^(\d{1,2}):(\d{1,2})(?::|$)/.exec(typeof v === "string" ? v.trim() : "");
    if (!m) throw new Error("shift_times_unreadable");
    return [m[1], m[2]];
  };
  const [a, b, c, d] = (named ? named.slice(1, 5) : [...field(kind.startTime), ...field(kind.finishTime)]).map(Number);
  if (Math.max(a, c) > 24 || Math.max(b, d) > 59) throw new Error("shift_times_impossible");
  return [(a % 24) * 60 + b, (c % 24) * 60 + d];
}

/**
 * The owner's own shifts, and the last day published for anyone. Port of roster_check.py: a missing owner or a code it
 * doesn't know throws, so it can never read as "no shifts". Also looks at the day before, for a night shift still running.
 * Nothing about anyone else leaves this function.
 */
export function ownShifts(data: unknown, employee: string, w: Window): { shifts: { startMs: number; endMs: number }[]; publishedTo: string | null } {
  if (!isRecord(data) || !isRecord(data.location) || !Array.isArray(data.location.Shifts) || !Array.isArray(data.employees) || !Array.isArray(data.dateItems)) {
    throw new Error("roster_shape_unknown");
  }
  const kinds = new Map<unknown, Record<string, unknown>>(data.location.Shifts.map((s) => [s.shortId, s]));
  const leave = new Set<unknown>((Array.isArray(data.location.LeaveTypes) ? data.location.LeaveTypes : []).map((l) => l.shortId));
  if (!employee || !data.employees.some((e) => e?.id === employee)) throw new Error("owner_not_on_roster");
  const found = new Map<string, { startMs: number; endMs: number }>();
  let publishedTo: string | null = null;
  for (const item of data.dateItems) {
    const code = item.publishedAllocation?.publishedAllocation;
    if (!code) continue;
    const day = String(item.date).slice(0, 10);
    const midnight = perthMidnight(day);
    // Shifts only: leave can be entered months ahead, so it doesn't show the roster is out.
    if (kinds.has(code) && (publishedTo === null || day > publishedTo)) publishedTo = day;
    if (item.employeeID !== employee || midnight < w.startMs - DAY_MS || midnight >= w.endMs) continue;
    const kind = kinds.get(code);
    if (kind) {
      const [from, to] = shiftTimes(kind);
      const startMs = midnight + from * 60_000;
      const endMs = midnight + to * 60_000 + (to > from ? 0 : DAY_MS);
      if (inWindow(startMs, endMs, w)) found.set(`${startMs}-${endMs}`, { startMs, endMs });
    } else if (!leave.has(code) && !["off", "OFF", "-"].includes(code)) {
      throw new Error("roster_code_unknown");
    }
  }
  return { shifts: [...found.values()], publishedTo };
}

async function readShifts(env: Env, w: Window, signal: AbortSignal, storeLimitMs: number) {
  const config: unknown = JSON.parse(await readStore(env, ROSTER_KEY, storeLimitMs) ?? "null");
  if (!isRecord(config) || typeof config.url !== "string" || typeof config.employee !== "string") throw new Error("roster_not_configured");
  const url = assertSafePublicUrl(config.url);
  if (url.protocol !== "https:") throw new Error("roster_not_configured");
  const resp = await fetch(url.href, { redirect: "manual", signal, headers: { accept: "application/json" } });
  const { shifts, publishedTo } = ownShifts(JSON.parse(await readBody(resp, ROSTER_MAX_BYTES)), config.employee, w);
  const rows = shifts.map(({ startMs, endMs }): Timed => {
    const start = perthIso(startMs), end = perthIso(endMs);
    // A plain title: the feed's own shift names are free text that could hold a person's name.
    return { startMs, event: { id: `shift-${start.slice(0, 16)}-${end.slice(11, 16)}`, source: "shifts", calendar: "Shifts", title: "Shift", start, end, all_day: false, place: null } };
  });
  return { rows, publishedTo };
}

/** A calendar time. No offset means Perth, which is how Outlook on the PC writes them. */
function eventTime(value: unknown): number {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(typeof value === "string" ? value.trim() : "");
  if (!m) throw new Error("event_time_unknown");
  perthMidnight(m[1]);
  const ms = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4] ?? "00"}${(m[5] ?? "+08:00").replace(/^([+-]\d{2})(\d{2})$/, "$1:$2")}`);
  if (!Number.isFinite(ms)) throw new Error("event_time_unknown");
  return ms;
}

/** Meeting links can carry their own password, with or without https:// in front. */
const withoutLinks = (text: string, word: string) =>
  text.split(/\s+/).map((part) => (part.includes("://") || (part.includes("?") && part.includes("=")) ? word : part)).join(" ");
const clean = (text: string) => redactSearchSecrets(text).replace(/\s+/g, " ").trim().slice(0, 200);

// ---------------------------------------------------------------------------------------------------------------------
// What the gateway sends

type GatewayState = "ok" | "sign_in_needed" | "unavailable";

/** A source's own state. Anything but a clean "ok" or "sign_in_needed" is unavailable. */
const gatewayState = (v: unknown): GatewayState => (v === "ok" || v === "sign_in_needed" ? v : "unavailable");
/** Anything but a clean "nothing left out" means the list isn't whole. */
const leftOut = (v: unknown) => v !== undefined && v !== null && v !== false && v !== 0;
/** Judged whole, before any trimming, so a cut can't remove the evidence. */
const patientLike = (...fields: string[]) => checkStoreSendPatientData(fields.flatMap(decodedSearchForms).join("\n")).blocked;
/** A number written in URL form can't be masked in place, so the whole field gives way to the mask. */
const safeText = (text: string, word = "link") => {
  const shown = clean(withoutLinks(text, word));
  return lightCheck(shown).blocked || decodedSearchForms(shown).slice(1).some((form) => lightCheck(form).blocked) ? NUMBER_HIDDEN : shown;
};

const isText = (v: unknown): v is string => typeof v === "string";
const optionalText = (v: unknown) => v === undefined || v === null || isText(v);
const optionalFlag = (v: unknown) => v === undefined || typeof v === "boolean";
const isId = (v: unknown): v is string => isText(v) && /^[A-Za-z0-9_+=\/.:!-]{1,512}$/.test(v);

/** A time as Perth ISO, or null when it can't be read. */
function perthTime(v: unknown): string | null {
  try {
    return perthIso(eventTime(v));
  } catch {
    return null;
  }
}

function safeLink(v: unknown): string | null {
  if (!isText(v) || v.length > 2048) return null;
  try {
    const url = new URL(v);
    return url.protocol === "https:" && LINK_HOSTS.has(url.hostname) && !url.port && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** One method on the gateway binding. RPC can't be aborted, so the time limit is all that bounds it. */
async function askGateway(env: Env, limitMs: number, call: (gateway: NonNullable<Env["GATEWAY_READS"]>) => Promise<unknown>): Promise<Record<string, unknown>> {
  const gateway = env.GATEWAY_READS;
  if (!gateway) throw new Error("gateway_not_bound");
  const reply = await within(limitMs, async () => call(gateway));
  if (!isRecord(reply)) throw new Error("gateway_reply_unknown");
  return reply;
}

// ---------------------------------------------------------------------------------------------------------------------
// My week

interface SourceView { state: "ok" | "off" | GatewayState | "not_published"; read_at: string | null; published_to?: string | null; withheld?: number; partial?: boolean }
interface SourceRead { rows: Timed[]; source: SourceView }

/** One calendar row. Throws on anything it can't read, so the row is dropped and its source marked partial. */
async function calendarEvent(row: Record<string, unknown>, source: Calendar, w: Window, seen: Set<string>, used: Map<string, number>): Promise<{ timed: Timed; held: boolean } | null> {
  const { all_day: allDay, id: entry, calendar, subject: rawSubject, location: rawLocation, held } = row;
  if (typeof allDay !== "boolean" || !isText(entry) || !isText(calendar) || !optionalText(rawSubject) || !optionalText(rawLocation) || !optionalFlag(held)) throw new Error("calendar_row_unknown");
  // All-day events are whole Perth days; the end day itself is not included.
  const at = (v: unknown) => (allDay ? perthMidnight(String(v)) : eventTime(v));
  const startMs = at(row.start);
  let endMs = at(row.end);
  if (allDay && endMs === startMs) endMs += DAY_MS;
  if (endMs < startMs) throw new Error("calendar_row_unknown");
  if (!inWindow(startMs, endMs, w)) return null;
  const subject = String(rawSubject ?? ""), location = String(rawLocation ?? "");
  // Each repeat of a repeating event has the same entry id, so the times are part of what makes it one event.
  const same = JSON.stringify([source, entry, startMs, endMs, ...(entry ? [] : [subject, location])]);
  if (seen.has(same)) return null;
  seen.add(same);
  const base = `${source}|${entry}|${startMs}|${endMs}`;
  const nth = used.get(base) ?? 0;
  used.set(base, nth + 1);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${base}|${nth}`)));
  const blocked = held === true || patientLike(subject, location);
  return {
    held: blocked,
    timed: {
      startMs,
      event: {
        id: `${source}-${[...digest.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`,
        source,
        calendar: patientLike(calendar) ? "Private calendar" : safeText(calendar) || source,
        title: blocked ? "Private event" : safeText(subject) || "(no title)",
        start: perthIso(startMs),
        end: perthIso(endMs),
        all_day: allDay,
        place: blocked ? null : safeText(location, "Online") || null,
      },
    },
  };
}

/** The four calendars in the gateway's reply: {sources, events}. A source that isn't "ok" gives no events at all. */
export async function calendarSources(data: Record<string, unknown>, w: Window, readAt: string): Promise<Record<Calendar, SourceRead>> {
  const sources = isRecord(data.sources) ? data.sources : {};
  const events = Array.isArray(data.events) ? data.events : null;
  const out = {} as Record<Calendar, SourceRead>;
  for (const name of CALENDARS) {
    const said = sources[name];
    let state: GatewayState | "off" = gatewayState(isRecord(said) ? said.state : null);
    // The gateway leaves the work calendar out by choice. No other calendar may say so.
    if (name === "work" && isRecord(said) && said.state === "off") state = "off";
    if (state === "ok" && !events) state = "unavailable";
    out[name] = { rows: [], source: state === "ok" ? { state, read_at: readAt, withheld: 0, ...(isRecord(said) && leftOut(said.partial) ? { partial: true } : {}) } : { state, read_at: null } };
  }
  const ok = (name: Calendar) => out[name].source.state === "ok";
  const seen = new Set<string>(), used = new Map<string, number>();
  for (const row of events ?? []) {
    const name = isRecord(row) ? CALENDARS.find((c) => c === row.source) : undefined;
    // A row that can't be placed could have belonged to any of them.
    if (!isRecord(row) || !name) {
      for (const c of CALENDARS) if (ok(c)) out[c].source.partial = true;
      continue;
    }
    if (!ok(name)) continue;
    const { rows, source } = out[name];
    try {
      const found = await calendarEvent(row, name, w, seen, used);
      if (!found) continue;
      if (found.held) source.withheld = (source.withheld ?? 0) + 1;
      rows.push(found.timed);
    } catch {
      source.partial = true;
    }
  }
  return out;
}

const byTime = (a: Timed, b: Timed) => a.startMs - b.startMs || a.event.id.localeCompare(b.event.id);

/**
 * At most MAX_EVENTS, shared fairly: a source with few events keeps them all, and the busy ones split what is left, so one
 * calendar can't push out the shifts. A source that loses events keeps its earliest and is marked partial.
 */
function shareEvents(reads: SourceRead[]): WeekEvent[] {
  let room = MAX_EVENTS;
  const kept: Timed[] = [];
  [...reads].sort((a, b) => a.rows.length - b.rows.length).forEach((read, i, all) => {
    const take = Math.min(read.rows.length, Math.floor(room / (all.length - i)));
    room -= take;
    if (take < read.rows.length) read.source.partial = true;
    kept.push(...read.rows.sort(byTime).slice(0, take));
  });
  return kept.sort(byTime).map(({ event }) => event);
}

async function myWeek(env: Env, days: number, now: () => number, limitMs: number, gatewayLimitMs: number, storeLimitMs: number) {
  const from = perthDay(now());
  const startMs = perthMidnight(from);
  const w: Window = { from, to: perthDay(startMs + (days - 1) * DAY_MS), startMs, endMs: startMs + days * DAY_MS };
  const blank = (state: GatewayState | "off"): SourceView => ({ state, read_at: null });
  const all = (state: "off" | "unavailable") => ({
    from: w.from, to: w.to, sources: Object.fromEntries(["shifts", ...CALENDARS].map((name) => [name, blank(state)])), events: [],
  });
  if (await readStore(env, WEEK_SWITCH_KEY, storeLimitMs) !== "on") return all("off");
  if (await isStopped(env, storeLimitMs)) return all("unavailable");
  const readAt = () => new Date(now()).toISOString();
  const [shifts, calendars] = await Promise.all([
    within(limitMs, (signal) => readShifts(env, w, signal, storeLimitMs)).then(({ rows, publishedTo }): SourceRead => ({
      rows,
      // Not published to the end of the window: the shifts found still show, but an empty day after published_to is not a free day.
      source: { state: publishedTo === null || publishedTo < w.to ? "not_published" : "ok", read_at: readAt(), published_to: publishedTo },
    }), (): SourceRead => ({ rows: [], source: blank("unavailable") })),
    askGateway(env, gatewayLimitMs, (gateway) => gateway.calendars({ start: w.from, days }))
      .then((data) => calendarSources(data, w, readAt()))
      .catch(() => Object.fromEntries(CALENDARS.map((name) => [name, { rows: [], source: blank("unavailable") }])) as unknown as Record<Calendar, SourceRead>),
  ]);
  const events = shareEvents([shifts, ...CALENDARS.map((name) => calendars[name])]);
  return { from: w.from, to: w.to, sources: { shifts: shifts.source, ...Object.fromEntries(CALENDARS.map((name) => [name, calendars[name].source])) }, events };
}

// ---------------------------------------------------------------------------------------------------------------------
// Tasks

interface Task { id: string; title: string; project: string; labels: string[]; due: string | null; due_at: string | null; priority: number; recurring: boolean; deadline?: string; parked?: true }
interface Done { id: string; title: string; project: string; at: string }

/** Title, project and labels as they may be shown. */
function taskWords(row: Record<string, unknown>, labels: string[]) {
  const { title, project, held } = row;
  if (!isText(title) || !optionalText(project) || !optionalFlag(held)) throw new Error("task_row_unknown");
  const blocked = held === true || patientLike(title, String(project ?? ""), ...labels);
  return {
    blocked,
    title: blocked ? "Private task" : safeText(title) || "(no title)",
    project: blocked ? "" : safeText(String(project ?? "")),
    labels: blocked ? [] : labels.map((l) => safeText(l)).filter(Boolean),
  };
}

function openTask(row: Record<string, unknown>): { row: Task; held: boolean } {
  const { id, labels, due, due_at: dueAt, priority, recurring, deadline, parked } = row;
  if (!isId(id) || !Array.isArray(labels) || !labels.every(isText) || typeof recurring !== "boolean" || ![1, 2, 3, 4].includes(priority as number) || !optionalFlag(parked)) throw new Error("task_row_unknown");
  if (due !== null) perthMidnight(String(due));
  if (deadline !== undefined) perthMidnight(String(deadline));
  const at = dueAt === null ? null : perthTime(dueAt);
  if (dueAt !== null && at === null) throw new Error("task_row_unknown");
  const words = taskWords(row, labels);
  return { held: words.blocked, row: { id, title: words.title, project: words.project, labels: words.labels, due: due as string | null, due_at: at, priority: priority as number, recurring, ...(deadline === undefined ? {} : { deadline: String(deadline) }), ...(parked === true ? { parked: true as const } : {}) } };
}

function doneTask(row: Record<string, unknown>): { row: Done; held: boolean } {
  const at = perthTime(row.at);
  if (!isId(row.id) || !at) throw new Error("task_row_unknown");
  const words = taskWords(row, []);
  return { held: words.blocked, row: { id: row.id, title: words.title, project: words.project, at } };
}

/** Checks each row on its own: a bad one is dropped and counted, never guessed at. */
function checkedRows<T>(rows: unknown[], max: number, check: (row: Record<string, unknown>) => { row: T; held: boolean }) {
  const kept: T[] = [];
  let held = 0, dropped = false;
  for (const raw of rows.slice(0, max)) {
    try {
      if (!isRecord(raw)) throw new Error("row_unknown");
      const found = check(raw);
      if (found.held) held++;
      kept.push(found.row);
    } catch {
      dropped = true;
    }
  }
  return { kept, held, dropped, cut: rows.length > max };
}

async function todos(env: Env, now: () => number, limitMs: number, storeLimitMs: number) {
  // done: null is "unknown", so a list that wasn't read can't look like nothing was finished.
  const none = (state: GatewayState | "off") => ({ state, read_at: null, items: [], done: null });
  if (await readStore(env, TODOS_SWITCH_KEY, storeLimitMs) !== "on") return none("off");
  if (await isStopped(env, storeLimitMs)) return none("unavailable");
  try {
    const data = await askGateway(env, limitMs, (gateway) => gateway.todos());
    const state = gatewayState(data.state);
    if (state !== "ok") return none(state);
    if (!Array.isArray(data.items)) return none("unavailable");
    const items = checkedRows(data.items, MAX_TASKS, openTask);
    const done = Array.isArray(data.done) ? checkedRows(data.done, MAX_DONE, doneTask) : null;
    const withheld = items.held + (done?.held ?? 0);
    const partial = items.dropped || Boolean(done?.dropped) || leftOut(data.partial) || (data.done !== null && !done);
    return {
      state,
      read_at: new Date(now()).toISOString(),
      items: items.kept,
      done: done?.kept ?? null,
      ...(data.can_change === true ? { can_change: true } : {}),
      ...(leftOut(data.truncated) || items.cut || done?.cut ? { truncated: true } : {}),
      ...(partial ? { partial } : {}),
      ...(withheld ? { withheld } : {}),
    };
  } catch {
    return none("unavailable");
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Mail

type MailAccount = (typeof ACCOUNTS)[number];
interface Mail { id: string; account: MailAccount | "wa_health"; who: string; subject: string; at: string; link: string | null }
interface AccountView { state: GatewayState | "off" | "pc_off"; partial?: boolean }

function mailRow(row: Record<string, unknown>, account: Mail["account"]): { row: Mail; held: boolean } {
  const { id, who, subject, held } = row;
  const at = perthTime(row.at);
  if (!isId(id) || !at || !optionalText(who) || !optionalText(subject) || !optionalFlag(held)) throw new Error("mail_row_unknown");
  const name = String(who ?? ""), title = String(subject ?? "");
  const blocked = held === true || patientLike(name, title);
  return { held: blocked, row: { id, account, who: blocked ? "" : safeText(name), subject: blocked ? "Private email" : safeText(title) || "(no subject)", at, link: account === "wa_health" ? null : safeLink(row.link) } };
}

// The work mailbox is filled in from its own reading (workMail), never from the personal lists.
const eachAccount = (state: GatewayState | "off") => ({
  ...Object.fromEntries(ACCOUNTS.map((name) => [name, { state }])), wa_health: { state },
}) as Record<MailAccount | "wa_health", AccountView>;

/** The gateway's mail reply: {accounts, flagged, unread, waiting, drafts}. An account that isn't "ok" gives no rows. */
export function mailLists(data: Record<string, unknown>) {
  const said = isRecord(data.accounts) ? data.accounts : {};
  const accounts = eachAccount("unavailable");
  for (const name of ACCOUNTS) {
    const account = said[name];
    if (!isRecord(account)) continue;
    const state = gatewayState(account.state);
    accounts[name] = { state, ...(account.state === "ok" && leftOut(account.partial) ? { partial: true } : {}) };
  }
  const allPartial = () => { for (const name of ACCOUNTS) if (accounts[name].state === "ok") accounts[name].partial = true; };
  const lists: Record<keyof typeof MAIL_LISTS, Mail[]> = { flagged: [], unread: [], waiting: [], drafts: [] };
  let withheld = 0;
  for (const list of Object.keys(lists) as (keyof typeof MAIL_LISTS)[]) {
    const rows = data[list];
    if (!Array.isArray(rows)) { allPartial(); continue; }
    const used = new Map<MailAccount, number>();
    for (const raw of rows) {
      if (isRecord(raw) && raw.account === "wa_health") continue;
      const name = isRecord(raw) ? ACCOUNTS.find((a) => a === raw.account) : undefined;
      if (!isRecord(raw) || !name) { allPartial(); continue; }
      if (accounts[name].state !== "ok") continue;
      // Keep dropping identifiable work and forwarded rows even when the gateway attests its filtering.
      if (raw.forwarded || /^(?:re:\s*)*fw(?:d)?:/i.test(String(raw.subject ?? "").trim()) ||
          WA_HEALTH_MAILBOX_RE.test([raw.who, raw.subject, raw.from, raw.sender, raw.mailbox, raw.link].join(" "))) {
        accounts[name].partial = true;
        continue;
      }
      const n = used.get(name) ?? 0;
      if (n >= MAIL_LISTS[list]) { accounts[name].partial = true; continue; }
      used.set(name, n + 1);
      try {
        const found = mailRow(raw, name);
        if (found.held) withheld++; // kept: mailRow has already replaced its words with "Private email"
        lists[list].push(found.row);
      } catch {
        accounts[name].partial = true;
      }
    }
  }
  return { accounts, ...lists, withheld };
}

interface WorkMailView {
  state: AccountView["state"] | "pc_off";
  read_at: string | null;
  partial?: boolean;
  flagged: Pick<Mail, "subject" | "at">[];
  unread: Pick<Mail, "subject" | "at">[];
}

const emptyWorkMail = (state: WorkMailView["state"]): WorkMailView => ({ state, read_at: null, flagged: [], unread: [] });

// The private gateway reads only flagged and unread work Inbox headings. The same headings fill the older `work` field and,
// as rows without a sender or link, the lists the dashboard shows.
function workMail(data: Record<string, unknown>, readAt: string): { view: WorkMailView; flagged: Mail[]; unread: Mail[] } {
  const shown: { flagged: Mail[]; unread: Mail[] } = { flagged: [], unread: [] };
  const account = isRecord(data.accounts) ? data.accounts.wa_health : null;
  const rawState = isRecord(account) ? account.state : null;
  const state = rawState === "off" || rawState === "pc_off" ? rawState : gatewayState(rawState);
  const result = emptyWorkMail(state);
  if (state !== "ok") return { view: result, ...shown };
  result.read_at = readAt;
  if (isRecord(account) && leftOut(account.partial)) result.partial = true;
  for (const list of ["flagged", "unread"] as const) {
    const rows = data[list];
    if (!Array.isArray(rows)) { result.partial = true; continue; }
    const workRows = rows.filter((row) => {
      if (isRecord(row)) {
        if (row.account === "wa_health") return true;
        if (ACCOUNTS.some((name) => row.account === name)) return false;
      }
      result.partial = true;
      return false;
    });
    const checked = checkedRows(workRows, MAIL_LISTS[list], (row) => {
      const entry = mailRow(row, "wa_health");
      if (entry.held) throw new Error("work_mail_row_withheld");
      return entry;
    });
    if (checked.dropped || checked.cut) result.partial = true;
    shown[list] = checked.kept.map((row) => ({ ...row, who: "" }));
    result[list] = checked.kept.map(({ subject, at }) => ({ subject, at }));
  }
  return { view: result, ...shown };
}

async function mail(env: Env, now: () => number, limitMs: number, storeLimitMs: number) {
  const none = (state: "off" | "unavailable") => ({ state, read_at: null, accounts: eachAccount(state), flagged: [], unread: [], waiting: [], drafts: [], work: emptyWorkMail(state) });
  if (await readStore(env, MAIL_SWITCH_KEY, storeLimitMs) !== "on") return none("off");
  if (await isStopped(env, storeLimitMs)) return { ...none("unavailable"), stopped: true };   // the page clears kept headings
  try {
    const data = await askGateway(env, limitMs, (gateway) => gateway.mail());
    const readAt = new Date(now()).toISOString();
    const work = workMail(data, readAt);
    // Personal rows need the gateway's word that it left work mail out. Without it only the work headings show.
    const attested = data.workMailExcluded === true;
    const { withheld, ...own } = mailLists(attested ? data : {});
    const accounts: Record<MailAccount | "wa_health", AccountView> = { ...own.accounts, wa_health: { state: work.view.state, ...(work.view.partial ? { partial: true } : {}) } };
    // One mailbox is enough for a real answer; each of the others says for itself why it is missing.
    const ok = Object.values(accounts).some((account) => account.state === "ok");
    const actions = await readStore(env, MAIL_ACTIONS_SWITCH_KEY, storeLimitMs) === "on";
    return {
      ...(actions ? { actions } : {}),
      state: ok ? "ok" : "unavailable", read_at: ok ? readAt : null, accounts,
      flagged: [...own.flagged, ...work.flagged], unread: [...own.unread, ...work.unread], waiting: own.waiting, drafts: own.drafts,
      work: work.view, ...(withheld ? { withheld } : {}),
    };
  } catch {
    return none("unavailable");
  }
}

export async function handleHubLiveRead(request: Request, env: Env, options: LiveReadOptions = {}): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  if (request.method !== "GET") return jsonResponse({ error: "method_not_allowed" }, 405, { ...headers, allow: "GET" });
  // Owner sign-in only: no bearer and no service token. Closed when HUB_ACCESS_AUD is unset.
  const owner = await verifyOwnerHubAuth(request, env);
  if (owner instanceof Response) return owner;
  const { limitMs = SOURCE_LIMIT_MS, storeLimitMs = STORE_LIMIT_MS, now = Date.now } = options;
  const gatewayLimitMs = options.limitMs ?? GATEWAY_LIMIT_MS;
  const url = new URL(request.url);
  if (url.pathname === LIBRARY_COUNTS_PATH) return jsonResponse(await libraryCounts(env, now, limitMs, storeLimitMs), 200, headers);
  if (url.pathname === LIBRARY_STATE_PATH) return jsonResponse(await libraryState(env, now(), storeLimitMs), 200, headers);
  if (url.pathname === TODOS_PATH) return jsonResponse(await todos(env, now, gatewayLimitMs, storeLimitMs), 200, headers);
  if (url.pathname === MAIL_PATH) return jsonResponse(await mail(env, now, gatewayLimitMs, storeLimitMs), 200, headers);
  if (url.pathname !== MY_WEEK_PATH) return jsonResponse({ error: "not_found" }, 404, headers);
  const raw = url.searchParams.get("days") ?? "7";
  const days = /^\d{1,2}$/.test(raw) ? Number(raw) : 0;
  if (days < 1 || days > 14) return jsonResponse({ error: "invalid_days", detail: "days must be 1 to 14" }, 400, headers);
  return jsonResponse(await myWeek(env, days, now, limitMs, gatewayLimitMs, storeLimitMs), 200, headers);
}
