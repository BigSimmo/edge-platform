// F70 daily library test. One search of the public library through the hub's existing binding (no key).
// The result goes out as a "service" check-in, so a failed run alerts and a missed run goes stale.
// The check-in note carries counts and fixed words only: never the question, a title or result text.
import { readStopGate } from "./estop";
import { listCheckins, recordCheckin, validateCheckin } from "./hub";
import { LibraryHidesError } from "./libraryHides";
import { buildCloudSearchAdapters } from "./searchEverywhere";
import type { Env } from "./types";

export const LIBRARY_DAILY_ID = "library-daily-test";
/** OAUTH_KV value: {"query":"...","title":"..."}. The title must appear in the top 5 for the query. */
export const LIBRARY_DAILY_KEY = "library-daily:expected";
const TOP = 5;
const TIMEOUT_MS = 20_000;

type Result = { status: "ok" | "warn" | "fail"; note: string };
const NOT_SET_UP = "not configured";
const normalizeTitle = (value: unknown): string => String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();

async function search(env: Env, timeoutMs: number): Promise<Result> {
  const fail = (note: string): Result => ({ status: "fail", note });
  if (!env.OAUTH_KV) return fail("settings store missing; no search made");
  const raw = await env.OAUTH_KV.get(LIBRARY_DAILY_KEY, "json") as { query?: unknown; title?: unknown } | null;
  if (raw === null) return { status: "warn", note: `${NOT_SET_UP}; no search made` };
  const query = typeof raw.query === "string" ? raw.query.trim() : "";
  const title = normalizeTitle(raw.title);
  if (!query || !title) return fail("settings incomplete; no search made");
  const run = buildCloudSearchAdapters(env).adapters.clinical_rag;
  if (!run) return fail("library binding missing; no search made");
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const rows = await Promise.race([
      run({ query, limit: TOP, since: null, live: true }),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    if (rows === null) return fail("search timed out");
    if (rows.length === 0) return fail("no results");
    const rank = rows.slice(0, TOP).findIndex((row) => normalizeTitle(row.title) === title);
    return rank < 0 ? fail(`expected document not in top ${TOP}`) : { status: "ok", note: `found at rank ${rank + 1}` };
  } catch (err) {
    // LibraryHidesError carries fixed, content-free wording only (never query, title or result text).
    if (err instanceof LibraryHidesError) return fail(err.message);
    return fail("search failed");
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function runLibraryDaily(env: Env, nowMs: number, timeoutMs = TIMEOUT_MS): Promise<void> {
  // The full stop gate, not the KV read alone: a stop pressed moments ago (or one that cannot be checked)
  // must also hold the search. No check-in while stopped: the last one goes stale, so a skipped run never reads as a pass.
  const estop = await readStopGate(env, nowMs);
  if (estop.stopped || estop.corrupt) return;
  const attempt = () => search(env, timeoutMs).catch((): Result => ({ status: "fail", note: "test could not run" }));
  let result = await attempt();
  // One brief failure should not page: ask once more before recording it.
  if (result.status === "fail") {
    // A stop pressed during the first attempt must hold the retry too.
    const again = await readStopGate(env, Date.now());
    if (again.stopped || again.corrupt) return;
    result = await attempt();
  }
  if (result.status === "warn") {
    // Losing the settings must not close an incident that a real failed search opened.
    const last = (await listCheckins(env, nowMs))?.find((c) => c.agent === LIBRARY_DAILY_ID);
    if (last?.status === "fail" && !last.note?.startsWith(NOT_SET_UP)) result = { status: "fail", note: "settings gone since the last failure" };
  }
  await recordCheckin(env, validateCheckin({
    agent: LIBRARY_DAILY_ID, kind: "service", status: result.status, interval_min: 1440, note: result.note,
  }), nowMs);
}
