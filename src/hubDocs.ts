/**
 * Hub v3 docs page (JOSA-942; josh 19 Dec 2026 15:16 AWST: "the full documentation organisation for the system").
 * An index of six shelves. Each document has an owner, a last-verified date and a review-by date.
 * Overdue documents open exactly ONE Paperclip task (deduped against an open task and a KV marker).
 * Titles and owners only: no document content is stored here, and titles pass the patient-data check.
 */
import type { Env } from "./types";
import { checkStoreSendPatientData, redactSecrets, resolveSecret } from "./security";
import { ensureOpsSchema } from "./opsDb";
import { readStopGate } from "./estop";
import { fetchTarget } from "./monitor";
import type { CachedIssue } from "./paperclipIssueCache";

export const SHELVES = [
  { id: "github", label: "GitHub", what: "Rules, guards, registry and repo docs (source of truth)" },
  { id: "notion", label: "Notion", what: "Manual generated from GitHub; Docs only" },
  { id: "claude_docs", label: "Claude Docs", what: "Living docs and design write-ups" },
  { id: "paperclip", label: "Paperclip", what: "Task discussions, agent instructions, Lessons, Deferred" },
  { id: "memory", label: "Memory", what: "Supermemory spaces and curated memory" },
  { id: "drive", label: "Drive", what: "AI-Agent-Storage files (non-PHI)" },
] as const;
export type ShelfId = (typeof SHELVES)[number]["id"];
const SHELF_IDS = new Set<string>(SHELVES.map((s) => s.id));

export const DOCS_MAX = 500;
export const DOCS_OVERDUE_TITLE = "Docs review overdue";
export const DOCS_TASK_KV_KEY = "docs:overdue-task:v1";
const DOCS_TASK_MARKER_MS = 24 * 3600 * 1000;
const ID_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHA_RE = /^[a-f0-9]{7,64}$/i;

export const DOCS_SCHEMA = `CREATE TABLE IF NOT EXISTS doc_register (
    id TEXT PRIMARY KEY,
    shelf TEXT NOT NULL,
    title TEXT NOT NULL,
    owner TEXT NOT NULL,
    last_verified TEXT,
    review_by TEXT NOT NULL,
    link TEXT,
    source_path TEXT,
    source_sha TEXT,
    updated_at TEXT NOT NULL
  )`;

export interface DocInput {
  id: string;
  shelf: ShelfId;
  title: string;
  owner: string;
  last_verified: string | null;
  review_by: string;
  /** https link or null. Never a secret-bearing URL. */
  link: string | null;
  /** For Notion manual pages generated from GitHub: the source path and the blob sha it was generated from. */
  source_path: string | null;
  source_sha: string | null;
}

const cleanText = (v: unknown, max: number, field: string): string => {
  if (typeof v !== "string") throw new Error(`invalid_${field}`);
  const t = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
  if (!t) throw new Error(`invalid_${field}`);
  if (checkStoreSendPatientData(t).blocked) throw new Error("patient_data_refused");
  return redactSecrets(t);
};

export function validateDoc(body: Record<string, unknown>): DocInput {
  const id = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
  if (!ID_RE.test(id)) throw new Error("invalid_id");
  const shelf = typeof body.shelf === "string" ? body.shelf : "";
  if (!SHELF_IDS.has(shelf)) throw new Error("invalid_shelf");
  const date = (v: unknown, field: string, required: boolean): string | null => {
    if (v === undefined || v === null || v === "") {
      if (required) throw new Error(`invalid_${field}`);
      return null;
    }
    if (typeof v !== "string" || !DATE_RE.test(v) || Number.isNaN(Date.parse(v))) throw new Error(`invalid_${field}`);
    return v;
  };
  let link: string | null = null;
  if (typeof body.link === "string" && body.link) {
    let u: URL;
    try {
      u = new URL(body.link);
    } catch {
      throw new Error("invalid_link");
    }
    if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash.length > 64) throw new Error("invalid_link");
    link = u.toString().slice(0, 200);
  }
  const sp = typeof body.source_path === "string" && body.source_path ? body.source_path : null;
  if (sp !== null && !/^[A-Za-z0-9._/-]{1,96}$/.test(sp)) throw new Error("invalid_source_path");
  const ss = typeof body.source_sha === "string" && body.source_sha ? body.source_sha : null;
  if (ss !== null && !SHA_RE.test(ss)) throw new Error("invalid_source_sha");
  return {
    id,
    shelf: shelf as ShelfId,
    title: cleanText(body.title, 100, "title"),
    owner: cleanText(body.owner, 48, "owner"),
    last_verified: date(body.last_verified, "last_verified", false),
    review_by: date(body.review_by, "review_by", true) as string,
    link,
    source_path: sp,
    source_sha: ss ? ss.toLowerCase() : null,
  };
}

let docsReadyDb: D1Database | null = null;
async function docsDb(env: Env): Promise<D1Database | null> {
  const db = await ensureOpsSchema(env);
  if (!db) return null;
  if (docsReadyDb !== db) {
    await db.prepare(DOCS_SCHEMA).run();
    docsReadyDb = db;
  }
  return db;
}

export async function upsertDoc(env: Env, input: DocInput, nowMs = Date.now()): Promise<void> {
  const db = await docsDb(env);
  if (!db) throw new Error("ops_db_unavailable");
  const existing = await db.prepare("SELECT id FROM doc_register WHERE id = ?").bind(input.id).first();
  if (!existing) {
    const n = await db.prepare("SELECT COUNT(*) AS n FROM doc_register").first<{ n: number }>();
    if (Number(n?.n ?? 0) >= DOCS_MAX) throw new Error("too_many_docs");
  }
  await db
    .prepare(
      `INSERT INTO doc_register (id, shelf, title, owner, last_verified, review_by, link, source_path, source_sha, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET shelf = excluded.shelf, title = excluded.title, owner = excluded.owner,
         last_verified = excluded.last_verified, review_by = excluded.review_by, link = excluded.link,
         source_path = excluded.source_path, source_sha = excluded.source_sha, updated_at = excluded.updated_at`,
    )
    .bind(input.id, input.shelf, input.title, input.owner, input.last_verified, input.review_by, input.link, input.source_path, input.source_sha, new Date(nowMs).toISOString())
    .run();
}

export interface DocView extends DocInput {
  state: "ok" | "due_soon" | "overdue";
  days_to_review: number;
  /** Notion manual only: generated from a GitHub blob that has since changed. */
  behind_source: boolean;
}

export interface DocsReport {
  ok: boolean;
  as_of: string;
  total: number;
  overdue: number;
  due_soon: number;
  shelves: Array<{ id: ShelfId; label: string; what: string; count: number; overdue: number; docs: DocView[] }>;
}

const DAY_MS = 86400000;
export const DUE_SOON_DAYS = 14;

/** Pure: classifies rows. `sourceShas` maps GitHub path -> current blob sha for the behind-source check. */
export function buildDocsReport(rows: DocInput[], nowMs: number, sourceShas: Map<string, string> = new Map()): DocsReport {
  const today = Date.parse(new Date(nowMs).toISOString().slice(0, 10));
  const views: DocView[] = rows.map((r) => {
    const days = Math.round((Date.parse(r.review_by) - today) / DAY_MS);
    const cur = r.source_path ? sourceShas.get(r.source_path) : undefined;
    const behind = Boolean(r.source_sha && cur && !(cur.startsWith(r.source_sha) || r.source_sha.startsWith(cur)));
    return { ...r, days_to_review: days, state: days < 0 ? "overdue" : days <= DUE_SOON_DAYS ? "due_soon" : "ok", behind_source: behind };
  });
  const shelves = SHELVES.map((s) => {
    const docs = views.filter((v) => v.shelf === s.id).sort((a, b) => a.review_by.localeCompare(b.review_by) || a.title.localeCompare(b.title));
    return { id: s.id, label: s.label, what: s.what, count: docs.length, overdue: docs.filter((d) => d.state === "overdue").length, docs };
  });
  const overdue = views.filter((v) => v.state === "overdue").length;
  return { ok: overdue === 0 && !views.some((v) => v.behind_source), as_of: new Date(nowMs).toISOString(), total: views.length, overdue, due_soon: views.filter((v) => v.state === "due_soon").length, shelves };
}

export async function loadDocsReport(env: Env, sourceShas: Map<string, string>, nowMs = Date.now()): Promise<DocsReport> {
  const db = await docsDb(env);
  const rows = db ? ((await db.prepare("SELECT id, shelf, title, owner, last_verified, review_by, link, source_path, source_sha FROM doc_register ORDER BY review_by LIMIT ?").bind(DOCS_MAX).all<DocInput>()).results ?? []) : [];
  return buildDocsReport(rows, nowMs, sourceShas);
}

/** An open task whose title starts with the overdue title means one is already out there. */
export function hasOpenOverdueTask(issues: CachedIssue[]): boolean {
  return issues.some((i) => i.title.startsWith(DOCS_OVERDUE_TITLE) && i.status !== "done" && i.status !== "cancelled");
}

/** Task text: counts plus doc ids and short titles (already patient-checked). No document content. */
export function overdueTaskBody(overdue: DocView[]): { title: string; description: string } {
  const lines = overdue.slice(0, 25).map((d) => `- [${d.shelf}] ${d.id}: ${d.title} (owner ${d.owner}, review-by ${d.review_by})`);
  const more = overdue.length > 25 ? `\n...and ${overdue.length - 25} more (see the hub Docs page).` : "";
  return {
    title: `${DOCS_OVERDUE_TITLE}: ${overdue.length} document${overdue.length === 1 ? "" : "s"}`,
    description: `The hub Docs page found documents past their review-by date. Verify each, then update last-verified and review-by with POST /api/docs.\n\n${lines.join("\n")}${more}\n\n_Opened by josh-edge-hub (JOSA-942). One task at a time: it will not open another while this one is open._`,
  };
}

export type OverdueOutcome = "none_overdue" | "task_already_open" | "recently_opened" | "not_configured" | "held_by_stop" | "created" | "failed";

async function resolveDocsAlertApiKey(env: Env): Promise<string> {
  const dedicated = (env.PAPERCLIP_ALERTS_API_KEY || "").trim();
  const shared = await resolveSecret(env.PAPERCLIP_API_KEY, env.SS_PAPERCLIP_API_KEY);
  // Dedicated alerts credential only (mirrors hubDaily.ts): never share the general Paperclip bearer.
  if (!dedicated || (shared && dedicated === shared.trim())) return "";
  return dedicated;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Cron entry. Opens at most one Paperclip task; never retries into a duplicate. */
export async function checkDocsOverdue(env: Env, openIssues: CachedIssue[] | null, nowMs = Date.now()): Promise<{ outcome: OverdueOutcome; detail?: string }> {
  const report = await loadDocsReport(env, new Map(), nowMs);
  const overdue = report.shelves.flatMap((s) => s.docs).filter((d) => d.state === "overdue");
  if (overdue.length === 0) return { outcome: "none_overdue" };
  const stop = await readStopGate(env, nowMs);
  if (stop.stopped || stop.corrupt) {
    return { outcome: "held_by_stop", detail: stop.corrupt ? "estop_corrupt" : (stop.reason || "estop_active") };
  }
  if (openIssues && hasOpenOverdueTask(openIssues)) return { outcome: "task_already_open" };
  const marker = await env.OAUTH_KV?.get(DOCS_TASK_KV_KEY);
  if (marker && nowMs - Number(marker) < DOCS_TASK_MARKER_MS) return { outcome: "recently_opened" };
  const apiKey = await resolveDocsAlertApiKey(env);
  const companyId = (env.PAPERCLIP_COMPANY_ID || "").trim();
  if (!apiKey || !companyId || !env.PAPERCLIP_PUBLIC_URL) return { outcome: "not_configured" };
  // Write the marker BEFORE the create so a retry after a slow success cannot open a second task.
  await env.OAUTH_KV?.put(DOCS_TASK_KV_KEY, String(nowMs), { expirationTtl: 2 * 24 * 3600 });
  const { title, description } = overdueTaskBody(overdue);
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const idsHash = await sha256Hex(overdue.map((d) => d.id).sort().join("|"));
  const idempotencyKey = `docs-overdue:${day}:${idsHash.slice(0, 16)}`;
  try {
    const resp = await fetchTarget(
      "paperclip-hub",
      `${env.PAPERCLIP_PUBLIC_URL.replace(/\/+$/, "")}/api/companies/${encodeURIComponent(companyId)}/issues`,
      {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(20_000),
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ title, description, priority: "medium", status: "todo", idempotencyKey }),
      },
      env,
    );
    if (!resp.ok) {
      await resp.body?.cancel?.().catch(() => {});
      await env.OAUTH_KV?.delete(DOCS_TASK_KV_KEY);
      return { outcome: "failed", detail: `HTTP ${resp.status}` };
    }
    return { outcome: "created" };
  } catch (err) {
    // Uncertain (timeout): keep the marker, the task may exist. The 24h marker then stops a duplicate.
    return { outcome: "failed", detail: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 100) };
  }
}
