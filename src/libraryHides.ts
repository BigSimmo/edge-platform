import type { Env } from "./types";
import { withholdChartText } from "./libraryCharts";
import { isTablePassage, withholdTables } from "./libraryTables";
import { isNamedChunk, isWithheldChunk, stemOf, type HiddenDocuments } from "./withheldCharts";
import { PASSAGE_NOTICE, cleanChunks, namesOf, plain, withholdWrongReadings, type PassageRule } from "./withheldPassages";
import { wrongReadings, type ReadingDocument, type WrongReadings } from "./withheldReadings";

/**
 * The rest of the library's hides: whole documents and passages whose stored words are wrong. The list is kept in the
 * hub's private key-value store and not here, because this repository is public. It is made from the tool gateway's own
 * list, so both hide the same things.
 *
 * AI readings of whole pages found wrong are a second list, under a key of its own, so an older version of the hub can
 * still read the first.
 *
 * Without both lists read and checked, no library text is shown at all.
 *
 * Once the library itself has been put right and sent again, a marker in the same store takes every one of these hides
 * away. Without a good marker they all stay, so this version is safe to run before then. Taking the marker out undoes it.
 */
export const LIBRARY_HIDES_KEY = "library:hides:v1";
export const LIBRARY_READINGS_KEY = "library:readings:v1";
/** {"covers":"none","version":"<library version online>"}, the same two facts as the PC library's own marker. */
export const LIBRARY_CORRECTED_KEY = "library:corrected:v1";
/** A search reads the list this often at most, so a changed list is in use within a few minutes. */
const CACHE_SECONDS = 60;
/** How long the second, longer search may take before the first one's results are used as they are. */
const SECOND_SEARCH_MS = 3000;
/** A random id (UUID). */
const RANDOM_ID = /(?<![0-9a-z])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-z])/gi;
/** The most passages the library gives for one search. */
const MOST_PASSAGES = 50;
/** The gateway's own limit is 10 s. */
const CHECK_MS = 12_000;
/** A search, its second try and the check together; stays under the 30 s the MCP gateway allows. */
export const LIBRARY_TIMEOUT_MS = 20_000;

export class LibraryHidesError extends Error {
  constructor(why: string, list = "wrong pages") {
    super(`library paused: its list of ${list} ${why}`);
    this.name = "LibraryHidesError";
  }
}

/** The tool gateway couldn't check the passages, so none is shown. */
export class LibraryUncheckedError extends Error {
  constructor() {
    super("library passages couldn't be checked against their full documents, so none are shown");
    this.name = "LibraryUncheckedError";
  }
}

type Chunk = Record<string, unknown>;
type LibrarySearch = (limit: number) => Promise<{ chunks?: unknown }>;

export interface ListedHides {
  documents: HiddenDocuments;
  passages: readonly PassageRule[];
}

export interface LibraryHides extends ListedHides {
  readings: WrongReadings;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const HIDE_KINDS: ReadonlySet<unknown> = new Set(["line", "reading", "page", "figure"]);
const RULE_FIELDS: ReadonlySet<string> = new Set([
  "about", "document", "inText", "mustBeNamed", "wrong", "pages", "tables", "hide", "wholeWhenUnmarked", "keeps",
]);

function pattern(value: unknown, flags = ""): RegExp {
  // An empty pattern matches everything, so it can only be a mistake.
  if (typeof value !== "string" || value === "") throw new Error("a pattern is missing");
  return new RegExp(value, flags);
}

/** A pattern for text that is matched in lower case, where a capital (other than in an escape such as \\W) can never match. */
function lowerPattern(value: unknown): RegExp {
  if (typeof value === "string" && /[A-Z]/.test(value.replace(/\\(?:u[0-9a-f]{4}|x[0-9a-f]{2}|.)/gi, ""))) throw new Error("a pattern has a capital");
  return pattern(value);
}

function rule(value: unknown): PassageRule {
  if (!isRecord(value) || typeof value.about !== "string" || !Array.isArray(value.wrong) || !HIDE_KINDS.has(value.hide)) {
    throw new Error("a rule is incomplete");
  }
  // A field this version doesn't know could be a limit on the rule, or the only thing that makes it work.
  if (Object.keys(value).some((field) => !RULE_FIELDS.has(field))) throw new Error("a rule has an unknown field");
  const { pages, tables } = value;
  if (pages !== undefined && !(Array.isArray(pages) && pages.every((n) => Number.isInteger(n)))) throw new Error("a page is not a number");
  if (tables !== undefined && !(Array.isArray(tables) && tables.every((t) => typeof t === "string"))) throw new Error("a table has no name");
  if ([value.mustBeNamed, value.wholeWhenUnmarked].some((flag) => flag !== undefined && flag !== true)) throw new Error("a flag is not true");
  if (tables?.some((t) => t !== t.toLowerCase())) throw new Error("a table has a capital");
  // Pages and tables only work with a document to belong to, and pages only in a rule that hides by page.
  const byPage = pages !== undefined && pages.length > 0 && (value.hide === "page" || value.hide === "figure");
  if ((pages || tables) && value.document === undefined) throw new Error("a page has no document");
  if (value.wrong.length === 0 && !byPage && !tables?.length) throw new Error("a rule hides nothing");
  return {
    about: value.about,
    hide: value.hide as PassageRule["hide"],
    wrong: value.wrong.map(lowerPattern),
    ...(value.document === undefined ? {} : { document: lowerPattern(value.document) }),
    ...(value.inText === undefined ? {} : { inText: lowerPattern(value.inText) }),
    ...(value.keeps === undefined ? {} : // The kept warning is looked for in the stored line itself, capitals and all.
      { keeps: pattern(value.keeps, "i") }),
    ...(value.mustBeNamed === true ? { mustBeNamed: true } : {}),
    ...(value.wholeWhenUnmarked === true ? { wholeWhenUnmarked: true } : {}),
    ...(pages === undefined ? {} : { pages: pages as number[] }),
    ...(tables === undefined ? {} : { tables: tables as string[] }),
  };
}

/** Entries that must already be in the one form that matches: any other would be accepted and hide nothing. */
function entries(value: unknown, matches: (entry: string) => boolean): Set<string> {
  if (!Array.isArray(value) || value.length === 0) throw new Error("no documents");
  if (value.some((v) => typeof v !== "string" || v === "" || !matches(v))) throw new Error("a document can't be matched");
  return new Set(value as string[]);
}

/** Whether a record has exactly these fields. */
const hasOnly = (value: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(value).length === fields.length && fields.every((field) => field in value);

/** Reads the stored list, or throws. Its own counts must match, so a list with anything missing is never used. */
export function parseLibraryHides(raw: string): ListedHides {
  const list: unknown = JSON.parse(raw);
  if (!isRecord(list) || list.v !== 1 || !hasOnly(list, ["v", "documents", "passages", "count"])) throw new Error("not a list");
  const { documents, passages, count } = list;
  if (!isRecord(documents) || !hasOnly(documents, ["codes", "names"]) || !Array.isArray(passages) || !isRecord(count)) throw new Error("not a list");
  const codes = entries(documents.codes, (code) => /^(?:[0-9a-f]{8}|[0-9a-f]{12})$/.test(code));
  const names = entries(documents.names, (name) => stemOf(name) === name && !/[/\\]/.test(name));
  if (passages.length === 0 || count.codes !== codes.size || count.names !== names.size || count.passages !== passages.length) {
    throw new Error("the count is wrong");
  }
  return { documents: { codes, names }, passages: passages.map(rule) };
}

/** A file code, or for the few stored names without one the whole name as plain text. */
const READING_CODE = /^(?:[0-9a-f]{8}|[0-9a-f]{12}|(?=.{12})[a-z0-9]+(?: [a-z0-9]+)+)$/;

function reading(value: unknown): ReadingDocument {
  if (!isRecord(value) || !hasOnly(value, ["code", "title", "pages", "prints"])) throw new Error("a reading is incomplete");
  const { code, title, pages, prints } = value;
  if (typeof code !== "string" || !READING_CODE.test(code)) throw new Error("a code can't be matched");
  // Titles are compared with plain text, so one in any other form would be accepted and match nothing.
  if (typeof title !== "string" || title === "" || plain(title).trim() !== title) throw new Error("a title can't be matched");
  // A reading found by its wording alone has no pages.
  if (!Array.isArray(pages) || !pages.every((n) => Number.isInteger(n) && n > 0)) throw new Error("a page is not a number");
  if (typeof prints !== "string" || prints.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(prints)) throw new Error("the fingerprints are damaged");
  const bytes = (prints.length / 4) * 3 - (prints.endsWith("==") ? 2 : prints.endsWith("=") ? 1 : 0);
  if (bytes % 4 !== 0) throw new Error("a fingerprint is cut short");
  return { code, title, pages: pages as number[], prints };
}

/** Reads the stored list of wrong AI readings, or throws. Made by make-readings.mjs from the tool gateway's own list. */
export function parseLibraryReadings(raw: string): WrongReadings {
  const list: unknown = JSON.parse(raw);
  if (!isRecord(list) || list.v !== 1 || !hasOnly(list, ["v", "count", "documents"])) throw new Error("not a list");
  const { count, documents } = list;
  if (!Array.isArray(documents) || documents.length === 0 || !isRecord(count) || !hasOnly(count, ["documents", "pages", "prints"])) throw new Error("not a list");
  const read = documents.map(reading);
  const total = (size: (d: ReadingDocument) => number) => read.reduce((n, d) => n + size(d), 0);
  if (count.documents !== read.length || count.pages !== total((d) => d.pages.length) || count.prints !== total((d) => d.prints.length)
    || new Set(read.map((d) => d.code)).size !== read.length) throw new Error("the count is wrong");
  return wrongReadings(read);
}

/** A stored list, parsed again only when its stored text changes. */
function storedList<T>(key: string, name: string, parse: (raw: string) => T): (env: Env) => Promise<T> {
  let last: { raw: string; list: T } | null = null;
  return async (env) => {
    let raw: string | null;
    try {
      if (!env.OAUTH_KV) throw new Error("no store");
      raw = await env.OAUTH_KV.get(key, { cacheTtl: CACHE_SECONDS });
    } catch {
      throw new LibraryHidesError("can't be read", name);
    }
    if (!raw) throw new LibraryHidesError("is missing", name);
    if (last?.raw === raw) return last.list;
    try {
      const list = parse(raw);
      last = { raw, list };
      return list;
    } catch {
      throw new LibraryHidesError("is damaged", name);
    }
  };
}

const storedHides = storedList(LIBRARY_HIDES_KEY, "wrong pages", parseLibraryHides);
const storedReadings = storedList(LIBRARY_READINGS_KEY, "wrong page readings", parseLibraryReadings);

const PUBLIC_BUCKET_LABELS: ReadonlySet<string> = new Set([
  "B1",
  "BUCKET_1",
  "BUCKET_1_PUBLIC_LITERATURE_COLAB_OK",
]);
const RESTRICTED_PUBLIC_LABEL_RE = /BUCKET_2|BUCKET_3|QUARANTIN|RESTRICTED|\bPHI\b|\bB2\b|\bB3\b/i;
const PUBLIC_SCREENING_VALUE = "c:B1:0";
const BLOCKED_TRIAGE_STATUSES: ReadonlySet<string> = new Set(["quarantined", "blocked", "hold", "held", "failed"]);
const hasOwn = (obj: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(obj, key);
const isTruthyFlag = (v: unknown): boolean =>
  Array.isArray(v)
    ? v.length > 0
    : typeof v === "string"
      ? v.trim() !== "" && v.trim().toLowerCase() !== "false" && v.trim() !== "0"
      : Boolean(v);

/**
 * Decision 2A admission check for Public RAG (defense-in-depth behind the sync gate).
 * Requires either compact `screening === "c:B1:0"` or an explicit BUCKET_1 label plus strict integer `phi_flags === 0`.
 * Fails closed on missing metadata, unknown/conflicting fields, non-zero/non-integer `phi_flags`, or any quarantine/PHI marker.
 */
export function isAllowedPublicRagChunk(chunk: Record<string, unknown>): boolean {
  const item = isRecord(chunk.item) ? chunk.item : undefined;
  const scopes = [item?.metadata, chunk.metadata, item, chunk].filter(isRecord);
  if (!scopes.length) return false;
  let sawBucket1 = false;
  let sawZeroPhiFlags = false;
  let sawPublicScreening = false;

  for (const scope of scopes) {
    if (hasOwn(scope, "quarantined") && scope.quarantined !== false && scope.quarantined !== undefined && scope.quarantined !== null) return false;
    if (hasOwn(scope, "bad") && scope.bad !== false && scope.bad !== undefined && scope.bad !== null) return false;
    if (hasOwn(scope, "cloud_eligible") && scope.cloud_eligible !== true && scope.cloud_eligible !== undefined && scope.cloud_eligible !== null) return false;
    if (hasOwn(scope, "has_phi_hits") && isTruthyFlag(scope.has_phi_hits)) return false;
    if (hasOwn(scope, "phi_hits") && isTruthyFlag(scope.phi_hits)) return false;
    if (hasOwn(scope, "quarantine_reason") && isTruthyFlag(scope.quarantine_reason)) return false;
    if (hasOwn(scope, "triage_status") && scope.triage_status !== undefined && scope.triage_status !== null) {
      if (typeof scope.triage_status !== "string" || BLOCKED_TRIAGE_STATUSES.has(scope.triage_status.trim().toLowerCase())) return false;
    }
    for (const field of ["privacy_bucket", "bucket"] as const) {
      if (!hasOwn(scope, field)) continue;
      const val = scope[field];
      if (typeof val !== "string" || RESTRICTED_PUBLIC_LABEL_RE.test(val) || !PUBLIC_BUCKET_LABELS.has(val)) return false;
      sawBucket1 = true;
    }
    if (hasOwn(scope, "phi_flags")) {
      const val = scope.phi_flags;
      if (typeof val !== "number" || !Object.is(val, 0)) return false;
      sawZeroPhiFlags = true;
    }
    if (hasOwn(scope, "screening")) {
      if (scope.screening !== PUBLIC_SCREENING_VALUE) return false;
      sawPublicScreening = true;
    }
  }
  return sawPublicScreening || (sawBucket1 && sawZeroPhiFlags);
}

/** Whether the library online is the corrected one for the active index version. Anything but an exact match counts as no. */
export async function libraryIsCorrected(env: Env): Promise<boolean> {
  try {
    const activeVersion = typeof env.LIBRARY_INDEX_VERSION === "string" ? env.LIBRARY_INDEX_VERSION.trim() : "";
    if (!activeVersion) return false;
    const marker: unknown = JSON.parse((await env.OAUTH_KV?.get(LIBRARY_CORRECTED_KEY, { cacheTtl: CACHE_SECONDS })) ?? "null");
    return isRecord(marker) && hasOnly(marker, ["covers", "version"]) && marker.covers === "none"
      && typeof marker.version === "string" && marker.version.trim() !== "" && marker.version === activeVersion;
  } catch {
    return false;
  }
}

/** The hides in force, or null when the library is the corrected one and nothing is hidden. */
export async function readLibraryHides(env: Env): Promise<LibraryHides | null> {
  if (await libraryIsCorrected(env)) return null;
  const [hides, readings] = await Promise.all([storedHides(env), storedReadings(env)]);
  return { ...hides, readings };
}

/** Wrong passages, unchecked AI-read flowcharts, wrong AI page readings and unproven tables replaced by their notices, in the order the tool gateway uses. */
function cleaned(chunks: Chunk[], hides: LibraryHides): { chunks: Chunk[]; changed: boolean } {
  const passages = cleanChunks(chunks, [...hides.passages, ...hides.readings.pageRules]);
  let changed = passages.changed;
  const clean = passages.chunks.map((chunk) => {
    if (typeof chunk.text !== "string") return chunk;
    const charts = withholdChartText(chunk.text);
    // The store's own random ids can start like a file code, and a passage with a file code isn't looked up by its title.
    const readings = withholdWrongReadings(charts.text, namesOf(chunk).replace(RANDOM_ID, " "), hides.readings);
    const item = isRecord(chunk.item) ? chunk.item : undefined;
    const tables = isTablePassage(chunk, chunk.metadata, item, item?.metadata) && readings.text !== PASSAGE_NOTICE
      ? { text: PASSAGE_NOTICE, withheld: 1 }
      : withholdTables(readings.text);
    if (charts.withheld + readings.withheld + tables.withheld === 0) return chunk;
    changed = true;
    return { ...chunk, text: tables.text };
  });
  return { chunks: clean, changed };
}

const chunksOf = (result: { chunks?: unknown } | null): Chunk[] => (Array.isArray(result?.chunks) ? (result.chunks as Chunk[]) : []);

/** Passages with non-public/unscreened and hidden documents taken out (`hidden` counts them) and wrong passages replaced by the notice. `complete` is false when anything was. */
export function showLibraryChunks(hides: LibraryHides | null, stored: unknown): { chunks: Chunk[]; complete: boolean; hidden: number } {
  const all = Array.isArray(stored) ? (stored as Chunk[]) : [];
  const allowed = all.filter((chunk) => isAllowedPublicRagChunk(chunk) && (hides === null || !isWithheldChunk(chunk, hides.documents)));
  const hidden = all.length - allowed.length;
  if (hides === null) {
    return { chunks: allowed, complete: hidden === 0 && allowed.every((chunk) => typeof chunk.text === "string" && isNamedChunk(chunk)), hidden };
  }
  const clean = cleaned(allowed, hides);
  const unread = allowed.some((chunk) => typeof chunk.text !== "string"); // can't be checked
  return { chunks: clean.chunks, complete: hidden === 0 && !clean.changed && !unread, hidden };
}

/** What the gateway lets each passage show, in order: null is not at all. No full answer means an error, so nothing is shown. */
async function gatewayTexts(env: Env, chunks: Chunk[]): Promise<Array<string | null>> {
  if (chunks.length === 0) return [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    // A passage without words, or past the most the gateway takes, can't be checked.
    if (!env.GATEWAY_READS?.checkPublicPassages || chunks.length > MOST_PASSAGES || chunks.some((chunk) => typeof chunk.text !== "string")) throw new LibraryUncheckedError();
    const reply: unknown = await Promise.race([
      env.GATEWAY_READS.checkPublicPassages({ passages: chunks }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CHECK_MS); }),
    ]);
    if (!isRecord(reply) || reply.state !== "ok" || !Array.isArray(reply.passages)) throw new LibraryUncheckedError();
    const texts = new Map<number, string>();
    for (const row of reply.passages as unknown[]) {
      if (!isRecord(row) || typeof row.at !== "number" || !chunks[row.at] || texts.has(row.at) || typeof row.text !== "string") throw new LibraryUncheckedError();
      texts.set(row.at, row.text);
    }
    return chunks.map((_, at) => texts.get(at) ?? null);
  } catch {
    throw new LibraryUncheckedError();
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * `text` without the lines of `stored` that are missing from `kept`. When `kept` lost any, a line of `text` that isn't
 * word for word in `stored` goes too: the gateway shortened it, so it can't be told apart from what was lost.
 */
function withoutHidden(text: string, stored: string, kept: string): string {
  if (stored === kept) return text;
  const before = new Set(stored.split("\n"));
  const after = new Set(kept.split("\n"));
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || (before.has(line) ? after.has(line) : line.startsWith("[Withheld"))) out.push(line);
    else if (out[out.length - 1] !== PASSAGE_NOTICE) out.push(PASSAGE_NOTICE);
  }
  return out.join("\n");
}

/**
 * The tool gateway's hides, which read each passage's whole document and the main library's copy of it, as well as the
 * hub's own. A line can look fine in a passage and be hidden there. There is no way round this check: no answer means no
 * passages. The hub's rules run on the stored words too, because some need to see a wrong sentence split over two passages.
 */
export async function checkInGateway(env: Env, hides: LibraryHides | null, chunks: Chunk[]): Promise<Chunk[]> {
  const texts = await gatewayTexts(env, chunks);
  const own = hides === null ? chunks : cleaned(chunks, hides).chunks;
  const checked = chunks.flatMap((chunk, at) => {
    const text = texts[at];
    return text === null ? [] : [{ ...chunk, text: withoutHidden(text, String(chunk.text), String(own[at].text)) }];
  });
  return hides === null ? checked : cleaned(checked, hides).chunks;
}

/**
 * One library search. A hidden or disallowed document can fill most of the places and leave few for the others, so when one took any,
 * the search runs once more for a longer list and the best of the rest take them.
 */
export async function searchLibrary(hides: LibraryHides | null, limit: number, search: LibrarySearch, env: Env): Promise<Chunk[]> {
  const first = chunksOf(await search(limit));
  const visible = (chunks: Chunk[]) =>
    chunks.filter((chunk) => isAllowedPublicRagChunk(chunk) && (hides === null || !isWithheldChunk(chunk, hides.documents)));
  let shown = visible(first);
  if (shown.length < first.length && limit < MOST_PASSAGES) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const second = await Promise.race([
      search(Math.min(MOST_PASSAGES, limit * 3)).catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), SECOND_SEARCH_MS); }),
    ]);
    if (timer !== null) clearTimeout(timer);
    const longer = visible(chunksOf(second)).slice(0, limit);
    if (longer.length > shown.length) shown = longer;
  }
  return checkInGateway(env, hides, shown);
}
