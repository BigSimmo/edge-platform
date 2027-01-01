/**
 * search_everywhere, cloud door (design: ai-rules mcp/SEARCH-EVERYWHERE.md; local reference: mcp/search-everywhere/core.mjs).
 *
 * Read-only. Asks each reachable source in parallel, each with its own time limit, then filters, ranks and returns one
 * short list. It never writes, moves, sends or deletes anything upstream.
 *
 * Cloud-door rules:
 * - Cloud-excluded sources (SEARCH_EXCLUSIONS.cloud_excluded_sources) are reported `excluded` and never called.
 * - Results whose title, link or path match an excluded path pattern are dropped and counted.
 * - Every title + snippet passes the store/send patient filter; a blocked result is DROPPED (not masked) and counted.
 * - Secrets are redacted from titles, snippets and links.
 * - ESTOP on (or corrupt, fail-closed) returns no results and calls no source.
 * - One content-free audit line per call: client, time, duration, sources asked, per-source count/status, returned,
 *   dropped. Never the query text or any result.
 */
import type { Env, GatewayReads } from "./types";
import { LIBRARY_TIMEOUT_MS, isAllowedPublicRagChunk, readLibraryHides, searchLibrary, showLibraryChunks } from "./libraryHides";
import { checkStoreSendPatientData, matchesClinicalPolicy, onlyOwnNumbers, redactSecrets as redactGatewaySecrets, resolveSecret } from "./security";
import { lightCheck } from "./vendor/light/light-filter.mjs";
import { readStopGate } from "./estop";
import { fetchTarget, resolveAccessAndBridgeAuth } from "./monitor";
import { PAPERCLIP_CACHE_MAX_AGE_MS, readPaperclipIssueCache, searchCachedIssues } from "./paperclipIssueCache";
import {
  MAX_SEARCH_RESPONSE_BYTES,
  ResponseTooLargeError,
  readBoundedText,
  resolveGithubSearchToken,
  searchDriveDirect,
  searchGithubDirect,
  searchNotionDirect,
} from "./directSearch";
import { isWithheldChart, isWithheldChunk } from "./withheldCharts";
import {
  ALL_SEARCH_SOURCES,
  EXCLUDED_PATH_RES,
  SEARCH_EXCLUSIONS,
  type SearchSourceName,
} from "./searchExclusions";

export type SearchSourceStatus = "ok" | "timeout" | "error" | "excluded" | "unavailable" | "unknown_source";

export interface RawSearchItem {
  title?: string;
  snippet?: string;
  date?: string | number;
  link?: string;
  path?: string;
  id?: string;
  /** Supermemory only: the memory space the hit came from (spaces are never merged). */
  space?: string;
}

export interface SearchResult {
  source: string;
  title: string;
  snippet: string;
  link?: string;
  id?: string;
  date?: string;
  space?: string;
}

export interface SearchEverywhereOutput {
  results: SearchResult[];
  sources: Record<string, { status: SearchSourceStatus; count?: number; reason?: string }>;
  dropped: { patient: number; excluded_path: number; before_since: number; after_until: number };
  estop?: true;
  note?: string;
}

/**
 * The cloud door searches only the small public part of the clinical library, so "0 results" there says nothing about
 * the full library. Said on every answer that includes it: a false "nothing found" is worse than an error.
 */
export const CLINICAL_RAG_COVERAGE =
  "Partial: only the small public collection was searched, NOT the main clinical library. No match here does not mean the library has nothing. Search the main library with clinical_rag_search_clinical_library if you have it; otherwise tell the user it was not searched.";

export interface SearchAdapterArgs {
  query: string;
  limit: number;
  since: string | null;
  until?: string | null;
  /** Every source this call runs, so a batched door (the PC door) asks only for these. */
  running?: readonly SearchSourceName[];
  /** clinical_rag only: skip the library's own reply cache. */
  live?: boolean;
}

export type SearchAdapter = ((args: SearchAdapterArgs) => Promise<RawSearchItem[]>) & {
  timeoutMs?: number;
  /** After a search: what an answer from a stand-in route did not cover. */
  note?: () => string | undefined;
};

export interface SearchAuditLine {
  ts: string;
  door: "cloud";
  client: string;
  ms: number;
  estop?: true;
  sources_asked: string[];
  counts: Record<string, number | string>;
  returned: number;
  unknown_sources?: number;
  dropped: { patient: number; excluded_path: number; before_since: number; after_until: number };
}

export interface RunSearchOptions {
  client: string;
  adapters?: Partial<Record<SearchSourceName, SearchAdapter>>;
  unavailable?: Partial<Record<SearchSourceName, string>>;
  timeoutMs?: number;
  isEstopOn?: () => Promise<boolean>;
  audit?: (line: SearchAuditLine) => Promise<void> | void;
}

export const SEARCH_EVERYWHERE_TOOL = {
  name: "search_everywhere",
  description:
    "Read-only search across Josh's sources reachable from the cloud gateway (Notion, Google Drive, OneDrive, Zotero, Paperclip, the small public part of the clinical library (never the main library), mail, Outlook calendars, files on Josh's PC by name, Supermemory, GitHub; Crosswalk and notes are retired — use Supermemory and Paperclip). When the PC is off, configured read-only direct cloud fallbacks cover Notion, the Drive AI-Agent-Storage folder, and GitHub issues/PRs (excluding BigSimmo/PsychSift). Returns one merged list of short, filtered results (source, title, snippet, link, date; Supermemory hits name their space; PC and OneDrive files give name and path only) plus a status for each source; filter with sources, since and until. Open a result with that source's own tool. DoH OneDrive is never searched from the cloud. Results with a patient number beside a likely name are masked or dropped, and only dropped ones are counted. Names and clinical details without a number can still appear.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", maxLength: SEARCH_EXCLUSIONS.max_query_chars, description: "Plain search text (max 300 characters)" },
      sources: {
        type: "array",
        items: { type: "string", enum: [...ALL_SEARCH_SOURCES] },
        description: "Optional subset of sources to ask (default: all)",
      },
      since: { type: "string", description: "Optional ISO date; older results are dropped (e.g. 2026-12-01)" },
      until: { type: "string", description: "Optional ISO date; newer results are dropped (e.g. 2026-12-31). With since, a date range." },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: SEARCH_EXCLUSIONS.max_limit,
        description: "Maximum results (default 20, max 50)",
      },
    },
    required: ["query"],
    additionalProperties: false,
  },
} as const;

// Extra credential shapes from the local door's redactor, applied after the gateway's own redactSecrets.
const EXTRA_SECRET_RES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|rk|pk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
  /\b(?:ntn|secret)_[A-Za-z0-9]{20,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bbearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g,
  /\bpostgres(?:ql)?:\/\/[^\s:@/]+:[^\s@/]+@/gi,
];

export function redactSearchSecrets(text: unknown): string {
  let out = redactGatewaySecrets(String(text ?? ""));
  for (const re of EXTRA_SECRET_RES) out = out.replace(re, "[secret removed]");
  return out;
}

// Links and paths can arrive URL-encoded (%20, %5C, %2F, '+', even double-encoded), so each value is checked both as
// given and decoded. Mirrors decodedForms in the local door (ai-rules mcp/search-everywhere/core.mjs).

export function decodedSearchForms(v: string): string[] {
  const forms = [v];
  let dec = v.replace(/\+/g, " ");
  for (let i = 0; i < 3; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(dec);
    } catch {
      // A malformed escape anywhere makes decodeURIComponent throw, so then decode each valid %XX on its own.
      next = dec.replace(/%([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
    }
    if (next === dec) break;
    dec = next;
  }
  if (dec !== v) forms.push(dec);
  return forms;
}

export function isExcludedSearchPath(...values: Array<string | undefined | null>): boolean {
  // Each field and each decoded form is tested on its own, so a pattern anchored with ^ (D:\secrets, D:\Repos\...)
  // still matches a path that follows a title (same fix as ai-rules PR 396).
  const forms = values.filter((v): v is string => typeof v === "string" && v.length > 0).flatMap(decodedSearchForms);
  return forms.some((f) => EXCLUDED_PATH_RES.some((re) => re.test(f)));
}

function clip(text: unknown, max: number): string {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function toIsoDate(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  const d = new Date(v as string | number);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * The reply as the last patient check should read it: a library passage whose only finding is a lone own number (a bank or
 * Medicare number on a form) is left out, because it was judged by itself above and may be shown. Everything else, that
 * hit's link and id included, is still checked. So the exemption never reaches another source, and the form number is never
 * joined to a name from an unrelated result.
 */
export function withoutLibraryForms(output: unknown): unknown {
  const results = (output as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return output;
  return {
    ...(output as object),
    results: results.map((item: SearchResult) => {
      if (item?.source !== "clinical_rag" || !onlyOwnNumbers(checkStoreSendPatientData(`${item.title}\n${item.snippet}`))) return item;
      const { title: _title, snippet: _snippet, ...rest } = item;
      return rest;
    }),
  };
}

export function normaliseSearchArgs(args: Record<string, unknown>): {
  query: string;
  limit: number;
  since: string | null;
  until: string | null;
  sources: string[] | null;
} {
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) throw new Error("query is required");
  if (query.length > SEARCH_EXCLUSIONS.max_query_chars) {
    throw new Error(`query is over ${SEARCH_EXCLUSIONS.max_query_chars} characters`);
  }
  let limit = Number.parseInt(String(args.limit ?? SEARCH_EXCLUSIONS.default_limit), 10);
  if (!Number.isFinite(limit) || limit < 1) limit = SEARCH_EXCLUSIONS.default_limit;
  limit = Math.min(limit, SEARCH_EXCLUSIONS.max_limit);
  const since = args.since ? toIsoDate(args.since) : null;
  if (args.since && !since) throw new Error("since must be a date such as 2026-12-01");
  // until: a date alone means the end of that day.
  const untilRaw = typeof args.until === "string" ? args.until.trim() : args.until;
  const until = untilRaw
    ? toIsoDate(typeof untilRaw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(untilRaw) ? `${untilRaw}T23:59:59.999Z` : untilRaw)
    : null;
  if (untilRaw && !until) throw new Error("until must be a date such as 2026-12-31");
  if (since && until && until < since) throw new Error("until is before since");
  let rawSources: unknown = args.sources;
  if (typeof rawSources === "string") rawSources = rawSources.split(",");
  const sources =
    Array.isArray(rawSources) && rawSources.length
      ? rawSources.map((s) => String(s).trim()).filter(Boolean)
      : null;
  return { query, limit, since, until, sources: sources && sources.length ? sources : null };
}

function score(item: SearchResult, terms: string[]): number {
  const title = item.title.toLowerCase();
  const snip = item.snippet.toLowerCase();
  let s = 0;
  for (const t of terms) {
    if (title.includes(t)) s += 3;
    if (snip.includes(t)) s += 1;
  }
  if (item.date) {
    const ageDays = (Date.now() - Date.parse(item.date)) / 86_400_000;
    if (ageDays >= 0) s += Math.max(0, 1 - ageDays / 365);
  }
  return s;
}

class SearchTimeoutError extends Error {
  constructor() {
    super("timed out");
  }
}

/** The PC did not answer (unreachable or a 5xx). A refusal (4xx) is not this: it must stay a refusal. */
class PcDoorDownError extends Error {}

/**
 * Nothing answered at the PC's end of the tunnel: it is off, asleep or cut off. A 500 or 503 is not this, because the PC's
 * own service sent it, and a stop there can look like that. Nor is a 502 or 504 in JSON, which is that service's own reply.
 */
class PcOfflineError extends PcDoorDownError {}
const PC_OFFLINE_STATUS: ReadonlySet<number> = new Set([502, 504, 520, 521, 522, 523, 524, 530]);

/** The gateway lets its online Zotero search stand in only for a reason that says "no route". */
const pausedReason = (source: SearchSourceName) =>
  `paused: the PC is off or not answering, and there is no route to ${source} without it, so nothing was searched here`;

/** The PC is on but has no working route to this source, so it reads `unavailable`; a direct route may still answer. */
class PcSourceUnavailableError extends PcDoorDownError {}

/** No route to this source right now, reported as `unavailable` rather than `error`. */
class SourceUnavailableError extends Error {}

/**
 * The PC door answers for all its sources in one reply and gives each its own status. A source that failed there has no
 * rows, which must not read as "searched, nothing found" (24 Dec 2026: Drive showed 0 for files that were there). A
 * failure or timeout counts as the PC not answering for that source, so its direct route, where it has one, is tried.
 * A stop or a refusal on the PC stays a refusal. The PC door states a status for every source it searched, and leaves it
 * out when it is stopped (its bridge does not pass the stop flag on), so no status means no answer and no other route. Fixed messages only: the PC's own reason can quote upstream text.
 */
function checkPcSourceAnswered(reply: unknown, source: SearchSourceName, hubOwner: boolean): void {
  const statuses = isRecord(reply) && isRecord(reply.sources) ? reply.sources : {};
  const entry = statuses[source];
  const status = isRecord(entry) ? entry.status : undefined;
  // The owner's hub page needs a stated "ok" and shows anything else as an error, with no second route.
  if (hubOwner) {
    if (status !== "ok") throw new Error("PC source unavailable");
    return;
  }
  if (isRecord(reply) && reply.estop === true) throw new SourceUnavailableError("ESTOP is on at the PC");
  if (status === "ok") return;
  if (status === undefined) throw new SourceUnavailableError("the PC did not search this source; it may be stopped");
  if (status === "timeout") throw new SearchTimeoutError();
  if (status === "excluded" || status === "unknown_source") throw new SourceUnavailableError("the PC door does not search this source");
  if (status === "unavailable") throw new PcSourceUnavailableError("the PC has no route to this source right now");
  throw new PcDoorDownError("the PC could not search this source");
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.finally(() => { if (timer !== undefined) clearTimeout(timer); }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SearchTimeoutError()), ms);
    }),
  ]);
}

async function isGatewayEstopOn(env: Env): Promise<boolean> {
  const estop = await readStopGate(env);
  return Boolean(estop.stopped || estop.corrupt);
}

export async function runSearchEverywhere(
  env: Env,
  rawArgs: Record<string, unknown>,
  options: RunSearchOptions,
): Promise<SearchEverywhereOutput> {
  const started = Date.now();
  const sources: SearchEverywhereOutput["sources"] = {};
  const dropped = { patient: 0, excluded_path: 0, before_since: 0, after_until: 0 };
  const audit = options.audit ?? ((line: SearchAuditLine) => writeSearchAudit(env, line));
  const writeAudit = async (line: SearchAuditLine) => {
    try {
      await audit(line);
    } catch {
      // Audit failure must not leak content or break the read-only search.
    }
  };

  const estopOn = options.isEstopOn ? await options.isEstopOn() : await isGatewayEstopOn(env);
  if (estopOn) {
    await writeAudit({
      ts: new Date(started).toISOString(),
      door: "cloud",
      client: options.client,
      ms: Date.now() - started,
      estop: true,
      sources_asked: [],
      counts: {},
      returned: 0,
      dropped,
    });
    return { results: [], sources, dropped, estop: true, note: "ESTOP is on, so nothing was searched." };
  }

  const args = normaliseSearchArgs(rawArgs);
  const asked = args.sources ?? [...ALL_SEARCH_SOURCES];
  const adapters = options.adapters ?? {};
  const unavailable = options.unavailable ?? {};
  const cloudExcluded: readonly string[] = SEARCH_EXCLUSIONS.cloud_excluded_sources;
  const titlesOnly: readonly string[] = SEARCH_EXCLUSIONS.titles_only_sources;
  const run: SearchSourceName[] = [];
  for (const name of asked) {
    if (!(ALL_SEARCH_SOURCES as readonly string[]).includes(name)) {
      sources[name] = { status: "unknown_source" };
      continue;
    }
    // Checked before the adapter lookup so an excluded source is never called, even if an adapter exists.
    if (cloudExcluded.includes(name)) {
      sources[name] = { status: "excluded" };
      continue;
    }
    const source = name as SearchSourceName;
    if (!adapters[source]) {
      sources[name] = { status: "unavailable", reason: unavailable[source] || "not wired on the cloud door" };
      continue;
    }
    if (!run.includes(source)) run.push(source);
  }

  const timeoutMs = options.timeoutMs ?? SEARCH_EXCLUSIONS.per_source_timeout_ms;
  const settled = await Promise.all(
    run.map(async (name) => {
      const adapter = adapters[name]!;
      try {
        const items = await withTimeout(
          Promise.resolve().then(() => adapter({ query: args.query, limit: args.limit, since: args.since, until: args.until, running: run })),
          adapter.timeoutMs || timeoutMs,
        );
        return { name, items: Array.isArray(items) ? items : [] };
      } catch (err) {
        return {
          name,
          error: err instanceof SearchTimeoutError ? ("timeout" as const)
            : err instanceof SourceUnavailableError || err instanceof PcSourceUnavailableError ? ("unavailable" as const) : ("error" as const),
          why: redactSearchSecrets(err instanceof Error ? err.message : String(err)).slice(0, 200),
        };
      }
    }),
  );

  const terms = args.query.toLowerCase().split(/\s+/).filter((t) => t.length > 1);
  const pool: SearchResult[] = [];
  for (const r of settled) {
    if ("error" in r) {
      // The reason comes from the gateway's own error text, never from upstream content; still screen it.
      const reason = checkStoreSendPatientData(r.why ?? "").blocked ? "upstream error" : r.why;
      sources[r.name] = { status: r.error!, reason };
      continue;
    }
    let count = 0;
    const isTitlesOnly = titlesOnly.includes(r.name);
    for (const raw of r.items) {
      if (!raw || typeof raw !== "object") continue;
      if (isExcludedSearchPath(raw.title, raw.link, raw.path)) {
        dropped.excluded_path += 1;
        continue;
      }
      const date = toIsoDate(raw.date);
      if (args.since && date && date < args.since) {
        dropped.before_since += 1;
        continue;
      }
      if (args.until && date && date > args.until) {
        dropped.after_until += 1;
        continue;
      }
      const title = clip(redactSearchSecrets(raw.title || "(untitled)"), SEARCH_EXCLUSIONS.title_max_chars);
      const snippet = isTitlesOnly
        ? ""
        : clip(redactSearchSecrets(raw.snippet || ""), SEARCH_EXCLUSIONS.snippet_max_chars);
      // A link or id can carry a number URL-encoded. Masking it would leave a broken link, so it is left out.
      const hidesIn = (v: unknown) => decodedSearchForms(String(v)).some((form) => lightCheck(form).blocked);
      const link = raw.link && !hidesIn(raw.link) ? redactSearchSecrets(String(raw.link)).slice(0, 500) : undefined;
      const id = raw.id && !hidesIn(raw.id) ? redactSearchSecrets(String(raw.id)).slice(0, 200) : undefined;
      // Judge the whole record before any cap, so clipping can't remove the evidence. Links, ids and paths
      // can carry patient details URL-encoded, so their decoded forms are judged too.
      const fullFields = [raw.link, raw.id, raw.path]
        .filter((v) => v !== undefined && v !== null && v !== "")
        .map((v) => String(v))
        .flatMap(decodedSearchForms);
      const patientText = [String(raw.title ?? ""), String(raw.snippet ?? ""), String(raw.space ?? ""), ...fullFields].join("\n");
      // A lone bank or Medicare number on a guideline's form never hides the guideline (31 Dec 2026).
      // That covers its title and text only: the same number in its link, id, path or space still hides the result.
      const patientCheck = checkStoreSendPatientData(patientText);
      const loneFormNumber = r.name === "clinical_rag" && onlyOwnNumbers(patientCheck)
        && !checkStoreSendPatientData([String(raw.space ?? ""), ...fullFields].join("\n")).blocked;
      if (patientCheck.blocked && !loneFormNumber) {
        dropped.patient += 1;
        continue;
      }
      const item: SearchResult = { source: r.name, title, snippet };
      if (link) item.link = link;
      if (id) item.id = id;
      if (date) item.date = date;
      if (typeof raw.space === "string" && /^[a-z0-9_-]{1,64}$/i.test(raw.space)) item.space = raw.space;
      pool.push(item);
      count += 1;
    }
    // A stand-in sees only part of the source, so if the dates dropped all of its rows, that is not "none".
    const covered = adapters[r.name]?.note?.();
    if (covered && !count && r.items.length) {
      sources[r.name] = { status: "unavailable", reason: `${covered} Nothing there could be shown for this search.` };
      continue;
    }
    const reason = r.name === "clinical_rag" ? CLINICAL_RAG_COVERAGE : covered;
    sources[r.name] = { status: "ok", count, ...(reason ? { reason } : {}) };
  }

  // Rank within each source, then take turns between sources (best source first) so one busy source cannot fill
  // the whole list.
  const bySource = new Map<string, Array<{ item: SearchResult; s: number }>>();
  for (const item of pool) {
    if (!bySource.has(item.source)) bySource.set(item.source, []);
    bySource.get(item.source)!.push({ item, s: score(item, terms) });
  }
  const queues = [...bySource.values()]
    .map((q) => q.sort((a, b) => b.s - a.s || String(b.item.date ?? "").localeCompare(String(a.item.date ?? ""))))
    .sort((a, b) => b[0].s - a[0].s);
  const results: SearchResult[] = [];
  while (results.length < args.limit && queues.some((q) => q.length)) {
    for (const q of queues) {
      if (q.length && results.length < args.limit) results.push(q.shift()!.item);
    }
  }

  await writeAudit({
    ts: new Date(started).toISOString(),
    door: "cloud",
    client: options.client,
    ms: Date.now() - started,
    sources_asked: asked.filter((s) => (ALL_SEARCH_SOURCES as readonly string[]).includes(s)),
    // Only known source names: an unknown name is caller-supplied text and stays out of the audit line.
    counts: Object.fromEntries(
      Object.entries(sources)
        .filter(([k]) => (ALL_SEARCH_SOURCES as readonly string[]).includes(k))
        .map(([k, v]) => [k, v.status === "ok" ? (v.count ?? 0) : v.status]),
    ),
    unknown_sources: asked.filter((s) => !(ALL_SEARCH_SOURCES as readonly string[]).includes(s)).length,
    returned: results.length,
    dropped,
  });
  return {
    results,
    sources,
    dropped,
    ...(sources.clinical_rag ? { note: sources.clinical_rag.status === "ok" ? CLINICAL_RAG_COVERAGE : "The clinical library gave no answer, so nothing here says what it holds." } : {}),
  };
}

const AUDIT_TTL_SECONDS = 30 * 24 * 3600;

/**
 * Writes the content-free audit line into the same `audit:` KV prefix the gateway uses for admin actions
 * (6-field metadata schema plus search counters). Never includes the query or results.
 */
export async function writeSearchAudit(env: Env, line: SearchAuditLine): Promise<void> {
  if (!env.OAUTH_KV) return;
  const entry = {
    timestamp: line.ts,
    scope: "search",
    tool_name: "search_everywhere",
    target: line.client,
    status: line.estop ? "estop" : "ok",
    latency_ms: Math.max(0, line.ms),
    door: line.door,
    sources_asked: line.sources_asked,
    counts: line.counts,
    returned: line.returned,
    unknown_sources: line.unknown_sources ?? 0,
    dropped: line.dropped,
  };
  const key = `audit:${Date.now().toString().padStart(15, "0")}:${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  await env.OAUTH_KV.put(key, JSON.stringify(entry), { expirationTtl: AUDIT_TTL_SECONDS });
}

// ---------------------------------------------------------------------------------------------------------------------
// Adapters: only upstreams the gateway already reaches, with the credentials it already holds.

/** Pulls a list of result-like objects out of a plain JSON response. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractRecords(value: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (isRecord(value)) {
    for (const key of ["results", "items", "messages", "hits", "issues", "data", "matches", "documents", "chunks"]) {
      const v = value[key];
      if (Array.isArray(v)) return v.filter(isRecord);
    }
  }
  return [];
}

function pick(o: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) {
    const v = o[k];
    if (v !== undefined && v !== null && v !== "") return v;
  }
  return undefined;
}

export function genericRecord(o: Record<string, unknown>): RawSearchItem {
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const title = pick(o, ["title", "subject", "name", "filename", "identifier", "heading"]);
  const date = pick(o, ["date", "received", "receivedDateTime", "updatedAt", "updated_at", "createdAt", "modified_at"]);
  const id = pick(o, ["identifier", "id", "entry_id", "message_id"]);
  return {
    title: typeof title === "string" ? title : "",
    snippet: str(pick(o, ["snippet", "preview", "excerpt", "summary", "bodyPreview", "description", "text"])) ?? "",
    date: typeof date === "string" || typeof date === "number" ? date : undefined,
    link: str(pick(o, ["url", "link", "web_url", "webLink"])),
    path: str(pick(o, ["path", "folder", "folder_path"])),
    id: typeof id === "string" || typeof id === "number" ? String(id) : undefined,
    space: str(o.space),
  };
}

export const WA_HEALTH_MAILBOX_RE = /wa[_\s-]?health|health\.wa\.gov\.au/i;

function mailboxOf(o: Record<string, unknown>): string {
  const v = pick(o, ["mailbox", "store", "store_key", "account", "store_name", "mailbox_key"]);
  return typeof v === "string" ? v : "";
}

/**
 * Builds the cloud adapters from upstreams the gateway already calls:
 * - for the owner's own hub page only: the private library by title, and online mail when the PC does not answer, both
 *   through the gateway's private binding (GATEWAY_READS).
 * - mail: mail-mcp `/api/mail/search` (same route and auth as `mail_outlook_search`), one call shared by
 *   `mail_personal` and `mail_wa_health`, split by each record's mailbox field (unmarked records count as personal).
 * - notion, drive and github: when the PC does not answer, a direct read-only cloud route (directSearch.ts, or the
 *   gateway's own Drive connection).
 * - mail_personal and calendar_personal: when the PC does not answer, the gateway's sign-ins to the owner's own accounts.
 *   WA Health mail and calendar, PC files and OneDrive have no other route: they read "paused", never "0 found".
 * - paperclip: Paperclip issues list on the same host and API key used for issue delivery (GET only).
 * - clinical_rag: the bound public RAG library (`PUBLIC_RAG_SEARCH.search`), i.e. the public tier only.
 */
/** Sources with no cloud route of their own, asked through the PC search door (never cloud-excluded or retired ones). */
export const PC_DOOR_SOURCES = ["notion", "drive", "onedrive_personal", "zotero", "mail_archive", "supermemory", "github", "pc_files", "calendar_personal", "calendar_wa_health"] as const satisfies readonly SearchSourceName[];
/** The PC answers slower than a cloud API (Outlook, several upstreams); 8 s cut most of them off. */
export const PC_BRIDGE_TIMEOUT_MS = 20000;
/**
 * With a direct cloud route to fall back on: the PC's own 12 s search deadline, plus time for its reply to arrive, so
 * one slow source there does not throw away the others' answers.
 */
export const PC_DOOR_WAIT_MS = 14000;
/** PC wait plus the direct route; stays under the 30 s the MCP gateway allows a search. */
export const PC_THEN_DIRECT_TIMEOUT_MS = 26000;
/** Paperclip's issue search on its 4 GB server often takes longer than 8 s. */
export const PAPERCLIP_TIMEOUT_MS = 20000;

/** A copy that the library made from its own text, rather than the document itself. */
const OLD_TEXT_COPY = /\.(?:md|markdown|txt|jsonl?|html?|mmd|csv|xlsx?)\s*$|(?:^|[/\\])document_(?:reader|editable|verbatim|plain)\b/i;
/** Sources whose results are documents, so a hidden flowchart could be one of them. */
const FILE_SOURCES: ReadonlySet<SearchSourceName> = new Set(["notion", "drive", "onedrive_personal", "pc_files", "zotero"]);

/** A GitHub result is allowed only when every present link names a non-excluded GitHub repository (case-insensitive). */
export function isAllowedGithubResult(o: Record<string, unknown>): boolean {
  const candidates = (["url", "link", "web_url", "webLink"] as const)
    .map((k) => o[k])
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  if (!candidates.length) return false;
  for (const raw of candidates) {
    const forms = decodedSearchForms(raw.trim());
    for (const form of forms) {
      const m = /^https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)/i.exec(form);
      if (!m) return false;
      const repo = `${m[1]}/${m[2].replace(/\.git$/i, "")}`.toLowerCase();
      if (SEARCH_EXCLUSIONS.github_excluded_repos.some((r) => r.toLowerCase() === repo)) return false;
    }
  }
  return true;
}

/** The gateway's own limit is 10 s. */
const GATEWAY_SEARCH_MS = 12000;

/** One of the gateway's private searches for the owner's page. Anything but a stated "ok" means it was not searched. */
async function askGatewaySearch(work: Promise<unknown> | undefined, personalMail = false): Promise<{ rows: Array<Record<string, unknown>>; hidden: boolean; partial: boolean }> {
  if (!work) throw new SourceUnavailableError("the gateway search is not connected");
  const reply = await withTimeout(work, GATEWAY_SEARCH_MS).catch((err) => {
    throw err instanceof SearchTimeoutError ? err : new SourceUnavailableError("the gateway search did not answer");
  });
  if (!isRecord(reply) || reply.state !== "ok" || !Array.isArray(reply.items)) throw new SourceUnavailableError("the gateway could not search this source");
  if (personalMail && reply.workMailExcluded !== true) throw new SourceUnavailableError("Personal mail screening unavailable");
  if (!personalMail && !reply.items.every((row) => isRecord(row) &&
      (row.bucket === "BUCKET_1" || row.bucket === "BUCKET_2") && row.phi_flags === 0)) {
    throw new SourceUnavailableError("Library eligibility unavailable");
  }
  return { rows: reply.items.filter(isRecord), hidden: reply.hidden === true, partial: reply.partial === true };
}

/** Drive through the gateway's own connection: names only, in the agents' folder and the top of My Drive, already screened. */
async function searchDriveThroughGateway(env: Env, { query }: SearchAdapterArgs, onPartial: () => void): Promise<RawSearchItem[]> {
  const work = env.GATEWAY_READS?.searchDrive?.({ query });
  if (!work) throw new SourceUnavailableError("the gateway search is not connected");
  const reply = await withTimeout(work, GATEWAY_SEARCH_MS).catch((err) => {
    throw err instanceof SearchTimeoutError ? err : new SourceUnavailableError("the gateway Drive search did not answer");
  });
  if (!isRecord(reply) || reply.state !== "ok" || !Array.isArray(reply.items)) throw new SourceUnavailableError("the gateway could not search Drive");
  if (reply.partial === true) onPartial();
  // Without its folder path a file can't be checked against the excluded folders, so it is left out.
  return reply.items.filter(isRecord).filter((o) => typeof o.name === "string" && typeof o.path === "string" && o.path).map((o) => ({
    title: String(o.name),
    path: String(o.path),
    snippet: "",
    date: typeof o.modifiedTime === "string" ? o.modifiedTime : undefined,
    link: typeof o.link === "string" && /^https:\/\/(?:drive|docs)\.google\.com\//.test(o.link) ? o.link : undefined,
    id: typeof o.id === "string" ? o.id : undefined,
  }));
}

const CALENDAR_DAY_MS = 86_400_000;
const PERTH_OFFSET_MS = 8 * 3600 * 1000;
/** The gateway reads at most 14 days at a time. */
const CALENDAR_WINDOW_DAYS = 14;

/** The owner's own three calendars for four weeks: from `since`, up to `until`, or from two weeks ago. Work and held entries never show. */
async function searchPersonalCalendars(reads: GatewayReads, { query, since, until }: SearchAdapterArgs): Promise<{ rows: RawSearchItem[]; cover: string }> {
  const asked = since ? Date.parse(since) : NaN;
  const last = until ? Date.parse(until) : NaN;
  const from = Number.isFinite(asked) ? asked : Number.isFinite(last) ? last - (2 * CALENDAR_WINDOW_DAYS - 1) * CALENDAR_DAY_MS : Date.now() - CALENDAR_WINDOW_DAYS * CALENDAR_DAY_MS;
  const dayOf = (ms: number) => new Date(ms + PERTH_OFFSET_MS).toISOString().slice(0, 10);
  const starts = [dayOf(from), dayOf(from + CALENDAR_WINDOW_DAYS * CALENDAR_DAY_MS)];
  const replies = await withTimeout(
    Promise.all(starts.map((start) => reads.calendars({ start, days: CALENDAR_WINDOW_DAYS, mainOnly: true }))),
    GATEWAY_SEARCH_MS,
  ).catch((err) => {
    throw err instanceof SearchTimeoutError ? err : new SourceUnavailableError("the online calendars did not answer");
  });
  const states = replies.flatMap((reply) => isRecord(reply) && isRecord(reply.sources)
    ? Object.entries(reply.sources).filter(([name]) => name !== "work").map(([, v]) => v) : []);
  const answered = states.filter((v) => isRecord(v) && v.state === "ok");
  // Shared and extra calendars stay out, as they do on the PC, so a gateway that can't leave them out is not used.
  if (!answered.length || !replies.every((reply) => isRecord(reply) && reply.mainOnly === true && Array.isArray(reply.events))) {
    throw new SourceUnavailableError("the PC did not answer, and the online calendars could not be read");
  }
  const missing = states.some((v) => !isRecord(v) || (v.state !== "ok" && v.state !== "off") || v.partial === true);
  const terms = query.toLowerCase().split(/\s+/).filter((t) => t.length > 1);
  const seen = new Set<string>();
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const rows = replies.flatMap((reply) => ((reply as Record<string, unknown>).events as unknown[]).filter(isRecord)).flatMap((e): RawSearchItem[] => {
    // A long event is in both windows.
    const key = [e.source, e.id, e.start].join("|");
    if (e.held === true || str(e.source) === "work" || !str(e.subject) || !str(e.start) || seen.has(key)) return [];
    const words = [e.subject, e.location, e.calendar].map(str).join(" ").toLowerCase();
    if (WA_HEALTH_MAILBOX_RE.test(words) || !terms.every((t) => words.includes(t))) return [];
    seen.add(key);
    return [{ title: str(e.subject), date: str(e.start), snippet: [`${str(e.start)} to ${str(e.end)}`, str(e.location), str(e.calendar)].filter(Boolean).join(", ") }];
  });
  return {
    rows,
    cover: `The PC did not answer, so each personal account's main calendar was searched online for 28 days from ${starts[0]} only, without work events.` +
      (missing ? " At least one calendar could not be read in full." : ""),
  };
}

/**
 * `hubOwner` is for the owner's signed-in page alone (hubSearch.ts, after verifyOwnerHubAuth). It searches the private
 * library, so it must never be set for a call made with an agent's key.
 *
 * `notes` fills in as the searches run: what the page should say about a source's cover.
 */
export function buildCloudSearchAdapters(env: Env, options: { hubOwner?: boolean } = {}): {
  adapters: Partial<Record<SearchSourceName, SearchAdapter>>;
  unavailable: Partial<Record<SearchSourceName, string>>;
  notes: Partial<Record<SearchSourceName, string>>;
} {
  const notes: Partial<Record<SearchSourceName, string>> = {};
  const adapters: Partial<Record<SearchSourceName, SearchAdapter>> = {};
  const unavailable: Partial<Record<SearchSourceName, string>> = {
    notion: "the cloud gateway has no Notion route",
    drive: "the cloud gateway has no Drive route",
    onedrive_personal: "the cloud gateway has no OneDrive route",
    zotero: "the cloud gateway only health-checks Zotero; no search route",
    notes: "Retired; use supermemory",
    crosswalk: "Retired; use paperclip",
    mail_archive: "the cloud gateway has no archive-index route; mail is searched live via mail_personal and mail_wa_health",
    supermemory: "Supermemory is searched through the PC door, which is not configured",
    github: "GitHub is searched through the PC door, which is not configured",
    pc_files: "PC files are searched through the PC door, which is not configured",
    calendar_personal: "Outlook calendars are searched through the PC door, which is not configured",
    calendar_wa_health: "Outlook calendars are searched through the PC door, which is not configured",
  };

  // Requests to the PC bridge (mail-mcp host): same route family, bearer token and Access service token as
  // `mail_outlook_search`. No new host or exposure.
  // `pcDoor` marks "the PC did not answer", which only the PC search door needs to tell apart.
  const bridgePost = async (path: string, body: unknown, pcDoor = false): Promise<unknown> => {
    const auth = await resolveAccessAndBridgeAuth(env);
    if (!auth.mailMcpToken) throw new Error("MAIL_MCP_TOKEN not configured");
    const baseUrl = (env.MAIL_MCP_URL || "").replace(/\/+$/, "");
    if (!baseUrl) throw new Error("MAIL_MCP_URL not configured");
    const headers: Record<string, string> = {
      "content-type": "application/json; charset=utf-8",
      authorization: `Bearer ${auth.mailMcpToken}`,
    };
    if (auth.accessClientId) headers["CF-Access-Client-Id"] = auth.accessClientId;
    if (auth.accessClientSecret) headers["CF-Access-Client-Secret"] = auth.accessClientSecret;
    const resp = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(PC_BRIDGE_TIMEOUT_MS),
      headers,
      body: JSON.stringify(body),
    }).catch((err) => {
      if (!pcDoor) throw err;
      throw err instanceof Error && err.name === "TimeoutError" ? new PcDoorDownError("pc bridge timed out") : new PcOfflineError("pc bridge unreachable");
    });
    if (pcDoor && resp.status >= 500) {
      await resp.body?.cancel().catch(() => {});
      const fromTunnel = PC_OFFLINE_STATUS.has(resp.status) && !/json/i.test(resp.headers.get("content-type") ?? "");
      throw new (fromTunnel ? PcOfflineError : PcDoorDownError)(`pc bridge HTTP ${resp.status}`);
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`pc bridge HTTP ${resp.status}`);
    }
    const raw = await readBoundedText(resp, MAX_SEARCH_RESPONSE_BYTES, "pc bridge").catch((err) => {
      if (err instanceof ResponseTooLargeError) throw err;
      throw pcDoor ? new PcDoorDownError("pc bridge dropped the reply") : err;
    });
    return JSON.parse(raw);
  };

  let drivePartial = "";
  const driveReach = env.DRIVE_SEARCH_SA_KEY?.trim() ? "the agents' Drive folder" : "the agents' Drive folder and the top of Drive";
  // Direct cloud routes for when the PC is off. Each is on only when its own read-only key is set.
  const direct: Partial<Record<SearchSourceName, { keyName: string; maybeConfigured: boolean; isConfigured: () => Promise<boolean>; search: SearchAdapter; partialNote?: string; foundNote?: string }>> = {
    notion: {
      keyName: "NOTION_SEARCH_TOKEN",
      maybeConfigured: Boolean(env.NOTION_SEARCH_TOKEN?.trim()),
      isConfigured: async () => Boolean(env.NOTION_SEARCH_TOKEN?.trim()),
      search: (args) => searchNotionDirect(env, args),
    },
    drive: {
      keyName: "DRIVE_SEARCH_SA_KEY",
      maybeConfigured: Boolean(env.DRIVE_SEARCH_SA_KEY?.trim() || env.GATEWAY_READS?.searchDrive),
      isConfigured: async () => Boolean(env.DRIVE_SEARCH_SA_KEY?.trim() || env.GATEWAY_READS?.searchDrive),
      search: (args) => env.DRIVE_SEARCH_SA_KEY?.trim() ? searchDriveDirect(env, args) : searchDriveThroughGateway(env, args, () => { drivePartial = " Some matches may be left out."; }),
      partialNote: "the PC did not answer, and the direct route covers only file names in " + driveReach + ", where nothing matched",
      foundNote: `The PC did not answer, so only file names in ${driveReach} were searched.`,
    },
    github: {
      keyName: "GITHUB_RULES_READ_TOKEN",
      maybeConfigured: Boolean(env.GITHUB_RULES_READ_TOKEN?.trim() || env.SS_GITHUB_RULES_READ_TOKEN),
      isConfigured: async () => Boolean(await resolveGithubSearchToken(env)),
      search: (args) => searchGithubDirect(env, args),
      partialNote: "the PC did not answer, and the direct GitHub route covers only repos readable by GITHUB_RULES_READ_TOKEN, where nothing matched",
      foundNote: "The PC did not answer, so only GitHub issues and pull requests were searched.",
    },
  };
  /** PC first; the direct route only when the PC does not answer. Sources without a direct route keep the PC alone. */
  const pcFirst = (source: SearchSourceName, askPc: SearchAdapter): SearchAdapter => {
    // Hidden flowcharts stay hidden on both routes: by name, path, id or link, never by wording. Once the
    // library is corrected the documents show again, by name and link only, because a preview could be the old wrong text. A
    // copy that the library made from its text before that still has the wrong steps, and stays out.
    const visible = async (rows: RawSearchItem[]) => {
      if (!FILE_SOURCES.has(source)) return rows;
      if (!rows.length) return rows;
      const hides = await readLibraryHides(env);
      const isHidden = (r: RawSearchItem) => isWithheldChart([r.title, r.path, r.id, r.link], undefined, hides?.documents);
      if (hides !== null) return rows.filter((r) => !isHidden(r));
      return rows.flatMap((r) => {
        if (!isHidden(r)) return [r];
        const isCopy = [r.title, r.path, r.id, r.link].some((name) => OLD_TEXT_COPY.test(name ?? ""));
        return !isCopy ? [{ ...r, snippet: "" }] : [];
      });
    };
    const route = direct[source];
    const viaPc: SearchAdapter = async (args) => visible(await askPc(args).catch((err) => {
      throw !route && source !== "calendar_personal" && !options.hubOwner && err instanceof PcOfflineError ? new SourceUnavailableError(pausedReason(source)) : err;
    }));
    if (!route) return Object.assign(viaPc, { timeoutMs: PC_BRIDGE_TIMEOUT_MS });
    return Object.assign(
      async (args: SearchAdapterArgs) => {
        try {
          return await (route.maybeConfigured ? withTimeout(viaPc(args), PC_DOOR_WAIT_MS) : viaPc(args));
        } catch (err) {
          if (!(err instanceof PcDoorDownError || err instanceof SearchTimeoutError)) throw err;
          if (!route.maybeConfigured || !(await route.isConfigured())) {
            throw new SourceUnavailableError(`${err.message}; direct route not configured (${route.keyName})`);
          }
          // The PC wait can be long, so ESTOP is read again before anything new is contacted.
          if (await isGatewayEstopOn(env)) throw new SourceUnavailableError("ESTOP is on");
          if (matchesClinicalPolicy(args.query)) throw new Error("query not sent: direct routes take no patient details");
          const rows = await visible(await route.search({ ...args, query: redactGatewaySecrets(args.query) }));
          if (source === "drive" && options.hubOwner) {
            notes.drive = env.DRIVE_SEARCH_SA_KEY?.trim() ? "Your PC didn't answer, so only the agents' own Drive folder was searched."
              : "Your PC didn't answer, so only file names in the agents' folder and the top of your Drive were searched." + drivePartial;
          }
          // Partial direct routes never report 0 matches as "nothing exists anywhere".
          if (route.partialNote && !rows.length && !options.hubOwner) {
            throw new SourceUnavailableError(route.partialNote);
          }
          if (route.foundNote && !options.hubOwner) notes[source] = route.foundNote + (source === "drive" ? drivePartial : "");
          return rows;
        }
      },
      { timeoutMs: route.maybeConfigured ? PC_THEN_DIRECT_TIMEOUT_MS : PC_BRIDGE_TIMEOUT_MS },
    );
  };

  /**
   * The gateway's sign-ins to the owner's own accounts, for an agent's search when the PC is off or too slow. Any other
   * failure stands: a refusal or a stop at the PC is never worked around.
   */
  const standIn = async (err: unknown, source: SearchSourceName, args: SearchAdapterArgs) => {
    if (!(err instanceof PcOfflineError || err instanceof SearchTimeoutError)) throw err;
    if (!env.GATEWAY_READS) throw err instanceof PcOfflineError ? new SourceUnavailableError(pausedReason(source)) : err;
    if (await isGatewayEstopOn(env)) throw new SourceUnavailableError("ESTOP is on");
    if (matchesClinicalPolicy(args.query)) throw new Error("query not sent: direct routes take no patient details");
    return env.GATEWAY_READS;
  };

  // Mail: one shared request per search call.
  let mailCall: Promise<Array<Record<string, unknown>>> | null = null;
  const searchMail = (args: SearchAdapterArgs) => {
    if (!mailCall) {
      mailCall = bridgePost("/api/mail/search", { query: args.query, limit: Math.min(args.limit, 25) }, true).then(
        extractRecords,
      );
    }
    return mailCall;
  };
  if (env.MAIL_MCP_URL) {
    const headings = (rows: unknown[]) => rows.flatMap((row): RawSearchItem[] => {
      if (!isRecord(row) || Object.keys(row).length !== 2 || typeof row.subject !== "string" ||
          typeof row.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.date)) return [];
      if (WA_HEALTH_MAILBOX_RE.test(row.subject) || /^(?:re:\s*)*fw(?:d)?:/i.test(row.subject.trim())) return [];
      return [{ title: row.subject, date: row.date }];
    });
    adapters.mail_personal = Object.assign(
      async (args: SearchAdapterArgs) => {
        if (!options.hubOwner) {
          try {
            return (await withTimeout(searchMail(args), PC_DOOR_WAIT_MS)).filter((o) => !WA_HEALTH_MAILBOX_RE.test(mailboxOf(o))).map(genericRecord);
          } catch (err) {
            const reads = await standIn(err, "mail_personal", args);
            const found = await askGatewaySearch(reads.searchMail({ query: redactGatewaySecrets(args.query) }), true);
            const rows = headings(found.rows);
            const cover = "The PC did not answer, so the online mailboxes were searched: subjects and dates only, newest matches, no WA Health mail." +
              (found.partial ? " Some matching mail may be missing." : "");
            if (!rows.length && found.partial) throw new SourceUnavailableError(`${cover} Nothing shown matched.`);
            notes.mail_personal = cover;
            return rows;
          }
        }
        try {
          const reply = await withTimeout(bridgePost("/api/mail/search/hub", { query: args.query, limit: Math.min(args.limit, 25) }, true), PC_DOOR_WAIT_MS);
          if (!isRecord(reply) || !Array.isArray(reply.results)) throw new Error("Personal mail search unavailable");
          // The PC doesn't say it left WA Health mail out, so its rows are never shown; the online mailboxes do say so.
          if (reply.workMailExcluded !== true) throw new PcSourceUnavailableError("Personal mail screening unavailable");
          return headings(reply.results);
        } catch (err) {
          // The PC's refusal stands. Only a PC that did not answer is made up for online, and never for WA Health mail.
          if (!(err instanceof PcDoorDownError || err instanceof SearchTimeoutError) || !env.GATEWAY_READS) throw err;
          if (await isGatewayEstopOn(env)) throw new SourceUnavailableError("ESTOP is on");
          const found = await askGatewaySearch(env.GATEWAY_READS.searchMail({ query: args.query }), true);
          notes.mail_personal = (err instanceof PcSourceUnavailableError ? "This searched your online mailboxes." : "Your PC didn't answer, so this searched your online mailboxes.") +
            " WA Health mail wasn't searched." +
            (found.partial ? " Some matching mail may be missing." : "");
          return headings(found.rows);
        }
      },
      { timeoutMs: PC_THEN_DIRECT_TIMEOUT_MS },
    );
    adapters.mail_wa_health = Object.assign(
      async (args: SearchAdapterArgs) =>
        (await searchMail(args).catch((err) => {
          throw err instanceof PcOfflineError && !options.hubOwner ? new SourceUnavailableError(pausedReason("mail_wa_health")) : err;
        })).filter((o) => WA_HEALTH_MAILBOX_RE.test(mailboxOf(o))).map(genericRecord),
      { timeoutMs: PC_BRIDGE_TIMEOUT_MS },
    );

    // PC door (Josh, 13 Dec 2026: "diagnose and fix all failures"): sources the cloud has no route to of its own are
    // asked through the PC's search door in one request. The PC runs them as the cloud door (its own cloud exclusions
    // and patient drop), and every result still passes this door's filters below. Works while the PC is awake.
    // Only the PC-door sources this call runs are asked (14 Dec 2026: asking all twelve for one source took 11 s
    // instead of 0.05 s), and the PC gets room for `limit` results from each of them: its limit caps the whole
    // answer, so with one shared limit a busy source pushed another's hits out (OneDrive answered 0 on the cloud).
    let pcCall: Promise<unknown> | null = null;
    const searchPc = (args: SearchAdapterArgs) => {
      if (!pcCall) {
        const pcDoor = PC_DOOR_SOURCES as readonly string[];
        const asked = (args.running ?? PC_DOOR_SOURCES).filter((s) => pcDoor.includes(s));
        const sources = asked.length ? asked : [...PC_DOOR_SOURCES];
        pcCall = bridgePost("/api/search-everywhere", {
          query: args.query,
          limit: Math.min(args.limit * sources.length, 50),
          since: args.since ?? undefined,
          until: args.until ?? undefined,
          sources,
        }, true);
      }
      return pcCall;
    };
    for (const source of PC_DOOR_SOURCES) {
      adapters[source] = pcFirst(
        source,
        async (args: SearchAdapterArgs) => {
          const reply = await searchPc(args);
          checkPcSourceAnswered(reply, source, Boolean(options.hubOwner));
          return extractRecords(reply)
            .filter((o) => o.source === source)
            // Second wall behind the PC's own filter: no GitHub result from an excluded repo (PsychSift).
            .filter((o) => source !== "github" || isAllowedGithubResult(o))
            .map(genericRecord);
        },
      );
      delete unavailable[source];
    }
    if (!options.hubOwner) {
      const askPc = adapters.calendar_personal!;
      adapters.calendar_personal = Object.assign(
        async (args: SearchAdapterArgs) => {
          let reads;
          try {
            return await withTimeout(askPc(args), PC_DOOR_WAIT_MS);
          } catch (err) {
            reads = await standIn(err, "calendar_personal", args);
          }
          const found = await searchPersonalCalendars(reads, { ...args, query: redactGatewaySecrets(args.query) });
          if (!found.rows.length) throw new SourceUnavailableError(`${found.cover} Nothing there matched.`);
          notes.calendar_personal = found.cover;
          return found.rows;
        },
        { timeoutMs: PC_THEN_DIRECT_TIMEOUT_MS },
      );
    }
    for (const source of ["mail_personal", "calendar_personal", "drive", "github"] as const) {
      const adapter = adapters[source];
      if (adapter && !options.hubOwner) adapter.note = () => notes[source];
    }
  } else {
    unavailable.mail_personal = "MAIL_MCP_URL not configured";
    unavailable.mail_wa_health = "MAIL_MCP_URL not configured";
  }

  if (env.PAPERCLIP_PUBLIC_URL && env.PAPERCLIP_COMPANY_ID) {
    adapters.paperclip = Object.assign(async ({ query, limit }: SearchAdapterArgs) => {
      // Cached issue list first (kept fresh by the 5-minute cron): milliseconds instead of Paperclip's ~23 s search.
      const cache = await readPaperclipIssueCache(env).catch(() => null);
      if (cache && Date.now() - cache.built_at < PAPERCLIP_CACHE_MAX_AGE_MS) {
        return searchCachedIssues(cache, query, limit).map((i) =>
          genericRecord({ id: i.id, identifier: i.identifier, title: i.title, snippet: i.snippet, updatedAt: i.updatedAt }),
        );
      }
      const apiKey = await resolveSecret(env.PAPERCLIP_API_KEY, env.SS_PAPERCLIP_API_KEY);
      if (!apiKey) throw new Error("Paperclip credentials not configured");
      const baseUrl = env.PAPERCLIP_PUBLIC_URL.replace(/\/+$/, "");
      const url = `${baseUrl}/api/companies/${encodeURIComponent(env.PAPERCLIP_COMPANY_ID.trim())}/issues?q=${encodeURIComponent(query)}`;
      const get = (u: string) =>
        fetchTarget(
          "paperclip-hub",
          u,
          { method: "GET", redirect: "manual", headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" } },
          env,
        );
      // Ask Paperclip for only as many issues as the search returns. Without a limit it sends its whole default page
      // with full descriptions, which on its 4 GB server ran past 20 s (Grok, 14 Dec 2026). A server that rejects the
      // limit (older version) gets the plain query.
      let resp = await get(`${url}&limit=${Math.max(1, Math.min(50, limit))}`);
      if (resp.status === 400) {
        await resp.body?.cancel().catch(() => {});
        resp = await get(url);
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`paperclip HTTP ${resp.status}`);
      }
      const raw = await readBoundedText(resp, MAX_SEARCH_RESPONSE_BYTES, "paperclip");
      return extractRecords(JSON.parse(raw))
        .slice(0, limit)
        .map(genericRecord);
    }, { timeoutMs: PAPERCLIP_TIMEOUT_MS });
  } else {
    unavailable.paperclip = "Paperclip URL or company not configured";
  }

  // Clinical RAG: the public library (B1) only. The private cloud library (B1+B2) waits for Josh's upload AND an
  // entitlement the hub can verify (a client label is caller-supplied, so it can't gate B2; PR 25 review).
  const rag = env.PUBLIC_RAG_SEARCH;
  if (options.hubOwner) {
    // The owner's own page: the main library's online copy, by title, through the gateway's private route.
    adapters.clinical_rag = Object.assign(async ({ query }: SearchAdapterArgs) => {
      // Without both lists of hidden documents read, nothing from the library is shown.
      const hides = await readLibraryHides(env);
      if (!hides) throw new SourceUnavailableError("Library visibility rules unavailable");
      const found = await askGatewaySearch(env.GATEWAY_READS?.searchLibrary({ query }));
      const rows = found.rows.filter((row) => typeof row.title === "string" && typeof row.key === "string" && row.title && row.key);
      // A document's code can be in any of the names it is stored under.
      const shown = rows.filter((row) => ![row.key, ...(Array.isArray(row.names) ? row.names : [])]
        .some((key) => isWithheldChunk({ item: { key, metadata: { title: row.title } } }, hides.documents)));
      notes.clinical_rag = !shown.length && (rows.length || found.hidden)
        ? "Every match is in a document that is hidden or restricted. Check the original guideline."
        : "Titles from your main library's online copy.";
      return shown.map((row) => ({ title: String(row.title), id: String(row.key), link: typeof row.link === "string" ? row.link : undefined }));
    }, { timeoutMs: GATEWAY_SEARCH_MS + 2000 });
  } else if (rag) {
    adapters.clinical_rag = Object.assign(async ({ query, limit, live }: SearchAdapterArgs) => {
      // Public RAG is outside Josh's own systems: never send it a query that looks like patient details,
      // matching the /rag bot command's input check.
      query = redactGatewaySecrets(query);
      const hides = await readLibraryHides(env);
      // The daily check needs the screening fields stored on the public manifests.
      // Keep the same document holds and public-only checks as a direct index read.
      if (live) {
        if (!env.GATEWAY_READS?.searchPublicCanary) throw new Error("public library check unavailable");
        const result = await env.GATEWAY_READS.searchPublicCanary({ query });
        if (!isRecord(result) || result.state !== "ok" || !Array.isArray(result.items) || result.items.length > 15) {
          throw new Error("public library check unavailable");
        }
        const chunks = result.items.map(item => {
          if (!isRecord(item) || typeof item.title !== "string" || !item.title.trim() ||
              typeof item.key !== "string" || !item.key.trim() || !isRecord(item.metadata)) {
            throw new Error("invalid public library result");
          }
          return { item };
        });
        return showLibraryChunks(hides, chunks).chunks.slice(0, limit).map(c => ({
          title: String((c.item as Record<string, unknown>).title),
        }));
      }
      const chunks = await searchLibrary(hides, Math.min(limit, 25), (places) =>
        rag.search({
          query,
          ai_search_options: { retrieval: { max_num_results: places, return_on_failure: false } },
        }), env);
      return chunks.filter(isAllowedPublicRagChunk).map((c) => {
        const item = (c.item && typeof c.item === "object" ? c.item : {}) as Record<string, unknown>;
        const meta = (item.metadata && typeof item.metadata === "object" ? item.metadata : {}) as Record<string, unknown>;
        const title = [meta.title, meta.doc_id, item.key, c.filename].find((v) => typeof v === "string" && v) as
          | string
          | undefined;
        return {
          title: title ?? "(untitled)",
          snippet: typeof c.text === "string" ? c.text : "",
          path: typeof item.key === "string" ? item.key : undefined,
        };
      });
    }, { timeoutMs: LIBRARY_TIMEOUT_MS });
  } else {
    unavailable.clinical_rag = "public RAG binding not configured";
  }

  return { adapters, unavailable, notes };
}
