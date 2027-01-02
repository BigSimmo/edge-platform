// Cached Paperclip issue search (Josh, 14 Dec 2026, recommendation 7: "add a cached search over issues so agents stop
// scanning slowly"). Paperclip's own ?q= search took ~23 s on its 4 GB server and timed out the 20 s search budget.
// The 5-minute cron keeps a compact copy of the issue list in KV (refreshed at most every 10 minutes); search reads it
// in milliseconds. A missing or stale (> 60 min) copy falls back to the live Paperclip search.
import type { Env } from "./types";
import { checkStoreSendPatientData, redactSecrets, resolveSecret } from "./security";
import { fetchTarget } from "./monitor";
import { isPaperclipRejection, observePaperclipAuth, PaperclipKeyRejected } from "./paperclipAuth";

export const PAPERCLIP_CACHE_KEY = "cache:paperclip-issues:v1";
export const PAPERCLIP_CACHE_REFRESH_MS = 10 * 60 * 1000;
export const PAPERCLIP_CACHE_MAX_AGE_MS = 60 * 60 * 1000;
export const CLOSED_STATUSES = new Set(["done", "cancelled"]);
const PAGE_SIZE = 500;
const MAX_PAGES = 8;
const FETCH_TIMEOUT_MS = 90_000;
const SNIPPET_CHARS = 300;
const SEARCH_TEXT_CHARS = 1500;
/** The patient check reads this far past the cached text, so a detail cut in half at the end is still seen. */
const CHECK_MARGIN_CHARS = 300;

export interface CachedIssue {
  id: string;
  identifier?: string;
  title: string;
  snippet: string;
  /** Lower-case title + description prefix, used only for matching. */
  text: string;
  status?: string;
  /** Owner display name when Paperclip returns one (never an id or email). */
  assignee?: string;
  updatedAt?: string;
  /** True when Paperclip assigns the issue to a person (josh), not an agent. The user id itself is never kept. */
  owner_waiting?: boolean;
  /** Older snapshots lack this field. Keep the relationship as a boolean only. */
  has_parent?: boolean;
}

export interface PaperclipIssueCache {
  built_at: number;
  count: number;
  /** Issues left out because they looked like patient details. Count only. */
  withheld: number;
  issues: CachedIssue[];
  /** Owner-assigned issues withheld by the patient check: identifier and status only, so Needs-you stays exact. */
  owner_withheld?: Array<Pick<CachedIssue, "id" | "identifier" | "status" | "updatedAt" | "owner_waiting">>;
  /** Open parent-level issues withheld by the patient check. Only the board ID and sort timestamp. */
  open_work_withheld?: Array<Pick<CachedIssue, "id" | "updatedAt">>;
  /** Pending Paperclip approvals (B11 F3). Ids, type, agent name and time only; never the payload. */
  approvals?: PendingApprovals;
  /** True when paging stopped at MAX_PAGES before the list ended: the copy may be incomplete. */
  truncated?: boolean;
}

export interface PendingApproval { id: string; type: string; agent: string | null; created_at: string | null }
export interface PendingApprovals { known: boolean; fetched_at: number; items: PendingApproval[] }
const MAX_APPROVALS = 100;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

function issuesFrom(value: unknown): Array<Record<string, unknown>> {
  const isObj = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === "object" && !Array.isArray(x);
  if (Array.isArray(value)) return value.filter(isObj);
  if (isObj(value)) {
    for (const key of ["issues", "items", "data", "results", "rows"]) {
      const v = value[key];
      if (Array.isArray(v)) return v.filter(isObj);
    }
  }
  return [];
}

function assigneeName(o: Record<string, unknown>): string | undefined {
  const a = o.assignee ?? o.assigneeAgent ?? o.assignedTo;
  const raw = str(o.assigneeName) ?? str(o.assigneeAgentName) ?? (a && typeof a === "object" ? str((a as Record<string, unknown>).name) : undefined);
  return raw && !raw.includes("@") ? raw.slice(0, 40) : undefined;
}

export function openWorkId(issue: CachedIssue): string | undefined {
  const id = issue.identifier ?? issue.id;
  return /^JOSA-\d+$/.test(id) && !CLOSED_STATUSES.has(issue.status ?? "") &&
    (issue.has_parent === false || /^(BUILD|PHASE)/.test(issue.title)) ? id : undefined;
}

const plainDescription = (o: Record<string, unknown>): string => (str(o.description) ?? str(o.body) ?? "").replace(/\s+/g, " ").trim();

export function compactIssue(o: Record<string, unknown>): CachedIssue | null {
  const id = str(o.id) ?? (typeof o.id === "number" ? String(o.id) : undefined) ?? str(o.identifier);
  if (!id) return null;
  const title = redactSecrets(str(o.title) ?? "");
  const description = redactSecrets(plainDescription(o).slice(0, SEARCH_TEXT_CHARS + CHECK_MARGIN_CHARS));
  const identifier = str(o.identifier);
  return {
    id,
    identifier,
    title,
    snippet: description.slice(0, SNIPPET_CHARS),
    text: `${identifier ?? ""} ${title} ${description.slice(0, SEARCH_TEXT_CHARS)}`.toLowerCase(),
    status: str(o.status),
    assignee: assigneeName(o),
    updatedAt: str(o.updatedAt) ?? str(o.updated_at),
    owner_waiting: Boolean(str(o.assigneeUserId) ?? str(o.assignee_user_id)),
    has_parent: Boolean(str(o.parentId) ?? str(o.parent_id)),
  };
}

/** Builds the cache from the live Paperclip issue list. Pages with offset; stops when a page is short or repeats. */
export async function buildPaperclipIssueCache(env: Env, now = Date.now()): Promise<PaperclipIssueCache> {
  if (!env.PAPERCLIP_PUBLIC_URL || !env.PAPERCLIP_COMPANY_ID) throw new Error("Paperclip URL or company not configured");
  const apiKey = await resolveSecret(env.PAPERCLIP_API_KEY, env.SS_PAPERCLIP_API_KEY);
  if (!apiKey) throw new Error("Paperclip credentials not configured");
  const base = `${env.PAPERCLIP_PUBLIC_URL.replace(/\/+$/, "")}/api/companies/${encodeURIComponent(env.PAPERCLIP_COMPANY_ID.trim())}/issues`;
  const seen = new Set<string>();
  const issues: CachedIssue[] = [];
  let withheld = 0;
  const ownerWithheld: NonNullable<PaperclipIssueCache["owner_withheld"]> = [];
  const openWorkWithheld: NonNullable<PaperclipIssueCache["open_work_withheld"]> = [];
  const getCompany = async (path: string): Promise<unknown> => {
    const resp = await fetchTarget("paperclip-hub", base.replace(/\/issues$/, "") + path, {
      method: "GET", redirect: "manual",
      headers: { authorization: "Bearer " + apiKey, accept: "application/json" },
      signal: AbortSignal.timeout(20_000),
    }, env);
    if (!resp.ok) throw new Error("paperclip HTTP " + resp.status);
    return resp.json();
  };
  let names: Promise<Map<string, string>> | undefined;
  const agentNames = () => names ??= getCompany("/agents").then((raw) => {
    const roster = new Map<string, string>();
    for (const row of issuesFrom(raw)) {
      const id = str(row.id), name = str(row.name);
      if (id && name && !name.includes("@")) roster.set(id, name.slice(0, 40));
    }
    return roster;
  }).catch(() => new Map<string, string>());
  let ended = false;
  for (let page = 0; page < MAX_PAGES; page++) {
    const resp = await fetchTarget(
      "paperclip-hub",
      `${base}?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`,
      {
        method: "GET",
        redirect: "manual",
        headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      },
      env,
    );
    if (isPaperclipRejection(resp.status)) throw new PaperclipKeyRejected();
    if (!resp.ok) throw new Error(`paperclip HTTP ${resp.status}`);
    const rows = issuesFrom(await resp.json());
    let fresh = 0;
    for (const row of rows) {
      const issue = compactIssue(row);
      if (!issue || seen.has(issue.id)) continue;
      seen.add(issue.id);
      fresh++;
      // Same patient check the search applies to every result, over all the text kept, in its original case (the
      // name rules need capitals). Flagged issues never enter the cache.
      const checked = plainDescription(row).slice(0, SEARCH_TEXT_CHARS + CHECK_MARGIN_CHARS);
      if (checkStoreSendPatientData(`${issue.title}\n${checked}`).blocked) {
        withheld++;
        if (issue.owner_waiting) ownerWithheld.push({ id: issue.id, identifier: issue.identifier, status: issue.status, updatedAt: issue.updatedAt, owner_waiting: true });
        const id = openWorkId(issue);
        if (id) openWorkWithheld.push({ id, updatedAt: issue.updatedAt });
        continue;
      }
      const agentId = str(row.assigneeAgentId) ?? str(row.assignee_agent_id);
      if (agentId && !issue.assignee) issue.assignee = (await agentNames()).get(agentId) ?? "Unknown agent";
      issues.push(issue);
    }
    // An empty page is the end; a page of repeats means the server ignores offset. A short page is not trusted as the
    // end, because a server may cap limit below PAGE_SIZE (one extra request at most).
    if (rows.length === 0 || fresh === 0) { ended = true; break; }
  }
  // An empty list is far more likely a changed response shape than a company with no issues: keep the old copy.
  if (seen.size === 0) throw new Error("paperclip returned no issues; cache not replaced");
  const approvals = await readPendingApprovals(getCompany, agentNames, now);
  return { built_at: now, count: issues.length, withheld, issues, owner_withheld: ownerWithheld, open_work_withheld: openWorkWithheld, truncated: !ended, approvals };
}

/** Best effort: a failure gives known=false (shown as "unknown"), never an exception that would lose the issue cache. */
async function readPendingApprovals(
  get: (path: string) => Promise<unknown>,
  agentNames: () => Promise<Map<string, string>>,
  now: number,
): Promise<PendingApprovals> {
  try {
    const raw = await get("/approvals?status=pending");
    const list = issuesFrom(raw).filter((a) => str(a.status) === undefined || str(a.status) === "pending");
    if (!Array.isArray(raw) && list.length === 0 && !(raw && typeof raw === "object" && ["approvals", "items", "data"].some((k) => Array.isArray((raw as Record<string, unknown>)[k])))) {
      throw new Error("unexpected approvals shape");
    }
    const names = list.some((a) => str(a.requestedByAgentId)) ? await agentNames() : undefined;
    const items = list.slice(0, MAX_APPROVALS).flatMap((a) => {
      const id = str(a.id);
      if (!id) return [];
      const agentId = str(a.requestedByAgentId);
      return [{ id: id.slice(0, 64), type: (str(a.type) ?? "approval").replace(/[^a-z0-9_]/gi, "").slice(0, 40) || "approval", agent: agentId ? names?.get(agentId) ?? null : null, created_at: str(a.createdAt) ?? str(a.created_at) ?? null }];
    });
    return { known: true, fetched_at: now, items };
  } catch {
    return { known: false, fetched_at: now, items: [] };
  }
}

export async function readPaperclipIssueCache(env: Env): Promise<PaperclipIssueCache | null> {
  if (!env.OAUTH_KV) return null;
  const raw = await env.OAUTH_KV.get(PAPERCLIP_CACHE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PaperclipIssueCache;
    return Array.isArray(parsed?.issues) && typeof parsed.built_at === "number" ? parsed : null;
  } catch {
    return null;
  }
}

/** Cron hook: rebuilds the cache when it is missing or older than the refresh interval. Returns what it did. */
export async function refreshPaperclipIssueCacheIfDue(env: Env, now = Date.now()): Promise<"skipped" | "fresh" | "refreshed"> {
  if (!env.PAPERCLIP_PUBLIC_URL || !env.PAPERCLIP_COMPANY_ID || !env.OAUTH_KV) return "skipped";
  const current = await readPaperclipIssueCache(env);
  if (current && now - current.built_at < PAPERCLIP_CACHE_REFRESH_MS) return "fresh";
  const cache = await buildPaperclipIssueCache(env, now).catch(async (error: unknown) => {
    if (error instanceof PaperclipKeyRejected) await observePaperclipAuth(env, "tasks", true, now);
    throw error;
  });
  await env.OAUTH_KV!.put(PAPERCLIP_CACHE_KEY, JSON.stringify(cache));
  await observePaperclipAuth(env, "tasks", false, now);
  return "refreshed";
}

/** Every query word must appear. Exact identifier first, then title hits, then most recently updated. */
export function searchCachedIssues(cache: PaperclipIssueCache, query: string, limit: number): CachedIssue[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const q = query.trim().toLowerCase();
  const scored: Array<{ issue: CachedIssue; score: number }> = [];
  for (const issue of cache.issues) {
    if (!terms.every((t) => issue.text.includes(t))) continue;
    const title = issue.title.toLowerCase();
    let score = 0;
    if (issue.identifier && issue.identifier.toLowerCase() === q) score += 100;
    if (title.includes(q)) score += 10;
    score += terms.filter((t) => title.includes(t)).length;
    scored.push({ issue, score });
  }
  scored.sort((a, b) => b.score - a.score || (b.issue.updatedAt ?? "").localeCompare(a.issue.updatedAt ?? ""));
  return scored.slice(0, Math.max(0, limit)).map((s) => s.issue);
}
