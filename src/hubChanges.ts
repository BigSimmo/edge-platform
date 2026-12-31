/**
 * Change feed (F55): merged pull requests and successful deploys from the GitHub webhooks the worker already
 * receives. Read-only on the dashboard; no outbound calls and no new secrets.
 */
import type { Env } from "./types";
import { noticeBlocked, redactSecrets } from "./security";
import { ensureOpsSchema } from "./opsDb";
import { DEPLOY_TARGETS } from "./hubDeployGap";

export interface ChangeRow {
  id: string;
  kind: "merge" | "deploy";
  repo: string;
  ref: string;
  title: string;
  at: string;
  /** Merge commit sha (merges) or deployed sha (deploys), lowercase hex, when the event carried one. */
  sha?: string | null;
  /** Deploy environment name as GitHub reported it (deployment_status only). */
  env?: string | null;
  /** Deploy START time (deployment created_at / run_started_at). `at` stays the completion time shown in the feed. */
  started_at?: string | null;
}

export const CHANGE_FEED_SCHEMA =
  "CREATE TABLE IF NOT EXISTS change_feed (id TEXT PRIMARY KEY, kind TEXT, repo TEXT, ref TEXT, title TEXT, at TEXT)";
/** Columns added after the table first shipped (safe ALTER; "duplicate column" is tolerated, as in opsDb COLUMN_ADDITIONS). */
export const CHANGE_FEED_COLUMNS = [
  "ALTER TABLE change_feed ADD COLUMN sha TEXT",
  "ALTER TABLE change_feed ADD COLUMN env TEXT",
  "ALTER TABLE change_feed ADD COLUMN started_at TEXT",
];
const COLS = "id, kind, repo, ref, title, at, sha, env, started_at";
/** Last time each feed-relevant GitHub event name was received (name + time only; no payload content). */
export const CHANGE_EVENTS_SCHEMA =
  "CREATE TABLE IF NOT EXISTS change_feed_events (event TEXT PRIMARY KEY, last_at TEXT)";
/** The webhook events the feed reads. A repo webhook missing one of these leaves the feed silently empty. */
export const FEED_EVENTS = ["pull_request", "deployment_status", "workflow_run"] as const;
export type FeedEvent = (typeof FEED_EVENTS)[number];
const DAY_MS = 86400000;
const RETAIN_MS = 7 * DAY_MS;
const MAX_ITEMS = 50;

const rec = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const idPart = (v: unknown): string => (typeof v === "number" || typeof v === "string" ? String(v).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40) : "");
const validSha = (v: unknown): string | undefined => {
  const t = typeof v === "string" ? v.trim().toLowerCase() : "";
  return /^[0-9a-f]{7,40}$/.test(t) ? t : undefined;
};
const validTime = (v: string): string | null => (v && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);

function safeText(text: string, fallback: string): string {
  const clean = text.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!clean || noticeBlocked(clean)) return fallback;
  const redacted = redactSecrets(clean);
  if (noticeBlocked(redacted)) return fallback;
  return redacted.slice(0, 100);
}

const KEPT_BRANCHES = new Set(["main", "master", ...DEPLOY_TARGETS.map((t) => t.branch)]);

/**
 * Fill in the branch, title and environment. When the filter matches them together, as they arrived, all three are
 * dropped, except a branch name the deploy-gap panel tracks (or a plain main or master), so the panel stays right.
 */
function screenRow(row: Omit<ChangeRow, "ref" | "title">, raw: { ref: string; title: string; env?: string }, plainTitle: string): ChangeRow {
  const together = noticeBlocked([row.repo, raw.ref, raw.title, raw.env ?? ""].join("\n"));
  return {
    ...row,
    ref: together && !KEPT_BRANCHES.has(raw.ref) ? "" : safeText(raw.ref, "").slice(0, 60),
    title: together ? plainTitle : safeText(raw.title, plainTitle),
    ...(raw.env === undefined ? {} : { env: together ? "" : safeText(raw.env, "").slice(0, 60) }),
  };
}

/** Pure: a GitHub event name and parsed body -> a change row, or null when it is not a merge or successful deploy. */
export function changeFromGithubEvent(event: string, body: Record<string, unknown>): ChangeRow | null {
  const ev = event.trim().toLowerCase();
  const repo = str(rec(body.repository)?.full_name).slice(0, 100);
  if (!repo) return null;
  if (ev === "pull_request") {
    const pr = rec(body.pull_request);
    if (str(body.action).toLowerCase() !== "closed" || !pr || pr.merged !== true) return null;
    const n = idPart(pr.number);
    const at = validTime(str(pr.merged_at));
    if (!n || !at) return null;
    return screenRow({
      id: `merge:${repo}#${n}`,
      kind: "merge",
      repo,
      at,
      ...(validSha(pr.merge_commit_sha) ? { sha: validSha(pr.merge_commit_sha) } : {}),
    }, { ref: str(rec(pr.base)?.ref), title: str(pr.title) }, `PR #${n}`);
  }
  if (ev === "deployment_status") {
    const st = rec(body.deployment_status);
    const dep = rec(body.deployment);
    if (!st || str(st.state).toLowerCase() !== "success") return null;
    const id = idPart(dep?.id);
    const at = validTime(str(st.created_at) || str(st.updated_at));
    if (!id || !at) return null;
    return screenRow({
      id: `deploy:${repo}:${id}`,
      kind: "deploy",
      repo,
      at,
      ...(validTime(str(dep?.created_at)) ? { started_at: validTime(str(dep?.created_at)) } : {}),
      ...(validSha(dep?.sha) ? { sha: validSha(dep?.sha) } : {}),
    }, { ref: str(dep?.ref), title: str(dep?.environment) || str(st.environment), env: str(dep?.environment || st.environment) }, "deployment");
  }
  if (ev === "workflow_run") {
    const run = rec(body.workflow_run);
    if (!run || str(run.conclusion).toLowerCase() !== "success" || !/deploy/i.test(str(run.name))) return null;
    const id = idPart(run.id);
    const at = validTime(str(run.updated_at) || str(run.run_started_at));
    if (!id || !at) return null;
    return screenRow({
      id: `deploy:${repo}:${id}`,
      kind: "deploy",
      repo,
      at,
      ...(validTime(str(run.run_started_at)) ? { started_at: validTime(str(run.run_started_at)) } : {}),
      ...(validSha(run.head_sha) ? { sha: validSha(run.head_sha) } : {}),
    }, { ref: str(run.head_branch), title: str(run.name) }, "deploy workflow");
  }
  return null;
}

let readyDb: D1Database | null = null;

async function changeDb(env: Env): Promise<D1Database | null> {
  const db = await ensureOpsSchema(env);
  if (!db) return null;
  if (readyDb !== db) {
    await db.prepare(CHANGE_FEED_SCHEMA).run();
    for (const ddl of CHANGE_FEED_COLUMNS) {
      try {
        await db.prepare(ddl).run();
      } catch (err) {
        if (!/duplicate column/i.test(err instanceof Error ? err.message : String(err))) throw err;
      }
    }
    await db.prepare(CHANGE_EVENTS_SCHEMA).run();
    readyDb = db;
  }
  return db;
}

/** Idempotent insert (INSERT OR IGNORE on the deterministic id), then prune rows older than 7 days. */
export async function recordChange(env: Env, row: ChangeRow, nowMs = Date.now()): Promise<void> {
  const db = await changeDb(env);
  if (!db) return;
  await db
    .prepare("INSERT OR IGNORE INTO change_feed (id, kind, repo, ref, title, at, sha, env, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(row.id, row.kind, row.repo, row.ref, row.title, row.at, row.sha ?? null, row.env ?? null, row.started_at ?? null)
    .run();
  await db.prepare("DELETE FROM change_feed WHERE at < ?").bind(new Date(nowMs - RETAIN_MS).toISOString()).run();
}

/** The page only asks whether an event came in the last 7 days, so one note per event every 10 minutes is plenty. */
export const FEED_NOTE_EVERY_MS = 10 * 60_000;
const feedNoted = new WeakMap<object, Map<string, number>>();

/** Note that a feed-relevant event name arrived (any action), so the page can tell "nothing changed" from "never wired". */
export async function noteFeedEvent(env: Env, event: string, nowMs = Date.now()): Promise<void> {
  const ev = event.trim().toLowerCase();
  if (!(FEED_EVENTS as readonly string[]).includes(ev)) return;
  const db = await changeDb(env);
  if (!db) return;
  const noted = feedNoted.get(env.OPS_DB as object) ?? new Map<string, number>();
  const last = noted.get(ev);
  if (last !== undefined && nowMs >= last && nowMs - last < FEED_NOTE_EVERY_MS) return;
  await db
    .prepare("INSERT INTO change_feed_events (event, last_at) VALUES (?, ?) ON CONFLICT(event) DO UPDATE SET last_at = excluded.last_at")
    .bind(ev, new Date(nowMs).toISOString())
    .run();
  noted.set(ev, nowMs);
  feedNoted.set(env.OPS_DB as object, noted);
}

/** Pure: feed events not received in the last 7 days (or never), in FEED_EVENTS order. */
export function missingFeedEvents(seen: Partial<Record<FeedEvent, string | null>>, nowMs: number): FeedEvent[] {
  return FEED_EVENTS.filter((ev) => {
    const t = Date.parse(seen[ev] || "");
    return !Number.isFinite(t) || nowMs - t > RETAIN_MS;
  });
}

export async function listChanges(env: Env, nowMs = Date.now()): Promise<{
  as_of: string;
  items: ChangeRow[];
  events_seen?: Record<FeedEvent, string | null>;
  events_missing?: FeedEvent[];
  error?: string;
}> {
  const as_of = new Date(nowMs).toISOString();
  const db = await changeDb(env);
  if (!db) return { as_of, items: [], error: "no_db" };
  const res = await db
    .prepare("SELECT id, kind, repo, ref, title, at FROM change_feed WHERE at >= ? AND at <= ? ORDER BY at DESC LIMIT ?")
    .bind(new Date(nowMs - DAY_MS).toISOString(), as_of, MAX_ITEMS)
    .all<ChangeRow>();
  const ev = await db.prepare("SELECT event, last_at FROM change_feed_events").all<{ event: string; last_at: string }>();
  const events_seen = Object.fromEntries(FEED_EVENTS.map((name) => [name, null])) as Record<FeedEvent, string | null>;
  for (const r of ev.results || []) {
    if ((FEED_EVENTS as readonly string[]).includes(r.event) && validTime(str(r.last_at))) events_seen[r.event as FeedEvent] = validTime(str(r.last_at));
  }
  return { as_of, items: res.results || [], events_seen, events_missing: missingFeedEvents(events_seen, nowMs) };
}

/**
 * Webhook hook: never throws, never changes the response. The merge/deploy record is written first; the event
 * telemetry is best effort, so a telemetry failure cannot stop the record (and a record failure is still logged).
 */
export async function recordGithubChange(env: Env, event: string, body: Record<string, unknown>): Promise<void> {
  try {
    const row = changeFromGithubEvent(event, body);
    if (row) await recordChange(env, row);
  } catch (err) {
    console.log(`[change-feed] record failed: ${redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 120)}`);
  }
  try {
    await noteFeedEvent(env, event);
  } catch (err) {
    console.log(`[change-feed] event telemetry failed: ${redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 120)}`);
  }
}

/** Rows kept per (repo, kind) for the deploy-gap panel. Hitting it means the result is truncated. */
export const GAP_ROW_LIMIT = 100;

/**
 * Raw feed rows for the deploy-gap panel: for each tracked repo, its merges into the tracked branch and its deploys of
 * that branch over the retention window (7 days), newest first, bounded per repo. `truncated` lists (lowercase) repos
 * where a bound was hit, so the panel can refuse to say "up to date" for them.
 */
export async function listChangeFeedWindow(
  env: Env,
  nowMs = Date.now(),
  targets: ReadonlyArray<{ repo: string; aliases?: string[]; branch: string }> = [],
): Promise<{ since: string; items: ChangeRow[]; truncated: string[]; error?: string }> {
  const since = new Date(nowMs - RETAIN_MS).toISOString();
  const db = await changeDb(env);
  if (!db) return { since, items: [], truncated: [], error: "no_db" };
  const until = new Date(nowMs).toISOString();
  const items: ChangeRow[] = [];
  const truncated = new Set<string>();
  const seen = new Set<string>();
  for (const t of targets) {
    for (const kind of ["merge", "deploy"] as const) {
      const key = `${kind}|${t.repo.toLowerCase()}|${t.branch}`;
      if (seen.has(key)) continue;
      seen.add(key);
      // Current name plus former names (repo renames), so history recorded before a rename still counts.
      const names = [...new Set([t.repo, ...(t.aliases ?? [])].map((n) => n.trim().toLowerCase()).filter(Boolean))];
      const res = await db
        .prepare(`SELECT ${COLS} FROM change_feed WHERE kind = ? AND lower(repo) IN (${names.map(() => "?").join(", ")}) AND (ref = ?${kind === "deploy" ? " OR lower(ref) = sha" : ""}) AND at >= ? AND at <= ? ORDER BY at DESC LIMIT ?`)
        .bind(kind, ...names, t.branch, since, until, GAP_ROW_LIMIT + 1)
        .all<ChangeRow>();
      const rows = res.results ?? [];
      if (rows.length > GAP_ROW_LIMIT) truncated.add(t.repo.toLowerCase());
      items.push(...rows.slice(0, GAP_ROW_LIMIT));
    }
  }
  return { since, items, truncated: [...truncated] };
}
