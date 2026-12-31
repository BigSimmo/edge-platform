// Says when a place is still working from old shared rules a day after newer ones were published.
// Display only: it never sends an alert, and a read that fails changes nothing.
import type { Env } from "./types";
import { resolveSecret } from "./security";
import { fetchTarget, readCappedText } from "./monitor";
import { RULES_SOURCE_ID } from "./rulesCheckin";
import { sameFingerprint } from "./hubRules";
import { getHubState } from "./state";

const DAY_MS = 24 * 60 * 60_000;
const RULES_DOC = "issues/JOSA-1361/documents/shared-rules";
const RULES_DOC_MAX_BYTES = 256 * 1024;
const RULES_MARKER = /<!-- rules-sha256: [0-9a-f]{64} -->\r?\n\r?\n/;
const RULES_LAG_TABLE = "CREATE TABLE IF NOT EXISTS rules_lag (place TEXT PRIMARY KEY, held TEXT NOT NULL, behind_since TEXT, as_of TEXT NOT NULL)";
const LAG_PLACES: Record<string, string> = { "windows-pc": "Your PC", "paperclip-server": "The Paperclip server", "hermes-cloud": "Hermes Cloud" };

/** What a place holds now, and what it should hold. */
export interface RulesHeld { place: string; held: string; wanted: string; asOf: string }
export interface RulesLagRow { place: string; held: string; behind_since: string | null; as_of: string }
export interface RulesLagNote { place: string; note: string; as_of: string }

/** Git's own id for a file with this text, so it compares with the published file's id. */
export async function gitBlobId(text: string): Promise<string> {
  const body = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${body.length}\0`);
  const all = new Uint8Array(head.length + body.length);
  all.set(head);
  all.set(body, head.length);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-1", all))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The clock starts when a place is first seen behind, and restarts when it moves to another version. */
export function nextRulesLag(before: RulesLagRow | undefined, now: RulesHeld, nowMs: number): RulesLagRow {
  const same = sameFingerprint(now.held, now.wanted);
  const since = same ? null : before?.behind_since && before.held === now.held ? before.behind_since : new Date(nowMs).toISOString();
  return { place: now.place, held: now.held, behind_since: since, as_of: now.asOf };
}

export function rulesLagNotes(rows: RulesLagRow[], nowMs: number): RulesLagNote[] {
  return rows.flatMap((row) => {
    const name = LAG_PLACES[row.place];
    if (!name) return [];
    const behind = row.behind_since ? nowMs - Date.parse(row.behind_since) : 0;
    const quiet = nowMs - Date.parse(row.as_of);
    if (behind > DAY_MS) return [{ place: row.place, note: `${name} has been behind the shared rules for more than a day.`, as_of: row.as_of }];
    if (quiet > DAY_MS) return [{ place: row.place, note: `${name} has not said which shared rules it has for more than a day.`, as_of: row.as_of }];
    return [];
  });
}

async function readServerRules(env: Env): Promise<string | null> {
  const base = env.PAPERCLIP_PUBLIC_URL?.replace(/\/+$/, "");
  const token = base ? await resolveSecret(env.PAPERCLIP_API_KEY, env.SS_PAPERCLIP_API_KEY) : null;
  if (!base || !token) return null;
  const resp = await fetchTarget("paperclip-hub", `${base}/api/${RULES_DOC}`, {
    method: "GET", redirect: "manual", headers: { authorization: `Bearer ${token}`, accept: "application/json" }, signal: AbortSignal.timeout(10_000),
  }, env);
  if (!resp.ok) return null;
  const text = await readCappedText(resp, RULES_DOC_MAX_BYTES);
  const doc = text === null ? null : (JSON.parse(text) as { body?: unknown });
  if (typeof doc?.body !== "string") return null;
  const mark = RULES_MARKER.exec(doc.body);
  return mark ? gitBlobId(doc.body.slice(mark.index + mark[0].length)) : null;
}

/** Hourly: note what each place holds. The PC counts once its check-in names its copy of core.md. */
export async function updateRulesLag(
  env: Env,
  checkins: Array<{ agent: string; rules_json: string | null; rules_version: string | null; last_seen_at: string }>,
  nowMs = Date.now(),
): Promise<number> {
  const db = env.OPS_DB;
  if (!db) return 0;
  const coreIn = (agent: string) => {
    const row = checkins.find((c) => c.agent === agent);
    try {
      const id = (JSON.parse(row?.rules_json ?? "{}") as Record<string, unknown>)["core.md"];
      return row && typeof id === "string" ? { id, asOf: row.last_seen_at } : null;
    } catch { return null; }
  };
  const nowIso = new Date(nowMs).toISOString();
  const held: RulesHeld[] = [];
  const wantedCore = coreIn(RULES_SOURCE_ID)?.id;
  if (wantedCore) {
    const pc = coreIn("windows-pc");
    if (pc) held.push({ place: "windows-pc", held: pc.id, wanted: wantedCore, asOf: pc.asOf });
    const server = await readServerRules(env).catch(() => null);
    if (server) held.push({ place: "paperclip-server", held: server, wanted: wantedCore, asOf: nowIso });
  }
  const cloud = await db.prepare("SELECT rules_version, last_seen_at FROM agent_checkins WHERE agent = ?")
    .bind(`${RULES_SOURCE_ID}/hermes-cloud`).first<{ rules_version: string | null; last_seen_at: string }>().catch(() => null);
  const manifest = cloud?.rules_version ? await getHubState(env).getExpectedRulesManifest().catch(() => null) : null;
  if (cloud?.rules_version && manifest) held.push({ place: "hermes-cloud", held: cloud.rules_version, wanted: manifest, asOf: cloud.last_seen_at });
  if (!held.length) return 0;
  await db.prepare(RULES_LAG_TABLE).run();
  const before = (await db.prepare("SELECT place, held, behind_since, as_of FROM rules_lag").all<RulesLagRow>()).results;
  await db.batch(held.map((h) => {
    const row = nextRulesLag(before.find((b) => b.place === h.place), h, nowMs);
    return db.prepare("INSERT INTO rules_lag (place, held, behind_since, as_of) VALUES (?, ?, ?, ?) ON CONFLICT(place) DO UPDATE SET held = excluded.held, behind_since = excluded.behind_since, as_of = excluded.as_of")
      .bind(row.place, row.held, row.behind_since, row.as_of);
  }));
  return held.length;
}

/** What the page shows. No table yet, or a failed read, shows nothing. */
export async function readRulesLag(env: Env, nowMs = Date.now()): Promise<RulesLagNote[]> {
  try {
    const rows = await env.OPS_DB?.prepare("SELECT place, held, behind_since, as_of FROM rules_lag").all<RulesLagRow>();
    return rulesLagNotes(rows?.results ?? [], nowMs);
  } catch { return []; }
}
